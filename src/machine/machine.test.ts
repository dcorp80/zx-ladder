import { describe, expect, it, vi } from "vitest";
import { BorderDevice } from "../devices/border";
import { BankedMemory } from "../devices/memory";
import { captureAttribute, TimedVideo } from "../devices/video";
import {
  LVIV_VIDEO_PRESET,
  PENTAGON_VIDEO_PRESET,
} from "../devices/videoPresets";
import { scriptedBus } from "../test/scriptedBus";
import { CPU_LOAD_SAMPLE_FRAMES } from "./config";
import { Counter } from "./counters";
import { DeviceBus } from "./devices";
import { createMachine } from "./machine";

const rom = (...bytes: number[]) => {
  const r = new Uint8Array(16384);
  r.set(bytes);
  return r;
};

it("maps four independent plain banks and protects ROM", () => {
  const m = new BankedMemory(rom(0x76));
  expect(m.banks.every((b) => Array.isArray(b) && b.length === 16384)).toBe(
    true,
  );
  for (const a of [0x4000, 0x7fff, 0x8000, 0xbfff, 0xc000, 0xffff]) {
    expect(m.read(a)).toBe(255);
    m.write(a, a & 255);
    expect(m.read(a)).toBe(a & 255);
  }
  m.write(0, 123);
  expect(m.read(0)).toBe(0x76);
  expect(() => new BankedMemory(new Uint8Array(32769))).toThrow("16 KiB");
});

it("decodes low-byte aliases then optional upper address and rejects read conflicts", () => {
  const border = new BorderDevice();
  const write = vi.fn();
  const bus = new DeviceBus([
    border,
    {
      id: "test",
      io: [
        {
          lowMask: 255,
          lowValue: 0xff,
          highMask: 255,
          highValue: 0x12,
          read: () => 42,
          write,
        },
      ],
    },
  ]);
  bus.writeIo(0x12fc, 6);
  expect(border.color).toBe(6);
  bus.writeIo(0x13ff, 5);
  expect(write).not.toHaveBeenCalled();
  bus.writeIo(0x12ff, 5);
  expect(write).toHaveBeenCalledWith(0x12ff, 5);
  expect(bus.readIo(0x12ff)).toBe(42);
  expect(bus.readIo(0x13ff)).toBe(255);
  expect(
    () =>
      new DeviceBus([
        {
          id: "a",
          io: [
            { lowMask: 0, lowValue: 0, read: () => 1 },
            { lowMask: 1, lowValue: 0, read: () => 2 },
          ],
        },
      ]),
  ).toThrow("Overlapping");
});

it.each([false, true])(
  "executes real CPU RAM/IO instructions (turbo=%s)",
  (cpu7) => {
    const m = createMachine({
      cpu7,
      rom: rom(
        0x3e,
        42,
        0x32,
        0,
        0x80,
        0x3e,
        0,
        0x3a,
        0,
        0x80,
        0xd3,
        0xfe,
        0x76,
      ),
    });
    m.advancePixels(200);
    expect(m.memory.read(0x8000)).toBe(42);
    expect(m.cpu.snapshot().main.a).toBe(42);
    expect(m.border.color).toBe(2);
    expect(m.cpu.bus.nHALT).toBe(0);
    // No extra edge is inserted before slot zero.
    expect(m.counters[Counter.cpuEdges]).toBe(cpu7 ? 400 : 200);
  },
);

it("services a held MREQ only once, including across a frame boundary", () => {
  const m = createMachine({ rom: rom() });
  const bus = scriptedBus(m.cpu);
  m.advancePixels(m.videoPreset.pixelsPerFrame - 1);
  const read = vi.spyOn(m.bus, "readCpuMemory");
  Object.assign(bus, { nMREQ: 0, nRD: 0, nRFSH: 1, addr: 0x8000 });
  m.advancePixels(1);
  m.advancePixels(10);
  expect(read.mock.calls.filter(([a]) => a === 0x8000)).toHaveLength(1);
  expect(m.frameCount).toBe(1);
  expect(m.framePosition).toBe(10);
});

it("uses a 448-pixel INT pulse at the mapped V=240 edge, clearing early on acknowledge", () => {
  const m = createMachine({ rom: rom() });
  const bus = scriptedBus(m.cpu);
  const start = 314 * 448 - 8;
  m.advancePixels(start);
  expect(m.cpu.bus.nINT).toBe(1);
  m.advancePixels(1);
  expect(m.cpu.bus.nINT).toBe(0);
  expect(m.counters[Counter.flash]).toBe(1);
  Object.assign(bus, { nIORQ: 0, nM1: 0 });
  m.advancePixels(1);
  expect(m.cpu.bus.nINT).toBe(1);
  expect(m.cpu.bus.data).toBe(255);
  Object.assign(bus, { nIORQ: 1, nM1: 1 });
  m.advancePixels(100);
  expect(m.cpu.bus.nINT).toBe(1);
  const full = createMachine({ rom: rom() });
  full.cpu.clockEdge = () => {};
  full.advancePixels(start + 448);
  full.advancePixels(1);
  expect(full.cpu.bus.nINT).toBe(1);
});

it("keeps chunked raster execution identical to uninterrupted frames", () => {
  const image = rom(0x21, 0, 0x80, 0x34, 0xc3, 3, 0);
  const a = createMachine({ rom: image, cpu7: true });
  const b = createMachine({ rom: image, cpu7: true });
  const count = a.videoPreset.pixelsPerFrame * 2 + 11;
  a.advancePixels(count);
  let remaining = count;
  for (const chunk of [1, 7, 1, 439, 1024, 20, 491]) {
    b.advancePixels(chunk);
    remaining -= chunk;
  }
  while (remaining) {
    const n = Math.min(997, remaining);
    b.advancePixels(n);
    remaining -= n;
  }
  expect(b.cpu.snapshot()).toEqual(a.cpu.snapshot());
  expect(b.memory.banks).toEqual(a.memory.banks);
  expect(b.counters).toEqual(a.counters);
  expect(b.video.completed).toEqual(a.video.completed);
});

describe("video sampling", () => {
  // Pentagon starts at H=68, V=246, outside paper.
  const firstPixel = 0x5ed1;
  const firstAttribute = 0x5bd1;
  it("uses the last fetches from slots 0–7 for the next group, including outside paper", () => {
    const memory = new BankedMemory(rom());
    const bus = new DeviceBus([memory]);
    const v = new TimedVideo(PENTAGON_VIDEO_PRESET);
    memory.write(firstPixel, 0x81);
    memory.write(firstAttribute, 0xc7);
    v.captureSymbol(0, 0);
    for (let i = 0; i < 8; i++) v.fetch(bus, 0);
    // Later memory edits do not change fetched values.
    memory.write(firstPixel, 0);
    memory.write(firstAttribute, 0);
    v.captureSymbol(1, 16);
    v.finishFrame();
    expect(v.completed.pixels[0]).toBe(0);
    expect(v.completed.pixels[1]).toBe(0x81);
    expect(v.completed.attributes[1]).toBe(0xc7);
    expect(captureAttribute(0xc7, 0)).toBe(0x47);
    expect(captureAttribute(0xc7, 16)).toBe(0xc7);
  });
  it("restarts pixel fetch after CPU ownership and retains an unfetched attribute", () => {
    const memory = new BankedMemory(rom());
    const bus = new DeviceBus([memory]);
    const v = new TimedVideo(PENTAGON_VIDEO_PRESET);
    memory.write(firstPixel, 0xaa);
    v.attributeFetch = 0x47;
    v.fetch(bus, 0); // next would be attr
    v.cpuAccess();
    memory.write(firstPixel, 0x55);
    v.fetch(bus, 0);
    expect(v.pixelFetch).toBe(0x55);
    expect(v.attributeFetch).toBe(0x47);
  });
  it("maps physical counters and screen addresses without clamping off-screen reads", () => {
    const v = new TimedVideo(PENTAGON_VIDEO_PRESET);
    expect(v.hPositions[0]).toBe(68);
    expect(v.hPositions[376]).toBe(32);
    expect(v.hPositions[440]).toBe(64);
    expect(v.vPositions[55]).toBe(247);
    // At H=128 the fetch for column 0 precedes the displayed paper by 8 slots.
    const bus = { readMemory: (address: number) => address };
    for (const [line, column, pixel, attribute] of [
      [0, 0, 0x4000, 0x5800],
      [1, 0, 0x4100, 0x5800],
      [8, 0, 0x4020, 0x5820],
      [64, 31, 0x481f, 0x591f],
      [191, 31, 0x57ff, 0x5aff],
    ]) {
      const symbol = (((74 + line) * 448 + 120) >>> 3) + column;
      v.fetch(bus, symbol);
      v.fetch(bus, symbol);
      expect(v.pixelFetch).toBe(pixel);
      expect(v.attributeFetch).toBe(attribute);
    }
  });
  it("retains per-pixel border changes independently of the live latch", () => {
    const v = new TimedVideo(PENTAGON_VIDEO_PRESET);
    const pos = 20 * 448 + 80; // visible top border, outside blank/sync
    v.captureBorder(pos, 2);
    v.captureBorder(pos + 1, 4);
    v.finishFrame();
    const rgba = v.render();
    expect(Array.from(rgba.slice(pos * 4, pos * 4 + 8))).toEqual([
      215, 0, 0, 255, 0, 215, 0, 255,
    ]);
  });
});

it.each([false, true])(
  "holds a reset tap for six CPU half-cycles (turbo=%s)",
  (cpu7) => {
    const m = createMachine({ rom: rom(), cpu7 });
    const levels: (number | undefined)[] = [];
    m.cpu.clockEdge = () => {
      levels.push(m.cpu.bus.nRESET);
    };
    m.setReset(true);
    m.setReset(false);
    expect(m.cpu.bus.nRESET).toBe(0);
    m.advancePixels(cpu7 ? 3 : 6);
    expect(levels).toEqual([0, 0, 0, 0, 0, 0]);
    expect(m.cpu.bus.nRESET).toBe(1);
    m.advancePixels(1);
    expect(levels.slice(6).every((level) => level === 1)).toBe(true);
  },
);

it.each([false, true])(
  "keeps the six-edge reset minimum regardless of release time (turbo=%s)",
  (cpu7) => {
    for (let heldSlots = 0; heldSlots <= 7; heldSlots++) {
      const m = createMachine({ rom: rom(), cpu7 });
      const levels: (number | undefined)[] = [];
      m.cpu.clockEdge = () => {
        levels.push(m.cpu.bus.nRESET);
      };
      m.setReset(true);
      m.advancePixels(heldSlots);
      m.setReset(false);
      m.advancePixels(7);
      const resetEdges = Math.max(6, heldSlots * (cpu7 ? 2 : 1));
      expect(levels.slice(0, resetEdges)).toEqual(Array(resetEdges).fill(0));
      expect(levels.slice(resetEdges).every((level) => level === 1)).toBe(true);
      expect(m.cpu.bus.nRESET).toBe(1);
      expect(m.ay.inReset).toBe(false);
    }
  },
);

it("keeps video and RAM alive during held reset and resumes CPU execution", () => {
  const m = createMachine({ rom: rom(0x76) });
  m.advancePixels(100);
  m.memory.write(0x8000, 42);
  m.setReset(true);
  m.advanceFrame();
  expect(m.cpu.bus.nRESET).toBe(0);
  expect(m.frameCount).toBe(1);
  expect(m.hasFrame).toBe(true);
  expect(m.memory.read(0x8000)).toBe(42);
  m.setReset(false);
  expect(m.cpu.bus.nRESET).toBe(1);
  m.advancePixels(100);
  expect(m.cpu.bus.nHALT).toBe(0);
});

describe("Lviv video on the same machine", () => {
  it("maps sync origin, wrapped border, and one-symbol fetch delay", () => {
    const video = new TimedVideo(LVIV_VIDEO_PRESET);
    expect(video.advanceX).toBe(0);
    expect(video.hPositions[0]).toBe(160);
    expect(video.hPositions[128]).toBe(0);
    expect(video.hPositions[136]).toBe(4);
    expect(video.vPositions[0]).toBe(244);
    expect(video.vPositions[56]).toBe(245);
    const paper = 68 * 448 + 136;
    expect(video.vPositions[paper >>> 3]).toBe(0);
    video.fetch({ readMemory: (address) => address }, (paper - 8) >>> 3);
    expect(video.pixelFetch).toBe(0x4000);
    expect(video.masks[paper - 1] & 1).toBe(1);
    expect(video.masks[paper] & 1).toBe(0);
    expect(video.masks[paper + 255] & 1).toBe(0);
    expect(video.masks[paper + 256] & 1).toBe(1);
    expect(video.masks[0] & 4).toBe(4);
    expect(video.masks[4 * 448 + 80] & 4).toBe(0);
    expect(video.masks[20 * 448 + 79] & 2).toBe(2);
    expect(video.masks[20 * 448 + 80] & 2).toBe(0);
  });

  it("keeps the active bus until wrap and uses the new one within the same call", () => {
    const m = createMachine({ rom: rom() });
    m.cpu.clockEdge = () => {};
    const old = m.bus;
    m.advancePixels(m.videoPreset.pixelsPerFrame - 5);
    m.setVideoPreset(LVIV_VIDEO_PRESET);
    const reads = vi.spyOn(old, "readMemory");
    m.advancePixels(7);
    expect(reads).toHaveBeenCalledTimes(5);
    expect(m.bus).not.toBe(old);
    expect(m.framePosition).toBe(2);
    expect(m.counters[Counter.v]).toBe(LVIV_VIDEO_PRESET.vOrigin);
    const next = vi.spyOn(m.bus, "readMemory");
    m.advancePixels(2);
    expect(next.mock.calls.map(([address]) => address)).toEqual([
      0x5cc8, 0x5bc8,
    ]);
  });

  it("generates early INT at 248 separately from FLASH at 240 with bit 4", () => {
    const m = createMachine({
      rom: rom(),
      videoPreset: LVIV_VIDEO_PRESET,
    });
    m.cpu.clockEdge = () => {};
    m.advancePixels(4 * 448);
    expect(m.cpu.bus.nINT).toBe(1);
    m.advancePixels(1);
    expect(m.cpu.bus.nINT).toBe(0);
    expect(m.counters[Counter.flash]).toBe(0);
    m.advancePixels(448);
    expect(m.cpu.bus.nINT).toBe(1);
    m.advancePixels(308 * 448 - m.framePosition);
    expect(m.counters[Counter.flash]).toBe(0);
    m.advancePixels(1);
    expect(m.counters[Counter.flash]).toBe(1);
    expect(m.cpu.bus.nINT).toBe(1);
    const video = new TimedVideo(LVIV_VIDEO_PRESET);
    video.attributeFetch = 0xc7;
    video.captureSymbol(0, 16);
    video.captureSymbol(1, 32);
    video.finishFrame();
    expect(video.completed.attributes[0]).toBe(0xc7);
    expect(video.completed.attributes[1]).toBe(0x47);
    expect(m.timing.frameHz).toBeCloseTo(50.080128205);
  });

  it("switches raster without replacing CPU, RAM, border, turbo or accumulated clocks", () => {
    const m = createMachine({ rom: rom(0x76), cpu7: true });
    m.advancePixels(99);
    m.memory.write(0x8000, 42);
    m.border.color = 5;
    const cpu = m.cpu,
      memory = m.memory,
      snapshot = m.cpu.snapshot();
    const clocks = m.counters[Counter.cpuEdges];
    m.setVideoPreset(LVIV_VIDEO_PRESET);
    expect(m.cpu).toBe(cpu);
    expect(m.cpu.snapshot()).toEqual(snapshot);
    expect(m.memory).toBe(memory);
    expect(m.memory.read(0x8000)).toBe(42);
    expect(m.border.color).toBe(5);
    expect(m.cpu7).toBe(true);
    expect(m.videoPreset).toBe(PENTAGON_VIDEO_PRESET);
    expect(m.framePosition).toBe(99);
    m.advanceFrame();
    expect(m.counters[Counter.cpuEdges] - clocks).toBe(2 * (448 * 320 - 99));
    expect(m.videoPreset).toBe(LVIV_VIDEO_PRESET);
    m.advanceFrame();
    expect(m.renderFrame().length).toBe(448 * 312 * 4);
    expect(m.cpu.bus.nHALT).toBe(0);
    m.setVideoPreset(PENTAGON_VIDEO_PRESET);
    m.advanceFrame();
    expect(m.renderFrame().length).toBe(448 * 320 * 4);
  });
});

it.each([false, true])(
  "latches live turbo after the shared odd-slot falling edge (initial turbo=%s)",
  (initial) => {
    const m = createMachine({ rom: rom(), cpu7: initial });
    const levels: boolean[] = [];
    const clock = m.cpu.clockEdge.bind(m.cpu);
    m.cpu.clockEdge = () => {
      levels.push(!m.cpu.ctl.phase);
      clock();
    };
    m.setTurbo(!initial);
    m.advancePixels(1); // Even slot: keep its complete old-mode schedule.
    expect(m.cpu7).toBe(initial);
    expect(levels).toEqual(initial ? [true, false] : [true]);
    m.advancePixels(1); // Odd slot's falling edge is shared by both clocks.
    expect(m.cpu7).toBe(!initial);
    expect(levels).toEqual(
      initial ? [true, false, true, false] : [true, false],
    );
    const before = m.counters[Counter.cpuEdges];
    levels.length = 0;
    m.advancePixels(2);
    expect(levels).toEqual(
      initial ? [true, false] : [true, false, true, false],
    );
    expect(m.counters[Counter.cpuEdges] - before).toBe(initial ? 2 : 4);
    expect(m.takeElapsedTicks()).toBe(4);
  },
);

it("honours the latest turbo request and keeps a real CPU running through both transitions", () => {
  const m = createMachine({ rom: rom(0x21, 0, 0x80, 0x34, 0xc3, 3, 0) });
  m.advancePixels(100);
  m.setTurbo(true);
  m.setTurbo(false);
  m.advancePixels(100);
  expect(m.cpu7).toBe(false);
  m.setTurbo(true);
  m.advancePixels(100);
  expect(m.cpu7).toBe(true);
  const first = m.memory.read(0x8000);
  m.setTurbo(false);
  m.advancePixels(100);
  expect(m.cpu7).toBe(false);
  expect(m.memory.read(0x8000)).not.toBe(first);
  expect(m.timing.pixelHz).toBe(7_000_000);
});

it.each([
  {
    preset: PENTAGON_VIDEO_PRESET,
    position: 313 * 448 + 440,
    h: 64,
    v: 240,
  },
  { preset: LVIV_VIDEO_PRESET, position: 4 * 448, h: 160, v: 248 },
])(
  "asserts INT on the preset edge: $preset.id",
  ({ preset, position, h, v }) => {
    const m = createMachine({ rom: rom(), videoPreset: preset });
    m.cpu.clockEdge = () => {};
    m.advancePixels(position);
    expect(m.cpu.bus.nINT).toBe(1);
    m.advancePixels(1);
    expect(m.cpu.bus.nINT).toBe(0);
    expect(m.counters[Counter.h]).toBe(h);
    expect(m.counters[Counter.v]).toBe(v);
    m.advancePixels(447);
    expect(m.cpu.bus.nINT).toBe(0);
    m.advancePixels(1);
    expect(m.cpu.bus.nINT).toBe(1);
  },
);
it.each([
  { preset: PENTAGON_VIDEO_PRESET, position: 313 * 448 + 440 },
  { preset: LVIV_VIDEO_PRESET, position: 4 * 448 },
])(
  "acknowledges INT without reasserting on the second pixel: $preset.id",
  ({ preset, position }) => {
    const m = createMachine({ rom: rom(), videoPreset: preset });
    const bus = scriptedBus(m.cpu);
    m.advancePixels(position);
    bus.nIORQ = 0;
    bus.nM1 = 0;
    m.advancePixels(1);
    expect(m.cpu.bus.nINT).toBe(1);
    bus.nIORQ = 1;
    bus.nM1 = 1;
    m.advancePixels(448);
    expect(m.cpu.bus.nINT).toBe(1);
  },
);

it.each([
  { preset: PENTAGON_VIDEO_PRESET, start: 314 * 448 - 8 },
  { preset: LVIV_VIDEO_PRESET, start: 4 * 448 },
])(
  "draws actual INT duration across raster lines for $preset.id",
  ({ preset, start }) => {
    const m = createMachine({ rom: rom(), videoPreset: preset });
    const bus = scriptedBus(m.cpu);
    m.advanceFrame();
    const capture = new Uint8Array(preset.pixelsPerFrame);
    const completed = m.video.completed;
    for (let i = 0; i < completed.interruptCount; i++) {
      const { start, endExclusive } = completed.interrupts[i];
      capture.fill(1, start, endExclusive);
    }
    expect(capture.reduce((sum, v) => sum + v, 0)).toBe(448);
    expect(capture[start - 1]).toBe(0);
    expect(capture[start]).toBe(1);
    expect(capture[start + 447]).toBe(1);
    expect(capture[start + 448]).toBe(0);
    for (const showBorder of [true, false]) {
      const rgba = m.renderFrame(showBorder);
      expect([...rgba.slice(start * 4, start * 4 + 4)]).toEqual([
        255, 96, 0, 255,
      ]);
    }
    m.advancePixels(start + 12);
    Object.assign(bus, { nIORQ: 0, nM1: 0 });
    m.advancePixels(1);
    Object.assign(bus, { nIORQ: 1, nM1: 1 });
    m.advanceFrame();
    expect(m.video.completed.interruptCount).toBe(1);
    expect(m.video.completed.interrupts[0]).toEqual({
      start,
      endExclusive: start + 12,
    });
    const rgba = m.renderFrame();
    expect([...rgba.slice((start + 11) * 4, (start + 12) * 4)]).toEqual([
      255, 96, 0, 255,
    ]);
    expect([...rgba.slice((start + 12) * 4, (start + 13) * 4)]).not.toEqual([
      255, 96, 0, 255,
    ]);
    // Reused back buffers cannot retain the longer pulse from two frames ago.
    m.advancePixels(start);
    Object.assign(bus, { nIORQ: 0, nM1: 0 });
    m.advanceFrame();
    expect(m.video.completed.interruptCount).toBe(0);
  },
);

it("clips carried INT pulses into separate intervals at both ends of a frame", () => {
  const preset = {
    ...PENTAGON_VIDEO_PRESET,
    interruptLine: PENTAGON_VIDEO_PRESET.vOrigin,
  };
  const m = createMachine({ rom: rom(), videoPreset: preset });
  const bus = scriptedBus(m.cpu);
  const n = preset.pixelsPerFrame;
  m.advanceFrame();
  expect(m.video.completed.interruptCount).toBe(1);
  expect(m.video.completed.interrupts[0]).toEqual({
    start: n - 8,
    endExclusive: n,
  });
  m.advancePixels(100);
  Object.assign(bus, { nIORQ: 0, nM1: 0 });
  m.advancePixels(1);
  Object.assign(bus, { nIORQ: 1, nM1: 1 });
  m.advanceFrame();
  expect(m.video.completed.interruptCount).toBe(2);
  expect(m.video.completed.interrupts.slice(0, 2)).toEqual([
    { start: 0, endExclusive: 100 },
    { start: n - 8, endExclusive: n },
  ]);
  const rgba = m.renderFrame();
  for (const c of [0, 99, n - 8, n - 1])
    expect([...rgba.slice(c * 4, c * 4 + 4)]).toEqual([255, 96, 0, 255]);
  for (const c of [100, n - 9])
    expect([...rgba.slice(c * 4, c * 4 + 4)]).not.toEqual([255, 96, 0, 255]);
});

it("services turbo interrupt acknowledge at the next slot head", () => {
  const m = createMachine({ rom: rom(), cpu7: true });
  const bus = scriptedBus(m.cpu);
  const start = 314 * 448 - 8;
  m.advancePixels(start);
  let edge = 0;
  m.cpu.clockEdge = () => {
    // The installed core asserts ACK on a falling edge.
    if (edge++ === 1) Object.assign(bus, { nIORQ: 0, nM1: 0 });
  };
  m.advancePixels(1);
  expect(m.cpu.bus.nINT).toBe(0);
  m.advancePixels(1);
  expect(m.cpu.bus.nINT).toBe(1);
  expect(m.cpu.bus.data).toBe(255);
  m.advanceFrame();
  expect(m.video.completed.interruptCount).toBe(1);
  expect(m.video.completed.interrupts[0]).toEqual({
    start,
    endExclusive: start + 1,
  });
});

it.each([false, true])(
  "integrates non-HALT slots over stable multi-frame windows (turbo=%s)",
  (cpu7) => {
    const m = createMachine({ rom: rom(), cpu7 });
    const bus = scriptedBus(m.cpu);
    const n = m.videoPreset.pixelsPerFrame;
    const windowSlots = n * CPU_LOAD_SAMPLE_FRAMES;
    expect(m.cpuLoad).toBeNull();
    bus.nHALT = 0;
    m.advancePixels(997);
    m.advancePixels(windowSlots / 2 - 997);
    bus.nHALT = 1;
    m.advancePixels(windowSlots / 2 - 1);
    expect(m.cpuLoad).toBeNull();
    m.advancePixels(1);
    expect(m.cpuLoad).toBe(50);
    m.advancePixels(windowSlots - 1);
    expect(m.cpuLoad).toBe(50); // No per-frame flicker during the next window.
    m.advancePixels(1);
    expect(m.cpuLoad).toBe(100);
    bus.nHALT = 0;
    m.advancePixels(windowSlots);
    expect(m.cpuLoad).toBe(0);
    m.advancePixels(n + 100);
    m.setVideoPreset(LVIV_VIDEO_PRESET);
    expect(m.cpuLoad).toBe(0);
    bus.nHALT = 1;
    // The sample window resets when the new preset takes effect.
    m.advanceFrame();
    expect(m.cpuLoad).toBeNull();
    m.advancePixels(
      LVIV_VIDEO_PRESET.pixelsPerFrame * CPU_LOAD_SAMPLE_FRAMES - 1,
    );
    expect(m.cpuLoad).toBeNull();
    m.advancePixels(1);
    expect(m.cpuLoad).toBe(100);
  },
);

it.each([PENTAGON_VIDEO_PRESET, LVIV_VIDEO_PRESET])(
  "fires FLASH exactly once per frame at its counter edge: $id",
  (preset) => {
    const m = createMachine({ rom: rom(), videoPreset: preset });
    m.cpu.clockEdge = () => {};
    const symbols = preset.width / 8;
    const x = m.video.advanceX;
    let trigger = -1;
    for (let y = 0; y < preset.height; y++)
      if (m.video.vPositions[y * symbols + (x >>> 3)] === preset.flashLine)
        trigger = y * preset.width + x;
    expect(trigger).toBeGreaterThanOrEqual(0);
    m.advancePixels(trigger);
    expect(m.counters[Counter.flash]).toBe(0);
    m.advancePixels(1);
    expect(m.counters[Counter.flash]).toBe(1);
    m.advanceFrame();
    expect(m.counters[Counter.flash]).toBe(1);
    m.advanceFrame();
    expect(m.counters[Counter.flash]).toBe(2);
  },
);
