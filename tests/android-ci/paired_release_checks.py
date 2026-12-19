import hashlib
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

FILE = Path(__file__).resolve().parents[2] / "scripts/check-paired-release.py"
spec = importlib.util.spec_from_file_location("paired_check", FILE)
pair = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pair)


class PairChecks(unittest.TestCase):
    def test_both_exact_signed_platform_artifacts_required(self):
        with tempfile.TemporaryDirectory() as tmp:
            signer, source = "a" * 64, "b" * 40
            root = Path(tmp)
            win, android = root / "windows", root / "android"
            win.mkdir()
            android.mkdir()
            version = "3.3.59"
            for path, asset, extra in [
                (win, f"Monolith-Setup-{version}.exe", {}),
                (android, f"Monolith-Setup-{version}-android.apk", {
                    "appId": "com.monolith.daw", "abi": ["arm64-v8a", "x86_64"],
                    "signerSha256": signer, "versionCode": 3003059,
                }),
            ]:
                (path / asset).write_bytes(b"fixture payload")
                (path / "receipt.json").write_text(json.dumps({
                    "asset": asset, "version": version, "gitSha": source,
                    "sha256": hashlib.sha256(b"fixture payload").hexdigest(), **extra,
                }), encoding="utf-8")
            pair.check_pair(version, source, signer, win, android)
            for wrong_version, wrong_source, wrong_signer in [
                ("3.3.58", source, signer), (version, "c" * 40, signer), (version, source, "d" * 64),
            ]:
                with self.assertRaises(ValueError):
                    pair.check_pair(wrong_version, wrong_source, wrong_signer, win, android)
            apk = android / f"Monolith-Setup-{version}-android.apk"
            apk.write_bytes(b"changed")
            with self.assertRaises(ValueError):
                pair.check_pair(version, source, signer, win, android)
            apk.unlink()
            with self.assertRaises(ValueError):
                pair.check_pair(version, source, signer, win, android)


if __name__ == "__main__":
    unittest.main()
