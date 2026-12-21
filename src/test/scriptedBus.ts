import type { Z80Cpu } from "@dcorp80/z80cpu";

type ScriptedBus = { -readonly [K in keyof Z80Cpu["bus"]]: Z80Cpu["bus"][K] };

/** Drive a synthetic waveform in slot tests. Never clock a real die against it. */
export function scriptedBus(cpu: Z80Cpu) {
  const bus: ScriptedBus = {
    ...cpu.bus,
    get outputPins() {
      return (
        +!this.nM1 |
        (this.nMREQ === undefined || this.nRD === undefined
          ? 0x40
          : (+!this.nMREQ << 1) | (+!this.nRD << 2)) |
        (this.nIORQ === undefined || this.nWR === undefined
          ? 0x80
          : (+!this.nWR << 3) | (+!this.nIORQ << 4)) |
        (+!this.nRFSH << 5)
      );
    },
  };
  cpu.clockEdge = () => {};
  Object.defineProperty(cpu, "bus", { value: bus });
  return bus;
}
