import { Z80Cpu } from "@dcorp80/z80cpu";
import { AySynth } from "../audio/aySynth";
import {
  SoundMixer,
  type SoundSettings,
  type StereoSink,
} from "../audio/mixer";
import { AyDevice } from "../devices/ay";
import {
  BetaDisk,
  type DiskDrive,
  type DiskMetadata,
} from "../devices/betaDisk";
import { BorderDevice, type FeBatch } from "../devices/border";
import { GlukRtc } from "../devices/glukRtc";
import { KempstonDevice, type KempstonInput } from "../devices/kempston";
import { KeyboardDevice } from "../devices/keyboard";
import { Mcu } from "../devices/mcu";
import { BankedMemory } from "../devices/memory";
import { NmiController } from "../devices/nmi";
import { PortFeInputDevice } from "../devices/portFeInput";
import { ServiceDevice } from "../devices/service";
import {
  type CpuMemoryBus,
  InterruptModeLatch,
  SnapshotTransaction,
} from "../devices/snapshot";
import { type RasterVideo, TimedVideo } from "../devices/video";
import {
  type BorderSampleOffset,
  isBorderSampleOffset,
  MAX_BORDER_SAMPLE_OFFSET_TICKS,
  type VideoPreset,
  validateVideoPreset,
} from "../devices/videoPresets";
import type { Snapshot } from "../files/snapshot";
import { Spectrum48CapsLock } from "../rom/spectrum48CapsLock";
import { TapeDeck } from "../rom/tapeDeck";
import { TrdosService } from "../rom/trdos";
import {
  CPU_LOAD_SAMPLE_FRAMES,
  MACHINE_CONFIG,
  type MachineModel,
  machinePreset,
  type RasterTiming,
  rasterTiming,
} from "./config";
import { Counter, createCounters } from "./counters";
import { type ClockContext, type Device, DeviceBus } from "./devices";
import { IO_MAX_BATCH_TICKS } from "./ioCapture";

// Z80 outputPins are active high. Floating strobes have their assertion
// bits clear, but cannot supply the inactive level of a new request edge.
const M1 = 0x01,
  MREQ = 0x02,
  RD = 0x04,
  WR = 0x08,
  IORQ = 0x10,
  RFSH = 0x20;
const UNDEFINED_MREQ_RD = 0x40,
  UNDEFINED_IORQ_WR = 0x80;

export interface MachineOptions {
  model?: MachineModel;
  rom: Uint8Array;
  cpu7?: boolean;
  mode48k?: boolean;
  rtcEnabled?: boolean;
  videoPreset?: VideoPreset;
  borderSampleOffset?: BorderSampleOffset;
  lateInt?: boolean;
  devices?: readonly Device[];
  videoFactory?: (videoPreset: VideoPreset) => RasterVideo;
  showTechnicalFields?: boolean;
}

export class Machine implements ClockContext {
  readonly model: MachineModel;
  readonly config: {
    readonly id: string;
    readonly label: string;
    readonly slotHz: number;
    readonly borderPort: { readonly mask: number; readonly value: number };
  };
  videoPreset: VideoPreset;
  timing: RasterTiming;
  get width(): number {
    return this.videoPreset.width;
  }
  get height(): number {
    return this.videoPreset.height;
  }
  readonly cpu = new Z80Cpu();
  readonly memory: BankedMemory;
  readonly mcu: Mcu;
  readonly ay: AyDevice;
  readonly aySynth: AySynth;
  private readonly mixer: SoundMixer;
  private borderFrameOffset = 0;
  private borderSampleOffsetPreference: BorderSampleOffset;
  get borderSampleOffset(): BorderSampleOffset {
    return this.borderSampleOffsetPreference;
  }
  setBorderSampleOffset(value: BorderSampleOffset): void {
    if (!isBorderSampleOffset(value))
      throw new RangeError("Invalid border colour delay");
    if (value === this.borderSampleOffsetPreference) return;
    // Finish elapsed samples with their old delay before changing presentation.
    this.flushAudio();
    this.borderSampleOffsetPreference = value;
  }
  /** Raw elapsed colours, independent of the selected presentation offset. */
  private readonly borderHistory = new Uint8Array(
    MAX_BORDER_SAMPLE_OFFSET_TICKS,
  );
  private borderCapturedEnd = 0;
  private borderOutputTail = 0;
  private captureBorderOutput(start: number, end: number, color: number): void {
    start = Math.max(start, this.borderCapturedEnd);
    end = Math.min(end, this.videoPreset.pixelsPerFrame);
    if (end <= start) return;
    // Live offset changes affect only positions that have not been captured.
    if (start > this.borderCapturedEnd)
      this.video.captureBorderSpan(
        this.borderCapturedEnd,
        start,
        this.borderOutputTail,
      );
    this.video.captureBorderSpan(start, end, color);
    this.borderCapturedEnd = end;
    this.borderOutputTail = color;
  }
  private readonly consumeFe = (batch: FeBatch) => {
    let start = 0;
    let value = batch.initialValue & 7;
    const offset = this.borderFrameOffset;
    const delay =
      this.borderSampleOffsetPreference === "preset"
        ? this.videoPreset.borderSampleOffsetTicks
        : this.borderSampleOffsetPreference;
    // Coalesce the history prefix with the first batch span when colours match.
    let pendingStart = 0,
      pendingEnd = 0,
      pendingColor = 0;
    const emit = (from: number, to: number, color: number) => {
      if (to <= from) return;
      if (
        pendingEnd > pendingStart &&
        pendingEnd === from &&
        pendingColor === color
      )
        pendingEnd = to;
      else {
        this.captureBorderOutput(pendingStart, pendingEnd, pendingColor);
        pendingStart = from;
        pendingEnd = to;
        pendingColor = color;
      }
    };
    const history = this.borderHistory;
    const historySize = history.length;
    for (let i = 0; i < Math.min(delay, batch.duration); i++)
      emit(offset + i, offset + i + 1, history[historySize - delay + i]);
    if (batch.duration > 0 && batch.duration < historySize)
      history.copyWithin(0, batch.duration);
    const capture = (end: number) => {
      if (end <= start) return;
      emit(
        offset + start + delay,
        offset + Math.min(end + delay, batch.duration),
        value,
      );
      // Endpoint writes and empty flushes do not enter elapsed history.
      const historyStart = Math.max(0, historySize - batch.duration + start);
      const historyEnd = Math.min(
        historySize,
        historySize - batch.duration + end,
      );
      if (historyEnd > historyStart)
        history.fill(value, historyStart, historyEnd);
    };
    for (let i = 0; i < batch.count; i++) {
      const color = batch.value[i] & 7;
      if (color === value) continue;
      const end = batch.time[i];
      capture(end);
      start = end;
      value = color;
    }
    capture(batch.duration);
    this.captureBorderOutput(pendingStart, pendingEnd, pendingColor);
    this.borderFrameOffset += batch.duration;
    this.mixer.consume(batch);
  };
  /** Flush a partial audio batch before host playback state changes. */
  flushSound(): void {
    this.flushAudio();
  }
  setPcmSink(sink?: StereoSink): void {
    this.mixer.setSink(sink);
  }
  configureSound(settings: SoundSettings, sampleRate: number): void {
    const rateChanged = sampleRate !== this.mixer.sampleRate;
    if (
      rateChanged &&
      (!Number.isSafeInteger(sampleRate) ||
        sampleRate < 8000 ||
        sampleRate > 192000)
    )
      throw new RangeError("Unsupported audio sample rate");
    if (rateChanged || this.ay.enabled !== settings.ayEnabled)
      this.flushAudio();
    if (rateChanged) {
      this.mixer.setSampleRate(sampleRate);
      this.aySynth.setSampleRate(sampleRate);
    }
    this.ay.enabled = settings.ayEnabled;
    this.mixer.configure(settings);
  }
  /** Monotonic 7 MHz time; independent of raster rephasing and reporting deltas. */
  private elapsedTicks = 0;
  private nextAudioFlush = IO_MAX_BATCH_TICKS;
  // One adapter per machine; reads observe live mode, paging and rebuilt buses.
  private readonly videoMemory: Pick<DeviceBus, "readMemory"> = {
    readMemory: (address) => {
      if (this.video.extendedMode)
        return this.memory.readExtendedScreen(address);
      return this.memory.expanded
        ? this.memory.readScreen(address)
        : this.bus.readMemory(address);
    },
  };
  readonly border: BorderDevice;
  readonly rtc = new GlukRtc();
  setRtcEnabled(enabled: boolean): void {
    this.rtc.enabled = enabled;
  }
  readonly kempston = new KempstonDevice(() => this.disk.dosEnabled);
  kempstonInput(input: KempstonInput) {
    this.kempston.input(input);
  }
  get mouseAccessed() {
    return this.kempston.mouseAccessed;
  }
  readonly keyboard = new KeyboardDevice();
  readonly portFeInput = new PortFeInputDevice();
  readonly disk: BetaDisk;
  readonly dos: TrdosService;
  get diskState() {
    return this.disk.stateFor(0);
  }
  get diskStates() {
    return this.disk.states;
  }
  readonly tapes: TapeDeck;
  readonly interruptMode = new InterruptModeLatch();
  takeSnapshot() {
    return new SnapshotTransaction(this).execute();
  }
  runSnapshot(image: Snapshot) {
    new SnapshotTransaction(this, image).execute();
  }
  readonly service: ServiceDevice;
  get tape() {
    return this.tapes.user;
  }
  get tapeState() {
    return this.tape.state;
  }
  video: RasterVideo;
  bus: DeviceBus;
  readonly counters = createCounters();
  framePosition = 0;
  private pendingTicks = 0;
  /** Reporting delta, accumulated once per execution chunk, never per slot. */
  takeElapsedTicks(): number {
    const ticks = this.pendingTicks;
    this.pendingTicks = 0;
    return ticks;
  }
  private turbo: boolean;
  private interruptPosition = 0;
  private nextInterruptPosition = 0;
  private flashPosition = 0;
  private sampledInterrupt = false;
  private haltedSlots = 0;
  private loadSampleFrames = 0;
  /** Active fraction over the last completed sampling window, in percent. */
  cpuLoad: number | null = null;
  /** T-states lost to clock holds in the last complete Lviv frame. */
  contentionTStates: number | null = null;
  private frameStartEdges = 0;
  private requestedTurbo: boolean;
  private mode48k: boolean;
  readonly deferredVideoConfiguration = true;
  private pendingPreset?: VideoPreset;
  private flashClocked = false;
  readonly nmi = new NmiController();
  private resetHeld = false;
  private resetHalfCycles = 0;
  private previousPins = 0;
  private lvivClockHigh = false;
  private interruptRemaining = 0;
  private readonly extraDevices: readonly Device[];
  private readonly defaultVideoFactory: boolean;
  private readonly videoFactory: (preset: VideoPreset) => RasterVideo;
  private technicalFields: boolean;
  get showTechnicalFields(): boolean {
    return this.technicalFields;
  }
  setShowTechnicalFields(enabled: boolean): void {
    this.technicalFields = enabled;
    this.video.showTechnicalFields = enabled;
  }
  private configureVideo(video: RasterVideo): void {
    video.showTechnicalFields = this.technicalFields;
    // Injected devices can observe reads or alter capture timing. Keep their
    // generic scheduling and read side effects even in the compact display.
    video.setReadSuppressionAllowed?.(
      this.model === "pentagon" &&
        this.defaultVideoFactory &&
        this.extraDevices.length === 0,
    );
  }
  private clocks: {
    divider: number;
    remaining: number;
    tick: (ctx: ClockContext) => void;
  }[];

  constructor(options: MachineOptions) {
    this.model = options.model ?? "pentagon";
    this.videoPreset = machinePreset(this.model, options.videoPreset);
    validateVideoPreset(this.videoPreset);
    this.borderSampleOffsetPreference = options.borderSampleOffset ?? "preset";
    if (!isBorderSampleOffset(this.borderSampleOffsetPreference))
      throw new RangeError("Invalid border colour delay");
    this.timing = rasterTiming(this.videoPreset);
    this.extraDevices = options.devices ?? [];
    this.defaultVideoFactory = options.videoFactory === undefined;
    this.videoFactory =
      options.videoFactory ??
      ((preset) =>
        new TimedVideo(preset, {
          flashPostprocessing: this.extraDevices.length === 0,
          eff7: this.model === "pentagon",
        }));
    this.technicalFields = options.showTechnicalFields ?? true;
    this.turbo = this.model === "pentagon" && !!options.cpu7;
    this.requestedTurbo = this.turbo;
    this.mode48k = options.mode48k ?? false;
    this.memory = new BankedMemory(options.rom);
    this.mixer = new SoundMixer(true);
    const synth = new AySynth();
    this.aySynth = synth;
    synth.setSink((block) => this.mixer.captureAy(block));
    this.ay = new AyDevice(
      () => this.elapsedTicks,
      (batch) => synth.process(batch),
    );
    this.config =
      this.model === "lviv"
        ? {
            ...MACHINE_CONFIG,
            id: "lviv",
            label: this.memory.expanded ? "Lviv 128K" : "Lviv 48K",
          }
        : this.memory.expanded
          ? {
              ...MACHINE_CONFIG,
              id: "uncontended-128k",
              label: "128K · no contention",
            }
          : MACHINE_CONFIG;
    this.tapes = new TapeDeck(
      this.memory,
      this.keyboard,
      () => this.active48kMode,
      () => this.mode48k,
      (rewindUserTape) => {
        this.applyReset(true, rewindUserTape);
        this.applyReset(false, rewindUserTape);
      },
    );
    this.disk = new BetaDisk(
      () => this.elapsedTicks,
      this.memory,
      (active) => {
        this.kempston.clearButtons();
        this.service.dosChanged(active);
      },
      this.nmi,
    );
    this.dos = new TrdosService(this.memory, this.disk, (bytes) =>
      this.tapes.startDisk(bytes),
    );
    this.service = new ServiceDevice(
      this.memory,
      this.disk,
      this.dos,
      this.tapes,
      new Spectrum48CapsLock(this.memory, this.keyboard),
    );
    this.rtc.enabled = options.rtcEnabled ?? true;
    this.mcu = new Mcu(this.memory, () => this.service.romChanged());
    this.mcu.reset(this.mode48k ? 0x30 : 0);
    this.border = new BorderDevice(
      this.config.borderPort.mask,
      this.config.borderPort.value,
      () => this.elapsedTicks,
    );
    this.video = this.videoFactory(this.videoPreset);
    this.configureVideo(this.video);
    this.updateInterruptPosition(options.lateInt);
    this.bus = this.createBus(this.video);
    this.clocks = this.bus.clocks.map((h) => ({
      divider: h.divider,
      remaining: h.phase,
      tick: h.tick,
    }));
    this.counters[Counter.h] =
      this.video.hPositions[this.framePosition % this.videoPreset.width];
    this.counters[Counter.v] = this.video.vPositions[this.framePosition >>> 3];
    // A fresh core starts at PC=0 in its reset architectural state.
    // Cold boot reconstructs the core and all devices instead of patching registers.
    this.cpu.bus.nRESET = 1;
    this.cpu.bus.nWAIT = 1;
    this.cpu.bus.nBUSRQ = 1;
    this.cpu.bus.nINT = 1;
  }
  private createBus(video: RasterVideo): DeviceBus {
    return new DeviceBus([
      this.memory,
      this.disk,
      this.service,
      ...(this.memory.expanded ? [this.mcu] : []),
      this.ay,
      this.border,
      this.keyboard,
      this.kempston,
      this.rtc,
      this.portFeInput,
      video,
      ...this.extraDevices,
    ]);
  }
  get videoPresetPending(): boolean {
    return this.pendingPreset !== undefined;
  }
  /** Finish the active raster first. Repeated selections replace the request. */
  setVideoPreset(preset: VideoPreset): void {
    if (this.model === "lviv") return;
    validateVideoPreset(preset);
    this.flushAudio();
    if (this.framePosition !== 0) {
      this.pendingPreset = preset;
      return;
    }
    this.applyVideoPreset(preset);
  }

  private applyVideoPreset(preset: VideoPreset): void {
    const video = this.videoFactory(preset);
    video.extendedMode = this.video.extendedMode;
    this.configureVideo(video);
    const bus = this.createBus(video);
    const clocks = bus.clocks.map(
      (h) =>
        this.clocks.find((old) => old.tick === h.tick) ?? {
          divider: h.divider,
          remaining: h.phase,
          tick: h.tick,
        },
    );
    this.pendingPreset = undefined;
    this.videoPreset = preset;
    this.timing = rasterTiming(preset);
    this.video = video;
    this.updateInterruptPosition();
    this.bus = bus;
    this.clocks = clocks;
    this.sampledInterrupt = false;
    this.haltedSlots = 0;
    this.loadSampleFrames = 0;
    this.cpuLoad = null;
    this.interruptRemaining = 0;
    this.cpu.bus.nINT = 1;
    this.counters[Counter.h] = video.hPositions[0];
    this.counters[Counter.v] = video.vPositions[0];
  }

  get frameCount(): number {
    return this.counters[Counter.frames];
  }
  get cpu7(): boolean {
    return this.turbo;
  }
  get hasFrame(): boolean {
    return this.video.hasFrame;
  }
  /** Resolve counter wiring once, including V advance within a raster line. */
  private positionForCounter(line: number, x: number): number {
    const { width, height } = this.videoPreset;
    for (let y = 0; y < height; y++) {
      const position = y * width + x;
      if (this.video.vPositions[position >>> 3] === line) return position;
    }
    throw new Error("Video counter does not contain the requested trigger");
  }
  setLateInt(enabled: boolean): void {
    if (this.model === "lviv") this.updateInterruptPosition(enabled);
  }
  private updateInterruptPosition(lateInt = false): void {
    const p = this.videoPreset;
    // Lviv normally triggers at V advance (H=160). H=0 follows 64 T-states later.
    const h = this.model === "lviv" && lateInt ? 0 : p.vAdvance;
    const x = ((h - p.hOrigin + p.width / 2) % (p.width / 2)) * 2;
    this.nextInterruptPosition = this.positionForCounter(p.interruptLine, x);
    this.flashPosition = this.positionForCounter(
      p.flashLine,
      this.video.advanceX,
    );
  }
  get memoryMapping() {
    return this.memory.mapping;
  }
  get active48kMode(): boolean {
    return !this.memory.expanded || (this.mcu.latch & 0x30) === 0x30;
  }
  /** Select the ROM and paging lock to apply on the next reset. */
  set48kMode(enabled: boolean): void {
    this.mode48k = enabled;
  }
  setTurbo(enabled: boolean): void {
    if (this.model === "pentagon") this.requestedTurbo = enabled;
  }

  /** A press asserts immediately; even a brief tap spans six CPU edges. */
  setReset(pressed: boolean): void {
    this.applyReset(pressed, true);
  }
  private applyReset(pressed: boolean, rewindUserTape: boolean): void {
    if (pressed && !this.resetHeld) {
      this.nmi.reset();
      this.interruptMode.reset();
      this.resetHalfCycles = 6;
      this.mcu.reset(this.mode48k ? 0x30 : 0);
      this.rtc.reset();
      this.video.extendedMode = false;
      this.disk.reset();
      this.kempston.reset();
      this.service.reset(rewindUserTape);
    }
    this.resetHeld = pressed;
    if (pressed) {
      this.cpu.bus.nRESET = 0;
      this.ay.setReset(true);
    } else if (this.resetHalfCycles === 0 && !this.cpu.bus.nRESET)
      this.releaseReset(this.cpu.bus);
  }
  private releaseReset(b: Z80Cpu["bus"]): void {
    // Hold peripheral latches clear by inhibiting CPU strobes throughout RESET.
    // Sample the final levels so a carried request cannot become a fresh edge.
    this.previousPins = b.outputPins;
    this.interruptMode.reset();
    b.nRESET = 1;
    this.ay.setReset(false);
  }

  setDosRom(bytes: Uint8Array | null): void {
    this.disk.setRom(bytes);
  }
  pressDiskMagic(): void {
    if (this.cpu.bus.nRESET) this.disk.pressMagic();
  }
  /** Pulse at a non-prefix opcode read, before the CPU samples interrupts.
   * The next M1 memory read is discarded, even if its address is 0066h. */
  signalNmi(halted = false): void {
    this.nmi.pulse(halted);
    this.cpu.nmi();
  }
  createDisk(drive: DiskDrive): void {
    this.disk.createDisk(drive);
  }
  mountDisk(
    bytes: Uint8Array,
    id: string,
    name: string,
    autoRun = true,
    dirty = false,
    drive: DiskDrive = 0,
    metadata?: DiskMetadata,
  ): void {
    this.dos.mount(bytes, id, name, autoRun, dirty, drive, metadata);
  }
  ejectDisk(drive: DiskDrive = 0): void {
    this.disk.eject(drive);
  }
  exportDisk(saved = true, drive: DiskDrive = 0): Uint8Array {
    return this.disk.exportImage(saved, drive);
  }
  runDisk(index: number, drive: DiskDrive = 0): void {
    this.dos.run(index, drive);
  }
  mountTape(bytes: Uint8Array, name: string): void {
    this.tapes.mount(bytes, name);
  }
  runTape(index: number): void {
    this.tapes.run(index);
  }
  seekTape(index: number): void {
    this.tape.seek(index);
  }
  ejectTape(): void {
    this.tape.eject();
  }
  loadTape(bytes: Uint8Array, name: string, reset = false): void {
    this.tapes.load(bytes, name, reset);
  }

  /** Sample every half-cycle, including the rising edge inside a Turbo slot. */
  private samplePins(b: Z80Cpu["bus"], pins: number): void {
    if (pins === M1 && this.nmi.pending) this.nmi.latchAddress(b.addr);
    if (
      !(pins & IORQ) ||
      this.previousPins & (IORQ | UNDEFINED_IORQ_WR) ||
      !b.nRESET
    )
      return;
    // Port reads can consume data. A later exception must not replay this
    // strobe when the same slot is retried. MREQ remains independently retryable.
    this.previousPins |= IORQ;
    if (pins & M1) {
      this.bus.acknowledgeInterrupt();
      b.data = 255;
      this.interruptRemaining = 0;
      b.nINT = 1;
      return;
    } else if (b.addr !== undefined) {
      if (pins & RD) {
        b.data = this.bus.readCpuIo(b.addr);
      } else if (pins & WR && b.data !== undefined)
        this.bus.writeIo(b.addr, b.data);
    }
  }

  private cpuEdge(b: Z80Cpu["bus"]): void {
    this.cpu.clockEdge();
    if (b.nRESET === 0) {
      if (this.resetHalfCycles > 0) this.resetHalfCycles--;
      if (!this.resetHeld && this.resetHalfCycles === 0) this.releaseReset(b);
    }

    this.counters[Counter.cpuEdges]++;
  }

  private nmiFetch(address: number, bus: CpuMemoryBus): number {
    const nmi = this.nmi;
    if (!nmi.waiting) {
      // MREQ + RD qualify the latched address before this read selects its byte.
      nmi.consumeVector();
      return bus.readCpuMemory(address, true, this.cpu);
    }
    // Paging and service traps must run first. A capture racing DOS entry
    // can cancel its request while this very opcode is being resolved.
    const byte = bus.readCpuMemory(address, true, this.cpu);
    const halted = this.cpu.bus.nHALT === 0;
    if (
      nmi.waiting &&
      !this.service.routineActive &&
      (halted || this.interruptMode.canSignalAfter(byte))
    )
      this.signalNmi(halted || this.interruptMode.decodesHalt(byte));
    return byte;
  }

  /** Only the first qualified read clocks M1 observers and service devices. */
  private readCpu(
    b: Z80Cpu["bus"],
    address: number,
    pins: number,
    bus: CpuMemoryBus,
  ): void {
    const opcode = (pins & M1) !== 0;
    if (opcode && this.nmi.discarding) {
      this.nmi.discard();
      this.service.suspend();
      b.data = bus.readDiscardedM1(address);
      return;
    }
    b.data =
      opcode && this.nmi.pending
        ? this.nmiFetch(address, bus)
        : bus.readCpuMemory(address, opcode, this.cpu);
    if (opcode && b.nHALT !== 0) this.interruptMode.observe(b.data);
  }

  private resolveLvivMemory(
    b: Z80Cpu["bus"],
    pins: number,
    bus: CpuMemoryBus,
  ): void {
    if (!b.nRESET || !(pins & MREQ) || b.addr === undefined) return;
    if (pins & RD) {
      if ((this.previousPins & (MREQ | RD)) !== (MREQ | RD))
        this.readCpu(b, b.addr, pins, bus);
      // ROM and RAM drive every slot. The snapshot adapter supplies a
      // single reply per strobe, retained on the data bus until RD ends.
      else if (bus === this.bus) b.data = this.bus.readCpuLevel(b.addr);
    } else if (pins & WR && b.data !== undefined) {
      // The snapshot adapter counts stack pushes, not active WR slots.
      if (bus === this.bus || (this.previousPins & (MREQ | WR)) !== (MREQ | WR))
        bus.writeMemory(b.addr, b.data);
    }
  }

  /** Sample the resolved bus at the slot boundary. The latch forces CLK
   * high even when the divider falls. No CPU phase read or WAIT is needed. */
  private clockLviv(b: Z80Cpu["bus"], slot: number, paper: boolean): void {
    const address = b.addr;
    // CLK is already high on odd slots, including F. Only an even
    // slot before C can suppress a falling edge. Sample live MREQ last.
    const high =
      (slot & 1) !== 0 ||
      (paper &&
        slot < 0xc &&
        address !== undefined &&
        (address & 0x4000) !== 0 &&
        (!(address & 0x8000) || (this.mcu.latch & 1) !== 0) &&
        !(b.outputPins & MREQ));
    if (this.lvivClockHigh === high) return;
    this.lvivClockHigh = high;
    this.cpuEdge(b);
  }

  private flushAudio(): void {
    this.ay.flush();
    this.border.flush(this.elapsedTicks, this.consumeFe);
    this.nextAudioFlush = this.elapsedTicks + IO_MAX_BATCH_TICKS;
  }

  /** A request may span multiple frame sizes and video buses. */
  advancePixels(
    count: number,
    memoryBus?: CpuMemoryBus,
    maskInterrupt = false,
  ): number {
    if (!Number.isSafeInteger(count) || count < 0)
      throw new RangeError("Pixel count must be a nonnegative safe integer");
    const framesBefore = this.frameCount;
    while (count > 0) {
      const slots = Math.min(
        count,
        this.timing.pixelsPerFrame - this.framePosition,
      );
      this.advanceRaster(slots, memoryBus ?? this.bus, maskInterrupt);
      count -= slots;
      if (this.framePosition === 0 && this.pendingPreset)
        this.applyVideoPreset(this.pendingPreset);
    }
    return this.frameCount - framesBefore;
  }

  /** Geometry, bus and clock hooks stay fixed until the frame ends. */
  private advanceRaster(
    count: number,
    bus: CpuMemoryBus,
    maskInterrupt: boolean,
  ): void {
    const lviv = this.model === "lviv";
    const video = this.video;
    const service = this.service;
    const videoMemory = this.videoMemory;
    const counters = this.counters;
    const clocks = this.clocks;
    // Only the default video supplies this known eight-slot clock.
    const symbolClock =
      this.defaultVideoFactory && clocks.length === 1 ? clocks[0] : undefined;
    const { width, pixelsPerFrame } = this.videoPreset;
    const { hPositions, vPositions } = video;
    // Latch once per raster so toggling between the two triggers cannot
    // skip or duplicate INT, even when stepping a partial frame.
    if (this.framePosition === 0)
      this.interruptPosition = this.nextInterruptPosition;
    const interruptPosition = this.interruptPosition;
    const flashPosition = this.flashPosition;
    const start = this.framePosition;
    const end = start + count;
    let position = start;
    let symbolClockRemaining = symbolClock?.remaining ?? 0;
    try {
      while (position < end) {
        // Enter the trigger slot before clocking devices. A chunk ending at
        // the edge leaves it for the next call. Retrying a failed slot must
        // not clock the divider twice.
        if (position === flashPosition && !this.flashClocked) {
          counters[Counter.flash]++;
          this.flashClocked = true;
        }
        const stop =
          position < flashPosition ? Math.min(end, flashPosition) : end;
        do {
          const turbo = this.turbo;
          const symbolIndex = position >>> 3;
          counters[Counter.h] = hPositions[position % width];
          counters[Counter.v] = vPositions[symbolIndex];
          if (position === interruptPosition) this.interruptRemaining = width;
          const b = this.cpu.bus;
          b.nINT = this.interruptRemaining > 0 && !maskInterrupt ? 0 : 1;
          if (symbolClock) {
            if (symbolClockRemaining === 0) {
              symbolClock.tick(this);
              symbolClockRemaining = 8;
            }
          } else {
            for (const hook of clocks) {
              if (hook.remaining === 0) {
                hook.tick(this);
                hook.remaining = hook.divider;
              }
            }
          }

          if (lviv) {
            // Raw H=0 is x=128. Both the line and this offset are multiples
            // of 16, so the slot phase survives arbitrary chunk boundaries.
            const slot = position & 15;
            const paper =
              counters[Counter.h] < 128 && counters[Counter.v] < 192;
            this.clockLviv(b, slot, paper);
            const pins = b.outputPins;
            this.samplePins(b, pins);
            this.resolveLvivMemory(b, pins, bus);
            this.previousPins = pins;
            if (
              paper &&
              (slot === 5 || slot === 7 || slot === 9 || slot === 0xb)
            )
              video.fetch(videoMemory, symbolIndex, (slot & 2) !== 0);
          } else {
            const pins = b.outputPins;
            this.samplePins(b, pins);
            const request =
              (pins & (MREQ | RFSH)) === MREQ &&
              !(this.previousPins & (MREQ | UNDEFINED_MREQ_RD));
            if (request && b.nRESET && b.addr !== undefined) {
              if (pins & RD) this.readCpu(b, b.addr, pins, bus);
              else if (b.data !== undefined) {
                // Pentagon writes at MREQ assertion with RD inactive. WR follows
                // one T-state later, after this memory slot has been granted.
                bus.writeMemory(b.addr, b.data);
              }
              video.cpuAccess();
            } else video.fetch(videoMemory, symbolIndex);
            this.previousPins = pins;
          }
          if (b.nHALT === 0) this.haltedSlots++;
          if (turbo) {
            this.cpuEdge(b);
            // M1 can release MREQ on this rising edge before refresh asserts it
            // again on the final falling edge. Retain that intervening high.
            const risingPins = b.outputPins;
            this.samplePins(b, risingPins);
            this.previousPins = risingPins;
          }
          const interrupt = b.nINT === 0;
          if (interrupt !== this.sampledInterrupt) {
            video.captureInterrupt(position, interrupt);
            this.sampledInterrupt = interrupt;
          }
          if (!lviv) {
            this.cpuEdge(b);
            // Both Pentagon dividers fall at the end of odd memory slots.
            if ((this.elapsedTicks & 1) !== 0) this.turbo = this.requestedTurbo;
          }
          if (symbolClock) symbolClockRemaining--;
          else for (const hook of clocks) hook.remaining--;
          if (this.interruptRemaining > 0) this.interruptRemaining--;
          position++;
          this.elapsedTicks++;
          this.framePosition = position;
          if (
            this.elapsedTicks === this.nextAudioFlush &&
            position !== pixelsPerFrame
          )
            this.flushAudio();
        } while (position < stop);
      }
      if (position === pixelsPerFrame) {
        this.framePosition = 0;
        this.flashClocked = false;
        if (lviv) {
          // Slot zero on cold start has no edge, even with no contention.
          const edges = counters[Counter.cpuEdges];
          const available =
            pixelsPerFrame - Number(counters[Counter.frames] === 0);
          this.contentionTStates =
            (available - (edges - this.frameStartEdges)) / 2;
          this.frameStartEdges = edges;
        }
        if (++this.loadSampleFrames === CPU_LOAD_SAMPLE_FRAMES) {
          this.cpuLoad =
            100 *
            (1 - this.haltedSlots / (pixelsPerFrame * CPU_LOAD_SAMPLE_FRAMES));
          this.haltedSlots = 0;
          this.loadSampleFrames = 0;
        }
        this.flushAudio();
        // Advancing colour needs future samples at the frame tail. Hold the
        // final elapsed colour there; both built-in presets blank this seam.
        this.captureBorderOutput(
          this.borderCapturedEnd,
          pixelsPerFrame,
          this.borderHistory[MAX_BORDER_SAMPLE_OFFSET_TICKS - 1],
        );
        this.borderFrameOffset = 0;
        this.borderCapturedEnd = 0;
        video.finishFrame(counters[Counter.frames]);
        this.keyboard.advanceFrame();
        service.frame(this.cpu.bus.nRESET === 0);
        counters[Counter.frames]++;
      }
    } catch (cause) {
      // A failed slot may already have changed the fetch latches. Resume full
      // reads until replacing the video device, while retaining clock phase.
      video.setReadSuppressionAllowed?.(false);
      throw cause;
    } finally {
      // Preserve the countdown even if another phase of the slot throws.
      if (symbolClock) symbolClock.remaining = symbolClockRemaining;
      this.pendingTicks += position - start;
    }
  }
  advanceFrame(): void {
    this.advancePixels(this.videoPreset.pixelsPerFrame - this.framePosition);
  }
  setExtendedMode(value: boolean): void {
    if (this.model === "pentagon") this.video.extendedMode = value;
  }
  get extendedMode(): boolean {
    return !!this.video.extendedMode;
  }
  renderFrame(showBorder = true): Uint8ClampedArray {
    return this.video.render(showBorder);
  }
}
export const createMachine = (options: MachineOptions): Machine =>
  new Machine(options);
