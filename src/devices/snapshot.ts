import { StepId, type Z80Cpu } from "@dcorp80/z80cpu";
import {
  blankSnapshot,
  type Snapshot,
  validateRestoreImage,
} from "../files/snapshot";
import type { Machine } from "../machine/machine";
import { ExtensionRom } from "./memory";

/** Tracks only decoded M1 bytes. The indexed CB displacement/opcode use data reads. */
export class InterruptModeLatch {
  opcode = 0x46;
  private prefix = 0;
  canSignalAfter(byte: number) {
    if (this.prefix === 0xcb || this.prefix === 0xed) return true;
    return (
      byte !== 0xed &&
      byte !== 0xdd &&
      byte !== 0xfd &&
      byte !== 0xcb &&
      byte !== 0xfb &&
      byte !== 0xf3
    );
  }
  decodesHalt(byte: number) {
    return byte === 0x76 && this.prefix !== 0xcb && this.prefix !== 0xed;
  }
  reset() {
    this.opcode = 0x46;
    this.prefix = 0;
  }
  observe(byte: number) {
    if (this.prefix === 0xed || this.prefix === 0xcb) {
      if (this.prefix === 0xed && (byte & 0xc7) === 0x46) this.opcode = byte;
      this.prefix = 0;
    } else if (this.prefix && byte === 0xcb) this.prefix = 0;
    else
      this.prefix =
        byte === 0xed || byte === 0xcb || byte === 0xdd || byte === 0xfd
          ? byte
          : 0;
  }
}

const ENTRY = 0x66,
  RESTORE = 0x200,
  STACK = 0x3800;
const lo = (w: number) => w & 255,
  hi = (w: number) => w >>> 8;
const adjustR = (r: number, count: number) => (r & 128) | ((r + count) & 127);
// Save original registers on a private stack, followed by I/F, R/F and paging/F.
const captureCode = [
  0x31,
  lo(STACK),
  hi(STACK),
  0xf5,
  0xc5,
  0xd5,
  0xe5, // SP, main AF/BC/DE/HL
  0x08,
  0xd9,
  0xf5,
  0xc5,
  0xd5,
  0xe5, // alternate banks
  0xdd,
  0xe5,
  0xfd,
  0xe5, // IX/IY
  0xed,
  0x57,
  0xf5, // I and IFF2
  0xed,
  0x5f,
  0xf5, // R
  0x01,
  0xfd,
  0x7f,
  0xed,
  0x78,
  0xf5, // IN A,(7FFD)
  0xc3,
  lo(RESTORE),
  hi(RESTORE),
];
const CAPTURE_R_M1 = 1 + 20; // throwaway M1 and fetches through ED 5F (checked by bus tests)
function restoreCode(s: Snapshot) {
  const w = s.words,
    code: number[] = [];
  const ld = (op: number, n: number) => code.push(op, lo(n), hi(n));
  const af = (n: number) => {
    ld(0x21, n);
    code.push(0xe5, 0xf1);
  };
  ld(0x31, STACK);
  af(w[4]);
  ld(1, w[5]);
  ld(0x11, w[6]);
  ld(0x21, w[7]);
  code.push(8, 0xd9);
  ld(1, w[1]);
  ld(0x11, w[2]);
  code.push(0xdd);
  ld(0x21, w[8]);
  code.push(0xfd);
  ld(0x21, w[9]);
  ld(0x21, w[0]);
  code.push(0xe5);
  ld(0x21, w[3]);
  code.push(
    0x3e,
    s.i,
    0xed,
    0x47,
    0xed,
    s.imOpcode ?? [0x46, 0x56, 0x5e][s.im],
    0x3e,
    adjustR(s.r, -5 - Number(s.halted)),
    0xed,
    0x4f,
    0xf1,
  );
  ld(0x31, (w[10] - 2) & 65535);
  code.push(s.iff2 ? 0xfb : 0xf3, 0xed, 0x45);
  return code;
}

export type CpuMemoryBus = Pick<
  Machine["bus"],
  "readCpuMemory" | "writeMemory"
>;

/** Installed only for the synchronous snapshot transaction. Regular memory writes bypass it. */
export class SnapshotTransaction implements CpuMemoryBus {
  private phase:
    | "waiting"
    | "signaled"
    | "push"
    | "firmware"
    | "return"
    | "handoff"
    | "halt"
    | "done"
    | "rejected" = "waiting";
  private pc = 0;
  private sp = 0;
  private pushes = 0;
  private pops = 0;
  private halted = false;
  private end = 0;
  private readonly m: Machine;
  private readonly image: Snapshot;
  private readonly loading: boolean;
  private get rom() {
    return this.m.service.snapshotRom;
  }
  constructor(m: Machine, target?: Snapshot) {
    this.m = m;
    this.loading = !!target;
    this.image = target ?? blankSnapshot(m.memory.expanded);
    if (target) {
      if (target.unsupported) throw Error(target.unsupported);
      if (target.iff1 !== target.iff2)
        throw Error("Cannot restore unequal IFF1 and IFF2 with RETN.");
      if (target.expanded && !m.memory.expanded)
        throw Error("This snapshot needs a 128K ROM.");
      if (target.dos && !m.disk.rom)
        throw Error("This snapshot needs a TR-DOS ROM.");
      validateRestoreImage(target);
    }
  }
  execute() {
    const m = this.m;
    if (m.cpu.bus.nRESET === 0 || m.disk.magicPending)
      throw Error("Reset or Magic is active.");
    if (!this.loading && m.disk.dosEnabled)
      throw Error("Exit TR-DOS to take a snapshot.");
    for (let slots = 0; slots < 2 * m.videoPreset.pixelsPerFrame; slots++) {
      m.advancePixels(
        1,
        this,
        this.phase !== "waiting" && this.phase !== "signaled",
      );
      if (this.phase === "done") return this.image;
      if (this.phase === "rejected")
        throw Error("Exit TR-DOS to take a snapshot.");
    }
    throw Error("Snapshot service did not reach a guest instruction boundary.");
  }
  private installRestore() {
    const s = this.image,
      m = this.m;
    if (this.loading) {
      m.flushSound();
      m.service.reset(false);
      m.disk.reset();
      s.pages.forEach((bank, n) => {
        if (bank) {
          const ram = m.memory.ramPages[n];
          for (let i = 0; i < bank.length; i++) ram[i] = bank[i];
        }
      });
      m.mcu.reset(s.expanded ? s.latch : 0x30);
      m.disk.dosEnabled = s.dos;
      m.border.value = ((s.fe ?? 0) & 0xf8) | s.border;
      for (let n = 0; n < 15; n++) {
        m.ay.select(n);
        m.ay.write(s.ay?.registers[n] ?? 0);
      }
      m.ay.select(s.ay?.selected ?? 0);
      m.memory.selectCpuRom(ExtensionRom.Service);
    }
    const bytes = restoreCode(s);
    bytes.forEach((b, i) => {
      this.rom[RESTORE + i] = b;
    });
    this.end = RESTORE + bytes.length - 1;
  }
  private captured() {
    const s = this.image,
      m = this.m;
    const stackWord = (n: number) =>
      this.rom[STACK - 2 * n] | (this.rom[STACK - 2 * n + 1] << 8);
    s.words = Array.from({ length: 10 }, (_, i) => stackWord(i + 1));
    s.words.push(this.sp, this.pc);
    s.i = hi(stackWord(11));
    s.iff1 = s.iff2 = !!(stackWord(11) & 4);
    s.r = adjustR(hi(stackWord(12)), -CAPTURE_R_M1);
    s.latch = s.expanded ? hi(stackWord(13)) : 0;
    s.imOpcode = m.interruptMode.opcode;
    s.im = [0, 0, 1, 2][(s.imOpcode >>> 3) & 3];
    s.halted = this.halted;
    for (const n of s.expanded ? [0, 1, 2, 3, 4, 5, 6, 7] : [0, 2, 5])
      s.pages[n] = Uint8Array.from(m.memory.ramPages[n]);
    s.ay = {
      selected: m.ay.selectedRegister,
      registers: [...m.ay.registers, 255],
    };
    this.installRestore();
  }
  readCpuMemory(address: number, opcode: boolean, cpu: Z80Cpu): number {
    const m = this.m;
    if (this.phase === "waiting") {
      const byte = m.bus.readCpuMemory(address, opcode, cpu);
      if (!this.loading && m.disk.dosEnabled) {
        this.phase = "rejected";
        return byte;
      }
      // Avoid sampling an EI/DI or a prefix chain halfway through execution.
      if (
        opcode &&
        cpu.nextStep === StepId.M1_T2_0 &&
        !m.service.routineActive &&
        (cpu.bus.nHALT === 0 || m.interruptMode.canSignalAfter(byte))
      ) {
        this.halted = cpu.bus.nHALT === 0 || m.interruptMode.decodesHalt(byte);
        this.phase = "signaled";
        cpu.nmi();
      }
      return byte;
    }
    if (
      this.phase === "signaled" &&
      opcode &&
      cpu.nextStep === StepId.NMI_M1_T2_0
    ) {
      this.phase = "push";
      this.imageAtEntry();
      return m.memory.read(address);
    }
    if (
      this.phase === "push" &&
      this.pushes === 2 &&
      opcode &&
      address === ENTRY
    ) {
      m.memory.selectCpuRom(ExtensionRom.Service);
      this.phase = "firmware";
      if (this.loading) {
        this.installRestore();
        this.rom.splice(ENTRY, 3, 0xc3, lo(RESTORE), hi(RESTORE));
      } else
        captureCode.forEach((b, i) => {
          this.rom[ENTRY + i] = b;
        });
    }
    if (this.phase === "firmware") {
      if (!this.loading && address === RESTORE && opcode) this.captured();
      const byte = this.rom[address];
      if (address === this.end && opcode) {
        m.memory.selectCpuRom();
        this.phase = "return";
      }
      return byte;
    }
    if (this.phase === "return" && !opcode) {
      const target = (this.image.words[11] - Number(this.image.halted)) & 65535;
      if (++this.pops === 2) this.phase = "handoff";
      return this.pops === 1 ? lo(target) : hi(target);
    }
    if (this.phase === "handoff" && opcode) {
      if (this.image.halted) {
        this.phase = "halt";
        return 0x76;
      }
      this.phase = "done";
    } else if (this.phase === "halt" && opcode) this.phase = "done";
    return m.bus.readCpuMemory(address, opcode, cpu);
  }
  private imageAtEntry() {
    if (!this.loading) {
      this.image.border = this.m.border.color;
      this.image.fe = this.m.border.value;
    }
  }
  writeMemory(address: number, value: number) {
    if (this.phase === "push") {
      if (this.pushes++ === 0) {
        this.pc = value << 8;
        this.sp = (address + 1) & 65535;
      } else this.pc |= value;
    } else if (this.phase === "firmware") this.rom[address] = value;
    else this.m.bus.writeMemory(address, value);
  }
}
