import type { CpuState, Z80Cpu } from "@dcorp80/z80cpu";
import type { BetaDisk, DiskDrive, DiskMetadata } from "../devices/betaDisk";
import type { BankedMemory } from "../devices/memory";
import {
  basicTape,
  dosLauncher,
  type TrdFile,
  trdBasic,
  trdBoot,
} from "../files/trd";
import type { ServiceRom } from "./serviceRom";
export const ROM_REQUIRED = "You need to provide TR-DOS ROM";

const DOS_ROM_PATCH_ADDRESS = 0x3c30;
const DOS_ROM_PATCH_BYTES = [0xdb, 0x1f, 0xc9]; // IN A,(1Fh), then RET.

export function hasDosRomPatch(bytes: Uint8Array): boolean {
  return DOS_ROM_PATCH_BYTES.every(
    (byte, i) => bytes[DOS_ROM_PATCH_ADDRESS + i] === byte,
  );
}

export function withDosRomPatch(bytes: Uint8Array): Uint8Array {
  const patched = bytes.slice();
  patched.set(DOS_ROM_PATCH_BYTES, DOS_ROM_PATCH_ADDRESS);
  return patched;
}

/** Host side of ROM-free DOS commands and disk startup. */
export class TrdosService {
  private snapshot?: CpuState;
  private prepareBasic?: TrdFile;
  private prepareDrive: DiskDrive = 0;
  constructor(
    private memory: BankedMemory,
    private disk: BetaDisk,
    private readonly startDiskTape: (bytes: Uint8Array) => void,
  ) {}
  mount(
    bytes: Uint8Array,
    id: string,
    name: string,
    autoRun = true,
    dirty = false,
    drive: DiskDrive = 0,
    metadata?: DiskMetadata,
  ): void {
    this.disk.mount(bytes, id, name, drive, metadata);
    this.disk.setDirty(drive, dirty);
    if (autoRun) {
      const boot = trdBoot(this.disk.stateFor(drive).catalog);
      if (boot) this.run(boot.index, drive);
    }
  }
  run(index: number, drive: DiskDrive = 0): void {
    const file = this.disk
      .stateFor(drive)
      .catalog.find((f) => f.index === index && f.ext === "B");
    if (!file) throw new Error("BASIC file is no longer on the disk.");
    const tape = this.disk.rom
      ? dosLauncher(file.name, drive)
      : basicTape(this.disk.imageFor(drive), file);
    this.startDiskTape(tape);
    this.disk.selectDrive(drive);
    this.prepareBasic = this.disk.rom ? undefined : file;
    this.prepareDrive = drive;
  }
  reset() {
    this.prepareBasic = undefined;
  }
  private word(a: number) {
    return this.memory.read(a) | (this.memory.read(a + 1) << 8);
  }
  private put(a: number, v: number) {
    this.memory.write(a, v);
    this.memory.write(a + 1, v >>> 8);
  }
  /** Reserve DOS workspace before 48K loading or after the 128K data return. */
  basicReady() {
    if (!this.prepareBasic) return;
    const file = this.prepareBasic;
    this.prepareBasic = undefined;
    const prog = this.word(0x5c53),
      end = this.word(0x5c65);
    if (prog >= 0x5d3b) {
      this.selectPreparedDrive();
      this.nextFile(file);
      return;
    }
    if (prog !== 0x5ccb || end < prog || end + 0x70 >= this.word(0x5cb2))
      throw new Error("BASIC workspace is not ready for disk loading.");
    const shift = 0x5d3b - prog;
    for (let p = end; p >= prog; p--)
      this.memory.write(p + shift, this.memory.read(p));
    for (const a of [
      0x5c4b, 0x5c53, 0x5c59, 0x5c5b, 0x5c5d, 0x5c61, 0x5c63, 0x5c65,
    ]) {
      const value = this.word(a);
      if (value >= prog && value <= end + 1) this.put(a, value + shift);
    }
    for (let p = prog; p < 0x5d3b; p++) this.memory.write(p, 0);
    this.memory.write(0x5d06, 9);
    this.selectPreparedDrive();
    this.nextFile(file);
  }
  private selectPreparedDrive() {
    this.disk.selectDrive(this.prepareDrive);
    this.memory.write(0x5cf6, this.prepareDrive);
    this.memory.write(0x5d19, this.prepareDrive);
    this.memory.write(0x5d16, this.disk.system);
  }
  execute(address: number, cpu: Z80Cpu, rom: ServiceRom): number {
    if (address !== 0x3d03 && address !== 0x3d13 && address !== 0x3d21)
      this.required();
    const state = cpu.snapshot(this.snapshot);
    this.snapshot = state;
    const r = state.main;
    let error = 0;
    const command = r.c;
    // Drive selection must work when the previously selected drive is empty.
    if (address === 0x3d13 && r.c === 1) {
      this.disk.selectDrive(r.a & 3);
      this.memory.write(0x5cf6, r.a & 3);
      this.memory.write(0x5d16, this.disk.system);
      if (!this.disk.ready) error = 6;
    } else if (address === 0x3d03) error = this.basicCommand();
    else if (!this.disk.ready) error = 6;
    else if (address === 0x3d21) this.initialize();
    else {
      const hl = (r.h << 8) | r.l;
      switch (r.c) {
        case 0:
          this.disk.head = this.disk.track = 0;
          break;
        case 2:
          this.disk.head = this.disk.track = Math.floor(
            r.a / this.disk.geometry.sides,
          );
          break;
        case 3:
          this.memory.write(0x5cff, r.a);
          break;
        case 4:
          this.put(0x5d00, hl);
          break;
        case 5:
        case 6: {
          if (!r.b) this.required(); // Sector-header inspection requires real ROM.
          const sector = r.d * 16 + r.e,
            offset = sector * 256,
            count = r.b * 256;
          if (
            r.e > 15 ||
            offset + count >
              this.disk.geometry.tracks * this.disk.geometry.sides * 4096 ||
            hl < 0x4000 ||
            hl + count > 65536
          ) {
            error = 5;
            break;
          }
          let image = this.disk.image;
          if (command === 5) {
            for (let i = 0; i < count; i++)
              this.memory.write(hl + i, image[offset + i] ?? 0);
          } else {
            if (offset + count > image.length) {
              const expanded = new Uint8Array(offset + count);
              expanded.set(image);
              this.disk.bytes = expanded;
              image = expanded;
            }
            for (let i = 0; i < count; i++)
              image[offset + i] = this.memory.read(hl + i);
            this.disk.changed(offset, count);
          }
          const next = sector + r.b;
          r.d = Math.floor(next / 16);
          r.e = next % 16;
          r.h = ((hl + count) >>> 8) & 255;
          r.l = (hl + count) & 255;
          r.b = 0;
          this.memory.write(0x5cf4, r.e);
          this.memory.write(0x5cf5, r.d);
          this.put(0x5d00, hl + count);
          break;
        }
        case 8:
          if (r.a >= 128) {
            error = 3;
            break;
          }
          for (let i = 0; i < 16; i++)
            this.memory.write(0x5cdd + i, this.disk.image[r.a * 16 + i]);
          this.memory.write(0x5d0f, r.a);
          break;
        case 0x0a: {
          const count = this.memory.read(0x5d06);
          if (count < 1 || count > 16) this.required();
          const file = this.disk.state.catalog.find((f) => {
            for (let i = 0; i < count; i++)
              if (
                this.disk.image[f.index * 16 + i] !==
                this.memory.read(0x5cdd + i)
              )
                return false;
            return true;
          });
          r.c = file?.index ?? 255;
          this.memory.write(0x5d0f, r.c);
          r.f = file ? 0x40 : 0;
          break;
        }
        case 0x0e: {
          // Standard descriptor load. Exotic modes/internal entry points require ROM.
          const file = this.findDescriptor();
          if (!file) {
            error = 3;
            break;
          }
          if (this.memory.read(0x5cf9) !== 0) this.required();
          if (file.ext === "B") this.loadBasic(file, false);
          else
            this.loadCode(
              file,
              r.a === 0 || r.a === 3 ? file.parameter : hl,
              r.a === 0 || r.a === 3 ? file.length : (r.d << 8) | r.e,
            );
          break;
        }
        case 0x13:
        case 0x14:
          for (let i = 0; i < 16; i++) {
            if (r.c === 0x13)
              this.memory.write(0x5cdd + i, this.memory.read((hl + i) & 65535));
            else
              this.memory.write((hl + i) & 65535, this.memory.read(0x5cdd + i));
          }
          break;
        case 0x17:
          this.disk.system |= 16;
          break;
        case 0x18:
          this.initialize();
          break;
        default:
          this.required();
      }
    }
    if (error || command !== 0x0a || address !== 0x3d13)
      this.memory.write(0x5d0f, error);
    if (error || command !== 0x0a || address !== 0x3d13) {
      r.a = error;
      r.f = error ? 1 : 0x40;
    }
    return rom.dosResult(r, state.iff1);
  }
  required(): never {
    this.disk.romRequired = true;
    throw new Error(ROM_REQUIRED);
  }
  private initialize() {
    this.memory.write(0x5d06, 9);
    this.memory.write(0x5cf6, this.disk.drive);
    this.memory.write(0x5cf8, 0);
    this.memory.write(0x5cf9, 0);
    this.memory.write(0x5d19, this.disk.drive);
    this.disk.system = 0x3c | this.disk.drive;
    this.memory.write(0x5d16, this.disk.system);
  }
  private findDescriptor() {
    return this.disk.state.catalog.find((f) => {
      for (let i = 0; i < 9; i++)
        if (this.disk.image[f.index * 16 + i] !== this.memory.read(0x5cdd + i))
          return false;
      return true;
    });
  }
  private loadCode(file: TrdFile, address: number, length: number) {
    if (
      length > file.length ||
      file.offset + length > this.disk.image.length ||
      address < 0x4000 ||
      address + length > 65536
    )
      this.required();
    for (let i = 0; i < length; i++)
      this.memory.write(address + i, this.disk.image[file.offset + i]);
    this.nextFile(file, length);
  }
  private nextFile(file: TrdFile, length = file.parameter) {
    // Packed multiloaders allocate many sectors but load only their BASIC stub.
    // DOS tracks the next sector actually read, not the end of the allocation.
    // The ROM file loader reads floor(length/256)+1 sectors, including an extra
    // sector for exact multiples. Some loaders deliberately back up that sector.
    const next = file.offset / 256 + Math.floor(length / 256) + 1;
    this.memory.write(0x5cf4, next % 16);
    this.memory.write(0x5cf5, Math.floor(next / 16));
  }
  private loadBasic(file: TrdFile, run: boolean) {
    let basic: ReturnType<typeof trdBasic>;
    try {
      basic = trdBasic(this.disk.image, file);
    } catch {
      this.required();
    }
    const prog = this.word(0x5c53);
    if (prog < 0x5d3b || prog + basic.data.length + 8 >= this.word(0x5cb2))
      this.required();
    for (let i = 0; i < basic.data.length; i++)
      this.memory.write(prog + i, basic.data[i]);
    const end = prog + basic.data.length;
    this.memory.write(end, 0x80);
    this.memory.write(end + 1, 13);
    this.put(0x5c4b, prog + basic.programLength);
    this.put(0x5c59, end + 1);
    this.put(0x5c61, end + 2);
    this.put(0x5c63, end + 2);
    this.put(0x5c65, end + 2);
    if (run || basic.line) {
      this.put(0x5c42, basic.line);
      this.memory.write(0x5c44, 0);
    }
    this.nextFile(file);
  }
  private basicCommand(): number {
    const start = this.word(0x5c5d);
    let command = "",
      ended = false;
    const tokens: Record<number, string> = {
      239: " LOAD ",
      247: " RUN ",
      175: " CODE ",
      234: " REM ",
      176: " VAL ",
    };
    for (let p = start; p < Math.min(start + 256, 65536); p++) {
      const b = this.memory.read(p);
      if (b === 13) {
        ended = true;
        break;
      }
      if (b === 14) {
        p += 5;
        continue;
      }
      command += tokens[b] ?? String.fromCharCode(b);
    }
    if (!ended) this.required();
    const selector = command.match(
      /^\s*(?::?\s*REM\s*:?)?\s*\*\s*"([A-D])"\s*$/i,
    );
    if (selector) {
      const drive = selector[1].toUpperCase().charCodeAt(0) - 65;
      this.disk.selectDrive(drive);
      this.memory.write(0x5cf6, drive);
      this.memory.write(0x5d19, drive);
      this.memory.write(0x5d16, this.disk.system);
      return this.disk.ready ? 0 : 6;
    }
    // BASIC loaders commonly use CODE VAL "25088" to avoid stored numbers.
    // Support literal decimal strings, without evaluating arbitrary expressions.
    const number = '(?:[0-9]+|VAL\\s*"\\s*[0-9]+\\s*")';
    const match = command.match(
      new RegExp(
        '^\\s*(?::?\\s*REM\\s*:?)?\\s*(LOAD|RUN)\\s*"([^"\\r]{1,10})"\\s*' +
          "(CODE(?:\\s*(" +
          number +
          ")(?:\\s*,\\s*(" +
          number +
          "))?)?)?\\s*$",
        "i",
      ),
    );
    const numericValue = (value: string) =>
      Number(value.replace(/^VAL\s*"(.*)"$/i, "$1").trim());
    if (!match) this.required();
    let name = match[2];
    const prefix = name.match(/^([A-D]):(.{1,8})$/i);
    if (prefix) {
      const drive = prefix[1].toUpperCase().charCodeAt(0) - 65;
      this.disk.selectDrive(drive);
      this.memory.write(0x5cf6, drive);
      this.memory.write(0x5d16, this.disk.system);
      name = prefix[2];
    } else {
      if (name.length > 8) this.required();
      this.disk.selectDrive(this.memory.read(0x5d19) & 3);
      this.memory.write(0x5cf6, this.disk.drive);
      this.memory.write(0x5d16, this.disk.system);
    }
    if (!this.disk.ready) return 6;
    const file = this.disk.state.catalog.find(
      (f) =>
        f.name.toLowerCase() === name.toLowerCase() &&
        f.ext === (match[3] ? "C" : "B"),
    );
    if (!file) this.required();
    if (match[3])
      this.loadCode(
        file,
        match[4] === undefined ? file.parameter : numericValue(match[4]),
        match[5] === undefined ? file.length : numericValue(match[5]),
      );
    else this.loadBasic(file, match[1].toUpperCase() === "RUN");
    return 0;
  }
}
