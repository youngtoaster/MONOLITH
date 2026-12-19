#!/usr/bin/env bash
# Run on a fresh CI VM only, and never modify the signed source artifact.
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true && test "${RUNNER_OS:-}" = Linux
case "$GRAPHICS:$IMAGE" in
  software:default|swangle:google_apis) ;;
  *) echo 'Unknown emulator profile.' >&2; exit 1 ;;
esac
test -c /dev/kvm
sudo chmod 666 /dev/kvm
test "$(adb devices | awk 'NR > 1 && NF {n++} END {print n+0}')" = 0
scratch="$RUNNER_TEMP/exact-studio-evidence"
mkdir -p "$scratch"
candidate="$RUNNER_TEMP/existing-signed-apk"
mapfile -t matches < <(find "$candidate" -name 'Monolith-Setup-3.3.60-android-preview.2-android.apk' -type f)
test "${#matches[@]}" = 1
apk="${matches[0]}"
apk_sha="$(jq -er --arg git "$APK_SOURCE_SHA" '. | select(.gitSha==$git and .appId=="com.monolith.daw.preview2" and .versionCode==3003060 and .version=="3.3.60" and .preview=="3.3.60-android-preview.2" and .emulatorLaunch=="awaiting-exact-studio-proof" and .asset=="Monolith-Setup-3.3.60-android-preview.2-android.apk") | .sha256 | select(test("^[0-9a-f]{64}$"))' "$candidate/receipt.json")"
printf '%s  %s\n' "$apk_sha" "$apk" | sha256sum -c
printf '%s\n' "APK source: $APK_SOURCE_SHA" "APK SHA-256: $apk_sha" > "$scratch/candidate.txt"
export APK_EXPECTED_SHA256="$apk_sha"
export ANDROID_USER_HOME="$RUNNER_TEMP/exact-studio-emulator"
export ANDROID_EMULATOR_HOME="$ANDROID_USER_HOME"
export ANDROID_AVD_HOME="$ANDROID_USER_HOME/avd"
mkdir -p "$ANDROID_AVD_HOME"
emulator="$ANDROID_HOME/emulator/emulator"
"$emulator" -version
avd=monolith_exact_studio
avdmanager create avd --name "$avd" --package "system-images;android-35;$IMAGE;x86_64" \
  --device pixel_7 --path "$ANDROID_AVD_HOME/$avd.avd" <<<'no'
"$emulator" -list-avds | grep -Fx "$avd"
# Only the disposable phone size changes: use half the pixels at half the
# density (same dp) to reduce QEMU/software raster workload. This is NOT Fold QA.
sed -i 's/^hw.lcd.width=.*/hw.lcd.width=540/;s/^hw.lcd.height=.*/hw.lcd.height=1200/;s/^hw.lcd.density=.*/hw.lcd.density=210/' "$ANDROID_AVD_HOME/$avd.avd/config.ini"
ulimit -c 0
"$emulator" -avd "$avd" -port 5554 -no-window -noaudio -no-boot-anim -no-snapshot \
  -memory 3072 -cores 2 -gpu "$GRAPHICS" -feature -Vulkan > "$RUNNER_TEMP/exact-studio-emulator.log" 2>&1 &
pid=$!
serial=emulator-5554
cleanup() {
  rc=$?
  set +e
  # Never upload raw QEMU startup logs containing the fixture's ADB key.
  grep -Ei 'boot completed|crash|fatal|segmentation|swiftshader|vulkan|failed|error' "$RUNNER_TEMP/exact-studio-emulator.log" |
    grep -Eiv 'key|certificate|token' > "$scratch/emulator-filtered.log"
  if ! kill -0 "$pid" 2>/dev/null; then
    wait "$pid"
    echo "Host QEMU process exit: $?" >> "$scratch/emulator-filtered.log"
  fi
  timeout 4 adb -s "$serial" emu kill >/dev/null 2>&1 || kill "$pid" 2>/dev/null
  wait "$pid" 2>/dev/null
  exit "$rc"
}
trap cleanup EXIT
ready=0
for i in {1..90}; do
  kill -0 "$pid"
  if [[ "$(timeout 4 adb -s "$serial" shell getprop sys.boot_completed | tr -d '\r')" == 1 ]]; then
    ready=1
    break
  fi
  sleep 2
done
test "$ready" = 1
adb -s "$serial" shell input keyevent 82
adb -s "$serial" shell wm size 540x1200
adb -s "$serial" shell wm density 210
fixture=com.google.android.apps.messaging
if adb -s "$serial" shell pm path "$fixture" | grep -q '^package:'; then
  timeout 15 adb -s "$serial" shell am force-stop --user 0 "$fixture"
fi
python3 -B tests/preview/android-exact-studio-proof.py "$apk" "$serial" "$scratch"
