import { Z80Cpu } from "@dcorp80/z80cpu";
import { AySynth } from "../audio/aySynth";
import {
  SoundMixer,
  type SoundSettings,
  type StereoSink,
} from "../audio/mixer";
import { AyDevice } from "../devices/ay";
import { BetaDisk, type DiskDrive } from "../devices/betaDisk";
import { BorderDevice, type FeBatch } from "../devices/border";
import { GlukRtc } from "../devices/glukRtc";
import { KempstonDevice, type KempstonInput } from "../devices/kempston";
import { KeyboardDevice } from "../devices/keyboard";
import { Mcu } from "../devices/mcu";
import { BankedMemory } from "../devices/memory";
import { PortFeInputDevice } from "../devices/portFeInput";
import { type RasterVideo, TimedVideo } from "../devices/video";
import {
  type BorderSampleOffset,
  isBorderSampleOffset,
  MAX_BORDER_SAMPLE_OFFSET_TICKS,
  PENTAGON_VIDEO_PRESET,
  type VideoPreset,
  validateVideoPreset,
} from "../devices/videoPresets";
import { parseTape } from "../files/tape";
import { basicTape, dosLauncher, trdBoot } from "../files/trd";
import { Spectrum48CapsLock } from "../rom/spectrum48CapsLock";
import { Spectrum48Tape } from "../rom/spectrum48Tape";
import { TrdosService } from "../rom/trdos";
import {
  CPU_LOAD_SAMPLE_FRAMES,
  MACHINE_CONFIG,
  type RasterTiming,
  rasterTiming,
} from "./config";
import { Counter, createCounters } from "./counters";
import { type ClockContext, type Device, DeviceBus } from "./devices";
import { IO_MAX_BATCH_TICKS } from "./ioCapture";

export interface MachineOptions {
  rom: Uint8Array;
  cpu7?: boolean;
  mode48k?: boolean;
  rtcEnabled?: boolean;
  videoPreset?: VideoPreset;
  borderSampleOffset?: BorderSampleOffset;
  devices?: readonly Device[];
  videoFactory?: (videoPreset: VideoPreset) => RasterVideo;
  showTechnicalFields?: boolean;
}

export class Machine implements ClockContext {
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
    readMemory: (address) =>
      this.video.extendedMode || this.memory.expanded
        ? this.screenMemory.readMemory(address)
        : this.bus.readMemory(address),
  };
  private readonly screenMemory: Pick<DeviceBus, "readMemory">;
  readonly border: BorderDevice;
  readonly rtc = new GlukRtc();
  setRtcEnabled(enabled: boolean): void {
    this.rtc.enabled = enabled;
  }
  readonly kempston = new KempstonDevice(() => this.dosEnabled);
  kempstonInput(input: KempstonInput) {
    this.kempston.input(input);
  }
  get mouseAccessed() {
    return this.kempston.mouseAccessed;
  }
  readonly keyboard = new KeyboardDevice();
  readonly portFeInput = new PortFeInputDevice();
  readonly disk = new BetaDisk(() => this.elapsedTicks);
  readonly dos: TrdosService;
  get diskState() {
    return this.disk.stateFor(0);
  }
  get diskStates() {
    return this.disk.states;
  }
  get dosEnabled() {
    return this.disk.dosEnabled;
  }
  readonly tape: Spectrum48Tape;
  private readonly diskTape: Spectrum48Tape;
  private diskTapeActive = false;
  get tapeState() {
    return this.tape.state;
  }
  private readonly capsLock: Spectrum48CapsLock;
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
  private flashPosition = 0;
  private sampledInterrupt = false;
  private haltedSlots = 0;
  private loadSampleFrames = 0;
  /** Active fraction over the last completed sampling window, in percent. */
  cpuLoad: number | null = null;
  private requestedTurbo: boolean;
  private mode48k: boolean;
  private partialFrame = false;
  private frameReady = false;
  private resetHeld = false;
  private resetHalfCycles = 0;
  private previousMreq: 0 | 1 | undefined = 1;
  private previousIorq: 0 | 1 | undefined = 1;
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
      this.defaultVideoFactory && this.extraDevices.length === 0,
    );
  }
  private clocks: {
    divider: number;
    remaining: number;
    tick: (ctx: ClockContext) => void;
  }[];

  constructor(options: MachineOptions) {
    this.videoPreset = options.videoPreset ?? PENTAGON_VIDEO_PRESET;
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
        }));
    this.technicalFields = options.showTechnicalFields ?? true;
    this.turbo = options.cpu7 ?? false;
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
    this.config = this.memory.expanded
      ? {
          ...MACHINE_CONFIG,
          id: "uncontended-128k",
          label: "128K · no contention",
        }
      : MACHINE_CONFIG;
    this.screenMemory = {
      readMemory: (address) =>
        this.video.extendedMode
          ? this.memory.readExtendedScreen(address)
          : this.memory.readScreen(address),
    };
    this.dos = new TrdosService(this.memory, this.disk);
    const is48k = () =>
      !this.memory.expanded || (this.mcu.latch & 0x30) === 0x30;
    this.tape = new Spectrum48Tape(
      this.memory,
      this.keyboard,
      undefined,
      is48k,
    );
    this.diskTape = new Spectrum48Tape(
      this.memory,
      this.keyboard,
      "disk-auto-load",
      is48k,
    );
    this.capsLock = new Spectrum48CapsLock(this.memory, this.keyboard);
    this.rtc.enabled = options.rtcEnabled ?? true;
    this.mcu = new Mcu(this.memory, () => {
      this.tape.romChanged();
      this.diskTape.romChanged();
      this.capsLock.reset();
    });
    this.mcu.reset(this.mode48k ? 0x30 : 0);
    this.border = new BorderDevice(
      this.config.borderPort.mask,
      this.config.borderPort.value,
      () => this.elapsedTicks,
    );
    this.video = this.videoFactory(this.videoPreset);
    this.configureVideo(this.video);
    this.updateInterruptPosition();
    this.bus = new DeviceBus([
      this.memory,
      this.disk,
      ...(this.memory.expanded ? [this.mcu] : []),
      this.ay,
      this.border,
      this.keyboard,
      this.kempston,
      this.rtc,
      this.portFeInput,
      this.video,
      ...this.extraDevices,
    ]);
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
  /** Replace raster geometry while preserving the running clock phase. */
  setVideoPreset(preset: VideoPreset): void {
    validateVideoPreset(preset);
    const position = this.framePosition % preset.pixelsPerFrame;
    const video = this.videoFactory(preset);
    video.extendedMode = this.video.extendedMode;
    this.configureVideo(video);
    const bus = new DeviceBus([
      this.memory,
      this.disk,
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
    const clocks = bus.clocks.map(
      (h) =>
        this.clocks.find((old) => old.tick === h.tick) ?? {
          divider: h.divider,
          remaining: video.clock?.includes(h)
            ? (h.phase - (position % h.divider) + h.divider) % h.divider
            : h.phase,
          tick: h.tick,
        },
    );
    this.flushAudio();
    this.borderFrameOffset = position;
    this.borderCapturedEnd = position;
    this.videoPreset = preset;
    this.timing = rasterTiming(preset);
    this.video = video;
    this.updateInterruptPosition();
    this.bus = bus;
    this.clocks = clocks;
    this.framePosition = position;
    this.partialFrame = position !== 0;
    this.frameReady = false;
    this.sampledInterrupt = false;
    this.haltedSlots = 0;
    this.loadSampleFrames = 0;
    this.cpuLoad = null;
    this.interruptRemaining = 0;
    this.cpu.bus.nINT = 1;
    this.counters[Counter.h] = video.hPositions[position % preset.width];
    this.counters[Counter.v] = video.vPositions[position >>> 3];
  }

  get frameCount(): number {
    return this.counters[Counter.frames];
  }
  get cpu7(): boolean {
    return this.turbo;
  }
  get hasFrame(): boolean {
    return this.frameReady && this.video.hasFrame;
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
  private updateInterruptPosition(): void {
    const p = this.videoPreset;
    const x = ((p.vAdvance - p.hOrigin + p.width / 2) % (p.width / 2)) * 2;
    this.interruptPosition = this.positionForCounter(p.interruptLine, x);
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
    this.requestedTurbo = enabled;
  }

  /** A press asserts immediately; even a brief tap spans six CPU edges. */
  setReset(pressed: boolean): void {
    this.applyReset(pressed, true);
  }
  private applyReset(pressed: boolean, rewindUserTape: boolean): void {
    if (pressed && !this.resetHeld) {
      this.resetHalfCycles = 6;
      this.mcu.reset(this.mode48k ? 0x30 : 0);
      this.rtc.reset();
      this.video.extendedMode = false;
      this.disk.reset();
      this.kempston.reset();
      this.memory.dosRom = undefined;
      this.dos.reset();
      this.capsLock.reset();
      this.tape.reset(rewindUserTape);
      this.diskTape.reset();
      this.diskTapeActive = false;
    }
    this.resetHeld = pressed;
    this.cpu.bus.nRESET = this.resetHeld || this.resetHalfCycles > 0 ? 0 : 1;
    this.ay.setReset(this.cpu.bus.nRESET === 0);
  }

  setDosRom(bytes: Uint8Array | null): void {
    this.disk.setRom(bytes);
    if (this.disk.dosEnabled) this.memory.dosRom = this.disk.rom;
  }
  mountDisk(
    bytes: Uint8Array,
    id: string,
    name: string,
    autoRun = true,
    dirty = false,
    drive: DiskDrive = 0,
  ): void {
    this.disk.mount(bytes, id, name, drive);
    this.disk.setDirty(drive, dirty);
    this.memory.dosRom = this.disk.dosEnabled ? this.disk.rom : undefined;
    const boot = trdBoot(this.disk.stateFor(drive).catalog);
    if (autoRun && boot) this.runDisk(boot.index, drive);
  }
  ejectDisk(drive: DiskDrive = 0): void {
    this.disk.eject(drive);
    this.memory.dosRom = this.disk.dosEnabled ? this.disk.rom : undefined;
  }
  exportDisk(saved = true, drive: DiskDrive = 0): Uint8Array {
    const image = this.disk.imageFor(drive);
    if (saved) this.disk.setDirty(drive, false);
    return image.slice();
  }
  runDisk(index: number, drive: DiskDrive = 0): void {
    const file = this.disk
      .stateFor(drive)
      .catalog.find((f) => f.index === index && f.ext === "B");
    if (!file) throw new Error("BASIC file is no longer on the disk.");
    const image = this.disk.imageFor(drive);
    const tape = this.disk.rom
      ? dosLauncher(file.name, drive)
      : basicTape(image, file);
    this.startTape(this.diskTape, tape, "disk-start.tap", true);
    this.diskTapeActive = true;
    this.disk.selectDrive(drive);
    this.dos.prepareBasic = this.disk.rom ? undefined : file;
    this.dos.prepareDrive = drive;
  }
  mountTape(bytes: Uint8Array, name: string): void {
    this.tape.mount(bytes, name, false);
    this.diskTape.eject();
  }
  runTape(index: number): void {
    this.validateTapeLoader(this.tape, true);
    this.tape.assertRunnable(index);
    this.setReset(true);
    this.setReset(false);
    this.tape.run(index);
    this.diskTape.eject();
  }
  seekTape(index: number): void {
    this.tape.seek(index);
  }
  ejectTape(): void {
    this.tape.eject();
  }
  loadTape(bytes: Uint8Array, name: string, reset = false): void {
    this.startTape(this.tape, bytes, name, reset);
    this.diskTape.eject();
  }
  private startTape(
    service: Spectrum48Tape,
    bytes: Uint8Array,
    name: string,
    reset: boolean,
  ): void {
    const willReset = reset || this.active48kMode || this.tape.supports128Menu;
    this.validateTapeLoader(service, willReset);
    // Validate before touching the running machine.
    const is128 =
      this.memory.expanded &&
      (willReset ? !this.mode48k : (this.mcu.latch & 0x30) !== 0x30);
    parseTape(bytes, name, is128);
    if (willReset) {
      // Disk autoload resets the CPU without moving the mounted user's tape.
      this.applyReset(true, service === this.tape);
      this.applyReset(false, service === this.tape);
    }
    if (service === this.diskTape) this.tape.cancel(false);
    service.mount(bytes, name);
  }

  private validateTapeLoader(service: Spectrum48Tape, reset = false): void {
    const romIndex = reset
      ? this.memory.expanded && this.mode48k
        ? 1
        : 0
      : this.memory.romIndex;
    if (!service.canMountRom(romIndex))
      throw new Error("This ROM is not supported by the flash tape loader.");
  }

  /** Service a newly asserted request at its memory-slot sampling phase. */
  private serviceIorq(): void {
    const b = this.cpu.bus;
    const request = this.previousIorq === 1 && b.nIORQ === 0;
    this.previousIorq = b.nIORQ;
    if (!request) return;
    if (b.nM1 === 0) {
      b.data = 255;
      this.interruptRemaining = 0;
      b.nINT = 1;
      return;
    } else if (b.addr !== undefined) {
      if (b.nRD === 0) {
        this.kempston.observeRead(b.addr);
        b.data = this.bus.readIo(b.addr);
      } else if (b.nWR === 0 && b.data !== undefined)
        this.bus.writeIo(b.addr, b.data);
    }
  }

  private cpuEdge(): void {
    const b = this.cpu.bus;

    this.cpu.clockEdge();
    // A request produced under reset must not leak into the next slot after
    // the stretched reset is released below.
    if (b.nRESET === 0) {
      this.previousIorq = b.nIORQ;
      if (this.resetHalfCycles > 0) this.resetHalfCycles--;
      if (!this.resetHeld && this.resetHalfCycles === 0) {
        b.nRESET = 1;
        this.ay.setReset(false);
      }
    }

    this.counters[Counter.cpuEdges]++;
  }

  private flushAudio(): void {
    this.ay.flush();
    this.border.flush(this.elapsedTicks, this.consumeFe);
    this.nextAudioFlush = this.elapsedTicks + IO_MAX_BATCH_TICKS;
  }

  /** One resumable loop; each iteration is exactly one 7 MHz raster slot. */
  advancePixels(count: number): number {
    if (!Number.isSafeInteger(count) || count < 0)
      throw new RangeError("Pixel count must be a nonnegative safe integer");
    const framesBefore = this.frameCount;
    // Configuration is stable for this synchronous execution chunk. Device
    // hooks still observe live counters, frame position and CPU pin values.
    const video = this.video;
    const bus = this.bus;
    const videoMemory = this.videoMemory;
    const counters = this.counters;
    const clocks = this.clocks;
    // Only the default video supplies this known eight-slot clock.
    const symbolClock =
      this.defaultVideoFactory && clocks.length === 1 ? clocks[0] : undefined;
    const { width, pixelsPerFrame } = this.videoPreset;
    const { hPositions, vPositions } = video;
    const interruptPosition = this.interruptPosition;
    const flashPosition = this.flashPosition;
    const requested = count;
    let position = this.framePosition;
    let symbolClockRemaining = symbolClock?.remaining ?? 0;
    try {
      while (count > 0) {
        const turbo = this.turbo;
        const symbolIndex = position >>> 3;
        counters[Counter.h] = hPositions[position % width];
        counters[Counter.v] = vPositions[symbolIndex];
        if (position === interruptPosition) this.interruptRemaining = width;
        this.cpu.bus.nINT = this.interruptRemaining > 0 ? 0 : 1;
        if (symbolClock) {
          if (symbolClockRemaining === 0) {
            if (position === flashPosition) counters[Counter.flash]++;
            symbolClock.tick(this);
            symbolClockRemaining = 8;
          }
        } else {
          if (position === flashPosition) counters[Counter.flash]++;
          for (const hook of clocks) {
            if (hook.remaining === 0) {
              hook.tick(this);
              hook.remaining = hook.divider;
            }
          }
        }

        this.serviceIorq();
        const b = this.cpu.bus;
        const request =
          this.previousMreq === 1 && b.nMREQ === 0 && b.nRFSH === 1;
        if (request && b.addr !== undefined) {
          if (b.nRD === 0) {
            const opcode = b.nM1 === 0;
            if (opcode) {
              const before = this.disk.dosEnabled;

              if (
                (b.addr & 0xff00) === 0x3d00 &&
                (!this.memory.expanded || this.mcu.latch & 16)
              )
                this.disk.dosEnabled = true;
              else if (b.addr >= 0x4000) this.disk.dosEnabled = false;
              if (before !== this.disk.dosEnabled) {
                this.kempston.input({ action: "buttons", buttons: 0 });
                this.memory.dosRom = this.disk.dosEnabled
                  ? this.disk.rom
                  : undefined;
                if (this.disk.dosEnabled) {
                  this.tape.cancel();
                  this.diskTape.cancel();
                  this.diskTapeActive = false;
                } else {
                  this.tape.romChanged();
                  this.diskTape.romChanged();
                }
                this.capsLock.reset();
              }
              this.dos.fetchRam(b.addr, true);
              if (!this.dosEnabled)
                if (b.addr === 0x10a8) {
                  this.dos.basicReady();
                  this.capsLock.keyboardPoll();
                } else if (
                  b.addr === 0x0805 &&
                  this.diskTape.blockCount === 2 &&
                  this.diskTape.successfullyLoaded
                )
                  // 128K ROM data return: reserve DOS workspace after its bootstrap.
                  this.dos.basicReady();
            }

            if (this.diskTapeActive && this.diskTape.complete)
              this.diskTapeActive = false;
            b.data =
              this.dos.read(b.addr, opcode, this.cpu) ??
              (!this.dosEnabled
                ? (this.diskTapeActive ? this.diskTape : this.tape).read(
                    b.addr,
                    opcode,
                    this.cpu,
                  )
                : undefined) ??
              bus.readMemory(b.addr);
          } else if (b.nRD === 1 && b.data !== undefined) {
            bus.writeMemory(b.addr, b.data);
          }
          video.cpuAccess();
        } else video.fetch(videoMemory, symbolIndex);

        // Observe before the CPU edges: their request is serviced next slot.
        this.previousMreq = b.nMREQ;
        if (b.nHALT === 0) this.haltedSlots++;
        if (turbo) {
          this.cpuEdge();
          // M1 can release MREQ on this rising edge before refresh asserts it
          // again on the final falling edge. Retain that intervening high.
          this.previousMreq = b.nMREQ;
          this.serviceIorq();
        }
        const interrupt = this.cpu.bus.nINT === 0;
        if (interrupt !== this.sampledInterrupt) {
          video.captureInterrupt(position, interrupt);
          this.sampledInterrupt = interrupt;
        }
        this.cpuEdge();
        // Both fixed dividers fall at the end of odd memory slots. Switching
        // here preserves rising/falling alignment without inserting an edge.
        if ((this.elapsedTicks & 1) !== 0) this.turbo = this.requestedTurbo;
        if (symbolClock) symbolClockRemaining--;
        else for (const hook of clocks) hook.remaining--;
        if (this.interruptRemaining > 0) this.interruptRemaining--;
        position++;
        this.elapsedTicks++;
        this.framePosition = position;
        count--;
        if (position === pixelsPerFrame) {
          position = this.framePosition = 0;
          if (this.partialFrame) {
            this.partialFrame = false;
            this.haltedSlots = 0;
            this.loadSampleFrames = 0;
          } else {
            this.frameReady = true;
            if (++this.loadSampleFrames === CPU_LOAD_SAMPLE_FRAMES) {
              this.cpuLoad =
                100 *
                (1 -
                  this.haltedSlots / (pixelsPerFrame * CPU_LOAD_SAMPLE_FRAMES));
              this.haltedSlots = 0;
              this.loadSampleFrames = 0;
            }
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
          video.finishFrame();
          this.keyboard.advanceFrame();
          if (!this.dosEnabled)
            (this.diskTapeActive ? this.diskTape : this.tape).frame();
          if (this.cpu.bus.nRESET !== 0 && !this.dosEnabled)
            this.capsLock.advanceFrame();
          counters[Counter.frames]++;
        } else if (this.elapsedTicks === this.nextAudioFlush) this.flushAudio();
      }
      return this.frameCount - framesBefore;
    } catch (cause) {
      // A failed slot may already have changed the fetch latches. Resume full
      // reads until replacing the video device, while retaining clock phase.
      video.setReadSuppressionAllowed?.(false);
      throw cause;
    } finally {
      // Preserve the countdown even if another phase of the slot throws.
      if (symbolClock) symbolClock.remaining = symbolClockRemaining;
      this.pendingTicks += requested - count;
    }
  }
  advanceFrame(): void {
    this.advancePixels(this.videoPreset.pixelsPerFrame - this.framePosition);
  }
  setExtendedMode(value: boolean): void {
    this.video.extendedMode = value;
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
