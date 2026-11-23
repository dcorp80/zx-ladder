import { expect, it } from "vitest";
import type { TimedVideo } from "../devices/video";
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
  machine.cpu.clockEdge = () => {};
  Object.assign(machine.cpu.bus, {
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
    rom.set([0xfb, 0x76]); // EI; HALT
    const machine = createMachine({ rom, cpu7 });
    machine.cpu.ctl.imFa = 1;
    machine.cpu.ctl.imFb = 1;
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
