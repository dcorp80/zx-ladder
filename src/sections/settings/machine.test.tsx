import { fireEvent, render } from "@solidjs/testing-library";
import { expect, it, vi } from "vitest";
import { createMachine, type Machine } from "../../machine/machine";
import { MemoryBackend } from "../../storage";
import { CONFIG_KEY, loadConfig } from "../../storage/config";
import { createAppStore, StoreProvider } from "../../store";
import { makeFakeLoop } from "../../test/fakes";
import { AppShell } from "../appShell";
import { MachineSection } from "../machine";
import { VideoSection } from "../video";
import { SettingsSection } from ".";

const deps = () => ({
  backend: new MemoryBackend({
    initial: { name: "pair.rom", bytes: new Uint8Array(32768) },
  }),
  machineFactory: createMachine,
  hostLoopFactory: () => makeFakeLoop(),
});

it("switches paused with the matching raster and keeps Turbo across reload", async () => {
  const options = deps();
  const store = await createAppStore(options);
  const view = render(() => (
    <StoreProvider value={store}>
      <AppShell />
      <MachineSection />
      <VideoSection />
      <SettingsSection />
    </StoreProvider>
  ));
  try {
    const model = view.getByRole("combobox", { name: "Machine" });
    const preset = view.getByRole("combobox", { name: "Video preset" });
    const turbo = view.getByRole("checkbox", { name: /Turbo CPU/ });
    const extended = view.getByRole("checkbox", { name: /EFF7/ });
    expect(model).toHaveValue("pentagon");
    expect(model).toHaveAccessibleDescription(/Switching machines clears RAM/);
    expect(view.queryByText(/Switching machines clears RAM/)).toBeNull();
    expect(view.queryByText("Contention")).toBeNull();
    store.setVideoPreset("lviv");
    expect(view.getByText("Pentagon · Lviv raster")).toBeInTheDocument();
    expect(view.queryByRole("checkbox", { name: /Late INT/ })).toBeNull();
    fireEvent.click(turbo);
    fireEvent.click(extended);
    expect(extended).toBeChecked();
    const previous = store.machine() as Machine;
    previous.advancePixels(22);
    previous.memory.write(0x4000, 0x55);
    const screen = view.getByRole("img", { name: "ZX Spectrum screen" });
    const scroll = vi.fn();
    screen.scrollIntoView = scroll;
    store.run();
    fireEvent.change(model, { target: { value: "lviv" } });
    await Promise.resolve();
    expect(scroll).not.toHaveBeenCalled();
    expect(store.screenFocusRequest()).toBe(0);
    expect(store.isRunning()).toBe(false);
    expect(store.machine()).not.toBe(previous);
    const current = store.machine() as Machine;
    expect(current.model).toBe("lviv");
    const late = view.getByRole("checkbox", { name: /Late INT/ });
    expect(late).not.toBeChecked();
    fireEvent.click(late);
    expect(late).toBeChecked();
    expect(view.getByText("Lviv · Late INT")).toBeInTheDocument();
    expect(view.getByText("Contention")).toBeInTheDocument();
    expect(loadConfig().lvivLateInt).toBe(true);
    expect(store.isRunning()).toBe(false);
    expect(current.framePosition).toBe(0);
    expect(current.memory.read(0x4000)).toBe(255);
    expect(preset).toHaveValue("lviv");
    expect(preset).toBeDisabled();
    expect(turbo).toBeDisabled();
    expect(turbo).not.toBeChecked();
    expect(extended).toBeDisabled();
    expect(extended).not.toBeChecked();
    expect(loadConfig().machineModel).toBe("lviv");
    store.setMachineModel("lviv");
    store.setMachineModel("unknown");
    store.setVideoPreset("pentagon");
    store.setExtendedMode(true);
    store.setTurbo(true);
    expect(store.machine()).toBe(current);
    expect(store.videoPreset().id).toBe("lviv");
    expect(store.turbo()).toBe(false);
    expect(store.screenScrollRequest()).toBe(0);
    store.stepFrame();
    expect(view.getByText("0.00% · 0 T")).toBeInTheDocument();
  } finally {
    view.unmount();
    store.dispose();
  }
  const restored = await createAppStore(options);
  try {
    expect(restored.machineModel()).toBe("lviv");
    expect(restored.machine()?.height).toBe(312);
    expect(restored.machine()?.cpu7).toBe(false);
    expect(restored.lateInt()).toBe(true);
    const m = restored.machine() as Machine;
    m.advanceFrame();
    expect(m.video.completed.interrupts[0].start).toBe(4 * 448 + 128);
    restored.setJumpToScreen(false);
    restored.run();
    restored.setMachineModel("pentagon");
    expect(restored.screenScrollRequest()).toBe(0);
    expect(restored.videoPreset().id).toBe("pentagon");
    expect(loadConfig().videoPreset).toBe("pentagon");
    expect(restored.lateInt()).toBe(false);
    expect(restored.machine()?.height).toBe(320);
    expect(restored.machine()?.cpu7).toBe(true);
    expect(restored.isRunning()).toBe(false);
  } finally {
    restored.dispose();
  }
});

it("keeps an existing Lviv raster on Pentagon when a board switch fails", async () => {
  localStorage.setItem(
    CONFIG_KEY,
    JSON.stringify({ version: 1, videoPreset: "lviv", turbo: true }),
  );
  const store = await createAppStore({
    ...deps(),
    machineFactory: (options) => {
      if (options.model === "lviv") throw Error("Failed to start Lviv");
      return createMachine(options);
    },
  });
  try {
    const original = store.machine();
    store.run();
    expect(original?.cpu7).toBe(true);
    expect(original?.height).toBe(312);
    store.setMachineModel("lviv");
    expect(store.error()).toContain("Failed to start Lviv");
    expect(store.machine()).toBe(original);
    expect(store.screenScrollRequest()).toBe(0);
    expect(store.videoPreset().id).toBe("lviv");
    expect(store.isRunning()).toBe(true);
    expect(store.machineModel()).toBe("pentagon");
    expect(loadConfig().machineModel).toBe("pentagon");
  } finally {
    store.dispose();
  }
});
