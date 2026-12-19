# Android: prove built-in plug-ins process audio

This is **installed APK / offline bounce acceptance**. The app is the renderer; Python generates known stereo input and checks PCM after the app exports. A passed WebView editor test, host-target Rust test, desktop-rendered fixture, or synthetic checker unit test alone never passes the Android gate.

## Minimum installed case (Gain) and additional exact oracles

1. Record the candidate commit, APK SHA-256, variant/ABI, emulator OS/device, and Android System WebView version. Install the exact APK on a **fresh, disposable emulator** (or perform the manual steps on a test phone). Use the normal project workspace, no private projects.
2. Generate the input with `python tests/android/builtin_dsp.py fixtures /tmp/monolith-dsp-input`. Push the two WAVs to the disposable emulator's Download directory with `adb -s emulator-5554 push /tmp/monolith-dsp-input/. /sdcard/Download/`.
3. In the installed app create a blank 120 BPM, 48 kHz session. Import **monolith-dsp-probe.wav** via the Android picker onto one stereo track, clip starting at beat 1 (time zero). Keep clean routing to master, no other inserts, no fades or processing, unity track/master, center pan, no other tracks playing. For Tick only, use **monolith-dsp-silence.wav** in a clean project (the silent clip sets bounce length). Keep the global metronome off.
4. Insert one candidate using the Mixer. In **File → Export / Bounce Mix & Stems…** choose **Master Mix**, **WAV 16-bit PCM**, **48.0 kHz**, **No Dither**, and turn **Normalize Loudness** off. Leave destination at the initialized Projects Folder's Bounces folder. Use the exact prefix `qa-<kind>-bypass` with the insert bypassed and then `qa-<kind>-enabled` with the insert enabled. Export once per prefix on a clean run; do not accidentally verify an earlier bounce. The app adds `_Master.wav`.
5. For a debuggable APK on the emulator, process those actual exports (no built-in mocks):
   ```sh
   python tests/android/builtin_dsp.py pull-and-verify /tmp/monolith-dsp-results gain --serial emulator-5554
   ```
   After completing the remaining cases, use `gain sample-delay bpm-counter click-synth` in place of `gain` and a new output directory. Stable non-debuggable APKs disallow `run-as`: manually get the actual Android-exported files into an empty folder by a supported export/share path, rename `qa-<kind>-<state>_Master.wav` to `qa-<kind>-<state>.wav`, then run `python tests/android/builtin_dsp.py verify OUTPUT_DIR gain`. If the build cannot export or transfer the file, report that gate blocked. Do not enable debugging in a stable build to pass this test.

| Kind | Installed settings and oracle |
| --- | --- |
| `gain` | Gain **−6.0 dB**. Both stereo output channels must match exactly the expected ratio to bypass within 3 PCM LSB; also reject silent, wrong-frame-count, wrong-origin, clipped and unprocessed bounces. |
| `sample-delay` | Left **0 samples**, Right **300 samples**. Compare each actual stereo sample against the independently shifted bypass WAV (3 LSB); reject mono collapse, wrong channel, wrong shift and dry leakage. |
| `bpm-counter` | Enabled vs bypass must preserve audio (3 LSB). This does **not** verify the visual tempo detector. For that separate live test feed 120 BPM onsets for long enough to settle and verify displayed BPM, 2× and Reset. This analyzer must not be judged by wet/dry contrast. |
| `click-synth` | Tick factory settings, silent input, 120 BPM, 4/4. Bypass must be silent, enabled must produce a transient at every beat and no off-beat noise, with global metronome disabled. Tick is a transport generator, not excited by input. |

The verifier also runs independently via `python -m unittest discover -s tests/android -p 'test_*.py'`. Those tests validate the checker (including correct outputs, no-op effects, shifted/short/missing signals, unexpected leakage and invalid WAVs); they are not installed render evidence.

## Remaining production gates by family

| Family | Built-ins beyond the exact oracles above | Evidence still needed |
| --- | --- | --- |
| Dynamics | GlueComp, RComp, Renaissance Vox, Noise Gate, MultiBand Comp, De-Esser, Clamp Limiter | Compare quiet/loud tone steps, opening/closing times, linked stereo and gain reduction, frequency-selective reduction, limiter ceiling and tail. Confirm metering separately. |
| EQ/tone | Sculpt EQ, LinearEQ, Prism EQ, Warmth, Distortion, Overdrive, Aphex AX, Pedalboard, Bitcrusher | Measure chosen spectral bands, harmonic/quantization changes and pedal switches; check flat/bypass transparency and no clipping/DC introduced unintentionally. |
| Time/imaging | Twin Stereo Delay, PlatinumVerb, Doubler, Chorus, Tremolo, Horizon Reverb, EchoCraft Delay, StereoField | Impulse timing, polarity/crossfeed, tail, rate/depth, stereo width, tempo sync and bypass; compare tap/tail windows against Windows. |
| Pitch | Vocal Transformer, Pitch Shifter, VocalTune | Long clean tones and off-key fixtures; quantify transposition, tuning, formant behavior, settled frequency and mix. |

Also verify real-time engine output and touch editing, save/reopen retained insert state, and speaker/wired/USB/Bluetooth or mic where supported on actual Galaxy phone and Fold hardware. Offline PCM does **not** prove live playback, physical audio, latency or these other plug-ins. Existing Windows VST3/CLAP binaries are not built-ins and are outside this acceptance.
