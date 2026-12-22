import { expect, it, vi } from "vitest";
import {
  LVIV_VIDEO_PRESET,
  PENTAGON_VIDEO_PRESET,
} from "../devices/videoPresets";
import { scriptedBus } from "../test/scriptedBus";
import { Counter } from "./counters";
import { createMachine } from "./machine";

const first = 68 * 448 + 128; // V=0, raw H=0
const frame = 312 * 448;
const lviv = (rom = new Uint8Array(32768)) =>
  createMachine({ model: "lviv", rom });

it("keeps Lviv hardware distinct from the Lviv raster on Pentagon", () => {
  const m = createMachine({
    model: "lviv",
    rom: new Uint8Array(32768),
    cpu7: true,
    videoPreset: PENTAGON_VIDEO_PRESET,
  });
  m.setVideoPreset(PENTAGON_VIDEO_PRESET);
  m.setTurbo(true);
  m.setExtendedMode(true);
  expect(m.extendedMode).toBe(false);
  m.bus.writeIo(0xeff7, 64);
  m.advancePixels(16);
  expect(m.extendedMode).toBe(false);
  expect(m.videoPreset).toBe(LVIV_VIDEO_PRESET);
  expect(m.videoPresetPending).toBe(false);
  expect(m.cpu7).toBe(false);
  const old = createMachine({
    rom: new Uint8Array(32768),
    cpu7: true,
    videoPreset: LVIV_VIDEO_PRESET,
  });
  old.bus.writeIo(0xeff7, 64);
  expect(old.extendedMode).toBe(true);
  expect(old.cpu7).toBe(true);
});

it.each([true, false])(
  "fetches each raw display pair once, with delayed output (technical=%s)",
  (technical) => {
    const m = lviv();
    m.setShowTechnicalFields(technical);
    const slots: number[] = [];
    const addresses: number[] = [];
    vi.spyOn(m.memory, "readScreen").mockImplementation((address) => {
      slots.push(m.framePosition);
      addresses.push(address);
      return address >= 0x5800 ? 1 + (address & 31) : (address ^ 0xaa) & 255;
    });
    m.advanceFrame();
    const expectedSlots: number[] = [],
      expectedAddresses: number[] = [];
    const pixels: number[] = [],
      attributes: number[] = [];
    const { pixels: captured, attributes: colors } = m.video.completed;
    for (let y = 0; y < 192; y++) {
      for (let x = 0; x < 32; x++) {
        const pair = first + y * 448 + (x >>> 1) * 16;
        const slot = pair + (x & 1 ? 9 : 5);
        expectedSlots.push(slot, slot + 2);
        expectedAddresses.push(
          0x5800 + (y >>> 3) * 32 + x,
          0x4000 + (y >>> 6) * 2048 + (y & 7) * 256 + ((y >>> 3) & 7) * 32 + x,
        );
        const output = (first + y * 448 + (x + 1) * 8) >>> 3;
        pixels.push(captured[output]);
        attributes.push(colors[output]);
      }
    }
    expect(slots).toEqual(expectedSlots);
    expect(addresses).toEqual(expectedAddresses);
    expect(pixels).toEqual(
      expectedAddresses
        .filter((_, i) => i % 2 === 1)
        .map((a) => (a ^ 0xaa) & 255),
    );
    expect(attributes).toEqual(
      expectedAddresses.filter((_, i) => i % 2 === 0).map((a) => 1 + (a & 31)),
    );
  },
);

it("samples live screen paging between slots 5 and 7", () => {
  const m = lviv();
  m.memory.ramPages[5].fill(5);
  m.memory.ramPages[7].fill(7);
  m.advancePixels(first + 6);
  m.bus.writeIo(0x7ffd, 8);
  m.advanceFrame();
  const column = (first + 8) >>> 3;
  expect(m.video.completed.attributes[column]).toBe(5);
  expect(m.video.completed.pixels[column]).toBe(7);
  expect(m.video.completed.attributes[column + 1]).toBe(7);
});

it("drives RAM on MREQ with RD or WR throughout a request, independently of video", () => {
  const m = lviv();
  const b = scriptedBus(m.cpu);
  m.advancePixels(first + 3);
  Object.assign(b, { addr: 0x4000, data: 23, nMREQ: 0, nRD: 1, nWR: 1 });
  m.advancePixels(2);
  expect(m.memory.read(0x4000)).toBe(255);
  b.nWR = 0;
  m.advancePixels(1);
  expect(m.memory.read(0x4000)).toBe(23);
  b.data = 42;
  m.advancePixels(1);
  expect(m.memory.read(0x4000)).toBe(42);
  b.nWR = 1;
  b.nRD = 0;
  b.data = undefined;
  m.advancePixels(1);
  expect(b.data).toBe(42);
  m.memory.write(0x4000, 77);
  m.advancePixels(1);
  expect(b.data).toBe(77);
  b.nMREQ = b.nRD = 1;
  m.advanceFrame();
  expect(m.video.completed.pixels[(first + 8) >>> 3]).toBe(42);
});

it("keeps IM and NMI transactions single-shot on a slow stack with a slow refresh address", () => {
  const rom = new Uint8Array(32768);
  rom.set([0x31, 0, 0x60, 0x3e, 0x40, 0xed, 0x47, 0xed, 0x5e, 0x76]); // SP=6000, I=40, IM 2, HALT
  const m = lviv(rom);
  m.advancePixels(first + 32);
  const nmi = vi.spyOn(m.cpu, "nmi");
  const image = m.takeSnapshot();
  expect(image.im).toBe(2);
  expect(image.i).toBe(64);
  expect(image.words.slice(10)).toEqual([0x6000, 10]);
  expect(image.halted).toBe(true);
  expect(m.memory.read(0x5ffe)).toBe(255);
  m.runSnapshot(image);
  expect(m.cpu.bus.nHALT).toBe(0);
  expect(m.cpu.snapshot().sp).toBe(0x6000);
  expect(nmi).toHaveBeenCalledTimes(2);
});

it("preserves the raster, CPU and video across arbitrary chunk boundaries", () => {
  const rom = new Uint8Array(16384);
  rom.set([0x21, 0, 0x40, 0x34, 0x7e, 0xd3, 0xfe, 0x18, 0xfa]); // INC (HL), LD A,(HL), OUT (FE),A, JR
  const a = lviv(rom),
    b = lviv(rom);
  a.advancePixels(2 * frame);
  for (let pos = 0; pos < 2 * frame; ) {
    const n = Math.min(1 + (pos % 73), 2 * frame - pos);
    b.advancePixels(n);
    pos += n;
  }
  expect(b.counters[Counter.cpuEdges]).toBeLessThan(2 * frame - 100);
  expect(b.counters).toEqual(a.counters);
  expect(b.takeElapsedTicks()).toBe(2 * frame);
  expect(b.cpu.snapshot()).toEqual(a.cpu.snapshot());
  expect(b.memory.read(0x4000)).toBe(a.memory.read(0x4000));
  expect(
    Buffer.from(b.renderFrame()).equals(Buffer.from(a.renderFrame())),
  ).toBe(true);
});

it("reports holds for the last completed frame, excluding the cold slot and partial frames", () => {
  const m = lviv();
  const b = scriptedBus(m.cpu);
  b.addr = 0x8000;
  expect(m.contentionTStates).toBeNull();
  m.advanceFrame();
  expect(m.contentionTStates).toBe(0);
  b.addr = 0x4000;
  m.advancePixels(frame - 1);
  expect(m.contentionTStates).toBe(0);
  m.advancePixels(1);
  expect(m.contentionTStates).toBe(192 * 16 * 6);
  b.addr = 0x8000;
  m.advanceFrame();
  expect(m.contentionTStates).toBe(0);
});

it("decodes the fixed screen and odd banks independently of the visible screen page", () => {
  const m = lviv();
  const b = scriptedBus(m.cpu);
  m.advancePixels(first);
  const edges = (address: number | undefined, slots = 16) => {
    b.addr = address;
    const before = m.counters[Counter.cpuEdges];
    m.advancePixels(slots);
    return m.counters[Counter.cpuEdges] - before;
  };
  for (let bank = 0; bank < 8; bank++) {
    m.bus.writeIo(0x7ffd, bank | ((bank & 2) << 2));
    const count = edges(0xc000);
    expect(count).toBe(bank & 1 ? 4 : 16);
  }
  m.bus.writeIo(0x7ffd, 0);
  expect(edges(0x4000)).toBe(4);
  expect(edges(0x7fff)).toBe(4);
  expect(edges(0x3fff)).toBe(16);
  expect(edges(0x8000)).toBe(16);
  expect(edges(0xbfff)).toBe(16);
  expect(edges(undefined)).toBe(16);
  b.nMREQ = 0;
  expect(edges(0x4000)).toBe(16);
  b.nMREQ = 1;
  expect(edges(0x4000)).toBe(4);
  expect(m.framePosition).toBe(first + 256);
  expect(edges(0x4000)).toBe(16); // Last column is still displayed.
});

it("holds the real CPU high for slow refresh and I/O addresses without repeating OUT", () => {
  const rom = new Uint8Array(16384);
  rom.set([0x3e, 0x40, 0xed, 0x47, 0xd3, 0xfe, 0x18, 0xfc]); // I=A=40h, OUT (40FE),A; JR
  const m = lviv(rom);
  m.advancePixels(first);
  const out = vi.spyOn(m.bus, "writeIo");
  let io = 0,
    refresh = 0,
    writes = 0;
  let previous = m.cpu.bus.nIORQ;
  for (let i = 0; i < 448 * 8; i++) {
    const b = m.cpu.bus;
    const pins = b.outputPins;
    const address = b.addr;
    if (previous && !b.nIORQ) writes++;
    previous = b.nIORQ;
    const before = m.counters[Counter.cpuEdges];
    const high = m.cpu.ctl.phase;
    m.advancePixels(1);
    if (m.counters[Counter.cpuEdges] === before) {
      expect(high && m.cpu.ctl.phase).toBe(true);
      expect(address).toBeGreaterThanOrEqual(0x4000);
      expect(address).toBeLessThan(0x8000);
      expect(pins & 2).toBe(0);
      if (pins & 0x20) refresh++;
      if (address === 0x40fe) io++;
    }
  }
  expect(refresh).toBeGreaterThan(0);
  expect(io).toBeGreaterThan(0);
  expect(out).toHaveBeenCalledTimes(writes);
});

it("starts low, clocks at slot entry and releases a held CPU on C", () => {
  const m = lviv();
  const phases: boolean[] = [];
  const step = () => {
    m.advancePixels(1);
    phases.push(m.cpu.ctl.phase);
  };
  step();
  expect(m.counters[Counter.cpuEdges]).toBe(0);
  step();
  expect(m.cpu.bus.outputPins).toBe(1); // First M1
  step();
  expect(m.cpu.bus.data).toBe(0); // MREQ + RD already resolved
  expect(phases).toEqual([false, true, false]);
  m.advancePixels(first - 3);
  const b = scriptedBus(m.cpu);
  Object.assign(b, { addr: 0x4000, nMREQ: 1, nRD: 1, nM1: 1 });
  const edges: number[] = [];
  m.cpu.clockEdge = () => {
    edges.push(m.framePosition - first);
  };
  m.advancePixels(16);
  expect(edges).toEqual([0xc, 0xd, 0xe, 0xf]);
  b.nMREQ = 0;
  b.nRFSH = 0;
  m.advancePixels(4);
  expect(edges.slice(4)).toEqual([16, 17, 18, 19]);
  b.nMREQ = 1;
  m.advancePixels(8);
  expect(edges).toHaveLength(8);
  m.advancePixels(1);
  expect(edges.at(-1)).toBe(28);
});

it("counts six actual RESET edges even when asserted during a hold", () => {
  const rom = new Uint8Array(16384);
  rom.set([0xc3, 0, 0x40]);
  const m = lviv(rom);
  m.memory.ramPages[5].fill(0);
  m.advancePixels(first);
  for (let i = 0; i < 32; i++) {
    const before = m.counters[Counter.cpuEdges];
    m.advancePixels(1);
    if (m.counters[Counter.cpuEdges] === before) break;
  }
  expect(m.cpu.ctl.phase).toBe(true);
  const before = m.counters[Counter.cpuEdges];
  m.setReset(true);
  m.setReset(false);
  for (let i = 0; i < 64 && !m.cpu.bus.nRESET; i++) m.advancePixels(1);
  expect(m.cpu.bus.nRESET).toBe(1);
  expect(m.counters[Counter.cpuEdges] - before).toBe(6);
});

it("derives 6,5,4,3,2,1,0,0 lost T-states from slow address timing", () => {
  const m = lviv();
  const b = scriptedBus(m.cpu);
  m.advancePixels(first);
  const delays = [];
  for (let phase = 0; phase < 16; phase += 2) {
    b.addr = 0x8000;
    m.advancePixels(phase);
    b.addr = 0x4000;
    const before = m.counters[Counter.cpuEdges];
    m.advancePixels(16 - phase);
    delays.push((16 - phase - (m.counters[Counter.cpuEdges] - before)) / 2);
  }
  expect(delays).toEqual([6, 5, 4, 3, 2, 1, 0, 0]);
});

it("resolves live ROM levels but does not replay a service reply while RD stays active", () => {
  const claim = vi.fn((address: number) => (address === 2 ? 0x76 : undefined));
  const m = createMachine({
    model: "lviv",
    rom: new Uint8Array(32768),
    devices: [
      {
        id: "test-rom",
        cpuReads: [{ firstPage: 0, lastPage: 0, read: claim }],
      },
    ],
  });
  const b = scriptedBus(m.cpu);
  m.memory.romPages[1][1] = 23;
  m.advancePixels(1);
  Object.assign(b, { addr: 1, nRD: 0, nMREQ: 0 });
  m.advancePixels(1);
  expect(b.data).toBe(0);
  m.bus.writeIo(0x7ffd, 16);
  m.advancePixels(1);
  expect(b.data).toBe(23);
  b.nRD = 1;
  m.advancePixels(1);
  b.nRD = 0;
  b.addr = 2;
  m.advancePixels(3);
  expect(b.data).toBe(0x76);
  expect(claim).toHaveBeenCalledTimes(2);
});

it("latches Late INT on frame boundaries without missing or stretching a pulse", () => {
  const m = lviv();
  const normal = 4 * 448,
    late = normal + 128;
  const checkPulse = (start: number) => {
    const frame = m.video.completed;
    expect(frame.interruptCount).toBe(1);
    expect(frame.interrupts[0]).toEqual({ start, endExclusive: start + 448 });
  };
  m.advancePixels(normal + 1);
  expect(m.cpu.bus.nINT).toBe(0);
  m.setLateInt(true);
  m.advancePixels(frame - m.framePosition + normal + 1);
  checkPulse(normal);
  expect(m.cpu.bus.nINT).toBe(1);
  m.setLateInt(false);
  m.advancePixels(128);
  expect(m.cpu.bus.nINT).toBe(0);
  expect(m.counters[Counter.h]).toBe(0);
  expect(m.counters[Counter.v]).toBe(248);
  m.advanceFrame();
  checkPulse(late);
  m.advanceFrame();
  checkPulse(normal);
  expect(m.counters[Counter.flash]).toBe(3);
});

it("keeps Pentagon INT at H=160 even with Lviv video and a late request", () => {
  const m = createMachine({
    rom: new Uint8Array(16384).fill(0x76),
    videoPreset: LVIV_VIDEO_PRESET,
    lateInt: true,
  });
  m.setLateInt(true);
  m.advanceFrame();
  expect(m.video.completed.interrupts[0].start).toBe(4 * 448);
});
