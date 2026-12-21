import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { scriptedBus } from "../test/scriptedBus";
import { createMachine, type Machine } from "./machine";

function beforeFetch(m: Machine, address: number) {
  const b = m.cpu.bus;
  for (let i = 0; i < 500; i++) {
    if (b.addr === address && !b.nM1 && !b.nMREQ && !b.nRD) return;
    m.advancePixels(1);
  }
  throw Error(`Missing M1 at ${address.toString(16)}`);
}

it("inhibits a pending OUT to 7FFD throughout reset and recovery", () => {
  const rom = new Uint8Array(32768);
  rom.set([0x01, 0xfd, 0x7f, 0x3e, 0x3f, 0xed, 0x79, 0x76]); // OUT (7FFD),3F
  const m = createMachine({ rom });
  for (let i = 0; i < 200 && m.cpu.bus.nIORQ; i++) m.advancePixels(1);
  expect(m.cpu.bus.nIORQ).toBe(0);
  expect(m.mcu.latch).toBe(0);
  m.setReset(true);
  m.advancePixels(20);
  expect(m.mcu.latch).toBe(0);
  m.setReset(false);
  m.advancePixels(12);
  expect(m.mcu.latch).toBe(0);
  expect(m.memoryMapping).toEqual({ ramPage: 0, romPage: 0, screenPage: 5 });
});

it.each([false, true])(
  "drops a pending DOS fetch on RESET (turbo=%s)",
  (cpu7) => {
    const rom = new Uint8Array(16384);
    rom.set([0xc3, 0, 0x3d]);
    const m = createMachine({ rom, cpu7 });
    beforeFetch(m, 0x3d00);
    m.setReset(true);
    m.setReset(false);
    m.advancePixels(10);
    expect(m.disk.dosEnabled).toBe(false);
    expect(m.disk.romRequired).toBe(false);
  },
);

it.each([false, true])(
  "does not enter the flash trap during RESET (turbo=%s)",
  (cpu7) => {
    const rom = new Uint8Array(readFileSync("public/roms/48.rom"));
    rom.set([
      0x31, 0, 0xff, 0xdd, 0x21, 0, 0x80, 0x11, 3, 0, 0x3e, 255, 0x37, 0x08,
      0xcd, 0x6c, 5, 0x76,
    ]);
    const m = createMachine({ rom, cpu7 });
    m.mountTape(new Uint8Array([5, 0, 255, 1, 2, 3, 255]), "reset.tap");
    beforeFetch(m, 0x056c);
    m.setReset(true);
    m.setReset(false);
    m.advancePixels(10);
    expect(m.tapeState.cursor).toBe(0);
    expect(m.memory.read(0x8002)).toBe(255);
    expect(m.service.routineActive).toBe(false);
  },
);

it.each([false, true])(
  "does not join a discarded ED to the first post-reset opcode (turbo=%s)",
  (cpu7) => {
    const rom = new Uint8Array(16384);
    rom.set([0x56, 0, 0xed, 0, 0x76]); // 56 alone is LD D,(HL), ED 56 would set IM 1.
    const m = createMachine({ rom, cpu7 });
    beforeFetch(m, 2);
    m.setReset(true);
    m.setReset(false);
    m.advancePixels(200);
    expect(m.cpu.snapshot().im).toBe(0);
    expect(m.takeSnapshot().im).toBe(0);
    expect(m.cpu.snapshot().im).toBe(0);
  },
);

it.each([false, true])(
  "clears Magic on RESET and accepts it immediately on release (turbo=%s)",
  (cpu7) => {
    const rom = new Uint8Array(16384);
    rom.set([0x31, 0, 0xff, 0x76]);
    const dos = new Uint8Array(16384);
    dos[0x66] = 0x76;
    const m = createMachine({ rom, cpu7 });
    m.setDosRom(dos);
    const pulse = vi.spyOn(m.cpu, "nmi");
    m.pressDiskMagic();
    beforeFetch(m, 3); // Discarded M1 at the return PC.
    expect(pulse).toHaveBeenCalledTimes(1);
    m.setReset(true);
    m.pressDiskMagic();
    m.advancePixels(20);
    expect(m.disk.magicPending).toBe(false);
    m.setReset(false);
    m.pressDiskMagic();
    m.pressDiskMagic();
    expect(m.disk.magicPending).toBe(true);
    m.advancePixels(300);
    expect(pulse).toHaveBeenCalledTimes(2);
    expect(m.disk.magicPending).toBe(false);
    expect(m.disk.dosEnabled).toBe(true);
    expect(m.cpu.bus.nHALT).toBe(0);
  },
);

it.each([false, true])(
  "consumes a held MREQ on the final RESET edge without replay (turbo=%s)",
  (cpu7) => {
    const m = createMachine({ rom: new Uint8Array(16384), cpu7 });
    const b = scriptedBus(m.cpu);
    let edge = 0;
    m.cpu.clockEdge = () => {
      if (++edge === 6) Object.assign(b, { nMREQ: 0, addr: 0x8000, data: 42 });
    };
    m.setReset(true);
    m.setReset(false);
    m.advancePixels(12);
    expect(m.memory.read(0x8000)).toBe(255);
    b.nMREQ = 1;
    m.advancePixels(1);
    b.nMREQ = 0;
    m.advancePixels(1);
    expect(m.memory.read(0x8000)).toBe(42);
  },
);
