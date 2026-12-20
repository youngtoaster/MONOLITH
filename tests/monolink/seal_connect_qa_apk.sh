#!/usr/bin/env bash
# No plaintext APK, private key or private project data is published here.
set -euo pipefail
umask 077
test "${GITHUB_ACTIONS:-}" = true
test "${GITHUB_REPOSITORY:-}" = youngtoaster/MONOLITH
test "${GITHUB_REF:-}" = refs/heads/qa/monolink-connect-android-sealed
test "$#" = 3
apk="$(realpath "$1")"
receipt="$(realpath "$2")"
recipient="$(realpath "$3")"
test -f "$apk" && test -f "$receipt" && test -f "$recipient"
test "$(grep -c '^-----BEGIN CERTIFICATE-----$' "$recipient")" = 1
if grep -q 'PRIVATE KEY' "$recipient"; then exit 1; fi
openssl x509 -in "$recipient" -noout -checkend 600
fingerprint="$(openssl x509 -in "$recipient" -outform DER | sha256sum | cut -d ' ' -f 1)"
test "$fingerprint" = 1ded07b5cd9ed8e9a053ab2d63eb1d2f5ee74a4c37c1e6313e8d5570feb2533e
test "${MONOLINK_SOURCE:-}" = f5183dbb7039fc6ea7a4d07a1743ac39edfdc33f
test "${MONOLINK_SOURCE_TREE:-}" = 44d62469b4ee831d8becdb4d3977dd1d49f118e9
export apk receipt fingerprint
python3 - <<'PY'
import hashlib, json, os, pathlib, re
r = json.loads(pathlib.Path(os.environ["receipt"]).read_text())
assert r["package"] == "com.monolith.monolink.connectqa" and r["phase"] == "lan"
assert r["applicationLabel"] == r["launcherLabel"] == "MONOLINK Connect QA"
assert set(r["abi"]) == {"arm64-v8a", "x86_64"}
assert re.fullmatch(r"[a-f0-9]{64}", r["signerSha256"])
with open(os.environ["apk"], "rb") as f:
    assert hashlib.file_digest(f, "sha256").hexdigest() == r["sha256"]
assert re.fullmatch(r"[a-f0-9]{40}", os.environ["GITHUB_SHA"])
PY
work="$(mktemp -d "$RUNNER_TEMP/monolink-seal-private.XXXXXX")"
trap 'rm -rf "$work"' EXIT
sealed="$RUNNER_TEMP/monolink-connect-sealed"
mkdir "$sealed"
cp "$apk" "$work/MONOLINK-Connect-QA-1.apk"
export work
python3 - <<'PY'
import json, os, pathlib
r = json.loads(pathlib.Path(os.environ["receipt"]).read_text())
r.update({"scope":"local-foreground-listing-only-no-pairing",
          "source":os.environ["MONOLINK_SOURCE"], "sourceTree":os.environ["MONOLINK_SOURCE_TREE"],
          "workflowCommit":os.environ["GITHUB_SHA"], "workflowRun":int(os.environ["GITHUB_RUN_ID"]),
          "workflowAttempt":int(os.environ["GITHUB_RUN_ATTEMPT"]),
          "signedApkBytes":pathlib.Path(os.environ["apk"]).stat().st_size,
          "installedEmulatorApi":35, "installedEmulatorAbi":"x86_64",
          "verifiedAuthenticatedSignature":"v2-or-v3", "physicalWifiVerified":False})
(pathlib.Path(os.environ["work"]) / "APK-VERIFICATION.json").write_text(json.dumps(r,indent=2)+"\n")
PY
printf '%s\n' '# MONOLINK Connect QA 1' '' 'This separate listing-only test app does not pair, edit, or see project data.' 'Open MONOLINK Connect QA and tap Connect. The screen stays visible when search ends. Search again retries; Close returns home.' 'Follow the accompanying private Windows test instructions for same-Wi-Fi verification. No firewall or Wi-Fi profile changes are needed.' > "$work/START-HERE.md"
printf '%s\n' "$MONOLINK_SOURCE" > "$work/SOURCE-COMMIT.txt"
(cd "$work" && zip -6 -q monolink-connect.zip MONOLINK-Connect-QA-1.apk APK-VERIFICATION.json START-HERE.md SOURCE-COMMIT.txt)
openssl cms -encrypt -binary -aes-256-gcm -in "$work/monolink-connect.zip" -outform DER -out "$work/monolink-connect.zip.cms" "$recipient"
split -d -a 2 -b 24M "$work/monolink-connect.zip.cms" "$sealed/monolink-connect.zip.cms.part-"
export work sealed
parts="$(python3 - <<'PY'
import hashlib, json, os, pathlib
out = pathlib.Path(os.environ["sealed"])
src = pathlib.Path(os.environ["work"]) / "monolink-connect.zip.cms"
parts = sorted(out.glob("monolink-connect.zip.cms.part-*"))
if not 1 <= len(parts) <= 10:
    raise SystemExit(f"Unexpected sealed tester payload: {src.stat().st_size} bytes in {len(parts)} parts")
manifest = {
    "kind": "monolink-android-sealed-connect-listing-delivery",
    "source": os.environ["MONOLINK_SOURCE"],
    "sourceTree": os.environ["MONOLINK_SOURCE_TREE"],
    "workflowCommit": os.environ["GITHUB_SHA"],
    "workflowRun": int(os.environ["GITHUB_RUN_ID"]),
    "workflowAttempt": int(os.environ["GITHUB_RUN_ATTEMPT"]),
    "recipientCertificateSha256": os.environ["fingerprint"],
    "ciphertext": {"name": src.name, "size": src.stat().st_size,
                   "sha256": hashlib.file_digest(src.open("rb"), "sha256").hexdigest()},
    "parts": [],
}
for i, p in enumerate(parts):
    assert p.name == f"monolink-connect.zip.cms.part-{i:02d}"
    n = p.stat().st_size
    assert 0 < n <= 24 * 1024 * 1024
    with p.open("rb") as f:
        manifest["parts"].append({"name": p.name, "size": n,
                                  "sha256": hashlib.file_digest(f, "sha256").hexdigest()})
assert sum(p["size"] for p in manifest["parts"]) == manifest["ciphertext"]["size"]
(out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
print(len(parts))
PY
)"
printf 'Sealed tester archive: %s ciphertext parts (maximum 24 MiB each).\n' "$parts"
printf 'parts=%s\n' "$parts" >> "$GITHUB_OUTPUT"
