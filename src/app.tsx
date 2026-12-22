import { type Component, onCleanup, onMount, Show } from "solid-js";
import { attachKeyboardInput } from "./input/keyboardInput";
import { keyboardLayout } from "./input/keyboardLayout";
import { rasterTiming } from "./machine/config";
import { AppShell } from "./sections/appShell";
import { FilesSection } from "./sections/files";
import { KempstonSection } from "./sections/kempston";
import { KeyboardSection } from "./sections/keyboard";
import { MachineSection } from "./sections/machine";
import { SettingsSection } from "./sections/settings";
import { SnapshotSection } from "./sections/snapshot";
import { SoundSection } from "./sections/sound";
import { TapeSection } from "./sections/tape";
import { TrdosSection } from "./sections/trdos";
import { VideoSection } from "./sections/video";
import { useStore } from "./store";

export const App: Component = () => {
  const store = useStore();
  onMount(() => {
    const unlock = () => store.unlockAudio();
    document.addEventListener("pointerdown", unlock, true);
    document.addEventListener("keydown", unlock, true);
    onCleanup(() => {
      document.removeEventListener("pointerdown", unlock, true);
      document.removeEventListener("keydown", unlock, true);
    });
    let depth = 0;
    const isFiles = (event: DragEvent) =>
      Array.from(event.dataTransfer?.types ?? []).includes("Files");
    const enter = (event: DragEvent) => {
      if (isFiles(event)) {
        event.preventDefault();
        depth++;
        document.body.classList.add("file-dragging");
      }
    };
    const over = (event: DragEvent) => {
      if (isFiles(event)) {
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      }
    };
    const leave = () => {
      if (--depth <= 0) {
        depth = 0;
        document.body.classList.remove("file-dragging");
      }
    };
    const drop = (event: DragEvent) => {
      if (!isFiles(event)) return;
      event.preventDefault();
      depth = 0;
      document.body.classList.remove("file-dragging");
      void store.importFiles(Array.from(event.dataTransfer?.files ?? []));
    };
    document.addEventListener("dragenter", enter);
    document.addEventListener("dragover", over);
    document.addEventListener("dragleave", leave);
    document.addEventListener("drop", drop);
    onCleanup(() => {
      document.removeEventListener("dragenter", enter);
      document.removeEventListener("dragover", over);
      document.removeEventListener("dragleave", leave);
      document.removeEventListener("drop", drop);
      document.body.classList.remove("file-dragging");
    });
    const detach = attachKeyboardInput(
      () => store.machine()?.keyboard,
      document,
      () => keyboardLayout(store.keyboardLayout()).id,
      store.kempston,
    );
    onCleanup(detach);
    onCleanup(store.kempston.attach());
  });
  return (
    <main class="app">
      <div class="file-drop-overlay" aria-hidden="true">
        Drop tape, disk, snapshot or ZIP files to add to Files
      </div>
      <AppShell />
      <Show when={store.error()}>
        {(message) => (
          <div class="error-banner" role="alert">
            <span>{message()}</span>
            <button
              type="button"
              class="error-dismiss"
              onClick={() => store.clearError()}
            >
              Dismiss
            </button>
          </div>
        )}
      </Show>
      <div class="section-column">
        <SettingsSection />
        <MachineSection />
        <VideoSection />
        <KeyboardSection />
        <SoundSection />
        <TapeSection />
        <TrdosSection />
        <SnapshotSection />
        <FilesSection />
        <KempstonSection />
      </div>
      <footer class="app-footer">
        <span>
          {store.rom()?.bytes.length === 32768 ? "128K" : "48K"} RAM ·{" "}
          {store.machineModel() === "lviv"
            ? "Lviv contention"
            : "no contention"}{" "}
          · {store.videoPreset().label} video ·{" "}
          {rasterTiming(store.videoPreset()).frameHz.toFixed(3)} Hz derived
          raster
        </span>
        <span>ROM I/O and timing are emulated in the machine core.</span>
      </footer>
    </main>
  );
};
