#!/usr/bin/env bash
# GitHub-hosted synthetic emulator only. Never targets a user device.
set -Eeuo pipefail
umask 077
test "${GITHUB_ACTIONS:-}" = true
test "${RUNNER_OS:-}" = Linux
test "${GITHUB_REPOSITORY:-}" = youngtoaster/MONOLITH
test -c /dev/kvm
test "$(adb devices | awk 'NR > 1 && NF { n++ } END { print n+0 }')" = 0

android_sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:?Missing Android SDK}}"
sdkjar="$android_sdk/platforms/android-36/android.jar"
bt="$android_sdk/build-tools/36.0.0"
image='system-images;android-36;google_apis;x86_64'
emulator="$android_sdk/emulator/emulator"
# Existing setup action installs the pinned toolchain, and operation is
# restricted to a newly created disposable emulator.
test -f "$sdkjar"
if [[ ! -f "$android_sdk/system-images/android-36/google_apis/x86_64/package.xml" ]]; then
  sdkmanager --sdk_root="$android_sdk" --install "$image"
fi
sudo chmod 666 /dev/kvm
"$emulator" -accel-check
work="$(mktemp -d "$RUNNER_TEMP/monolink-keystore-proof.XXXXXX")"
serial=emulator-5554
pkg=com.monolith.monolink.keystoreqa
runner="$pkg/.SignerSmoke"
alias="monolink_qa_$(openssl rand -hex 16)"
installed=0
cleaned=0
emu_pid=
cleanup() {
  local rc=$?
  if (( rc != 0 )); then
    if [[ -f "$work/emulator.log" ]]; then tail -60 "$work/emulator.log" >&2 || true; fi
    adb devices -l >&2 || true
  fi
  if (( installed && !cleaned )); then
    timeout 20 adb -s "$serial" shell am instrument -w -r -e phase cleanup -e alias "$alias" "$runner" >/dev/null 2>&1 || true
  fi
  if (( installed )); then adb -s "$serial" uninstall "$pkg" >/dev/null 2>&1 || true; fi
  if [[ -n "$emu_pid" ]]; then
    adb -s "$serial" emu kill >/dev/null 2>&1 || kill "$emu_pid" 2>/dev/null || true
    wait "$emu_pid" 2>/dev/null || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT

mkdir -p "$work/classes" "$work/dex"
src=apps/monolink/keystore-qa
javac --release 8 -Xlint:all,-options -Werror -cp "$sdkjar" -d "$work/classes" \
  "$src/src/com/monolith/monolink/keystoreqa/SignerSmoke.java"
mapfile -t bytecode < <(find "$work/classes" -type f -name '*.class' -print)
test "${#bytecode[@]}" -gt 0
"$bt/d8" --min-api 31 --lib "$sdkjar" --output "$work/dex" "${bytecode[@]}"
"$bt/aapt2" link -I "$sdkjar" --manifest "$src/AndroidManifest.xml" \
  --min-sdk-version 31 --target-sdk-version 36 --version-code 1 --version-name 0.0.1 \
  -o "$work/unsigned.apk"
(cd "$work/dex" && zip -q "$work/unsigned.apk" classes.dex)
"$bt/zipalign" -f 4 "$work/unsigned.apk" "$work/aligned.apk"
export QA_APK_PASSWORD="$(openssl rand -hex 20)"
keytool -genkeypair -alias fixture-apk -keyalg RSA -keysize 2048 -validity 2 \
  -dname 'CN=Disposable Keystore QA Fixture' -storetype PKCS12 \
  -keystore "$work/harness-signing.p12" -storepass:env QA_APK_PASSWORD \
  -keypass:env QA_APK_PASSWORD >/dev/null 2>&1
"$bt/apksigner" sign --ks "$work/harness-signing.p12" --ks-key-alias fixture-apk \
  --ks-pass env:QA_APK_PASSWORD --v4-signing-enabled false --out "$work/harness.apk" "$work/aligned.apk"
unset QA_APK_PASSWORD
"$bt/apksigner" verify "$work/harness.apk"
"$bt/aapt2" dump badging "$work/harness.apk" >"$work/badging.txt"
grep -F "package: name='$pkg'" "$work/badging.txt"
if grep -E '^(uses-permission|launchable-activity)' "$work/badging.txt"; then
  echo "Harness unexpectedly requests permissions or exposes a launcher" >&2
  exit 1
fi

export ANDROID_USER_HOME="$work/emu-user"
export ANDROID_EMULATOR_HOME="$ANDROID_USER_HOME"
export ANDROID_AVD_HOME="$ANDROID_USER_HOME/avd"
mkdir -p "$ANDROID_AVD_HOME"
avd=monolink_keystore_disposable
avdmanager create avd --force --name "$avd" --package "$image" --device pixel_7 \
  --path "$ANDROID_AVD_HOME/$avd.avd" <<< 'no'
test -s "$ANDROID_AVD_HOME/$avd.ini"
"$emulator" -list-avds | grep -Fx "$avd"
ulimit -c 0
"$emulator" -avd "$avd" -port 5554 -no-window -noaudio -no-boot-anim -no-snapshot \
  -gpu swiftshader -feature -Vulkan >"$work/emulator.log" 2>&1 &
emu_pid=$!
for attempt in {1..125}; do
  kill -0 "$emu_pid" 2>/dev/null || { echo "Disposable emulator exited before boot." >&2; exit 1; }
  if timeout 3 adb -s "$serial" get-state 2>/dev/null | grep -qx device &&
     [[ "$(timeout 3 adb -s "$serial" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]]; then
    break
  fi
  sleep 2
done
test "$(timeout 3 adb -s "$serial" shell getprop sys.boot_completed | tr -d '\r')" = 1
test "$(adb -s "$serial" shell getprop ro.kernel.qemu | tr -d '\r')" = 1
test "$(adb -s "$serial" shell getprop ro.build.version.sdk | tr -d '\r')" = 36
adb -s "$serial" shell input keyevent 82
adb -s "$serial" install "$work/harness.apk"
installed=1

run_phase() {
  local phase="$1"
  timeout 45 adb -s "$serial" shell am instrument -w -r -e phase "$phase" -e alias "$alias" \
    "$runner" | tr -d '\r' | tee "$work/$phase.txt"
  grep -Fx 'INSTRUMENTATION_CODE: -1' "$work/$phase.txt"
  grep -Fx 'INSTRUMENTATION_RESULT: result=pass' "$work/$phase.txt"
}
force_stop() {
  adb -s "$serial" shell am force-stop --user 0 "$pkg"
  test -z "$(adb -s "$serial" shell pidof "$pkg" 2>/dev/null | tr -d '\r\n' || true)"
}
run_phase create
force_stop
run_phase restart
force_stop
run_phase cleanup
force_stop
run_phase absent
cleaned=1

export work
python3 - <<'PY'
import os, pathlib, re
root = pathlib.Path(os.environ["work"])
def data(phase):
    output = (root / (phase + ".txt")).read_text()
    d = dict(re.findall(r"^INSTRUMENTATION_RESULT: ([A-Za-z]+)=([^\n]+)$", output, re.M))
    assert d["result"] == "pass" and d["phase"] == phase
    assert int(d["pid"]) > 0
    assert re.fullmatch(r"[0-9a-f-]{36}", d["processInstance"])
    return d
a, b, cleaned, missing = (data(p) for p in ("create", "restart", "cleanup", "absent"))
# PID reuse is legal. The independently initialized process token must still differ.
assert len({r["processInstance"] for r in (a, b, cleaned, missing)}) == 4
assert a["fingerprint"] == b["fingerprint"] and re.fullmatch(r"[0-9a-f]{64}", a["fingerprint"])
assert a["privateEncoding"] == b["privateEncoding"] == "unavailable"
assert a["signerProvider"] == b["signerProvider"] and a["signerProvider"].startswith("AndroidKeyStore")
assert a["securityLevel"] == b["securityLevel"]
assert cleaned["aliasState"] == missing["aliasState"] == "absent"
print("PASS Android 36 emulator: stable public SPKI fingerprint across force-stop, "
      "internal signing + changed-message rejection, no private encoding, and verified cleanup.")
print("Reported emulator Keystore protection: " + a["securityLevel"] + "; physical backing not verified.")
PY
