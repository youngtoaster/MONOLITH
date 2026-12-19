#!/usr/bin/env bash
# Disposable hosted runner only, never the user's attached phone.
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true && test "${RUNNER_OS:-}" = Linux
apk="$(realpath "$1")"
test -f "$apk"
test -c /dev/kvm
[[ "$(adb devices | awk 'NR > 1 && NF { n++ } END { print n+0 }')" = 0 ]]
sudo chmod 666 /dev/kvm
emulator="$ANDROID_HOME/emulator/emulator"
"$emulator" -accel-check
export ANDROID_USER_HOME="$RUNNER_TEMP/monolink-avd-user"
export ANDROID_EMULATOR_HOME="$ANDROID_USER_HOME"
export ANDROID_AVD_HOME="$ANDROID_USER_HOME/avd"
mkdir -p "$ANDROID_AVD_HOME"
avd=monolink_integrated_qa
avdmanager create avd --force --name "$avd" --package 'system-images;android-35;google_apis;x86_64' --device pixel_7 --path "$ANDROID_AVD_HOME/$avd.avd" <<< 'no'
test -s "$ANDROID_AVD_HOME/$avd.ini"
"$emulator" -list-avds | grep -Fx "$avd"
log="$RUNNER_TEMP/monolink-avd.log"
ulimit -c 0
"$emulator" -avd "$avd" -port 5554 -no-window -noaudio -no-boot-anim -no-snapshot -gpu swiftshader -feature -Vulkan >"$log" 2>&1 &
pid=$!
device=emulator-5554
cleanup() {
  local rc=$?
  if (( rc != 0 )); then tail -100 "$log" || true; adb devices -l || true; fi
  adb -s "$device" emu kill >/dev/null 2>&1 || kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
}
trap cleanup EXIT
for attempt in {1..105}; do
  kill -0 "$pid" 2>/dev/null || { echo "Disposable emulator exited before boot."; exit 1; }
  if timeout 3 adb -s "$device" get-state 2>/dev/null | grep -qx device &&
     [[ "$(timeout 3 adb -s "$device" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]]; then
    break
  fi
  sleep 2
done
test "$(timeout 3 adb -s "$device" shell getprop sys.boot_completed | tr -d '\r')" = 1
adb -s "$device" shell input keyevent 82
messaging=com.google.android.apps.messaging
if adb -s "$device" shell pm path "$messaging" | grep -q '^package:'; then
  timeout 15 adb -s "$device" shell am force-stop --user 0 "$messaging"
fi
# The emulator proves launch and local consent entry, not physical Wi-Fi.
case "${2:-shell}" in
  physical-qa) shape=(--phase lan --physical-qa) ;;
  nearby-qa) shape=(--phase lan --physical-qa --nearby-qa) ;;
  shell) shape=(--phase shell) ;;
  *) echo "Unexpected MonoLink AVD gate" >&2; exit 2 ;;
esac
python3 tests/monolink/installed_smoke.py --apk "$apk" --serial "$device" "${shape[@]}" --artifacts "$RUNNER_TEMP/monolink-ui"
