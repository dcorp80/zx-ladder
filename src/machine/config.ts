import {
  LVIV_VIDEO_PRESET,
  PENTAGON_VIDEO_PRESET,
  type VideoPreset,
} from "../devices/videoPresets";

// Match the FPS sampling span without coupling the core to the host scheduler.
export const CPU_LOAD_SAMPLE_FRAMES = 16;

export type MachineModel = "pentagon" | "lviv";

export function machinePreset(
  model: MachineModel,
  preset = PENTAGON_VIDEO_PRESET,
): VideoPreset {
  return model === "lviv" ? LVIV_VIDEO_PRESET : preset;
}

/** Both boards use one 7 MHz slot per pixel and the same FE decode. */
export const MACHINE_CONFIG = Object.freeze({
  id: "uncontended-48k",
  label: "48K · no contention",
  slotHz: 7_000_000,
  borderPort: { mask: 1, value: 0 },
});

export interface RasterTiming {
  readonly pixelHz: number;
  readonly pixelsPerFrame: number;
  readonly frameHz: number;
}

export function rasterTiming(video: VideoPreset): RasterTiming {
  return {
    pixelHz: MACHINE_CONFIG.slotHz,
    pixelsPerFrame: video.pixelsPerFrame,
    frameHz: MACHINE_CONFIG.slotHz / video.pixelsPerFrame,
  };
}
