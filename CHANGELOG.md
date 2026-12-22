# Changelog

## 0.12.0 — 2026-12-23

### Added

- Choose **Pentagon 128 Turbo** or **Lviv 128** in Settings. Switching machines
  cold boots the board with its own video preset and leaves it paused.
  Pentagon remembers its Turbo setting.
- Lviv uses a fixed 448×312 raster, a gated 3.5 MHz CPU clock and contended
  RAM. **Late INT** delays the interrupt by 64 T-states from the next frame.
- The Lviv **Contention** meter reports the percentage and number of T-states
  lost in the last complete frame. The header identifies the machine even
  when Pentagon uses the Lviv raster.
- Highlight disks with unsaved changes in **Files** and **TR-DOS**, even
  for writes outside any file. The catalog highlights files whose sectors
  were written. Downloading a drive's TRD clears its highlights.

### Improved

- Skip redundant clock checks on Lviv and avoid building Pentagon’s video
  read tables for this board.
- Use eight-scanline worker chunks (3,584 pixels) that divide both frame
  lengths evenly.
- Put **Settings** above **Machine** and keep the scroll position when
  switching machines.

### Fixed

- Keep the original machine and unsaved disk changes if cold boot, board
  switching or Spectrum ROM replacement fails during setup. Preserve the
  mounted geometry even if a program has overwritten the TR-DOS system sector.
- Show the unsaved disk prompt in a modal dialog so loading another image
  from **Files** can’t leave controls disabled with the prompt offscreen.

## 0.11.0 — 2026-12-21

### Improved

- Upgrade to `@dcorp80/z80cpu` 1.0.0 and sample its packed `outputPins` on
  each CPU edge, preserving the Pentagon's early memory-write timing.
- Derive bitmap and attribute addresses from the raster counters once per
  eight pixels. Standard and 384×304 video share the same counters and
  pick up changes to the screen bank and display mode between reads.
- Clock FLASH at its raster edge outside the inner pixel loop.

### Fixed

- Route **Magic**, **Take snapshot** and snapshot **Run** through one NMI
  detector. Ignore the discarded fetch and switch ROM only on the confirmed
  opcode read at `0066h`. Snapshot operations preserve the guest stack.
- Suppress memory and I/O requests during RESET and discard stale bus and
  opcode-prefix state on release. Track interrupt mode from actual opcode
  fetches, excluding HALT repeats and the discarded NMI fetch.
- Recheck the bus after the extra Turbo edge so short requests are handled once.
- Finish the current frame before applying a new video preset, including
  when paused or stepping. The last selection wins.

## 0.10.0 — 2026-11-29

### Added

- **Take snapshot** captures the current program through NMI and the Service
  ROM. A running machine keeps running and a paused machine returns to pause.
  Capture is available when TR-DOS is inactive. **Download** saves the capture as SZX.
- Import supported 48K and 128K SNA, Z80 v1–v3 and SZX snapshots through
  **Files**, including snapshots inside ZIP archives. A single imported snapshot
  runs automatically. **Run as M8XXX** handles the ZX-M8XXX SZX layout.
- The **Snapshot** panel displays registers, interrupt state, RAM banks and
  device fields supplied by the format. **Run** restores the mounted snapshot.
- Guest programs can read all eight bits of the paging latch at port `7FFD`. The emulator tracks
  all eight Z80 interrupt-mode opcodes for snapshot capture.

## 0.9.0 — 2026-11-27

### Added

- **Magic** triggers the Beta Disk NMI handler in a supplied TR-DOS ROM. It
  creates a blank disk in drive A when empty and keeps any mounted image.
- **New** in drive A or B creates a formatted, writable 640 KiB TRD. Use
  **Download TRD** to save it, including files written by Magic.
- **Patch ROM** installs `IN A,(1Fh)` and `RET` at `3C30h–3C32h` in the
  browser's saved TR-DOS ROM. The button detects an already patched image.

### Improved

- Move flash tape LOAD/VERIFY, Caps Lock polling and ROM-less DOS calls into
  a dedicated Service device with its own ROM in slot 3. Beta Disk owns native
  DOS paging in slot 2. ROM-less DOS returns without borrowing screen RAM.

### Fixed

- Finish unread Beta Disk sector transfers with Lost Data and INTRQ. This
  lets KACHIRI's loader continue when it waits for completion without reading
  the remaining bytes.
- Read omitted trailing sectors as zero and extend shortened TRD images when
  ROM-less DOS writes to them.

## 0.8.0 — 2026-11-23

### Added

- Add a saved **Border colour delay** number input below Video's **384×304 mode**
  checkbox. Enter an integer from −16 to +16 pixels, or leave it blank to follow
  the preset default. Negative values move border colours earlier; positive
  values move them later. Explicit values survive preset changes, cold boot,
  ROM replacement and browser restarts without changing CPU or audio timing.

### Improved

- Align CPU clock phases without an extra cold-start edge. Apply live Turbo
  changes at the shared falling clock boundary. Supply each CPU memory-read
  result once, in its granted memory slot.
- Service I/O once per nIORQ assertion at slot head or after Turbo's rising edge,
  with interrupt acknowledge selected by nM1. Timestamp FE/beeper and AY events
  at the same unshifted service time.
- Apply the preset's border colour delay only to presentation: one pixel for
  Pentagon and zero for Lviv. Preserve delayed colours across frame and
  audio-batch boundaries.
- Preserve raster and symbol phase when replacing the video preset. Hide its
  first incomplete capture and exclude that interval from CPU-load sampling.
  Retain symbol-clock phase across execution chunks and retried slots.
- Adjust Pentagon horizontal blanking to start at H=62, changing its visible
  crop from 370×304 to 368×304 pixels.
- Use explicit tape-loader completion state for disk bootstrap handoff instead
  of matching a user-visible status message.

### Fixed

- Keep Reset asserted for at least six CPU half-cycles even when released just
  before the sixth edge, while retaining immediate release after a longer hold.

## 0.7.0 — 2026-11-17

### Added

- Independent **ROM0** and **ROM1** file controls with saved source names.
  First use loads the bundled 128K pair; bundled 48K replaces ROM1 only.
  A saved **48K mode** selects ROM1 and locks paging on Reset or Cold boot,
  independently of ROM imports. Keep both ROM pages installed in either mode.
- Global **Mute** and master volume in the Sound header, accessible while folded.
  Apply them to final audio output without changing emulated devices. AY is
  available independently of ROM size and 48K mode; disabling it disconnects
  its ports and silences its output while retaining chip state and time.
- Automatic Load after successfully saving exactly one imported media file,
  including the sole supported member of a ZIP. Disks use drive A and existing
  boot/sole-BASIC selection. Multiple-media imports remain library-only; skipped
  replacements and failed saves do not start loading.
- Folded-header Run shortcuts for tapes with one runnable BASIC program and
  each disk's boot or sole BASIC program, alongside mounted filenames.

### Improved

- Keep Run/Pause, Step frame, Reset and Cold boot in the Machine header. Allow
  Cold boot while running and preserve the running/paused state and mounted
  disks through cold boot and ROM replacement. Run and running Reset release
  open and focus the visible keyboard; Pause and paused Reset leave focus alone.
- Put the keyboard before cursor modes, layout/color selectors and legends.
  Cursor-mode selection returns focus to the visible desktop or compact keyboard.
  Host Shift plus a letter supplies Caps Shift plus that letter while preserving
  punctuation mappings, Caps Lock behavior and independently held inputs.
- Replace mobile mode selectors with CS, SS and Extended toggles. Selecting both
  shifts in either order enters Extended; SS selects its shifted final key.
  Keep existing extended-entry timing and already-held key ownership.
- Start fresh preferences with Pentagon timing and technical fields hidden;
  retain explicitly saved choices. Remove Late INT and the low-byte paging
  override, retaining standard interrupt timing and 128K paging decoding.
- Add saved **Jump to screen on media Run**, enabled by default. Successful
  media Run/autorun can open Video and scroll to it while focusing the keyboard;
  disabling the option preserves Video's folded state and prevents scrolling.
- Preserve Tape/TR-DOS folding during media actions. Place them before Files,
  keep Settings last, use matching drive/ROM panels and make routine ROM
  persistence status less prominent.
- Lower the fresh Beeper volume to 10%; AY remains 20% and master volume 100%.
  Preserve existing saved levels, including earlier Beeper preferences.

### Fixed

- Correct FE input wiring so idle even-port reads return `BFh`: unused D5/D7
  are high and EAR D6 is low, with keyboard switches still driving D0–D4.
- Rewind the mounted user tape on Reset while cancelling automatic loading.
  Internal disk-start resets retain the user's tape position.

## 0.6.0 — 2026-11-16

### Added

- A **Tape** section showing the mounted TAP/TZX filename, Spectrum headers,
  data blocks, sizes, checksum warnings and next-read position. Select a block,
  Rewind or Eject; Files **Mount** inserts a tape without resetting or typing
  into BASIC. Existing **Load** keeps its reset-and-autoload behavior.
- **Run** beside Select on complete BASIC programs. Start from that program's
  header, honor saved autostart lines, and run programs saved without one from
  their first line. A temporary load header preserves the mounted original.
- TR-DOS drive B with independent writable media, catalogs, modified state and
  head positions. **Mount A** / **Mount B** in Files insert TRD/SCL images without
  autoloading; each drive has Run, Eject and Download TRD controls.
- ROM-free drive selection through `#3D13`, BASIC `*"B"` and `B:name` prefixes.
  Running from B retains B for subsequent unprefixed loads, with or without a
  supplied TR-DOS ROM. Both disks and modifications survive cold boot and
  Spectrum ROM replacement.

### Improved

- Use shared typography, action spacing, captions and row dividers in Tape and
  TR-DOS. Drive panels sit side by side on wide screens and stack A above B on
  narrow screens.
- Keep modified-disk decisions specific to the affected drive. Deleting a Files
  entry mounted in both drives confirms changes in both before ejecting either
  copy; cancelling retains the mounted copies and library entry.
- Keep user-mounted tape data separate from the temporary disk startup tape.
  Retain the tape catalog in the UI worker adapter without retransmitting it
  every frame, and bound the cursor at end of tape.
- Preserve in-progress CPU return instructions when mounting, seeking or
  ejecting a tape, and preserve active disk transfers when changing media in
  the other drive.

### Development

- Cover manual BASIC tape loading, selected-program Run, autostart handling,
  source immutability, cancellation, 48K/128K and turbo execution, continuation
  loads, independent disk writes/exports, modified-media decisions and worker
  recreation. Optional local-ROM tests exercise both TR-DOS drives without
  bundling firmware.
- Verify shared media styling and responsive drive ordering in the browser.

## 0.5.7 — 2026-11-16

### Improved

- Use compact worker frame packets containing pixel/attribute planes and active
  border/mode events. Ordinary payloads shrink from 268,834 to 35,884 bytes for
  Pentagon and from 262,114 to 34,988 bytes for Lviv. Grow and reuse transfer
  buffers, receive views and event storage as needed.
- Retain raw attributes with each completed frame's FLASH phase and apply the
  inversion during main-thread rendering. Preserve emulated FLASH timing and
  accurate old-frame repaints; retain capture-time resolution for custom devices
  or timing that changes FLASH within visible content.

### Development

- Extend regression coverage for compact packet growth, dirty-buffer reuse,
  legacy decoding, FLASH phase boundaries, preset changes and worker recycling.
- Record a repeatable Rage demo baseline with verified R startup and matching
  emulated state and visible output across technical-field settings.

## 0.5.6 — 2026-11-15

### Added

- A saved **Show technical fields** option in Video, enabled by default. Turn
  it off to display only the visible screen and border, with sync, blanking and
  the INT overlay hidden. Force the border checkbox on while hidden, preserving
  its previous preference for restoration.
- A black HTML frame around the cropped canvas: 8 px on desktop and 4 px on
  mobile. Preserve responsive sizing, pixelated rendering and keyboard focus.

### Improved

- Skip unused video reads with eligibility cached once per eight-slot symbol.
  Normal mode omits reads under the border; extended mode retains visible
  border data. Preserve fetch phase, live EFF7 address routing and screen paging.
- Keep the original unconditional fetch path for full-raster collection and
  custom devices. Restore full reads after interrupted execution until video
  timing is rephased. Newly visible data after mode changes catches up on the
  next complete frame.

### Development

- Cover cropped geometry, wrapped presets, capture equivalence, exception
  recovery, saved preferences and worker/synchronous propagation. Verify the
  cropped layout in desktop and mobile browsers.
- Confirm loaded Exolon execution gains of approximately 8–15% on the measured
  host, with default-view medians near baseline. These execution measurements
  do not guarantee a paced FPS improvement on other machines.

## 0.5.5 — 2026-11-14

### Fixed

- Remove DC before the playback queue so silent beeper output does not become
  artificial clicks when slow or uneven PCM delivery causes underruns. Preserve
  the existing 20 Hz filter response and its state across blocks and underruns;
  initialize from the next input after an explicit playback reset.
- Fade audio back in over 128 samples after startup or underrun recovery, and
  finish an active fade-out before restarting. Chip synthesis and emulated
  timing are unchanged; execution below real time can still leave audio gaps.

### Development

- Add regression coverage for DC-only streams, interrupted delivery, continuous
  filter state and playback restart fades.
- Native Chrome-on-Windows verification of the reported audio issue remains
  pending.

## 0.5.4 — 2026-11-14

### Improved

- Keep the default eight-slot video-clock countdown local to each execution
  chunk, reducing per-slot dispatch and property writes. Preserve custom clock
  scheduling, chunk boundaries and exception/retry behavior.
- Cache the active normal/extended pixel and attribute address tables when
  mode changes are applied. Preserve immediate guest EFF7 writes and
  frame-boundary handling of running host requests, alongside fetch alternation,
  latches, paging and memory interception.

### Development

- Add regression coverage for fragmented execution, custom clock phases,
  preset changes, exception retries and mode switches between memory fetches.
- Check CPU, RAM, frame/capture, counter and AY state equivalence in browser
  execution benchmarks. Gains depend on workload; cached-table
  results in loaded Exolon were below 1%. Measurements cover execution capacity;
  paced frame rate continues to follow video timing.

## 0.5.3 — 2026-11-13

### Improved

- Compute each paced frame promptly, yielding between bounded worker batches,
  then wait for its accumulated deadline. A two-stage wait reduces presentation
  jitter and avoids artificial gaps while unfinished frames need CPU time.
- Expand captured video into reusable ImageData on the main thread, using
  eight-pixel groups, packed palette writes and precomputed raster spans.
- Use plain arrays for machine-side video data, retaining timed FE border
  events, compact INT endpoints and growable extended-mode transition histories.
  Preserve fetch timing, FLASH and multicolour sampling behavior.
- Reuse capture views and video-memory readers; cache alternate screen pages
  instead of constructing status snapshots during extended-screen fetches.
- Apply running host video configuration changes at frame boundaries while
  retaining immediate EFF7-controlled fetch addressing.

### Development

- Extend browser profiling with renderer-placement and inlining diagnostics,
  plus worker execution-region summaries.

## 0.5.2 — 2026-11-12

### Added

- 384×304 screen mode through EFF7 bit 6, using horizontal/vertical border
  signals for video addressing and companion physical RAM pages 4/6. Apply
  the wiring to both Pentagon and Lviv presets, including 48K configurations.
- A Video checkbox reflecting the live mode bit: checkbox changes and guest
  port writes update the same state, with the latest change taking effect.
  Reset clears the bit; video-preset changes preserve it.
- Disable and uncheck the border-overlay checkbox while extended mode is active,
  retaining its normal-mode preference.

### Fixed

- Separate raw border signals used for addressing from the combined border
  output, delayed by four 3.5 MHz ticks across line and frame boundaries.


## 0.5.1 — 2026-11-11

### Added

- Gluk RTC through DFF7/BFF7 with EFF7 bit-7 access gating, host local time
  refreshed on reads, and BCD/binary and 12/24-hour formats.
- Persist CMOS user RAM (0E–7F) to IndexedDB on writes and restore it on cold
  start; retain it across Reset. Enable RTC by default with a saved Machine
  checkbox below Decode paging.

### Fixed

- Keep TR-DOS catalog Run buttons attached during worker updates so clicks
  complete while emulation is running.
- Reset before starting a disk BASIC program, including expanded-memory
  configurations without the 128K Tape Loader menu.

## 0.5.0 — 2026-11-09

### Added

- Kempston joystick and mouse support.
- Cursor, Sinclair I (67890), Sinclair II (12345) and Kempston keyboard modes.
  Reset and Cold boot restore Cursor. Choose Space, Enter or 0 for fire, with
  optional suppression of the normal Spectrum key.
- Gamepad input enabled by default, with D-pad/left-stick movement and primary
  button fire. Choose a controller when several are connected; hide gamepad
  controls when none are connected. Keyboard Kempston takes exclusive ownership;
  Use gamepad restores Cursor and returns ownership to the selected controller.
- Explicit mouse enable and capture, Capture the mouse on screen clicks only
  when mouse input is enabled and the program has read a mouse port since the
  last Reset or Cold boot. Otherwise, screen clicks only give keyboard focus.
  Explicit Capture mouse remains available, the browser's standard release
  gesture, and a saved left/right button swap option.
- A mouse-port access hint without automatic capture.

## 0.4.0 — 2026-11-06

### Added

- Beta Disk disk emulation on 48K and 128K machines, with drive A, sector
  reads/writes, seek/step, multisector transfers and DOS ROM paging.
- **Basic TRD and SCL loading without a TR-DOS ROM.** Support BASIC disk LOAD/RUN
  through `#3D03`, decimal and literal VAL CODE arguments, and a subset of the
  `#3D13` API for common loaders, including banked RAM loads.
- Import TRD and SCL files directly or inside ZIPs through Files and drag-and-drop.
  Support shortened TRDs; convert SCL to TRD on loading while retaining the
  original archive bytes in the library.
- TR-DOS section with disk catalog, automatic `boot.B` or sole-BASIC startup,
  per-file Run, Eject and TRD download. Writes change a session copy; modified
  eject/replacement/deletion offers Download, Discard or Cancel.
- Select, persist and remove a user-provided TR-DOS ROM independently of Spectrum
  firmware. Unsupported ROM-free operations pause with a visible ROM-required
  message and recovery actions. TR-DOS firmware is not bundled.

### Changed

- Latch all ordinary CPU port reads and writes once on the qualified nIORQ
  high-to-low transition. Hold read data on the CPU bus through sampling and WAIT.
- Retain mounted disk data and modifications across Reset, Cold boot and Spectrum
  ROM replacement. Deleting a mounted disk's Files entry also ejects it.
- Allow ROM-free BASIC files with missing autostart trailers and embedded machine
  code while retaining file bounds checks. Accept either SCL checksum byte order;
  missing or mismatched checksums produce warnings.

### Fixed

- Match TR-DOS next-sector pointers for packed BASIC allocations and exact-sector
  file lengths, allowing Atarin and AcrossTheEdge fix3 loaders to progress without
  a TR-DOS ROM.
- Keep tape and Caps Lock instruction overlays inactive while DOS owns ROM space.
- Make ROM-required stops visible in the main error banner and Machine status,
  expand TR-DOS recovery controls, and explain blocked Run/Step actions.

## 0.3.0 — 2026-11-05

### Added

- Expand the 48K machine with 128K RAM paging, two ROM pages, independent screen
  RAM selection, paging lock, and reset with RAM retention. Keep 48K mode available.
- Bundle the 128K ROM. Accept complete 32 KiB ROM pairs or pair a selected
  16 KiB 128K ROM with the bundled 48K firmware; persist both pages together.
- Show the selected RAM page, ROM page, and screen page in Machine.
- Support flash loading from the bundled 128K Tape Loader menu through keyboard
  input and CPU-executed returns. Preserve the tape cursor across ROM paging,
  load into the selected RAM bank, and honor TZX 48K-only stops by machine mode.
- Add AY-3-8912 sound on 128K machines: register readback, tone, noise, envelopes,
  and timestamped write/reset capture, running at a fixed 1.75 MHz independently
  of CPU turbo.
- Add AY enable, volume, ABC/ACB/Mono stereo routing, and middle-channel mix
  controls. Mix AY and beeper in the worker and deliver pooled stereo PCM through
  AudioWorklet; retain chip state when playback is muted.

### Changed

- Decode paging with A15=0 and A1=0 by default, and accept AY port aliases.
  Retain the saved low-byte FD paging override; even-port reads retain
  FE/keyboard priority.
- Commit CPU I/O writes once on nWR assertion, preserving repeated identical
  writes and their timestamps.
- Replace per-pixel FE capture/audio scanning with one shared, preallocated
  time/value history. Expand colour changes into border spans and integrate
  bit-4 changes for beeper audio while preserving sampling phase.

### Fixed

- Support the paging and AY aliases used by Rage and EyeAche, allowing both demos
  to advance beyond their previous failures.
- Align the cold-start 3.5 MHz CPU clock with raster boundaries, removing the
  one-pixel border-to-paper gap in pent128.tap.

## 0.2.2 — 2026-11-04

- Compile direct memory dispatch for fully covered pages without interceptors.
  Support conditional, prioritized memory interceptors with pass-through reads
  and writes, retaining backing-memory ROM protection and partial-page decoding.

- Smooth CPU load over 16 frames and throttle running Machine meters to 320 ms.
  Pause bypasses the display throttle and publishes the acknowledged stopped state.

- Flatten raster execution to one resumable frame-position loop and precompute
  INT/FLASH trigger positions when video timing changes.
- Replace full-raster INT capture planes with preallocated start/end intervals,
  preserving ACK timing, frame-boundary clipping and the orange overlay.
- Add CPU load to Machine: the percentage of 7 MHz slots outside HALT in the
  last 16-frame window, independent of host CPU usage and free-run speed.

- Cache stable machine references during execution chunks.
- Accumulate the Ticks meter from processed-slot deltas outside the inner loop.
  Preserve totals through video-preset changes, warm reset, and rejected video
  frames; clear them on cold boot. Update browser profiling to use these deltas.
- Name the worker execution-budget and scheduling-delay constants.

## 0.2.1 — 2026-11-03

### Maintenance

- Updated dependencies to their latest compatible versions including latest CPU
  core fixes.

## 0.2.0 — 2026-10-30

### Performance

- Move CPU execution, devices, tape loading, raster capture and rendering into a
  dedicated Web Worker, keeping the UI responsive during emulation and free run.
- Bound execution batches and reuse display/audio transfer buffers. Reject stale
  presentation data after reset or configuration changes and keep message queues
  bounded.
- Reuse canvas ImageData and skip uploads when no completed frame or display
  setting has changed. Present only the latest available frame during catch-up.
- Retain the synchronous adapter when Worker is unavailable. Worker failures stop
  execution and report an error without silently replacing the machine state.

### Added

- Acknowledged pause, raster-slot stepping and memory inspection as foundations
  for a future debugger; debugger UI and breakpoints are not included yet.
- Repeatable browser profiling tool for throughput, worker/main-thread CPU
  samples, canvas upload cost and command round trips. Performance results depend
  on the host, browser and emulated workload; no universal speedup is claimed.
- Bundled, separately copyrighted 48K ROM with its redistribution notice.
  First visit saves it to browser storage; existing selected ROMs take priority.
- Published demo link, project inspirations and hardware-like simulation
  attribution in README.

## 0.1.0 — 2026-10-30

Initial release of ZX Ladder.

### Added

- Clock-edge Z80 emulation with 48K RAM, user-supplied 16 KiB ROM, warm reset,
  cold boot, frame stepping, live CPU turbo, and maximum-speed free run.
- Pentagon and Lviv video presets with timed pixel/attribute fetches, full-raster
  border capture, FLASH, FPS display, and an orange INT activity overlay.
- FE bit-4 beeper through AudioWorklet, with volume and mute controls. Default
  volume is 20%; free run and pause mute playback.
- MacBook Pro ISO and full-size PC host keyboard layouts, Spectrum legends,
  combined keys, extended sequences, and 48K ROM Caps Lock synchronization.
- Compact 40-key mobile keyboard with Normal, CS, SS, Extended, and Extended + SS
  selectors, plus independent keyboard color preferences.
- Persistent ROM and TAP/TZX file library, ZIP import, overwrite confirmation,
  and flash loading through ROM interception without restoring CPU state.
- System/light/dark themes, saved configuration, persistent section folding,
  and paused startup when restoring a saved ROM.
- Visible application version and build identifier.
- GitHub CI checks and tag-triggered/manual GitHub Pages deployment.

### Current scope

- Late INT is experimental and disabled in the UI for both presets.
- No memory contention, 128K paging, disk controller, snapshots, AY sound,
  or tape pulse playback. TZX support covers the documented flash-load subset.
- tape images are not bundled.
