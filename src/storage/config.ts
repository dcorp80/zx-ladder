import type { AyStereo } from "../audio/mixer";
import { type KempstonSettings, sanitizeKempston } from "../devices/kempston";
import {
  type BorderSampleOffset,
  isBorderSampleOffset,
  PENTAGON_VIDEO_PRESET,
  VIDEO_PRESETS,
} from "../devices/videoPresets";
import { isKeyboardLayout, KEYBOARD_PROFILE_ID } from "../input/keyboardLayout";
import type { MachineModel } from "../machine/config";

export type Theme = "light" | "dark" | "system";
export const CONFIG_KEY = "zx-ladder:config";
export const THEME_KEY = "zx-ladder:theme";
export interface AppConfig {
  version: 1;
  kempston?: KempstonSettings;
  machineModel: MachineModel;
  lvivLateInt: boolean;
  /** Pentagon preferences are retained while Lviv is selected. */
  videoPreset: string;
  borderSampleOffset: BorderSampleOffset;
  turbo: boolean;
  mode48k: boolean;
  rtcEnabled: boolean;
  freeRun: boolean;
  showTechnicalFields: boolean;
  showBorder: boolean;
  jumpToScreen: boolean;
  keyboardColor: "theme" | "light" | "dark";
  muted: boolean;
  masterVolume: number;
  soundEnabled: boolean;
  volume: number;
  ayEnabled: boolean;
  ayVolume: number;
  ayStereo: AyStereo;
  ayMiddle: number;
  theme: Theme;
  keyboardLayout: string;
  keyboardProfile: string;
}
export function sanitizeTheme(value: unknown): Theme {
  return value === "light" || value === "dark" ? value : "system";
}
export function sanitizeConfig(value: unknown): AppConfig {
  const config =
    value &&
    typeof value === "object" &&
    "version" in value &&
    value.version === 1
      ? (value as Partial<AppConfig>)
      : {};
  return {
    version: 1,
    kempston: sanitizeKempston(config.kempston),
    machineModel: config.machineModel === "lviv" ? "lviv" : "pentagon",
    lvivLateInt: config.lvivLateInt === true,
    videoPreset:
      VIDEO_PRESETS.find((p) => p.id === config.videoPreset)?.id ??
      PENTAGON_VIDEO_PRESET.id,
    borderSampleOffset: isBorderSampleOffset(config.borderSampleOffset)
      ? config.borderSampleOffset
      : "preset",
    mode48k: typeof config.mode48k === "boolean" ? config.mode48k : false,
    rtcEnabled:
      typeof config.rtcEnabled === "boolean" ? config.rtcEnabled : true,
    turbo: typeof config.turbo === "boolean" ? config.turbo : false,
    freeRun: typeof config.freeRun === "boolean" ? config.freeRun : false,
    showTechnicalFields:
      typeof config.showTechnicalFields === "boolean"
        ? config.showTechnicalFields
        : false,
    showBorder:
      typeof config.showBorder === "boolean" ? config.showBorder : true,
    jumpToScreen:
      typeof config.jumpToScreen === "boolean" ? config.jumpToScreen : true,
    keyboardColor:
      config.keyboardColor === "light" || config.keyboardColor === "dark"
        ? config.keyboardColor
        : "theme",
    muted: typeof config.muted === "boolean" ? config.muted : false,
    masterVolume:
      typeof config.masterVolume === "number" &&
      Number.isFinite(config.masterVolume)
        ? Math.max(0, Math.min(1, config.masterVolume))
        : 1,
    soundEnabled:
      typeof config.soundEnabled === "boolean" ? config.soundEnabled : true,
    volume:
      typeof config.volume === "number" && Number.isFinite(config.volume)
        ? Math.max(0, Math.min(1, config.volume))
        : 0.1,
    ayEnabled: typeof config.ayEnabled === "boolean" ? config.ayEnabled : true,
    ayVolume:
      typeof config.ayVolume === "number" && Number.isFinite(config.ayVolume)
        ? Math.max(0, Math.min(1, config.ayVolume))
        : 0.2,
    ayMiddle:
      typeof config.ayMiddle === "number" && Number.isFinite(config.ayMiddle)
        ? Math.max(0, Math.min(1, config.ayMiddle))
        : 0.5,
    ayStereo:
      config.ayStereo === "ACB" || config.ayStereo === "Mono"
        ? config.ayStereo
        : "ABC",
    theme: sanitizeTheme(config.theme),
    keyboardLayout: isKeyboardLayout(config.keyboardLayout)
      ? config.keyboardLayout
      : "auto",
    keyboardProfile: KEYBOARD_PROFILE_ID,
  };
}
export function loadConfig(): AppConfig {
  try {
    const stored = localStorage.getItem(CONFIG_KEY);
    if (stored !== null) return sanitizeConfig(JSON.parse(stored));
    // Keep the theme chosen before configuration persistence was introduced.
    return {
      ...sanitizeConfig(null),
      theme: sanitizeTheme(localStorage.getItem(THEME_KEY)),
    };
  } catch {
    return sanitizeConfig(null);
  }
}
export function saveConfig(config: AppConfig): void {
  const clean = sanitizeConfig(config);
  localStorage.setItem(CONFIG_KEY, JSON.stringify(clean));
  // Synchronous cache used by index.html before the first paint.
  localStorage.setItem(THEME_KEY, clean.theme);
}
export function applyTheme(theme: Theme): void {
  if (typeof document !== "undefined")
    document.documentElement.setAttribute("data-theme", theme);
}
