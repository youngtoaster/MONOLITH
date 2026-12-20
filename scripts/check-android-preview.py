"""Ensure the Android preview cannot be signed/distributed as the stable package."""
import argparse
import hashlib
import importlib.util
import json
import re
import subprocess
from pathlib import Path

spec = importlib.util.spec_from_file_location("apk_checks", Path(__file__).with_name("check-android-apk.py"))
apk_checks = importlib.util.module_from_spec(spec)
spec.loader.exec_module(apk_checks)

PREVIEW_APP_ID = "com.monolith.daw.preview2"
VERSION = "3.3.60"
PREVIEW = VERSION + "-android-preview.2"
BUILD_CODE = 3003060


def verify_preview_manifest(badging):
    packages = re.findall(r"^package: name='([^']+)' versionCode='([^']+)' versionName='([^']+)'", badging, re.M)
    if packages != [(PREVIEW_APP_ID, str(BUILD_CODE), VERSION)]:
        raise ValueError("Invalid preview package ID, versionName or versionCode. Never test-sign the stable package.")
    if re.search(r"^application-debuggable\s*$", badging, re.M):
        raise ValueError("Preview shipping requires the release variant, not a debuggable APK.")
    if re.findall(r"^application-label:'([^']+)'", badging, re.M) != ["MONOLITH"]:
        raise ValueError("Android application label must be exactly MONOLITH.")
    # AAPT2 inserts a trailing space after the component and a leading
    # space before label. Accept only horizontal padding, not a new field
    # or line, and still require the literal resolved label.
    rows = [line for line in badging.splitlines() if line.startswith("launchable-activity:")]
    pattern = r"launchable-activity:[ \t]+name='([^']+)'[ \t]+label='([^']*)'[ \t]+icon='[^']*'"
    launcher = re.fullmatch(pattern, rows[0]) if len(rows) == 1 else None
    if not launcher or launcher.groups() != ("com.monolith.daw.MainActivity", "MONOLITH"):
        diagnostics = [line[:220] for line in badging.splitlines()
                       if line.startswith(("application-label:", "launchable-activity:"))][:6]
        raise ValueError(f"Android launcher activity must display exactly MONOLITH. Badging: {diagnostics!r}")


def main():
    p = argparse.ArgumentParser()
    p.add_argument("apk", type=Path)
    p.add_argument("--aapt2", required=True)
    p.add_argument("--signer")
    p.add_argument("--receipt", type=Path)
    p.add_argument("--git-sha")
    p.add_argument("--emulator")
    a = p.parse_args()
    apk_checks.check_archive(a.apk)
    badging = subprocess.check_output([a.aapt2, "dump", "badging", str(a.apk)], text=True)
    verify_preview_manifest(badging)
    if a.receipt:
        if not re.fullmatch(r"[a-f0-9]{40}", a.git_sha or "") or a.emulator != "awaiting-exact-studio-proof":
            raise ValueError("Missing exact source or pending installed Studio marker for the signed APK receipt.")
        verified = subprocess.check_output([a.signer, "verify", "--verbose", "--print-certs", "-Werr", str(a.apk)], text=True)
        pins = re.findall(r"^Signer #\d+ certificate SHA-256 digest: ([\da-fA-F:]+)\s*$", verified, re.M)
        if len(pins) != 1:
            raise ValueError("Expected one verified temporary preview signer.")
        signer = apk_checks.signer_fingerprint(verified, pins[0].replace(":", "").lower())
        with a.apk.open("rb") as f:
            sha = hashlib.file_digest(f, "sha256").hexdigest()
        a.receipt.write_text(json.dumps({
            "platform": "android", "asset": a.apk.name, "gitSha": a.git_sha,
            "version": VERSION, "preview": PREVIEW, "sha256": sha, "appId": PREVIEW_APP_ID,
            "versionCode": BUILD_CODE, "signerSha256": signer, "emulatorLaunch": a.emulator,
        }) + "\n", encoding="utf-8")
    print("Verified exact isolated nondebug Android preview identity, label, version and ABIs.")


if __name__ == "__main__":
    main()
