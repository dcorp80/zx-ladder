import type { Device, IoClaim } from "../machine/devices";
import type { BankedMemory } from "./memory";

/** Paging latch: no work on the memory-read path. */
export class Mcu implements Device {
  readonly id = "mcu";
  readonly io: readonly IoClaim[];
  latch = 0;
  constructor(
    private readonly storage: BankedMemory,
    private readonly romChanged: () => void = () => {},
  ) {
    this.io = [
      {
        lowMask: 255,
        lowValue: 0xfd,
        highMask: 255,
        highValue: 0x7f,
        read: () => this.latch,
      },
      {
        // Standard 128K/Pentagon paging decodes only A15 and A1.
        lowMask: 2,
        lowValue: 0,
        highMask: 0x80,
        highValue: 0,
        write: (_address, value) => this.write(value),
      },
    ];
  }
  write(value: number): void {
    if (this.latch & 0x20) return;
    const next = value & 0xff;
    if (next === this.latch) return;
    const previous = this.latch;
    this.latch = next;
    // D6 and D7 can be read back but do not select memory on a 128K machine.
    if ((next ^ previous) & 0x1f) this.storage.map(next);
    if ((next ^ previous) & 0x10) this.romChanged();
  }
  reset(value = 0): void {
    this.latch = value & 0xff;
    this.storage.map(this.latch);
  }
}
