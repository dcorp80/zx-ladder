import { Counter } from "../machine/counters";
import type { ClockHook, Device, DeviceBus, IoClaim } from "../machine/devices";
import {
  type CaptureEvents,
  createCaptureEvents,
  expandEvents,
} from "./captureEvents";
import { renderCapturedFrame } from "./frameRenderer";
import { BLANK, BORDER, createRasterSignals, SYNC } from "./rasterSignals";
import type { VideoPreset } from "./videoPresets";

export function captureAttribute(
  attribute: number,
  flashCount: number,
  flashBit = 4,
): number {
  return (
    (attribute & 0x7f) |
    (attribute & 0x80 && flashCount & (1 << flashBit) ? 0x80 : 0)
  );
}
export interface InterruptInterval {
  start: number;
  endExclusive: number;
}
export type CaptureArray = number[] | Uint8Array;
export interface CapturePlanes {
  events?: CaptureEvents;
  /** Defined only for raw attributes; absent means FLASH is already resolved. */
  flashPhase?: 0 | 1;
  /** Dense compatibility/overflow storage; events own the ordinary capture. */
  extended: CaptureArray;
  pixels: CaptureArray;
  attributes: CaptureArray;
  /** Dense compatibility/overflow border; ordinary frames retain FE events. */
  border: CaptureArray;
  /** Custom-preset fallback; ordinary INT endpoints live in events. */
  interrupts: InterruptInterval[];
  interruptCount: number;
}
export interface RasterVideo extends Device {
  extendedMode?: boolean;
  showTechnicalFields?: boolean;
  setReadSuppressionAllowed?(allowed: boolean): void;
  readonly hPositions: number[];
  readonly vPositions: number[];
  readonly advanceX: number;
  readonly completed: CapturePlanes;
  readonly rawCompleted?: CapturePlanes;
  readonly hasFrame: boolean;
  fetch(
    bus: Pick<DeviceBus, "readMemory">,
    symbolIndex: number,
    pixel?: boolean,
  ): void;
  cpuAccess(): void;
  captureBorder(position: number, latch: number): void;
  captureBorderSpan(start: number, end: number, latch: number): void;
  /** Called only when sampled INT changes; frame clipping is internal. */
  captureInterrupt(position: number, active: boolean): void;
  finishFrame(frameIndex: number): void;
  render(showBorder?: boolean): Uint8ClampedArray;
}

export class TimedVideo implements RasterVideo {
  readonly id = "video";
  readonly clock: readonly ClockHook[];
  readonly hPositions: number[];
  readonly vPositions: number[];
  readonly advanceX: number;
  readonly masks: number[];
  private readonly horizontal: Uint8Array;
  private readonly vertical: Uint8Array;
  private technicalFields = true;
  private readSuppressionAllowed = true;
  private readonly allReadGroups: Uint8Array;
  private readonly normalReadGroups: Uint8Array;
  private readonly extendedReadGroups: Uint8Array;
  private activeReadGroups: Uint8Array;
  private readGroup = true;
  get showTechnicalFields(): boolean {
    return this.technicalFields;
  }
  set showTechnicalFields(enabled: boolean) {
    this.technicalFields = enabled;
    this.selectReadGroups();
    this.renderDirty = true;
  }
  setReadSuppressionAllowed(allowed: boolean): void {
    this.readSuppressionAllowed = allowed;
    this.selectReadGroups();
  }
  private selectReadGroups(): void {
    // Keep full collection's fetch unconditional, and leave custom overrides
    // intact when selecting the compact path at configuration changes.
    if (this.technicalFields || !this.readSuppressionAllowed) {
      if (this.fetch === this.fetchVisible)
        this.fetch = TimedVideo.prototype.fetch;
    } else if (this.fetch === TimedVideo.prototype.fetch) {
      this.fetch = this.fetchVisible;
    }
    this.activeReadGroups =
      this.technicalFields || !this.readSuppressionAllowed
        ? this.allReadGroups
        : this.extended
          ? this.extendedReadGroups
          : this.normalReadGroups;
    // Resume reads immediately when restoring the generic path. Otherwise the
    // next capture boundary selects eligibility for the new configuration.
    this.readGroup = true;
  }
  private extended = false;
  get extendedMode(): boolean {
    return this.extended;
  }
  set extendedMode(enabled: boolean) {
    // EFF7 can switch the wiring between two reads of the same symbol.
    if (this.extended !== enabled) this.addressSymbol = -1;
    this.extended = enabled;
    this.selectReadGroups();
  }
  readonly io: readonly IoClaim[] = [
    {
      lowMask: 255,
      lowValue: 0xf7,
      highMask: 255,
      highValue: 0xef,
      write: (_, value) => {
        this.extendedMode = !!(value & 64);
      },
    },
  ];
  private addressSymbol = -1;
  private pixelAddr = 0;
  private attributeAddr = 0;
  pixelFetch = 0;
  attributeFetch = 0;
  nextFetchIsPixel = true;
  hasFrame = false;
  private back: CapturePlanes;
  private front: CapturePlanes;
  private rgba?: Uint8ClampedArray;
  private renderDirty = true;
  private interruptActive = false;
  private renderedBorder = true;
  private readonly flashPostprocessing: boolean;

  constructor(
    readonly preset: VideoPreset,
    options: { flashPostprocessing?: boolean; eff7?: boolean } = {},
  ) {
    if (options.eff7 === false) this.io = [];
    const { width, pixelsPerFrame } = preset;
    const symbols = pixelsPerFrame / 8;
    const signals = createRasterSignals(preset);
    this.advanceX = signals.advanceX;
    this.hPositions = signals.hPositions;
    this.vPositions = signals.vPositions;
    this.horizontal = signals.horizontal;
    this.vertical = signals.vertical;
    this.masks = signals.masks;
    this.allReadGroups = new Uint8Array(symbols).fill(1);
    if (options.eff7 === false) {
      // Lviv schedules its own paper fetches. Both modes can share the
      // unconditional table without scanning the raster for eligible reads.
      this.normalReadGroups = this.allReadGroups;
      this.extendedReadGroups = this.allReadGroups;
    } else {
      this.normalReadGroups = new Uint8Array(symbols);
      this.extendedReadGroups = new Uint8Array(symbols);
      for (let group = 0; group < symbols; group++) {
        // Capture runs before this group's fetches. Its latches are consumed by
        // the following symbol; combined border is delayed by those eight slots.
        const next = ((group + 1) % symbols) * 8;
        for (let bit = 0; bit < 8; bit++) {
          const mask = this.masks[next + bit];
          if (mask === 0) this.normalReadGroups[group] = 1;
          if ((mask & (BLANK | SYNC)) === 0) this.extendedReadGroups[group] = 1;
        }
      }
    }
    this.activeReadGroups = this.allReadGroups;
    const planes = (): CapturePlanes => ({
      events: createCaptureEvents(pixelsPerFrame),
      flashPhase: undefined,
      extended: new Array<number>(symbols).fill(0),
      pixels: new Array<number>(symbols).fill(0),
      attributes: new Array<number>(symbols).fill(0),
      border: new Array<number>(pixelsPerFrame).fill(0),
      interrupts: Array.from({ length: 3 }, () => ({
        start: 0,
        endExclusive: 0,
      })),
      interruptCount: 0,
    });
    this.back = planes();
    this.front = planes();
    // A single phase is sufficient only when the FLASH edge follows every
    // visible symbol. Custom timing inside the display keeps resolved capture.
    let lastVisible = pixelsPerFrame - 1;
    while (lastVisible >= 0 && this.masks[lastVisible] & (BLANK | SYNC))
      lastVisible--;
    const flashSymbol = this.vPositions.findIndex(
      (v, index) =>
        v === preset.flashLine && (index * 8) % width === this.advanceX,
    );
    this.flashPostprocessing =
      !!options.flashPostprocessing && flashSymbol * 8 > lastVisible;
    this.clock = [
      {
        divider: 8,
        phase: 0,
        tick: this.flashPostprocessing
          ? (context) => this.captureSymbol(context.framePosition >>> 3)
          : (context) =>
              this.captureSymbol(
                context.framePosition >>> 3,
                context.counters[Counter.flash],
              ),
      },
    ];
  }
  get rawCompleted(): CapturePlanes {
    return this.front;
  }
  get completed(): CapturePlanes {
    if (this.front.events)
      expandEvents(this.front.events, this.front.border, this.front.extended);
    const e = this.front.events;
    if (e && !e.intComplex) {
      this.front.interruptCount = e.intStart < 0 ? 0 : 1;
      this.front.interrupts[0].start = e.intStart;
      this.front.interrupts[0].endExclusive = e.intEnd;
    }
    return this.front;
  }
  captureSymbol(index: number, flash = 0): void {
    this.readGroup = !!this.activeReadGroups[index];
    const events = this.back.events;
    const mode = Number(this.extendedMode);
    if (index === 0 && events) events.initialExtended = mode;
    if (events) {
      const previous = events.initialExtended ^ (events.modeCount & 1);
      if (mode !== previous) events.modeTimes[events.modeCount++] = index;
    }
    this.back.pixels[index] = this.pixelFetch & 255;
    this.back.attributes[index] = this.flashPostprocessing
      ? this.attributeFetch & 255
      : captureAttribute(this.attributeFetch, flash, this.preset.flashBit);
  }
  private updateAddresses(index: number): void {
    const x = (index * 8) % this.preset.width;
    const h = this.hPositions[x];
    const v = this.vPositions[index];
    // A0–A7 are shared. V8 is disconnected even in the vertical border.
    const common = ((v & 0x38) << 2) | ((h >>> 2) & 31);
    let high = 0x4000;
    let attributeSelect = 0x1800;
    if (this.extended) {
      // A13 = !HB. VB selects the companion page on A14 and clears
      // attribute A11. Pixel A11 always comes from V6.
      const hb = this.horizontal[x] & BORDER;
      const vb = this.vertical[v] & BORDER;
      high = (hb ? 0 : 0x2000) | (vb ? 0x4000 : 0);
      if (vb) attributeSelect = 0x1000;
    }
    this.pixelAddr = high | common | ((v & 0xc0) << 5) | ((v & 7) << 8);
    this.attributeAddr = high | common | ((v & 0xc0) << 2) | attributeSelect;
    this.addressSymbol = index;
  }
  private readVideo(
    bus: Pick<DeviceBus, "readMemory">,
    symbolIndex: number,
    pixel: boolean,
  ): void {
    // The first free slot can be anywhere in the group. Reuse the addresses
    // across its eight slots, but sample live RAM on every granted read.
    if (symbolIndex !== this.addressSymbol) this.updateAddresses(symbolIndex);
    const value = bus.readMemory(pixel ? this.pixelAddr : this.attributeAddr);
    if (pixel) this.pixelFetch = value;
    else this.attributeFetch = value;
  }
  fetch(
    bus: Pick<DeviceBus, "readMemory">,
    symbolIndex: number,
    pixel = this.nextFetchIsPixel,
  ): void {
    this.readVideo(bus, symbolIndex, pixel);
    this.nextFetchIsPixel = !pixel;
  }
  private fetchVisible(
    bus: Pick<DeviceBus, "readMemory">,
    symbolIndex: number,
  ): void {
    if (this.readGroup) this.readVideo(bus, symbolIndex, this.nextFetchIsPixel);
    this.nextFetchIsPixel = !this.nextFetchIsPixel;
  }
  cpuAccess(): void {
    this.nextFetchIsPixel = true;
  }
  captureBorderSpan(start: number, end: number, latch: number): void {
    const e = this.back.events;
    if (!e || e.feDense) {
      this.back.border.fill(latch & 7, start, end);
      return;
    }
    if (start === 0) e.initialFe = latch;
    const previous = e.feCount ? e.feValues[e.feCount - 1] : e.initialFe;
    if (previous === latch) return;
    if (e.feCount === e.feTimes.length) {
      expandEvents(e, this.back.border, this.back.extended);
      e.feDense = true;
      this.back.border.fill(latch & 7, start, end);
    } else {
      e.feTimes[e.feCount] = start;
      e.feValues[e.feCount++] = latch;
    }
  }
  captureBorder(position: number, latch: number): void {
    this.captureBorderSpan(position, position + 1, latch);
  }
  captureInterrupt(position: number, active: boolean): void {
    this.interruptActive = active;
    const e = this.back.events;
    if (e && !e.intComplex) {
      if (active && e.intStart >= 0) {
        e.intComplex = true;
        this.back.interruptCount = 1;
        this.back.interrupts[0].start = e.intStart;
        this.back.interrupts[0].endExclusive = e.intEnd;
      } else {
        if (active) {
          e.intStart = position;
          e.intEnd = e.slots;
        } else if (e.intStart === position) {
          e.intStart = -1;
          e.intEnd = -1;
        } else e.intEnd = position;
        return;
      }
    }
    if (active) {
      const range = this.back.interrupts[this.back.interruptCount++];
      if (!range) throw new Error("Too many INT intervals in one raster frame");
      range.start = position;
      range.endExclusive = this.preset.pixelsPerFrame;
    } else if (this.back.interruptCount > 0) {
      const range = this.back.interrupts[this.back.interruptCount - 1];
      range.endExclusive = position;
      if (range.start === position) this.back.interruptCount--;
    }
  }
  finishFrame(frameIndex = 0): void {
    // The trigger follows all visible slots on these presets. The zero-based
    // frame index is the divider value that applied to the displayed pixels.
    if (this.flashPostprocessing)
      this.back.flashPhase = (frameIndex >>> this.preset.flashBit) & 1 ? 1 : 0;
    const old = this.front;
    this.front = this.back;
    this.back = old;
    this.back.flashPhase = undefined;
    this.back.interruptCount = 0;
    const events = this.back.events;
    if (events) {
      events.intStart = -1;
      events.intEnd = -1;
      events.intComplex = false;
      events.feCount = 0;
      events.feDense = false;
      events.modeCount = 0;
    }
    // A pulse crossing frame zero is clipped into each frame independently.
    if (this.interruptActive) this.captureInterrupt(0, true);
    this.hasFrame = true;
    this.renderDirty = true;
  }
  render(showBorder = true): Uint8ClampedArray {
    this.rgba ??= new Uint8ClampedArray(this.preset.pixelsPerFrame * 4);
    const rgba = this.rgba;
    if (!this.renderDirty && showBorder === this.renderedBorder) return rgba;
    renderCapturedFrame(
      this.front,
      this.masks,
      rgba,
      this.technicalFields ? showBorder : true,
      this.technicalFields,
    );
    this.renderDirty = false;
    this.renderedBorder = showBorder;
    return rgba;
  }
}
