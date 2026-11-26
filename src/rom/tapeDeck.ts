import type { KeyboardDevice } from "../devices/keyboard";
import type { BankedMemory } from "../devices/memory";
import { parseTape } from "../files/tape";
import { Spectrum48Tape } from "./spectrum48Tape";

/** Disk startup borrows the ROM loader without moving the user's mounted tape. */
export class TapeDeck {
  readonly user: Spectrum48Tape;
  private readonly bootstrap: Spectrum48Tape;
  private active: Spectrum48Tape;

  constructor(
    private readonly memory: BankedMemory,
    keyboard: KeyboardDevice,
    private readonly active48k: () => boolean,
    private readonly reset48k: () => boolean,
    private readonly resetMachine: (rewindUserTape: boolean) => void,
  ) {
    this.user = new Spectrum48Tape(memory, keyboard, undefined, active48k);
    this.bootstrap = new Spectrum48Tape(
      memory,
      keyboard,
      "disk-auto-load",
      active48k,
    );
    this.active = this.user;
  }
  mount(bytes: Uint8Array, name: string): void {
    this.user.mount(bytes, name, false);
    this.bootstrap.eject();
  }
  run(index: number): void {
    this.validateRom(this.user, true);
    this.user.assertRunnable(index);
    this.resetMachine(true);
    this.user.run(index);
    this.bootstrap.eject();
  }
  load(bytes: Uint8Array, name: string, reset = false): void {
    this.start(
      this.user,
      bytes,
      name,
      reset || this.active48k() || this.user.supports128Menu,
    );
    this.bootstrap.eject();
  }
  startDisk(bytes: Uint8Array): void {
    this.start(this.bootstrap, bytes, "disk-start.tap", true);
    this.active = this.bootstrap;
  }
  private validateRom(tape: Spectrum48Tape, reset: boolean): void {
    const rom = reset
      ? Number(this.memory.expanded && this.reset48k())
      : this.memory.romIndex;
    if (!tape.canMountRom(rom))
      throw new Error("This ROM is not supported by the flash tape loader.");
  }
  private start(
    tape: Spectrum48Tape,
    bytes: Uint8Array,
    name: string,
    reset: boolean,
  ): void {
    this.validateRom(tape, reset);
    const is128 = reset
      ? this.memory.expanded && !this.reset48k()
      : !this.active48k();
    // Validate against the projected mode before asserting reset.
    parseTape(bytes, name, is128);
    if (reset) this.resetMachine(tape === this.user);
    if (tape === this.bootstrap) this.user.cancel(false);
    tape.mount(bytes, name);
  }
  get diskBootstrapLoaded(): boolean {
    return this.bootstrap.blockCount === 2 && this.bootstrap.successfullyLoaded;
  }
  reset(rewindUserTape: boolean): void {
    this.user.reset(rewindUserTape);
    this.bootstrap.reset();
    this.active = this.user;
  }
  cancelForDos(): void {
    this.user.cancel();
    this.bootstrap.cancel();
    this.active = this.user;
  }
  romChanged(): void {
    this.user.romChanged();
    this.bootstrap.romChanged();
  }
  get loader(): Spectrum48Tape {
    if (this.active === this.bootstrap && this.bootstrap.complete)
      this.active = this.user;
    return this.active;
  }
  frame(): void {
    this.loader.frame();
  }
}
