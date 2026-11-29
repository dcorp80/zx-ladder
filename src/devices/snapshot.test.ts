import { StepId } from "@dcorp80/z80cpu";
import { expect, it, vi } from "vitest";
import { blankSnapshot, encodeSzx, parseSnapshot } from "../files/snapshot";
import { createMachine } from "../machine/machine";

it.each([false, true])(
  "captures registers and returns through the guest stack in turbo=%s",
  async (turbo) => {
    const rom = new Uint8Array(32768);
    rom.set([
      0x31, 0, 0, 0x01, 0x35, 0x12, 0x11, 0x78, 0x56, 0x21, 0xcd, 0xab, 0x3e,
      0xfe, 0xed, 0x47, 0xed, 0x4f, 0xed, 0x5e, 0xfb, 0x00, 0xc3, 22, 0,
    ]);
    const m = createMachine({ rom, cpu7: turbo });
    m.advancePixels(1200);
    const before = m.cpu.snapshot();
    const memory = m.memory.ramPages.map((p) => Uint8Array.from(p));
    let boundaryR = -1;
    const edge = m.cpu.clockEdge.bind(m.cpu);
    vi.spyOn(m.cpu, "clockEdge").mockImplementation(() => {
      if (m.cpu.nextStep === StepId.NMI_M1_T2_0) boundaryR = m.cpu.snapshot().r;
      edge();
    });
    const s = m.takeSnapshot();
    expect(s.words).toEqual([
      before.main.a * 256 + before.main.f,
      0x1235,
      0x5678,
      0xabcd,
      before.alt.a * 256 + before.alt.f,
      before.alt.b * 256 + before.alt.c,
      before.alt.d * 256 + before.alt.e,
      before.alt.h * 256 + before.alt.l,
      before.ix,
      before.iy,
      0,
      22,
    ]);
    expect(s.r).toBe(boundaryR);
    expect(s.i).toBe(254);
    expect(s.iff2).toBe(true);
    expect(s.im).toBe(2);
    expect(m.cpu.snapshot().r).toBe(boundaryR);
    expect(m.memory.ramPages.map((p) => Uint8Array.from(p))).toEqual(memory);
    const loaded = await parseSnapshot(encodeSzx(s), "capture.szx");
    loaded.words = [
      0x7654, 0x4321, 0xaabb, 0x5566, 0xab55, 0xee52, 0x1234, 0xffff, 0xaced,
      0xbade, 1, 0x8000,
    ];
    loaded.r = 0xff;
    loaded.i = 0x80;
    loaded.im = 1;
    const bank = loaded.pages[2];
    if (!bank) throw Error("Missing bank 2");
    bank[0] = 0x00;
    loaded.latch = 0x2b;
    loaded.border = 5;
    m.runSnapshot(loaded);
    const state = m.cpu.snapshot();
    expect([
      state.main.a,
      state.main.f,
      state.alt.a,
      state.alt.f,
      state.ix,
      state.iy,
      state.sp,
      state.i,
      state.im,
      state.r,
    ]).toEqual([0x76, 0x54, 0xab, 0x55, 0xaced, 0xbade, 1, 0x80, 1, 255]);
    expect(m.bus.readIo(0x7ffd)).toBe(0x2b);
    expect(m.border.color).toBe(5);
  },
);
it("rejects Take before NMI when ROM-less DOS is active", () => {
  const m = createMachine({ rom: new Uint8Array(16384) });
  m.disk.dosEnabled = true;
  const nmi = vi.spyOn(m.cpu, "nmi");
  expect(() => m.takeSnapshot()).toThrow("Exit TR-DOS");
  expect(nmi).not.toHaveBeenCalled();
});
it("rejects incompatible images before touching RAM", () => {
  const m = createMachine({ rom: new Uint8Array(16384) });
  expect(() => m.runSnapshot(blankSnapshot(true))).toThrow("128K");
});
it.each([false, true])(
  "preserves a halted guest and its refresh value in turbo=%s",
  (turbo) => {
    const rom = new Uint8Array(16384);
    rom.set([0xf3, 0x76, 0x00]);
    const m = createMachine({ rom, cpu7: turbo });
    m.advancePixels(200);
    expect(m.cpu.bus.nHALT).toBe(0);
    const image = m.takeSnapshot();
    expect(image.halted).toBe(true);
    expect(image.words[11]).toBe(2);
    expect(image.iff1).toBe(false);
    expect(m.cpu.bus.nHALT).toBe(0);
    expect(m.cpu.snapshot().r).toBe(image.r);
    image.r = 0x80;
    m.runSnapshot(image);
    expect(m.cpu.bus.nHALT).toBe(0);
    expect(m.cpu.snapshot().r).toBe(0x80);
  },
);

it.each([0x46, 0x4e, 0x56, 0x5e, 0x66, 0x6e, 0x76, 0x7e])(
  "tracks ED %i in the presence of CB and indexed-CB prefix lookalikes",
  (op) => {
    const rom = new Uint8Array(16384);
    rom.set([
      0xdd,
      0xed,
      op,
      0xcb,
      0xed,
      0x56,
      0xdd,
      0xcb,
      0xed,
      0x56,
      0xed,
      0xed,
      0x56,
      0x76,
    ]);
    const m = createMachine({ rom });
    m.advancePixels(800);
    const s = m.takeSnapshot();
    expect(s.imOpcode).toBe(op);
    expect(s.im).toBe(m.cpu.snapshot().im);
  },
);
it.each([false, true])(
  "rejects a Take racing DOS paging at 3D13h (DOS ROM=%s)",
  (real) => {
    const rom = new Uint8Array(16384);
    rom.set([0xc3, 0x13, 0x3d]);
    const m = createMachine({ rom });
    if (real) m.setDosRom(new Uint8Array(16384));
    // Wait until JP has finished, immediately before its target opcode fetch.
    for (
      let n = 0;
      n < 200 &&
      !(m.cpu.nextStep === StepId.M1_T1_0 && m.cpu.regs.pc === 0x3d13);
      n++
    )
      m.advancePixels(1);
    expect(m.cpu.regs.pc).toBe(0x3d13);
    const nmi = vi.spyOn(m.cpu, "nmi");
    expect(() => m.takeSnapshot()).toThrow("Exit TR-DOS");
    expect(nmi).not.toHaveBeenCalled();
  },
);
