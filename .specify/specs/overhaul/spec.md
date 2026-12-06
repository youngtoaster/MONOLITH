# MONOLITH v2.0.0 — Overhaul Specification

## Problem Statement
The initial MONOLITH repository is a web-first prototype with a non-compiling/disconnected Rust backend (`_rt` dropped on init, `vst3-sys` missing from crates.io, `export_bounce` stubbed, hardcoded fake audio/MIDI devices, fake VST3 plugins, fake reference tracks, fake default WAV paths, external Google Fonts, and no Projects Folder or Windows installer pipeline).

## Functional Requirements
1. **Standalone Windows Desktop Engine**:
   - Compiles cleanly on Windows (`x86_64-pc-windows-gnu`) as a native Tauri v2 desktop executable with bundled local fonts and application icons.
   - Real `cpal` (WASAPI) live stereo audio output and optional live audio input stream with hot-swappable device, sample rate, and buffer configuration.
   - Real `midir` hardware MIDI port scanning, connection, and routing plus low-latency virtual keyboard input.
   - Real multi-track audio clip playback (WAV/MP3/FLAC/OGG decoded via `hound`/`symphonia` and resampled via `rubato`) honoring clip start, duration, non-destructive slip offset, clip gain, fade-in/fade-out, mute, Strip Silence gates, Take Folder comp segments, and volume automation curves.
   - Real timeline MIDI playback + 5 selectable multi-timbral zero-allocation Rust synth patches (`Analog Pad`, `Sub 808`, `Glass Keys`, `Poly Pluck`, `Studio Kit`).
   - Real `DiskRecorder` 24-bit/32-bit WAV recording on armed audio tracks, with optional 1-bar Count-In (`1234`), creating real `.wav` takes inside `<project>.mono/audio/` and adding them to Take Folders or creating new regions.
   - Real per-track and Master Bus `DspChain` supporting all 11 Monolith stock plugins (`Sculpt EQ`, `LinearEQ`, `GlueComp`, `MultiBand Comp`, `Warmth`, `De-Esser`, `Horizon Reverb`, `EchoCraft Delay`, `StereoField`, `Clamp Limiter`, `VocalTune`) with `Stereo` / `DualMono` / `MidSide`, bypass, and external sidechain key routing.
   - Real 60Hz binary telemetry computed directly from live audio buffers: per-track peak/RMS/GR, 64-bin `rustfft` spectrum, 32-point stereo goniometer, phase correlation, and `ebur128` Momentary/Short-Term/Integrated LUFS, LRA, and True Peak dBTP.
   - Real Reference A/B track loading from disk audio files with real `ebur128` LUFS measurement and gain-matched instant toggling.

2. **Projects Folder, Templates & First-Launch Setup**:
   - Persistent desktop config in `%APPDATA%\com.monolith.daw\app_settings.json`.
   - First-launch onboarding wizard prompting the user to select/confirm their Projects Folder (default `<Documents>\Monolith Projects`), initializing `Projects/`, `Templates/`, `Bounces/`, and `Library/`.
   - Generates 4 real, offline-playable `.mono` templates with synthesized 24-bit/48kHz WAV stems and MIDI patterns (`Empty Studio`, `Vocal + Beat Session`, `Beat & 808 Lab`, `Mastering Suite`).
   - Projects & Templates Hub modal to browse, open, create from template, save project, save as template, open folder in Explorer, or change Projects Folder at any time.

3. **Real Offline Bounce & Audio Import**:
   - Faster-than-realtime offline rendering in Rust across Master Mix, Track Stems, and Bus Stems.
   - Outputs WAV (16/24/32f with TPDF or Noise-Shaped dither), lossless FLAC (pure Rust `flacenc`), and MP3 320kbps (via `ffmpeg` when installed, with clear UI guidance).
   - Native file picker (`rfd`) & drag-and-drop import for local audio files into the active project's `audio/` folder with automatic `rustfft` BPM detection and real waveform peak extraction.

4. **Internet-Optional YouTube Beat Importer**:
   - Checks for `yt-dlp.exe` and `ffmpeg.exe` in `PATH` and `%LOCALAPPDATA%\Monolith\bin\`.
   - Never blocks offline usage; clearly reports missing tools and provides a user-initiated one-click installer when online, plus local audio file import right in the modal.

5. **UI Completeness & 9-Pass Polish**:
   - Interactive EQ band dragging on `EqCurveCanvas` + wheel Q control.
   - Interactive MIDI note drag-move and right-edge duration resizing in `KeyMatrixEditor`, plus track synth patch selector.
   - Interactive Send level slider in `DeskMixer`.
   - Real hardware device & `midir` enumeration in `AudioSettingsModal` and real `.vst3`/`.clap` scanning in `PluginManagerModal`.
   - Complete `README.md`, Inno Setup 6 Windows Installer (`Monolith-Setup-2.0.0.exe`), and GitHub Release `v2.0.0`.
