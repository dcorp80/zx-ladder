import type { SoundSettings, StereoSink } from "../audio/mixer";
import type { DiskDrive, DiskState } from "../devices/betaDisk";
import {
  compactCaptureMinimum,
  compactCaptureViews,
} from "../devices/compactCapture";
import {
  type CaptureViews,
  captureByteLength,
  captureViews,
  createRasterMasks,
  renderCapturedFrame,
} from "../devices/frameRenderer";
import type { KempstonInput } from "../devices/kempston";
import { KeyboardDevice, type SpectrumKey } from "../devices/keyboard";
import type { MemoryMapping } from "../devices/memory";
import {
  type BorderSampleOffset,
  isBorderSampleOffset,
  PENTAGON_VIDEO_PRESET,
  type VideoPreset,
} from "../devices/videoPresets";
import type { Snapshot } from "../files/snapshot";
import type { TapeState } from "../files/tape";
import { rasterTiming } from "../machine/config";
import { createCounters } from "../machine/counters";
import type { MachineOptions } from "../machine/machine";
import type { CreateStoreDeps, HostLoopLike, MachineLike } from "../store";
import type {
  Command,
  DriveUpdate,
  FromWorker,
  KeyboardCommand,
  MachineState,
} from "./protocol";

type LoopOptions = Parameters<
  NonNullable<CreateStoreDeps["hostLoopFactory"]>
>[1];
class RemoteKeyboard extends KeyboardDevice {
  private visual = new Set<SpectrumKey>();
  constructor(private readonly send: (input: KeyboardCommand) => void) {
    super();
  }
  override press(
    source: string,
    key: SpectrumKey | readonly SpectrumKey[],
  ): void {
    super.press(source, key);
    this.send({
      action: "press",
      source,
      keys: typeof key === "string" ? [key] : key,
    });
  }
  override pressExtended(
    source: string,
    key: SpectrumKey,
    shifted = true,
  ): void {
    // Local ownership supports host-key highlighting; worker owns sequence timing.
    super.press(source, ["CAPS_SHIFT", "SYMBOL_SHIFT"]);
    this.send({ action: "extended", source, key, shifted });
  }
  override release(source: string): void {
    super.release(source);
    this.send({ action: "release", source });
  }
  override releaseAll(): void {
    super.releaseAll();
    this.visual.clear();
    this.notify();
    this.send({ action: "releaseAll" });
  }
  override observeHostCapsLock(value: boolean): void {
    if (value === this.hostCapsLock) return;
    super.observeHostCapsLock(value);
    this.send({ action: "caps", value });
  }
  override get capsSyncActive(): boolean {
    return super.capsSyncActive;
  }
  override set capsSyncActive(value: boolean) {
    if (super.capsSyncActive === value) return;
    super.capsSyncActive = value;
    this.send({ action: "capsActive", value });
  }
  override toggleCapsLockTarget(): void {
    this.send({ action: "capsToggle" });
  }
  override isPressed(key: SpectrumKey): boolean {
    return this.visual.has(key);
  }
  update(state: MachineState): void {
    const changed =
      this.visual.size !== state.keys.length ||
      state.keys.some((key) => !this.visual.has(key)) ||
      this.romCapsLock !== state.romCapsLock;
    this.romCapsLock = state.romCapsLock;
    if (changed) {
      this.visual.clear();
      for (const key of state.keys) this.visual.add(key);
      this.notify();
    }
  }
}

// Keep unchanged drive and catalog identities stable for Solid consumers.
function mergeDrive(
  previous: DiskState | undefined,
  next: DriveUpdate,
): DiskState {
  if (!next.catalog && previous) {
    if (
      previous.id === next.id &&
      previous.name === next.name &&
      previous.dirty === next.dirty &&
      previous.dosEnabled === next.dosEnabled &&
      previous.romRequired === next.romRequired
    )
      return previous;
    return { ...next, catalog: previous.catalog };
  }
  return { ...next, catalog: next.catalog ?? [] };
}

/** UI-side snapshot and command adapter. The CPU and RAM exist only in the worker. */
export class WorkerMachine implements MachineLike {
  readonly deferredVideoConfiguration = true;
  private readonly worker: Worker;
  private options?: LoopOptions;
  private disposed = false;
  private running = false;
  private epoch = 0;
  private pendingTicks = 0;
  takeElapsedTicks(): number {
    const ticks = this.pendingTicks;
    this.pendingTicks = 0;
    return ticks;
  }
  private nextId = 0;
  private readonly pending = new Map<
    number,
    {
      resolve: (message: Extract<FromWorker, { type: "reply" }>) => void;
      reject: (error: Error) => void;
    }
  >();
  private pcmSink?: StereoSink;
  private audioEnabled = false;
  private freeRun = false;
  private border = true;
  private rgba: Uint8ClampedArray;
  private capture?: Uint8ClampedArray;
  private captureCompact = false;
  private capturedPlanes?: CaptureViews;
  private masks?: number[];
  private readonly visibility = () => {
    this.epoch++;
    this.fire({ type: "visible", value: !document.hidden });
  };
  readonly keyboard: RemoteKeyboard;
  readonly counters = createCounters();
  readonly cpu = { regs: { pc: 0 } };
  diskState?: DiskState;
  diskStates?: readonly [DiskState, DiskState];
  mouseAccessed = false;
  kempstonInput(input: KempstonInput) {
    this.fire({ type: "kempston", input });
  }
  readonly tape = { status: "No tape mounted." };
  tapeState: TapeState = {
    name: null,
    cursor: 0,
    catalog: [],
    status: "No tape mounted.",
  };
  frameCount = 0;
  framePosition = 0;
  cpu7: boolean;
  extendedMode = false;
  showTechnicalFields = true;
  cpuLoad: number | null = null;
  active48kMode: boolean;
  memoryMapping: MemoryMapping = { ramPage: 0, romPage: 0, screenPage: 5 };
  hasFrame = false;
  presentationVersion = 0;
  videoPreset: VideoPreset;
  private requestedPreset?: VideoPreset;
  private borderSampleOffsetPreference: BorderSampleOffset;
  get borderSampleOffset(): BorderSampleOffset {
    return this.borderSampleOffsetPreference;
  }
  get timing() {
    return rasterTiming(this.videoPreset);
  }
  get width() {
    return this.videoPreset.width;
  }
  get height() {
    return this.videoPreset.height;
  }
  constructor(
    options: Pick<
      MachineOptions,
      | "rom"
      | "cpu7"
      | "videoPreset"
      | "borderSampleOffset"
      | "mode48k"
      | "rtcEnabled"
    >,
  ) {
    this.videoPreset = options.videoPreset ?? PENTAGON_VIDEO_PRESET;
    this.borderSampleOffsetPreference = options.borderSampleOffset ?? "preset";
    if (!isBorderSampleOffset(this.borderSampleOffsetPreference))
      throw new RangeError("Invalid border colour delay");
    this.cpu7 = options.cpu7 ?? false;
    this.active48kMode = options.rom.length === 16384 || !!options.mode48k;
    this.rgba = new Uint8ClampedArray(this.width * this.height * 4);
    this.worker = new Worker(new URL("./machine.worker.ts", import.meta.url), {
      type: "module",
    });
    this.keyboard = new RemoteKeyboard((input) =>
      this.fire({ type: "keyboard", input }),
    );
    this.worker.onmessage = (event) => this.receive(event.data as FromWorker);
    this.worker.onerror = (event) =>
      this.fail(new Error(event.message || "Emulator worker failed"));
    this.worker.onmessageerror = () =>
      this.fail(new Error("Emulator worker message could not be decoded"));
    this.fire({
      type: "init",
      rom: options.rom,
      mode48k: options.mode48k,
      rtcEnabled: options.rtcEnabled,
      preset: this.videoPreset,
      borderSampleOffset: this.borderSampleOffsetPreference,
      turbo: this.cpu7,
      rawFrames: true,
    });
    document.addEventListener("visibilitychange", this.visibility);
    this.fire({ type: "visible", value: !document.hidden });
  }
  private request(
    command: Command,
  ): Promise<Extract<FromWorker, { type: "reply" }>> {
    if (this.disposed)
      return Promise.reject(new Error("Worker machine disposed"));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.worker.postMessage({ id, epoch: this.epoch, command });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  private fire(command: Command): void {
    void this.request(command).catch((error) => {
      if (!this.disposed) this.fail(error);
    });
  }
  private fail(error: Error): void {
    if (this.disposed) return;
    this.running = false;
    // Reject waiters and terminate a failed worker instead of silently losing state.
    this.dispose();
    this.options?.onError?.(error);
  }
  private applyVideoPreset(state: MachineState): void {
    if (!this.requestedPreset || state.videoPresetPending) return;
    this.videoPreset = this.requestedPreset;
    this.requestedPreset = undefined;
    this.capture = undefined;
    this.capturedPlanes = undefined;
    this.masks = undefined;
    this.hasFrame = false;
    this.rgba = new Uint8ClampedArray(this.width * this.height * 4);
  }
  private apply(state: MachineState): void {
    this.applyVideoPreset(state);
    this.mouseAccessed = state.mouseAccessed ?? false;
    if (this.diskState?.romRequired) this.running = false;
    this.frameCount = state.frameCount;
    this.framePosition = state.framePosition;
    this.counters.set(state.counters);
    this.cpu.regs.pc = state.pc;
    this.cpu7 = state.cpu7;
    this.extendedMode = !!state.extendedMode;
    this.showTechnicalFields = state.showTechnicalFields;
    this.cpuLoad = state.cpuLoad;
    this.active48kMode = state.active48kMode;
    this.memoryMapping = state.memoryMapping;
    this.tape.status = state.tape;
    this.keyboard.update(state);
    this.options?.onFps?.(state.fps);
  }
  private receive(message: FromWorker): void {
    if (this.disposed) return;
    // Execution belongs to this machine even if its presentation epoch is old.
    // Every snapshot carries a delta exactly once, including command replies.
    if ("state" in message && message.state) {
      this.pendingTicks += message.state.tickDelta;
      // Media deltas arrive in worker order, even across obsolete video epochs.
      const [a, b] = message.state.disks;
      const first = mergeDrive(this.diskStates?.[0], a);
      const second = mergeDrive(this.diskStates?.[1], b);
      if (first !== this.diskStates?.[0] || second !== this.diskStates?.[1]) {
        this.diskStates = [first, second];
        this.diskState = first;
      }
      if (message.state.tapeState) {
        const { catalog, ...state } = message.state.tapeState;
        const previous = this.tapeState;
        if (
          catalog ||
          state.name !== previous.name ||
          state.status !== previous.status ||
          state.cursor !== previous.cursor
        ) {
          this.tapeState = { ...state, catalog: catalog ?? previous.catalog };
          this.tape.status = state.status;
        }
      }
    }
    if (message.type === "reply") {
      const waiting = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) waiting?.reject(new Error(message.error));
      else {
        if (message.state && message.epoch === this.epoch)
          this.apply(message.state);
        waiting?.resolve(message);
      }
      this.options?.onUpdate?.();
      return;
    }
    if (message.type === "error") {
      this.fail(new Error(message.error));
      return;
    }
    if (message.type === "audio") {
      try {
        if (
          message.epoch === this.epoch &&
          this.audioEnabled &&
          this.running &&
          !this.freeRun
        )
          this.pcmSink?.(message.bytes, message.length, message.sampleRate);
      } finally {
        this.worker.postMessage({ recycle: "audio", bytes: message.bytes }, [
          message.bytes.buffer,
        ]);
      }
      return;
    }
    if (message.type === "frame") {
      // A paused command still completed if a newer epoch superseded its pixels.
      if (message.id !== undefined) {
        const { id, epoch, state } = message;
        this.pending.get(id)?.resolve({ type: "reply", id, epoch, state });
        this.pending.delete(id);
      }
      // A single step can cross the boundary and deliver a complete new frame.
      if (message.epoch === this.epoch) this.applyVideoPreset(message.state);
      let presented = false;
      try {
        if (
          message.epoch !== this.epoch ||
          (message.compact && !message.raw) ||
          (message.raw && message.compact
            ? message.bytes.length <
              compactCaptureMinimum(this.timing.pixelsPerFrame)
            : message.bytes.length !==
              (message.raw
                ? captureByteLength(this.timing.pixelsPerFrame)
                : this.rgba.length))
        )
          return;
        presented = true;
        if (message.raw) {
          const compact = !!message.compact;
          if (
            !this.capture ||
            this.captureCompact !== compact ||
            (compact
              ? this.capture.length < message.bytes.length
              : this.capture.length !== message.bytes.length)
          ) {
            this.capture = new Uint8ClampedArray(
              compact ? message.bytes.buffer.byteLength : message.bytes.length,
            );
            this.capturedPlanes = (
              compact ? compactCaptureViews : captureViews
            )(this.capture, this.timing.pixelsPerFrame);
            this.captureCompact = compact;
          }
          this.capture.set(message.bytes);
          this.capturedPlanes?.refresh(
            compact ? message.bytes.length : undefined,
          );
        } else {
          this.capture = undefined;
          this.capturedPlanes = undefined;
          this.rgba.set(message.bytes);
        }
        this.hasFrame = true;
        this.presentationVersion++;
        this.apply(message.state);
        this.options?.onUpdate?.();
      } finally {
        if (!presented) this.options?.onUpdate?.();
        this.worker.postMessage(
          { recycle: "frame", bytes: message.bytes, presented },
          [message.bytes.buffer],
        );
      }
    } else if (message.epoch === this.epoch) {
      this.apply(message.state);
      this.options?.onUpdate?.();
    } else this.options?.onUpdate?.();
  }
  createLoop(options: LoopOptions): HostLoopLike {
    this.options = options;
    this.setFreeRun(options.freeRun?.() ?? false);
    return {
      start: () => {
        this.running = true;
        this.fire({ type: "run", value: true });
      },
      pause: () => {
        if (this.running)
          void this.pauseExecution().catch((error) => {
            if (!this.disposed) this.fail(error);
          });
      },
      dispose: () => {}, // Machine lifetime is independent of pacing-adapter replacement.
      isRunning: () => this.running,
    };
  }
  setPcmSink(sink?: StereoSink): void {
    this.pcmSink = sink;
  }
  configureSound(settings: SoundSettings, sampleRate: number): void {
    this.fire({ type: "sound", settings, sampleRate });
  }
  setAudioEnabled(value: boolean): void {
    if (value !== this.audioEnabled) {
      this.audioEnabled = value;
      this.epoch++;
      this.fire({ type: "audio", value });
    }
  }
  setFreeRun(value: boolean): void {
    if (value !== this.freeRun) {
      this.freeRun = value;
      this.epoch++;
      this.fire({ type: "freeRun", value });
    }
  }
  setShowBorder(value: boolean): void {
    if (value !== this.border) {
      this.border = value;
      this.epoch++;
      this.fire({ type: "border", value });
    }
  }
  setBorderSampleOffset(value: BorderSampleOffset): void {
    if (!isBorderSampleOffset(value))
      throw new RangeError("Invalid border colour delay");
    if (value === this.borderSampleOffsetPreference) return;
    this.borderSampleOffsetPreference = value;
    this.fire({ type: "borderSampleOffset", value });
  }
  setShowTechnicalFields(value: boolean): void {
    if (value !== this.showTechnicalFields) {
      this.showTechnicalFields = value;
      this.epoch++;
      this.fire({ type: "technicalFields", value });
    }
  }
  set48kMode(value: boolean): void {
    this.fire({ type: "mode48k", value });
  }
  setExtendedMode(value: boolean): void {
    this.fire({ type: "extendedMode", value });
  }
  setRtcEnabled(value: boolean): void {
    this.fire({ type: "rtcEnabled", value });
  }
  setTurbo(value: boolean): void {
    this.fire({ type: "turbo", value });
  }
  setReset(value: boolean): void {
    if (value) this.mouseAccessed = false;
    this.epoch++;
    this.fire({ type: "reset", value });
  }
  setVideoPreset(preset: VideoPreset): void {
    this.epoch++;
    this.requestedPreset = preset;
    this.fire({ type: "video", preset });
  }
  async setDosRom(bytes: Uint8Array | null): Promise<void> {
    await this.request({ type: "dosRom", bytes });
  }
  async takeSnapshot() {
    const reply = await this.request({ type: "snapshotTake" });
    if (!reply.image) throw Error("Snapshot capture failed.");
    return reply.image;
  }
  async runSnapshot(image: Snapshot) {
    this.epoch++;
    await this.request({ type: "snapshotRun", image });
  }
  async pressDiskMagic(): Promise<void> {
    await this.request({ type: "diskMagic" });
  }
  async createDisk(drive: DiskDrive): Promise<void> {
    await this.request({ type: "diskCreate", drive });
  }
  async mountDisk(
    bytes: Uint8Array,
    id: string,
    name: string,
    autoRun = true,
    dirty = false,
    drive: DiskDrive = 0,
  ): Promise<void> {
    if (autoRun) this.epoch++;
    await this.request({
      type: "diskMount",
      bytes,
      id,
      name,
      autoRun,
      dirty,
      drive,
    });
  }
  async runDisk(index: number, drive: DiskDrive = 0): Promise<void> {
    this.epoch++;
    await this.request({ type: "diskRun", index, drive });
  }
  async ejectDisk(drive: DiskDrive = 0): Promise<void> {
    await this.request({ type: "diskEject", drive });
  }
  async exportDisk(saved = true, drive: DiskDrive = 0): Promise<Uint8Array> {
    const reply = await this.request({ type: "diskExport", saved, drive });
    if (!reply.memory) throw new Error("No disk returned.");
    return reply.memory;
  }
  async mountTape(bytes: Uint8Array, name: string): Promise<void> {
    await this.request({ type: "tapeMount", bytes, name });
  }
  async runTape(index: number): Promise<void> {
    this.epoch++;
    await this.request({ type: "tapeRun", index });
  }
  async seekTape(index: number): Promise<void> {
    await this.request({ type: "tapeSeek", index });
  }
  async ejectTape(): Promise<void> {
    await this.request({ type: "tapeEject" });
  }
  async loadTape(bytes: Uint8Array, name: string): Promise<void> {
    this.epoch++;
    await this.request({ type: "tape", bytes, name });
  }
  advancePixels(_count: number): number {
    throw new Error("Worker execution is asynchronous; use stepPixels");
  }
  advanceFrame(): void {
    this.fire({ type: "step" });
  }
  /** Debugger-facing pause acknowledgment contains one coherent stopped state. */
  async pauseExecution(): Promise<MachineState> {
    this.running = false;
    this.epoch++;
    const result = await this.request({ type: "run", value: false });
    if (!result.state)
      throw new Error("Worker did not acknowledge stopped state");
    return result.state;
  }
  async stepPixels(pixels: number): Promise<void> {
    await this.request({ type: "step", pixels });
  }
  async inspectMemory(address: number, length: number): Promise<Uint8Array> {
    const result = await this.request({ type: "inspect", address, length });
    if (!result.memory)
      throw new Error("Worker did not return requested memory");
    return result.memory;
  }
  renderFrame(showBorder = this.border, target = this.rgba): Uint8ClampedArray {
    if (this.capturedPlanes) {
      this.masks ??= createRasterMasks(this.videoPreset);
      return renderCapturedFrame(
        this.capturedPlanes,
        this.masks,
        target,
        this.showTechnicalFields ? showBorder : true,
        this.showTechnicalFields,
      );
    }
    if (target !== this.rgba) target.set(this.rgba);
    return target;
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.running = false;
    document.removeEventListener("visibilitychange", this.visibility);
    this.worker.terminate();
    for (const waiting of this.pending.values())
      waiting.reject(new Error("Worker machine disposed"));
    this.pending.clear();
  }
}
