import { createMemo, createSignal, For, Show } from "solid-js";
import { snapshotFile } from "../../files/snapshot";
import { useStore } from "../../store";
import { SectionFrame } from "../frame";
export function FilesSection() {
  const store = useStore();
  let input!: HTMLInputElement;
  const [replacements, setReplacements] = createSignal<string[]>([]);
  const groups = () => [...new Set(store.files().map((f) => f.group))];
  // Only invalidate library rows when a modified copy changes identity.
  const dirtyFile = (drive: 0 | 1) =>
    createMemo(() => {
      const disk = store.disks()?.[drive];
      return disk?.dirty ? disk.id : undefined;
    });
  const dirtyA = dirtyFile(0);
  const dirtyB = dirtyFile(1);
  const modifiedDrives = (id: string) => {
    if (dirtyA() === id) return dirtyB() === id ? "A and B" : "A";
    return dirtyB() === id ? "B" : undefined;
  };
  const collisions = () =>
    store
      .pendingImport()
      ?.files.filter((f) => store.files().some((old) => old.id === f.id)) ?? [];
  return (
    <SectionFrame
      title="Files"
      subtitle="Tape, disk and snapshot library"
      actions={
        <>
          <input
            ref={input}
            hidden
            type="file"
            multiple
            accept=".tap,.tzx,.trd,.scl,.sna,.z80,.szx,.zip"
            aria-label="Add TAP, TZX, TRD, SCL or ZIP files"
            onChange={(e) => {
              void store.importFiles(Array.from(e.currentTarget.files ?? []));
              e.currentTarget.value = "";
            }}
          />
          <button
            type="button"
            class="btn"
            disabled={store.filesBusy() || !!store.pendingImport()}
            onClick={() => input.click()}
          >
            Add…
          </button>
        </>
      }
    >
      <p class="file-status" role="status">
        {store.filesBusy() ? "Working…" : store.filesMessage()}
      </p>
      <Show when={store.pendingImport()}>
        <fieldset class="file-confirm" aria-label="Confirm file replacements">
          <p>
            These files already exist. Select files to replace; unchecked files
            will be skipped.
          </p>
          <For each={collisions()}>
            {(file) => (
              <label>
                <input
                  type="checkbox"
                  checked={replacements().includes(file.id)}
                  onChange={(e) =>
                    setReplacements((ids) =>
                      e.currentTarget.checked
                        ? [...ids, file.id]
                        : ids.filter((id) => id !== file.id),
                    )
                  }
                />
                {file.group ? `${file.group} / ` : ""}
                {file.name}
              </label>
            )}
          </For>
          <div class="file-actions">
            <button
              type="button"
              class="btn"
              disabled={store.filesBusy()}
              onClick={() => {
                void store.confirmImport(replacements());
                setReplacements([]);
              }}
            >
              Import selected
            </button>
            <button
              type="button"
              class="btn"
              disabled={store.filesBusy()}
              onClick={() => {
                store.cancelImport();
                setReplacements([]);
              }}
            >
              Cancel
            </button>
          </div>
        </fieldset>
      </Show>
      <Show
        when={store.files().length}
        fallback={
          <p>
            Add or drop TAP, TZX, TRD, SCL, SNA, Z80, SZX and ZIP files anywhere
            in the emulator.
          </p>
        }
      >
        <For each={groups()}>
          {(group) => (
            <div class="file-group">
              <Show when={group || groups().length > 1}>
                <h3>{group ?? "Individual files"}</h3>
              </Show>
              <For each={store.files().filter((f) => f.group === group)}>
                {(file) => (
                  <div
                    class="file-row"
                    classList={{ "is-modified": !!modifiedDrives(file.id) }}
                  >
                    <div class="file-name">
                      <strong>{file.name}</strong>
                      <small>
                        {file.size < 1024
                          ? `${file.size} bytes`
                          : `${(file.size / 1024).toFixed(1)} KiB`}
                        {file.warning ? ` · ${file.warning}` : ""}
                        <Show when={modifiedDrives(file.id)}>
                          {(drives) => (
                            <span class="file-modified">
                              {" "}
                              · Unsaved on {drives()}
                            </span>
                          )}
                        </Show>
                      </small>
                    </div>
                    <div class="file-actions">
                      <Show when={/\.(tap|tzx)$/i.test(file.name)}>
                        <button
                          type="button"
                          class="btn"
                          disabled={store.filesBusy() || !store.machine()}
                          onClick={() => void store.mountFile(file.id)}
                        >
                          Mount
                        </button>
                      </Show>
                      <Show when={/\.(trd|scl)$/i.test(file.name)}>
                        <button
                          type="button"
                          class="btn"
                          disabled={store.filesBusy() || !store.machine()}
                          onClick={() => void store.mountDiskFile(file.id, 0)}
                        >
                          Mount A
                        </button>
                        <button
                          type="button"
                          class="btn"
                          disabled={store.filesBusy() || !store.machine()}
                          onClick={() => void store.mountDiskFile(file.id, 1)}
                        >
                          Mount B
                        </button>
                      </Show>
                      <button
                        type="button"
                        class="btn"
                        disabled={store.filesBusy() || !store.machine()}
                        onClick={() => void store.loadFile(file.id)}
                      >
                        {snapshotFile(file.name) ? "Run" : "Load"}
                      </button>
                      <Show when={/\.szx$/i.test(file.name)}>
                        <button
                          type="button"
                          class="btn"
                          title="Use the ZX-M8XXX HALT and port layout"
                          disabled={store.filesBusy() || !store.machine()}
                          onClick={() => void store.loadFile(file.id, true)}
                        >
                          Run as M8XXX
                        </button>
                      </Show>
                      <button
                        type="button"
                        class="btn"
                        disabled={store.filesBusy() || !!store.pendingImport()}
                        onClick={() => void store.deleteFile(file.id)}
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                )}
              </For>
            </div>
          )}
        </For>
      </Show>
      <p class="muted">
        Flash loading supports the standard 48K loader and the bundled 128K Tape
        Loader menu. Custom tape loaders need pulse playback, which is not
        available yet.
      </p>
    </SectionFrame>
  );
}
export const filesSection = {
  id: "files",
  title: "Files",
  Body: FilesSection,
  defaultFolded: false,
};
