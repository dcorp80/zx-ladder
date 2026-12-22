import type { Component } from "solid-js";
import { type Theme, useStore } from "../../store";
import { SectionFrame } from "../frame";

const themes: Theme[] = ["system", "light", "dark"];

export const SettingsSection: Component = () => {
  const store = useStore();
  return (
    <SectionFrame title="Settings" subtitle="Preferences" defaultFolded={false}>
      <div class="settings-grid">
        <label class="setting-row">
          <span>Machine</span>
          <select
            title="Switching machines clears RAM, selects the matching video preset and leaves the new machine paused."
            value={store.machineModel()}
            disabled={store.filesBusy()}
            onChange={(event) => {
              store.setMachineModel(event.currentTarget.value);
              event.currentTarget.value = store.machineModel();
            }}
          >
            <option value="pentagon">Pentagon 128 Turbo</option>
            <option value="lviv">Lviv 128 – Sinclair ZX clone</option>
          </select>
        </label>
        <label class="setting-row setting-check">
          <input
            type="checkbox"
            checked={store.jumpToScreen()}
            onChange={(event) =>
              store.setJumpToScreen(event.currentTarget.checked)
            }
          />
          <span>Jump to screen on media Run</span>
        </label>
        <div class="setting-row theme-setting">
          <span>Theme</span>
          <fieldset class="theme-toggle" aria-label="Theme">
            {themes.map((theme) => (
              <button
                type="button"
                class="theme-button"
                classList={{ "is-selected": store.theme() === theme }}
                aria-pressed={store.theme() === theme}
                onClick={() => store.setTheme(theme)}
              >
                {theme[0].toUpperCase() + theme.slice(1)}
              </button>
            ))}
          </fieldset>
        </div>
      </div>
    </SectionFrame>
  );
};

export const settingsSection = {
  id: "settings",
  title: "Settings",
  Body: SettingsSection,
  defaultFolded: false,
};
