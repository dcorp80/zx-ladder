import { expect, it } from "vitest";
import { Counter } from "./counters";
import { createMachine } from "./machine";

it.each([false, true])(
  "starts with only the edges scheduled inside each raster slot (turbo=%s)",
  (cpu7) => {
    const rom = new Uint8Array(16384);
    // EI; HALT; JR back to HALT. IM1 handler writes FE and returns.
    rom.set([0xfb, 0x76, 0x18, 0xfd]);
    rom.set([0x3e, 7, 0xd3, 0xfe, 0xfb, 0xc9], 0x38);
    const m = createMachine({ rom, cpu7 });
    m.advancePixels(0);
    expect(m.counters[Counter.cpuEdges]).toBe(0);
    expect(m.cpu.ctl.phase).toBe(false); // Next core edge is rising.
    m.advancePixels(1);
    expect(m.counters[Counter.cpuEdges]).toBe(cpu7 ? 2 : 1);
    expect(m.cpu.ctl.phase).toBe(!cpu7); // Normal: rise. Turbo: rise, fall.
    m.advancePixels(1);
    expect(m.counters[Counter.cpuEdges]).toBe(cpu7 ? 4 : 2);
    expect(m.cpu.ctl.phase).toBe(false); // Both end slot 1 on a falling edge.
    let writes = 0;
    m.border.setSink((batch) => {
      writes += batch.count;
      if (!cpu7) {
        for (let i = 0; i < batch.count; i++) {
          // A normal-mode rising edge occurs in an even slot. Its I/O
          // request is serviced at the head of the following odd slot.
          expect((batch.origin + batch.time[i]) % 2).toBe(1);
        }
      }
    });
    m.advancePixels(37);
    m.flushSound();
    m.advanceFrame();
    m.advanceFrame();
    expect(writes).toBeGreaterThan(0);
    // Warm reset must not re-prime the clock or change its raster phase.
    m.setReset(true);
    m.setReset(false);
    const edges = m.counters[Counter.cpuEdges];
    m.advancePixels(17);
    expect(m.counters[Counter.cpuEdges] - edges).toBe(cpu7 ? 34 : 17);
    m.advanceFrame();
    m.advanceFrame();
  },
);
