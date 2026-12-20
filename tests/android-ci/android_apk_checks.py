import importlib.util
import io
import struct
import tempfile
import unittest
from pathlib import Path
from zipfile import ZipFile

FILE = Path(__file__).resolve().parents[2] / "scripts/check-android-apk.py"
spec = importlib.util.spec_from_file_location("apk_check", FILE)
apk = importlib.util.module_from_spec(spec)
spec.loader.exec_module(apk)


def elf(machine, align=16_384, offset=0, vaddr=0, load_type=1):
    header = bytearray(64)
    header[:7] = b"\x7fELF\x02\x01\x01"
    struct.pack_into("<HH", header, 16, 3, machine)
    struct.pack_into("<Q", header, 32, 64)
    struct.pack_into("<HH", header, 54, 56, 1)
    return header + struct.pack("<IIQQQQQQ", load_type, 5, offset, vaddr, 0, 0, 0, align)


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
                z.writestr("lib/arm64-v8a/libmonolith.so", elf(183))
            with self.assertRaises(ValueError):
                apk.check_archive(file)
            with ZipFile(file, "a") as z:
                z.writestr("lib/x86_64/libmonolith.so", elf(62))
            apk.check_archive(file)

    def test_native_elf_load_segments_support_16k_pages(self):
        apk.check_native_elf(io.BytesIO(elf(183, offset=32_768, vaddr=16_384)), "arm64-v8a")
        for data in (
            elf(62), elf(183, align=4096), elf(183, offset=4096), elf(183, load_type=2),
            elf(183)[:-1], b"not an ELF",
        ):
            with self.assertRaises(ValueError):
                apk.check_native_elf(io.BytesIO(data), "arm64-v8a")


if __name__ == "__main__":
    unittest.main()
