# MONOLITH v2.0.0 — Technical Architecture Plan

## Backend (`src-tauri/`)
- **`Cargo.toml`**: Remove invalid `vst3-sys` and `asio` C++ SDK dependency; add `rfd = "0.18"`, `flacenc = "0.5"`, `dirs = "6.0"` (or `std::env::var("USERPROFILE")` / `tauri::Manager::path()`), keep `cpal` (WASAPI), `midir`, `ringbuf`, `crossbeam-channel`, `rubato`, `symphonia`, `hound`, `biquad`, `rustfft`, `ebur128`, `lofty`, `serde`, `tokio`, `windows-sys`.
- **`src/workspace.rs` (New)**: Manages `%APPDATA%/com.monolith.daw/app_settings.json`, native folder/file dialogs via `rfd`, Projects Folder initialization (`Projects/`, `Templates/`, `Bounces/`, `Library/`), listing `.mono` bundles/templates, copying templates to new projects, saving/loading `.mono` bundles, synthesizing real starter WAV assets on disk, and opening folders in Windows Explorer.
- **`src/audio/decode.rs` (New)**: Unified WAV (`hound`) + compressed audio (`symphonia` MP3/FLAC/OGG/AAC) decoder, linear/sinc resampler (`rubato`) to target sample rate, waveform peak + transient generator, and 24-bit WAV copy writer for importing local audio into `.mono/audio/`.
- **`src/audio/synth.rs` (New)**: Zero-allocation polyphonic multi-patch synth (`AnalogPad`, `Sub808`, `GlassKeys`, `PolyPluck`, `StudioKit`) shared by timeline MIDI playback and live `midir` / KeyMatrix input.
- **`src/dsp/plugins.rs` (Expanded)**: Full per-track `DspChain` implementing all 11 Monolith DSP modules (`SculptEq` 8-band M/S biquad, `LinearEq` 8-band M/S biquad, `GlueComp`, `MultiBandComp`, `Warmth`, `DeEsser`, `HorizonReverb`, `EchoCraftDelay`, `StereoField`, `ClampLimiter`, `VocalTune`) with zero heap allocations inside `process_block`.
- **`src/audio/engine.rs` (Overhauled)**:
  - `AudioEngineHandle` spawns real `cpal` WASAPI output stream (and optional input stream) running `RtProcessor`, plus automatic fallback clock only if no audio device is present on the host.
  - Supports hot-reloading audio output/input device & sample rate.
  - Plays loaded stereo PCM audio clips (including Take Folder comp segments, fades, clip gain, slip offset, Strip Silence gate ranges, automation curves), MIDI region schedules, metronome + 1-bar count-in, live input monitoring, and Reference A/B track buffer.
  - Feeds `DiskRecorder` SPSC ring buffer when recording and exposes `stop_recording_and_import` returning the finalized WAV path, real peaks, and transients.
  - Computes real per-track peak/RMS/GR, 64-bin `rustfft` spectrum, 32-point goniometer, and `ebur128` loudness telemetry.
- **`src/audio/export.rs` (Overhauled)**:
  - Pure offline renderer executing the exact same track/bus/master mix & DSP pipeline over the project timeline into stereo `f32` PCM.
  - Writes WAV 16/24/32f (`hound`), FLAC (`flacenc`), and MP3 320kbps (via `ffmpeg` if available), with real `ebur128` normalization & TPDF/noise-shaped dither.
- **`src/youtube/importer.rs` (Overhauled)**:
  - Checks `PATH` and `%LOCALAPPDATA%/Monolith/bin/` for `yt-dlp.exe` and `ffmpeg.exe`; adds `get_importer_tool_status` and `install_importer_tools` (using built-in Windows `curl.exe` when user explicitly requests online download) and ensures `ffmpeg`/`yt-dlp` use safe direct process invocation without shell interpolation.

## Frontend (`src/`)
- **Typography & Assets**: Install `@fontsource/plus-jakarta-sans`, `@fontsource/jetbrains-mono`, `@tauri-apps/cli`. Remove Google Fonts `<link>` and Express/Gemini packages. Generate real `.png` + `.ico` app icons in `src-tauri/icons/`.
- **First-Launch & Projects Hub**:
  - `src/components/WorkspaceSetupModal.tsx`: First-launch Projects Folder wizard + reusable Projects & Templates Hub modal.
- **Engine Bridge (`src/engine/tauriBridge.ts`)**:
  - Remove fake YouTube metadata generator and hardcoded bounce stats.
  - Sync regions, clips, automation points, sends, plugin chains, MIDI notes, synth patches, and transport state directly to Rust via Tauri IPC commands.
  - Bind real `get_audio_devices`, `get_midi_inputs`, `scan_plugins`, `import_local_audio`, `load_reference_file`, `stop_recording_commit`, `export_bounce`, and `workspace_*` commands.
- **UI Components Polish & Completions**:
  - Update `TopControlBar`, `InspectorPanel`, `ArrangeTimeline`, `DeskMixer`, `WaveformEditor`, `KeyMatrixEditor`, `MasterRackView`, `PluginWindowLayer`, `ExportAndSettingsModals`, and `YouTubeImportModal` so every control is connected, functional, and unslopped.

## Packaging & Release (`v2.0.0`)
- Compile `dist/` with Vite + release `monolith.exe` with `cargo tauri build` / `cargo build --release`.
- Author `src-tauri/installer/monolith.iss` for Inno Setup 6 (`ISCC.exe`) producing `Monolith-Setup-2.0.0.exe` (with Start Menu, Desktop shortcut, `.mono` bundle registration, WebView2 check, and clean uninstaller).
- Author comprehensive `README.md`.
- Verify all unit tests, Rust unit tests, TypeScript check, Vite build, and desktop smoke test.
- Commit, push `main`, tag `v2.0.0`, and publish GitHub Release `v2.0.0` with `Monolith-Setup-2.0.0.exe`.
