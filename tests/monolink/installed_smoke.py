#!/usr/bin/env python3
"""Verify the exact installed companion APK on an explicitly disposable Android emulator."""
import argparse
import importlib.util
from pathlib import Path
import sys

from verify_apk import APP_ID, DAW_ID, PHYSICAL_QA_APP_ID

spec = importlib.util.spec_from_file_location(
    "shared_android_smoke", Path(__file__).parents[1] / "android" / "installed-smoke.py")
smoke = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = smoke
spec.loader.exec_module(smoke)


def view_state(nodes, phase, pairing_open=False):
    labels = {value for item in nodes for value in [item.text, item.description] if value}
    if "Save Project" in labels or "Export / Bounce Mix & Stems..." in labels:
        raise smoke.Failure("DAW controls found in standalone MonoLink")
    if pairing_open:
        if {"Studio Link", "Windows pairing code", "Connect"} <= labels and smoke.app_view(nodes):
            return True
        return False
    baseline = "MonoLink" in labels and smoke.app_view(nodes)
    if phase == "shell":
        return baseline and "Pairing unavailable" in labels
    return (baseline and "Not connected" in labels and
            smoke.control(nodes, "Pair with Windows"))


def record_failure(report, artifacts):
    # This process runs only on the disposable emulator and never enters a
    # real pairing code. Keep evidence scoped to launcher readiness.
    if not artifacts:
        return
    artifacts.mkdir(parents=True, exist_ok=True)
    try:
        report.snapshot("monolink-launch-failure")
    except smoke.Failure:
        pass
    try:
        report.run("shell", "rm", "-f", report.remote, permit_error=True)
        reply = report.run("shell", "uiautomator", "dump", "--compressed", report.remote,
                           timeout=15, permit_error=True)
        if "dumped to:" in reply.lower():
            xml = report.run("exec-out", "cat", report.remote, binary=True, permit_error=True)
            if 0 < len(xml) <= 512 * 1024:
                (artifacts / "monolink-launch-failure.xml").write_bytes(xml)
    except smoke.Failure:
        pass
    try:
        current = report.run("shell", "dumpsys", "activity", "activities", permit_error=True)
        resumed = [line.strip() for line in current.splitlines()
                   if "mResumedActivity" in line or "topResumedActivity" in line]
        (artifacts / "monolink-foreground.txt").write_text("\n".join(resumed[:12]) + "\n")
    except smoke.Failure:
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apk", required=True, type=Path)
    parser.add_argument("--serial", required=True)
    parser.add_argument("--adb", default="adb")
    parser.add_argument("--artifacts", type=Path)
    parser.add_argument("--phase", required=True, choices=("shell", "lan"))
    parser.add_argument("--physical-qa", action="store_true")
    args = parser.parse_args()
    if args.physical_qa and args.phase != "lan":
        parser.error("--physical-qa requires --phase lan")
    args.package = PHYSICAL_QA_APP_ID if args.physical_qa else APP_ID
    if not args.apk.is_file():
        parser.error("APK path not found")
    report = None
    try:
        report = smoke.Emulator(args)
        # This gate proves it launches without needing any DAW (stable or
        # co-installable preview). Coexistence is a separate hardware gate.
        for package in [DAW_ID, DAW_ID + ".preview"]:
            if report.run("shell", "pm", "path", package, permit_error=True).startswith("package:"):
                raise smoke.Failure("Run the independent-install gate on an emulator without the DAW")
        report.install(args.apk, reinstall=False)
        report.launch()
        smoke.wait(lambda: view_state(report.trees(), args.phase), "standalone MonoLink entry page", 90)
        report.snapshot("monolink-home")
        if args.phase == "lan":
            report.tap_control("Pair with Windows")
            smoke.wait(lambda: view_state(report.trees(), args.phase, True), "native pairing entry", 35)
            report.snapshot("monolink-pairing-entry")
        print(f"PASS independent MonoLink installed APK {args.phase} entry; no DAW installed")
        return 0
    except smoke.Failure as exc:
        print(f"MONOLINK INSTALLED SMOKE FAILED: {exc}", file=sys.stderr)
        if report:
            record_failure(report, args.artifacts)
        return 1
    finally:
        if report:
            try:
                report.run("shell", "rm", "-f", report.remote, permit_error=True)
            except smoke.Failure:
                pass


if __name__ == "__main__":
    sys.exit(main())
