import {
  createTrd,
  type TrdFile,
  type TrdGeometry,
  trdBasic,
  trdCatalog,
  trdGeometry,
} from "../files/trd";
import type { Device, IoClaim } from "../machine/devices";
import { type BankedMemory, ExtensionRom } from "./memory";
import { NmiController, type NmiTarget } from "./nmi";

export type DiskDrive = 0 | 1;

const SECTORS_PER_SIDE = 16;
const SECTOR_BYTES = 256;
// At 250 kbit/s a byte takes 32 µs, or 224 slots of the 7 MHz machine clock.
const DISK_BYTE_TICKS = 224;

/** Preserve the physical layout and unsaved writes across a machine change. */
export interface DiskMetadata {
  geometryType?: number;
  writtenSectors?: Uint8Array;
}

type DiskFile = TrdFile & { modified?: boolean };

interface DriveMedia extends DiskMetadata {
  bytes?: Uint8Array;
  geometry: TrdGeometry;
  fileId: string;
  name: string;
  dirty: boolean;
  catalog: DiskFile[];
}

export interface DiskState extends DiskMetadata {
  id: string;
  name: string;
  dirty: boolean;
  catalog: DiskFile[];
  romRequired: boolean;
  dosEnabled: boolean;
}
/** Functional sector controller: immediate seeks and demand-driven transfers. */
export class BetaDisk implements Device, NmiTarget {
  readonly id = "beta-disk";
  readonly io: IoClaim[];
  private readonly pageOnFetch = (address: number) => {
    this.opcodeFetch(address);
    return undefined;
  };
  readonly cpuReads = [
    {
      firstPage: 0x3d,
      lastPage: 0x3d,
      opcodeOnly: true,
      read: this.pageOnFetch,
    },
    {
      firstPage: 0x40,
      lastPage: 0xff,
      opcodeOnly: true,
      read: this.pageOnFetch,
    },
  ];
  private readonly media: [DriveMedia, DriveMedia] = [
    this.emptyMedia(),
    this.emptyMedia(),
  ];
  private readonly heads = [0, 0, 0, 0];
  private emptyMedia(): DriveMedia {
    return {
      geometry: { tracks: 80, sides: 2 },
      fileId: "",
      name: "",
      dirty: false,
      catalog: [],
    };
  }
  private get selected(): DriveMedia | undefined {
    return this.media[this.drive as DiskDrive];
  }
  get bytes(): Uint8Array | undefined {
    return this.selected?.bytes;
  }
  set bytes(bytes: Uint8Array | undefined) {
    if (!this.selected) throw new Error("Unsupported disk drive.");
    this.selected.bytes = bytes;
  }
  get geometry(): TrdGeometry {
    return this.selected?.geometry ?? { tracks: 80, sides: 2 };
  }
  get fileId(): string {
    return this.selected?.fileId ?? "";
  }
  get name(): string {
    return this.selected?.name ?? "";
  }
  get dirty(): boolean {
    return this.selected?.dirty ?? false;
  }
  romRequired = false;
  get magicPending() {
    return this.nmi.owns(this);
  }
  private dosActive = false;
  get dosEnabled(): boolean {
    return this.dosActive;
  }
  set dosEnabled(active: boolean) {
    if (this.dosActive === active) return;
    this.dosActive = active;
    this.paging?.selectGuestRom(
      active && this.rom ? ExtensionRom.Disk : undefined,
    );
    this.dosChanged?.(active);
  }
  /** Apply the Beta interface's paging rules before resolving the M1 byte. */
  opcodeFetch(address: number): void {
    if (this.dosActive) {
      if (address >= 0x4000) this.dosEnabled = false;
    } else if (
      address >>> 8 === 0x3d &&
      (!this.paging?.expanded || this.paging.romIndex === 1)
    ) {
      this.dosEnabled = true;
    }
  }
  pressMagic(): void {
    if (!this.rom || !this.nmi.request(this)) return;
    if (!this.media[0].bytes) this.createDisk(0);
  }
  onNmiVector(selected: boolean): void {
    if (selected) this.dosEnabled = true;
  }
  rom?: number[];
  track = 0;
  sector = 1;
  data = 0;
  private systemValue = 0x14;
  get system(): number {
    return this.systemValue;
  }
  set system(value: number) {
    if (this.buffer && (value ^ this.systemValue) & 0x13) this.finish(4);
    this.systemValue = value & 255;
  }
  get head(): number {
    return this.heads[this.drive];
  }
  set head(value: number) {
    this.heads[this.drive] = value;
  }
  selectDrive(drive: number): void {
    this.system = (this.system & ~3) | (drive & 3);
  }
  status = 0;
  intrq = false;
  private type1 = true;
  private direction = 1;
  private buffer?: Uint8Array;
  private position = 0;
  private writeOffset = -1;
  private multi = false;
  private sectorReadDeadline = Infinity;
  get image(): Uint8Array {
    if (!this.bytes) throw new Error("No disk mounted.");
    return this.bytes;
  }
  get drive() {
    return this.system & 3;
  }
  get side() {
    return this.system & 16 ? 0 : 1;
  }
  get ready() {
    return this.drive < 2 && !!this.bytes;
  }
  constructor(
    private readonly ticks: () => number = () => 0,
    private readonly paging?: Pick<
      BankedMemory,
      "expanded" | "romIndex" | "selectGuestRom" | "registerRom"
    >,
    private readonly dosChanged?: (active: boolean) => void,
    private readonly nmi = new NmiController(),
  ) {
    this.io = [0x1f, 0x3f, 0x5f, 0x7f, 0xff].map((lowValue) => ({
      lowMask: 255,
      lowValue,
      priority: 100,
      blockLower: true,
      selected: () => this.dosEnabled,
      read: () => this.read(lowValue),
      write: (_a, v) => this.write(lowValue, v),
    }));
  }
  private catalog(bytes: Uint8Array, written?: Uint8Array): DiskFile[] {
    return trdCatalog(bytes).map((file: DiskFile) => {
      // Use the current allocation, even when data was written before its directory entry.
      const first = file.offset / SECTOR_BYTES;
      if (
        first >= SECTORS_PER_SIDE &&
        written?.subarray(first, first + file.sectors).includes(1)
      )
        file.modified = true;
      if (file.ext !== "B") return file;
      try {
        trdBasic(bytes, file);
        return file;
      } catch (error) {
        return {
          ...file,
          warning:
            error instanceof Error ? error.message : "Invalid BASIC metadata",
        };
      }
    });
  }
  get state(): DiskState {
    return this.stateFor(this.drive as DiskDrive);
  }
  get states(): [DiskState, DiskState] {
    return [this.stateFor(0), this.stateFor(1)];
  }
  stateFor(drive: DiskDrive): DiskState {
    const media = this.media[drive];
    return {
      geometryType: media?.geometryType,
      writtenSectors: media?.writtenSectors,
      id: media?.fileId ?? "",
      name: media?.name ?? "",
      dirty: media?.dirty ?? false,
      catalog: media?.catalog ?? [],
      romRequired: this.romRequired,
      dosEnabled: this.dosEnabled,
    };
  }
  imageFor(drive: DiskDrive): Uint8Array {
    const bytes = this.media[drive]?.bytes;
    if (!bytes) throw new Error("No disk mounted.");
    return bytes;
  }
  exportImage(saved = true, drive: DiskDrive = 0): Uint8Array {
    const bytes = this.imageFor(drive).slice();
    if (saved) this.setDirty(drive, false);
    return bytes;
  }
  setDirty(drive: DiskDrive, dirty: boolean): void {
    const media = this.media[drive];
    media.dirty = dirty;
    if (!dirty && media.writtenSectors) {
      media.writtenSectors = undefined;
      media.catalog = media.bytes ? this.catalog(media.bytes) : [];
    }
  }
  createDisk(drive: DiskDrive): void {
    const letter = drive === 0 ? "a" : "b";
    this.mount(createTrd(), `blank:${letter}`, `blank-${letter}.trd`, drive);
  }
  mount(
    bytes: Uint8Array,
    id: string,
    name: string,
    drive: DiskDrive = 0,
    { geometryType = bytes[0x8e3], writtenSectors }: DiskMetadata = {},
  ) {
    const geometry = trdGeometry(bytes, geometryType);
    const media = this.media[drive];
    if (!media) throw new Error("Unsupported disk drive.");
    if (drive === this.drive && this.buffer) this.finish(4);
    media.bytes = bytes.slice();
    media.geometry = geometry;
    media.geometryType = geometryType;
    media.fileId = id;
    media.name = name;
    media.dirty = !!writtenSectors;
    media.writtenSectors = writtenSectors?.slice();
    media.catalog = this.catalog(bytes, media.writtenSectors);
  }
  eject(drive: DiskDrive = 0) {
    const media = this.media[drive];
    if (!media) throw new Error("Unsupported disk drive.");
    if (drive === this.drive && this.buffer) this.finish(4);
    this.media[drive] = this.emptyMedia();
  }
  reset() {
    this.nmi.cancel(this);
    this.dosEnabled = false;
    this.resetController();
  }
  private resetController() {
    this.romRequired = false;
    this.system = 0x14;
    this.track = 0;
    this.heads.fill(0);
    this.sector = 1;
    this.data = this.status = 0;
    this.intrq = false;
    this.buffer = undefined;
    this.multi = false;
    this.writeOffset = -1;
    this.sectorReadDeadline = Infinity;
  }
  setRom(bytes: Uint8Array | null) {
    if (bytes !== null && bytes.length !== 16384)
      throw new Error("TR-DOS ROM must be exactly 16 KiB.");
    this.rom = bytes === null ? undefined : Array.from(bytes);
    if (bytes === null) this.nmi.cancel(this);
    else this.romRequired = false;
    this.paging?.registerRom(ExtensionRom.Disk, this.rom);
    if (this.dosActive)
      this.paging?.selectGuestRom(this.rom ? ExtensionRom.Disk : undefined);
  }
  changed(offset = 0, length = 0) {
    const media = this.selected;
    if (!media?.bytes) return;
    media.dirty = true;
    if (length) {
      const { tracks, sides } = media.geometry;
      media.writtenSectors ??= new Uint8Array(
        tracks * sides * SECTORS_PER_SIDE,
      );
      media.writtenSectors.fill(
        1,
        offset / SECTOR_BYTES,
        (offset + length) / SECTOR_BYTES,
      );
    }
    media.catalog = this.catalog(media.bytes, media.writtenSectors);
  }
  private finish(error = 0) {
    this.status = error;
    this.intrq = true;
    this.buffer = undefined;
    this.writeOffset = -1;
    this.sectorReadDeadline = Infinity;
  }
  private transfer(write: boolean) {
    if (!this.ready) {
      this.finish(0x80);
      return;
    }
    if (
      this.track !== this.head ||
      this.head >= this.geometry.tracks ||
      this.side >= this.geometry.sides ||
      this.sector < 1 ||
      this.sector > SECTORS_PER_SIDE
    ) {
      this.finish(0x10);
      return;
    }
    const offset =
      ((this.head * this.geometry.sides + this.side) * SECTORS_PER_SIDE +
        this.sector -
        1) *
      SECTOR_BYTES;
    this.buffer = new Uint8Array(SECTOR_BYTES);
    if (!write)
      this.buffer.set(this.image.subarray(offset, offset + SECTOR_BYTES));
    this.writeOffset = write ? offset : -1;
    this.position = 0;
    this.status = 3;
    if (!write) this.scheduleSectorReadCompletion();
  }
  private scheduleSectorReadCompletion() {
    const followingSectors = this.multi ? SECTORS_PER_SIDE - this.sector : 0;
    const remaining = (followingSectors + 1) * SECTOR_BYTES - this.position;
    this.sectorReadDeadline = this.ticks() + remaining * DISK_BYTE_TICKS;
  }
  private expireSectorRead() {
    if (
      this.sectorReadDeadline === Infinity ||
      this.ticks() < this.sectorReadDeadline
    )
      return;
    // Byte delivery is demand-driven, but the disk keeps turning when the
    // guest waits for INTRQ without reading the requested data.
    if (this.multi) this.sector = SECTORS_PER_SIDE + 1;
    this.finish(4); // Lost Data
  }
  read(port: number): number {
    this.expireSectorRead();
    switch (port) {
      case 0x1f: {
        const value =
          (this.ready ? this.status : 0x80) |
          (this.type1 && this.head === 0 ? 4 : 0) |
          (this.type1 && this.ready ? 0x20 : 0) |
          (this.type1 && this.ready && this.ticks() % 1400000 < 28000 ? 2 : 0);
        this.intrq = false;
        return value;
      }
      case 0x3f:
        return this.track;
      case 0x5f:
        return this.sector;
      case 0xff:
        return (this.intrq ? 128 : 0) | (this.buffer ? 64 : 0);
      case 0x7f:
        if (this.buffer && this.writeOffset < 0) {
          this.data = this.buffer[this.position++];
          if (this.position === this.buffer.length) this.nextByte(false);
          else if (this.sectorReadDeadline !== Infinity)
            this.scheduleSectorReadCompletion();
        }
        return this.data;
    }
    return 255;
  }
  private nextByte(write: boolean) {
    if (!this.buffer || this.position < this.buffer.length) return;
    if (write) {
      const end = this.writeOffset + this.buffer.length;
      if (end > this.image.length) {
        const expanded = new Uint8Array(end);
        expanded.set(this.image);
        this.bytes = expanded;
      }
      this.image.set(this.buffer, this.writeOffset);
      this.changed(this.writeOffset, this.buffer.length);
    }
    if (this.multi && ++this.sector <= SECTORS_PER_SIDE) this.transfer(write);
    else this.finish();
  }
  write(port: number, value: number) {
    this.expireSectorRead();
    switch (port) {
      case 0x3f:
        this.track = value;
        return;
      case 0x5f:
        this.sector = value;
        return;
      case 0x7f:
        this.data = value;
        if (this.buffer && this.writeOffset >= 0) {
          this.buffer[this.position++] = value;
          this.nextByte(true);
        }
        return;
      case 0xff:
        if (!(value & 4)) this.resetController();
        else if (this.buffer && (value ^ this.system) & 0x13) this.finish(4);
        this.system = value;
        return;
      case 0x1f:
        this.command(value);
    }
  }
  private command(value: number) {
    this.buffer = undefined;
    this.writeOffset = -1;
    this.multi = false;
    this.sectorReadDeadline = Infinity;
    this.intrq = false;
    if ((value & 0xf0) === 0xd0) {
      this.status = 0;
      this.intrq = !!(value & 8);
      return;
    }
    this.type1 = !(value & 128);
    if (!this.ready) {
      this.finish(128);
      return;
    }
    if (this.type1) {
      if ((value & 0xf0) === 0) this.track = this.head = 0;
      else if ((value & 0xf0) === 0x10) this.track = this.head = this.data;
      else {
        if ((value & 0xe0) === 0x40) this.direction = 1;
        if ((value & 0xe0) === 0x60) this.direction = -1;
        this.head = Math.max(
          0,
          Math.min(this.geometry.tracks - 1, this.head + this.direction),
        );
        if (value & 0x10) this.track = this.head;
      }
      this.finish(this.head >= this.geometry.tracks ? 0x10 : 0);
      return;
    }
    if ((value & 0xc0) === 0x80) {
      this.multi = !!(value & 16);
      this.transfer(!!(value & 32));
      return;
    }
    if ((value & 0xf0) === 0xc0) {
      this.buffer = new Uint8Array([
        this.head,
        this.side,
        this.sector,
        1,
        0,
        0,
      ]);
      this.position = 0;
      this.status = 3;
      return;
    }
    this.finish(0x10); // Raw tracks/formatting cannot be represented by TRD.
  }
}
