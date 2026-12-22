import type { SoundSettings } from "../audio/mixer";
import type { DiskDrive, DiskMetadata, DiskState } from "../devices/betaDisk";
import type { KempstonInput } from "../devices/kempston";
import type { SpectrumKey } from "../devices/keyboard";
import type { MemoryMapping } from "../devices/memory";
import type { BorderSampleOffset, VideoPreset } from "../devices/videoPresets";
import type { Snapshot } from "../files/snapshot";
import type { TapeState } from "../files/tape";
import type { MachineModel } from "../machine/config";

export type KeyboardCommand =
  | { action: "press"; source: string; keys: readonly SpectrumKey[] }
  | { action: "extended"; source: string; key: SpectrumKey; shifted: boolean }
  | { action: "release"; source: string }
  | { action: "releaseAll" }
  | { action: "caps"; value: boolean }
  | { action: "capsActive"; value: boolean }
  | { action: "capsToggle" };
export type Command =
  | { type: "kempston"; input: KempstonInput }
  | { type: "sound"; settings: SoundSettings; sampleRate: number }
  | {
      type: "init";
      model?: MachineModel;
      rom: Uint8Array;
      mode48k?: boolean;
      rtcEnabled?: boolean;
      preset: VideoPreset;
      borderSampleOffset?: BorderSampleOffset;
      lateInt?: boolean;
      turbo: boolean;
      /** Transfer completed capture planes for main-thread RGBA expansion. */
      rawFrames?: boolean;
    }
  | { type: "run"; value: boolean }
  | { type: "step"; pixels?: number }
  | { type: "video"; preset: VideoPreset }
  | { type: "borderSampleOffset"; value: BorderSampleOffset }
  | {
      type:
        | "border"
        | "technicalFields"
        | "lateInt"
        | "extendedMode"
        | "turbo"
        | "mode48k"
        | "rtcEnabled"
        | "reset"
        | "freeRun"
        | "visible"
        | "audio";
      value: boolean;
    }
  | { type: "keyboard"; input: KeyboardCommand }
  | { type: "tape"; bytes: Uint8Array; name: string }
  | { type: "tapeMount"; bytes: Uint8Array; name: string }
  | { type: "tapeSeek"; index: number }
  | { type: "tapeRun"; index: number }
  | { type: "tapeEject" }
  | { type: "dosRom"; bytes: Uint8Array | null }
  | { type: "snapshotTake" }
  | { type: "snapshotRun"; image: Snapshot }
  | { type: "diskMagic" }
  | { type: "diskCreate"; drive: DiskDrive }
  | {
      type: "diskMount";
      bytes: Uint8Array;
      id: string;
      name: string;
      autoRun: boolean;
      dirty?: boolean;
      metadata?: DiskMetadata;
      drive?: DiskDrive;
    }
  | { type: "diskRun"; index: number; drive?: DiskDrive }
  | { type: "diskEject"; drive?: DiskDrive }
  | { type: "diskExport"; saved: boolean; drive?: DiskDrive }
  | { type: "inspect"; address: number; length: number };
export type Request = { id: number; epoch: number; command: Command };
export type ToWorker =
  | Request
  | {
      recycle: "frame" | "audio";
      presented?: boolean;
      bytes: Uint8Array | Uint8ClampedArray | Float32Array;
    };
/** Catalogs are sent once per replacement. All other fields are live. */
export type DriveUpdate = Omit<DiskState, "catalog"> & {
  catalog?: DiskState["catalog"];
};
export interface MachineState {
  mouseAccessed?: boolean;
  disks: readonly [DriveUpdate, DriveUpdate];
  running?: boolean;
  frameCount: number;
  framePosition: number;
  /** Current epoch has requested a preset but the old raster is still active. */
  videoPresetPending?: boolean;
  /** Slots since the previous emitted snapshot, including obsolete epochs. */
  tickDelta: number;
  counters: number[];
  pc: number;
  cpu7: boolean;
  extendedMode?: boolean;
  showTechnicalFields: boolean;
  cpuLoad: number | null;
  contentionTStates: number | null;
  active48kMode: boolean;
  memoryMapping: MemoryMapping;
  tape: string;
  tapeState?: Omit<TapeState, "catalog"> & { catalog?: TapeState["catalog"] };
  keys: SpectrumKey[];
  romCapsLock: boolean | undefined;
  fps: number | null;
}
export type FromWorker =
  | { type: "state"; epoch: number; state: MachineState }
  /** A complete compact capture. State and permission to present follow separately. */
  | {
      type: "prepare";
      epoch: number;
      frameCount: number;
      bytes: Uint8ClampedArray;
    }
  | { type: "present"; epoch: number; state: MachineState }
  | {
      type: "frame";
      /** A paused command can deliver its acknowledgment with the frame. */
      id?: number;
      epoch: number;
      bytes: Uint8ClampedArray;
      /** bytes holds packed capture planes when true; otherwise RGBA. */
      raw?: boolean;
      /** Variable-length active planes/events rather than the legacy layout. */
      compact?: boolean;
      state: MachineState;
    }
  | {
      type: "audio";
      epoch: number;
      bytes: Float32Array;
      length: number;
      sampleRate: number;
    }
  | {
      type: "reply";
      epoch: number;
      id: number;
      state?: MachineState;
      memory?: Uint8Array;
      image?: Snapshot;
      error?: string;
    }
  | { type: "error"; error: string };
