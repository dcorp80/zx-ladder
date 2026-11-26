import type { CpuState, Z80Cpu } from "@dcorp80/z80cpu";
import type { KeyboardDevice, SpectrumKey } from "../devices/keyboard";
import type { BankedMemory } from "../devices/memory";
import type { TapBlock } from "../files/tap";
import { parseTape, type TapeState, tapeCatalog } from "../files/tape";
import {
  KEYBOARD_INSTRUCTION,
  KEYBOARD_POLL,
  type ServiceRom,
} from "./serviceRom";
import { MENU_128_POLL, supports128TapeMenu } from "./spectrum128Tape";

export const TAPE_ROM_SIGNATURE = [
  0xf5, 0x3a, 0x48, 0x5c, 0xe6, 0x38, 0x0f, 0x0f, 0x0f, 0xd3, 0xfe, 0x3e, 0x7f,
  0xdb, 0xfe, 0x1f, 0xfb, 0x38, 0x02, 0xcf, 0x0c, 0xf1, 0xc9, 0x14, 0x08, 0x15,
  0xf3, 0x3e, 0x0f, 0xd3, 0xfe, 0x21, 0x3f, 0x05, 0xe5, 0xdb, 0xfe, 0x1f, 0xe6,
  0x20, 0xf6, 0x02, 0x4f, 0xbf, 0xc0, 0xcd, 0xe7, 0x05,
];
const OWNER = "tape-auto-load";
const MENU_COMMAND: readonly (readonly SpectrumKey[])[] = [["ENTER"]];
const COMMAND: readonly (readonly SpectrumKey[])[] = [
  ["J"],
  ["SYMBOL_SHIFT", "P"],
  ["SYMBOL_SHIFT", "P"],
  ["ENTER"],
];

/** Shared 48K/128K ROM tape service. Never writes CPU registers, sequencer state, or ROM. */
export class Spectrum48Tape {
  private readonly compatible: boolean[];
  get supported(): boolean {
    return this.compatible[this.memory.romIndex];
  }
  readonly supports128Menu: boolean;
  get canMount(): boolean {
    return this.canMountRom(this.memory.romIndex);
  }
  canMountRom(index: number): boolean {
    return this.supports128Menu || this.compatible[index];
  }
  status = "No tape mounted.";
  private name: string | null = null;
  private catalog: TapeState["catalog"] = [];
  get state(): TapeState {
    return {
      name: this.name,
      catalog: this.catalog,
      cursor: this.cursor,
      status: this.status,
    };
  }
  get complete(): boolean {
    return (
      !this.typing &&
      !this.returnPending &&
      (!this.blocks || this.cursor === this.blocks.length)
    );
  }
  get blockCount(): number {
    return this.blocks?.length ?? 0;
  }
  /** The latest ROM block operation succeeded and reached the mounted tape's end. */
  get successfullyLoaded(): boolean {
    return this.lastBlockSucceeded && this.cursor === this.blockCount;
  }
  private lastBlockSucceeded = false;
  private menuAutoLoad = false;
  private blocks: TapBlock[] | null = null;
  private cursor = 0;
  private runHeader: TapBlock | null = null;
  returnPending = false;
  private snapshot?: CpuState;
  private typing = false;
  private ready = false;
  private age = 0;
  private phase = -1;
  private delay = 0;
  constructor(
    private readonly memory: BankedMemory,
    private readonly keyboard: KeyboardDevice,
    private readonly owner = OWNER,
    private readonly is48k = () => !memory.expanded,
  ) {
    this.compatible = memory.romPages.map(
      (rom) =>
        TAPE_ROM_SIGNATURE.every((b, i) => rom[0x053f + i] === b) &&
        KEYBOARD_INSTRUCTION.every((b, i) => rom[KEYBOARD_POLL + i] === b),
    );
    this.supports128Menu =
      memory.expanded &&
      this.compatible[1] &&
      supports128TapeMenu(memory.romPages[0]);
    keyboard.subscribe(() => {
      if (
        this.typing &&
        this.phase >= 0 &&
        keyboard.hasOtherSources(this.owner)
      ) {
        this.cancel();
        this.status = "Automatic typing cancelled by keyboard input.";
      }
    });
  }
  mount(bytes: Uint8Array, name: string, autoLoad = true): void {
    if (!this.canMount)
      throw new Error("This ROM is not supported by the flash tape loader.");
    const blocks = parseTape(bytes, name, !this.is48k());
    this.name = name;
    this.catalog = tapeCatalog(blocks);
    this.blocks = blocks;
    this.begin(0, autoLoad);
  }
  assertRunnable(index: number): void {
    if (!Number.isInteger(index) || !this.catalog[index]?.runnable)
      throw new Error(
        "Choose a BASIC program with a valid header and data block to run.",
      );
  }
  run(index: number): void {
    this.assertRunnable(index);
    const block = this.blocks?.[index];
    if (!block) throw new Error("No tape mounted.");
    this.begin(index, true);
    if ((block.payload[13] | (block.payload[14] << 8)) >= 0x8000) {
      // Run a program saved without LINE from its first line. Supply a derived
      // header once, through the normal ROM loader; retain the mounted original.
      const payload = block.payload.slice();
      payload[13] = payload[14] = 0;
      this.runHeader = { ...block, payload };
    }
  }
  private begin(index: number, autoLoad: boolean): void {
    this.cancel(false);
    this.menuAutoLoad = this.supports128Menu && this.memory.romIndex === 0;
    this.cursor = index;
    this.typing = autoLoad;
    this.ready = false;
    this.age = 0;
    this.phase = -1;
    this.delay = 0;
    this.status = autoLoad
      ? `${this.name}: waiting for ${this.menuAutoLoad ? "128K Tape Loader menu" : "BASIC"}…`
      : 'Tape mounted. Enter LOAD "" in BASIC.';
  }
  seek(index: number): void {
    if (!this.blocks) throw new Error("No tape mounted.");
    if (!Number.isInteger(index) || index < 0 || index > this.blocks.length)
      throw new Error("Invalid tape block position.");
    this.cancel(false);
    this.cursor = index;
    this.status =
      index === this.blocks.length
        ? "End of tape. Rewind to load again."
        : `Tape positioned at block ${index + 1}.`;
  }
  eject(): void {
    this.cancel(false);
    this.blocks = null;
    this.name = null;
    this.catalog = [];
    this.cursor = 0;
    this.status = "No tape mounted.";
  }
  // UI operations may arrive between CPU operand reads. Let the result overlay
  // finish so the real RET still executes; only reset/ROM paging may discard it.
  cancel(clearOverlay = true): void {
    this.lastBlockSucceeded = false;
    this.runHeader = null;
    this.typing = false;
    this.keyboard.release(this.owner);
    if (clearOverlay) this.returnPending = false;
  }
  /** Normal ROM paging must retain the mounted tape, cursor and menu key press. */
  romChanged(): void {
    this.returnPending = false;
  }
  reset(rewind = false): void {
    this.cancel();
    if (rewind) this.cursor = 0;
    this.status = this.blocks
      ? rewind
        ? "Tape rewound; automatic loading cancelled."
        : "Tape mounted; automatic loading cancelled."
      : "No tape mounted.";
  }
  frame(): void {
    if (!this.typing) return;
    if (++this.age > 600) {
      this.cancel();
      this.status = `${this.menuAutoLoad ? "128K menu" : "BASIC"} readiness timed out. Load again to retry.`;
      return;
    }
    if (this.keyboard.hasOtherSources(this.owner)) {
      if (this.phase >= 0) {
        this.cancel();
        this.status = "Automatic typing cancelled by keyboard input.";
      }
      return;
    }
    if (!this.ready || this.age < 8) return;
    if (this.delay-- > 0) return;
    this.keyboard.release(this.owner);
    this.phase++;
    const command = this.menuAutoLoad ? MENU_COMMAND : COMMAND;
    if (this.phase >= command.length * 2) {
      this.typing = false;
      this.status = this.menuAutoLoad
        ? "Tape Loader selected; waiting for ROM tape reads…"
        : "LOAD command entered; waiting for ROM tape reads…";
      return;
    }
    if (this.phase % 2 === 0)
      this.keyboard.press(this.owner, command[this.phase / 2]);
    this.delay = 3;
    this.status = this.menuAutoLoad
      ? "Selecting 128K Tape Loader…"
      : 'Typing LOAD ""…';
  }
  poll(address: number): void {
    if (!this.typing) return;
    if (
      this.menuAutoLoad
        ? address === MENU_128_POLL && this.memory.romIndex === 0
        : address === KEYBOARD_POLL && this.supported
    )
      this.ready = true;
  }
  flashLoad(cpu: Z80Cpu, rom: ServiceRom): boolean {
    if (!this.supported || !this.blocks) return false;
    const state = cpu.snapshot(this.snapshot);
    this.snapshot = state;
    // The ROM entry contract keeps the request in AF'. Custom loaders can
    // enter here with their own return address, bypassing the ROM cleanup.
    // RET must use the real stack rather than require a particular caller.
    this.typing = false;
    this.keyboard.release(this.owner);
    const length = (state.main.d << 8) | state.main.e;
    const block = this.runHeader ?? this.blocks[this.cursor];
    this.runHeader = null;
    if (block) this.cursor++;
    let copied = 0;
    let success = false;
    let reason = "End of tape";
    if (block && block.flag === state.alt.a) {
      const loading = (state.alt.f & 1) !== 0;
      const available = Math.min(length, block.payload.length);
      for (; copied < available; copied++) {
        const address = (state.ix + copied) & 0xffff;
        const byte = block.payload[copied];
        if (loading) this.memory.write(address, byte);
        else if (this.memory.read(address) !== byte) break;
      }
      success =
        copied === length &&
        block.payload.length === length &&
        block.checksumValid;
      reason =
        copied < available
          ? "VERIFY mismatch"
          : block.payload.length !== length
            ? "Tape block length mismatch"
            : "Tape checksum error";
    } else if (block) reason = "Tape block flag mismatch";
    const ix = (state.ix + copied) & 0xffff,
      remaining = (length - copied) & 0xffff;
    rom.tapeResult(ix, remaining, success);
    this.returnPending = true;
    this.lastBlockSucceeded = success;
    this.status = success
      ? `Block ${this.cursor}/${this.blocks.length} loaded${this.cursor === this.blocks.length ? "; end of tape" : ""}.`
      : `${reason} (block ${this.cursor}).`;
    return true;
  }
}
