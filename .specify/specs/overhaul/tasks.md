# MONOLITH v2.0.0 — Execution Tasks

- [x] **T1**: Clean `package.json`, install `@tauri-apps/cli`, local Fontsource packages (`@fontsource/plus-jakarta-sans`, `@fontsource/jetbrains-mono`), fix `esbuild` peer resolution, and configure `index.html` + `src/index.css` for 100% offline fonts.
- [x] **T2**: Generate high-DPI Monolith studio hardware app icons (`32x32.png`, `128x128.png`, `128x128@2x.png`, `icon.ico`) in `src-tauri/icons/` and update `tauri.conf.json` (`v2.0.0`, offline CSP, Windows config).
- [x] **T3**: Update `src-tauri/Cargo.toml` for `x86_64-pc-windows-gnu` compatibility (`cpal`, `midir`, `rfd`, `flacenc`, `symphonia`, `rubato`, `hound`, `rustfft`, `ebur128`, `lofty`, `biquad`) and verify `cargo check`.
- [x] **T4**: Implement `src-tauri/src/audio/decode.rs` (WAV/MP3/FLAC/OGG decoding, resampling, peak/transient analysis, local import to `.mono/audio/`).
- [x] **T5**: Implement `src-tauri/src/audio/synth.rs` (5 multi-timbral zero-allocation Rust patches: Analog Pad, Sub 808, Glass Keys, Poly Pluck, Studio Kit).
- [x] **T6**: Overhaul `src-tauri/src/dsp/plugins.rs` (full per-track 11-plugin DSP suite: 8-band Sculpt/Linear EQ, GlueComp with external SC, 4-band MultiBandComp, Warmth, DeEsser, HorizonReverb, EchoCraftDelay, StereoField, ClampLimiter, VocalTune).
- [x] **T7**: Overhaul `src-tauri/src/audio/engine.rs` (live `cpal` WASAPI output + input streams, real clip/take/automation/MIDI playback, real `rustfft` 64-bin spectrum, real goniometer, real per-track metering, real `ebur128` LUFS, real Reference A/B playback, count-in, and `DiskRecorder` integration).
- [x] **T8**: Overhaul `src-tauri/src/audio/export.rs` (real faster-than-realtime offline mix/stem/bus renderer writing WAV 16/24/32f, FLAC via `flacenc`, and MP3 320 via `ffmpeg`).
- [x] **T9**: Implement `src-tauri/src/workspace.rs` (AppData settings, first-launch Projects Folder setup, native `rfd` dialogs, real synthesized starter templates on disk, project/template save/load/list/Explorer open).
- [x] **T10**: Overhaul `src-tauri/src/youtube/importer.rs` and `src-tauri/src/lib.rs` (tool status + user-triggered tool install in `%LOCALAPPDATA%\Monolith\bin`, complete Tauri IPC surface).
- [x] **T11**: Overhaul `src/types/daw.ts`, `src/data/defaultSession.ts`, `src/engine/tauriBridge.ts`, and `src/store/useDawStore.ts` (zero fake data, full Rust sync, workspace/projects/templates state, synth patches, real device/plugin enumeration).
- [x] **T12**: Implement `src/components/WorkspaceSetupModal.tsx` (First-Launch Projects Folder Wizard + Projects & Templates Hub) and update all DAW views (`TopControlBar`, `InspectorPanel`, `ArrangeTimeline`, `DeskMixer`, `WaveformEditor`, `KeyMatrixEditor`, `MasterRackView`, `PluginWindowLayer`, `ExportAndSettingsModals`, `YouTubeImportModal`) applying 9-pass unslop polish.
- [x] **T13**: Write `README.md` with complete documentation.
- [x] **T14**: Run Rust `cargo test`, Node unit tests, `tsc --noEmit`, `vite build`, build standalone `monolith.exe` + `Monolith-Setup-2.0.0.exe` via Inno Setup 6, and smoke-test the desktop app.
- [x] **T15**: Commit, push to `youngtoaster/MONOLITH`, tag `v2.0.0`, and publish GitHub Release with `Monolith-Setup-2.0.0.exe`.
