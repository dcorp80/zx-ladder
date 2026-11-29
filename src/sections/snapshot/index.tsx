import { For, Show } from "solid-js";
import { registerNames, type Snapshot } from "../../files/snapshot";
import { useStore } from "../../store";
import { SectionFrame } from "../frame";

function fields(s: Snapshot) {
  const hex = (n: number, width = 2) =>
    n.toString(16).toUpperCase().padStart(width, "0");
  const rows: Record<string, string> = Object.fromEntries(
    registerNames.map((name, i) => [name, hex(s.words[i], 4)]),
  );
  Object.assign(rows, {
    I: hex(s.i),
    R: hex(s.r),
    IM: String(s.im),
    IFF1: s.iff1 ? "Enabled" : "Disabled",
    IFF2: s.iff2 ? "Enabled" : "Disabled",
    Border: String(s.border),
  });
  if (s.expanded)
    rows["7FFD"] =
      hex(s.latch) +
      " · RAM " +
      (s.latch & 7) +
      " · screen " +
      (s.latch & 8 ? 7 : 5) +
      " · ROM " +
      ((s.latch >> 4) & 1) +
      (s.latch & 32 ? " · locked" : "");
  if (s.format.startsWith("SZX")) rows.HALT = s.halted ? "Yes" : "No";
  if (s.format === "SNA" && s.expanded)
    rows["TR-DOS ROM"] = s.dos ? "Active" : "Inactive";
  if (s.fe !== undefined) rows.FE = hex(s.fe);
  if (s.ay)
    rows[`AY (selected ${s.ay.selected})`] = s.ay.registers
      .map((v) => hex(v))
      .join(" ");
  rows["RAM banks"] = s.pages
    .flatMap((data, i) => (data ? [i] : []))
    .join(", ");
  return Object.entries({ ...rows, ...s.details });
}
export function SnapshotSection() {
  const store = useStore();
  const dos = () => !!store.disks()?.[0].dosEnabled;
  return (
    <SectionFrame
      title="Snapshot"
      subtitle="SNA / Z80 / SZX"
      actions={
        <div class="media-actions">
          <button
            class="btn"
            type="button"
            title={dos() ? "Exit TR-DOS to take a snapshot." : undefined}
            disabled={!store.machine() || store.filesBusy() || dos()}
            onClick={() => void store.takeSnapshot()}
          >
            Take snapshot
          </button>
          <Show when={store.snapshot()}>
            <button
              class="btn"
              type="button"
              disabled={!store.machine() || store.filesBusy()}
              onClick={() => void store.runSnapshot()}
            >
              Run
            </button>
          </Show>
        </div>
      }
    >
      <Show when={store.snapshot()} fallback={<p>No snapshot loaded.</p>}>
        {(current) => (
          <div class="media-content">
            <strong>{current().name}</strong>
            <p>
              {current().image.format} ·{" "}
              {current().image.expanded ? "128K" : "48K"}
            </p>
            <dl class="snapshot-fields">
              <For each={fields(current().image)}>
                {([key, value]) => (
                  <div>
                    <dt>{key}</dt>
                    <dd>{value}</dd>
                  </div>
                )}
              </For>
            </dl>
            <Show when={current().source === "capture"}>
              <button
                type="button"
                class="btn"
                onClick={() => store.downloadSnapshot()}
              >
                Download
              </button>
            </Show>
          </div>
        )}
      </Show>
    </SectionFrame>
  );
}
export const snapshotSection = {
  id: "snapshot",
  title: "Snapshot",
  Body: SnapshotSection,
};
