import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Index,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import type { DiskDrive } from "../../devices/betaDisk";
import { trdBoot } from "../../files/trd";
import { useStore } from "../../store";
import { SectionFrame } from "../frame";

function DiskChangeDialog() {
  const store = useStore();
  const drive = () => store.diskChangePendingDrive() ?? 0;
  let dialog!: HTMLDialogElement;
  // Files can request a replacement while the TR-DOS panel is off screen.
  onMount(() => dialog.showModal());
  onCleanup(() => dialog.close());
  return (
    <dialog
      ref={dialog}
      class="disk-change-dialog"
      aria-labelledby="disk-change-title"
      aria-describedby="disk-change-message"
      onCancel={(event) => {
        event.preventDefault();
        store.resolveDiskChange("cancel");
      }}
    >
      <h3 id="disk-change-title">
        Drive {drive() === 1 ? "B" : "A"} has changes
      </h3>
      <p id="disk-change-message">
        Download a copy of <strong>{store.disks()?.[drive()].name}</strong>{" "}
        before continuing? If you discard, you’ll lose the unsaved changes.
      </p>
      <div class="media-actions">
        <button
          class="btn"
          type="button"
          onClick={() => store.resolveDiskChange("cancel")}
        >
          Cancel
        </button>
        <button
          class="btn btn-danger"
          type="button"
          onClick={() => store.resolveDiskChange("discard")}
        >
          Discard
        </button>
        <button
          class="btn btn-accent"
          type="button"
          onClick={() => store.resolveDiskChange("download")}
        >
          Download
        </button>
      </div>
    </dialog>
  );
}

export function TrdosSection() {
  const store = useStore();
  const [open, setOpen] = createSignal(0);
  const patchHint = () =>
    `${store.dosRomPatched() ? "Already patched. " : ""}TR-DOS ROM patch at 3C30h–3C32h. DB 1F C9 reads port 1Fh into A, then returns.`;
  const needsRom = createMemo(() =>
    store.disks()?.some((disk) => disk.romRequired),
  );
  createEffect(
    on([store.diskChangePending, needsRom], () => {
      if (store.diskChangePending() || needsRom()) setOpen((n) => n + 1);
    }),
  );
  let input!: HTMLInputElement;
  const drives: readonly DiskDrive[] = [0, 1];
  return (
    <SectionFrame
      title="TR-DOS"
      subtitle="Beta Disk · drives A / B"
      openRequest={open()}
      actions={
        <div class="media-header-drives">
          <For each={drives}>
            {(drive) => {
              const disk = () => store.disks()?.[drive];
              const boot = createMemo(() => trdBoot(disk()?.catalog ?? []));
              return (
                <Show when={disk()?.id}>
                  <div class="media-header-drive">
                    <span
                      class="media-header-name"
                      classList={{ "is-modified": disk()?.dirty }}
                      title={
                        disk()?.dirty
                          ? `${disk()?.name} · Unsaved changes`
                          : disk()?.name
                      }
                    >
                      {drive === 0 ? "A" : "B"}: {disk()?.name}
                    </span>
                    <Show when={boot()}>
                      {(file) => (
                        <button
                          class="btn"
                          type="button"
                          aria-label={`Run drive ${drive === 0 ? "A" : "B"}`}
                          disabled={
                            store.filesBusy() ||
                            (!store.dosRom() && !!file().warning)
                          }
                          title={!store.dosRom() ? file().warning : undefined}
                          onClick={() =>
                            void store.runDisk(file().index, drive)
                          }
                        >
                          Run
                        </button>
                      )}
                    </Show>
                  </div>
                </Show>
              );
            }}
          </For>
        </div>
      }
    >
      <div class="media-content">
        <div class="disk-drives">
          <For each={drives}>
            {(drive) => {
              const label = drive === 0 ? "Drive A" : "Drive B";
              const disk = () => store.disks()?.[drive];
              return (
                <fieldset
                  class="disk-drive rom-slot"
                  classList={{
                    "disk-drive-a": drive === 0,
                    "disk-drive-b": drive === 1,
                    "is-modified": disk()?.dirty,
                  }}
                  aria-label={label}
                >
                  <legend>{label}</legend>
                  <div class="media-actions">
                    <button
                      class="btn"
                      type="button"
                      disabled={store.filesBusy() || !store.machine()}
                      onClick={() => void store.createDisk(drive)}
                    >
                      New
                    </button>
                    <Show when={disk()?.id}>
                      <button
                        class="btn"
                        type="button"
                        disabled={store.filesBusy()}
                        onClick={() => void store.ejectDisk(drive)}
                      >
                        Eject
                      </button>
                      <button
                        class="btn"
                        type="button"
                        disabled={store.filesBusy()}
                        onClick={() => void store.downloadDisk(drive)}
                      >
                        Download TRD
                      </button>
                    </Show>
                  </div>
                  <Show
                    when={disk()?.id}
                    fallback={
                      <p class="media-empty">
                        No disk mounted. Mount a TRD or SCL image from Files.
                      </p>
                    }
                  >
                    <p class="media-name">{disk()?.name}</p>
                    <p class="media-status" role="status">
                      {disk()?.catalog.length ?? 0}{" "}
                      {disk()?.catalog.length === 1 ? "file" : "files"}
                      {disk()?.dirty
                        ? " · Modified — download to keep changes"
                        : ""}
                    </p>
                    <div class="media-catalog">
                      <table>
                        <caption>{label} catalog</caption>
                        <thead>
                          <tr>
                            <th>File</th>
                            <th>Type</th>
                            <th>Bytes</th>
                            <th>Action</th>
                          </tr>
                        </thead>
                        <tbody>
                          <Index each={disk()?.catalog}>
                            {(file) => (
                              <tr
                                classList={{ "is-modified": file().modified }}
                              >
                                <td>
                                  {file().name}.{file().ext}
                                  <Show when={file().modified}>
                                    <small class="file-modified">
                                      {" "}
                                      · Unsaved
                                    </small>
                                  </Show>
                                </td>
                                <td>
                                  {file().ext === "B"
                                    ? "BASIC"
                                    : file().ext === "C"
                                      ? "CODE"
                                      : file().ext}
                                </td>
                                <td>
                                  {file().ext === "B"
                                    ? file().parameter
                                    : file().length}
                                </td>
                                <td>
                                  <Show when={file().ext === "B"}>
                                    <button
                                      class="btn"
                                      type="button"
                                      disabled={
                                        store.filesBusy() ||
                                        (!store.dosRom() && !!file().warning)
                                      }
                                      title={
                                        !store.dosRom()
                                          ? file().warning
                                          : undefined
                                      }
                                      onClick={() =>
                                        void store.runDisk(file().index, drive)
                                      }
                                    >
                                      Run
                                    </button>
                                  </Show>
                                </td>
                              </tr>
                            )}
                          </Index>
                        </tbody>
                      </table>
                    </div>
                  </Show>
                </fieldset>
              );
            }}
          </For>
        </div>
        <div class="media-actions disk-actions">
          <button
            class="btn"
            type="button"
            disabled={store.filesBusy() || !store.dosRom() || !store.machine()}
            onClick={() => void store.pressDiskMagic()}
          >
            Magic
          </button>
        </div>
        <div class="rom-controls">
          <div class="rom-controls-heading">
            <h3>TR-DOS ROM</h3>
          </div>
          <input
            ref={input}
            hidden
            type="file"
            accept=".rom,.bin"
            aria-label="Select TR-DOS ROM"
            onChange={(e) => {
              const file = e.currentTarget.files?.[0];
              if (file) void store.importDosRom(file);
              e.currentTarget.value = "";
            }}
          />
          <div class="rom-picker-row">
            <span class="rom-name">
              {store.dosRom()?.name ?? "No TR-DOS ROM"}
            </span>
            <button
              class="btn"
              type="button"
              disabled={store.filesBusy()}
              onClick={() => input.click()}
            >
              Select ROM…
            </button>
            <Show when={store.dosRom()}>
              <button
                class="btn"
                type="button"
                disabled={store.filesBusy()}
                onClick={() => void store.removeDosRom()}
              >
                Remove ROM
              </button>
              <span class="rom-patch-action" title={patchHint()}>
                <button
                  class="btn"
                  type="button"
                  aria-description={patchHint()}
                  disabled={store.filesBusy() || store.dosRomPatched()}
                  onClick={() => void store.patchDosRom()}
                >
                  Patch ROM
                </button>
              </span>
            </Show>
          </div>
          <p class="rom-status" role="status">
            {store.dosRomStatus()}
          </p>
        </div>
        <Show when={needsRom()}>
          <div class="media-notice">
            <p role="alert">You need to provide TR-DOS ROM</p>
            <p>
              Choose a ROM, then press Retry. If it cannot continue, reset and
              load again.
            </p>
            <div class="media-actions">
              <button class="btn" type="button" onClick={() => input.click()}>
                Provide ROM…
              </button>
              <button class="btn" type="button" onClick={() => store.run()}>
                Retry
              </button>
              <button
                class="btn"
                type="button"
                onClick={() => {
                  store.setReset(true);
                  store.setReset(false);
                  store.run();
                }}
              >
                Reset
              </button>
              <button
                class="btn"
                type="button"
                onClick={() => store.coldBoot()}
              >
                Cold boot
              </button>
            </div>
          </div>
        </Show>
        <Show when={store.diskChangePending()}>
          <DiskChangeDialog />
        </Show>
      </div>
    </SectionFrame>
  );
}
export const trdosSection = {
  id: "trdos",
  title: "TR-DOS",
  Body: TrdosSection,
  defaultFolded: false,
};
