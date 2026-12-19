"""Independently reconcile both build receipts before giving the publisher write access."""
import hashlib
import json
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]


def digest(asset):
    with asset.open("rb") as content:
        return hashlib.file_digest(content, "sha256").hexdigest()


def check_pair(version, source, signer, windows, android):
    if not re.fullmatch(r"\d+\.\d+\.\d+", version) or not re.fullmatch(r"[0-9a-f]{40}", source):
        raise ValueError("Invalid version or source commit for paired release.")
    if not re.fullmatch(r"[0-9a-f]{64}", signer):
        raise ValueError("Missing pinned Android release signing fingerprint.")
    for folder, filename in [(windows, f"Monolith-Setup-{version}.exe"),
                             (android, f"Monolith-Setup-{version}-android.apk")]:
        if {file.name for file in folder.iterdir()} != {"receipt.json", filename}:
            raise ValueError("Each platform must contribute exactly one verified binary and a receipt.")
        receipt = json.loads((folder / "receipt.json").read_text(encoding="utf-8-sig"))
        if (receipt.get("version"), receipt.get("gitSha"), receipt.get("asset")) != (version, source, filename):
            raise ValueError("One platform was built from a different version or commit.")
        if receipt.get("sha256") != digest(folder / filename):
            raise ValueError("A downloaded artifact does not match its verified build receipt.")
        if folder == android and (
            receipt.get("appId") != "com.monolith.daw"
            or receipt.get("abi") != ["arm64-v8a", "x86_64"]
            or receipt.get("signerSha256") != signer
            or type(receipt.get("versionCode")) is not int
            or not 1 <= receipt["versionCode"] <= 2_100_000_000
        ):
            raise ValueError("Android artifact does not represent the expected signed app and ABIs.")


if __name__ == "__main__":
    if len(sys.argv) != 6:
        raise SystemExit("usage: check-paired-release.py VERSION COMMIT SIGNER_SHA256 WINDOWS_DIR ANDROID_DIR")
    version, source, signer, windows, android = sys.argv[1:]
    check_pair(version, source, signer, Path(windows), Path(android))
    print(f"Verified paired-release build receipts and exact assets for {version}.")
