"""Offline identity, paired version, ABI and signer checks for a built APK."""
import argparse
import hashlib
import json
import re
import struct
import subprocess
from pathlib import Path
from zipfile import ZipFile

APP_ID = "com.monolith.daw"
ABIS = {"arm64-v8a": 183, "x86_64": 62}
PAGE_SIZE = 16_384


def stable_code(version, config):
    if not re.fullmatch(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)", version):
        raise ValueError("Expected one numeric stable semantic version.")
    android = config.get("bundle", {}).get("android", {})
    if android.get("autoIncrementVersionCode"):
        raise ValueError("Stable Android versionCode must be deterministic.")
    major, minor, patch = map(int, version.split("."))
    value = android.get("versionCode")
    if value is None:
        if minor >= 1000 or patch >= 1000:
            raise ValueError("Android semver components minor/patch must each be below 1000.")
        value = major * 1_000_000 + minor * 1_000 + patch
    if type(value) is not int or not 1 <= value <= 2_100_000_000:
        raise ValueError("Invalid Android versionCode.")
    return value


def check_manifest(text, version, code, qa=False):
    packages = re.findall(r"^package: name='([^']+)' versionCode='([^']+)' versionName='([^']+)'", text, re.M)
    if packages != [(APP_ID, str(code), version)]:
        raise ValueError("APK package/version identity differs from the paired release.")
    debug = bool(re.search(r"^application-debuggable\s*$", text, re.M))
    if debug and not qa:
        raise ValueError("A debuggable APK cannot go to stable GitHub Releases.")


def signer_fingerprint(text, expected):
    pin = expected.strip().lower()
    if not re.fullmatch(r"[a-f0-9]{64}", pin):
        raise ValueError("A pinned release signer SHA-256 is required.")
    certificates = re.findall(r"^Signer #\d+ certificate SHA-256 digest: ([\da-fA-F:]+)\s*$", text, re.M)
    if [x.replace(":", "").lower() for x in certificates] != [pin]:
        raise ValueError("APK signing certificate does not match the pinned stable signer.")
    if not re.search(r"^Verified using v(?:2|3(?:\.1)?) scheme .*: true\s*$", text, re.M):
        raise ValueError("APK is missing a verified current Android signature scheme.")
    return pin


def check_native_elf(lib, abi):
    header = lib.read(64)
    if len(header) != 64 or not header.startswith(b"\x7fELF\x02\x01\x01"):
        raise ValueError("APK native library is not a little-endian ELF64 object.")
    kind, machine = struct.unpack_from("<HH", header, 16)
    if kind != 3 or machine != ABIS[abi]:
        raise ValueError("APK native library architecture does not match its ABI.")
    phoff = struct.unpack_from("<Q", header, 32)[0]
    phsize, count = struct.unpack_from("<HH", header, 54)
    if phoff < 64 or phoff > 4096 or phsize != 56 or not 1 <= count <= 128:
        raise ValueError("Invalid native program header table.")
    lib.seek(phoff)
    seen_load = False
    for _ in range(count):
        data = lib.read(phsize)
        if len(data) != phsize:
            raise ValueError("Truncated native program header table.")
        typ, _, offset, vaddr, _, _, _, align = struct.unpack("<IIQQQQQQ", data)
        if typ != 1:
            continue
        seen_load = True
        if align < PAGE_SIZE or align & (align - 1) or offset % align != vaddr % align:
            raise ValueError("APK contains a native library not compatible with 16 KB page sizes.")
    if not seen_load:
        raise ValueError("APK native library has no loadable segments.")


def check_archive(apk):
    with ZipFile(apk) as z:
        entries = z.namelist()
        if len(set(entries)) != len(entries):
            raise ValueError("APK contains duplicate records.")
        libraries = {abi: False for abi in ABIS}
        for entry in entries:
            if entry.startswith("lib/") and entry.endswith(".so"):
                parts = entry.split("/")
                if len(parts) != 3 or parts[1] not in libraries:
                    raise ValueError("Unexpected native library path or ABI in the universal Android APK.")
                _, abi, _ = parts
                with z.open(entry) as lib:
                    check_native_elf(lib, abi)
                libraries[abi] = True
        if not all(libraries.values()):
            raise ValueError("Universal APK is missing native ARM64 or x86-64 libraries.")


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--apk", required=True, type=Path)
    p.add_argument("--version", required=True)
    p.add_argument("--config", required=True, type=Path)
    p.add_argument("--aapt2", required=True)
    p.add_argument("--apksigner", required=True)
    p.add_argument("--signer", default="")
    p.add_argument("--sha", default="")
    p.add_argument("--receipt", type=Path)
    p.add_argument("--qa-only", action="store_true")
    args = p.parse_args()
    code = stable_code(args.version, json.loads(args.config.read_text(encoding="utf-8")))
    check_archive(args.apk)
    text = subprocess.check_output([args.aapt2, "dump", "badging", str(args.apk)], text=True)
    check_manifest(text, args.version, code, args.qa_only)
    verify = subprocess.check_output([args.apksigner, "verify", "--verbose", "--print-certs", "-Werr", str(args.apk)], text=True)
    signer = None if args.qa_only else signer_fingerprint(verify, args.signer)
    if args.receipt:
        if args.qa_only or not re.fullmatch(r"[a-f0-9]{40}", args.sha):
            raise ValueError("Only an exact signed stable APK can receive a release receipt.")
        with args.apk.open("rb") as apk:
            sha256 = hashlib.file_digest(apk, "sha256").hexdigest()
        args.receipt.write_text(json.dumps({
            "appId": APP_ID, "abi": sorted(ABIS), "signerSha256": signer, "versionCode": code,
            "version": args.version, "gitSha": args.sha, "asset": args.apk.name, "sha256": sha256,
        }) + "\n", encoding="utf-8")
    print(f"Verified Android {'QA' if args.qa_only else 'stable'} APK {args.version} ({code}), {APP_ID}, ARM64 and x86-64.")


if __name__ == "__main__":
    main()
