import type { VideoPreset } from "./videoPresets";

export const BORDER = 1,
  BLANK = 2,
  SYNC = 4;

const inside = (value: number, [start, end]: readonly [number, number]) =>
  start < end ? value >= start && value < end : value >= start || value < end;

// Decode each axis once. HB and VB feed screen RAM independently, before the
// combined border is delayed for display. Blanking and sync stay undelayed.
export function createRasterSignals(preset: VideoPreset) {
  const { width, height, pixelsPerFrame, hOrigin, hReload } = preset;
  const advanceX = ((preset.vAdvance - hOrigin + width / 2) % (width / 2)) * 2;
  const hPositions = new Array<number>(width).fill(0);
  const vPositions = new Array<number>(pixelsPerFrame / 8).fill(0);
  const horizontal = new Uint8Array(width);
  const vertical = new Uint8Array(height);
  for (let x = 0; x < width; x += 2) {
    const h = hReload + ((x / 2 + hOrigin - hReload) % (width / 2));
    hPositions[x] = hPositions[x + 1] = h;
    horizontal[x] = horizontal[x + 1] =
      (inside(h, preset.hBorder) ? BORDER : 0) |
      (inside(h, preset.hBlank) ? BLANK : 0) |
      (inside(h, preset.hSync) ? SYNC : 0);
  }
  for (let v = 0; v < height; v++) {
    vertical[v] =
      (v >= preset.vPaperEnd ? BORDER : 0) |
      (inside(v, preset.vBlank) ? BLANK : 0) |
      (inside(v, preset.vSync) ? SYNC : 0);
  }

  const masks = new Array<number>(pixelsPerFrame).fill(0);
  let display = preset.borderShift * 2;
  for (let y = 0; y < height; y++) {
    let v = (preset.vOrigin + y) % height;
    for (let x = 0; x < width; x++) {
      if (x === advanceX && x !== 0) v = (v + 1) % height;
      const slot = y * width + x;
      if ((x & 7) === 0) vPositions[slot >>> 3] = v;
      const signals = horizontal[x] | vertical[v];
      masks[slot] |= signals & (BLANK | SYNC);
      masks[display] |= signals & BORDER;
      if (++display === pixelsPerFrame) display = 0;
    }
  }
  return { advanceX, hPositions, vPositions, horizontal, vertical, masks };
}
