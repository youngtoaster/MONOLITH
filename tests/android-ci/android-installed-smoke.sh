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
log="$RUNNER_TEMP/monolith-android-emulator-$profile.log"
# The deprecated swiftshader_indirect backend segfaulted in QEMU in two
# cold-launch runs on a headless GitHub runner. Use its supported replacement
# and only expose GLES: Android's documented Vulkan compatibility workaround.
"$emulator" -version
ulimit -c 0
echo "Android $profile graphics: SwiftShader GLES (Vulkan disabled)"
"$emulator" -avd "$avd" -port 5554 -no-window -noaudio -no-boot-anim -no-snapshot \
  -gpu swiftshader -feature -Vulkan >"$log" 2>&1 &
pid=$!
device=emulator-5554
cleanup() {
  local rc=$?
  if (( rc != 0 )); then
    printf '%s\n' "Android emulator $profile verification exited with status $rc."
    tail -120 "$log" || true
    adb devices -l || true
    if ! kill -0 "$pid" 2>/dev/null; then
      local emulator_rc=0
      wait "$pid" || emulator_rc=$?
      echo "Android host emulator exited independently (status $emulator_rc); this is not an in-app verdict." >&2
    fi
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
# Google Messages on this stock Google APIs image produced an OS ANR dialog
# during cold boot (confirmed in the preceding failed smoke screenshot).
# Stop only that known unrelated fixture package, and only on this fresh CI
# AVD. Do not turn off Android ANR dialogs or dismiss any MONOLITH dialog.
fixture_package=com.google.android.apps.messaging
if adb -s "$device" shell pm path "$fixture_package" | grep -q '^package:'; then
  timeout 15 adb -s "$device" shell am force-stop --user 0 "$fixture_package"
fi
python3 tests/android/installed-smoke.py --apk "$apk" --serial "$device" --profile "$profile" \
  --save-reopen --artifacts "$RUNNER_TEMP/monolith-android-ui-$profile" "${extra[@]}"
