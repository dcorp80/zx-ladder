import { render } from "@solidjs/testing-library";
import { expect, it } from "vitest";
import { parseSnapshot } from "../../files/snapshot";
import { MemoryBackend } from "../../storage/memory";
import { createAppStore, StoreProvider } from "../../store";
import { makeFakeLoop, makeFakeMachine } from "../../test/fakes";
import { SnapshotSection } from "./index";

it("offers Download only while the current snapshot is a capture", async () => {
  const bytes = new Uint8Array(30 + 49152);
  bytes[7] = 0x80; // Z80 v1, PC = 8000h
  const image = await parseSnapshot(bytes, "game.z80");
  const store = await createAppStore({
    backend: new MemoryBackend(),
    loadBundledRom: async () => ({
      name: "test",
      bytes: new Uint8Array(16384),
      updatedAt: 0,
    }),
    machineFactory: () => ({
      ...makeFakeMachine(),
      takeSnapshot: () => image,
      runSnapshot() {},
    }),
    hostLoopFactory: () => makeFakeLoop(),
  });
  const panel = render(() => (
    <StoreProvider value={store}>
      <SnapshotSection />
    </StoreProvider>
  ));
  const download = () => panel.queryByRole("button", { name: "Download" });
  try {
    expect(download()).toBeNull();
    await store.takeSnapshot();
    expect(download()).toBeVisible();
    await store.runSnapshot();
    expect(download()).toBeVisible();
    await store.importFiles([new File([bytes], "game.z80")]);
    expect(panel.getByText("game.z80")).toBeVisible();
    expect(download()).toBeNull();
    await store.takeSnapshot();
    expect(download()).toBeVisible();
  } finally {
    panel.unmount();
    store.dispose();
  }
});
