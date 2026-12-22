import {
  type Accessor,
  batch,
  createContext,
  createEffect,
  createRoot,
  createSignal,
  untrack,
  useContext,
} from "solid-js";
import type { AyStereo, SoundSettings, StereoSink } from "../audio/mixer";
import { SoundOutput } from "../audio/output";
import type { DiskDrive, DiskMetadata, DiskState } from "../devices/betaDisk";
import type { KempstonInput } from "../devices/kempston";
import type { KeyboardDevice } from "../devices/keyboard";
import type { MemoryMapping } from "../devices/memory";
import {
  type BorderSampleOffset,
  isBorderSampleOffset,
  PENTAGON_VIDEO_PRESET,
  VIDEO_PRESETS,
  type VideoPreset,
} from "../devices/videoPresets";
import {
  type ImportBatch,
  type LibraryFile,
  prepareImport,
} from "../files/library";
import { sclToTrd } from "../files/scl";
import {
  encodeSzx,
  parseSnapshot,
  type Snapshot,
  snapshotFile,
} from "../files/snapshot";
import type { TapeState } from "../files/tape";
import { trdBoot } from "../files/trd";
import { KempstonController } from "../input/kempstonInput";
import { isKeyboardLayout, KEYBOARD_PROFILE_ID } from "../input/keyboardLayout";
import {
  type MachineModel,
  machinePreset,
  type RasterTiming,
} from "../machine/config";
import { createMachine } from "../machine/machine";
import { loadBundledRom } from "../rom/bundledRom";
import { normalizeRomPair, replaceRomPage } from "../rom/romPair";
import { hasDosRomPatch, ROM_REQUIRED, withDosRomPatch } from "../rom/trdos";
import { createHostLoop } from "../runloop/hostLoop";
import {
  openDefaultBackend,
  ROM_SIZE,
  type RomRecord,
  type RomSlot,
  type StorageBackend,
  validateRomBytes,
} from "../storage";
import {
  applyTheme,
  loadConfig,
  sanitizeTheme,
  saveConfig,
  type Theme,
} from "../storage/config";
import { WorkerMachine } from "../worker/client";

export type { Theme } from "../storage/config";

export const MACHINE_METER_REFRESH_MS = 320;

/** The part of the machine contract the UI needs. */
export interface MachineLike {
  readonly deferredVideoConfiguration?: boolean;
  readonly mouseAccessed?: boolean;
  kempstonInput?(input: KempstonInput): void;
  readonly diskState?: DiskState;
  readonly diskStates?: readonly [DiskState, DiskState];
  setDosRom?(bytes: Uint8Array | null): void | Promise<void>;
  takeSnapshot?(): Snapshot | Promise<Snapshot>;
  runSnapshot?(image: Snapshot): void | Promise<void>;
  pressDiskMagic?(): void | Promise<void>;
  createDisk?(drive: DiskDrive): void | Promise<void>;
  mountDisk?(
    bytes: Uint8Array,
    id: string,
    name: string,
    autoRun?: boolean,
    dirty?: boolean,
    drive?: DiskDrive,
    metadata?: DiskMetadata,
  ): void | Promise<void>;
  runDisk?(index: number, drive?: DiskDrive): void | Promise<void>;
  ejectDisk?(drive?: DiskDrive): void | Promise<void>;
  exportDisk?(
    saved?: boolean,
    drive?: DiskDrive,
  ): Uint8Array | Promise<Uint8Array>;
  takeElapsedTicks(): number;
  setPcmSink?(sink?: StereoSink): void;
  configureSound?(settings: SoundSettings, sampleRate: number): void;
  readonly tape?: { readonly status: string };
  readonly tapeState?: TapeState;
  mountTape?(bytes: Uint8Array, name: string): void | Promise<void>;
  runTape?(index: number): void | Promise<void>;
  seekTape?(index: number): void | Promise<void>;
  ejectTape?(): void | Promise<void>;
  loadTape?(bytes: Uint8Array, name: string): void | Promise<void>;
  readonly presentationVersion?: number;
  dispose?(): void;
  readonly videoPreset: VideoPreset;
  readonly borderSampleOffset?: BorderSampleOffset;
  readonly timing: RasterTiming;
  readonly keyboard: KeyboardDevice;
  readonly width: number;
  readonly height: number;
  readonly cpu: {
    readonly regs?: { readonly pc?: number };
  };
  readonly counters: Float64Array;
  readonly frameCount: number;
  readonly framePosition: number;
  readonly cpu7: boolean;
  readonly extendedMode?: boolean;
  readonly showTechnicalFields?: boolean;
  readonly cpuLoad: number | null;
  readonly contentionTStates: number | null;
  readonly memoryMapping?: MemoryMapping;
  readonly active48kMode?: boolean;
  readonly hasFrame: boolean;
  set48kMode?(enabled: boolean): void;
  setExtendedMode?(enabled: boolean): void;
  setShowTechnicalFields?(enabled: boolean): void;
  setRtcEnabled?(enabled: boolean): void;
  setTurbo(enabled: boolean): void;
  setReset(pressed: boolean): void;
  setVideoPreset(preset: VideoPreset): void;
  setLateInt?(enabled: boolean): void;
  setBorderSampleOffset?(value: BorderSampleOffset): void;
  advancePixels(count: number): number;
  advanceFrame(): void;
  renderFrame(
    showBorder?: boolean,
    target?: Uint8ClampedArray,
  ): Uint8ClampedArray;
}

export interface HostLoopLike {
  start(): void;
  pause(): void;
  dispose(): void;
  isRunning(): boolean;
}

export interface RuntimeStatus {
  frames: number;
  pc: number;
  ticks: number;
  extendedMode?: boolean;
  cpuLoad: number | null;
  contentionTStates: number | null;
  memoryMapping: MemoryMapping | null;
  active48kMode: boolean;
  framePosition: number;
  hasFrame: boolean;
  width: number;
  height: number;
}

export interface StorageStatus {
  state: "loading" | "ready" | "saved" | "session-only" | "error";
  persistent: boolean;
  message: string;
}

export interface CreateStoreDeps {
  loadBundledRom?: (name?: "48.rom" | "128.rom") => Promise<RomRecord | null>;
  backend?: StorageBackend;
  machineFactory?: (options: {
    model?: MachineModel;
    rom: Uint8Array;
    cpu7?: boolean;
    mode48k?: boolean;
    rtcEnabled?: boolean;
    videoPreset?: VideoPreset;
    borderSampleOffset?: BorderSampleOffset;
    lateInt?: boolean;
  }) => MachineLike;
  hostLoopFactory?: (
    machine: MachineLike,
    options: {
      onUpdate?: () => void;
      onError?: (error: unknown) => void;
      onFps?: (fps: number | null) => void;
      freeRun?: () => boolean;
    },
  ) => HostLoopLike;
}

interface MountedSnapshot {
  image: Snapshot;
  name: string;
  source: "capture" | "file";
}

export interface Store {
  readonly kempston: KempstonController;
  readonly mouseAccessed: Accessor<boolean>;
  readonly disk: Accessor<DiskState | undefined>;
  readonly disks: Accessor<readonly [DiskState, DiskState] | undefined>;
  mountDiskFile(id: string, drive: DiskDrive): Promise<void>;
  readonly tape: Accessor<TapeState | undefined>;
  mountFile(id: string): Promise<void>;
  runTape(index: number): Promise<void>;
  seekTape(index: number): Promise<void>;
  ejectTape(): Promise<void>;
  readonly dosRom: Accessor<RomRecord | null>;
  readonly dosRomPatched: Accessor<boolean>;
  readonly dosRomStatus: Accessor<string>;
  readonly diskChangePending: Accessor<boolean>;
  readonly diskChangePendingDrive: Accessor<DiskDrive | null>;
  resolveDiskChange(choice: "download" | "discard" | "cancel"): void;
  importDosRom(file: File): Promise<void>;
  removeDosRom(): Promise<void>;
  patchDosRom(): Promise<void>;
  pressDiskMagic(): Promise<void>;
  createDisk(drive: DiskDrive): Promise<void>;
  ejectDisk(drive?: DiskDrive): Promise<void>;
  downloadDisk(drive?: DiskDrive): Promise<void>;
  runDisk(index: number, drive?: DiskDrive): Promise<void>;
  readonly keyboardColor: Accessor<"theme" | "light" | "dark">;
  setKeyboardColor(value: "theme" | "light" | "dark"): void;
  readonly muted: Accessor<boolean>;
  readonly masterVolume: Accessor<number>;
  setMuted(value: boolean): void;
  setMasterVolume(value: number): void;
  readonly soundEnabled: Accessor<boolean>;
  readonly volume: Accessor<number>;
  readonly ayEnabled: Accessor<boolean>;
  readonly ayVolume: Accessor<number>;
  readonly ayStereo: Accessor<AyStereo>;
  readonly ayMiddle: Accessor<number>;
  setAyEnabled(value: boolean): void;
  setAyVolume(value: number): void;
  setAyStereo(value: AyStereo): void;
  setAyMiddle(value: number): void;
  readonly audioStatus: Accessor<string>;
  setSoundEnabled(value: boolean): void;
  setVolume(value: number): void;
  unlockAudio(): void;
  readonly screenFocusRequest: Accessor<number>;
  readonly screenScrollRequest: Accessor<number>;
  focusScreen(): void;
  readonly keyboardFocusRequest: Accessor<number>;
  focusKeyboard(): void;
  readonly files: Accessor<LibraryFile[]>;
  readonly filesBusy: Accessor<boolean>;
  readonly filesMessage: Accessor<string>;
  readonly pendingImport: Accessor<ImportBatch | null>;
  importFiles(files: readonly File[]): Promise<void>;
  confirmImport(replaceIds: readonly string[]): Promise<void>;
  cancelImport(): void;
  deleteFile(id: string): Promise<void>;
  readonly snapshot: Accessor<MountedSnapshot | null>;
  takeSnapshot(): Promise<void>;
  runSnapshot(): Promise<void>;
  downloadSnapshot(): void;
  loadFile(id: string, legacySzx?: boolean): Promise<void>;
  readonly machine: Accessor<MachineLike | null>;
  readonly rom: Accessor<RomRecord | null>;
  readonly status: Accessor<RuntimeStatus>;
  readonly storage: Accessor<StorageStatus>;
  readonly error: Accessor<string | null>;
  readonly frameVersion: Accessor<number>;
  readonly isRunning: Accessor<boolean>;
  readonly fps: Accessor<number | null>;
  readonly machineModel: Accessor<MachineModel>;
  setMachineModel(model: string): void;
  readonly videoPreset: Accessor<VideoPreset>;
  readonly lateInt: Accessor<boolean>;
  setLateInt(enabled: boolean): void;
  readonly borderSampleOffset: Accessor<BorderSampleOffset>;
  readonly turbo: Accessor<boolean>;
  readonly mode48k: Accessor<boolean>;
  readonly rtcEnabled: Accessor<boolean>;
  readonly freeRun: Accessor<boolean>;
  readonly showTechnicalFields: Accessor<boolean>;
  readonly showBorder: Accessor<boolean>;
  readonly jumpToScreen: Accessor<boolean>;
  setJumpToScreen(enabled: boolean): void;
  readonly theme: Accessor<Theme>;
  readonly keyboardVersion: Accessor<number>;
  readonly keyboardLayout: Accessor<string>;
  setKeyboardLayout(id: string): void;
  run(): void;
  pause(): void;
  stepFrame(): void;
  coldBoot(): void;
  setVideoPreset(id: string): void;
  setBorderSampleOffset(value: BorderSampleOffset): void;
  set48kMode(enabled: boolean): void;
  setRtcEnabled(enabled: boolean): void;
  setTurbo(enabled: boolean): void;
  setFreeRun(enabled: boolean): void;
  setReset(pressed: boolean): void;
  setExtendedMode(enabled: boolean): void;
  setShowTechnicalFields(enabled: boolean): void;
  setShowBorder(enabled: boolean): void;
  setTheme(theme: Theme): void;
  importRom(file: File, slot?: RomSlot): Promise<void>;
  useBundled128Rom(): Promise<void>;
  useBundled48Rom(): Promise<void>;
  refresh(): void;
  clearError(): void;
  dispose(): void;
}

function messageForError(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return fallback;
}

export async function createAppStore(
  deps: CreateStoreDeps = {},
): Promise<Store> {
  const backend = deps.backend ?? openDefaultBackend();
  const config = loadConfig();
  const savedPreset =
    VIDEO_PRESETS.find((p) => p.id === config.videoPreset) ??
    PENTAGON_VIDEO_PRESET;
  const initialVideoPreset = machinePreset(config.machineModel, savedPreset);
  const readBundledRom = async (name: "48.rom" | "128.rom") => {
    const record = await (deps.loadBundledRom ?? loadBundledRom)(name);
    if (!record) throw new Error(`Bundled ${name} could not be loaded.`);
    return record;
  };
  const makeMachine =
    deps.machineFactory ??
    ((options) =>
      typeof Worker !== "undefined"
        ? new WorkerMachine(options)
        : createMachine(options));
  const makeHostLoop =
    deps.hostLoopFactory ??
    ((machine, options) =>
      machine instanceof WorkerMachine
        ? machine.createLoop(options)
        : createHostLoop(machine, options));

  let disposeRoot: (() => void) | undefined;
  let store!: Store;
  let loop: HostLoopLike | undefined;
  let hydration: Promise<void> | undefined;
  let unsubscribeKeyboard: (() => void) | undefined;

  createRoot((rootDispose) => {
    disposeRoot = rootDispose;

    const [files, setFiles] = createSignal<LibraryFile[]>([]);
    const [filesBusy, setFilesBusy] = createSignal(false);
    const [filesMessage, setFilesMessage] = createSignal(
      backend.persistent
        ? "Files persist in this browser."
        : "Session-only file storage.",
    );
    const [pendingImport, setPendingImport] = createSignal<ImportBatch | null>(
      null,
    );
    const [mouseAccessed, setMouseAccessed] = createSignal(false);
    const [disk, setDisk] = createSignal<DiskState>();
    const [disks, setDisks] = createSignal<readonly [DiskState, DiskState]>();
    const [tape, setTape] = createSignal<TapeState>();
    const [dosRom, setDosRom] = createSignal<RomRecord | null>(null);
    const dosRomPatched = () => {
      const record = dosRom();
      return record !== null && hasDosRomPatch(record.bytes);
    };
    const [dosRomStatus, setDosRomStatus] = createSignal(
      "No ROM selected · basic loading available without ROM",
    );
    const [diskChangePendingDrive, setDiskChangePendingDrive] =
      createSignal<DiskDrive | null>(null);
    const diskChangePending = () => diskChangePendingDrive() !== null;
    const driveState = (active: MachineLike | null, drive: DiskDrive) =>
      active?.diskStates?.[drive] ??
      (drive === 0 ? active?.diskState : undefined);
    let resolveDiskChange:
      | ((choice: "download" | "discard" | "cancel") => void)
      | undefined;
    const [snapshot, setSnapshot] = createSignal<MountedSnapshot | null>(null);
    const downloadFile = (bytes: Uint8Array, name: string) => {
      const url = URL.createObjectURL(
        new Blob([new Uint8Array(bytes)], { type: "application/octet-stream" }),
      );
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
    const downloadDisk = async (drive: DiskDrive = 0) => {
      const active = machine();
      const state = driveState(active, drive);
      if (!active?.exportDisk || !state?.id) return;
      const bytes = await active.exportDisk(true, drive);
      downloadFile(
        bytes,
        (state.name.split("/").pop() ?? "disk.trd").replace(
          /\.(trd|scl)$/i,
          "-modified.trd",
        ),
      );
      refresh();
    };
    let resumeDiskAction = false;
    const finishDiskAction = () => {
      refresh();
      if (resumeDiskAction && !machine()?.diskState?.romRequired) store.run();
      resumeDiskAction = false;
    };
    const allowDiskChange = async (drive: DiskDrive = 0) => {
      const active = machine();
      const wasRunning = isRunning();
      store.pause();
      if (active instanceof WorkerMachine) await active.pauseExecution();
      resumeDiskAction ||= wasRunning;
      if (active !== machine())
        throw new Error("Machine changed; please try again.");
      if (!driveState(active, drive)?.dirty) return true;
      setDiskChangePendingDrive(drive);
      const choice = await new Promise<"download" | "discard" | "cancel">(
        (resolve) => {
          resolveDiskChange = resolve;
        },
      );
      resolveDiskChange = undefined;
      setDiskChangePendingDrive(null);
      if (choice === "download") await downloadDisk(drive);
      return choice !== "cancel";
    };
    const commitImport = async (
      batch: ImportBatch,
      replaceIds: readonly string[],
    ) => {
      const existing = new Set(files().map((f) => f.id));
      const selected = batch.files.filter(
        (f) => !existing.has(f.id) || replaceIds.includes(f.id),
      );
      let autoLoad: string | undefined;
      try {
        await backend.putFiles(selected);
        setFiles(await backend.listFiles());
        const replaced = selected.filter((f) => existing.has(f.id)).length;
        setFilesMessage(
          `${selected.length - replaced} added, ${replaced} replaced, ${batch.files.length - selected.length} skipped. ${batch.messages.join("; ")}${backend.persistent ? "" : " Session-only storage."}`,
        );
        setPendingImport(null);
        if (batch.files.length === 1 && selected.length === 1)
          autoLoad = selected[0].id;
      } catch (cause) {
        setError(messageForError(cause, "Files could not be saved."));
      } finally {
        setFilesBusy(false);
      }
      if (autoLoad && machine()) await store.loadFile(autoLoad);
    };
    const [screenFocusRequest, setScreenFocusRequest] = createSignal(0);
    const [screenScrollRequest, setScreenScrollRequest] = createSignal(0);
    const [keyboardFocusRequest, setKeyboardFocusRequest] = createSignal(0);
    const [machine, setMachine] = createSignal<MachineLike | null>(null);
    const kempston = new KempstonController(machine, config.kempston, () =>
      persistConfig(),
    );
    const [rom, setRom] = createSignal<RomRecord | null>(null);
    const [status, setStatus] = createSignal<RuntimeStatus>({
      frames: 0,
      pc: 0,
      ticks: 0,
      cpuLoad: null,
      contentionTStates: null,
      memoryMapping: null,
      active48kMode: true,
      framePosition: 0,
      hasFrame: false,
      width: initialVideoPreset.width,
      height: initialVideoPreset.height,
    });
    const [storage, setStorage] = createSignal<StorageStatus>({
      state: "loading",
      persistent: backend.persistent,
      message: "Checking ROM persistence…",
    });
    const [error, setError] = createSignal<string | null>(null);
    const [frameVersion, setFrameVersion] = createSignal(0);
    const [isRunning, setIsRunning] = createSignal(false);
    const [fps, setFps] = createSignal<number | null>(null);
    const [machineModel, setMachineModelSignal] = createSignal(
      config.machineModel,
    );
    const [lvivLateInt, setLvivLateInt] = createSignal(config.lvivLateInt);
    const [videoPreset, setVideoPresetSignal] =
      createSignal(initialVideoPreset);
    const [borderSampleOffset, setBorderSampleOffsetSignal] =
      createSignal<BorderSampleOffset>(config.borderSampleOffset);
    const [mode48k, set48kModeSignal] = createSignal(config.mode48k);
    const [rtcEnabled, setRtcEnabledSignal] = createSignal(config.rtcEnabled);
    const [pentagonTurbo, setTurboSignal] = createSignal(config.turbo);
    const turbo = () => machineModel() === "pentagon" && pentagonTurbo();
    const [freeRun, setFreeRunSignal] = createSignal(config.freeRun);
    const [showTechnicalFields, setShowTechnicalFieldsSignal] = createSignal(
      config.showTechnicalFields,
    );
    const [showBorderPreference, setShowBorderPreference] = createSignal(
      config.showBorder,
    );
    const [jumpToScreen, setJumpToScreenSignal] = createSignal(
      config.jumpToScreen,
    );
    const presentRunningMedia = () => {
      if (!isRunning()) return;
      if (jumpToScreen()) setScreenScrollRequest((value) => value + 1);
      store.focusKeyboard();
    };
    const showBorder = () => !showTechnicalFields() || showBorderPreference();
    const [keyboardVersion, setKeyboardVersion] = createSignal(0);
    const [keyboardLayout, setKeyboardLayoutSignal] = createSignal(
      config.keyboardLayout,
    );
    const [theme, setThemeSignal] = createSignal<Theme>(config.theme);

    const [keyboardColor, setKeyboardColor] = createSignal(
      config.keyboardColor,
    );
    const [muted, setMuted] = createSignal(config.muted);
    const [masterVolume, setMasterVolume] = createSignal(config.masterVolume);
    const [soundEnabled, setSoundEnabled] = createSignal(config.soundEnabled);
    const [volume, setVolume] = createSignal(config.volume);
    const [ayEnabled, setAyEnabled] = createSignal(config.ayEnabled);
    const [ayVolume, setAyVolume] = createSignal(config.ayVolume);
    const [ayStereo, setAyStereo] = createSignal<AyStereo>(config.ayStereo);
    const [ayMiddle, setAyMiddle] = createSignal(config.ayMiddle);
    const [sampleRate, setSampleRate] = createSignal(48000);
    const [audioStatus, setAudioStatus] = createSignal(
      "Click or press a key to enable audio",
    );
    const audio = new SoundOutput(setAudioStatus, setSampleRate);
    createEffect(() => {
      audio.setMasterVolume(muted() ? 0 : masterVolume());
    });
    createEffect(() => {
      audio.setPlaying(
        (soundEnabled() || ayEnabled()) && isRunning() && !freeRun(),
      );
      const active = machine();
      active?.configureSound?.(
        {
          beeperEnabled: soundEnabled(),
          beeperVolume: volume(),
          ayEnabled: ayEnabled(),
          ayVolume: ayVolume(),
          ayStereo: ayStereo(),
          ayMiddle: ayMiddle(),
        },
        sampleRate(),
      );
      if (active instanceof WorkerMachine) {
        active.setAudioEnabled(
          (soundEnabled() || ayEnabled()) && isRunning() && !freeRun(),
        );
        active.setFreeRun(freeRun());
        active.setShowBorder(showBorder());
      }
    });

    const persistConfig = () => {
      try {
        saveConfig({
          version: 1,
          kempston: kempston.settings(),
          keyboardColor: keyboardColor(),
          muted: muted(),
          masterVolume: masterVolume(),
          soundEnabled: soundEnabled(),
          volume: volume(),
          ayEnabled: ayEnabled(),
          ayVolume: ayVolume(),
          ayStereo: ayStereo(),
          ayMiddle: ayMiddle(),
          machineModel: machineModel(),
          lvivLateInt: lvivLateInt(),
          videoPreset: videoPreset().id,
          borderSampleOffset: borderSampleOffset(),
          turbo: pentagonTurbo(),
          mode48k: mode48k(),
          rtcEnabled: rtcEnabled(),
          freeRun: freeRun(),
          showTechnicalFields: showTechnicalFields(),
          showBorder: showBorderPreference(),
          jumpToScreen: jumpToScreen(),
          theme: theme(),
          keyboardLayout: keyboardLayout(),
          keyboardProfile: KEYBOARD_PROFILE_ID,
        });
      } catch {
        setError(
          "Configuration could not be saved. Changes apply for this session only.",
        );
      }
    };

    let presentedMachine: MachineLike | null = null;
    let presentedPreset: VideoPreset | undefined;
    let presentedFrame = -1;
    let presentedHasFrame = false;
    const refreshPresentation = (active: MachineLike | null) => {
      const frame = active?.presentationVersion ?? active?.frameCount ?? -1;
      const hasFrame = active?.hasFrame ?? false;
      const preset = active?.videoPreset;
      if (
        active === presentedMachine &&
        frame === presentedFrame &&
        hasFrame === presentedHasFrame &&
        preset === presentedPreset
      )
        return;
      presentedMachine = active;
      presentedFrame = frame;
      presentedHasFrame = hasFrame;
      presentedPreset = preset;
      setFrameVersion((version) => version + 1);
    };

    let tickMachine: MachineLike | null = null;
    let elapsedTicks = 0;
    let lastMeterUpdate = -Infinity;
    let romRequired = false;
    const refresh = () => {
      const active = machine();
      setMouseAccessed(active?.mouseAccessed ?? false);
      setTape(active?.tapeState);
      setDisks(active?.diskStates);
      const replaced = active !== tickMachine;
      if (replaced) {
        tickMachine = active;
        elapsedTicks = 0;
        romRequired = false;
      }
      if (!active) {
        setStatus({
          frames: 0,
          pc: 0,
          ticks: 0,
          cpuLoad: null,
          contentionTStates: null,
          memoryMapping: null,
          active48kMode: true,
          framePosition: 0,
          hasFrame: false,
          width: videoPreset().width,
          height: videoPreset().height,
        });
        refreshPresentation(null);
        return;
      }
      const needsRom = active.diskState?.romRequired ?? false;
      if (needsRom && !romRequired) setError(ROM_REQUIRED);
      else if (!needsRom && romRequired && untrack(error) === ROM_REQUIRED)
        setError(null);
      romRequired = needsRom;
      setDisk(active.diskState);
      elapsedTicks += active.takeElapsedTicks();
      const running = loop?.isRunning() ?? false;
      const now = performance.now();
      const previous = untrack(status);
      const active48kMode =
        active.active48kMode ?? rom()?.bytes.length !== 32768;
      // Reporting is throttled; execution accounting and video presentation are not.
      // A stopped machine always publishes exact values, including pause replies.
      if (
        !running ||
        replaced ||
        previous.active48kMode !== active48kMode ||
        now - lastMeterUpdate >= MACHINE_METER_REFRESH_MS ||
        previous.hasFrame !== active.hasFrame ||
        previous.width !== active.width ||
        previous.height !== active.height
      ) {
        lastMeterUpdate = now;
        setStatus({
          frames: Math.max(0, Math.floor(active.frameCount)),
          pc: Math.max(0, Math.floor(active.cpu.regs?.pc ?? 0)) & 0xffff,
          ticks: elapsedTicks,
          extendedMode: active.extendedMode,
          cpuLoad: active.cpuLoad,
          contentionTStates: active.contentionTStates,
          memoryMapping: active.memoryMapping ?? null,
          active48kMode,
          framePosition: Math.max(0, Math.floor(active.framePosition)),
          hasFrame: active.hasFrame,
          width: active.width,
          height: active.height,
        });
      }
      refreshPresentation(active);
      setIsRunning(running);
    };

    const stopLoop = () => {
      audio.setPlaying(false);
      loop?.pause();
      loop?.dispose();
      loop = undefined;
      setIsRunning(false);
      setFps(null);
    };

    const selectBoard = (model: MachineModel) => {
      batch(() => {
        setMachineModelSignal(model);
        setVideoPresetSignal(machinePreset(model));
        persistConfig();
      });
    };

    let disposed = false;
    let replacing = false;
    // Keep the old machine and its dirty media available until every
    // asynchronous part of the replacement has succeeded.
    const activateRom = async (
      record: RomRecord,
      model = machineModel(),
    ): Promise<boolean> => {
      const active = machine();
      const switching = model !== machineModel();
      let resume = isRunning();
      const alreadyBusy = filesBusy();
      let next: MachineLike | undefined;
      replacing = true;
      setFilesBusy(true);
      setError(null);
      try {
        // pauseExecution clears the running flag synchronously, so the
        // host adapter won't enqueue a second pause while we await its reply.
        const stopped =
          active instanceof WorkerMachine ? active.pauseExecution() : undefined;
        if (active) store.pause();
        if (stopped) await stopped;
        if (disposed) return false;
        const selected = normalizeRomPair(record);
        next = makeMachine({
          rom: new Uint8Array(selected.bytes),
          model,
          cpu7: model === "pentagon" && pentagonTurbo(),
          mode48k: mode48k(),
          rtcEnabled: rtcEnabled(),
          videoPreset: switching ? machinePreset(model) : videoPreset(),
          lateInt: model === "lviv" && lvivLateInt(),
          borderSampleOffset: borderSampleOffset(),
        });
        if (next instanceof WorkerMachine) await next.ready;
        const selectedDos = dosRom();
        if (selectedDos) {
          const loaded = next.setDosRom?.(selectedDos.bytes);
          if (loaded) await loaded;
        }
        for (const drive of [0, 1] as const) {
          const state = driveState(active, drive);
          if (!state?.id) continue;
          if (!active?.exportDisk || !next.mountDisk)
            throw new Error("Cannot transfer mounted disks.");
          const bytes = await active.exportDisk(false, drive);
          await next.mountDisk(
            bytes,
            state.id,
            state.name,
            false,
            state.dirty,
            drive,
            {
              geometryType: state.geometryType,
              writtenSectors: state.writtenSectors,
            },
          );
        }
        if (disposed || active !== machine()) return false;
        next.setShowTechnicalFields?.(showTechnicalFields());
        const nextLoop = makeHostLoop(next, {
          onUpdate: refresh,
          onFps: setFps,
          freeRun,
          onError: (cause) => {
            setError(
              messageForError(cause, "The host loop stopped unexpectedly."),
            );
            if (cause instanceof Error && cause.message === ROM_REQUIRED) {
              loop?.pause();
              setIsRunning(false);
            } else stopLoop();
            refresh();
          },
        });
        stopLoop();
        loop = nextLoop;
        setRom({ ...selected, updatedAt: Date.now() });
        unsubscribeKeyboard?.();
        const previousKeyboard = active?.keyboard;
        if (previousKeyboard?.hostCapsLock !== undefined) {
          next.keyboard.observeHostCapsLock(previousKeyboard.hostCapsLock);
          next.keyboard.capsSyncActive = previousKeyboard.capsSyncActive;
        }
        kempston.reset();
        previousKeyboard?.releaseAll();
        active?.setPcmSink?.();
        audio.reset();
        next.setPcmSink?.((samples, frames, rate) =>
          audio.consume(samples, frames, rate),
        );
        const installed = next;
        batch(() => {
          setMachine(installed);
          if (switching) selectBoard(model);
        });
        kempston.install();
        unsubscribeKeyboard = next.keyboard.subscribe(() =>
          setKeyboardVersion((v) => v + 1),
        );
        setKeyboardVersion((v) => v + 1);
        active?.dispose?.();
        refresh();
        // A successful board switch always waits for Run at cold slot zero.
        if (switching) resume = false;
        return true;
      } catch (cause) {
        setError(messageForError(cause, "The machine could not be created."));
        return false;
      } finally {
        if (next !== machine()) next?.dispose?.();
        replacing = false;
        setFilesBusy(alreadyBusy);
        if (!disposed && resume) store.run();
      }
    };

    const persistRom = async (record: RomRecord): Promise<void> => {
      try {
        await backend.saveRom(record);
        if (backend.persistent) {
          setStorage({
            state: "saved",
            persistent: true,
            message: "ROM saved in browser storage.",
          });
        } else {
          setStorage({
            state: "session-only",
            persistent: false,
            message:
              "ROM is active in session-only mode; browser persistence is unavailable.",
          });
        }
      } catch (cause) {
        setStorage({
          state: "error",
          persistent: backend.persistent,
          message: `ROM persistence failed: ${messageForError(cause, "storage unavailable")}. The ROM remains active in session-only mode.`,
        });
        setError(messageForError(cause, "ROM persistence failed."));
      }
    };

    const installDosRom = async (record: RomRecord): Promise<void> => {
      await machine()?.setDosRom?.(record.bytes);
      setDosRom(record);
      setError(null);
      refresh();
      try {
        await backend.saveRom(record, "trdos");
        setDosRomStatus(
          backend.persistent
            ? "ROM saved in this browser"
            : "ROM loaded for this session only",
        );
      } catch {
        setDosRomStatus("ROM loaded for this session. Saving failed.");
      }
    };

    const loadRomPage = async (
      read: () => Promise<RomRecord>,
      slot: RomSlot,
      failure: string,
    ): Promise<void> => {
      if (filesBusy()) return;
      setFilesBusy(true);
      try {
        const input = await read();
        const record = replaceRomPage(rom(), input, slot);
        if (!(await activateRom(record))) return;
        store.focusScreen();
        await persistRom(record);
      } catch (cause) {
        setError(messageForError(cause, failure));
      } finally {
        setFilesBusy(false);
      }
    };

    store = {
      kempston,
      tape,
      async mountFile(id) {
        if (filesBusy()) return;
        setFilesBusy(true);
        try {
          const active = machine();
          if (!active?.mountTape)
            throw new Error(
              "Choose a supported 48K or 128K ROM before mounting a tape.",
            );
          const file = await backend.getFile(id);
          if (!file)
            throw new Error("The file is no longer in browser storage.");
          if (!/\.(tap|tzx)$/i.test(file.name))
            throw new Error("Choose a TAP or TZX tape to mount.");
          if (active !== machine())
            throw new Error("Machine changed; please mount again.");
          await active.mountTape(file.bytes, file.name);
          setError(null);
        } catch (cause) {
          setError(messageForError(cause, "Mount failed."));
        } finally {
          refresh();
          setFilesBusy(false);
        }
      },
      async runTape(index) {
        if (filesBusy()) return;
        setFilesBusy(true);
        try {
          const active = machine();
          if (!active?.runTape) throw new Error("Tape Run is unavailable.");
          await active.runTape(index);
          if (active !== machine()) return;
          audio.reset();
          setError(null);
          store.run();
          presentRunningMedia();
        } catch (cause) {
          setError(messageForError(cause, "Tape Run failed."));
        } finally {
          refresh();
          setFilesBusy(false);
        }
      },
      async seekTape(index) {
        if (filesBusy()) return;
        setFilesBusy(true);
        try {
          await machine()?.seekTape?.(index);
        } catch (cause) {
          setError(messageForError(cause, "Tape positioning failed."));
        } finally {
          refresh();
          setFilesBusy(false);
        }
      },
      async ejectTape() {
        if (filesBusy()) return;
        setFilesBusy(true);
        try {
          await machine()?.ejectTape?.();
        } catch (cause) {
          setError(messageForError(cause, "Tape eject failed."));
        } finally {
          refresh();
          setFilesBusy(false);
        }
      },
      mouseAccessed,
      disk,
      disks,
      dosRom,
      dosRomPatched,
      dosRomStatus,
      diskChangePending,
      diskChangePendingDrive,
      resolveDiskChange(choice) {
        resolveDiskChange?.(choice);
      },
      async pressDiskMagic() {
        if (filesBusy() || !dosRom()) return;
        try {
          await machine()?.pressDiskMagic?.();
          refresh();
        } catch (cause) {
          setError(messageForError(cause, "Beta Disk Magic failed."));
        }
      },
      async createDisk(drive) {
        if (filesBusy()) return;
        setFilesBusy(true);
        try {
          const active = machine();
          if (!active?.createDisk)
            throw new Error("Choose a valid ROM before creating a disk.");
          if (!(await allowDiskChange(drive))) return;
          await active.createDisk(drive);
          setError(null);
        } catch (cause) {
          setError(messageForError(cause, "Disk creation failed."));
        } finally {
          finishDiskAction();
          setFilesBusy(false);
        }
      },
      async downloadDisk(drive = 0) {
        if (filesBusy()) return;
        setFilesBusy(true);
        try {
          await downloadDisk(drive);
        } catch (cause) {
          setError(messageForError(cause, "Download failed."));
        } finally {
          setFilesBusy(false);
        }
      },
      async ejectDisk(drive = 0) {
        if (filesBusy()) return;
        setFilesBusy(true);
        try {
          if (await allowDiskChange(drive)) {
            await machine()?.ejectDisk?.(drive);
            refresh();
          }
        } catch (cause) {
          setError(messageForError(cause, "Eject failed."));
        } finally {
          finishDiskAction();
          setFilesBusy(false);
        }
      },
      async runDisk(index, drive = 0) {
        if (filesBusy()) return;
        setFilesBusy(true);
        try {
          await machine()?.runDisk?.(index, drive);
          setError(null);
          store.run();
          presentRunningMedia();
          refresh();
        } catch (cause) {
          setError(messageForError(cause, "Disk Run failed."));
        } finally {
          finishDiskAction();
          setFilesBusy(false);
        }
      },
      async importDosRom(file) {
        if (filesBusy()) return;
        setFilesBusy(true);
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          if (bytes.length !== ROM_SIZE)
            throw new Error("TR-DOS ROM must be exactly 16 KiB.");
          await installDosRom({
            name: file.name,
            bytes,
            updatedAt: Date.now(),
          });
        } catch (cause) {
          setError(messageForError(cause, "TR-DOS ROM could not be loaded."));
        } finally {
          setFilesBusy(false);
        }
      },
      async removeDosRom() {
        if (filesBusy() || !dosRom()) return;
        setFilesBusy(true);
        const active = machine(),
          wasRunning = isRunning();
        store.pause();
        try {
          if (active instanceof WorkerMachine) await active.pauseExecution();
          await backend.deleteRom("trdos");
          await active?.setDosRom?.(null);
          setDosRom(null);
          setDosRomStatus(
            "No ROM selected · basic loading available without ROM",
          );
          refresh();
          if (wasRunning && !active?.diskState?.dosEnabled) store.run();
        } catch (cause) {
          setError(messageForError(cause, "TR-DOS ROM could not be removed."));
          if (wasRunning) store.run();
        } finally {
          setFilesBusy(false);
        }
      },
      async patchDosRom() {
        const record = dosRom();
        if (filesBusy() || !record || dosRomPatched()) return;
        setFilesBusy(true);
        try {
          await installDosRom({
            ...record,
            bytes: withDosRomPatch(record.bytes),
            updatedAt: Date.now(),
          });
        } catch (cause) {
          setError(messageForError(cause, "TR-DOS ROM could not be patched."));
        } finally {
          setFilesBusy(false);
        }
      },
      keyboardColor,
      setKeyboardColor(value) {
        setKeyboardColor(value);
        persistConfig();
      },
      muted,
      masterVolume,
      setMuted(value) {
        setMuted(value);
        persistConfig();
        if (!value && (soundEnabled() || ayEnabled())) void audio.unlock();
      },
      setMasterVolume(value) {
        if (!Number.isFinite(value)) return;
        setMasterVolume(Math.max(0, Math.min(1, value)));
        persistConfig();
      },
      soundEnabled,
      volume,
      ayEnabled,
      ayVolume,
      ayStereo,
      ayMiddle,
      setAyEnabled(value) {
        setAyEnabled(value);
        persistConfig();
        if (value) void audio.unlock();
      },
      setAyVolume(value) {
        setAyVolume(Math.max(0, Math.min(1, value)));
        persistConfig();
      },
      setAyStereo(value) {
        setAyStereo(value);
        persistConfig();
      },
      setAyMiddle(value) {
        setAyMiddle(Math.max(0, Math.min(1, value)));
        persistConfig();
      },
      audioStatus,
      unlockAudio() {
        if (soundEnabled() || ayEnabled()) void audio.unlock();
      },
      setSoundEnabled(value) {
        setSoundEnabled(value);
        persistConfig();
        if (value) void audio.unlock();
      },
      setVolume(value) {
        setVolume(Math.max(0, Math.min(1, value)));
        persistConfig();
      },
      screenFocusRequest,
      screenScrollRequest,
      focusScreen() {
        if (machine()) setScreenFocusRequest((v) => v + 1);
      },
      keyboardFocusRequest,
      focusKeyboard() {
        if (machine()) setKeyboardFocusRequest((v) => v + 1);
      },
      files,
      filesBusy,
      filesMessage,
      pendingImport,
      async importFiles(incoming) {
        if (filesBusy() || pendingImport()) return;
        setFilesBusy(true);
        try {
          const batch = await prepareImport(incoming);
          if (batch.files.some((f) => files().some((old) => old.id === f.id))) {
            setPendingImport(batch);
            setFilesBusy(false);
          } else await commitImport(batch, []);
        } catch (cause) {
          setError(messageForError(cause, "Import failed."));
          setFilesBusy(false);
        }
      },
      async confirmImport(replaceIds) {
        const batch = pendingImport();
        if (!batch || filesBusy()) return;
        setFilesBusy(true);
        await commitImport(batch, replaceIds);
      },
      cancelImport() {
        if (!filesBusy()) setPendingImport(null);
      },
      async deleteFile(id) {
        if (filesBusy() || pendingImport()) return;
        setFilesBusy(true);
        try {
          const active = machine();
          const mounted = ([0, 1] as const).filter(
            (drive) => driveState(active, drive)?.id === id,
          );
          for (const drive of mounted)
            if (!(await allowDiskChange(drive))) return;
          await backend.deleteFile(id);
          for (const drive of mounted) await active?.ejectDisk?.(drive);
          refresh();
          setFiles(await backend.listFiles());
        } catch (cause) {
          setError(messageForError(cause, "Delete failed."));
        } finally {
          finishDiskAction();
          setFilesBusy(false);
        }
      },
      async mountDiskFile(id, drive) {
        if (filesBusy()) return;
        setFilesBusy(true);
        try {
          const active = machine();
          if (!active?.mountDisk)
            throw new Error("Choose a valid ROM before mounting a disk.");
          const file = await backend.getFile(id);
          if (!file)
            throw new Error("The file is no longer in browser storage.");
          if (!/\.(trd|scl)$/i.test(file.name))
            throw new Error("Choose a TRD or SCL disk to mount.");
          const bytes = /\.scl$/i.test(file.name)
            ? sclToTrd(file.bytes)
            : file.bytes;
          if (active !== machine())
            throw new Error("Machine changed; please mount again.");
          if (!(await allowDiskChange(drive))) return;
          await active.mountDisk(
            bytes,
            file.id,
            file.name,
            false,
            false,
            drive,
          );
          setError(null);
        } catch (cause) {
          setError(messageForError(cause, "Disk mount failed."));
        } finally {
          finishDiskAction();
          setFilesBusy(false);
        }
      },
      snapshot,
      async takeSnapshot() {
        const active = machine();
        if (!active?.takeSnapshot || filesBusy()) return;
        setFilesBusy(true);
        try {
          const image = await active.takeSnapshot();
          if (machine() !== active) return;
          setSnapshot({
            source: "capture",
            image,
            name:
              "zx-ladder-" +
              new Date().toISOString().replace(/[:.]/g, "-") +
              ".szx",
          });
          setError(null);
          refresh();
        } catch (e) {
          setError(messageForError(e, "Snapshot capture failed."));
        } finally {
          setFilesBusy(false);
        }
      },
      async runSnapshot() {
        const active = machine(),
          current = snapshot();
        if (filesBusy() || !current || !active?.runSnapshot) return;
        setFilesBusy(true);
        try {
          await active.runSnapshot(current.image);
          if (machine() !== active) return;
          audio.reset();
          setError(null);
          store.run();
          presentRunningMedia();
        } catch (e) {
          setError(messageForError(e, "Snapshot restore failed."));
        } finally {
          setFilesBusy(false);
        }
      },
      downloadSnapshot() {
        const current = snapshot();
        if (current?.source === "capture")
          downloadFile(encodeSzx(current.image), current.name);
      },
      async loadFile(id, legacySzx = false) {
        if (filesBusy()) return;
        setFilesBusy(true);
        try {
          const active = machine();
          if (!active)
            throw Error(
              "Choose a supported 48K or 128K ROM before loading a file.",
            );
          const file = await backend.getFile(id);
          if (!file)
            throw new Error("The file is no longer in browser storage.");
          if (active !== machine())
            throw new Error("Machine changed; please load again.");
          audio.reset();
          if (snapshotFile(file.name)) {
            const image = await parseSnapshot(file.bytes, file.name, legacySzx);
            if (image.unsupported) throw Error(image.unsupported);
            if (!active.runSnapshot)
              throw Error("Snapshot restore unavailable.");
            if (machine() !== active) return;
            await active.runSnapshot(image);
            if (machine() !== active) return;
            setSnapshot({ image, name: file.name, source: "file" });
          } else if (/\.(trd|scl)$/i.test(file.name)) {
            if (!active.mountDisk)
              throw new Error("Disk loading is unavailable.");
            const bytes = /\.scl$/i.test(file.name)
              ? sclToTrd(file.bytes)
              : file.bytes;
            if (!(await allowDiskChange())) return;
            await active.mountDisk(bytes, file.id, file.name);
            refresh();
            if (!trdBoot(active.diskState?.catalog ?? [])) return;
          } else {
            if (!active.loadTape) throw Error("Tape loading is unavailable.");
            await active.loadTape(file.bytes, file.name);
          }
          if (active !== machine()) return;
          setError(null);
          store.run();
          presentRunningMedia();
        } catch (cause) {
          setError(messageForError(cause, "Load failed."));
        } finally {
          finishDiskAction();
          setFilesBusy(false);
        }
      },
      machine,
      rom,
      status,
      storage,
      error,
      frameVersion,
      isRunning,
      jumpToScreen,
      setJumpToScreen(enabled) {
        setJumpToScreenSignal(enabled);
        persistConfig();
      },
      fps,
      videoPreset,
      lateInt: () => machineModel() === "lviv" && lvivLateInt(),
      setLateInt(enabled) {
        if (machineModel() !== "lviv" || enabled === lvivLateInt()) return;
        machine()?.setLateInt?.(enabled);
        setLvivLateInt(enabled);
        persistConfig();
      },
      borderSampleOffset,
      setBorderSampleOffset(value) {
        if (!isBorderSampleOffset(value) || value === borderSampleOffset())
          return;
        try {
          machine()?.setBorderSampleOffset?.(value);
          setBorderSampleOffsetSignal(value);
          persistConfig();
          refresh();
        } catch (cause) {
          setError(
            messageForError(
              cause,
              "The border colour delay could not be changed.",
            ),
          );
        }
      },
      turbo,
      mode48k,
      rtcEnabled,
      set48kMode(enabled: boolean) {
        machine()?.set48kMode?.(enabled);
        set48kModeSignal(enabled);
        persistConfig();
      },
      setRtcEnabled(enabled: boolean) {
        machine()?.setRtcEnabled?.(enabled);
        setRtcEnabledSignal(enabled);
        persistConfig();
      },
      freeRun,
      setExtendedMode(enabled: boolean) {
        if (machineModel() === "lviv") return;
        machine()?.setExtendedMode?.(enabled);
        refresh();
      },
      showBorder,
      showTechnicalFields,
      setShowTechnicalFields(enabled: boolean) {
        machine()?.setShowTechnicalFields?.(enabled);
        setShowTechnicalFieldsSignal(enabled);
        persistConfig();
        refresh();
      },
      theme,
      keyboardVersion,
      keyboardLayout,
      setKeyboardLayout(id: string) {
        if (id !== "auto" && !isKeyboardLayout(id)) return;
        kempston.clearKeys();
        machine()?.keyboard.releaseAll();
        setKeyboardLayoutSignal(id);
        persistConfig();
      },
      run() {
        if (replacing) return;
        const active = machine();
        if (active?.diskState?.romRequired) {
          setError(ROM_REQUIRED);
          return;
        }
        if (!active || !loop) {
          setError("Choose a valid ROM before starting the machine.");
          return;
        }
        try {
          loop.start();
          setIsRunning(true);
          refresh();
        } catch (cause) {
          setError(messageForError(cause, "The machine could not start."));
        }
      },
      pause() {
        audio.setPlaying(false);
        try {
          loop?.pause();
        } finally {
          setIsRunning(false);
          refresh();
        }
      },
      stepFrame() {
        if (replacing) return;
        const active = machine();
        if (active?.diskState?.romRequired) {
          setError(ROM_REQUIRED);
          return;
        }
        if (!active) {
          setError("Choose a valid ROM before stepping.");
          return;
        }
        store.pause();
        try {
          active.advanceFrame();
          refresh();
        } catch (cause) {
          setError(
            messageForError(cause, "The machine could not advance a frame."),
          );
          refresh();
        }
      },
      setReset(pressed: boolean) {
        if (pressed) {
          audio.reset();
          kempston.reset();
        }
        machine()?.setReset(pressed);
        refresh();
      },
      coldBoot() {
        if (filesBusy()) return;
        const selected = rom();
        if (!selected) {
          setError("There is no ROM to cold boot.");
          return;
        }
        void activateRom(selected).then((installed) => {
          if (installed && !disposed) store.focusScreen();
        });
      },
      machineModel,
      setMachineModel(model) {
        if (
          filesBusy() ||
          model === machineModel() ||
          (model !== "pentagon" && model !== "lviv")
        )
          return;
        const selected = rom();
        if (selected) void activateRom(selected, model);
        else {
          selectBoard(model);
          refresh();
        }
      },
      setVideoPreset(id: string) {
        if (machineModel() === "lviv") return;
        const next = VIDEO_PRESETS.find((p) => p.id === id);
        if (!next || next.id === videoPreset().id) return;
        const wasRunning = isRunning();
        const active = machine();
        if (active?.deferredVideoConfiguration) {
          active.setVideoPreset(next);
          setVideoPresetSignal(next);
          persistConfig();
          refresh();
          return;
        }
        store.pause();
        try {
          active?.setVideoPreset(next);
          setVideoPresetSignal(next);
          persistConfig();
          // Recreate only the host pacing adapter, whose frame budget changed.
          stopLoop();
          if (active)
            loop = makeHostLoop(active, {
              onUpdate: refresh,
              onFps: setFps,
              freeRun,
              onError: (cause) => {
                setError(
                  messageForError(cause, "The host loop stopped unexpectedly."),
                );
                if (cause instanceof Error && cause.message === ROM_REQUIRED) {
                  loop?.pause();
                  setIsRunning(false);
                } else stopLoop();
                refresh();
              },
            });
          refresh();
          if (wasRunning) store.run();
        } catch (cause) {
          setError(
            messageForError(cause, "The video preset could not be changed."),
          );
        }
      },
      setFreeRun(enabled: boolean) {
        setFreeRunSignal(enabled);
        persistConfig();
        setFps(null);
      },
      setTurbo(enabled: boolean) {
        if (machineModel() === "lviv") return;
        setTurboSignal(enabled);
        persistConfig();
        const active = machine();
        if (active) {
          try {
            active.setTurbo(enabled);
          } catch (cause) {
            setError(
              messageForError(cause, "The CPU speed could not be changed."),
            );
          }
          refresh();
        }
      },
      setShowBorder(enabled: boolean) {
        setShowBorderPreference(enabled);
        persistConfig();
      },
      setTheme(nextTheme: Theme) {
        const clean = sanitizeTheme(nextTheme);
        setThemeSignal(clean);
        applyTheme(clean);
        persistConfig();
      },
      async useBundled128Rom() {
        await loadRomPage(
          () => readBundledRom("128.rom"),
          0,
          "The bundled 128K ROM could not be loaded.",
        );
      },
      async useBundled48Rom() {
        await loadRomPage(
          () => readBundledRom("48.rom"),
          1,
          "The bundled 48K ROM could not be loaded.",
        );
      },
      async importRom(file: File, slot: RomSlot = 0) {
        await loadRomPage(
          async () => ({
            name: file.name || "selected.rom",
            bytes: validateRomBytes(await file.arrayBuffer()),
          }),
          slot,
          "ROM replacement failed.",
        );
      },
      refresh,
      clearError() {
        setError(null);
      },
      dispose() {
        disposed = true;
        kempston.dispose();
        resolveDiskChange?.("cancel");
        machine()?.keyboard.releaseAll();
        unsubscribeKeyboard?.();
        stopLoop();
        machine()?.setPcmSink?.();
        machine()?.dispose?.();
        audio.dispose();
        disposeRoot?.();
      },
    };

    applyTheme(theme());

    hydration = (async () => {
      try {
        setFiles(await backend.listFiles());
      } catch (cause) {
        setFilesMessage(
          messageForError(cause, "File library could not be restored."),
        );
      }

      try {
        const savedDos = await backend.loadRom("trdos");
        if (savedDos) {
          if (savedDos.bytes.length !== ROM_SIZE)
            throw new Error("Stored TR-DOS ROM has invalid size.");
          setDosRom(savedDos);
          setDosRomStatus(
            backend.persistent
              ? "ROM restored from this browser"
              : "Session-only ROM",
          );
        }
      } catch (cause) {
        setDosRomStatus(messageForError(cause, "TR-DOS ROM restore failed."));
      }
      try {
        const saved = await backend.loadRom();
        if (saved) {
          const record = normalizeRomPair(saved);
          if (await activateRom(record)) {
            setStorage({
              state: backend.persistent ? "saved" : "session-only",
              persistent: backend.persistent,
              message: backend.persistent
                ? "Restored ROM from browser storage."
                : "Restored ROM in session-only mode; browser persistence is unavailable.",
            });
            if (saved.bytes.length !== record.bytes.length || !saved.pageNames)
              await persistRom(record);
          } else {
            setStorage({
              state: "error",
              persistent: backend.persistent,
              message:
                "The saved ROM was found, but the machine could not be created.",
            });
          }
        } else {
          try {
            const bundled = await (deps.loadBundledRom ?? loadBundledRom)();
            if (bundled) {
              const record = normalizeRomPair(bundled);
              if (await activateRom(record)) await persistRom(record);
            }
          } catch (cause) {
            setStorage({
              state: "error",
              persistent: backend.persistent,
              message: messageForError(
                cause,
                "Bundled ROM could not be loaded. Choose a ROM file to continue.",
              ),
            });
            setError(
              messageForError(
                cause,
                "Bundled ROM could not be loaded. Choose a ROM file to continue.",
              ),
            );
          }
        }
      } catch (cause) {
        setStorage({
          state: "error",
          persistent: backend.persistent,
          message: `ROM persistence failed: ${messageForError(cause, "storage unavailable")}. Imported ROMs will remain in session-only mode.`,
        });
        setError(messageForError(cause, "ROM storage could not be opened."));
      }
    })();
  });

  await hydration;
  return store;
}

const StoreContext = createContext<Store>();

export const StoreProvider = StoreContext.Provider;

export function useStore(): Store {
  const value = useContext(StoreContext);
  if (!value) throw new Error("useStore called outside StoreProvider");
  return value;
}
