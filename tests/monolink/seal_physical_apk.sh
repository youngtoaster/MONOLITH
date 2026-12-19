#!/usr/bin/env bash
# No plaintext APK, private key or private project data is published here.
set -euo pipefail
umask 077
test "${GITHUB_ACTIONS:-}" = true
test "${GITHUB_REPOSITORY:-}" = youngtoaster/MONOLITH
test "${GITHUB_REF:-}" = refs/heads/qa/monolink-physical-android-delivery
test "$#" = 3
apk="$(realpath "$1")"
receipt="$(realpath "$2")"
recipient="$(realpath "$3")"
test -f "$apk" && test -f "$receipt" && test -f "$recipient"
test "$(grep -c '^-----BEGIN CERTIFICATE-----$' "$recipient")" = 1
if grep -q 'PRIVATE KEY' "$recipient"; then exit 1; fi
openssl x509 -in "$recipient" -noout -checkend 600
fingerprint="$(openssl x509 -in "$recipient" -outform DER | sha256sum | cut -d ' ' -f 1)"
test "$fingerprint" = 9b733d95e2a143202386c0a9ed937c579c76d76f94478e141db17b2765bb0f15
export apk receipt fingerprint
python3 - <<'PY'
import hashlib, json, os, pathlib, re
r = json.loads(pathlib.Path(os.environ["receipt"]).read_text())
assert r["package"] == "com.monolith.monolink.lanqa" and r["phase"] == "lan"
assert set(r["abi"]) == {"arm64-v8a", "x86_64"}
assert re.fullmatch(r"[a-f0-9]{64}", r["signerSha256"])
with open(os.environ["apk"], "rb") as f:
    assert hashlib.file_digest(f, "sha256").hexdigest() == r["sha256"]
assert re.fullmatch(r"[a-f0-9]{40}", os.environ["GITHUB_SHA"])
PY
work="$(mktemp -d "$RUNNER_TEMP/monolink-seal-private.XXXXXX")"
trap 'rm -rf "$work"' EXIT
sealed="$RUNNER_TEMP/monolink-sealed"
mkdir "$sealed"
cp "$apk" "$work/MonoLink-LOCAL-PAIRING-QA.apk"
cp "$receipt" "$work/APK-VERIFICATION.json"
cp docs/monolink-physical-device-qa.md "$work/START-HERE.md"
printf '%s\n' "$GITHUB_SHA" > "$work/SOURCE-COMMIT.txt"
(cd "$work" && zip -6 -q tester.zip MonoLink-LOCAL-PAIRING-QA.apk APK-VERIFICATION.json START-HERE.md SOURCE-COMMIT.txt)
openssl cms -encrypt -binary -aes-256-gcm -in "$work/tester.zip" -outform DER -out "$work/tester.zip.cms" "$recipient"
split -d -a 2 -b 24M "$work/tester.zip.cms" "$sealed/tester.zip.cms.part-"
export work sealed
parts="$(python3 - <<'PY'
import hashlib, json, os, pathlib
out = pathlib.Path(os.environ["sealed"])
src = pathlib.Path(os.environ["work"]) / "tester.zip.cms"
parts = sorted(out.glob("tester.zip.cms.part-*"))
if not 1 <= len(parts) <= 10:
    raise SystemExit(f"Unexpected sealed tester payload: {src.stat().st_size} bytes in {len(parts)} parts")
manifest = {
    "kind": "monolink-android-sealed-test-delivery",
    "source": os.environ["GITHUB_SHA"],
    "recipientCertificateSha256": os.environ["fingerprint"],
    "ciphertext": {"name": src.name, "size": src.stat().st_size,
                   "sha256": hashlib.file_digest(src.open("rb"), "sha256").hexdigest()},
    "parts": [],
}
for i, p in enumerate(parts):
    assert p.name == f"tester.zip.cms.part-{i:02d}"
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
