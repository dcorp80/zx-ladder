import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parseSnapshot } from "../files/snapshot";
import { crc32, extractZip } from "../files/zip";
import { Counter } from "./counters";
import { createMachine } from "./machine";

// Optional local 48K snapshot. Reference positions are 7 MHz slots measured
// from the first displayed pixel, eight slots after raw H=0.
const archive = process.env.VENOM_ARCHIVE;
const frame = 448 * 312;
const firstPaper = 68 * 448 + 136;

function paperChecksum(rgba: Uint8ClampedArray): number {
  const paper = new Uint8Array(256 * 192 * 4);
  for (let y = 0; y < 192; y++) {
    const start = (firstPaper + y * 448) * 4;
    paper.set(rgba.subarray(start, start + 256 * 4), y * 256 * 4);
  }
  return crc32(paper);
}

it.skipIf(!archive).each([
  {
    lateInt: false,
    edges: 135356,
    fe: [78351, 82915, 83373, 85621],
    crc: 1726399015,
  },
  {
    lateInt: true,
    edges: 135132,
    fe: [78703, 83267, 83725, 85973],
    crc: 242448519,
  },
])(
  "Venom 48K frame 94 is stable across chunk boundaries (Late INT $lateInt)",
  async ({ lateInt, edges, fe, crc }) => {
    if (!archive) throw new Error("Set VENOM_ARCHIVE to the local ZIP path.");
    const files = await extractZip(new Uint8Array(readFileSync(archive)));
    const file = files.find((f) => /(?:^|\/)Venom\.sna$/i.test(f.name));
    if (!file) throw new Error("Venom.sna is missing from the archive.");
    const image = await parseSnapshot(file.bytes, file.name);
    const rom = new Uint8Array(readFileSync("public/roms/48.rom"));
    for (const chunked of [false, true]) {
      const m = createMachine({
        model: "lviv",
        rom,
        lateInt,
        showTechnicalFields: false,
      });
      m.runSnapshot(image);
      let chunk = 1;
      const advance = (slots: number) => {
        while (slots > 0) {
          chunk = (chunk * 73) % 4093;
          const count = chunked ? Math.min(slots, 1 + chunk) : slots;
          m.advancePixels(count);
          slots -= count;
        }
      };
      advance((93 - m.frameCount) * frame - m.framePosition);
      const before = m.counters[Counter.cpuEdges];
      advance(frame);
      expect(m.frameCount).toBe(94);
      expect(m.counters[Counter.cpuEdges] - before).toBe(edges);
      expect(m.contentionTStates).toBe((frame - edges) / 2);
      const capture = m.video.completed;
      const events = capture.events;
      if (!events) throw new Error("Missing border events.");
      expect(
        Array.from(
          events.feTimes.slice(0, events.feCount),
          (t) => t - firstPaper,
        ),
      ).toEqual(fe);
      expect(capture.interrupts[0].start).toBe(4 * 448 + (lateInt ? 128 : 0));
      expect(paperChecksum(m.renderFrame())).toBe(crc);
    }
  },
  30000,
);
