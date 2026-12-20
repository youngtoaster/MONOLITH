#!/usr/bin/env bash
# Hosted Linux runner with a disposable emulator only. Never run on a user's USB phone.
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true && test "${RUNNER_OS:-}" = Linux
apk="$(realpath "$1")"
test -f "$apk"
profile="$2"
case "$profile" in
  phone) hardware=pixel_7; extra=(--rotate) ;;
  fold) hardware=pixel_fold; extra=() ;;
  *) echo "Expected real phone or fold emulator profile." >&2; exit 1 ;;
esac
test -r tests/android/installed-smoke.py
avd="monolith_release_$profile"
if [ "$(adb devices | awk 'NR > 1 && NF > 0 { n++ } END { print n+0 }')" -ne 0 ]; then
  echo "Unexpected existing ADB device; refusing to install or change settings." >&2
  exit 1
fi
test -c /dev/kvm
sudo chmod 666 /dev/kvm
emulator="$ANDROID_HOME/emulator/emulator"
test -x "$emulator"
"$emulator" -accel-check
# Both tools must resolve the same AVD registry on a runner with a preexisting SDK.
# Keep it outside ~/.android so setup-java or the runner image cannot shadow it.
export ANDROID_USER_HOME="$RUNNER_TEMP/monolith-android-user-$profile"
export ANDROID_EMULATOR_HOME="$ANDROID_USER_HOME"
export ANDROID_AVD_HOME="$ANDROID_USER_HOME/avd"
mkdir -p "$ANDROID_AVD_HOME"
avdmanager create avd --force --name "$avd" --package 'system-images;android-35;google_apis;x86_64' --device "$hardware" --path "$ANDROID_AVD_HOME/$avd.avd" <<< 'no'
test -s "$ANDROID_AVD_HOME/$avd.ini"
test -r "$ANDROID_AVD_HOME/$avd.avd/config.ini"
"$emulator" -list-avds | grep -Fx "$avd"
# Match the preview's working ANGLE profile. The legacy SwiftShader
# backend crashes QEMU during WebView startup on the hosted runner.
if [[ "$profile" == phone ]]; then
  # Preserve density-independent dimensions while reducing software rendering load.
  sed -i 's/^hw.lcd.width=.*/hw.lcd.width=540/;s/^hw.lcd.height=.*/hw.lcd.height=1200/;s/^hw.lcd.density=.*/hw.lcd.density=210/' "$ANDROID_AVD_HOME/$avd.avd/config.ini"
fi
ulimit -c 0
log="$RUNNER_TEMP/monolith-android-emulator-$profile.log"
"$emulator" -avd "$avd" -port 5554 -no-window -noaudio -no-boot-anim -no-snapshot -memory 3072 -cores 2 -gpu swangle -feature -Vulkan >"$log" 2>&1 &
pid=$!
device=emulator-5554
cleanup() {
  local rc=$?
  if (( rc != 0 )); then
    printf '%s\n' "Android emulator $profile verification exited with status $rc."
    tail -120 "$log" || true
    adb devices -l || true
  fi
  adb -s "$device" emu kill >/dev/null 2>&1 || kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
}
trap cleanup EXIT
for attempt in {1..105}; do
  if ! kill -0 "$pid" 2>/dev/null; then
    echo "Android emulator process exited before the $profile AVD became available." >&2
    exit 1
  fi
  if timeout 3 adb -s "$device" get-state 2>/dev/null | grep -qx device &&
     [[ "$(timeout 3 adb -s "$device" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]]; then
    break
  fi
  if (( attempt % 15 == 0 )); then echo "Waiting for Android $profile AVD boot (${attempt})..."; fi
  sleep 2
done
test "$(timeout 3 adb -s "$device" shell getprop sys.boot_completed | tr -d '\r')" = 1
adb -s "$device" shell input keyevent 82
if [[ "$profile" = phone ]]; then
  ANDROID_SERIAL="$device" bash tests/android-stock-dsp/run.sh --android
fi
python3 tests/android/installed-smoke.py --apk "$apk" --serial "$device" --profile "$profile"   --save-reopen --artifacts "$RUNNER_TEMP/monolith-android-ui-$profile" "${extra[@]}"
