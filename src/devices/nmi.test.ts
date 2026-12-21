import { expect, it, vi } from "vitest";
import { createMachine } from "../machine/machine";
import { ExtensionRom } from "./memory";

function haltedAtVector(cpu7: boolean) {
  const rom = new Uint8Array(16384);
  rom.set([0x31, 0, 0xf0, 0xc3, 0x65, 0]); // LD SP,F000; JP 0065
  rom.set([0x76, 0xed], 0x65); // HALT leaves PC at the NMI vector.
  const m = createMachine({ rom, cpu7 });
  m.setDosRom(new Uint8Array(16384).fill(0x76));
  m.advancePixels(200);
  expect(m.cpu.bus.nHALT).toBe(0);
  return m;
}

for (const action of ["Magic", "Take", "Run"] as const) {
  it.each([false, true])(
    `${action} selects its ROM on the second post-pulse M1 read at 0066 (turbo=%s)`,
    (cpu7) => {
      const m = haltedAtVector(cpu7);
      const image = action === "Run" ? m.takeSnapshot() : undefined;
      const slot =
        action === "Magic" ? ExtensionRom.Disk : ExtensionRom.Service;
      const pulse = vi.spyOn(m.cpu, "nmi");
      const phases: number[][] = [];
      const edge = m.cpu.clockEdge;
      m.cpu.clockEdge = () => {
        const b = m.cpu.bus;
        if (pulse.mock.calls.length && b.addr === 0x66 && !b.nM1) {
          if (b.nMREQ && phases.length < 2) phases.push([m.memory.cpuRomSlot]);
          const pair = phases.at(-1);
          if (!b.nMREQ && !b.nRD && pair?.length === 1)
            pair.push(m.memory.cpuRomSlot);
        }
        edge();
      };
      if (action === "Magic") {
        m.pressDiskMagic();
        expect(() => m.takeSnapshot()).toThrow("Magic");
        m.advancePixels(200);
      } else if (image) m.runSnapshot(image);
      else expect(m.takeSnapshot().words[11]).toBe(0x66);
      expect(pulse).toHaveBeenCalledTimes(1);
      // Each pair samples M1 address presentation, then MREQ + RD.
      expect(phases).toEqual([
        [0, 0],
        [0, slot],
      ]);
      expect(m.nmi.pending).toBe(false);
      expect(m.disk.dosEnabled).toBe(action === "Magic");
      expect([m.memory.read(0xeffe), m.memory.read(0xefff)]).toEqual(
        action === "Magic" ? [0x66, 0] : [255, 255],
      );
    },
  );
}

it("does not install a snapshot from the read address alone if the preceding M1 decode missed", () => {
  const m = haltedAtVector(true);
  const image = m.takeSnapshot();
  m.memory.write(0x8000, 42);
  vi.spyOn(m.nmi, "latchAddress").mockImplementation(() => {});
  expect(() => m.runSnapshot(image)).toThrow("Snapshot NMI vector");
  expect(m.memory.read(0x8000)).toBe(42);
  expect(m.memory.cpuRomSlot).toBe(0);
  expect(m.nmi.pending).toBe(false);
});

it("keeps ownership through a competing Magic press and DOS ROM removal", () => {
  const m = haltedAtVector(false);
  const edge = m.cpu.clockEdge;
  let tried = false;
  m.cpu.clockEdge = () => {
    if (!tried && m.nmi.discarding) {
      tried = true;
      m.pressDiskMagic();
      m.setDosRom(null);
    }
    edge();
  };
  expect(m.takeSnapshot().words[11]).toBe(0x66);
  expect(tried).toBe(true);
  expect(m.diskState.id).toBe("");
  expect(m.nmi.pending).toBe(false);
});
