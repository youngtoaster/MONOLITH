#!/usr/bin/env bash
# No plaintext APK, private key or private project data is published here.
set -euo pipefail
umask 077
test "${GITHUB_ACTIONS:-}" = true
test "${GITHUB_REPOSITORY:-}" = youngtoaster/MONOLITH
test "${GITHUB_REF:-}" = refs/heads/qa/monolink-android-nearby-sealed-delivery
test "$#" = 3
apk="$(realpath "$1")"
receipt="$(realpath "$2")"
recipient="$(realpath "$3")"
test -f "$apk" && test -f "$receipt" && test -f "$recipient"
test "$(grep -c '^-----BEGIN CERTIFICATE-----$' "$recipient")" = 1
if grep -q 'PRIVATE KEY' "$recipient"; then exit 1; fi
openssl x509 -in "$recipient" -noout -checkend 600
fingerprint="$(openssl x509 -in "$recipient" -outform DER | sha256sum | cut -d ' ' -f 1)"
test "$fingerprint" = d1e52fd61e22a6fc222054182659bd0f22ec26957662a9b8ed236ce795fa9331
test "${MONOLINK_SOURCE:-}" = 902d66850ce09411bd9e8fa287849f1a07c33ee7
test "${MONOLINK_SOURCE_TREE:-}" = c1ba03ecb5a194bb9a105b77084b860d4e8999c0
export apk receipt fingerprint
python3 - <<'PY'
import hashlib, json, os, pathlib, re
r = json.loads(pathlib.Path(os.environ["receipt"]).read_text())
assert r["package"] == "com.monolith.monolink.nearbyqa" and r["phase"] == "lan"
assert r["applicationLabel"] == r["launcherLabel"] == "MONOLINK Nearby QA"
assert set(r["abi"]) == {"arm64-v8a", "x86_64"}
assert re.fullmatch(r"[a-f0-9]{64}", r["signerSha256"])
with open(os.environ["apk"], "rb") as f:
    assert hashlib.file_digest(f, "sha256").hexdigest() == r["sha256"]
assert re.fullmatch(r"[a-f0-9]{40}", os.environ["GITHUB_SHA"])
PY
work="$(mktemp -d "$RUNNER_TEMP/monolink-seal-private.XXXXXX")"
trap 'rm -rf "$work"' EXIT
sealed="$RUNNER_TEMP/monolink-nearby-sealed"
mkdir "$sealed"
cp "$apk" "$work/MONOLINK-NEARBY-LISTING-QA.apk"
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
cp docs/monolink-nearby-device-preflight.md "$work/START-HERE.md"
printf '%s\n' "$MONOLINK_SOURCE" > "$work/SOURCE-COMMIT.txt"
(cd "$work" && zip -6 -q monolink-nearby.zip MONOLINK-NEARBY-LISTING-QA.apk APK-VERIFICATION.json START-HERE.md SOURCE-COMMIT.txt)
openssl cms -encrypt -binary -aes-256-gcm -in "$work/monolink-nearby.zip" -outform DER -out "$work/monolink-nearby.zip.cms" "$recipient"
split -d -a 2 -b 24M "$work/monolink-nearby.zip.cms" "$sealed/monolink-nearby.zip.cms.part-"
export work sealed
parts="$(python3 - <<'PY'
import hashlib, json, os, pathlib
out = pathlib.Path(os.environ["sealed"])
src = pathlib.Path(os.environ["work"]) / "monolink-nearby.zip.cms"
parts = sorted(out.glob("monolink-nearby.zip.cms.part-*"))
if not 1 <= len(parts) <= 10:
    raise SystemExit(f"Unexpected sealed tester payload: {src.stat().st_size} bytes in {len(parts)} parts")
manifest = {
    "kind": "monolink-android-sealed-nearby-listing-delivery",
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
    assert p.name == f"monolink-nearby.zip.cms.part-{i:02d}"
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
