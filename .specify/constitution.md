# MONOLITH DAW — Project Constitution

## 1. Core Identity & Offline-First Law
- **Product**: Monolith is a standalone Windows desktop Digital Audio Workstation built with Tauri v2, Rust real-time audio/DSP (`cpal`, `midir`, `rustfft`, `ebur128`, `biquad`, `hound`, `symphonia`, `rubato`, `lofty`, `flacenc`), and React + TypeScript.
- **Zero Internet Requirement**: Monolith MUST launch, create projects/templates, synthesize instruments, play audio clips, record audio/MIDI, run all 11 native DSP effects, meter LUFS/FFT/goniometer, and bounce masters/stems 100% offline. Internet is strictly optional and used only when the user explicitly invokes an online feature (e.g., YouTube Beat Import or downloading `yt-dlp`/`ffmpeg`).
- **100% Real Data & Content**: No fake devices, no nonexistent file paths, no hardcoded mock plugin lists, no simulated sine-wave fake telemetry in desktop mode, and no silent fake fallback metadata. Every track meter, FFT bin, LUFS readout, audio region, template, and exported file is backed by real PCM buffers and real filesystem artifacts.

## 2. Workspace & Storage Architecture
- **First-Launch Projects Folder Setup**: On initial launch (when no `projectsRoot` is persisted in AppData), Monolith MUST guide the user to choose or confirm a Projects Folder on disk and initialize `Projects/`, `Templates/`, `Bounces/`, and `Library/` along with real playable starter templates.
- **Self-Contained `.mono` Bundles**: Every project and template lives in `<Name>.mono/` containing `project.json`, `audio/*.wav`, and `peaks/*.peak`.

## 3. UI & Craft Standards (`frontend-design` + `unslop`)
- **Hardware Studio Aesthetic**: Matte-black anodized aluminum (`#0C0C0E`, `#131417`, `#1A1B1F`), smoked-glass LCD displays (`#07080A`), warm tungsten amber (`#E59A3C`) and cool cyan (`#38B2C4`) signal indicators.
- **Quiet Tactile Chrome**: 4px spacing scale, sentence-case clear labels, bundled local `Plus Jakarta Sans` and `JetBrains Mono` fonts, zero emojis, zero `Sparkles` icons, zero `transition-all` catch-alls, zero glowing slop.

## 4. Build, Verification & Release Law
- Every interactive button, menu, fader, knob, canvas handle, and modal MUST execute a real action.
- Windows release updates MUST increment semantic version across `package.json`, `src-tauri/Cargo.toml`, and `src-tauri/tauri.conf.json`, compile a standalone Windows installer (`Monolith-Setup-<version>.exe`), and publish it to GitHub Releases.
