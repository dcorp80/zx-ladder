/** Register words follow the SZX Z80R order. All words are little endian on disk. */
export const registerNames = [
  "AF",
  "BC",
  "DE",
  "HL",
  "AF′",
  "BC′",
  "DE′",
  "HL′",
  "IX",
  "IY",
  "SP",
  "PC",
] as const;
export interface Snapshot {
  words: number[];
  i: number;
  r: number;
  iff1: boolean;
  iff2: boolean;
  im: number;
  imOpcode?: number;
  halted: boolean;
  expanded: boolean;
  latch: number;
  border: number;
  fe?: number;
  dos: boolean;
  pages: (Uint8Array | undefined)[];
  ay?: { selected: number; registers: number[] };
  format: string;
  details: Record<string, string>;
  unsupported?: string;
}
export const snapshotFile = (name: string) => /\.(sna|z80|szx)$/i.test(name);
export function blankSnapshot(expanded: boolean): Snapshot {
  return {
    words: Array(12).fill(0),
    i: 0,
    r: 0,
    iff1: false,
    iff2: false,
    im: 0,
    halted: false,
    expanded,
    latch: 0,
    border: 0,
    dos: false,
    pages: [],
    format: "SZX",
    details: {},
  };
}
const PAGE = 16384;
const word = (b: Uint8Array, p: number) => b[p] | (b[p + 1] << 8);
const hex = (v: number) => v.toString(16).padStart(2, "0").toUpperCase();
function requireField(ok: unknown, why: string): asserts ok {
  if (!ok) throw new Error(`Invalid snapshot: ${why}`);
}
function page(s: Snapshot, id: number, data: Uint8Array) {
  requireField(
    data.length === PAGE && !s.pages[id],
    `missing, duplicate or truncated RAM bank ${id}`,
  );
  s.pages[id] = data.slice();
}
function flat(s: Snapshot, data: Uint8Array) {
  requireField(data.length === 3 * PAGE, "48K RAM size");
  [5, 2, 0].forEach((n, p) => {
    page(s, n, data.subarray(p * PAGE, (p + 1) * PAGE));
  });
}
function sna(b: Uint8Array) {
  requireField([49179, 131103, 147487].includes(b.length), "SNA length");
  const s = blankSnapshot(b.length !== 49179);
  s.format = "SNA";
  s.i = b[0];
  s.r = b[20];
  s.iff1 = s.iff2 = !!(b[19] & 4);
  s.im = b[25];
  s.border = b[26] & 7;
  s.words = [21, 13, 11, 9, 7, 5, 3, 1, 17, 15, 23].map((p) => word(b, p));
  if (s.expanded) {
    s.words.push(word(b, 49179));
    s.latch = b[49181];
    s.dos = !!b[49182];
    const bank = s.latch & 7;
    let p = 27;
    for (const n of [5, 2, bank]) {
      const data = b.subarray(p, p + PAGE);
      p += PAGE;
      if (s.pages[n])
        requireField(
          s.pages[n]?.every((v, i) => v === data[i]),
          "inconsistent duplicated bank",
        );
      else page(s, n, data);
    }
    p += 4;
    for (let n = 0; n < 8; n++)
      if (!s.pages[n]) {
        page(s, n, b.subarray(p, p + PAGE));
        p += PAGE;
      }
    requireField(p === b.length, "SNA bank count");
  } else {
    flat(s, b.subarray(27));
    const sp = s.words[10];
    requireField(
      sp >= 0x4000 && sp < 65535,
      "SNA return address outside saved RAM",
    );
    s.details["File SP"] = sp.toString(16).padStart(4, "0");
    s.details["PC source"] = "Stack";
    s.words.push(word(b, 27 + sp - 0x4000));
    s.words[10] = (sp + 2) & 65535;
  }
  return s;
}
function rle(b: Uint8Array, size: number, v1 = false) {
  const out = new Uint8Array(size);
  let p = 0,
    n = 0;
  while (n < size && p < b.length) {
    if (b[p] === 237 && b[p + 1] === 237) {
      requireField(
        p + 4 <= b.length && b[p + 2] > 0 && n + b[p + 2] <= size,
        "Z80 run length",
      );
      out.fill(b[p + 3], n, n + b[p + 2]);
      n += b[p + 2];
      p += 4;
    } else out[n++] = b[p++];
  }
  requireField(
    n === size &&
      (p === b.length ||
        (v1 &&
          b.length === p + 4 &&
          word(b, p) === 0xed00 &&
          word(b, p + 2) === 0xed)),
    "Z80 RAM length",
  );
  return out;
}
function z80(b: Uint8Array) {
  requireField(b.length >= 30, "Z80 header");
  const s = blankSnapshot(false);
  const flags = b[12] === 255 ? 1 : b[12];
  s.words = [
    b[0] * 256 + b[1],
    word(b, 2),
    word(b, 13),
    word(b, 4),
    b[21] * 256 + b[22],
    word(b, 15),
    word(b, 17),
    word(b, 19),
    word(b, 25),
    word(b, 23),
    word(b, 8),
    word(b, 6),
  ];
  s.i = b[10];
  s.r = (b[11] & 127) | ((flags & 1) << 7);
  s.border = (flags >> 1) & 7;
  s.iff1 = !!b[27];
  s.iff2 = !!b[28];
  s.im = b[29] & 3;
  if (s.words[11]) {
    s.format = "Z80 v1";
    flat(s, flags & 32 ? rle(b.subarray(30), 3 * PAGE, true) : b.subarray(30));
    return s;
  }
  const ext = word(b, 30);
  requireField(
    [23, 54, 55].includes(ext) && b.length >= 32 + ext,
    "Z80 extended header",
  );
  const v2 = ext === 23,
    model = b[34];
  s.format = v2 ? "Z80 v2" : "Z80 v3";
  s.details["Hardware ID"] = String(model);
  s.expanded = v2
    ? model === 3 || model === 4
    : [4, 5, 6, 9, 12].includes(model);
  if (!(v2 ? [0, 3] : [0, 4, 9, 12]).includes(model) || b[37] & 128)
    s.unsupported = "Unsupported Z80 hardware profile.";
  s.words[11] = word(b, 32);
  s.latch = b[35];
  if (s.expanded || b[37] & 4)
    s.ay = { selected: b[38], registers: Array.from(b.subarray(39, 55)) };
  if (!v2)
    s.details["Frame timing (encoded)"] = [...b.subarray(55, 58)]
      .map(hex)
      .join(" ");
  for (let p = 32 + ext; p < b.length; ) {
    requireField(p + 3 <= b.length, "Z80 page header");
    const len = word(b, p),
      id = b[p + 2];
    p += 3;
    const end = p + (len === 65535 ? PAGE : len);
    requireField(end <= b.length, "Z80 page data");
    const n = s.expanded
      ? id - 3
      : ({ 8: 5, 4: 2, 5: 0 } as Record<number, number>)[id];
    if (n >= 0 && n < 8)
      page(
        s,
        n,
        len === 65535 ? b.subarray(p, end) : rle(b.subarray(p, end), PAGE),
      );
    else
      s.unsupported =
        "Additional ROM or RAM pages require a different machine.";
    p = end;
  }
  return s;
}
async function inflatePage(data: Uint8Array) {
  const reader = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(new Uint8Array(data));
      controller.close();
    },
  })
    .pipeThrough(new DecompressionStream("deflate"))
    .getReader();
  const out = new Uint8Array(PAGE);
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.length > PAGE) {
      await reader.cancel();
      throw Error("SZX bank exceeds 16 KiB");
    }
    out.set(value, n);
    n += value.length;
  }
  requireField(n === PAGE, "SZX inflated bank size");
  return out;
}
async function szx(b: Uint8Array, legacy: boolean) {
  requireField(
    b.length >= 8 &&
      String.fromCharCode(...b.subarray(0, 4)) === "ZXST" &&
      b[4] === 1,
    "SZX header",
  );
  const model = b[6],
    s = blankSnapshot(model >= 2);
  s.format = `SZX ${b[4]}.${b[5]}`;
  s.details["Machine ID"] = String(model);
  s.details.Layout = legacy ? "ZX-M8XXX" : "Standard SZX";
  if (![1, 2, 3, 7].includes(model))
    s.unsupported = "Unsupported SZX machine profile.";
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength),
    seen = new Set<string>();
  const extra = new Set<string>();
  let chunks = 0;
  for (let p = 8; p < b.length; ) {
    requireField(
      ++chunks <= 2048 && p + 8 <= b.length,
      "SZX chunk count or header",
    );
    const id = String.fromCharCode(...b.subarray(p, p + 4)).replace(/\0+$/, ""),
      len = view.getUint32(p + 4, true);
    p += 8;
    requireField(p + len <= b.length, "SZX chunk length");
    const d = b.subarray(p, p + len);
    p += len;
    if (["Z80R", "SPCR", "AY"].includes(id))
      requireField(!seen.has(id), `duplicate ${id}`);
    seen.add(id);
    switch (id) {
      case "Z80R":
        requireField(len >= 29, "Z80R length");
        s.words = registerNames.map((_, i) => word(d, 2 * i));
        s.i = d[24];
        s.r = d[25];
        s.iff1 = !!d[26];
        s.iff2 = !!d[27];
        s.im = d[28];
        s.halted = legacy ? !!d[33] : !!(d[34] & 2);
        if (len >= 33)
          s.details["Frame T-states"] = String(
            new DataView(d.buffer, d.byteOffset, len).getUint32(29, true),
          );
        if (len >= 35) {
          s.details["CPU flags"] = hex(d[34]);
          if (!legacy) s.details["INT hold cycles"] = String(d[33]);
        }
        if (len >= 37)
          s.details.MEMPTR = word(d, 35).toString(16).padStart(4, "0");
        if (!legacy && (d[34] & 1 || d[33]))
          s.unsupported =
            "Pending EI or INT hold timing requires an exact timing restore.";
        break;
      case "SPCR":
        requireField(len >= 4, "SPCR length");
        s.border = d[0] & 7;
        s.latch = d[1];
        s.fe = d[legacy ? 2 : 3];
        break;
      case "RAMP":
        requireField(len >= 3, "RAMP length");
        if (d[2] > 7) s.unsupported = "Snapshot requires additional RAM banks.";
        else
          page(
            s,
            d[2],
            word(d, 0) & 1 ? await inflatePage(d.subarray(3)) : d.subarray(3),
          );
        break;
      case "AY":
        requireField(len >= 18, "AY length");
        s.ay = { selected: d[1], registers: [...d.subarray(2, 18)] };
        break;
      case "B128":
        requireField(len >= 4, "B128 length");
        if (d[0] & 1)
          s.unsupported =
            "Restoring an active SZX Beta Disk controller is unsupported.";
        extra.add(id);
        break;
      case "CRTR":
        break;
      default:
        extra.add(id);
        break;
    }
  }
  if (extra.size) s.details["Unrestored chunks"] = [...extra].join(", ");
  requireField(seen.has("Z80R") && seen.has("SPCR"), "missing Z80R or SPCR");
  return s;
}
export async function parseSnapshot(
  bytes: Uint8Array,
  name: string,
  legacy = false,
) {
  const s = /\.szx$/i.test(name)
    ? await szx(bytes, legacy)
    : /\.sna$/i.test(name)
      ? sna(bytes)
      : z80(bytes);
  requireField(s.im <= 2, "interrupt mode");
  if (!s.unsupported)
    for (const n of s.expanded ? [0, 1, 2, 3, 4, 5, 6, 7] : [5, 2, 0])
      requireField(s.pages[n], `missing RAM bank ${n}`);
  return s;
}
/** Validate live/worker inputs before NMI or any target bank is installed. */
export function validateRestoreImage(s: Snapshot) {
  const uint = (n: number, max: number) =>
    Number.isInteger(n) && n >= 0 && n <= max;
  requireField(
    s.words.length === 12 && Array.from(s.words).every((n) => uint(n, 65535)),
    "register words",
  );
  requireField(
    [s.i, s.r, s.latch, s.fe ?? 0].every((n) => uint(n, 255)) &&
      uint(s.border, 7) &&
      uint(s.im, 2),
    "register or port value",
  );
  requireField(
    s.imOpcode === undefined ||
      (uint(s.imOpcode, 255) &&
        (s.imOpcode & 0xc7) === 0x46 &&
        [0, 0, 1, 2][(s.imOpcode >>> 3) & 3] === s.im),
    "IM opcode",
  );
  requireField(
    !s.ay ||
      (uint(s.ay.selected, 15) &&
        s.ay.registers.length === 16 &&
        s.ay.registers.every((n) => uint(n, 255))),
    "AY state",
  );
  const banks = s.expanded ? [0, 1, 2, 3, 4, 5, 6, 7] : [0, 2, 5];
  requireField(
    s.pages.length <= 8 &&
      banks.every((n) => s.pages[n]?.length === PAGE) &&
      s.pages.every((p, n) => !p || banks.includes(n)),
    "RAM bank inventory",
  );
}
export function encodeSzx(s: Snapshot) {
  const chunks: number[][] = [[90, 88, 83, 84, 1, 4, s.expanded ? 2 : 1, 0]];
  const chunk = (id: string, data: number[]) => {
    const n = data.length;
    chunks.push(
      [...id.padEnd(4, "\0")].map((c) => c.charCodeAt(0)),
      [n & 255, (n >> 8) & 255, n >> 16, 0],
      data,
    );
  };
  const cpu = Array<number>(37).fill(0);
  s.words.forEach((w, i) => {
    cpu[2 * i] = w & 255;
    cpu[2 * i + 1] = w >> 8;
  });
  cpu.splice(24, 5, s.i, s.r, +s.iff1, +s.iff2, s.im);
  cpu[34] = s.halted ? 2 : 0;
  chunk("Z80R", cpu);
  chunk("SPCR", [s.border, s.latch, 0, s.fe ?? s.border, 0, 0, 0, 0]);
  if (s.ay) chunk("AY", [0, s.ay.selected, ...s.ay.registers]);
  s.pages.forEach((data, n) => {
    if (data) chunk("RAMP", [0, 0, n, ...data]);
  });
  return Uint8Array.from(chunks.flat());
}
