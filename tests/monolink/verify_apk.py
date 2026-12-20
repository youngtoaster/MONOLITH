#!/usr/bin/env python3
"""Verify the isolated MonoLink Android package, manifest, and APK signer."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import struct
import subprocess
import sys
from zipfile import BadZipFile, ZipFile

APP_ID = "com.monolith.monolink"
PREVIEW_APP_ID = APP_ID + ".preview"
PREVIEW_VERSION = "0.1.0-preview.1"
CONNECT_QA_APP_ID = APP_ID + ".connectqa"
CONNECT_QA_VERSION = "0.1.0-connect.qa1"
CONNECT_QA_LABEL = "MONOLINK Connect QA"
APP_LABEL = "MONOLINK"
DAW_ID = "com.monolith.daw"
ABIS = {"arm64-v8a": 183, "x86_64": 62}
LAN_PERMISSIONS = {"android.permission.ACCESS_NETWORK_STATE", "android.permission.INTERNET"}
ANDROIDX_RECEIVER_PERMISSION = APP_ID + ".DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION"
FORBIDDEN_ASSET = re.compile(r"(?:^|[/_.-])(?:daw|cpal|oboe|logic-reader|vst3|clap)(?:[/_.-]|$)", re.I)


def verify_badging(text, phase, allow_debug=False, *, manifest_tree=None, preview=False, connect_qa=False):
    app_id = CONNECT_QA_APP_ID if connect_qa else PREVIEW_APP_ID if preview else APP_ID
    app_label = CONNECT_QA_LABEL if connect_qa else APP_LABEL
    receiver_permission = app_id + ".DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION"
    if (preview or connect_qa) and allow_debug:
        raise ValueError("The public preview must be non-debuggable.")
    packages = re.findall(r"^package: name='([^']+)' versionCode='([^']+)' versionName='([^']+)'", text, re.M)
    if len(packages) != 1 or packages[0][0] != app_id:
        raise ValueError("Expected MonoLink only; a MONOLITH APK is not interchangeable.")
    _, code, version = packages[0]
    if not re.fullmatch(r"[1-9][0-9]{0,9}", code) or not version.strip():
        raise ValueError("Expected a nonzero versionCode and an explicit versionName.")
    if preview and (code, version) != ("1", PREVIEW_VERSION):
        raise ValueError("Expected exact immutable public preview version.")
    if connect_qa and (code, version) != ("1", CONNECT_QA_VERSION):
        raise ValueError("Expected the exact isolated Connect QA version.")
    labels = re.findall(r"^application-label:'([^']+)'", text, re.M)
    if labels != [app_label]:
        raise ValueError("Expected the application label MONOLINK.")
    launchers = re.findall(r"^launchable-activity:[^\r\n]*", text, re.M)
    if len(launchers) != 1:
        raise ValueError("Expected exactly one launcher activity.")
    launcher = re.match(r"^launchable-activity:[ \t]+name='([^']+)'[ \t]+label='([^']*)'", launchers[0])
    if not launcher or launcher.group(1) != APP_ID + ".MainActivity":
        raise ValueError("Expected one launcher in MONOLINK's own namespace.")
    if launcher.group(2) != app_label:
        raise ValueError("Expected the resolved launcher activity label MONOLINK.")
    if not allow_debug and re.search(r"^application-debuggable\s*$", text, re.M):
        raise ValueError("Debuggable APK refused; pass --allow-debug only for isolated QA.")
    requests = re.findall(r"^uses-permission[^:]*: name='([^']+)'", text, re.M)
    wanted = set(LAN_PERMISSIONS) if phase == "lan" else set()
    if receiver_permission in requests:
        ordinary = re.findall(r"^uses-permission: name='([^']+)'", text, re.M)
        if ordinary.count(receiver_permission) != 1 or not manifest_tree:
            raise ValueError("AndroidX receiver permission lacks its own signature-only declaration.")
        verify_androidx_receiver(manifest_tree, receiver_permission)
        wanted.add(receiver_permission)
    if len(set(requests)) != len(requests) or set(requests) != wanted:
        raise ValueError("APK must request only the exact permissions for this MonoLink phase.")
    return code, version


def verify_androidx_receiver(tree, receiver_permission=ANDROIDX_RECEIVER_PERMISSION):
    # AndroidX uses this exact app-owned signature permission as a fallback for
    # receivers not exported to other apps. It grants no Android platform access.
    # Validate the structured declaration from the same binary manifest, not a
    # suffix match, a declared permission from another app, or an opaque badge.
    sections = []
    stack = []
    for line in tree.splitlines():
        node = re.match(r"^( *)E: (\S+)", line)
        if node:
            indent = len(node[1])
            while stack and stack[-1][0] >= indent:
                stack.pop()
            parent = [tag for _, tag, _ in stack]
            attributes = []
            stack.append((indent, node[2], attributes))
            if parent == ["manifest"] and node[2] == "permission":
                sections.append(attributes)
            continue
        attr = re.match(
            r"^( *)A: (?:android|http://schemas\.android\.com/apk/res/android):"
            r"(name|protectionLevel)(?:\((0x[\da-fA-F]+)\))?=(.*)$", line)
        if attr and stack and len(attr[1]) > stack[-1][0]:
            name, resource_id, value = attr[2], attr[3], attr[4]
            expected_id = {"name": 0x01010003, "protectionLevel": 0x01010009}[name]
            # A name printed with an unexpected ID isn't the Android attribute
            # the OS uses. Preserve it as a failing value, never an allowlist match.
            if resource_id is not None and int(resource_id, 16) != expected_id:
                value = ""
            stack[-1][2].append((name, value))
    identity = re.escape(receiver_permission)
    exact_name = re.compile(rf'"{identity}"(?: \(Raw: "{identity}"\))?')
    declarations = [
        fields for fields in sections if any(
            attr == "name" and exact_name.fullmatch(value) for attr, value in fields
        )
    ]
    if len(declarations) != 1:
        raise ValueError("Expected one direct AndroidX receiver permission declaration.")
    names = [value for attr, value in declarations[0] if attr == "name"]
    levels = [value for attr, value in declarations[0] if attr == "protectionLevel"]
    if (len(names) != 1 or len(levels) != 1 or
            not re.fullmatch(r"(?:\(type 0x1[01]\))?(?:0x0*2|2)", levels[0])):
        raise ValueError("AndroidX receiver permission must be exclusively signature-protected.")


def verify_cleartext(tree):
    line = [s for s in tree.splitlines() if "usesCleartextTraffic" in s]
    if len(line) != 1 or not re.search(r"=(?:false|\(type 0x12\)0x0)\s*$", line[0]):
        raise ValueError("Android manifest must explicitly disable cleartext traffic.")


def verify_elf(stream, architecture):
    header = stream.read(64)
    if len(header) != 64 or not header.startswith(b"\x7fELF\x02\x01\x01"):
        raise ValueError("Native payload is not little-endian ELF64.")
    if struct.unpack_from("<HH", header, 16) != (3, architecture):
        raise ValueError("Native payload did not match its ABI.")
    offset = struct.unpack_from("<Q", header, 32)[0]
    size, count = struct.unpack_from("<HH", header, 54)
    if not 64 <= offset <= 4096 or size != 56 or not 1 <= count <= 128:
        raise ValueError("Invalid native ELF program header table.")
    stream.seek(offset)
    loads = 0
    for _ in range(count):
        raw = stream.read(size)
        if len(raw) != size:
            raise ValueError("Truncated native ELF program header table.")
        kind, _, off, addr, *_unused, align = struct.unpack("<IIQQQQQQ", raw)
        if kind != 1:
            continue
        loads += 1
        if align < 16384 or align & (align - 1) or off % align != addr % align:
            raise ValueError("MonoLink native payload is not 16 KB page compatible.")
    if not loads:
        raise ValueError("No loadable native ELF segments found.")


def verify_archive(apk, libname):
    if not re.fullmatch(r"libmonolink[a-z0-9_]*\.so", libname):
        raise ValueError("Expected MonoLink's own JNI library name.")
    expected = {f"lib/{abi}/{libname}" for abi in ABIS}
    with ZipFile(apk) as zip_:
        paths = zip_.namelist()
        if len(paths) != len(set(paths)):
            raise ValueError("Duplicate APK paths.")
        if {name for name in paths if name.startswith("lib/") and not name.endswith("/")} != expected:
            raise ValueError("Expected only the MonoLink JNI library for x86_64 and arm64-v8a.")
        for abi, machine in ABIS.items():
            with zip_.open(f"lib/{abi}/{libname}") as lib:
                verify_elf(lib, machine)
        for name in paths:
            if name.startswith("assets/") and FORBIDDEN_ASSET.search(name):
                raise ValueError("APK contains a DAW-only asset.")
            if not re.fullmatch(r"classes\d*\.dex", name):
                continue
            info = zip_.getinfo(name)
            if info.file_size > 64 * 1024 * 1024:
                raise ValueError("Unexpectedly large MonoLink classes payload.")
            if b"Lcom/monolith/daw/" in zip_.read(info):
                raise ValueError("APK includes classes compiled in the DAW namespace.")
        if "classes.dex" not in paths or "AndroidManifest.xml" not in paths:
            raise ValueError("Incomplete Android application archive.")


def verify_signer(text, expected=None):
    pins = re.findall(r"^Signer #\d+ certificate SHA-256 digest: ([\da-fA-F:]+)\s*$", text, re.M)
    fingerprints = [pin.replace(":", "").lower() for pin in pins]
    if len(fingerprints) != 1 or not re.fullmatch(r"[a-f0-9]{64}", fingerprints[0]):
        raise ValueError("Expected a single valid signer SHA-256 fingerprint.")
    if expected is not None and fingerprints[0] != expected.lower():
        raise ValueError("Does not match the pinned MonoLink signer.")
    if not re.search(r"^Verified using v(?:2|3(?:\.1)?) scheme .*: true\s*$", text, re.M):
        raise ValueError("APK lacks a verified v2/v3 signature scheme.")
    return fingerprints[0]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apk", required=True, type=Path)
    parser.add_argument("--aapt2", required=True)
    parser.add_argument("--apksigner", required=True)
    parser.add_argument("--phase", choices=("shell", "lan"), required=True)
    parser.add_argument("--lib", default="libmonolink_lib.so")
    parser.add_argument("--allow-debug", action="store_true")
    identity = parser.add_mutually_exclusive_group()
    identity.add_argument("--public-preview", action="store_true")
    identity.add_argument("--connect-qa", action="store_true")
    parser.add_argument("--signer-sha256")
    args = parser.parse_args()
    try:
        manifest_tree = subprocess.check_output(
            [args.aapt2, "dump", "xmltree", "--file", "AndroidManifest.xml", str(args.apk)],
            text=True, timeout=25)
        code, version = verify_badging(subprocess.check_output(
            [args.aapt2, "dump", "badging", str(args.apk)], text=True, timeout=25),
            args.phase, args.allow_debug, manifest_tree=manifest_tree, preview=args.public_preview, connect_qa=args.connect_qa)
        verify_cleartext(manifest_tree)
        verify_archive(args.apk, args.lib)
        signer = verify_signer(subprocess.check_output([
            args.apksigner, "verify", "--verbose", "--print-certs", "-Werr", str(args.apk)
        ], text=True, timeout=25), args.signer_sha256)
        with args.apk.open("rb") as apk:
            digest = hashlib.file_digest(apk, "sha256").hexdigest()
        app_id = CONNECT_QA_APP_ID if args.connect_qa else PREVIEW_APP_ID if args.public_preview else APP_ID
        label = CONNECT_QA_LABEL if args.connect_qa else APP_LABEL
        print(json.dumps({"package": app_id, "applicationLabel": label,
                          "launcherLabel": label, "phase": args.phase, "abi": sorted(ABIS),
                          "versionName": version, "versionCode": int(code), "sha256": digest,
                          "signerSha256": signer}, sort_keys=True))
        return 0
    except (ValueError, BadZipFile, OSError, subprocess.SubprocessError) as exc:
        print(f"MONOLINK APK VERIFICATION FAILED: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
