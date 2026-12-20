#!/usr/bin/env bash
# Exercise exact stock engine sources without linking or instrumenting the APK.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
work="$(mktemp -d)"
remote=""
cleanup() {
  [[ -z "$remote" ]] || adb shell rm -f "$remote" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
mkdir -p "$work/src/dsp/plugins" "$work/src/audio"
cp "$here/Cargo.toml" "$here/Cargo.lock" "$work"
cp "$here/harness.rs" "$work/src/lib.rs"
for source in dsp/plugins.rs dsp/plugins/studio.rs audio/synth.rs; do
  cp "$repo/src-tauri/src/$source" "$work/src/$source"
  cmp "$repo/src-tauri/src/$source" "$work/src/$source"
done
cd "$work"
case "${1:---host}" in
  --host)
    cargo test --locked --lib
    ;;
  --android)
    : "${ANDROID_NDK_HOME:?`ANDROID_NDK_HOME` must point to the Android NDK}"
    case "$(adb shell getprop ro.product.cpu.abi | tr -d '\r')" in
      x86_64)
        target=x86_64-linux-android
        export CARGO_TARGET_X86_64_LINUX_ANDROID_LINKER="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/x86_64-linux-android26-clang"
        ;;
      arm64-v8a)
        target=aarch64-linux-android
        export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android26-clang"
        ;;
      *) echo "Expected an x86_64 or arm64-v8a Android QA device" >&2; exit 1 ;;
    esac
    cargo test --locked --lib --target "$target" --no-run --message-format=json >messages.jsonl
    executable="$(python3 - <<'PY'
import json
with open("messages.jsonl") as messages:
    exes = [m['executable'] for m in map(json.loads, messages)
            if m.get('reason') == 'compiler-artifact' and m['profile']['test'] and m.get('executable')]
if len(exes) != 1:
    raise SystemExit(f'Expected one Android DSP test executable, got {len(exes)}')
print(exes[0])
PY
    )"
    [[ -x "$executable" ]]
    remote="/data/local/tmp/${work##*/}-monolith-stock-dsp"
    adb push "$executable" "$remote"
    adb shell "chmod 700 $remote && $remote"
    ;;
  *) echo "Usage: $0 [--host|--android]" >&2; exit 2 ;;
esac
