import type { Z80Cpu } from "@dcorp80/z80cpu";

export interface MemoryClaim {
  start: number;
  end: number;
  read(address: number): number;
  readCpu?(address: number): number;
  write(address: number, value: number): void;
}
/** Conditional overlays; callbacks may inspect device/CPU state through closures.
 * Returning undefined (read) or false (write) passes the access through.
 */
export interface MemoryInterceptor {
  start: number;
  end: number;
  priority?: number;
  read?(address: number): number | undefined;
  write?(address: number, value: number): boolean;
}
export interface IoClaim {
  lowMask: number;
  lowValue: number;
  highMask?: number;
  highValue?: number;
  readMask?: number;
  priority?: number;
  selected?(address: number): boolean;
  blockLower?: boolean;
  /** One qualified nIORQ falling edge; reads may consume device data. */
  read?(address: number): number;
  /** CPU writes commit once on the qualified nIORQ falling edge. */
  write?(address: number, value: number): void;
}
export interface ClockContext {
  readonly counters: Float64Array;
  readonly framePosition: number;
}
export interface ClockHook {
  divider: number;
  phase: number;
  tick(context: ClockContext): void;
}
export interface IoReadObserver {
  lowByte: number;
  observe(address: number): void;
}
type CpuRead = (
  address: number,
  opcode: boolean,
  cpu: Z80Cpu,
) => number | undefined;
/** Qualified CPU reads, decoded by high address byte before normal memory. */
export interface CpuReadClaim {
  firstPage: number;
  lastPage: number;
  opcodeOnly?: boolean;
  read: CpuRead;
}
export interface Device {
  readonly id: string;
  readonly memory?: readonly MemoryClaim[];
  readonly cpuReads?: readonly CpuReadClaim[];
  readonly interruptAcknowledge?: () => void;
  readonly memoryInterceptors?: readonly MemoryInterceptor[];
  readonly io?: readonly IoClaim[];
  /** Passive CPU reads by low port byte, independent of which device drives data. */
  readonly ioReadObservers?: readonly IoReadObserver[];
  readonly clock?: readonly ClockHook[];
}

/** Registration is cold-path work; port lookups first select a low-byte bucket. */
export class DeviceBus {
  private readonly memoryPages: MemoryClaim[][] = Array.from(
    { length: 256 },
    () => [],
  );
  private readonly directMemory: (MemoryClaim | undefined)[] = new Array(256);
  private readonly directCpuMemory = new Array<MemoryClaim["read"] | undefined>(
    256,
  );
  private readonly interceptors: (MemoryInterceptor[] | undefined)[] =
    new Array(256);
  private readonly opcodeReads = new Array<CpuRead | undefined>(256);
  private readonly dataReads = new Array<CpuRead | undefined>(256);
  private readonly ports: IoClaim[][] = Array.from({ length: 256 }, () => []);
  private readonly ioReadObservers: (IoReadObserver[] | undefined)[] =
    new Array(256);
  readonly clocks: ClockHook[] = [];
  private readonly interruptObservers: (() => void)[] = [];

  constructor(devices: readonly Device[]) {
    const ranges: MemoryClaim[] = [];
    const ids = new Set<string>();
    for (const d of devices) {
      if (ids.has(d.id)) throw new Error(`Duplicate device: ${d.id}`);
      ids.add(d.id);
      for (const m of d.memory ?? []) {
        if (
          !Number.isInteger(m.start) ||
          !Number.isInteger(m.end) ||
          m.start < 0 ||
          m.end > 0xffff ||
          m.start > m.end
        )
          throw new RangeError("Invalid memory claim");
        if (ranges.some((r) => m.start <= r.end && m.end >= r.start))
          throw new Error("Overlapping memory claims");
        ranges.push(m);
        const cpuRead = (m.readCpu ?? m.read).bind(m);
        for (let page = m.start >>> 8; page <= m.end >>> 8; page++) {
          this.memoryPages[page].push(m);
          this.directCpuMemory[page] = cpuRead;
        }
      }
      if (d.interruptAcknowledge)
        this.interruptObservers.push(d.interruptAcknowledge);
      for (const claim of d.cpuReads ?? []) {
        if (
          !Number.isInteger(claim.firstPage) ||
          !Number.isInteger(claim.lastPage) ||
          claim.firstPage < 0 ||
          claim.lastPage > 255 ||
          claim.firstPage > claim.lastPage
        )
          throw new RangeError("Invalid CPU read pages");
        this.registerCpuRead(this.opcodeReads, claim);
        if (!claim.opcodeOnly) this.registerCpuRead(this.dataReads, claim);
      }
      for (const interceptor of d.memoryInterceptors ?? []) {
        if (
          !Number.isInteger(interceptor.start) ||
          !Number.isInteger(interceptor.end) ||
          interceptor.start < 0 ||
          interceptor.end > 0xffff ||
          interceptor.start > interceptor.end
        )
          throw new RangeError("Invalid memory interceptor range");
        if (!Number.isSafeInteger(interceptor.priority ?? 0))
          throw new RangeError("Invalid memory interceptor priority");
        for (
          let page = interceptor.start >>> 8;
          page <= interceptor.end >>> 8;
          page++
        ) {
          const bucket = this.interceptors[page] ?? [];
          this.interceptors[page] = bucket;
          bucket.push(interceptor);
        }
      }
      for (const port of d.io ?? []) {
        for (const n of [
          port.lowMask,
          port.lowValue,
          port.highMask ?? 0,
          port.highValue ?? 0,
          port.readMask ?? 255,
        ])
          if (!Number.isInteger(n) || n < 0 || n > 255)
            throw new RangeError("Invalid IO decode");
        if (
          (port.lowValue & port.lowMask) !== port.lowValue ||
          ((port.highValue ?? 0) & (port.highMask ?? 0)) !==
            (port.highValue ?? 0)
        )
          throw new RangeError("IO value outside mask");
        if (!Number.isSafeInteger(port.priority ?? 0))
          throw new RangeError("Invalid IO priority");
        for (let low = 0; low < 256; low++) {
          if ((low & port.lowMask) !== port.lowValue) continue;
          if (
            port.read &&
            this.ports[low].some(
              (other) =>
                other.read &&
                ((other.readMask ?? 255) & (port.readMask ?? 255)) !== 0 &&
                !(
                  (port.priority ?? 0) > (other.priority ?? 0) &&
                  port.blockLower
                ) &&
                !(
                  (other.priority ?? 0) > (port.priority ?? 0) &&
                  other.blockLower
                ) &&
                (((other.highValue ?? 0) ^ (port.highValue ?? 0)) &
                  (other.highMask ?? 0) &
                  (port.highMask ?? 0)) ===
                  0,
            )
          )
            throw new Error("Overlapping IO read drivers");
          this.ports[low].push(port);
        }
      }
      for (const observer of d.ioReadObservers ?? []) {
        const { lowByte } = observer;
        if (!Number.isInteger(lowByte) || lowByte < 0 || lowByte > 255)
          throw new RangeError("Invalid I/O observer port");
        const bucket = this.ioReadObservers[lowByte] ?? [];
        this.ioReadObservers[lowByte] = bucket;
        bucket.push(observer);
      }
      for (const hook of d.clock ?? []) {
        if (
          !Number.isInteger(hook.divider) ||
          hook.divider < 1 ||
          !Number.isInteger(hook.phase) ||
          hook.phase < 0 ||
          hook.phase >= hook.divider
        )
          throw new RangeError("Invalid device clock divider");
        this.clocks.push(hook);
      }
    }
    for (let page = 0; page < 256; page++) {
      const claims = this.memoryPages[page];
      const claim = claims[0];
      if (
        !this.interceptors[page] &&
        claims.length === 1 &&
        claim.start <= page * 256 &&
        claim.end >= page * 256 + 255
      )
        this.directMemory[page] = claim;
      else this.directCpuMemory[page] = undefined;
      this.interceptors[page]?.sort(
        (a, b) => (b.priority ?? 0) - (a.priority ?? 0),
      );
    }
    for (const bucket of this.ports)
      bucket.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
  }
  private registerCpuRead(
    table: (CpuRead | undefined)[],
    claim: CpuReadClaim,
  ): void {
    const read = claim.read;
    for (let page = claim.firstPage; page <= claim.lastPage; page++) {
      const previous = table[page];
      // A paging observer registered first can change the source for this same fetch.
      table[page] = previous
        ? (address, opcode, cpu) =>
            previous(address, opcode, cpu) ?? read(address, opcode, cpu)
        : read;
    }
  }
  // A CPU-only claim can supply a final byte while removing its ROM overlay.
  // Keep that reply driven until RD ends, without replaying the claim.
  private cpuReadReply?: number;
  readCpuMemory(address: number, opcode: boolean, cpu: Z80Cpu): number {
    const read = (opcode ? this.opcodeReads : this.dataReads)[address >>> 8];
    this.cpuReadReply = read?.(address, opcode, cpu);
    return this.readCpuLevel(address);
  }
  readCpuLevel(address: number): number {
    if (this.cpuReadReply !== undefined) return this.cpuReadReply & 255;
    const page = address >>> 8;
    const direct = this.directCpuMemory[page];
    return direct
      ? direct(address) & 255
      : this.readInterceptedMemory(address, page, true);
  }
  /** The NMI return PC is on the bus, but no opcode executes here. */
  readDiscardedM1(address: number): number {
    this.cpuReadReply = this.readMemory(address);
    return this.cpuReadReply;
  }
  readMemory(address: number): number {
    const page = address >>> 8;
    const direct = this.directMemory[page];
    if (direct) return direct.read(address) & 255;
    return this.readInterceptedMemory(address, page);
  }
  private readInterceptedMemory(
    address: number,
    page: number,
    cpu = false,
  ): number {
    const interceptors = this.interceptors[page];
    if (interceptors) {
      for (const interceptor of interceptors) {
        if (address < interceptor.start || address > interceptor.end) continue;
        const value = interceptor.read?.(address);
        if (value !== undefined) return value & 255;
      }
    }
    for (const m of this.memoryPages[page])
      if (address >= m.start && address <= m.end)
        return (cpu && m.readCpu ? m.readCpu(address) : m.read(address)) & 255;
    return 255;
  }
  writeMemory(address: number, value: number): void {
    const page = address >>> 8;
    value &= 255;
    const direct = this.directMemory[page];
    if (direct) {
      direct.write(address, value);
      return;
    }
    this.writeInterceptedMemory(address, value, page);
  }
  private writeInterceptedMemory(
    address: number,
    value: number,
    page: number,
  ): void {
    const interceptors = this.interceptors[page];
    if (interceptors) {
      for (const interceptor of interceptors) {
        if (address < interceptor.start || address > interceptor.end) continue;
        if (interceptor.write?.(address, value)) return;
      }
    }
    for (const m of this.memoryPages[page])
      if (address >= m.start && address <= m.end) {
        m.write(address, value & 255);
        return;
      }
  }
  acknowledgeInterrupt(): void {
    for (const observe of this.interruptObservers) observe();
  }
  readCpuIo(address: number): number {
    const observers = this.ioReadObservers[address & 255];
    if (observers) for (const observer of observers) observer.observe(address);
    return this.readIo(address);
  }
  readIo(address: number): number {
    let data = 255;
    let cutoff = -Infinity;
    for (const p of this.ports[address & 255]) {
      const priority = p.priority ?? 0;
      if (priority < cutoff) break;
      if (
        ((address >>> 8) & (p.highMask ?? 0)) !== (p.highValue ?? 0) ||
        (p.selected && !p.selected(address))
      )
        continue;
      if (p.read) {
        const mask = p.readMask ?? 255;
        data = (data & ~mask) | (p.read(address) & mask);
      }
      if (p.blockLower) cutoff = priority;
    }
    return data;
  }
  writeIo(address: number, value: number): void {
    let cutoff = -Infinity;
    for (const p of this.ports[address & 255]) {
      const priority = p.priority ?? 0;
      if (priority < cutoff) break;
      if (
        ((address >>> 8) & (p.highMask ?? 0)) !== (p.highValue ?? 0) ||
        (p.selected && !p.selected(address))
      )
        continue;
      p.write?.(address, value & 255);
      if (p.blockLower) cutoff = priority;
    }
  }
}
