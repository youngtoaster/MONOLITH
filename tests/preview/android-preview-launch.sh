#!/usr/bin/env bash
# Hosted Linux runner with a disposable emulator only. Never run on a user's USB phone.
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true && test "${RUNNER_OS:-}" = Linux
apk="$(realpath "$1")"
test -f "$apk"
profile=phone
case "$profile" in
  phone) hardware=pixel_7; extra=(--rotate) ;;
  fold) hardware=pixel_fold; extra=() ;;
  *) echo "Expected real phone or fold emulator profile." >&2; exit 1 ;;
esac
avd=monolith_android_preview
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
log="$RUNNER_TEMP/monolith-android-emulator-$profile.log"
"$emulator" -avd "$avd" -port 5554 -no-window -noaudio -no-boot-anim -no-snapshot -gpu swiftshader_indirect >"$log" 2>&1 &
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

pkg=com.monolith.daw.preview
adb -s "$device" install "$apk"
activity="$(adb -s "$device" shell cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -p "$pkg" | tr -d '\r' | tail -n 1)"
test "$activity" = "$pkg/com.monolith.daw.MainActivity" || test "$activity" = "$pkg/.MainActivity"
adb -s "$device" shell am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n "$activity" | grep -F 'Status: ok'
for attempt in {1..20}; do
  if adb -s "$device" shell dumpsys activity activities | grep -E 'topResumedActivity|mResumedActivity' | grep -F "$pkg/" >/dev/null &&
     adb -s "$device" shell pidof "$pkg" >/dev/null; then break; fi
  sleep 1
done
# Retain foreground for more than the first post-start animation frame.
sleep 5
adb -s "$device" shell pidof "$pkg" >/dev/null
adb -s "$device" shell dumpsys activity activities | grep -E 'topResumedActivity|mResumedActivity' | grep -F "$pkg/" >/dev/null
echo 'PASS exact preview APK installed and stayed foreground on Android emulator.'
