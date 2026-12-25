<div align="center">
  <img src="./docs/brand/monolith-lockup.png" alt="MONOLITH DAW" width="640" />
</div>

# MONOLITH DAW `v3.4.0`

[Official website](https://monolith.fatgoats.xyz) · Open it from the startup window, Announcements or **File → MONOLITH Website**.

**MONOLITH** is an offline-first, standalone Windows desktop Digital Audio Workstation built with **Rust** (real-time audio mixing, synthesis, DSP, EBU R128 loudness metering, multi-format decoding & offline bounce), **Tauri v2**, and **React / TypeScript**.

Studio home can start with **Sing over a beat**, **Make a beat**, **Bring BandLab stems**, or **Empty studio**. BandLab can still download stems and mixdowns after Studio leaves the free plan. Use **File → Import BandLab stems…**, keep the silence at the start of each file, and confirm the song tempo. WAV is best; M4A and MP3 also import.

Use **Project → Import FL Studio project…** to choose an FLP or a folder containing projects and samples. Pick an arrangement, review missing media and mixer effects, and save the imported session as a separate MONOLITH project. For a zipped project pack, extract it first. MIDI instruments, plug-in presets, sends, tempo automation and stretching need manual review. **Import Logic Pro project…** accepts either a file or folder through one menu entry.

Select an audio track and open **Track presets…** in the inspector to save its vocal chain, channel settings, automation and routed aux returns. In another project, choose a saved preset and apply it to the selected audio track. Each application creates independent plug-in instances and dedicated buses. Clips and recording inputs stay on their destination track.

Choose Arrange, Record, Mix or Master from Commands in the toolbar (Ctrl+K). Sections saves named cycle or clip ranges, and Mix versions captures channel faders, pans, mutes and solos in the project. In the piano roll, Alt+Up/Down transposes by a semitone, and Alt+Shift+Up/Down transposes by an octave. Audio recording supports one-, two- and four-bar count-ins.

Every transport control, MIDI instrument, WASAPI audio stream, insert processor, project bundle, and export renderer works **100% locally with zero internet required**. Optional online features (such as importing YouTube backing tracks via `yt-dlp`) live behind explicit manual triggers.

### Startup announcements

Open **Studio home** at startup or from **File → Project library**. Announcements appear beside your projects. In narrow windows use **My studio** and **Announcements** to jump between sections of the same page. Opening this window checks GitHub in the background. **Refresh** requests all three sources immediately. Project access works offline.

- **Post news** — [edit ANNOUNCEMENTS.md](https://github.com/youngtoaster/MONOLITH/edit/main/ANNOUNCEMENTS.md) on main. Put the newest post first. Use a line starting with `## ` followed by the headline, then a plain text paragraph on the next line. The first post is featured. Keep at least one post. Up to 10 posts are shown. No new installer is needed.
- **Update the changelog** — publish or edit stable GitHub Releases with version tags like `v3.4.0`. The feed shows up to five releases and links to the full history.
- **Manage reports** — users select **Report a bug**, enter a summary and steps, then sign in and submit the public issue on GitHub. The draft URL includes their text and application version. No session data or attachments are collected. Keep the `[Bug]` title prefix for new reports. Add the `bug` label to confirm a known issue. Close it to remove it. The board shows up to 20 matches from the 100 most recently updated open issues and pull requests, excluding pull requests.
- **Refresh timing** — posts refresh every two minutes, releases and issues every six. Public GitHub API limits, caching or offline periods may delay changes. Saved content is used if a request fails. Without saved data the app includes the news and changelog from its build.

---

A saved project folder contains a clickable session file named after the project (for example, **tacos.monolith** for **Tacos**) alongside its audio and waveform caches. Keep the folder together when moving a song. Older projects gain the file on their next save.

In **Project → Import Logic Pro project…**, choose **Choose project file (.logicx)…** for a standalone file or **Choose project folder…** for a Windows folder. The folder picker accepts the package itself or a parent containing one or more projects. If several projects are present, choose the song by name. In Explorer, right-click a .logicx folder and choose **Import into MONOLITH** (under **Show more options** on some Windows versions). Logic PCM CAF audio is converted to a project WAV during import. If a CAF encoding is unsupported, export that audio as WAV or AIFF in Logic first.

**Review imported plug-in assignments** in File shows all Logic Pro and FL Studio slots, assigned slots, or groups that still need a plug-in. Assign a replacement once to update that source plug-in throughout the project. Every slot retains its own source preset. MONOLITH restores supported Logic Gain and Waves settings and verifies native FL Studio wrapper state when the installed plug-in ID matches. Other source states are retained for manual recall.

## Core Architecture & Features

### 1. First-Launch Projects Vault, Hub & `.mono` Workspace
On first launch, MONOLITH guides you through selecting a root **Projects Folder** (stored persistently in `%APPDATA%\com.monolith.daw\app_settings.json` and defaulting to `%USERPROFILE%\Documents\Monolith Projects`). Inside the **Projects & Templates Hub**, filter/search across saved projects and templates, launch new sessions from templates, reveal bundles in Explorer, or snapshot active sessions. Inside that root, MONOLITH organizes:
- `Projects/` — Portable `<SessionName>.mono` project bundles (`project.json`, `audio/*.wav`, `peaks/*.peak`).
- `Templates/` — Reusable starter templates, pre-populated on setup with **4 offline templates**:
  1. **Empty Studio** — Clean multi-track setup with Lead Vocal (Sculpt EQ + De-Esser + GlueComp), FX Bus, Sub 808 MIDI, Analog Pad MIDI, Drum Kit MIDI, and Master Bus.
  2. **Vocal + Beat Trap (142 BPM Fm)** — Includes a real synthesized 24-bit/48kHz stereo backing loop (`audio/trap_loop_142_fm.wav`) + armed Vocal Comping Take Folder + FX sends.
  3. **Beat & 808 Lab (140 BPM Fm)** — Pre-programmed 4-bar MIDI Drum Kit, Sub 808 Bass, and Analog Pad chord progression.
  4. **Mastering Suite** — High-headroom stereo print bus + 5-stage mastering rack.
- `Bounces/` — Default folder for finished masters, track stems, and bus stems.
- `Library/` — Local sample & audio pool directory.

All starter projects, `.mono` saving (`Ctrl+S` — prompts you to name the project on first save), **Save As...** (`Ctrl+Shift+S`), **Save As Copy...** (`Ctrl+Alt+S`), **Import Audio**, **YT Beat**, **Projects**, **Export**, and **Studio Settings** live cleanly inside the portalized **File** menu so navigation never clips behind panels.

---

### 2. Real-Time Rust Audio & Synthesis Engine
- **Windows WASAPI Engine (`cpal`)**: Dedicated Audio Device Supervisor enumerating physical Windows output & input devices, configurable sample rates (`44.1 kHz`, `48 kHz`, `96 kHz`) and buffer sizes (`64`–`1024` samples), zero-latency direct input monitoring toggle, and an automatic virtual clock fallback when no hardware audio output is present.
- **24-bit WAV Microphone & Line Recording with Live Real-Time Waveform & Bar Count-In (`hound` + lock-free `ringbuf`)**: Arm any audio track (`R`) and hit Record (supports `F32`, `I16`, `I32`, and `U16` Windows WASAPI input devices with real-time sample-rate adaptation). Includes a crisp **1-Bar Count-In (`1234`)** countdown HUD & accented metronome click (`1760 Hz / 1175 Hz`), live growing recording region displaying incoming vocal waveform bars in real time, and multi-pass **Take Folder Swipe Comping**.
- **Built-In Multi-Timbral Synthesizer (`SynthBank` — 32 voices)**:
  - **Analog Pad** — Detuned dual PolyBLEP saw oscillators with resonant low-pass envelope filter.
  - **Sub 808 Bass** — Pitch-glide kick punch into soft-saturated sub sine sustain.
  - **Glass Keys** — FM bell-harmonic electric keys.
  - **Poly Pluck** — Snappy damped sawtooth/triangle pluck.
  - **Studio Drum Kit** — Pitch-enveloped kick, resonant snare/clap bursts, closed/open noise hats, and pitched toms mapped to GM Drum notes (`36` Kick, `38` Snare, `39` Clap, `42` Closed Hat, `46` Open Hat).
- **Hardware & Virtual MIDI (`midir`)**: Real-time Windows MIDI port enumeration, hot-plug refresh, channel filtering, transpose, velocity bias, sustain pedal tracking, Panic (`All Notes Off`), plus interactive **KeyMatrix Piano Roll** with click-to-insert, **marquee drag-box selection** (multi-note move, transpose, batch delete, and velocity curve shaping), note drag-move, right-edge note duration resize, velocity curve tools (pencil, ramp, presets), quantize, and humanize.

---

### 3. Native Rust DSP Suite (Per-Track & Master Bus)
Built-in inserts process real-time audio and offline exports in 32-bit float, with M/S, Stereo, and Dual-Mono modes on supported processors:
1. **Sculpt EQ** — 8-band parametric EQ (HP/LP/Low-Shelf/High-Shelf/Bell) with interactive drag handles & Q scroll wheel.
2. **LinearEQ** — High-precision phase-clean 8-band mastering EQ.
3. **GlueComp** — Bus VCA/RMS compressor with sidechain key input, knee, attack/release, makeup, and real gain-reduction metering.
4. **MultiBand Comp** — 3-band crossover dynamics processor (`Low` / `Mid` / `High` split).
5. **Warmth** — Tube / Transformer / Tape harmonic saturation with adjustable bias and wet/dry mix.
6. **De-Esser** — Split-band sibilance detector & reducer (`4 kHz`–`10 kHz`).
7. **Horizon Reverb** — Stereo algorithmic room/hall/plate Schroeder tank with pre-delay and damping.
8. **EchoCraft Delay** — Host-BPM-synced stereo delay with high/low feedback damping.
9. **StereoField** — M/S stereo width controller + LF Mono-Maker high-pass filter on the Side channel.
10. **Clamp Limiter** — Lookahead brickwall peak ceiling limiter (`-3.0 dBTP` to `0.0 dBTP`).
11. **VocalTune** — Chromatic / scale-snapped pitch detector and formant-preserving pitch shifter.

**Sidechain keys:** GlueComp, LevelComp, Noise Gate, and VoxLevel can use an audio channel, instrument channel, or Aux as an external detector. An Aux key listens to the sum reaching that bus before its own trim, inserts, and fader. The same tap is used during playback and export, regardless of mixer order. Sends and Solo still control what reaches the bus. If a combination of routes would feed a processor back into its own Aux key, MONOLITH leaves that detector silent and preserves the audio routes. Choose a different key or adjust the sends or outputs to break the loop.

Plus an **EBU R128 (`ebur128`)** metering core powering 60fps real-time binary telemetry (`1,248`-byte frames): Momentary/Short-Term/Integrated LUFS, LRA, True Peak `dBTP`, Phase Correlation, 32-point Stereo Goniometer, and 64-bin `rustfft` Spectrum Analyzer.

---

### 4. Local Audio Import, Multi-Track Workflow, Resizable Workspace & Export
- **Offline Audio, Multi-Stem Import, & Real BPM / Key Finder (`Ctrl+I` / Drag-and-Drop)**: Imports single or multiple `.wav` (`hound`), `.mp3`, `.flac`, `.ogg`, `.aac`, and `.m4a` (`symphonia`) vocal stems & beats in parallel, resampled via `rubato` with automatic waveform peaks, onset transients, LUFS, **multi-band comb FFT BPM detection (`65–185 BPM` + parabolic refinement)**, and **8192-pt Krumhansl chromagram Musical Key detection** (automatically analyzed on import and on demand for any selected clip, with one-click Sync BPM / Key in the Inspector **Project Beat Info** panel & opening YouTube links externally in your browser).
- **Signed PCM Waveform Editor & Timeline Envelopes**: Inspect audio files via real signed positive/negative PCM peak contours with inner RMS energy body fill, interactive `1x–32x` zoom & pan, live playhead tracking, transient markers, equal-power fade curves, and Take Folder swipe comping.
- **Click-to-Seek Timeline, Marquee Selection, Main-Menu Quick Edit Ribbon, Command Undo/Redo & Multi-Track Editing**: Click anywhere along the top ruler, cycle bar, track lanes, or clip waveform bodies to seek; drag across empty arrange lanes to **marquee-select multiple clips** across tracks; use the **Main Menu Quick Edit Strip** (`Undo Ctrl+Z`, `Redo Ctrl+Y / Ctrl+Shift+Z`, `Split`, `Dup`, `Nudge -/+`, `Fade ±`, `Mute`, `Strip Silence`, `Del`, `New Clip`, `Snap`, `Zoom`); scale horizontal & vertical zoom smoothly; and drag any edge to resize individual track row heights, Track Header width, Inspector width, Desk channel strips, Bottom Drawer height, or KeyMatrix key/row sizes.
- **Studio Themes & Light/Dark Appearance**: Switch between **Dark Studio** and **Light Studio** modes (in **Studio Settings**) and select from 6 console hardware color themes (**Studio Black**, **Obsidian Amber**, **Cobalt Ice**, **British Console**, **Analog Tape**, **Graphite Pro**).
- **Branded Launch Splash & Update-Safe Auto-Updater**: Launches with the fluid animated MONOLITH emblem & wordmark splash screen and includes an offline-safe GitHub Releases auto-updater supporting **Update Now & Restart**, **Later**, **Ignore For Now**, and **Never Ask Again**, plus **Check for Updates** and **Disable Auto Updates** controls inside Studio Settings. In-place upgrades and scratch-session recovery strictly preserve all Projects Folder `.mono` bundles, imported audio stems, custom templates, and `%APPDATA%\com.monolith.daw\app_settings.json` settings.
- **Reference A/B Comparator**: Load any local audio file via Explorer to measure its EBU R128 loudness and toggle loudness-matched **Active Mix (A) vs Reference (B)** in real time.
- **Strip Silence**: Computes threshold gate intervals from region peaks and applies real audio gating on playback & export.
- **Offline Mix & Stem Renderer**: Renders **Master Stereo Mix**, **Track Stems**, or **Bus Stems** faster than real time into:
  - **WAV 24-bit PCM**, **WAV 16-bit PCM** (None, TPDF, or Noise-Shaped dither), **WAV 32-bit Float**
  - **FLAC 24-bit Lossless** (pure-Rust `flacenc`, 100% offline)
  - **MP3 320 kbps** (when `ffmpeg` is installed)
  - Optional EBU R128 loudness normalization & true-peak ceiling enforcement.

### 5. Native 3rd-Party VST3 / CLAP & Waves Shell Host + Optional Online Features
- **3rd-Party VST3, Waves `WaveShell`, & CLAP Plugin Engine**: Scans Windows plugin folders (`Common Files\VST3`, `Common Files\CLAP`, user VST3/CLAP, plus custom directories) in isolated `--probe-plugin` worker processes with persistent scan caching (`plugin_cache.json`). Expands multi-plugin shell wrappers (including Waves `WaveShell1-VST3`) into individual selectable plugins (`uid`, vendor, category), processes live real-time WASAPI audio AND offline bounces through loaded plugins (`IAudioProcessor` / `clap_plugin`) with Wet/Dry Mix, Output Trim, and Stereo/Dual-Mono/M-S routing, opens genuine Win32 `IPlugView` / `clap.gui` **Open Plugin Editor** windows, exposes an interactive real-time **Parameter Matrix** inside MONOLITH, and snapshots full binary preset chunks (`getState`/`setState`) into `.mono` bundles.
- **YouTube Beat Importer (Online Only, 100% In-App Pipeline)**: Runs completely inside MONOLITH's Importer menu with **zero CMD or PowerShell windows** — one-click silent in-app installation of `yt-dlp.exe` and `ffmpeg.exe` into `%LOCALAPPDATA%\Monolith\bin`, live **Get Info** video metadata inspection, live streamed download/transcode progress & output logs inside the menu, and automatic conversion into 24-bit/48kHz WAV with BWF/ID3 tags, real peaks, and BPM analysis.

---

### Verify a Waves effect on Windows

1. In Waves Central, install and activate a 64-bit Waves effect. In MONOLITH's Plugin Manager, rescan and confirm the individual effect appears under Waves.
2. Import a WAV clip, add the effect to its track, and choose **Open Plugin Editor**. Play the clip and change an obvious setting in the Waves editor, such as a low-pass cutoff. Toggle host bypass to compare the sound.
3. Export a float WAV with the insert enabled, then export again with it bypassed. Compare the same segment in both files with loudness normalization disabled. Save and reopen the project and verify the setting is restored.

## Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Space` | Play / Pause |
| `Enter` | Return playhead to beat `0` |
| `R` | Record arm capture start / stop |
| `C` | Toggle Loop Cycle |
| `K` | Toggle Metronome click |
| `Ctrl + S` | Save project (prompts to name the project on first save) |
| `Ctrl + Shift + S` | Save As... (clone bundle and switch active session) |
| `Ctrl + Alt + S` | Save As Copy... (archive copy while staying on active session) |
| `Ctrl + O` | Open Projects & Templates Hub |
| `Ctrl + I` | Import local audio file (`.wav/.mp3/.flac/.ogg/.m4a`) |
| `Ctrl + T` | Split selected region at playhead |
| `Ctrl + Z` | Undo last edit (Command History) |
| `Ctrl + Y` / `Ctrl + Shift + Z` | Redo last undone edit |
| `Esc` | Close active modal or floating plugin window |

---

## Developer Setup & Building from Source (Windows)

### Prerequisites
- **Node.js** 22+ (`npm.cmd`)
- **Rust** toolchain (`stable-x86_64-pc-windows-gnu` or `msvc`)
- **WebView2 Runtime** (included on Windows 10/11)
- **Inno Setup 6** (`ISCC.exe`) for building the `Monolith-Setup-<version>.exe` Windows installer

### Commands
```powershell
# Install JavaScript dependencies
npm.cmd install

# Run TypeScript check and frontend unit tests
npm.cmd run lint
npm.cmd run test

# Run Rust engine unit tests (use a space-free target dir if compiling with GNU windres)
$env:CARGO_TARGET_DIR = "$env:LOCALAPPDATA\monolith-target"
cd src-tauri
cargo test --lib
cd ..

# Build offline frontend + release Windows executable
npm.cmd run build
$env:CARGO_TARGET_DIR = "$env:LOCALAPPDATA\monolith-target"
.\node_modules\.bin\tauri.cmd build --no-bundle

# Compile Windows setup installer (requires Inno Setup 6)
& "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe" "/DMyAppReleaseDir=$env:LOCALAPPDATA\monolith-target\release" src-tauri\installer\monolith.iss
```
