import type { Device, MemoryClaim } from "../machine/devices";
export interface MemoryMapping {
  ramPage: number;
  romPage: number;
  screenPage: number;
}
export enum ExtensionRom {
  Disk = 2,
  Service = 3,
}
export const ROM_SIZE = 16384;
export function validateRom(rom: Uint8Array): void {
  if (rom.length !== ROM_SIZE && rom.length !== ROM_SIZE * 2)
    throw new RangeError("Choose a 16 KiB or 32 KiB ROM file.");
}
export class BankedMemory implements Device {
  readonly id = "memory";
  /** Guest banks, also used by inspection and physical helpers during a CPU service. */
  readonly banks: number[][];
  readonly ramPages: number[][];
  readonly romPages: number[][];
  readonly expanded: boolean;
  romIndex = 0;
  private readonly romSlots: (number[] | undefined)[];
  private guestOverlay?: ExtensionRom;
  private cpuOverlay?: ExtensionRom;
  get cpuRomSlot(): number {
    return this.cpuOverlay ?? this.guestOverlay ?? this.romIndex;
  }
  private readonly cpuBanks: number[][];
  get cpuRom(): readonly number[] {
    return this.cpuBanks[0];
  }
  private screen: number[];
  /** Paired physical page; updated with paging, never resolved via status. */
  private alternateScreen: number[];
  readonly memory: readonly MemoryClaim[];
  constructor(rom: Uint8Array) {
    validateRom(rom);
    this.expanded = rom.length === ROM_SIZE * 2;
    this.ramPages = Array.from({ length: 8 }, () =>
      new Array<number>(ROM_SIZE).fill(0xff),
    );
    this.romPages = [Array.from(rom.subarray(0, ROM_SIZE))];
    if (this.expanded) this.romPages.push(Array.from(rom.subarray(ROM_SIZE)));
    this.romSlots = [...this.romPages];
    this.banks = [
      this.romPages[0],
      this.ramPages[5],
      this.ramPages[2],
      this.ramPages[0],
    ];
    this.cpuBanks = [...this.banks];
    this.screen = this.ramPages[5];
    this.alternateScreen = this.ramPages[4];
    this.memory = [
      {
        start: 0,
        end: 0xffff,
        read: (a) => this.read(a),
        readCpu: (a) => this.cpuBanks[a >>> 14][a & 0x3fff],
        write: (a, v) => this.write(a, v),
      },
    ];
  }
  /** Snapshot for status reporting; never used on the memory-access path. */
  get mapping(): MemoryMapping {
    return {
      ramPage: this.ramPages.indexOf(this.banks[3]),
      romPage: this.romIndex,
      screenPage: this.ramPages.indexOf(this.screen),
    };
  }
  map(latch: number): void {
    if (!this.expanded) return;
    this.romIndex = (latch >>> 4) & 1;
    this.updateGuestRom();
    this.banks[3] = this.cpuBanks[3] = this.ramPages[latch & 7];
    const screenPage = latch & 8 ? 7 : 5;
    this.screen = this.ramPages[screenPage];
    this.alternateScreen = this.ramPages[screenPage ^ 1];
  }
  registerRom(slot: ExtensionRom, page: number[] | undefined): void {
    if (page && page.length !== ROM_SIZE)
      throw new RangeError("Expected a 16 KiB extension ROM");
    this.romSlots[slot] = page;
    if (!page) {
      if (this.guestOverlay === slot) this.guestOverlay = undefined;
      if (this.cpuOverlay === slot) this.cpuOverlay = undefined;
    }
    this.updateGuestRom();
  }
  /** Guest mapping is also visible to inspection and media transfers. */
  selectGuestRom(slot?: ExtensionRom): void {
    this.guestOverlay =
      slot !== undefined && this.romSlots[slot] ? slot : undefined;
    this.updateGuestRom();
  }
  private updateGuestRom(): void {
    this.banks[0] =
      this.romSlots[this.guestOverlay ?? this.romIndex] ??
      this.romPages[this.romIndex];
    this.selectCpuRom(this.cpuOverlay);
  }
  /** Temporarily override CPU cycles without changing the guest paging latch. */
  selectCpuRom(slot?: ExtensionRom): void {
    const page = slot === undefined ? undefined : this.romSlots[slot];
    this.cpuOverlay = page ? slot : undefined;
    this.cpuBanks[0] = page ?? this.banks[0];
  }
  /** Physical video access, independent of CPU mappings and overlays. */
  readonly readScreen = (address: number): number =>
    this.screen[address & 0x3fff];
  /** Extended video A14 switches the low physical page bit, not CPU paging. */
  readonly readExtendedScreen = (address: number): number =>
    (address & 0x4000 ? this.alternateScreen : this.screen)[address & 0x3fff];
  read(address: number): number {
    return this.banks[(address & 0xffff) >>> 14][address & 0x3fff];
  }
  write(address: number, value: number): void {
    const bank = (address & 0xffff) >>> 14;
    // Gate nWR for A15:A14 = 00. Future RAM-at-zero modes can replace this gate.
    if (bank !== 0) this.banks[bank][address & 0x3fff] = value & 255;
  }
}
