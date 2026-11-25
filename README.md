# Klipno

A lightweight, private game clipper for Windows. Press a hotkey and the last
30 seconds of your screen + audio become an MP4, then trim / split / crop it
in the built-in editor. No accounts, no uploads, no telemetry, no game hooks.

## Running

Requirements: Rust, Node + pnpm, and FFmpeg 6+ (`winget install Gyan.FFmpeg`).
Klipno finds FFmpeg next to its exe, on `PATH`, or in the winget package folder.
You can also set the path in Settings.

```sh
pnpm install
pnpm tauri dev      # development
pnpm tauri build    # installer: src-tauri/target/release/bundle/nsis/Klipno_<version>_x64-setup.exe
```

Install once with the installer. After that, update in place without it:

```sh
pnpm update-app     # builds the app, closes Klipno, swaps in the new klipno.exe, restarts it
```

This works because settings, clips and the games list live outside the install
folder, so an update is just a new `klipno.exe`. Klipno runs inside a Windows
job object, so its FFmpeg recorders always exit with it (on update, crash or
Task Manager) and can never be left running.

Settings → General can start Klipno with Windows (silently, in the tray: a
per-user `Run` registry entry that the uninstaller removes) and start it
minimized.

Default hotkey: **Alt+F8** (Alt+F10 is usually taken by NVIDIA Instant Replay).

## Recording modes

Pick a mode from the pill in the title bar, the tray menu, or Settings:

* **Games** (default): records while a game is running and stops when it
  exits. Known games (Settings → Games) are found by process, so recording is
  continuous even if Klipno starts mid-game or the game isn't focused. Time
  out of focus is cut from clips. With *Game capture → Game window only* (the default), clips
  only contain the game:
  * **Windows 11:** true window capture (Windows Graphics Capture), with the
    capture border hidden.
  * **Windows 10:** that API can't hide its yellow border, so Klipno records
    the game's area of the monitor (cropped on the GPU for windowed games) and
    logs every moment the game isn't in focus. When you save, those stretches
    are covered by a **"Game not in focus"** card, like Medal. The timeline and
    all audio (e.g. voice chat) is kept; only the picture is hidden. Clips
    without tab-outs still save instantly; with tab-outs, the video gets a quick
    GPU re-encode. `cargo test tone_probe -- --ignored` verifies placement
    frame-by-frame with a video whose brightness encodes time.
  * If the game recreates its window, Klipno follows the new one.
* **Desktop**: always records the chosen monitor.
* **Off**: records nothing.

When a game starts recording, and when a clip is saved, a small notification
appears in the corner of the screen. That window is click-through, never takes
focus, and is excluded from screen capture (`WDA_EXCLUDEFROMCAPTURE`), so it
never shows up in your clips. Set `KLIPNO_OVERLAY_CAPTURABLE=1` only when you
need to screenshot it during development.

## How it works

```
 FFmpeg #1 (video only)
 DXGI Desktop Duplication ──► D3D11 texture ──► NVENC / AMF / QSV ──► 2s MPEG-TS ring (video)
        (ddagrab)               (stays on GPU)       (hardware)               │
                                                                              │ hotkey: join newest
 FFmpeg #2 (audio only)                                                       │ segments of both rings,
 WASAPI loopback ─┐                                                           ▼ cut at the same instant,
 Microphone ──────┴─► Rust mixer (wall-clock paced) ──► AAC ──► 2s MPEG-TS ring (audio)   remux to MP4
```

* **Capture never touches the CPU.** At native resolution, frames go from the
  compositor to the hardware encoder as GPU textures. Measured on an RTX 4070 Ti
  SUPER at 1080p60: ~0.1% CPU and ~100 MB RAM, with ~5% encoder load.
* **Video and audio run in separate FFmpeg processes.** With a live audio pipe
  in the same process, FFmpeg's scheduler stalls the `ddagrab` loop. The
  measured result was ~39 fps with smooth test audio and ~5 fps with bursty
  real-time audio. Alone, the video process captures at the full rate.
* **A/V sync.** Both rings use one wall-clock origin `t0`. Video frames are
  stamped with `RTCTIME - t0` (kept with `-copyts`). Audio is stamped by sample
  count, because the Rust mixer guarantees sample *n* was captured at
  `t0 + n/48000`: it is paced by the wall clock and silence-filled, since WASAPI
  loopback delivers nothing while no sound plays. When saving, both inputs are
  cut at the same absolute time (`-seek_timestamp 1 -ss`). Measured offset
  across flash/beep tests: −33 to +13 ms.
* **The hotkey responds instantly.** The clip sound and "Clip saved"
  notification fire on the key press. The newest buffer data is copied in
  milliseconds; building the MP4 (copy, mix, cut) runs on a background
  worker, so repeated presses queue up. A clip ends at the press itself, so
  the clip sound is never recorded into it. Built-in sounds (chime, marimba,
  pop, coin, shutter) are synthesized in code; custom WAVs are supported. They
  play through an always-open output stream, so there's no device start-up lag.
* **The notification is invisible to capture.** `SetWindowDisplayAffinity`
  fails on `WS_EX_LAYERED` windows, and click-through makes a window layered,
  so the exclusion is applied *first*: an excluded window stays excluded
  after becoming layered.
* **Saving is instant.** It's a stream copy, with no re-encode. Both rings flush
  every packet as it's encoded (`flush_packets` on the segment muxer *and* its
  inner muxer), so clips end within ~0.06 s of the hotkey press instead of ~1 s. The partially
  written live segment is cut at the last complete PES packet so the final
  frame is never corrupt.
* **Separate audio tracks.** Game and mic each have their own ring and encoder.
  On save they're stream-copied side by side (aligned on the shared clock), then
  mixed into a first **Game + Mic** track (audio-only re-encode), which is what
  browsers, phones and most players play. With *Separate audio tracks* on, the
  original **Game** and **Mic** tracks are kept too, for editing.
* **Disk or RAM buffer.** On disk, FFmpeg writes rolling 2 s segment files. In
  memory, FFmpeg writes one MPEG-TS stream to a pipe, which Klipno slices into
  ~1 s chunks starting on keyframes (each prefixed with PAT/PMT so any run of
  chunks plays). Nothing touches the disk until you save. That's roughly
  bitrate × (replay + 6 s) of RAM: ~135 MB at 30 Mbps for 30 s.
* **Audio heals itself.** cpal ends a capture stream on any error other than
  an under/overrun. That happens, for example, when Windows resets the audio
  device as a fullscreen game changes display mode on alt-tab. Dead streams are
  reopened within about a second, as are streams whose default device changed,
  so a clip is never silent from that point on.
* **Clip timing.** Under `-copyts`, FFmpeg's output `-t` / `-to` compare
  against absolute timestamps, so clips are cut with an input
  `-seek_timestamp 1 -ss <start>` and an output `-to <end>` (both absolute).
  The buffer is read ~1 s after the press so the audio for the final moment
  has arrived. `cargo test tone_probe -- --ignored` checks every half-second
  of every track with known tones, including a buffer 100 s into a session.
* **Self-healing.** The capture director restarts capture if either process
  exits, for example when a game changes display mode.

### Player

Clicking a clip plays it.

| Action | Key |
| --- | --- |
| Play / pause | Space or K |
| Seek ±5s | ← / → |
| Volume | ↑ / ↓, mute with M |
| Fullscreen | F (or double-click) |
| Open editor | E |

In the library, Ctrl+click or the checkbox selects clips, Shift+click selects a
range, Ctrl+A selects everything, and Delete sends the selection to the
Recycle Bin.

### Editor

Drag the **start/end handles** on the filmstrip to trim (the video shows the
frame under the handle while you drag), or press **I** / **O** at the playhead.
The trimmed part loops. **Save clip** writes a new file (frame-accurate GPU
re-encode); the arrow next to it has **Compress to fit** (under 10, 25, 50 or
100 MB). Those pick the bitrate from the length, step
down to 720p/30 fps when needed, and re-check the result (a 147 MB 30 s 1080p60
test clip came out at 8.9 MB). **More edits** reveals split/remove sections,
speed, volume, crop and resolution.

### Library

Filter by game, date and size, and sort by date, size or name (remembered
between sessions). Click a clip's title to rename it. The viewer loops the clip
until you click outside it or press Esc.

### Storage, devices, logs

* **Storage → Automatic cleanup:** keep clips under N GB and/or delete clips
  older than N days. The oldest go to the Recycle Bin first. Off by default.
* **Audio → Record from:** the Windows default output (follows changes), a
  specific device, or **All outputs** mixed (for when voice chat and the game use
  different devices).
* **About:** the Klipno version, FFmpeg build and encoder, and **Open logs
  folder** (`%LOCALAPPDATA%\com.klipno.app\logs\klipno.log`, rotated at 5 MB,
  with recording starts/stops, saved clips, audio device resets and panics).

## Layout

```
src-tauri/src/
  recorder.rs   replay buffer: FFmpeg process, segment ring, clip saving
  audio.rs      WASAPI loopback + mic capture, resampling, wall-clock mixer
  ffmpeg.rs     locating FFmpeg, probing GPU encoders, encoder/filter args
  editor.rs     fast (copy) and precise (re-encode) export
  clips.rs      library listing, thumbnails, filmstrip/waveform, rename
  games.rs      game detection heuristics + the user's game list (games.json)
  winutil.rs    foreground window/process, DXGI outputs, overlay window styling
  lib.rs        Tauri commands, tray, hotkey, capture director (what to record when)
src/
  views/        Library, Player, Editor, Settings, Overlay (notification window)
  lib/          typed API + pure timeline (cut) model
tests/          timeline model tests: pnpm test
```

Hardware tests (they record your screen, so they are opt-in):

```sh
cd src-tauri
cargo test sync_probe -- --ignored --nocapture    # records + saves a clip with flash/beep markers (A/V sync)
cargo test fps_probe -- --ignored --nocapture     # records an animated pattern with sound (frame rate)
cargo test cut_probe -- --ignored --nocapture     # tab-out covering amounts on a real capture (no windows shown)
cargo test tracks_probe -- --ignored --nocapture  # disk + RAM buffers, game/mic tracks, cuts (no windows shown)
cargo test export_probe -- --ignored --nocapture  # exports that clip in both modes
```

## Known limitations / ideas

* Downscaling during capture goes through the CPU. FFmpeg's `scale_d3d11`
  can't allocate scaled textures on this driver, so **Native** resolution is
  the fast path.
* Monitor index follows Tauri's monitor order. That matches DXGI order on
  single-GPU systems.
* Next ideas: game-only audio (capture just the game process instead of all
  system sound); GIF export.
