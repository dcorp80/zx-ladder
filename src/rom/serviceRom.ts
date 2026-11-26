import type { RegBank } from "@dcorp80/z80cpu";
import { ROM_SIZE } from "../devices/memory";

export const TAPE_ENTRY = 0x056c;
export const TAPE_RET = TAPE_ENTRY + 12;
export const KEYBOARD_POLL = 0x10a8;
const DOS_ENTRIES = [0x3d03, 0x3d13, 0x3d21] as const;
export const DOS_RETURN = 0x3e00;
export const KEYBOARD_INSTRUCTION = [0xfd, 0xcb, 0x02, 0x5e] as const;

// Each machine has its own image. The host patches result operands; the Z80
// executes the instructions and does its own stack, flags and interrupt work.
export class ServiceRom {
  readonly page = new Array<number>(ROM_SIZE).fill(0xff);
  constructor() {
    const put = (address: number, bytes: readonly number[]) => {
      for (let i = 0; i < bytes.length; i++) this.page[address + i] = bytes[i];
    };
    // EX AF,AF'; LD IX,nn; LD DE,nn; LD A,n; CP 1; RET
    put(
      TAPE_ENTRY,
      [0x08, 0xdd, 0x21, 0, 0, 0x11, 0, 0, 0x3e, 0, 0xfe, 1, 0xc9],
    );
    put(KEYBOARD_POLL, KEYBOARD_INSTRUCTION);
    for (const entry of DOS_ENTRIES)
      put(entry, [0xf3, 0xc3, DOS_RETURN & 255, DOS_RETURN >>> 8]);
    // LD HL,AF; PUSH HL; POP AF; LD BC,nn; LD DE,nn; LD HL,nn; [EI]; RET
    put(
      DOS_RETURN,
      [0x21, 0, 0, 0xe5, 0xf1, 0x01, 0, 0, 0x11, 0, 0, 0x21, 0, 0, 0xc9, 0xc9],
    );
  }
  tapeResult(ix: number, remaining: number, success: boolean): void {
    this.page[TAPE_ENTRY + 3] = ix & 255;
    this.page[TAPE_ENTRY + 4] = ix >>> 8;
    this.page[TAPE_ENTRY + 6] = remaining & 255;
    this.page[TAPE_ENTRY + 7] = remaining >>> 8;
    this.page[TAPE_ENTRY + 9] = success ? 0 : 1;
  }
  dosResult(r: RegBank, iff1: boolean): number {
    this.page[DOS_RETURN + 1] = r.f;
    this.page[DOS_RETURN + 2] = r.a;
    this.page[DOS_RETURN + 6] = r.c;
    this.page[DOS_RETURN + 7] = r.b;
    this.page[DOS_RETURN + 9] = r.e;
    this.page[DOS_RETURN + 10] = r.d;
    this.page[DOS_RETURN + 12] = r.l;
    this.page[DOS_RETURN + 13] = r.h;
    this.page[DOS_RETURN + 14] = iff1 ? 0xfb : 0xc9;
    return DOS_RETURN + (iff1 ? 15 : 14);
  }
}
