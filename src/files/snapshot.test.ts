import { expect, it } from "vitest";
import { parseSnapshot } from "./snapshot";

it.each([0, 2, 5])(
  "loads every 128K SNA bank with bank %d paged",
  async (bank) => {
    const order = [
      5,
      2,
      bank,
      ...[0, 1, 2, 3, 4, 5, 6, 7].filter((n) => ![5, 2, bank].includes(n)),
    ];
    const b = new Uint8Array(31 + 16384 * order.length);
    b.set([0xbc, 0x9a, bank, 1], 49179);
    order.forEach((v, i) => {
      b.fill(
        v,
        27 + i * 16384 + (i >= 3 ? 4 : 0),
        27 + (i + 1) * 16384 + (i >= 3 ? 4 : 0),
      );
    });
    const s = await parseSnapshot(b, "x.sna");
    expect(s.words[11]).toBe(0x9abc);
    expect(s.dos).toBe(true);
    expect(s.pages.map((p) => p?.[0])).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    if (bank === 2)
      await expect(
        parseSnapshot(b.subarray(0, 131103), "truncated.sna"),
      ).rejects.toThrow();
  },
);
function packed(n: number, value: number) {
  const bytes: number[] = [];
  while (n) {
    const count = Math.min(n, 255);
    bytes.push(237, 237, count, value);
    n -= count;
  }
  return bytes;
}
it("reads the v1 compressed end marker and split R bit", async () => {
  const header = Array(30).fill(0);
  header[7] = 0x80;
  header[12] = 33;
  header[11] = 1;
  const b = Uint8Array.from([
    ...header,
    ...packed(49152, 0x7e),
    0,
    237,
    237,
    0,
  ]);
  const s = await parseSnapshot(b, "48.z80");
  expect(s.r).toBe(129);
  expect(s.pages[2]?.[100]).toBe(126);
  await expect(
    parseSnapshot(b.subarray(0, b.length - 12), "bad.z80"),
  ).rejects.toThrow();
});
it.each([23, 54, 55])(
  "reads a banked Z80 extended header of length %d",
  async (ext) => {
    const bytes = Array(32 + ext).fill(0);
    bytes[30] = ext;
    bytes[34] = ext === 23 ? 3 : 4;
    bytes[35] = 0x3e;
    for (let bank = 0; bank < 8; bank++) {
      const data = packed(16384, bank);
      bytes.push(data.length & 255, data.length >> 8, 3 + bank, ...data);
    }
    const s = await parseSnapshot(Uint8Array.from(bytes), "128.z80");
    expect(s.latch).toBe(0x3e);
    expect(s.pages[7]?.[16383]).toBe(7);
  },
);
