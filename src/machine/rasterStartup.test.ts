import { expect, it, vi } from "vitest";
import type { TimedVideo } from "../devices/video";
import {
  LVIV_VIDEO_PRESET,
  PENTAGON_VIDEO_PRESET,
} from "../devices/videoPresets";
import { scriptedBus } from "../test/scriptedBus";
import { CPU_LOAD_SAMPLE_FRAMES } from "./config";
import { Counter } from "./counters";
import { createMachine } from "./machine";

function fixture(program: number[] = [0x76]) {
  const rom = new Uint8Array(16384);
  rom.set(program);
  return createMachine({ rom, cpu7: false, showTechnicalFields: true });
}

it.each([PENTAGON_VIDEO_PRESET, LVIV_VIDEO_PRESET])(
  "starts $id at its raster origin without advancing the clock",
  (preset) => {
    const machine = createMachine({
      rom: new Uint8Array(16384),
      cpu7: false,
      showTechnicalFields: true,
      videoPreset: preset,
    });
    expect(machine.framePosition).toBe(0);
    expect(machine.counters[Counter.h]).toBe(preset.hOrigin);
    expect(machine.counters[Counter.v]).toBe(preset.vOrigin);
    expect(machine.video.hPositions[0]).toBe(preset.hSync[0]);
    expect(machine.video.vPositions[0]).toBe(preset.vSync[0]);
    expect(machine.frameCount).toBe(0);
    expect(machine.hasFrame).toBe(false);
    machine.advancePixels(0);
    expect(machine.counters[Counter.cpuEdges]).toBe(0);
    machine.advancePixels(17);
    expect(machine.counters[Counter.cpuEdges]).toBe(17);
    expect(machine.takeElapsedTicks()).toBe(17);
  },
);

it("presents the complete first raster and retains fetch latches across its wrap", () => {
  const machine = fixture();
  machine.cpu.clockEdge = () => {};
  const frameSlots = machine.videoPreset.pixelsPerFrame;
  const symbolCapture = vi.spyOn(machine.video as TimedVideo, "captureSymbol");
  machine.advancePixels(frameSlots - 1);
  expect(machine.frameCount).toBe(0);
  expect(machine.hasFrame).toBe(false);
  expect(symbolCapture.mock.calls[0][0]).toBe(0);
  expect(machine.advancePixels(1)).toBe(1);
  expect(machine.framePosition).toBe(0);
  expect(machine.frameCount).toBe(1);
  expect(machine.video.hasFrame).toBe(true);
  expect(machine.hasFrame).toBe(true);
  // The first symbol uses the cold fetch latches; subsequent symbols use RAM.
  expect(machine.video.completed.pixels[0]).toBe(0);
  expect(machine.video.completed.pixels[1]).toBe(255);
  machine.advancePixels(frameSlots - 1);
  expect(machine.hasFrame).toBe(true);
  expect(machine.advancePixels(1)).toBe(1);
  expect(machine.frameCount).toBe(2);
  expect(machine.framePosition).toBe(0);
  expect(machine.hasFrame).toBe(true);
  expect(machine.video.completed.pixels[0]).toBe(255);
  expect(machine.counters[Counter.cpuEdges]).toBe(2 * frameSlots);
});

it("retains Pentagon's eight-slot separation between raw VSYNC and capture wrap", () => {
  const machine = fixture();
  machine.cpu.clockEdge = () => {};
  const firstRemainder =
    machine.videoPreset.pixelsPerFrame - machine.framePosition;
  machine.advancePixels(firstRemainder - 8 + 1);
  expect(machine.counters[Counter.h]).toBe(64);
  expect(machine.counters[Counter.v]).toBe(246);
  expect(machine.frameCount).toBe(0);
  expect(machine.hasFrame).toBe(false);
  machine.advancePixels(7);
  expect(machine.frameCount).toBe(1);
  expect(machine.hasFrame).toBe(true);
  machine.advancePixels(machine.videoPreset.pixelsPerFrame - 8 + 1);
  expect(machine.counters[Counter.h]).toBe(64);
  expect(machine.counters[Counter.v]).toBe(246);
  expect(machine.frameCount).toBe(1);
  expect(machine.hasFrame).toBe(true);
  machine.advancePixels(7);
  expect(machine.frameCount).toBe(2);
  expect(machine.hasFrame).toBe(true);
});

it("keeps the Pentagon border sample offset across startup partial flushes", () => {
  const machine = fixture();
  machine.cpu.clockEdge = () => {};
  const spans = vi.spyOn(machine.video, "captureBorderSpan");
  machine.bus.writeIo(0xfe, 2);
  machine.advancePixels(3);
  machine.flushSound();
  expect(spans).toHaveBeenLastCalledWith(1, 3, 2);
  machine.bus.writeIo(0xfe, 4);
  machine.advancePixels(5);
  machine.flushSound();
  expect(spans).toHaveBeenLastCalledWith(4, 8, 4);
  machine.bus.writeIo(0xfe, 7);
  machine.advanceFrame();
  expect(machine.hasFrame).toBe(true);
  expect(spans).toHaveBeenLastCalledWith(
    9,
    machine.videoPreset.pixelsPerFrame,
    7,
  );
  const border = machine.video.completed.border;
  expect(Array.from(border.slice(0, 10))).toEqual([
    0, 2, 2, 2, 4, 4, 4, 4, 4, 7,
  ]);
  expect(border.at(-1)).toBe(7);
  machine.advanceFrame();
  expect(machine.hasFrame).toBe(true);
  expect(machine.video.completed.border.every((color) => color === 7)).toBe(
    true,
  );
});

it("clocks INT and FLASH during the first frame and retains FLASH at wrap", () => {
  const machine = fixture();
  machine.cpu.clockEdge = () => {};
  machine.counters[Counter.frames] = machine.counters[Counter.flash] = 15;
  const interruptPosition = 314 * 448 - 8;
  machine.advancePixels(interruptPosition - machine.framePosition);
  expect(machine.cpu.bus.nINT).toBe(1);
  expect(machine.counters[Counter.flash]).toBe(15);
  machine.advancePixels(1);
  expect(machine.cpu.bus.nINT).toBe(0);
  expect(machine.counters[Counter.flash]).toBe(16);
  expect(machine.hasFrame).toBe(false);
  machine.advancePixels(447);
  expect(machine.cpu.bus.nINT).toBe(0);
  machine.advancePixels(1);
  expect(machine.cpu.bus.nINT).toBe(1);
  machine.advanceFrame();
  expect(machine.counters[Counter.flash]).toBe(16);
  expect(machine.hasFrame).toBe(true);
  expect(machine.video.completed.flashPhase).toBe(0);
  machine.advanceFrame();
  expect(machine.hasFrame).toBe(true);
  expect(machine.counters[Counter.flash]).toBe(17);
  expect(machine.video.completed.flashPhase).toBe(1);
});

it("keeps real CPU, RAM and captures identical across arbitrary startup chunks", () => {
  // Repeatedly mutate RAM and write its value to FE.
  const program = [0x21, 0, 0x80, 0x34, 0x7e, 0xd3, 0xfe, 0xc3, 3, 0];
  const whole = fixture(program);
  const chunked = fixture(program);
  const total =
    whole.videoPreset.pixelsPerFrame -
    whole.framePosition +
    whole.videoPreset.pixelsPerFrame +
    19;
  whole.advancePixels(total);
  const chunks = [1, 7, 127, 8_192, 31, 509];
  let remaining = total;
  let chunk = 0;
  while (remaining > 0) {
    const count = Math.min(remaining, chunks[chunk++ % chunks.length]);
    chunked.advancePixels(count);
    remaining -= count;
  }
  expect(chunked.hasFrame).toBe(true);
  expect(chunked.framePosition).toBe(whole.framePosition);
  expect(chunked.counters).toEqual(whole.counters);
  expect(chunked.cpu.snapshot()).toEqual(whole.cpu.snapshot());
  expect(chunked.memory.banks).toEqual(whole.memory.banks);
  expect(chunked.video.completed).toEqual(whole.video.completed);
  expect(chunked.takeElapsedTicks()).toBe(total);
  expect(whole.takeElapsedTicks()).toBe(total);
});

it("keeps startup progress and presentable video through a warm CPU reset", () => {
  const machine = fixture();
  machine.advancePixels(37);
  const position = machine.framePosition;
  machine.setReset(true);
  machine.setReset(false);
  expect(machine.framePosition).toBe(position);
  machine.advancePixels(17);
  expect(machine.framePosition).toBe(position + 17);
  expect(machine.counters[Counter.cpuEdges]).toBe(54);
  machine.advanceFrame();
  expect(machine.hasFrame).toBe(true);
  machine.setReset(true);
  expect(machine.hasFrame).toBe(true);
  machine.setReset(false);
  expect(machine.hasFrame).toBe(true);
});

it("finishes the old raster and starts the requested preset at its origin", () => {
  const machine = fixture();
  machine.cpu.clockEdge = () => {};
  const old = machine.video;
  machine.advancePixels(37);
  expect(machine.takeElapsedTicks()).toBe(37);
  machine.setVideoPreset(LVIV_VIDEO_PRESET);
  expect(machine.framePosition).toBe(37);
  expect(machine.video).toBe(old);
  expect(machine.videoPreset).toBe(PENTAGON_VIDEO_PRESET);
  expect(machine.takeElapsedTicks()).toBe(0);
  machine.advanceFrame();
  expect(old.hasFrame).toBe(true);
  expect(machine.hasFrame).toBe(false);
  expect(machine.frameCount).toBe(1);
  expect(machine.framePosition).toBe(0);
  expect(machine.videoPreset).toBe(LVIV_VIDEO_PRESET);
  expect(machine.counters[Counter.h]).toBe(LVIV_VIDEO_PRESET.hOrigin);
  expect(machine.counters[Counter.v]).toBe(LVIV_VIDEO_PRESET.vOrigin);
  expect(machine.takeElapsedTicks()).toBe(
    PENTAGON_VIDEO_PRESET.pixelsPerFrame - 37,
  );
  machine.advanceFrame();
  expect(machine.hasFrame).toBe(true);
  expect(machine.frameCount).toBe(2);
  machine.setVideoPreset(PENTAGON_VIDEO_PRESET);
  expect(machine.hasFrame).toBe(false);
  expect(machine.framePosition).toBe(0);
  machine.advanceFrame();
  expect(machine.frameCount).toBe(3);
  expect(machine.hasFrame).toBe(true);
});

it("starts a fresh CPU-load window at the preset boundary", () => {
  const machine = fixture();
  const bus = scriptedBus(machine.cpu);
  bus.nHALT = 0;
  machine.advancePixels(37);
  machine.setVideoPreset(LVIV_VIDEO_PRESET);
  machine.advanceFrame();
  expect(machine.cpuLoad).toBeNull();
  bus.nHALT = 1;
  for (let frame = 0; frame < CPU_LOAD_SAMPLE_FRAMES - 1; frame++)
    machine.advanceFrame();
  expect(machine.cpuLoad).toBeNull();
  machine.advanceFrame();
  expect(machine.cpuLoad).toBe(100);
});

it("applies only the last preset on a multi-frame advance", () => {
  const m = fixture();
  const old = PENTAGON_VIDEO_PRESET.pixelsPerFrame;
  const next = LVIV_VIDEO_PRESET.pixelsPerFrame;
  m.advancePixels(old - 3);
  m.setVideoPreset({ ...PENTAGON_VIDEO_PRESET, id: "superseded" });
  m.setVideoPreset(LVIV_VIDEO_PRESET);
  m.advancePixels(0);
  expect(m.videoPreset).toBe(PENTAGON_VIDEO_PRESET);
  expect(m.advancePixels(3 + 2 * next + 7)).toBe(3);
  expect(m.videoPreset).toBe(LVIV_VIDEO_PRESET);
  expect(m.framePosition).toBe(7);
  expect(m.hasFrame).toBe(true);
  expect(m.counters[Counter.flash]).toBe(3);
  expect(m.takeElapsedTicks()).toBe(old + 2 * next + 7);
});

it("does not hide a full first capture when the power-on phase is already zero", () => {
  const machine = createMachine({
    rom: new Uint8Array(16384),
    cpu7: false,
    showTechnicalFields: true,
    videoPreset: {
      ...PENTAGON_VIDEO_PRESET,
      id: "power-on-origin",
      hOrigin: 32,
      hSync: [32, 48],
      vOrigin: 0,
      vSync: [0, 2],
    },
  });
  machine.cpu.clockEdge = () => {};
  expect(machine.framePosition).toBe(0);
  expect(machine.hasFrame).toBe(false);
  machine.advanceFrame();
  expect(machine.frameCount).toBe(1);
  expect(machine.hasFrame).toBe(true);
});
