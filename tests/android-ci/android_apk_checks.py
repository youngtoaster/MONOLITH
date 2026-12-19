import importlib.util
import tempfile
import unittest
from pathlib import Path
from zipfile import ZipFile

FILE = Path(__file__).resolve().parents[2] / "scripts/check-android-apk.py"
spec = importlib.util.spec_from_file_location("apk_check", FILE)
apk = importlib.util.module_from_spec(spec)
spec.loader.exec_module(apk)


class ApkCheckTests(unittest.TestCase):
    def test_version_code_is_deterministic(self):
        self.assertEqual(apk.stable_code("3.3.58", {}), 3003058)
        with self.assertRaises(ValueError):
            apk.stable_code("3.3.1000", {})
        with self.assertRaises(ValueError):
            apk.stable_code("3.3.58", {"bundle": {"android": {"autoIncrementVersionCode": True}}})

    def test_manifest_version_and_debug_policy(self):
        data = "package: name='com.monolith.daw' versionCode='3003058' versionName='3.3.58' platformBuildVersionName='15'\n"
        apk.check_manifest(data, "3.3.58", 3003058)
        apk.check_manifest(data + "application-debuggable\n", "3.3.58", 3003058, qa=True)
        with self.assertRaises(ValueError):
            apk.check_manifest(data + "application-debuggable\n", "3.3.58", 3003058)
        with self.assertRaises(ValueError):
            apk.check_manifest(data.replace("com.monolith.daw", "com.other"), "3.3.58", 3003058)
        with self.assertRaises(ValueError):
            apk.check_manifest(data, "3.3.59", 3003059)

    def test_signature_exact_and_non_debug(self):
        pin = "aa" * 32
        verified = f"Verified using v2 scheme (APK Signature Scheme v2): true\nSigner #1 certificate SHA-256 digest: {pin}\n"
        self.assertEqual(apk.signer_fingerprint(verified, pin), pin)
        for bad in [verified.replace("true", "false"), verified + verified, verified.replace(pin, "bb" * 32)]:
            with self.assertRaises(ValueError):
                apk.signer_fingerprint(bad, pin)
        with self.assertRaises(ValueError):
            apk.signer_fingerprint(verified, "")

    def test_fat_apk_has_native_device_and_emulator_abis(self):
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / "fixture.apk"
            with ZipFile(file, "w") as z:
                z.writestr("lib/arm64-v8a/libmonolith.so", b"not real")
            with self.assertRaises(ValueError):
                apk.check_archive(file)
            with ZipFile(file, "a") as z:
                z.writestr("lib/x86_64/libmonolith.so", b"not real")
            apk.check_archive(file)


if __name__ == "__main__":
    unittest.main()
