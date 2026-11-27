import { readFileSync } from "node:fs";
import { fireEvent, render, waitFor } from "@solidjs/testing-library";
import { expect, it, vi } from "vitest";
import { fileId } from "../../files/library";
import { createMachine, type Machine } from "../../machine/machine";
import { MemoryBackend } from "../../storage";
import { createAppStore, StoreProvider } from "../../store";
import { makeFakeLoop } from "../../test/fakes";
import { sclFixture } from "../../test/scl";
import { diskFixture } from "../../test/trd";
import { TrdosSection } from ".";

const file = (name: string, bytes: Uint8Array) =>
  ({
    name,
    size: bytes.length,
    arrayBuffer: async () => bytes.slice().buffer,
  }) as File;
async function seedMedia(
  backend: MemoryBackend,
  name: string,
  bytes: Uint8Array,
) {
  await backend.putFiles([
    {
      id: fileId(null, name),
      name,
      bytes,
      group: null,
      size: bytes.length,
      updatedAt: 0,
      warning: "",
    },
  ]);
}
it("patches only 3C30h–3C32h of the active TR-DOS ROM and restores the patch after reload", async () => {
  const backend = new MemoryBackend({
    persistent: true,
    initial: { name: "spectrum.rom", bytes: new Uint8Array(32768) },
  });
  const runtime = {
    backend,
    machineFactory: createMachine,
    hostLoopFactory: () => makeFakeLoop(),
  };
  const mount = async () => {
    const store = await createAppStore(runtime);
    const view = render(() => (
      <StoreProvider value={store}>
        <TrdosSection />
      </StoreProvider>
    ));
    return { store, view };
  };

  const source = new Uint8Array(16384).fill(0xff);
  const expected = source.slice();
  expected.set([0xdb, 0x1f, 0xc9], 0x3c30);
  const { store, view } = await mount();
  try {
    expect(view.queryByRole("button", { name: "Patch ROM" })).toBeNull();
    await store.importDosRom(file("trdos.rom", source));
    const original = store.dosRom();
    const machine = store.machine() as Machine;
    machine.disk.dosEnabled = true;
    const patch = view.getByRole("button", { name: "Patch ROM" });
    expect(view.getByRole("button", { name: "Remove ROM" })).toAppearBefore(
      patch,
    );
    expect(patch).toBeEnabled();
    expect(patch.parentElement).toHaveAttribute(
      "title",
      expect.stringContaining("3C30h–3C32h. DB 1F C9"),
    );

    fireEvent.click(patch);
    await waitFor(() => expect(store.filesBusy()).toBe(false));
    expect(patch).toBeDisabled();
    expect(patch.parentElement).toHaveAttribute(
      "title",
      expect.stringContaining("Already patched."),
    );
    expect(original?.bytes).toEqual(source);
    expect(store.machine()).toBe(machine);
    expect(machine.memory.read(0x3c30)).toBe(0xdb);
    expect(machine.memory.read(0x3c31)).toBe(0x1f);
    expect(machine.memory.read(0x3c32)).toBe(0xc9);
    expect(await backend.loadRom("trdos")).toMatchObject({
      name: "trdos.rom",
      bytes: expected,
    });
  } finally {
    view.unmount();
    store.dispose();
  }

  const restored = await mount();
  try {
    expect(restored.store.dosRom()?.bytes).toEqual(expected);
    expect(
      restored.view.getByRole("button", { name: "Patch ROM" }),
    ).toBeDisabled();
    await restored.store.removeDosRom();
    expect(
      restored.view.queryByRole("button", { name: "Patch ROM" }),
    ).toBeNull();
  } finally {
    restored.view.unmount();
    restored.store.dispose();
  }
});

it("shows catalog, protects dirty deletion, retains media on cold boot and persists independent ROM", async () => {
  const backend = new MemoryBackend({
    persistent: true,
    initial: {
      name: "48.rom",
      bytes: new Uint8Array(readFileSync("public/roms/48.rom")),
    },
  });
  await seedMedia(backend, "test.trd", diskFixture());
  const store = await createAppStore({
    backend,
    machineFactory: createMachine,
    hostLoopFactory: () => makeFakeLoop(),
  });
  store.set48kMode(true);
  store.setReset(true);
  store.setReset(false);
  const mounted = render(() => (
    <StoreProvider value={store}>
      <TrdosSection />
    </StoreProvider>
  ));
  try {
    const magic = mounted.getByRole("button", { name: "Magic" });
    expect(magic).toBeDisabled();
    expect(mounted.getByRole("group", { name: "Drive B" })).toAppearBefore(
      magic,
    );
    expect(magic).toAppearBefore(
      mounted.getByRole("heading", { name: "TR-DOS ROM" }),
    );
    const id = store.files()[0].id;
    await store.loadFile(id);
    expect(mounted.getByText("boot.B")).toBeInTheDocument();
    const machine = store.machine() as Machine;
    machine.disk.image[5000] = 77;
    machine.disk.changed();
    store.refresh();
    const deleting = store.deleteFile(id);
    await waitFor(() =>
      expect(mounted.getByRole("dialog")).toBeInTheDocument(),
    );
    fireEvent.click(mounted.getByRole("button", { name: "Cancel" }));
    await deleting;
    expect(store.disk()?.id).toBe(id);
    expect(store.files()).toHaveLength(1);
    store.coldBoot();
    await waitFor(() => expect(store.machine()).not.toBe(machine));
    await waitFor(() => expect(store.disk()?.id).toBe(id));
    expect((store.machine() as Machine).disk.image[5000]).toBe(77);
    expect(store.disk()?.dirty).toBe(true);
    const removing = store.deleteFile(id);
    await waitFor(() => expect(store.diskChangePending()).toBe(true));
    store.resolveDiskChange("discard");
    await removing;
    expect(store.files()).toHaveLength(0);
    expect(store.disk()?.id).toBe("");
    await store.importDosRom(file("trdos.rom", new Uint8Array(16384)));
    expect(magic).toBeEnabled();
    fireEvent.click(magic);
    expect((store.machine() as Machine).cpu.snapshot().nmiPending).toBe(true);
    await waitFor(() => expect(store.disks()?.[0].name).toBe("blank-a.trd"));
    expect((await backend.loadRom())?.name).toBe("48.rom");
    expect((await backend.loadRom("trdos"))?.name).toBe("trdos.rom");
    const restored = await createAppStore({
      backend,
      machineFactory: createMachine,
      hostLoopFactory: () => makeFakeLoop(),
    });
    expect(restored.dosRom()?.name).toBe("trdos.rom");
    restored.dispose();
    const active = store.machine() as Machine;
    active.mountDisk(diskFixture(), "retained", "retained.trd", false);
    active.disk.image[5000] = 93;
    active.disk.changed();
    active.disk.dosEnabled = true;
    expect(active.memory.banks[0]).toBe(active.disk.rom);
    store.refresh();
    fireEvent.click(mounted.getByRole("button", { name: "Remove ROM" }));
    await waitFor(() => expect(store.dosRom()).toBeNull());
    expect(magic).toBeDisabled();
    expect(
      mounted.queryByRole("button", { name: "Remove ROM" }),
    ).not.toBeInTheDocument();
    expect(await backend.loadRom("trdos")).toBeNull();
    expect((await backend.loadRom())?.name).toBe("48.rom");
    expect(active.disk.rom).toBeUndefined();
    expect(active.memory.banks[0]).toBe(
      active.memory.romPages[active.memory.romIndex],
    );
    expect(active.disk.image[5000]).toBe(93);
    expect(active.disk.dirty).toBe(true);
    const withoutDos = await createAppStore({
      backend,
      machineFactory: createMachine,
      hostLoopFactory: () => makeFakeLoop(),
    });
    expect(withoutDos.dosRom()).toBeNull();
    withoutDos.dispose();
  } finally {
    mounted.unmount();
    store.dispose();
  }
});
it("reports ROM-required stops through the store and makes Run/Step explain the blocked state", async () => {
  const rom = new Uint8Array(16384);
  rom.set([0xc3, 0, 0x3d]);
  const store = await createAppStore({
    backend: new MemoryBackend({ initial: { name: "test.rom", bytes: rom } }),
    machineFactory: createMachine,
    hostLoopFactory: () => makeFakeLoop(),
  });
  store.set48kMode(true);
  store.setReset(true);
  store.setReset(false);
  const mounted = render(() => (
    <StoreProvider value={store}>
      <TrdosSection />
    </StoreProvider>
  ));
  try {
    fireEvent.click(mounted.getByRole("button", { name: "Collapse TR-DOS" }));
    store.stepFrame();
    expect(store.disk()?.romRequired).toBe(true);
    expect(store.error()).toBe("You need to provide TR-DOS ROM");
    expect(mounted.getByRole("alert")).toHaveTextContent(
      "You need to provide TR-DOS ROM",
    );
    expect(
      mounted.getByRole("button", { name: "Collapse TR-DOS" }),
    ).toHaveAttribute("aria-expanded", "true");
    const position = store.machine()?.framePosition;
    store.clearError();
    store.run();
    expect(store.error()).toBe("You need to provide TR-DOS ROM");
    expect(store.isRunning()).toBe(false);
    store.clearError();
    store.stepFrame();
    expect(store.error()).toBe("You need to provide TR-DOS ROM");
    expect(store.machine()?.framePosition).toBe(position);
    store.setReset(true);
    store.setReset(false);
    expect(store.disk()?.romRequired).toBe(false);
    expect(store.error()).toBeNull();
  } finally {
    mounted.unmount();
    store.dispose();
  }
});

it("loads an SCL as writable TRD and downloads TRD without modifying its library original", async () => {
  const original = sclFixture();
  const backend = new MemoryBackend({
    initial: {
      name: "48.rom",
      bytes: new Uint8Array(readFileSync("public/roms/48.rom")),
    },
  });
  await seedMedia(backend, "original.scl", original);
  const store = await createAppStore({
    backend,
    machineFactory: createMachine,
    hostLoopFactory: () => makeFakeLoop(),
  });
  store.set48kMode(true);
  store.setReset(true);
  store.setReset(false);
  let downloaded = "",
    downloadSize = 0;
  const NativeURL = URL;
  try {
    const id = store.files()[0].id;
    await store.loadFile(id);
    const m = store.machine() as Machine;
    expect(store.error()).toBeNull();
    expect(store.disk()?.catalog[0].name).toBe("boot");
    expect(m.disk.image.length).toBe(655360);
    expect(store.disk()?.id).toBe(id);
    m.disk.image[4096] = 99;
    m.disk.changed();
    store.refresh();
    vi.useFakeTimers();
    vi.stubGlobal(
      "URL",
      class extends NativeURL {
        static createObjectURL(blob: Blob) {
          downloadSize = blob.size;
          return "blob:scl-export";
        }
        static revokeObjectURL() {}
      },
    );
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloaded = this.download;
    });
    await store.downloadDisk();
    vi.runOnlyPendingTimers();
    expect(downloaded).toBe("original-modified.trd");
    expect(downloadSize).toBe(655360);
    expect((await backend.getFile(id))?.bytes).toEqual(original);
    expect(store.disk()?.dirty).toBe(false);
    await store.deleteFile(id);
    expect(store.disk()?.id).toBe("");
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    store.dispose();
  }
});

it("keeps Run attached across worker-style catalog refreshes during a click", async () => {
  const store = await createAppStore({
    backend: new MemoryBackend({
      initial: {
        name: "48.rom",
        bytes: new Uint8Array(readFileSync("public/roms/48.rom")),
      },
    }),
    machineFactory: createMachine,
    hostLoopFactory: () => makeFakeLoop(),
  });
  store.set48kMode(true);
  store.setReset(true);
  store.setReset(false);
  const mounted = render(() => (
    <StoreProvider value={store}>
      <TrdosSection />
    </StoreProvider>
  ));
  try {
    const machine = store.machine() as Machine;
    machine.mountDisk(diskFixture(), "a", "a.trd", false);
    store.refresh();
    const run = mounted.getByRole("button", { name: "Run" });
    const called = vi.spyOn(store, "runDisk").mockResolvedValue();
    fireEvent.mouseDown(run);
    // Worker messages clone every catalog entry even when nothing changed.
    const state = structuredClone(machine.diskStates);
    Object.defineProperty(machine, "diskStates", {
      configurable: true,
      get: () => structuredClone(state),
    });
    store.refresh();
    expect(mounted.getByRole("button", { name: "Run" })).toBe(run);
    expect(run.isConnected).toBe(true);
    fireEvent.mouseUp(run);
    fireEvent.click(run);
    expect(called).toHaveBeenCalledWith(0, 0);
    state[0].catalog[0].name = "changed";
    store.refresh();
    expect(mounted.getByText("changed.B")).toBeInTheDocument();
  } finally {
    mounted.unmount();
    store.dispose();
  }
});
