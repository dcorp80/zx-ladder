# ZX Ladder

ZX Ladder emulates a 48K or 128K ZX Spectrum in the browser. It clocks the
Z80 one half-cycle at a time and shares memory slots between the CPU and video
circuitry. This lets programs change the screen, border and paging mid-frame.

**[Run ZX Ladder](https://dcorp80.github.io/zx-ladder/)** · [What’s new in 0.12.0](CHANGELOG.md)

## Getting started

1. Press **Run** to start with the bundled 128K ROMs. Click the screen or
   on-screen keyboard to type.
2. Drop a tape, disk, snapshot or ZIP onto the window, or choose **Files → Add**.
   A single supported file loads automatically. With several files, choose
   one from **Files**.
3. Use **Pause** to stop and **Step frame** to finish the current frame.
   **Reset** preserves RAM. **Cold boot** clears it.

Choose **Settings → Machine** to switch between **Pentagon 128 Turbo** and
**Lviv 128**. A switch clears RAM, selects the matching video preset and
leaves the machine paused. Lviv pauses its 3.5 MHz CPU clock for video contention.
Pentagon supports both video presets, Turbo and 384×304 mode. Choosing the
Lviv video preset on Pentagon changes raster timing only.

On Lviv, **Contention** shows how many CPU T-states video took in the last
complete frame, out of 69,888. **CPU load** measures time outside HALT.

To start in 48K BASIC, select **48K mode** and press **Reset**. This selects
ROM1 and locks paging. To return to 128K, clear the checkbox and reset.
If you've replaced either ROM, **Use bundled 128K ROM** restores the matching pair.

## Files and media

Imported files and ROMs stay in this browser. **Mount** inserts media without
restarting the machine. **Load** also tries to start the program.

| Media    | Formats             | Starting a program                                                            |
| -------- | ------------------- | ----------------------------------------------------------------------------- |
| Tape     | TAP, TZX            | Choose **Load** or mount and enter `LOAD ""` in BASIC.                        |
| Disk     | TRD, SCL            | **Load** looks for `boot.B` or a single BASIC program in drive A.             |
| Snapshot | SNA, Z80 v1–v3, SZX | **Run** restores a 48K or 128K image with the current speed and video preset. |

Tapes use flash loading through standard ROM routines. Loaders that require
tape pulses are unsupported.

### TR-DOS disks

Common BASIC and sector loads work without a TR-DOS ROM. If a program needs
additional DOS routines, supply your own 16 KiB TR-DOS ROM.

**New** creates a blank 640 KiB disk. With a DOS ROM installed, **Magic**
triggers NMI and lets the ROM save the running program. It creates a disk in
drive A if empty. If paused, press **Run** or **Step frame** to continue.

**Download TRD** saves changes from the selected drive. Each drive works on
its own copy, including when both use the same file. Both drives keep unsaved
changes across cold boots, machine switches and Spectrum ROM replacements.
Download your changes before closing the session.

### Snapshots

Exit TR-DOS, then choose **Take snapshot**. Capture preserves the running or
paused state. **Run** restores the capture. **Download** saves it as SZX.
Add that file to **Files** to keep it in the browser.

## Controls

- **Keyboard** maps Ctrl to Caps Shift and Alt/Option to Symbol Shift. Choose
  Cursor, Sinclair I/II or Kempston for the arrow keys.
- **Kempston** supports a gamepad and mouse. Choose **Capture mouse** to lock
  the pointer and press Escape to release it.
- **Sound** has separate beeper and AY volume controls, stereo routing and
  master mute. AY is available in both machine modes.
- **Turbo** doubles the CPU clock from 3.5 to 7 MHz while video keeps its
  normal timing. **Free run** removes real-time pacing and silences playback.

## Video

| Preset             | Full raster | Visible area | Frame rate |
| ------------------ | ----------- | ------------ | ---------- |
| Pentagon (default) | 448 × 320   | 368 × 304    | 48.83 Hz   |
| Lviv               | 448 × 312   | 352 × 288    | 50.08 Hz   |

A preset change starts on a frame boundary. If you pause mid-frame, the
current frame finishes with the old timing when you step or resume.

On Lviv, **Late INT** delays the interrupt by 64 T-states from the next
frame. Try it if a border effect misses the picture in a 48K game.

**Show technical fields** reveals sync, blanking and interrupt timing.
**Border colour delay** shifts the border by up to 16 pixels in either
direction. Leave it blank for the preset default. **384×304 mode** uses the
border area for screen data. Programs can switch it with bit 6 of port `EFF7`.

## Local development

Use Node.js 24. Run `npm ci`, then `npm run dev` and open the URL printed
by Vite.

```sh
npm run typecheck
npm run lint
npm test -- --run
npm run build
```

Set `VENOM_ARCHIVE` to a local ZIP containing the 48K `Venom.sna` to include
the Lviv frame 94 timing and image checks.

## License and bundled firmware

The emulator source uses the [GNU GPL v3](LICENSE). The bundled firmware is
separately copyrighted and is not covered by that source-code license.

“Amstrad have kindly given their permission for the redistribution of their
copyrighted material but retain that copyright.”

The [ROM notice](public/roms/NOTICE.txt) includes provenance and a link to the
[Amstrad permission statement preserved by Debian](https://sources.debian.org/src/fbzx/3.1.0-1/AMSTRAD/).
The notice is also shipped alongside the ROM on the deployed site.

## Acknowledgments

This project is inspired by [**ZX-M8XXX**](https://github.com/Bedazzle/ZX-M8XXX)
and [**jsspeccy3**](https://github.com/gasman/jsspeccy3).
The idea of hardware-like simulation — **dcorp80**.
