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
test -e /dev/kvm
sudo chmod 666 /dev/kvm
printf 'no\n' | avdmanager create avd --force --name "$avd" --package 'system-images;android-35;google_apis;x86_64' --device "$hardware"
log="$RUNNER_TEMP/monolith-android-emulator.log"
emulator -avd "$avd" -port 5554 -no-window -no-audio -no-boot-anim -no-snapshot -gpu swiftshader_indirect >"$log" 2>&1 &
pid=$!
device=emulator-5554
cleanup() {
  adb -s "$device" emu kill >/dev/null 2>&1 || kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
}
trap cleanup EXIT
timeout 180 adb -s "$device" wait-for-device
for attempt in {1..90}; do
  if [ "$(adb -s "$device" shell getprop sys.boot_completed | tr -d '\r')" = 1 ]; then break; fi
  kill -0 "$pid"
  sleep 2
done
test "$(adb -s "$device" shell getprop sys.boot_completed | tr -d '\r')" = 1
adb -s "$device" shell input keyevent 82
if [[ "$profile" = phone ]]; then
  ANDROID_SERIAL="$device" bash tests/android-stock-dsp/run.sh --android
fi
python3 tests/android/installed-smoke.py --apk "$apk" --serial "$device" --profile "$profile"   --save-reopen --artifacts "$RUNNER_TEMP/monolith-android-ui-$profile" "${extra[@]}"
