# MONOLITH on Android: parity and release gates

Use one source tree and the same project model, timeline, piano roll, mixer,
built-in effects, themes, and release version on Windows and Android. The
Android layout adapts to the **window**, not the model name or whether a
device claims to be a tablet. Phones and Fold cover displays use a
thumb-first studio: compact top bar, Tracks / Mix / Add / FX / More at the
bottom, and large Play, Stop, and Record controls. A larger inner display
keeps that same session open and places the timeline beside the mixer.
Folding, rotating, or resizing must not reset playback, selection, or
unsaved edits.

Preview the phone studio in a desktop browser with `?phone=1`. Compact phone
layout is used under 640 CSS pixels wide, and also on short landscape windows.
Unfolded inner displays that are at least 640×600 show the timeline beside the
mixer, with two complete channel strips visible. Wider inner displays keep three
complete strips, including Stereo Out. Phone mute, solo, record, delete, and
transport controls stay at least 44px, including on cover screens and landscape.
Phone FX keeps fader and mute/solo/record pinned above the dock, while inserts,
sends, and pan scroll above that mix well instead of sitting under it. Add and FX
sheets stop above the transport so Play stays reachable. Cover screens keep full
track names and mixer filter labels, and track color plus timeline zoom stay
easy to tap.

## Verify on Android before calling the port ready

| Check | Pass condition |
| --- | --- |
| Install and startup | Fresh APK install opens the real native-backed app; updates signed with the same production key install over it and retain data. |
| Touch and screen fit | Core controls can be reached without a keyboard on conventional Galaxy portrait and landscape, narrow Fold cover, and expanded Fold inner displays; system insets and the on-screen keyboard do not cover essential controls. |
| Fold continuity | Resize or fold/unfold with a project open. Selection, active editor, scroll position, unsaved edits, undo history and transport state are not reset by the layout switch. |
| Audio and MIDI | Play a fixture with the native engine, record with granted microphone permission, safely recover from denial and interruptions, audition MIDI, and hear equivalent built-in processing. Test actual devices for input/output, USB MIDI and latency; browser controls or emulator playback do not prove hardware support. |
| Local files | Import audio through the Android document picker, save, reopen and move a project with its media, and export an audible WAV to a user-selected destination. Verify project media and effect state round-trip on Windows too. |
| Shared releases | Verify both public assets are from the same tagged commit and version: Android APK and Windows EXE, with a changelog and recorded APK signing fingerprint. No platform-only stable release after dual-platform publishing takes effect. |

Use Android's resizable or foldable emulator profiles for regression testing.
A browser viewport is a fast layout test, not an Android device test.
Confirm scanning, save/open, recording and UI on physical standard Galaxy and
Galaxy Z Fold hardware before claiming device-specific coverage.

## Platform boundaries

Windows executables and Windows plug-in binaries (including installed Waves,
VST3 and CLAP builds) do not automatically run on Android. Keep unavailable
external plug-in assignments intact when moving a project, and test whether
substituting a built-in effect or rendering a stem meets the workflow. Do not
promise third-party binary compatibility. Android also cannot use the
Windows desktop Discord IPC or the Windows detached-editor window as-is.

On Android, **Studio Settings → Updates** checks the stable MONOLITH release
for the exact Android APK, not the Windows installer. Downloading is an
explicit action in the system browser and installation is handled by
Android. Keep the Android application ID and signer consistent so installing
an update does not require uninstalling the app or deleting its projects.
