# MONOLITH installed Android acceptance

Use **two disposable, clean, English-language Android Emulator profiles**: a phone and a supported foldable (for example Pixel Fold, testing dimensions/posture, not a claim of Samsung One UI). Build an APK whose ABI matches the emulator (usually x86_64). Keep the exact SHA-256 of that APK, the commit, Android/System WebView versions, and both test results together.

    python -m unittest discover -s tests/android -p 'test_*.py'
    python tests/android/installed-smoke.py --apk /path/to/test.apk --serial emulator-5554 --profile phone --rotate --save-reopen --artifacts /tmp/phone-ui
    python tests/android/installed-smoke.py --apk /path/to/test.apk --serial emulator-5556 --profile fold --artifacts /tmp/fold-ui

The smoke CLI **refuses a physical device** and does not clear existing data. Use only test emulators; `--allow-reinstall` is for an intentionally disposable test install. Use `--package` if the Android build uses a nondefault application ID. The script uses ADB and the emulator's Android accessibility tree, never WebView DevTools. Its exact labels represent customer-visible controls and should not be replaced by coordinate guesses or fake state. A nonfolding emulator, unimplemented native bridge, inaccessible panel, refused project save, or lost tempo state fails its corresponding gate. Installing the APK alone is not a pass.

- Phone gate: real APK install, launcher, Play/Pause/Stop, tempo edit to 127 BPM carried through actual portrait/landscape/portrait WebView dimensions. Save/reopen gate requires actual first save, process stop, app relaunch, Resume project, exact project title and tempo restored from native storage.
- Fold gate: sends Emulator console fold/unfold, measures real in-app WebView geometry on both displays, and exercises transport and exact unsaved project tempo after each transition. An ordinary phone with a static viewport or an ADB size override is not a fold pass. See [Android Developers: emulator control for adaptive development](https://developer.android.com/blog/posts/emulator-control-for-adaptive-app-development).
- These gates prove UI state/continuity only, not audible playback or recordings. Screenshots are optional, from this emulator's synthetic project only. No XML/host paths or account data are uploaded by the script.

## Hardware and full DAW parity gates (not covered here)

Before describing a stable Android port as equivalent to Windows, verify at least:

| Workflow | Required acceptance on Android |
| --- | --- |
| Galaxy slab and Galaxy Z Fold | Actual One UI cover/inner displays, 180/90° rotation, split screen/resizing, hinge/occlusion, system cutouts and navigation, system gesture and keyboard/IME interaction, accessibility zoom/focus, audio continuity across fold and background/home/foreground. |
| Playback | Playback of a known mixed fixture, track/rack controls, meter movement, output levels/sample rate and tolerable round-trip latency on speaker, wired/USB and Bluetooth as supported; transient routing changes must not crash or corrupt a project. |
| Recording | Runtime mic permission denied and granted flows; clean real WAV take, playback, Stop/Pause and redo controls, no lost samples on finalize or suspend; input/device connect and disconnect. |
| Save/open/import/export | Native app-private project persistence plus Storage Access Framework picker and permission lifecycle; import known WAV/MIDI and applicable Logic/FL material, reopen copied project on Windows, bounce inspectable WAV/FLAC where supported; no unsafe overwrite or unportable external-path references. |
| DSP and plug-ins | Compare representative built-in DSP presets and rendered fixtures against Windows. Existing Windows VST3/CLAP DLLs and native vendor GUI cannot run directly on Android: only verified Android-native substitutes/plug-ins may be marked supported. Windows-only native helpers such as the packaged Logic reader, detachable OS windows and Discord Social DLL integration require an Android-specific port or an explicit platform limitation. |
| Updates/performance | APK uses intended architecture and signing identity, install clean/upgrade without resetting projects, low-memory/background interruptions, Bluetooth call/record interrupt behavior and large-session audio stability on representative real devices. |

A test fixture or emulator is evidence only for what it ran, not a claim of exact Samsung hardware, audible output, or complete conversion. Use synthetic material, never personal projects or recordings.
