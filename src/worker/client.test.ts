import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import * as compactCapture from "../devices/compactCapture";
import * as renderer from "../devices/frameRenderer";
import { createRasterMasks } from "../devices/frameRenderer";
import {
  LVIV_VIDEO_PRESET,
  PENTAGON_VIDEO_PRESET,
} from "../devices/videoPresets";
import { Counter } from "../machine/counters";
import { createMachine } from "../machine/machine";
import { MemoryBackend } from "../storage";
import { createAppStore } from "../store";
import { basicTapFixture } from "../test/tape";
import { diskFixture } from "../test/trd";
import { WorkerMachine } from "./client";
import { WorkerEngine } from "./engine";
import type { ToWorker } from "./protocol";

/** Exercise the real protocol with detached transfers and asynchronous delivery. */
class LoopbackWorker {
  static instances: LoopbackWorker[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  terminated = false;
  private engine = new WorkerEngine((message, transfer = []) => {
    const data = structuredClone(message, { transfer });
    queueMicrotask(() => {
      if (!this.terminated) this.onmessage?.({ data } as MessageEvent);
    });
  });
  constructor() {
    LoopbackWorker.instances.push(this);
  }
  postMessage(message: ToWorker, transfer: Transferable[] = []) {
    const data = structuredClone(message, { transfer });
    queueMicrotask(() => {
      if (!this.terminated) this.engine.receive(data);
    });
  }
  terminate() {
    this.terminated = true;
    this.engine.dispose();
  }
}
afterEach(() => {
  for (const instance of LoopbackWorker.instances) instance.terminate();
  LoopbackWorker.instances = [];
  vi.unstubAllGlobals();
});

it("keeps drive B metadata, exports and disk actions independent through the worker", async () => {
  vi.stubGlobal("Worker", LoopbackWorker);
  const machine = new WorkerMachine({
    rom: new Uint8Array(readFileSync("public/roms/48.rom")),
  });
  expect(machine.active48kMode).toBe(true);
  const a = diskFixture(),
    b = diskFixture();
  a[5000] = 33;
  b[5000] = 66;
  try {
    await machine.mountDisk(a, "a", "a.trd", false, true, 0);
    await machine.mountDisk(b, "b", "b.scl", false, true, 1);
    expect(machine.diskStates?.map((d) => [d.id, d.dirty])).toEqual([
      ["a", true],
      ["b", true],
    ]);
    expect((await machine.exportDisk(false, 0))[5000]).toBe(33);
    expect((await machine.exportDisk(true, 1))[5000]).toBe(66);
    expect(machine.diskStates?.map((d) => d.dirty)).toEqual([true, false]);
    await machine.runDisk(0, 1);
    for (let i = 0; i < 200; i++) {
      machine.advanceFrame();
      if ((await machine.inspectMemory(0x8000, 1))[0] === 42) break;
    }
    expect((await machine.inspectMemory(0x8000, 1))[0]).toBe(42);
    expect(machine.diskState?.id).toBe("a");
    await machine.ejectDisk(1);
    expect(machine.diskStates?.map((d) => d.id)).toEqual(["a", ""]);
    expect((await machine.exportDisk(false, 0))[5000]).toBe(33);
  } finally {
    machine.dispose();
  }
}, 15000);

it.each(["cold boot", "switch to Lviv"])(
  "retains both mounted disks through a worker %s",
  async (action) => {
    vi.stubGlobal("Worker", LoopbackWorker);
    const firmware = new Uint8Array(readFileSync("public/roms/48.rom"));
    const store = await createAppStore({
      backend: new MemoryBackend({
        initial: { name: "48.rom", bytes: firmware },
      }),
    });
    try {
      const machine = store.machine() as WorkerMachine;
      const a = diskFixture(),
        b = diskFixture();
      a[5000] = 35;
      b[5000] = 69;
      const writtenSectors = new Uint8Array(a.length / 256);
      writtenSectors[16] = 1;
      await machine.mountDisk(a, "a", "a.trd", false, true, 0, {
        writtenSectors,
      });
      await machine.mountDisk(b, "b", "b.scl", false, true, 1);
      store.run();
      if (action === "cold boot") store.coldBoot();
      else store.setMachineModel("lviv");
      // Wait for the worker to finish transferring both drives.
      for (let i = 0; i < 100 && store.filesBusy(); i++)
        await Promise.resolve();
      expect(store.filesBusy()).toBe(false);
      const next = store.machine() as WorkerMachine;
      expect(next).not.toBe(machine);
      expect(next.model).toBe(action === "cold boot" ? "pentagon" : "lviv");
      expect(store.isRunning()).toBe(action === "cold boot");
      expect(store.screenScrollRequest()).toBe(0);
      store.pause();
      expect(next.diskStates?.map((d) => [d.id, d.dirty])).toEqual([
        ["a", true],
        ["b", true],
      ]);
      expect((await next.exportDisk(false, 0))[5000]).toBe(35);
      expect((await next.exportDisk(false, 1))[5000]).toBe(69);
      await store.importRom({
        name: "other.rom",
        arrayBuffer: async () => firmware.slice().buffer,
      } as File);
      const replacement = store.machine() as WorkerMachine;
      expect(replacement).not.toBe(next);
      expect(replacement.diskStates?.map((d) => d.id)).toEqual(["a", "b"]);
      expect(replacement.diskStates?.[0].catalog[0].modified).toBe(true);
      expect(replacement.diskStates?.[1].catalog[0].modified).toBeFalsy();
      await replacement.exportDisk(true, 0);
      expect(replacement.diskStates?.[0].catalog[0].modified).toBeFalsy();
      expect(replacement.diskStates?.[0].writtenSectors).toBeUndefined();
      expect((await replacement.exportDisk(false, 1))[5000]).toBe(69);
    } finally {
      store.dispose();
    }
  },
);

it.each(["init", "drive B"])(
  "keeps the original worker and unsaved disks after a failed %s",
  async (failure) => {
    vi.stubGlobal("Worker", LoopbackWorker);
    const store = await createAppStore({
      backend: new MemoryBackend({
        initial: {
          name: "48.rom",
          bytes: new Uint8Array(readFileSync("public/roms/48.rom")),
        },
      }),
    });
    const original = store.machine() as WorkerMachine;
    try {
      const bytes = diskFixture();
      bytes[5000] = 37;
      await original.mountDisk(bytes, "a", "a.trd", false, true, 0);
      await original.mountDisk(bytes, "b", "b.trd", false, true, 1);
      const post = LoopbackWorker.prototype.postMessage;
      vi.spyOn(LoopbackWorker.prototype, "postMessage").mockImplementation(
        function (this: LoopbackWorker, message, transfer) {
          if ("command" in message) {
            const c = message.command;
            if (
              failure === "init"
                ? c.type === "init"
                : c.type === "diskMount" && c.drive === 1
            )
              throw new Error("Replacement failed");
          }
          post.call(this, message, transfer);
        },
      );
      store.setMachineModel("lviv");
      for (let i = 0; i < 100 && store.filesBusy(); i++)
        await Promise.resolve();
      expect(store.error()).toContain("Replacement failed");
      expect(store.machine()).toBe(original);
      expect(store.machineModel()).toBe("pentagon");
      expect(LoopbackWorker.instances.map((w) => w.terminated)).toEqual([
        false,
        true,
      ]);
      for (const drive of [0, 1] as const) {
        expect(original.diskStates?.[drive].dirty).toBe(true);
        expect((await original.exportDisk(false, drive))[5000]).toBe(37);
      }
    } finally {
      vi.restoreAllMocks();
      store.dispose();
    }
  },
);

it("roundtrips tape catalog and position without repeated catalog transfers or reset", async () => {
  vi.stubGlobal("Worker", LoopbackWorker);
  const machine = new WorkerMachine({
    rom: new Uint8Array(readFileSync("public/roms/48.rom")),
  });
  try {
    await machine.stepPixels(10000);
    const before = await machine.pauseExecution();
    await machine.mountTape(basicTapFixture(), "manual.tap");
    const catalog = machine.tapeState.catalog;
    expect(machine.tapeState.name).toBe("manual.tap");
    expect(catalog).toHaveLength(2);
    expect(catalog[0]).toMatchObject({
      name: "boot",
      type: "Program header",
      checksumValid: true,
    });
    expect((await machine.pauseExecution()).pc).toBe(before.pc);
    await machine.seekTape(1);
    expect(machine.tapeState.cursor).toBe(1);
    expect(machine.tapeState.catalog).toBe(catalog);
    // A rejected position must leave the current tape unchanged.
    await expect(machine.seekTape(99)).rejects.toThrow("Invalid tape");
    expect(machine.tapeState.cursor).toBe(1);
    machine.setReset(true);
    machine.setReset(false);
    await machine.inspectMemory(0, 0);
    expect(machine.tapeState.name).toBe("manual.tap");
    expect(machine.tapeState.cursor).toBe(0);
    expect(machine.tapeState.catalog).toBe(catalog);
    expect(machine.tapeState.status).toMatch(/rewound/);
    await expect(machine.runTape(1)).rejects.toThrow("Choose a BASIC program");
    await machine.runTape(0);
    expect(machine.tapeState.cursor).toBe(0);
    expect(machine.tapeState.status).toMatch(/waiting for BASIC/);
    expect(machine.tapeState.catalog).toBe(catalog);
    // Commands go through the real worker, CPU and ROM to execute the program.
    for (let i = 0; i < 200; i++) {
      machine.advanceFrame();
      if ((await machine.inspectMemory(0x8000, 1))[0] === 42) break;
    }
    expect((await machine.inspectMemory(0x8000, 1))[0]).toBe(42);
    expect(machine.tapeState.cursor).toBe(2);
    await machine.ejectTape();
    expect(machine.tapeState.name).toBeNull();
    expect(machine.tapeState.catalog).toHaveLength(0);
  } finally {
    machine.dispose();
  }
});
it("provides acknowledged control, stable render storage, keyboard and coherent memory reads", async () => {
  vi.stubGlobal("Worker", LoopbackWorker);
  const rom = Uint8Array.from({ length: 16384 }, (_, i) =>
    i === 0 ? 0x76 : 0,
  );
  rom[0] = 0x76;
  const machine = new WorkerMachine({ rom });
  const onUpdate = vi.fn(),
    onError = vi.fn();
  machine.createLoop({ onUpdate, onError });
  try {
    await machine.stepPixels(500);
    const stopped = await machine.pauseExecution();
    expect(stopped.framePosition).toBe(500);
    expect(machine.takeElapsedTicks()).toBe(500);
    expect(machine.takeElapsedTicks()).toBe(0);
    expect((await machine.inspectMemory(0, 1))[0]).toBe(0x76);
    const buffer = machine.renderFrame();
    machine.advanceFrame();
    await machine.inspectMemory(0, 0);
    expect(machine.hasFrame).toBe(true);
    expect(machine.renderFrame()).toBe(buffer);
    expect(machine.presentationVersion).toBeGreaterThan(0);
    machine.keyboard.press("host:A", "A");
    await machine.inspectMemory(0, 0);
    expect(machine.keyboard.isPressed("A")).toBe(true);
    machine.keyboard.release("host:A");
    await machine.inspectMemory(0, 0);
    expect(machine.keyboard.isPressed("A")).toBe(false);
    const oldVersion = machine.presentationVersion;
    machine.setShowBorder(false);
    await machine.inspectMemory(0, 0);
    expect(machine.presentationVersion).toBeGreaterThan(oldVersion);
    machine.setVideoPreset(LVIV_VIDEO_PRESET);
    machine.advanceFrame();
    await machine.inspectMemory(0, 0);
    expect(machine.height).toBe(312);
    expect(machine.renderFrame().length).toBe(448 * 312 * 4);
    await expect(
      machine.loadTape(new Uint8Array([2, 0, 255, 255]), "test.tap"),
    ).rejects.toThrow("not supported");
    expect(onError).not.toHaveBeenCalled();
    expect(onUpdate).toHaveBeenCalled();
  } finally {
    machine.dispose();
  }
});
it("rejects outstanding requests and reports worker failure once", async () => {
  vi.stubGlobal("Worker", LoopbackWorker);
  const machine = new WorkerMachine({
    rom: Uint8Array.from({ length: 16384 }, (_, i) => (i === 0 ? 0x76 : 0)),
  });
  const onError = vi.fn();
  machine.createLoop({ onError });
  const inspection = machine.inspectMemory(0, 4);
  const rejection = expect(inspection).rejects.toThrow("disposed");
  LoopbackWorker.instances[0].onerror?.({
    message: "Worker crashed",
  } as ErrorEvent);
  await rejection;
  expect(onError).toHaveBeenCalledTimes(1);
  expect(LoopbackWorker.instances[0].terminated).toBe(true);
});

it("accounts for execution in rejected frames and across preset changes exactly once", async () => {
  vi.stubGlobal("Worker", LoopbackWorker);
  const machine = new WorkerMachine({
    rom: Uint8Array.from({ length: 16384 }, (_, i) => (i === 0 ? 0x76 : 0)),
  });
  machine.createLoop({});
  try {
    // Queue execution, then invalidate its presentation before its reply arrives.
    const step = machine.stepPixels(448 * 320 + 17);
    machine.setVideoPreset(LVIV_VIDEO_PRESET);
    await step;
    await machine.inspectMemory(0, 0);
    expect(machine.hasFrame).toBe(false);
    expect(machine.takeElapsedTicks()).toBe(448 * 320 + 17);
    expect(machine.takeElapsedTicks()).toBe(0);
    machine.setReset(true);
    machine.setReset(false);
    await machine.stepPixels(31);
    await machine.pauseExecution();
    await machine.inspectMemory(0, 0);
    expect(machine.takeElapsedTicks()).toBe(31);
    expect(machine.takeElapsedTicks()).toBe(0);
  } finally {
    machine.dispose();
  }
});

it("keeps the active geometry while paused and accepts a new frame in one step", async () => {
  vi.stubGlobal("Worker", LoopbackWorker);
  const machine = new WorkerMachine({ rom: new Uint8Array(16384).fill(0x76) });
  const old = PENTAGON_VIDEO_PRESET.pixelsPerFrame;
  const next = LVIV_VIDEO_PRESET.pixelsPerFrame;
  try {
    await machine.stepPixels(old + 13);
    const previous = machine.renderFrame().slice();
    machine.setVideoPreset(LVIV_VIDEO_PRESET);
    await machine.pauseExecution();
    expect(machine.framePosition).toBe(13);
    expect(machine.videoPreset).toBe(PENTAGON_VIDEO_PRESET);
    expect(machine.renderFrame()).toEqual(previous);
    await machine.stepPixels(old - 14);
    expect(machine.framePosition).toBe(old - 1);
    expect(machine.height).toBe(320);
    await machine.stepPixels(1 + next);
    await machine.inspectMemory(0, 0);
    expect(machine.videoPreset).toBe(LVIV_VIDEO_PRESET);
    expect(machine.framePosition).toBe(0);
    expect(machine.frameCount).toBe(3);
    expect(machine.hasFrame).toBe(true);
    expect(machine.renderFrame().length).toBe(next * 4);
    expect(machine.takeElapsedTicks()).toBe(2 * old + next);
  } finally {
    machine.dispose();
  }
});

it("acknowledges stale steps but only publishes the current pause state", async () => {
  vi.stubGlobal("Worker", LoopbackWorker);
  const machine = new WorkerMachine({ rom: new Uint8Array(16384) });
  const positions: number[] = [];
  machine.createLoop({ onUpdate: () => positions.push(machine.framePosition) });
  try {
    await machine.inspectMemory(0, 0);
    positions.length = 0;
    const first = machine.stepPixels(123);
    const second = machine.stepPixels(321);
    const paused = machine.pauseExecution();
    await Promise.all([first, second]);
    const stopped = await paused;
    expect(positions).toEqual([0, 0, 444]);
    expect(machine.takeElapsedTicks()).toBe(444);
    expect(machine.cpu.regs.pc).toBe(stopped.pc);
    expect([...machine.counters]).toEqual(stopped.counters);
  } finally {
    machine.dispose();
  }
});

it("reports the selected RAM, ROM and screen after CPU paging and reset", async () => {
  vi.stubGlobal("Worker", LoopbackWorker);
  const rom = new Uint8Array(32768);
  // Select RAM 3, ROM 1, screen 7, then lock paging. Both ROMs end in HALT.
  const program = [0x3e, 0x3b, 0x01, 0xfd, 0x7f, 0xed, 0x79, 0x76];
  rom.set(program);
  rom.set(program, 16384);
  const machine = new WorkerMachine({ rom });
  try {
    expect(machine.active48kMode).toBe(false);
    await machine.stepPixels(1000);
    const stopped = await machine.pauseExecution();
    expect(stopped.memoryMapping).toEqual({
      ramPage: 3,
      romPage: 1,
      screenPage: 7,
    });
    expect(machine.memoryMapping).toEqual(stopped.memoryMapping);
    expect(machine.active48kMode).toBe(true);
    machine.setReset(true);
    await machine.pauseExecution();
    expect(machine.memoryMapping).toEqual({
      ramPage: 0,
      romPage: 0,
      screenPage: 5,
    });
    expect(machine.active48kMode).toBe(false);
  } finally {
    machine.dispose();
  }
});
it("forwards 48K boot mode and defers mode changes until reset", async () => {
  vi.stubGlobal("Worker", LoopbackWorker);
  const rom = new Uint8Array(32768);
  // Select RAM 3, ROM 1 and screen 7, then lock. Both ROMs end in HALT.
  const program = [0x3e, 0x3b, 0x01, 0xfd, 0x7f, 0xed, 0x79, 0x76];
  rom.set(program);
  rom.set(program, 16384);
  const machine = new WorkerMachine({ rom, mode48k: true });
  const fixed48k = { ramPage: 0, romPage: 1, screenPage: 5 };
  try {
    expect(machine.active48kMode).toBe(true);
    expect((await machine.pauseExecution()).memoryMapping).toEqual(fixed48k);
    await machine.stepPixels(1000);
    expect(machine.memoryMapping).toEqual(fixed48k);
    machine.set48kMode(false);
    expect((await machine.pauseExecution()).memoryMapping).toEqual(fixed48k);
    expect(machine.active48kMode).toBe(true);
    machine.setReset(true);
    machine.setReset(false);
    expect((await machine.pauseExecution()).active48kMode).toBe(false);
    expect(machine.active48kMode).toBe(false);
    await machine.stepPixels(1000);
    expect(machine.memoryMapping).toEqual({
      ramPage: 3,
      romPage: 1,
      screenPage: 7,
    });
    expect(machine.active48kMode).toBe(true);
  } finally {
    machine.dispose();
  }
});
it("creates disks and queues Magic without advancing the paused worker", async () => {
  vi.stubGlobal("Worker", LoopbackWorker);
  const rom = new Uint8Array(16384);
  rom.set([0x31, 0, 0xff, 0x76]);
  rom.set([0x3e, 13, 0x32, 0, 0x80, 0x76], 0x66);
  const dos = new Uint8Array(16384);
  dos.set([0x3e, 42, 0x32, 0, 0x80, 0x76], 0x66);
  const machine = new WorkerMachine({ rom });
  try {
    await machine.createDisk(1);
    expect(machine.diskStates?.[1].name).toBe("blank-b.trd");
    await machine.pressDiskMagic();
    expect(machine.diskState?.id).toBe("");
    await machine.stepPixels(200);
    expect((await machine.inspectMemory(0x8000, 1))[0]).toBe(255);

    await machine.setDosRom(dos);
    await machine.pressDiskMagic();
    expect(machine.diskStates?.map((d) => d.name)).toEqual([
      "blank-a.trd",
      "blank-b.trd",
    ]);
    expect(machine.diskState?.dosEnabled).toBe(false);
    expect((await machine.inspectMemory(0x8000, 1))[0]).toBe(255);

    await machine.stepPixels(200);
    expect(machine.diskState?.dosEnabled).toBe(true);
    expect((await machine.inspectMemory(0x8000, 1))[0]).toBe(42);

    const existing = diskFixture();
    await machine.mountDisk(existing, "original", "original.trd", false, true);
    await machine.pressDiskMagic();
    expect(machine.diskState?.id).toBe("original");
    expect(machine.diskState?.dirty).toBe(true);
    expect((await machine.exportDisk(false))[0]).toBe(existing[0]);
  } finally {
    machine.dispose();
  }
});

it("keeps ROM-required stops recoverable and supports disk export/eject through the worker", async () => {
  vi.stubGlobal("Worker", LoopbackWorker);
  const rom = new Uint8Array(16384);
  rom.set([0xc3, 0, 0x3d]);
  const machine = new WorkerMachine({ rom });
  const onError = vi.fn();
  machine.createLoop({ onError });
  try {
    await machine.stepPixels(100);
    expect(machine.diskState?.romRequired).toBe(true);
    expect(LoopbackWorker.instances[0].terminated).toBe(false);
    const dos = new Uint8Array(16384);
    dos[0x3d00] = 0x76;
    await machine.setDosRom(dos);
    await machine.stepPixels(100);
    expect(machine.diskState?.romRequired).toBe(false);
    expect(onError).not.toHaveBeenCalled();
    await machine.setDosRom(null);
    expect((await machine.inspectMemory(0, 1))[0]).toBe(0xc3);
    const bytes = new Uint8Array(655360);
    bytes[0x8e3] = 0x16;
    await machine.mountDisk(bytes, "a", "a.trd", false);
    expect(machine.diskState?.id).toBe("a");
    const exported = await machine.exportDisk();
    expect(exported.length).toBe(bytes.length);
    expect(exported.every((value, i) => value === bytes[i])).toBe(true);
    await machine.ejectDisk();
    expect(machine.diskState?.id).toBe("");
  } finally {
    machine.dispose();
  }
});

it("carries Kempston registers and disabled-mouse access hints through the worker protocol", async () => {
  vi.stubGlobal("Worker", LoopbackWorker);
  const rom = new Uint8Array(16384);
  // IN A,(1F); LD (9000),A; LD A,FA; IN A,(DF); LD (9001),A; HALT
  rom.set([
    0xdb, 0x1f, 0x32, 0, 0x90, 0x3e, 0xfa, 0xdb, 0xdf, 0x32, 1, 0x90, 0x76,
  ]);
  const machine = new WorkerMachine({ rom });
  try {
    machine.kempstonInput({ action: "joystick", bits: 25 });
    await machine.stepPixels(500);
    expect(Array.from(await machine.inspectMemory(0x9000, 2))).toEqual([
      25, 255,
    ]);
    expect(machine.mouseAccessed).toBe(true);
    machine.setReset(true);
    await machine.inspectMemory(0, 0);
    expect(machine.mouseAccessed).toBe(false);
  } finally {
    machine.dispose();
  }
});

it("expands transferred captures directly into presentation storage across border and preset changes", async () => {
  vi.stubGlobal("Worker", LoopbackWorker);
  const rom = new Uint8Array(16384);
  rom[0] = 0x76;
  const remote = new WorkerMachine({ rom }),
    direct = createMachine({ rom });
  try {
    for (const preset of [remote.videoPreset, LVIV_VIDEO_PRESET]) {
      if (preset.id !== remote.videoPreset.id) {
        remote.setVideoPreset(preset);
        direct.setVideoPreset(preset);
      }
      for (let n = 0; n < 3; n++) {
        remote.advanceFrame();
        direct.advanceFrame();
        await remote.inspectMemory(0, 0);
        for (const border of [true, false]) {
          const target = new Uint8ClampedArray(preset.pixelsPerFrame * 4);
          expect(remote.renderFrame(border, target)).toBe(target);
          expect(target).toEqual(direct.renderFrame(border));
        }
      }
    }
  } finally {
    remote.dispose();
  }
});

it("creates capture views once per buffer size and reuses them across frames and repaints", async () => {
  vi.stubGlobal("Worker", LoopbackWorker);
  const createViews = vi.spyOn(compactCapture, "compactCaptureViews");
  const machine = new WorkerMachine({ rom: new Uint8Array(16384).fill(0x76) });
  try {
    for (let i = 0; i < 3; i++) {
      machine.advanceFrame();
      await machine.inspectMemory(0, 0);
      machine.renderFrame(true);
      machine.renderFrame(false);
    }
    expect(createViews).toHaveBeenCalledTimes(1);
    machine.setVideoPreset(LVIV_VIDEO_PRESET);
    for (let i = 0; i < 2; i++) {
      machine.advanceFrame();
      await machine.inspectMemory(0, 0);
      machine.renderFrame();
    }
    expect(createViews).toHaveBeenCalledTimes(2);
  } finally {
    machine.dispose();
    createViews.mockRestore();
  }
});

it("propagates technical fields while retaining full raster geometry", async () => {
  vi.stubGlobal("Worker", LoopbackWorker);
  const rom = new Uint8Array(16384);
  rom[0] = 0x76;
  const remote = new WorkerMachine({ rom });
  const direct = createMachine({ rom });
  try {
    expect(remote.showTechnicalFields).toBe(true);
    for (const visible of [false, true]) {
      remote.setShowTechnicalFields(visible);
      direct.setShowTechnicalFields(visible);
      expect(remote.showTechnicalFields).toBe(visible);
      remote.advanceFrame();
      direct.advanceFrame();
      await remote.inspectMemory(0, 0);
      const acknowledged = await remote.pauseExecution();
      expect(acknowledged.showTechnicalFields).toBe(visible);
      expect(remote.width).toBe(448);
      expect(remote.height).toBe(320);
      const target = new Uint8ClampedArray(448 * 320 * 4);
      expect(remote.renderFrame(false, target)).toBe(target);
      expect(target).toEqual(direct.renderFrame(false));
    }
  } finally {
    remote.dispose();
  }
});

it("applies initial and live border delay overrides through the worker without rephasing", async () => {
  vi.stubGlobal("Worker", LoopbackWorker);
  const rom = new Uint8Array(16384);
  // Repeated border changes make a one-slot presentation difference visible.
  rom.set([0x3e, 0, 0xd3, 0xfe, 0x3c, 0xe6, 7, 0xc3, 2, 0]);
  const remote = new WorkerMachine({ rom, borderSampleOffset: 0 });
  const direct = createMachine({ rom, borderSampleOffset: 0 });
  const compareFrame = async () => {
    remote.advanceFrame();
    direct.advanceFrame();
    await remote.inspectMemory(0, 0);
    expect(remote.renderFrame()).toEqual(direct.renderFrame());
    expect(remote.cpu.regs.pc).toBe(direct.cpu.regs.pc);
    expect(remote.counters).toEqual(direct.counters);
    expect(remote.takeElapsedTicks()).toBe(direct.takeElapsedTicks());
  };
  try {
    await compareFrame();
    await remote.stepPixels(13);
    direct.advancePixels(13);
    const before = remote.renderFrame().slice();
    remote.setBorderSampleOffset(-16);
    direct.setBorderSampleOffset(-16);
    await remote.inspectMemory(0, 0);
    expect(remote.borderSampleOffset).toBe(-16);
    expect(remote.framePosition).toBe(13);
    expect(remote.hasFrame).toBe(true);
    expect(remote.renderFrame()).toEqual(before);
    await compareFrame();
    remote.setBorderSampleOffset(16);
    direct.setBorderSampleOffset(16);
    remote.setVideoPreset(LVIV_VIDEO_PRESET);
    direct.setVideoPreset(LVIV_VIDEO_PRESET);
    await compareFrame();
    expect(remote.borderSampleOffset).toBe(16);
    remote.setBorderSampleOffset("preset");
    direct.setBorderSampleOffset("preset");
    await compareFrame();
    expect(remote.borderSampleOffset).toBe("preset");
  } finally {
    remote.dispose();
  }
});

it.each([PENTAGON_VIDEO_PRESET, LVIV_VIDEO_PRESET])(
  "retains the completed $id FLASH phase through state updates and repaints",
  async (preset) => {
    vi.stubGlobal("Worker", LoopbackWorker);
    const rom = new Uint8Array(16384);
    // A flashing blue ink/red paper symbol, then HALT without enabling INT.
    rom.set([0x3e, 0x80, 0x32, 0, 0x40, 0x3e, 0x91, 0x32, 0, 0x58, 0x76]);
    const remote = new WorkerMachine({ rom, videoPreset: preset });
    const onError = vi.fn();
    remote.createLoop({ onError });
    const target = new Uint8ClampedArray(preset.pixelsPerFrame * 4);
    const paper = createRasterMasks(preset).indexOf(0);
    const pixel = () => Array.from(target.subarray(paper * 4, paper * 4 + 4));
    try {
      for (let frame = 0; frame < 16; frame++) {
        remote.advanceFrame();
        await remote.inspectMemory(0, 0);
      }
      expect(remote.frameCount).toBe(16);
      expect(remote.counters[Counter.flash]).toBe(16);
      remote.renderFrame(true, target);
      // The live counter changed after this frame's visible area was captured.
      expect(pixel()).toEqual([0, 0, 215, 255]);
      const completed = new Uint8ClampedArray(target);
      const version = remote.presentationVersion;

      await remote.stepPixels(preset.pixelsPerFrame - 1);
      await remote.inspectMemory(0, 0);
      expect(remote.counters[Counter.flash]).toBe(17);
      expect(remote.frameCount).toBe(16);
      expect(remote.presentationVersion).toBe(version);
      remote.renderFrame(true, target);
      expect(target).toEqual(completed);

      for (const technical of [false, true]) {
        remote.setShowTechnicalFields(technical);
        await remote.inspectMemory(0, 0);
        for (const border of [false, true]) {
          remote.renderFrame(border, target);
          expect(pixel()).toEqual([0, 0, 215, 255]);
        }
      }
      await remote.stepPixels(1);
      await remote.inspectMemory(0, 0);
      expect(remote.frameCount).toBe(17);
      expect(remote.counters[Counter.flash]).toBe(17);
      expect(remote.presentationVersion).toBeGreaterThan(version);
      remote.renderFrame(true, target);
      expect(pixel()).toEqual([215, 0, 0, 255]);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      remote.dispose();
    }
  },
);

it("takes and reruns a snapshot through the worker without consuming its RAM pages", async () => {
  vi.stubGlobal("Worker", LoopbackWorker);
  const machine = new WorkerMachine({ rom: new Uint8Array(32768) });
  try {
    const s = await machine.takeSnapshot();
    expect(s.pages.filter(Boolean)).toHaveLength(8);
    const bank = s.pages[2];
    if (!bank) throw Error("Missing bank 2");
    bank[42] = 123;
    await machine.runSnapshot(s);
    await machine.runSnapshot(s);
    expect((await machine.inspectMemory(0x802a, 1))[0]).toBe(123);
  } finally {
    machine.dispose();
  }
});

it("retains drive catalogs across stale acknowledgments and reuses unchanged UI state", async () => {
  vi.stubGlobal("Worker", LoopbackWorker);
  const machine = new WorkerMachine({ rom: new Uint8Array(16384) });
  try {
    const mounted = machine.mountDisk(diskFixture(), "a", "a.trd", false, true);
    machine.setShowBorder(false);
    await mounted;
    await machine.inspectMemory(0, 0);
    const drives = machine.diskStates;
    const tape = machine.tapeState;
    expect(drives?.[0].catalog.length).toBeGreaterThan(0);
    await machine.stepPixels(123);
    expect(machine.diskStates).toBe(drives);
    expect(machine.tapeState).toBe(tape);
    await machine.exportDisk(true, 0);
    expect(machine.diskState?.dirty).toBe(false);
    expect(machine.diskState?.catalog).toBe(drives?.[0].catalog);
    expect(machine.diskStates?.[1]).toBe(drives?.[1]);
    await machine.ejectDisk(0);
    expect(machine.diskState?.catalog).toEqual([]);
  } finally {
    machine.dispose();
  }
});

it("prepares early without exposing future pixels and cancels pending frames on pause and resize", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  vi.stubGlobal(
    "MessageChannel",
    class {
      port1 = {
        onmessage: undefined as undefined | ((event: { data: number }) => void),
        close() {},
      };
      port2 = {
        postMessage: (data: number) =>
          setTimeout(() => this.port1.onmessage?.({ data }), 0),
        close() {},
      };
    },
  );
  vi.stubGlobal("Worker", LoopbackWorker);
  const rom = new Uint8Array(16384);
  // Change the border continuously so consecutive captures differ.
  rom.set([0x3c, 0xd3, 0xfe, 0x18, 0xfb]);
  const m = new WorkerMachine({ rom });
  const direct = createMachine({ rom });
  const loop = m.createLoop({});
  const render = vi.spyOn(renderer, "renderCapturedFrame");
  try {
    await m.inspectMemory(0, 0);
    loop.start();
    await vi.advanceTimersByTimeAsync(6);
    expect(render).toHaveBeenCalledTimes(1);
    expect(m.hasFrame).toBe(false);
    expect(m.presentationVersion).toBe(0);
    expect(m.takeElapsedTicks()).toBe(0);
    m.keyboard.press("a", "A");
    await m.inspectMemory(0, 0);
    expect(m.hasFrame).toBe(false);
    await vi.advanceTimersByTimeAsync(15);
    direct.advanceFrame();
    expect(m.presentationVersion).toBe(1);
    const first = m.renderFrame().slice();
    expect(render).toHaveBeenCalledTimes(1);
    expect(first).toEqual(direct.renderFrame());
    await vi.advanceTimersByTimeAsync(7);
    expect(m.presentationVersion).toBe(1);
    expect(m.renderFrame()).toEqual(first);
    expect(m.renderFrame(false)).toEqual(direct.renderFrame(false));
    await m.pauseExecution();
    direct.advanceFrame();
    expect(m.presentationVersion).toBe(2);
    expect(m.renderFrame()).toEqual(direct.renderFrame());
    expect(m.renderFrame().some((v, i) => v !== first[i])).toBe(true);
    await vi.advanceTimersByTimeAsync(30);
    expect(m.presentationVersion).toBe(2);
    loop.start();
    await vi.advanceTimersByTimeAsync(6);
    m.setVideoPreset(LVIV_VIDEO_PRESET);
    await m.inspectMemory(0, 0);
    expect(m.hasFrame).toBe(false);
    await vi.advanceTimersByTimeAsync(18);
    expect(m.presentationVersion).toBe(2);
    await vi.advanceTimersByTimeAsync(20);
    expect(m.presentationVersion).toBe(3);
    expect(m.renderFrame().length).toBe(LVIV_VIDEO_PRESET.pixelsPerFrame * 4);
  } finally {
    render.mockRestore();
    m.dispose();
    vi.useRealTimers();
  }
});

it("uses Lviv contention and fixed controls in the worker and renders its full capture", async () => {
  vi.stubGlobal("Worker", LoopbackWorker);
  const rom = new Uint8Array(32768);
  rom.set([0x21, 0, 0x40, 0x34, 0x18, 0xfd]); // INC (HL) in slow RAM
  const options = {
    model: "lviv" as const,
    rom,
    cpu7: true,
    videoPreset: PENTAGON_VIDEO_PRESET,
  };
  const worker = new WorkerMachine(options);
  const direct = createMachine(options);
  try {
    worker.setTurbo(true);
    worker.setExtendedMode(true);
    worker.setVideoPreset(PENTAGON_VIDEO_PRESET);
    await worker.stepPixels(LVIV_VIDEO_PRESET.pixelsPerFrame);
    direct.advanceFrame();
    expect(worker.videoPreset).toBe(LVIV_VIDEO_PRESET);
    expect(worker.cpu7).toBe(false);
    expect(worker.extendedMode).toBe(false);
    expect(worker.counters[Counter.cpuEdges]).toBeLessThan(
      LVIV_VIDEO_PRESET.pixelsPerFrame - 100,
    );
    expect(worker.counters).toEqual(direct.counters);
    expect(worker.contentionTStates).toBe(direct.contentionTStates);
    expect(
      Buffer.from(worker.renderFrame()).equals(
        Buffer.from(direct.renderFrame()),
      ),
    ).toBe(true);
  } finally {
    worker.dispose();
  }
});

it("shows the Lviv INT pulse at the saved and live trigger positions through the worker", async () => {
  vi.stubGlobal("Worker", LoopbackWorker);
  const worker = new WorkerMachine({
    rom: new Uint8Array(16384).fill(0x76),
    model: "lviv",
    lateInt: true,
  });
  const firstOrange = () => {
    const rgba = worker.renderFrame();
    for (let i = 0; i < rgba.length; i += 4)
      if (rgba[i] === 255 && rgba[i + 1] === 96 && rgba[i + 2] === 0)
        return i / 4;
    return -1;
  };
  try {
    await worker.stepPixels(LVIV_VIDEO_PRESET.pixelsPerFrame);
    expect(firstOrange()).toBe(4 * 448 + 128);
    worker.setLateInt(false);
    await worker.stepPixels(LVIV_VIDEO_PRESET.pixelsPerFrame);
    expect(firstOrange()).toBe(4 * 448);
  } finally {
    worker.dispose();
  }
});
