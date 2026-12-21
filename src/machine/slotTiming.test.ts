import { expect, it } from "vitest";
import type { TimedVideo } from "../devices/video";
import { scriptedBus } from "../test/scriptedBus";
import { createMachine } from "./machine";

it.each([
  { cpu7: false, slots: [2, 10, 18] },
  { cpu7: true, slots: [1, 5, 9, 13, 17] },
])(
  "services opcode requests once in their memory slot (turbo=$cpu7)",
  ({ cpu7, slots }) => {
    const reads: { slot: number; address: number }[] = [];
    const machine = createMachine({
      rom: new Uint8Array(16384),
      cpu7,
      devices: [
        {
          id: "opcode-observer",
          memoryInterceptors: [
            {
              start: 0,
              end: 0x3fff,
              read: (address) => {
                reads.push({ slot: machine.framePosition, address });
                return undefined;
              },
            },
          ],
        },
      ],
    });
    machine.advancePixels(19);
    expect(reads).toEqual(slots.map((slot, address) => ({ slot, address })));
  },
);

it("applies slot-head screen paging before the video memory access", () => {
  const machine = createMachine({ rom: new Uint8Array(32768) });
  machine.memory.ramPages[5].fill(0x11);
  machine.memory.ramPages[7].fill(0x77);
  const bus = scriptedBus(machine.cpu);
  Object.assign(bus, {
    nIORQ: 0,
    nM1: 1,
    nWR: 0,
    addr: 0x7ffd,
    data: 8,
  });
  machine.advancePixels(1);
  expect(machine.memoryMapping.screenPage).toBe(7);
  expect((machine.video as TimedVideo).pixelFetch).toBe(0x77);
});

it.each([false, true])(
  "latches an interrupt vector once and retains it through WAIT (turbo=%s)",
  (cpu7) => {
    const rom = new Uint8Array(16384);
    rom.set([0xed, 0x5e, 0xfb, 0x76]); // IM 2; EI; HALT
    const machine = createMachine({ rom, cpu7 });
    let data = machine.cpu.bus.data;
    let acknowledgeWrites = 0;
    Object.defineProperty(machine.cpu.bus, "data", {
      get: () => data,
      set: (value: number | undefined) => {
        data = value;
        if (machine.cpu.bus.nIORQ === 0 && machine.cpu.bus.nM1 === 0)
          acknowledgeWrites++;
      },
    });
    const interrupt = machine.videoPreset.width * machine.videoPreset.height;
    // The raster's scheduled interrupt wakes the halted CPU.
    for (let count = 0; count < interrupt + 100; count++) {
      machine.advancePixels(1);
      if (machine.cpu.bus.nIORQ === 0 && machine.cpu.bus.nM1 === 0) break;
    }
    expect(machine.cpu.bus.nIORQ).toBe(0);
    expect(machine.cpu.bus.nM1).toBe(0);
    expect(acknowledgeWrites).toBe(0); // Final falling edge; next slot services it.
    machine.cpu.bus.nWAIT = 0;
    machine.advancePixels(80);
    expect(acknowledgeWrites).toBe(1);
    expect(machine.cpu.bus.data).toBe(255);
    expect(machine.cpu.bus.nINT).toBe(1);
    expect(machine.cpu.bus.nIORQ).toBe(0);
    machine.cpu.bus.nWAIT = 1;
    for (let count = 0; count < 8 && machine.cpu.bus.nIORQ === 0; count++)
      machine.advancePixels(1);
    expect(machine.cpu.bus.nIORQ).toBe(1);
    expect(machine.cpu.regs.wz).toBe(255);
    expect(acknowledgeWrites).toBe(1);
  },
);

it.each([false, true])(
  "writes once at MREQ before WR even through WAIT (turbo=%s)",
  (cpu7) => {
    const rom = new Uint8Array(16384);
    rom.set([0x3e, 42, 0x32, 0, 0x80, 0x76]);
    const strobes: number[] = [];
    const m = createMachine({
      rom,
      cpu7,
      devices: [
        {
          id: "write-observer",
          memoryInterceptors: [
            {
              start: 0x8000,
              end: 0x8000,
              write: () => {
                strobes.push(m.cpu.bus.outputPins);
                m.cpu.bus.nWAIT = 0;
                return false;
              },
            },
          ],
        },
      ],
    });
    for (let i = 0; i < 100 && !strobes.length; i++) m.advancePixels(1);
    expect(strobes).toEqual([0x02]); // MREQ alone
    expect(m.memory.read(0x8000)).toBe(42);
    m.advancePixels(40);
    expect(m.cpu.bus.outputPins).toBe(0x0a); // MREQ + WR
    m.cpu.bus.nWAIT = 1;
    m.advancePixels(50);
    expect(strobes).toEqual([0x02]);
  },
);

it("requires a driven inactive MREQ between floating, refresh and memory requests", () => {
  const m = createMachine({ rom: new Uint8Array(16384) });
  const b = scriptedBus(m.cpu);
  Object.assign(b, {
    addr: 0x8000,
    data: 42,
    nMREQ: undefined,
    nRD: undefined,
  });
  m.advancePixels(1);
  Object.assign(b, { nMREQ: 0, nRD: 1 });
  m.advancePixels(1);
  expect(m.memory.read(0x8000)).toBe(255);
  b.nMREQ = 1;
  m.advancePixels(1);
  b.nMREQ = b.nRFSH = 0;
  m.advancePixels(1);
  b.nRFSH = 1;
  m.advancePixels(1);
  expect(m.memory.read(0x8000)).toBe(255);
  b.nMREQ = 1;
  m.advancePixels(1);
  b.nMREQ = 0;
  m.advancePixels(1);
  expect(m.memory.read(0x8000)).toBe(42);
});
