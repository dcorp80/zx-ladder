import { fireEvent, render } from "@solidjs/testing-library";
import { expect, it } from "vitest";
import { createMachine } from "../../machine/machine";
import { loadConfig } from "../../storage/config";
import { MemoryBackend } from "../../storage/memory";
import { createAppStore, StoreProvider } from "../../store";
import { makeFakeLoop } from "../../test/fakes";
import { VideoSection } from ".";

it("saves signed border delays and restores preset defaults when cleared", async () => {
  const store = await createAppStore({
    backend: new MemoryBackend({
      initial: { name: "test.rom", bytes: new Uint8Array(16384) },
    }),
    machineFactory: createMachine,
    hostLoopFactory: () => makeFakeLoop(),
  });
  const view = render(() => (
    <StoreProvider value={store}>
      <VideoSection />
    </StoreProvider>
  ));
  try {
    const machine = store.machine();
    const delay = view.getByRole("spinbutton", { name: "Border colour delay" });
    expect(delay).toHaveValue(null);
    expect(delay).toHaveAttribute("min", "-16");
    expect(delay).toHaveAttribute("max", "16");
    expect(delay).toHaveAttribute("placeholder", "1");
    expect(delay).toHaveAccessibleDescription(
      /Leave empty for the preset default \(1 px\)/,
    );
    const mode = view.getByRole("checkbox", {
      name: "384×304 mode (EFF7 bit 6)",
    });
    expect(mode.closest("label")?.nextElementSibling).toBe(
      delay.closest("label"),
    );
    for (const value of [0, 1, -15, 15, -16, 16]) {
      fireEvent.change(delay, { target: { value: String(value) } });
      expect(delay).toHaveValue(value);
      expect(store.borderSampleOffset()).toBe(value);
      expect(machine?.borderSampleOffset).toBe(value);
      expect(store.machine()).toBe(machine);
      expect(loadConfig().borderSampleOffset).toBe(value);
    }
    for (const value of [17, -17, 255, -255, 0.5]) {
      fireEvent.change(delay, { target: { value: String(value) } });
      expect(delay).toBeInvalid();
      expect(store.borderSampleOffset()).toBe(16);
      expect(loadConfig().borderSampleOffset).toBe(16);
    }
    fireEvent.change(delay, { target: { value: "-16" } });
    fireEvent.change(view.getByRole("combobox", { name: "Video preset" }), {
      target: { value: "lviv" },
    });
    expect(delay).toHaveValue(-16);
    expect(machine?.borderSampleOffset).toBe(-16);
    fireEvent.change(delay, { target: { value: "" } });
    expect(delay).toHaveValue(null);
    expect(delay).toHaveAttribute("placeholder", "0");
    expect(delay).toBeValid();
    expect(machine?.borderSampleOffset).toBe("preset");
    expect(loadConfig().borderSampleOffset).toBe("preset");
  } finally {
    view.unmount();
    store.dispose();
  }
});
