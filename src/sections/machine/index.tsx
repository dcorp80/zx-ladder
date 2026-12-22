import { type Component, Show } from "solid-js";
import { CPU_LOAD_SAMPLE_FRAMES } from "../../machine/config";
import { useStore } from "../../store";
import { SectionFrame } from "../frame";
import { ResetButton } from "./resetButton";
import { RomControls } from "./romControls";

function hex(value: number, width: number): string {
  return value.toString(16).toUpperCase().padStart(width, "0");
}

export const MachineSection: Component = () => {
  const store = useStore();
  const contention = () => {
    const lost = store.status().contentionTStates;
    if (lost === null) return "—";
    const available = store.videoPreset().pixelsPerFrame / 2;
    return `${((100 * lost) / available).toFixed(2)}% · ${lost.toLocaleString()} T`;
  };
  return (
    <SectionFrame
      title="Machine"
      subtitle={`${store.status().active48kMode ? "48K" : "128K"} · ${store.machineModel() === "lviv" ? "Lviv contention" : "no contention"}`}
      defaultFolded={false}
      actions={
        <>
          <span
            class="status-pill"
            classList={{ "is-running": store.isRunning() }}
          >
            {store.disk()?.romRequired
              ? "TR-DOS ROM required"
              : store.isRunning()
                ? "running"
                : "paused"}
          </span>
          <div class="machine-header-controls">
            <button
              type="button"
              class="btn btn-accent"
              onClick={() => {
                if (store.isRunning()) store.pause();
                else {
                  store.run();
                  if (store.isRunning()) store.focusKeyboard();
                }
              }}
              disabled={!store.machine()}
            >
              {store.isRunning() ? "Pause" : "Run"}
            </button>
            <button
              type="button"
              class="btn"
              onClick={() => store.stepFrame()}
              disabled={!store.machine() || store.isRunning()}
            >
              Step frame
            </button>
            <ResetButton />
            <button
              type="button"
              class="btn btn-danger"
              onClick={() => store.coldBoot()}
              disabled={!store.rom() || store.filesBusy()}
            >
              Cold boot
            </button>
          </div>
        </>
      }
    >
      <div class="machine-controls">
        <div class="control-row">
          <label class="setting-row setting-check">
            <input
              type="checkbox"
              checked={store.freeRun()}
              onChange={(event) =>
                store.setFreeRun(event.currentTarget.checked)
              }
            />
            <span>Free run (maximum speed)</span>
          </label>
          <label class="setting-row setting-check">
            <input
              type="checkbox"
              checked={store.turbo()}
              disabled={store.machineModel() === "lviv"}
              title="Speed changes at the next shared falling clock edge"
              onChange={(event) => store.setTurbo(event.currentTarget.checked)}
            />
            <span>Turbo CPU (7 MHz; video clock remains fixed)</span>
          </label>
        </div>
        <label class="setting-row setting-check">
          <input
            type="checkbox"
            checked={store.mode48k()}
            onChange={(event) => store.set48kMode(event.currentTarget.checked)}
          />
          <span>48K mode</span>
        </label>
        <p class="muted">
          Applies on Reset or Cold boot: selects the 48K ROM and locks memory
          paging.
        </p>
        <label class="setting-row setting-check">
          <input
            type="checkbox"
            checked={store.rtcEnabled()}
            onChange={(event) =>
              store.setRtcEnabled(event.currentTarget.checked)
            }
          />
          <span>Gluk RTC</span>
        </label>
        <dl class="machine-status machine-meters" aria-live="polite">
          <div>
            <dt>Frames</dt>
            <dd>{store.status().frames.toLocaleString()}</dd>
          </div>
          <div>
            <dt>PC</dt>
            <dd>0x{hex(store.status().pc, 4)}</dd>
          </div>
          <div>
            <dt>Ticks</dt>
            <dd>{store.status().ticks.toLocaleString()}</dd>
          </div>
          <div
            title={`Time outside HALT averaged over ${CPU_LOAD_SAMPLE_FRAMES} emulated frames.`}
          >
            <dt>CPU load</dt>
            <dd>
              {store.status().cpuLoad === null
                ? "—"
                : `${store.status().cpuLoad?.toFixed(1)}%`}
            </dd>
          </div>
          <Show when={store.machineModel() === "lviv"}>
            <div title="CPU T-states lost to memory contention in the last complete frame, including holds during HALT.">
              <dt>Contention</dt>
              <dd>{contention()}</dd>
            </div>
          </Show>
          <div>
            <dt>Position</dt>
            <dd>{store.status().framePosition.toLocaleString()}</dd>
          </div>
        </dl>
        <dl
          class="machine-status machine-meters"
          aria-label="Memory mapping"
          aria-live="polite"
        >
          <div title="RAM page mapped at C000–FFFF">
            <dt>RAM page</dt>
            <dd>{store.status().memoryMapping?.ramPage ?? "—"}</dd>
          </div>
          <div title="ROM page mapped at 0000–3FFF">
            <dt>ROM</dt>
            <dd>{store.status().memoryMapping?.romPage ?? "—"}</dd>
          </div>
          <div title="Physical RAM page used for the display">
            <dt>Screen page</dt>
            <dd>{store.status().memoryMapping?.screenPage ?? "—"}</dd>
          </div>
        </dl>
        <RomControls />
      </div>
    </SectionFrame>
  );
};

export const machineSection = {
  id: "machine",
  title: "Machine",
  Body: MachineSection,
  defaultFolded: false,
};
