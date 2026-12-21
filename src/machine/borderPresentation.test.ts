import { expect, it } from "vitest";
import { createRasterMasks } from "../devices/frameRenderer";
import {
  type BorderSampleOffset,
  LVIV_VIDEO_PRESET,
  MAX_BORDER_SAMPLE_OFFSET_TICKS,
  PENTAGON_VIDEO_PRESET,
  type VideoPreset,
} from "../devices/videoPresets";
import { createMachine } from "./machine";

it.each([-17, 17])("rejects a border offset of %i", (delay) => {
  const preset = {
    ...PENTAGON_VIDEO_PRESET,
    borderSampleOffsetTicks: delay,
  } as unknown as VideoPreset;
  expect(() => machine(preset)).toThrow("Invalid video timing preset");
});

it.each([-17, 17])(
  "rejects a presentation override of %i before changing capture",
  (value) => {
    const invalid = value as BorderSampleOffset;
    expect(() =>
      createMachine({
        rom: new Uint8Array(16384),
        borderSampleOffset: invalid,
      }),
    ).toThrow("Invalid border colour delay");
    const m = machine();
    m.advancePixels(3);
    expect(() => m.setBorderSampleOffset(invalid)).toThrow(
      "Invalid border colour delay",
    );
    expect(m.borderSampleOffset).toBe("preset");
    expect(m.border.batch.origin).toBe(0);
  },
);

it.each([
  { delay: 1, expected: [3, 3, 3, 3, 5, 6, 6] },
  { delay: -16, expected: [3, 3, 3, 3, 3, 6, 6] },
  { delay: 16, expected: [3, 3, 3, 0, 0, 6, 6] },
])(
  "changes delay to $delay without resetting CPU, raster or audio",
  ({ delay, expected }) => {
    const run = (changeDelay: boolean) => {
      const rom = new Uint8Array(16384);
      rom[0] = 0x76;
      const m = createMachine({
        rom,
        borderSampleOffset: 0,
      });
      const pcm: number[] = [];
      m.setPcmSink((samples, count) => {
        pcm.push(...samples.subarray(0, count * 2));
      });
      m.bus.writeIo(0x8000, 0x13);
      m.advancePixels(3);
      m.bus.writeIo(0x8000, 0x15);
      const video = m.video;
      const counters = Array.from(m.counters);
      const pins = { ...m.cpu.bus };
      if (changeDelay) {
        m.setBorderSampleOffset(delay);
        expect(m.video).toBe(video);
        expect(m.framePosition).toBe(3);
        expect(Array.from(m.counters)).toEqual(counters);
        expect({ ...m.cpu.bus }).toEqual(pins);
        expect(m.border.batch.origin).toBe(3);
        expect(m.ay.batch.origin).toBe(3);
        expect(m.aySynth.snapshot().position).toBe(3);
      }
      m.advancePixels(2);
      m.bus.writeIo(0x8000, 0x16);
      if (changeDelay) m.setBorderSampleOffset(0);
      m.advanceFrame();
      return { m, pcm };
    };
    const changed = run(true);
    const unchanged = run(false);
    expect(Array.from(changed.m.video.completed.border).slice(0, 7)).toEqual(
      expected,
    );
    expect(changed.m.counters).toEqual(unchanged.m.counters);
    expect(changed.m.cpu.regs).toEqual(unchanged.m.cpu.regs);
    expect(changed.m.takeElapsedTicks()).toBe(unchanged.m.takeElapsedTicks());
    expect(changed.m.aySynth.snapshot()).toEqual(
      unchanged.m.aySynth.snapshot(),
    );
    expect(changed.pcm).toEqual(unchanged.pcm);
  },
);

it.each([-16, -7, -1, 7, 16])(
  "shifts border by %i slots across batches and frames",
  (delay) => {
    const size = PENTAGON_VIDEO_PRESET.pixelsPerFrame;
    const raw = new Uint8Array(size * 2);
    const run = (fragmented: boolean) => {
      const m = machine({
        ...PENTAGON_VIDEO_PRESET,
        borderSampleOffsetTicks: delay,
      });
      const frames: Uint8Array[] = [];
      const advance = (count: number) => {
        const split = fragmented ? Math.min(5, count) : 0;
        if (split) {
          m.advancePixels(split);
          m.flushSound();
          m.flushSound();
        }
        m.advancePixels(count - split);
        if (fragmented) m.flushSound();
      };
      for (let frame = 0; frame < 2; frame++) {
        const positions = [0, 3, 15, 16, 31, size - 17, size - 1];
        for (let i = 0; i < positions.length; i++) {
          const color = (i + frame + 1) & 7;
          m.border.color = color;
          const end = positions[i + 1] ?? size;
          raw.fill(color, frame * size + positions[i], frame * size + end);
          advance(end - positions[i]);
        }
        frames.push(Uint8Array.from(m.video.completed.border));
      }
      return frames;
    };
    const continuous = run(false);
    expect(run(true)).toEqual(continuous);
    for (let frame = 0; frame < 2; frame++) {
      const expected = Uint8Array.from({ length: size }, (_, pixel) => {
        const source = Math.min(
          frame * size + pixel - delay,
          (frame + 1) * size - 1,
        );
        return source < 0 ? 0 : raw[source];
      });
      expect(continuous[frame]).toEqual(expected);
    }
  },
);

it.each([PENTAGON_VIDEO_PRESET, LVIV_VIDEO_PRESET])(
  "keeps the negative-offset lookahead seam within $id blanking",
  (preset) => {
    const tail = createRasterMasks(preset).slice(
      -MAX_BORDER_SAMPLE_OFFSET_TICKS,
    );
    expect(tail.every((mask) => (mask & 6) !== 0)).toBe(true);
  },
);

it("retains explicit delay across presets and restores the selected preset default", () => {
  const m = createMachine({
    rom: new Uint8Array(16384),
    borderSampleOffset: 0,
  });
  m.cpu.clockEdge = () => {};
  m.border.color = 2;
  m.advanceFrame();
  expect(m.video.completed.border[0]).toBe(2);
  m.setBorderSampleOffset(1);
  m.setVideoPreset(LVIV_VIDEO_PRESET);
  expect(m.borderSampleOffset).toBe(1);
  m.border.color = 3;
  m.advanceFrame();
  expect(Array.from(m.video.completed.border).slice(0, 3)).toEqual([2, 3, 3]);
  m.setBorderSampleOffset("preset");
  m.border.color = 4;
  m.advanceFrame();
  expect(m.video.completed.border[0]).toBe(4);
  m.setVideoPreset(PENTAGON_VIDEO_PRESET);
  expect(m.borderSampleOffset).toBe("preset");
  m.border.color = 5;
  m.advanceFrame();
  expect(Array.from(m.video.completed.border).slice(0, 3)).toEqual([4, 5, 5]);
});

function machine(preset = PENTAGON_VIDEO_PRESET) {
  const m = createMachine({
    rom: new Uint8Array(16384),
    videoPreset: preset,
  });
  m.cpu.clockEdge = () => {};
  return m;
}

it.each([
  { preset: PENTAGON_VIDEO_PRESET, expected: [0, 3, 5, 5] },
  { preset: LVIV_VIDEO_PRESET, expected: [3, 5, 5, 5] },
])(
  "delays only $preset.id border presentation while FE and AY retain their timestamps",
  ({ preset, expected }) => {
    const m = machine(preset);
    // This even AY data alias writes both devices at the same instant.
    m.bus.writeIo(0x8000, 0x13);
    m.advancePixels(1);
    m.bus.writeIo(0x8000, 0x15);
    for (const batch of [m.border.batch, m.ay.batch]) {
      expect(batch.origin).toBe(0);
      expect(batch.time.slice(0, batch.count)).toEqual([0, 1]);
    }
    m.advanceFrame();
    expect(Array.from(m.video.completed.border).slice(0, 4)).toEqual(expected);
  },
);

it("preserves the one-slot delay through split, empty and boundary-write flushes", () => {
  const run = (fragmented: boolean) => {
    const m = machine();
    const flush = () => {
      if (fragmented) {
        m.flushSound();
        m.flushSound();
      }
    };
    m.border.color = 1;
    flush();
    m.advancePixels(1);
    m.border.color = 2;
    flush();
    m.advancePixels(1);
    flush();
    m.border.color = 3;
    flush();
    m.advancePixels(1);
    m.border.color = 4;
    m.advancePixels(2);
    flush();
    m.advanceFrame();
    return Array.from(m.video.completed.border);
  };
  const continuous = run(false);
  expect(continuous.slice(0, 7)).toEqual([0, 1, 2, 3, 4, 4, 4]);
  expect(run(true)).toEqual(continuous);
});

it("carries a last-slot change into the next frame before its boundary write", () => {
  const m = machine();
  m.border.color = 2;
  m.advancePixels(m.videoPreset.pixelsPerFrame - 1);
  m.border.color = 6;
  m.advancePixels(1);
  expect(Array.from(m.video.completed.border).slice(-3)).toEqual([2, 2, 2]);
  m.border.color = 7;
  m.flushSound();
  m.flushSound();
  m.advanceFrame();
  expect(Array.from(m.video.completed.border).slice(0, 3)).toEqual([6, 7, 7]);
});

it.each([
  { from: LVIV_VIDEO_PRESET, to: PENTAGON_VIDEO_PRESET, expected: [3, 5, 5] },
  { from: PENTAGON_VIDEO_PRESET, to: LVIV_VIDEO_PRESET, expected: [5, 5, 5] },
  {
    from: LVIV_VIDEO_PRESET,
    to: {
      ...PENTAGON_VIDEO_PRESET,
      id: "custom-pentagon-timing",
    } as VideoPreset,
    expected: [3, 5, 5],
  },
  {
    from: LVIV_VIDEO_PRESET,
    to: {
      ...PENTAGON_VIDEO_PRESET,
      id: "undelayed-pentagon-timing",
      borderSampleOffsetTicks: 0,
    } as VideoPreset,
    expected: [5, 5, 5],
  },
])(
  "uses the last consumed raw sample when switching $from.id to $to.id",
  ({ from, to, expected }) => {
    const m = machine(from);
    m.advancePixels(from.pixelsPerFrame - 1);
    m.setVideoPreset(to);
    m.border.color = 3;
    m.advancePixels(1);
    expect(m.videoPreset).toBe(to);
    m.border.color = 5;
    m.advanceFrame();
    expect(Array.from(m.video.completed.border).slice(0, 3)).toEqual(expected);
  },
);

it("keeps FE, AY and PCM time synchronized beyond thirty Pentagon frames", () => {
  const m = machine();
  let samples = 0;
  m.setPcmSink((_pcm, count) => {
    samples += count;
  });
  const duration = m.videoPreset.pixelsPerFrame;
  for (let frame = 0; frame < 32; frame++) {
    m.bus.writeIo(0x8000, frame & 1 ? 0x17 : 2);
    for (const batch of [m.border.batch, m.ay.batch]) {
      expect(batch.origin).toBe(frame * duration);
      expect(batch.time.slice(0, batch.count)).toEqual([0]);
    }
    m.advancePixels(1);
    m.flushSound();
    m.flushSound();
    m.advanceFrame();
    expect(m.aySynth.snapshot().position).toBe((frame + 1) * duration);
    expect(samples).toBe(
      Math.floor(((frame + 1) * duration * 48_000) / 7_000_000),
    );
  }
});
