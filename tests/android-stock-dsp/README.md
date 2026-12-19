# Stock DSP QA (not packaged in MONOLITH)

`bash tests/android-stock-dsp/run.sh --host` runs the bench on the host. For an
API 26+ emulator/device, use a Linux host with `adb`, the NDK in
`ANDROID_NDK_HOME`, and Rust targets `x86_64-linux-android` and/or
`aarch64-linux-android`, then run
`bash tests/android-stock-dsp/run.sh --android`. Script selects the connected
device's ABI, runs the native test process, and deletes it from the device.

At each invocation the script takes the three engine files verbatim from the
current checkout, verifies byte identity, and compiles in an isolated temporary
crate. Its only stub is the third-party vendor host, which panics if stock DSP
unexpectedly crosses that boundary. It checks all 31 stock plug-ins in live and
offline stereo racks, timing/level/pitch cases, and all five synthesizer patches.
It does not exercise the WebView/editor, native mixers or audio device routing;
those need separate installed-APK checks.
