import { readFileSync } from "node:fs";
import { StepId } from "@dcorp80/z80cpu";
import { expect, it, vi } from "vitest";
import { createMachine } from "../machine/machine";
import {
  DOS_RETURN,
  KEYBOARD_POLL,
  TAPE_ENTRY,
  TAPE_RET,
} from "../rom/serviceRom";
import { ExtensionRom } from "./memory";

const firmware = new Uint8Array(readFileSync("public/roms/48.rom"));
const tape = new Uint8Array([5, 0, 255, 1, 2, 3, 255]);

function tapeCallRom(): Uint8Array {
  const rom = firmware.slice();
  // SP=FF00, IX=8000, DE=3, flag=FF and carry set in AF', then CALL and HALT.
  rom.set([
    0x31, 0, 0xff, 0xdd, 0x21, 0, 0x80, 0x11, 3, 0, 0x3e, 255, 0x37, 0x08, 0xcd,
    0x6c, 5, 0x76,
  ]);
  return rom;
}

it("pages the verified keyboard instruction for CPU fetches and restores the underlying 7FFD selection", () => {
  const pair = new Uint8Array(32768);
  pair.set(firmware, 16384);
  const m = createMachine({ rom: pair });
  const read = (address: number, opcode = false) =>
    m.bus.readCpuMemory(address, opcode, m.cpu);
  expect(read(KEYBOARD_POLL, true)).toBe(0);
  m.mcu.write(16);
  expect(read(KEYBOARD_POLL)).toBe(0xfd);
  expect(m.memory.cpuRomSlot).toBe(1);
  expect(read(KEYBOARD_POLL, true)).toBe(0xfd);
  expect(m.memory.cpuRomSlot).toBe(ExtensionRom.Service);
  expect(read(0)).toBe(0xff);
  expect(m.bus.readMemory(0)).toBe(firmware[0]);
  expect(read(KEYBOARD_POLL + 1, true)).toBe(0xcb);
  expect(read(KEYBOARD_POLL + 2)).toBe(2);
  expect(read(KEYBOARD_POLL + 3)).toBe(0x5e);
  expect(m.memory.cpuRomSlot).toBe(1);
  read(KEYBOARD_POLL, true);
  m.mcu.write(0);
  expect(read(KEYBOARD_POLL + 1, true)).toBe(0);
  expect(m.memory.cpuRomSlot).toBe(0);
});

it("uses slot 2 for a supplied DOS image and slot 3 only for a supported ROM-free call", () => {
  const m = createMachine({ rom: firmware });
  const read = (address: number, opcode = false) =>
    m.bus.readCpuMemory(address, opcode, m.cpu);
  const dos = new Uint8Array(16384).fill(0x76);
  m.setDosRom(dos);
  expect(read(0x3d13)).toBe(firmware[0x3d13]);
  expect(read(0x3d13, true)).toBe(0x76);
  expect(m.memory.cpuRomSlot).toBe(ExtensionRom.Disk);
  expect(read(TAPE_ENTRY, true)).toBe(0x76);
  expect(read(0x4000, true)).toBe(255);
  m.setDosRom(null);
  expect(read(0x3d13, true)).toBe(0xf3);
  expect(m.memory.cpuRomSlot).toBe(ExtensionRom.Service);
  expect(read(0x3d14, true)).toBe(0xc3);
  expect(read(0x3d15) | (read(0x3d16) << 8)).toBe(DOS_RETURN);
  expect(read(DOS_RETURN, true)).toBe(0x21);
  expect(m.disk.dosEnabled).toBe(false);
  expect(m.memory.cpuRomSlot).toBe(ExtensionRom.Service);
  m.setReset(true);
  expect(m.memory.cpuRomSlot).toBe(0);
  expect(m.memory.read(0x4000)).toBe(255);
});

it.each([false, true])(
  "resumes an interrupted tape routine through the real Z80 stack (turbo=%s)",
  (cpu7) => {
    const rom = tapeCallRom();
    // The handler in Spectrum ROM records that it ran, then executes RETN.
    rom.set([0xf5, 0x3e, 0x5a, 0x32, 0, 0x91, 0xf1, 0xed, 0x45], 0x66);
    const m = createMachine({ rom, cpu7 });
    m.mountTape(tape, "irq.tap");
    for (
      let i = 0;
      i < 1000 && m.memory.cpuRomSlot !== ExtensionRom.Service;
      i++
    )
      m.advancePixels(1);
    expect(m.memory.cpuRomSlot).toBe(ExtensionRom.Service);
    m.signalNmi();
    m.advancePixels(1500);
    expect(m.memory.read(0x9100)).toBe(0x5a);
    expect(m.memory.read(0x8002)).toBe(3);
    expect(m.tapeState.cursor).toBe(1);
    expect(m.cpu.snapshot()).toMatchObject({
      ix: 0x8003,
      sp: 0xff00,
      main: { d: 0, e: 0 },
    });
    expect(m.cpu.bus.nHALT).toBe(0);
    expect(m.memory.cpuRomSlot).toBe(0);
  },
);

it.each([false, true])(
  "Magic saves the guest return address and completed flash load (turbo=%s)",
  (cpu7) => {
    const rom = tapeCallRom();
    const dos = new Uint8Array(16384);
    dos.set([0xc3, 0, 0x90], 0x66);
    for (const fetch of [TAPE_ENTRY, TAPE_ENTRY + 5, TAPE_RET]) {
      const m = createMachine({ rom, cpu7 });
      m.setDosRom(dos);
      m.mountTape(tape, "magic.tap");
      // RAM handler records the NMI return PC while preserving HL and the stack.
      [0xe3, 0x22, 0, 0x91, 0xe3, 0xed, 0x45].forEach((byte, i) => {
        m.memory.write(0x9000 + i, byte);
      });
      for (let i = 0; i < 1000; i++) {
        if (m.cpu.bus.addr === fetch && m.cpu.nextStep === StepId.M1_T2_0)
          break;
        m.advancePixels(1);
      }
      expect(m.cpu.bus.addr).toBe(fetch);
      expect(m.cpu.nextStep).toBe(StepId.M1_T2_0);
      m.pressDiskMagic();
      m.advancePixels(1500);
      expect(m.memory.read(0x9100) | (m.memory.read(0x9101) << 8)).toBe(0x11);
      expect(m.memory.read(0x8002)).toBe(3);
      expect(m.tapeState.cursor).toBe(1);
      expect(m.cpu.snapshot()).toMatchObject({
        ix: 0x8003,
        sp: 0xff00,
        main: { d: 0, e: 0 },
      });
      expect(m.cpu.bus.nHALT).toBe(0);
    }
  },
);

it("releases slot 3 before the IM 2 vector is read from Spectrum ROM", () => {
  const rom = firmware.slice();
  // LD SP,FF00; LD A,2; LD I,A; IM 2; EI; set up the flash request; CALL; HALT.
  rom.set([
    0x31, 0, 0xff, 0x3e, 2, 0xed, 0x47, 0xed, 0x5e, 0xfb, 0xdd, 0x21, 0, 0x80,
    0x11, 3, 0, 0x3e, 255, 0x37, 0x08, 0xcd, 0x6c, 5, 0x76,
  ]);
  rom.set([0, 0x90], 0x02ff);
  let acknowledged = false;
  const m = createMachine({
    rom,
    devices: [
      {
        id: "test-irq",
        clock: [
          {
            divider: 1,
            phase: 0,
            tick: () => {
              if (!acknowledged && m.memory.cpuRomSlot === ExtensionRom.Service)
                m.cpu.bus.nINT = 0;
            },
          },
        ],
        interruptAcknowledge: () => {
          acknowledged = true;
        },
      },
    ],
  });
  // The RAM handler records the call and returns to the interrupted instruction.
  [0xf5, 0x3e, 0x5a, 0x32, 0, 0x91, 0xf1, 0xed, 0x4d].forEach((b, i) => {
    m.memory.write(0x9000 + i, b);
  });
  m.mountTape(tape, "irq.tap");
  m.advancePixels(2000);
  expect(acknowledged).toBe(true);
  expect(m.memory.read(0x9100)).toBe(0x5a);
  expect(m.cpu.snapshot()).toMatchObject({ ix: 0x8003, sp: 0xff00 });
  expect(m.cpu.bus.nHALT).toBe(0);
  expect(m.memory.cpuRomSlot).toBe(0);
});

it.each([false, true])(
  "waits for the last prefix, ignores the discarded ED and pages on vector RD (turbo=%s)",
  (cpu7) => {
    const rom = new Uint8Array(16384);
    // Repeated index prefixes before IM 2. The ED at the return PC never executes.
    rom.set([0xdd, 0xfd, 0xed, 0x5e, 0xed, 0x56]);
    const dos = new Uint8Array(16384);
    dos.set([0x56, 0x76], 0x66);
    const m = createMachine({ rom, cpu7 });
    m.setDosRom(dos);
    const pulse = vi.spyOn(m.cpu, "nmi");
    const select = vi.spyOn(m.nmi, "latchAddress");
    const edge = m.cpu.clockEdge;
    const levels: boolean[] = [];
    m.cpu.clockEdge = () => {
      const b = m.cpu.bus;
      if (b.addr === 0x66 && !b.nM1) levels.push(m.disk.dosEnabled);
      edge();
    };
    m.pressDiskMagic();
    for (let i = 0; i < 100 && !pulse.mock.calls.length; i++)
      m.advancePixels(1);
    expect(pulse).toHaveBeenCalledTimes(1);
    expect(m.cpu.bus.addr).toBe(3);
    m.advancePixels(150);
    expect(select).toHaveBeenCalledWith(0x66);
    expect(levels.slice(0, 2)).toEqual([false, true]);
    expect(m.disk.magicPending).toBe(false);
    expect(m.cpu.snapshot().im).toBe(2);
    expect(m.interruptMode.opcode).toBe(0x5e);
  },
);
