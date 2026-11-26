import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { SpectrumKey } from "../devices/keyboard";
import { createMachine } from "../machine/machine";
import { asTzx, basicTapFixture } from "../test/tape";
import { diskFixture } from "../test/trd";
import { TAPE_ROM_SIGNATURE } from "./spectrum48Tape";

function fixture(loading = true, length = 3) {
  const rom = new Uint8Array(16384);
  rom.set(TAPE_ROM_SIGNATURE, 0x53f);
  rom.set([0xfd, 0xcb, 0x02, 0x5e], 0x10a8);
  // Initialize through CPU instructions, call ROM, store flags, stop.
  rom.set([
    0x31,
    0x00,
    0xff,
    0xdd,
    0x21,
    0x00,
    0x80,
    0x11,
    length,
    0,
    0x3e,
    255,
    loading ? 0x37 : 0xb7,
    0xcd,
    0x56,
    0x05,
    0xf5,
    0xe1,
    0x22,
    0x00,
    0x90,
    0x76,
  ]);
  return rom;
}
const bytes = new Uint8Array([5, 0, 255, 1, 2, 3, 255]);

it.each(["seek", "reset", "cancel", "eject", "mount"])(
  "tracks successful tape completion independently of display text and clears it on %s",
  (action) => {
    const m = createMachine({ rom: fixture() });
    expect(m.tape.blockCount).toBe(0);
    m.tape.status = "Block 2/2 loaded; end of tape.";
    expect(m.tape.successfullyLoaded).toBe(false);
    m.loadTape(bytes, "test.tap");
    for (let i = 0; i < 1000 && m.tapeState.cursor === 0; i++)
      m.advancePixels(1);
    expect(m.tape.successfullyLoaded).toBe(true);
    // Completion is visible at the ROM result, before its return overlay finishes.
    expect(m.tape.complete).toBe(false);
    m.advancePixels(1000);
    m.tape.status = "Display text changed";
    m.tape.romChanged();
    expect(m.tape.blockCount).toBe(1);
    expect(m.tape.successfullyLoaded).toBe(true);
    if (action === "seek") m.seekTape(1);
    else if (action === "reset") m.tape.reset();
    else if (action === "cancel") m.tape.cancel();
    else if (action === "eject") m.ejectTape();
    else m.mountTape(bytes, "replacement.tap");
    expect(m.tape.successfullyLoaded).toBe(false);
  },
);

function paired48Rom() {
  const rom = new Uint8Array(32768).fill(0xff);
  rom.set(new Uint8Array(readFileSync("public/roms/48.rom")), 16384);
  return rom;
}

it("resets and loads through a supported ROM1 when ROM0 is empty", () => {
  const m = createMachine({ rom: paired48Rom(), mode48k: true });
  expect(m.tape.supports128Menu).toBe(false);
  m.loadTape(basicTapFixture(), "paired48.tap");
  expect(m.cpu.bus.nRESET).toBe(0);
  expect(m.tape.status).toBe("paired48.tap: waiting for BASIC…");
  for (let i = 0; i < 300 && m.memory.read(0x8000) !== 42; i++)
    m.advanceFrame();
  expect(m.memory.read(0x8000)).toBe(42);
  expect(m.tape.status).toBe("Block 2/2 loaded; end of tape.");
  expect(m.tape.blockCount).toBe(2);
  expect(m.tape.successfullyLoaded).toBe(true);
  expect(m.mcu.latch).toBe(0x30);
}, 30000);

it("rejects Load and Run before reset when the selected reset ROM is unsupported", () => {
  const m = createMachine({ rom: paired48Rom(), mode48k: true });
  m.mountTape(basicTapFixture(), "mounted.tap");
  const catalog = m.tapeState.catalog;
  m.set48kMode(false);
  expect(() => m.loadTape(basicTapFixture(), "replacement.tap")).toThrow(
    "not supported",
  );
  expect(() => m.runTape(0)).toThrow("not supported");
  expect(m.cpu.bus.nRESET).toBe(1);
  expect(m.mcu.latch).toBe(0x30);
  expect(m.tapeState.name).toBe("mounted.tap");
  expect(m.tapeState.catalog).toBe(catalog);
});

it.each([false, true])(
  "manually mounts TAP/TZX and loads twice from BASIC without autotyping (turbo=%s)",
  (cpu7) => {
    const m = createMachine({
      rom: new Uint8Array(readFileSync("public/roms/48.rom")),
      cpu7,
    });
    for (let i = 0; i < 100; i++) m.advanceFrame();
    const command: SpectrumKey[][] = [
      ["J"],
      ["SYMBOL_SHIFT", "P"],
      ["SYMBOL_SHIFT", "P"],
      ["ENTER"],
    ];
    for (const tzx of [false, true]) {
      const tap = basicTapFixture();
      const position = m.framePosition;
      const pc = m.cpu.regs.pc;
      m.mountTape(tzx ? asTzx(tap) : tap, tzx ? "test.tzx" : "test.tap");
      expect(m.cpu.regs.pc).toBe(pc);
      expect(m.framePosition).toBe(position);
      for (let repeat = 0; repeat < 2; repeat++) {
        m.memory.write(0x8000, 0);
        m.seekTape(0);
        for (const keys of command) {
          m.keyboard.press("test-user", keys);
          for (let i = 0; i < 4; i++) m.advanceFrame();
          m.keyboard.release("test-user");
          for (let i = 0; i < 4; i++) m.advanceFrame();
        }
        for (let i = 0; i < 60 && m.memory.read(0x8000) !== 42; i++)
          m.advanceFrame();
        expect(m.memory.read(0x8000), m.tape.status).toBe(42);
        expect(m.tapeState.cursor).toBe(2);
        for (let i = 0; i < 10; i++) m.advanceFrame();
      }
    }
  },
  30000,
);

it.each(["seek", "eject", "mount"])(
  "preserves an in-flight CPU return overlay on %s",
  (action) => {
    const m = createMachine({ rom: fixture() });
    m.mountTape(bytes, "original.tap");
    for (let i = 0; i < 10000 && m.tapeState.cursor === 0; i++)
      m.advancePixels(1);
    expect(m.tapeState.cursor).toBe(1);
    if (action === "seek") m.seekTape(0);
    else if (action === "eject") m.ejectTape();
    else m.mountTape(bytes, "replacement.tap");
    m.advancePixels(10000);
    expect(m.cpu.snapshot().ix).toBe(0x8003);
    expect(m.cpu.snapshot().sp).toBe(0xff00);
    expect(m.memory.read(0x9000) & 1).toBe(1);
    expect(m.cpu.bus.nHALT).toBe(0);
    expect(m.tapeState.cursor).toBe(0);
  },
);

it("retains the mounted tape and position during internal disk startup", () => {
  const m = createMachine({
    rom: new Uint8Array(readFileSync("public/roms/48.rom")),
  });
  m.mountTape(basicTapFixture(), "user.tap");
  m.seekTape(1);
  const catalog = m.tapeState.catalog;
  m.mountDisk(diskFixture(), "disk", "test.trd");
  for (let i = 0; i < 300 && m.memory.read(0x8000) !== 42; i++)
    m.advanceFrame();
  expect(m.memory.read(0x8000)).toBe(42);
  expect(m.tapeState.name).toBe("user.tap");
  expect(m.tapeState.cursor).toBe(1);
  expect(m.tapeState.catalog).toBe(catalog);
});

it("rewinds consumed tape on machine reset and reloads the same mounted image", () => {
  const m = createMachine({ rom: fixture() });
  m.mountTape(bytes, "reset.tap");
  const catalog = m.tapeState.catalog;
  m.advancePixels(1000);
  expect(m.tapeState.cursor).toBe(1);
  expect(m.memory.read(0x8000)).toBe(1);
  m.memory.write(0x8000, 0);
  m.setReset(true);
  m.setReset(false);
  expect(m.tapeState.cursor).toBe(0);
  expect(m.tapeState.name).toBe("reset.tap");
  expect(m.tapeState.catalog).toBe(catalog);
  expect(m.tape.status).toBe("Tape rewound; automatic loading cancelled.");
  expect(m.memory.read(0x8000)).toBe(0);
  m.advancePixels(1000);
  expect(m.tapeState.cursor).toBe(1);
  expect(m.memory.read(0x8000)).toBe(1);
});
it.each([false, true])(
  "flashes through real bus cycles and CPU return, turbo=%s",
  (cpu7) => {
    const machine = createMachine({ rom: fixture(), cpu7 });
    machine.loadTape(bytes, "test.tap");
    machine.advancePixels(10000);
    expect([0, 1, 2].map((i) => machine.memory.read(0x8000 + i))).toEqual([
      1, 2, 3,
    ]);
    const state = machine.cpu.snapshot();
    expect(state.ix).toBe(0x8003);
    expect(state.main.d * 256 + state.main.e).toBe(0);
    expect(state.sp).toBe(0xff00);
    expect(machine.memory.read(0x9000) & 1).toBe(1);
    expect(state.iff1).toBe(true);
    expect(machine.memory.read(0x56c)).toBe(0xcd);
  },
);
it("VERIFY compares RAM without changing it and returns failure", () => {
  const m = createMachine({ rom: fixture(false) });
  m.memory.write(0x8000, 1);
  m.memory.write(0x8001, 9);
  m.loadTape(bytes, "verify.tap");
  m.advancePixels(10000);
  expect(m.memory.read(0x8001)).toBe(9);
  expect(m.memory.read(0x9000) & 1).toBe(0);
  expect(m.cpu.snapshot().ix).toBe(0x8001);
  expect(m.tape.status).toContain("VERIFY mismatch");
});
it("short blocks fail with remainder and preserve warm RAM", () => {
  const m = createMachine({ rom: fixture(true, 4) });
  m.memory.write(0xa000, 42);
  m.loadTape(bytes, "short.tap");
  m.advancePixels(10000);
  expect(m.memory.read(0x9000) & 1).toBe(0);
  expect(m.cpu.snapshot().main.e).toBe(1);
  expect(m.memory.read(0xa000)).toBe(42);
});
it("rejects an unknown ROM before resetting", () => {
  const m = createMachine({ rom: new Uint8Array(16384) });
  expect(() => m.loadTape(bytes, "test.tap")).toThrow("not supported");
  expect(m.cpu.bus.nRESET).toBe(1);
});

it.each(["checksum", "flag", "long"])(
  "returns failure for %s errors",
  (kind) => {
    const m = createMachine({ rom: fixture() });
    const data = bytes.slice();
    if (kind === "checksum") data[data.length - 1] ^= 1;
    if (kind === "flag") {
      data[2] = 0;
      data[data.length - 1] = 0;
    }
    const image =
      kind === "long" ? new Uint8Array([6, 0, 255, 1, 2, 3, 4, 251]) : data;
    m.loadTape(image, "bad.tap");
    m.advancePixels(10000);
    expect(m.memory.read(0x9000) & 1).toBe(0);
    expect(m.cpu.snapshot().sp).toBe(0xff00);
    expect(m.tape.successfullyLoaded).toBe(false);
    if (kind === "flag") expect(m.memory.read(0x8000)).toBe(255);
  },
);
it("returns failure at tape exhaustion", () => {
  const rom = fixture();
  rom.set(
    [0x3e, 255, 0x37, 0xcd, 0x56, 0x05, 0xf5, 0xe1, 0x22, 0, 0x90, 0x76],
    16,
  );
  const m = createMachine({ rom });
  m.loadTape(bytes, "one.tap");
  m.advancePixels(15000);
  expect(m.tape.status).toContain("End of tape");
  expect(m.tapeState.cursor).toBe(1);
  expect(m.memory.read(0x9000) & 1).toBe(0);
});
it("handles a zero-length request", () => {
  const m = createMachine({ rom: fixture(true, 0) });
  m.loadTape(new Uint8Array([2, 0, 255, 255]), "empty-block.tap");
  m.advancePixels(10000);
  expect(m.cpu.snapshot().ix).toBe(0x8000);
  expect(m.memory.read(0x9000) & 1).toBe(1);
});
it("cancels typing immediately without releasing user keys", () => {
  const m = createMachine({ rom: fixture() });
  m.loadTape(bytes, "keys.tap");
  m.bus.readCpuMemory(0x10a8, true, m.cpu);
  for (let i = 0; i < 8; i++) m.tape.frame();
  expect(m.keyboard.isPressed("J")).toBe(true);
  m.keyboard.press("host:test", "X");
  expect(m.keyboard.isPressed("J")).toBe(false);
  expect(m.keyboard.isPressed("X")).toBe(true);
  expect(m.tape.status).toContain("cancelled");
});

it.each([false, true])(
  "loads consecutive blocks through a custom RAM caller without ROM cleanup (turbo=%s)",
  (cpu7) => {
    const rom = fixture();
    rom.set([0x31, 0x00, 0xff, 0xc3, 0x00, 0x90]);
    const m = createMachine({ rom, cpu7 });
    // Custom loader supplies AF' and calls the inner ROM entry directly.
    // Its return address belongs to RAM, and interrupts must stay disabled.
    const caller = [
      0xf3, 0xdd, 0x21, 0x00, 0x80, 0x11, 3, 0, 0x3e, 255, 0x37, 0x08, 0xcd,
      0x6c, 0x05, 0xdd, 0x21, 0x03, 0x80, 0x11, 2, 0, 0x3e, 255, 0x37, 0x08,
      0xcd, 0x6c, 0x05, 0xf5, 0xe1, 0x22, 0x00, 0xa0, 0x76,
    ];
    caller.forEach((value, i) => {
      m.memory.write(0x9000 + i, value);
    });
    m.loadTape(new Uint8Array([...bytes, 4, 0, 255, 9, 8, 254]), "multi.tap");
    m.advancePixels(10000);
    expect(
      Array.from({ length: 5 }, (_, i) => m.memory.read(0x8000 + i)),
    ).toEqual([1, 2, 3, 9, 8]);
    expect(m.tape.status).toBe("Block 2/2 loaded; end of tape.");
    expect(m.cpu.snapshot().sp).toBe(0xff00);
    expect(m.cpu.snapshot().ix).toBe(0x8005);
    expect(m.cpu.snapshot().iff1).toBe(false);
    expect(m.memory.read(0xa000) & 1).toBe(1);
    expect(m.cpu.bus.nHALT).toBe(0);
  },
);

it.each([false, true])(
  "flash loads TZX data through the real CPU (turbo=%s)",
  (cpu7) => {
    const m = createMachine({ rom: fixture(), cpu7 });
    m.loadTape(
      new Uint8Array([
        90,
        88,
        84,
        97,
        112,
        101,
        33,
        26,
        1,
        20,
        0x10,
        0xe8,
        3,
        ...bytes,
      ]),
      "test.tzx",
    );
    m.advancePixels(10000);
    expect([0, 1, 2].map((i) => m.memory.read(0x8000 + i))).toEqual([1, 2, 3]);
    expect(m.cpu.snapshot().ix).toBe(0x8003);
    expect(m.cpu.snapshot().sp).toBe(0xff00);
    expect(m.memory.read(0x9000) & 1).toBe(1);
  },
);
it("rejects unsupported TZX before resetting the machine", () => {
  const m = createMachine({ rom: fixture() });
  expect(() =>
    m.loadTape(
      new Uint8Array([90, 88, 84, 97, 112, 101, 33, 26, 1, 20, 0x19]),
      "waveform.tzx",
    ),
  ).toThrow("pulse playback");
  expect(m.cpu.bus.nRESET).toBe(1);
});
