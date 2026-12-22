import { PCM_BLOCK_FRAMES } from "../audio/mixer";
import type { DiskDrive, DiskState } from "../devices/betaDisk";
import {
  compactCaptureByteLength,
  compactCaptureCapacity,
  compactCaptureMinimum,
  copyCompactCapture,
} from "../devices/compactCapture";
import { KEY_ROWS } from "../devices/keyboard";
import type { TapeState } from "../files/tape";
import { createMachine, type Machine } from "../machine/machine";
import { createHostLoop, type HostLoop } from "../runloop/hostLoop";
import type { FromWorker, MachineState, Request, ToWorker } from "./protocol";

const ALL_KEYS = KEY_ROWS.flat();
export const WORKER_EXECUTION_BUDGET_MS = 4;

/** Owns the complete machine. No DOM, UI store, or browser storage access. */
export class WorkerEngine {
  private machine?: Machine;
  private loop?: HostLoop;
  private epoch = 0;
  private running = false;
  private visible = true;
  private freeRun = false;
  private border = true;
  private rawFrames = false;
  private pendingExtended?: boolean;
  private applyExtendedMode(): void {
    if (this.pendingExtended === undefined) return;
    this.machine?.setExtendedMode(this.pendingExtended);
    this.pendingExtended = undefined;
  }

  private frameBytes(): number {
    if (!this.machine) throw new Error("Worker machine is not initialized");
    const slots = this.machine.timing.pixelsPerFrame;
    return this.rawFrames ? compactCaptureCapacity(slots) : slots * 4;
  }
  private audio = false;
  private fps: number | null = null;
  private lastUpdate = 0;
  private lastFrame = -1;
  private preparedFrame = -1;
  private prepareBefore = 0;
  private dirty = true;
  private frameBuffer?: Uint8ClampedArray;
  private taskChannel?: MessageChannel;
  private taskToken = 0;
  private queuedTask?: {
    token: number;
    callback: (timestamp?: number) => void;
  };

  private readonly audioBuffers: Float32Array[] = Array.from(
    { length: 32 },
    () => new Float32Array(PCM_BLOCK_FRAMES * 2),
  );
  constructor(
    private readonly send: (
      message: FromWorker,
      transfer?: Transferable[],
    ) => void,
  ) {}
  private tapeCatalog?: TapeState["catalog"];
  private readonly diskCatalogs: DiskState["catalog"][] = [];
  private driveUpdate(disk: DiskState, drive: DiskDrive) {
    // The sector map changes with the catalog. Keep both out of ordinary frame updates.
    const { catalog, writtenSectors, ...status } = disk;
    if (catalog === this.diskCatalogs[drive]) return status;
    this.diskCatalogs[drive] = catalog;
    return { ...status, catalog, writtenSectors };
  }
  private state(): MachineState {
    const m = this.machine;
    if (!m) throw new Error("Worker machine is not initialized");
    const tape = m.tapeState;
    const [a, b] = m.diskStates;
    const catalog =
      tape.catalog === this.tapeCatalog ? undefined : tape.catalog;
    this.tapeCatalog = tape.catalog;
    return {
      tapeState: { ...tape, catalog },
      disks: [this.driveUpdate(a, 0), this.driveUpdate(b, 1)],
      mouseAccessed: m.mouseAccessed,
      running: this.running,
      frameCount: m.frameCount,
      framePosition: m.framePosition,
      videoPresetPending: m.videoPresetPending,
      tickDelta: m.takeElapsedTicks(),
      counters: Array.from(m.counters),
      pc: m.cpu.regs.pc,
      cpu7: m.cpu7,
      extendedMode: m.extendedMode,
      showTechnicalFields: m.showTechnicalFields,
      cpuLoad: m.cpuLoad,
      contentionTStates: m.contentionTStates,
      active48kMode: m.active48kMode,
      memoryMapping: m.memoryMapping,
      tape: m.tape.status,
      keys: ALL_KEYS.filter((key) => m.keyboard.isPressed(key)),
      romCapsLock: m.keyboard.romCapsLock,
      fps: this.fps,
    };
  }
  private takeFrame(m: Machine, bytes: Uint8ClampedArray) {
    if (this.rawFrames) {
      const capture = m.video.rawCompleted ?? m.video.completed;
      const length = compactCaptureByteLength(capture);
      if (bytes.length < length)
        bytes = new Uint8ClampedArray(
          Math.max(length, Math.ceil(bytes.length * 1.5)),
        );
      bytes = bytes.subarray(0, length);
      copyCompactCapture(capture, bytes);
    } else {
      // The preset may have switched while this buffer was waiting.
      if (bytes.length !== this.frameBytes())
        bytes = new Uint8ClampedArray(this.frameBytes());
      bytes.set(m.renderFrame(this.border));
    }
    this.frameBuffer = undefined;
    return bytes;
  }

  private prepareFrame(cutoff: number): void {
    const m = this.machine;
    if (!m || !this.rawFrames || !m.hasFrame || m.videoPresetPending) return;
    // The next raster can finish in one batch before the previous transfer
    // returns. Retry on recycle, while the same preparation window is open.
    if (!this.frameBuffer) {
      this.prepareBefore = cutoff;
      return;
    }
    this.prepareBefore = 0;
    const bytes = this.takeFrame(m, this.frameBuffer);
    this.preparedFrame = m.frameCount;
    this.send(
      { type: "prepare", epoch: this.epoch, frameCount: m.frameCount, bytes },
      [bytes.buffer],
    );
  }

  private update(id?: number): void {
    const m = this.machine;
    if (!m) return;
    if (id === undefined) {
      this.prepareBefore = 0;
      const now = performance.now();
      if (this.running && this.freeRun && now - this.lastUpdate < 20) return;
      this.lastUpdate = now;
    }
    const state = this.state();
    if (
      id === undefined &&
      this.preparedFrame === m.frameCount &&
      this.running &&
      !this.freeRun
    ) {
      this.preparedFrame = -1;
      this.lastFrame = m.frameCount;
      this.dirty = false;
      this.send({ type: "present", epoch: this.epoch, state });
      return;
    }
    if (
      (id === undefined || !this.running) &&
      !m.videoPresetPending &&
      m.hasFrame &&
      this.frameBuffer &&
      (this.dirty || m.frameCount !== this.lastFrame)
    ) {
      const bytes = this.takeFrame(m, this.frameBuffer);
      this.lastFrame = m.frameCount;
      this.dirty = false;
      this.send(
        {
          type: "frame",
          id,
          epoch: this.epoch,
          bytes,
          raw: this.rawFrames,
          compact: this.rawFrames,
          state,
        },
        [bytes.buffer],
      );
    } else if (id !== undefined)
      this.send({ type: "reply", epoch: this.epoch, id, state });
    else this.send({ type: "state", epoch: this.epoch, state });
  }
  private makeLoop(): void {
    this.loop?.dispose();
    if (!this.machine) throw new Error("Worker machine is not initialized");
    const m = this.machine;
    const drive = {
      get frameCount() {
        return m.frameCount;
      },
      get timing() {
        return m.timing;
      },
      get framePosition() {
        return m.framePosition;
      },
      advancePixels: (count: number) => {
        const pending = this.pendingExtended !== undefined;
        const result = m.advancePixels(
          pending
            ? Math.min(count, m.timing.pixelsPerFrame - m.framePosition)
            : count,
        );
        if (pending && m.framePosition === 0) this.applyExtendedMode();
        return result;
      },
    };
    this.loop = createHostLoop(drive, {
      framePacing: true,
      onFrameReady: (cutoff) => this.prepareFrame(cutoff),
      freeRun: () => this.freeRun,
      workBudgetMs: WORKER_EXECUTION_BUDGET_MS,
      // Return to the worker task queue between batches so commands can run.
      schedule: (callback, delayMs = 0) => {
        if (delayMs > 0)
          return {
            timer: setTimeout(() => callback(performance.now()), delayMs),
          };
        // A task, not a microtask: input messages can interleave. Avoid the
        // nested-timer clamp while computing an unfinished frame.
        if (!this.taskChannel) {
          this.taskChannel = new MessageChannel();
          this.taskChannel.port1.onmessage = (event) => {
            const task = this.queuedTask;
            if (!task || task.token !== event.data) return;
            this.queuedTask = undefined;
            task.callback(performance.now());
          };
        }
        const token = ++this.taskToken;
        this.queuedTask = { token, callback };
        this.taskChannel.port2.postMessage(token);
        return { token };
      },
      cancel: (handle) => {
        const scheduled = handle as {
          timer?: ReturnType<typeof setTimeout>;
          token?: number;
        };
        if (scheduled.timer !== undefined) clearTimeout(scheduled.timer);
        if (scheduled.token === this.queuedTask?.token)
          this.queuedTask = undefined;
      },
      // Paced updates occur only when a frame is due; do not apply the
      // free-run 20 ms throttle to Lviv's slightly shorter frame period.
      onUpdate: () => this.update(),
      onFps: (fps) => {
        this.fps = fps;
      },
      onError: (error) => {
        this.running = false;
        if (this.machine?.disk.romRequired) {
          this.update();
          return;
        }
        this.send({
          type: "error",
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });
    if (this.running && this.visible) this.loop.start();
  }
  receive(message: ToWorker): void {
    if ("recycle" in message) {
      if (message.recycle === "frame") {
        if (message.presented === false) {
          this.dirty = true;
          this.preparedFrame = -1;
        }
        // One display buffer in flight. A preset change may change its size.
        if (!this.machine) return;
        const length = this.frameBytes();
        this.frameBuffer = (
          this.rawFrames
            ? message.bytes.buffer.byteLength >=
              compactCaptureMinimum(this.machine.timing.pixelsPerFrame)
            : message.bytes.buffer.byteLength === length
        )
          ? new Uint8ClampedArray(message.bytes.buffer)
          : new Uint8ClampedArray(length);
        if (this.running && this.prepareBefore > performance.now())
          this.prepareFrame(this.prepareBefore);
        else if (
          !this.running &&
          (this.dirty || this.lastFrame !== this.machine.frameCount)
        )
          this.update();
      } else if (this.audioBuffers.length < 32)
        this.audioBuffers.push(message.bytes as Float32Array);
      return;
    }
    try {
      this.execute(message);
    } catch (cause) {
      if (
        this.machine?.disk.romRequired &&
        message.command.type !== "snapshotTake" &&
        message.command.type !== "snapshotRun"
      ) {
        this.running = false;
        this.loop?.pause();
        this.update(message.id);
        return;
      }
      this.send({
        type: "reply",
        epoch: this.epoch,
        id: message.id,
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }
  private execute({ id, epoch, command: c }: Request): void {
    // Finish partial capture under its old epoch; the client rejects stale PCM.
    if (epoch !== this.epoch) {
      this.prepareBefore = 0;
      this.preparedFrame = -1;
      this.machine?.flushSound();
    }
    this.epoch = epoch;
    if (c.type === "init") {
      this.preparedFrame = -1;
      this.pendingExtended = undefined;
      this.rawFrames = c.rawFrames ?? false;
      this.machine = createMachine({
        model: c.model,
        rom: c.rom,
        mode48k: c.mode48k,
        rtcEnabled: c.rtcEnabled,
        videoPreset: c.preset,
        borderSampleOffset: c.borderSampleOffset,
        lateInt: c.lateInt,
        cpu7: c.turbo,
      });
      this.frameBuffer = new Uint8ClampedArray(this.frameBytes());
      this.machine.setPcmSink((samples, frames, sampleRate) => {
        if (!this.audio || !this.running || !this.visible || this.freeRun)
          return;
        const bytes = this.audioBuffers.pop();
        if (!bytes) return; // Bounded audio backlog; never stall CPU execution.
        bytes.set(samples);
        this.send(
          {
            type: "audio",
            epoch: this.epoch,
            bytes,
            length: frames,
            sampleRate,
          },
          [bytes.buffer],
        );
      });
      this.makeLoop();
    } else {
      const m = this.machine;
      if (!m) throw new Error("Worker machine is not initialized");
      switch (c.type) {
        case "run":
          this.running = c.value;
          if (c.value && this.visible) this.loop?.start();
          else this.loop?.pause();
          if (!c.value) this.applyExtendedMode();
          break;
        case "step":
          this.running = false;
          this.loop?.pause();
          this.applyExtendedMode();
          if (c.pixels === undefined) m.advanceFrame();
          else m.advancePixels(c.pixels);
          break;
        case "video":
          m.setVideoPreset(c.preset);
          break;
        case "lateInt":
          m.setLateInt(c.value);
          break;
        case "borderSampleOffset":
          m.setBorderSampleOffset(c.value);
          break;
        case "border":
          this.border = c.value;
          this.dirty = true;
          break;
        case "technicalFields":
          m.setShowTechnicalFields(c.value);
          this.dirty = true;
          break;
        case "mode48k":
          m.set48kMode(c.value);
          break;
        case "extendedMode":
          if (this.running && m.framePosition !== 0) {
            this.pendingExtended = c.value;
            break;
          }
          this.pendingExtended = undefined;
          m.setExtendedMode(c.value);
          break;
        case "rtcEnabled":
          m.setRtcEnabled(c.value);
          break;
        case "turbo":
          m.setTurbo(c.value);
          break;
        case "reset":
          m.setReset(c.value);
          break;
        case "freeRun":
          this.freeRun = c.value;
          this.fps = null;
          break;
        case "sound":
          m.configureSound(c.settings, c.sampleRate);
          break;
        case "audio":
          this.audio = c.value;
          break;
        case "visible":
          this.visible = c.value;
          if (this.visible && this.running) this.loop?.start();
          else this.loop?.pause();
          break;
        case "kempston":
          m.kempstonInput(c.input);
          break;
        case "keyboard": {
          const k = m.keyboard,
            input = c.input;
          switch (input.action) {
            case "press":
              k.press(input.source, input.keys);
              break;
            case "extended":
              k.pressExtended(input.source, input.key, input.shifted);
              break;
            case "release":
              k.release(input.source);
              break;
            case "releaseAll":
              k.releaseAll();
              break;
            case "caps":
              k.observeHostCapsLock(input.value);
              break;
            case "capsActive":
              k.capsSyncActive = input.value;
              break;
            case "capsToggle":
              k.toggleCapsLockTarget();
              break;
          }
          break;
        }
        case "dosRom":
          m.setDosRom(c.bytes);
          break;
        case "snapshotTake": {
          const image = m.takeSnapshot();
          this.send({
            type: "reply",
            epoch: this.epoch,
            id,
            state: this.state(),
            image,
          });
          return;
        }
        case "snapshotRun":
          m.runSnapshot(c.image);
          this.dirty = true;
          break;
        case "diskMagic":
          m.pressDiskMagic();
          break;
        case "diskCreate":
          m.createDisk(c.drive);
          break;
        case "diskMount":
          m.mountDisk(
            c.bytes,
            c.id,
            c.name,
            c.autoRun,
            c.dirty,
            c.drive,
            c.metadata,
          );
          break;
        case "diskRun":
          m.runDisk(c.index, c.drive);
          break;
        case "diskEject":
          m.ejectDisk(c.drive);
          break;
        case "diskExport": {
          const memory = m.exportDisk(c.saved, c.drive);
          this.send(
            {
              type: "reply",
              epoch: this.epoch,
              id,
              state: this.state(),
              memory,
            },
            [memory.buffer],
          );
          return;
        }
        case "tapeMount":
          m.mountTape(c.bytes, c.name);
          break;
        case "tapeRun":
          m.runTape(c.index);
          break;
        case "tapeSeek":
          m.seekTape(c.index);
          break;
        case "tapeEject":
          m.ejectTape();
          break;
        case "tape":
          m.loadTape(c.bytes, c.name);
          break;
        case "inspect": {
          if (
            !Number.isInteger(c.address) ||
            !Number.isInteger(c.length) ||
            c.address < 0 ||
            c.length < 0 ||
            c.address + c.length > 65536
          )
            throw new Error("Invalid memory range");
          const memory = new Uint8Array(c.length);
          for (let i = 0; i < c.length; i++)
            memory[i] = m.memory.read(c.address + i);
          this.send(
            {
              type: "reply",
              epoch: this.epoch,
              id,
              state: this.state(),
              memory,
            },
            [memory.buffer],
          );
          return;
        }
      }
    }
    // A completed raster can be waiting for its deadline. Commands must
    // acknowledge input immediately without releasing that frame early.
    this.update(id);
  }
  dispose(): void {
    this.loop?.dispose();
    this.taskChannel?.port1.close();
    this.taskChannel?.port2.close();
  }
}
