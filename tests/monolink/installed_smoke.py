#!/usr/bin/env python3
"""Verify the exact installed companion APK on an explicitly disposable Android emulator."""
import argparse
import importlib.util
from pathlib import Path
import sys
import subprocess
import time

from verify_apk import APP_ID, APP_LABEL, DAW_ID, PREVIEW_APP_ID

spec = importlib.util.spec_from_file_location(
    "shared_android_smoke", Path(__file__).parents[1] / "android" / "installed-smoke.py")
smoke = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = smoke
spec.loader.exec_module(smoke)


def launcher_anr_close_control(raw):
    # Only the Android-owned Pixel Launcher prompt may be dismissed. Never
    # dismiss an ANR for MONOLINK (or another process) and count the app as healthy.
    system = smoke.nodes_from_dump(raw, "android")
    if not any(node.exact("Pixel Launcher isn't responding") for node in system):
        return None
    buttons = [node for node in system if node.class_name == "android.widget.Button"
               and node.enabled and node.clickable and node.exact("Close app")]
    return buttons[0] if len(buttons) == 1 else None


class PreviewEmulator(smoke.Emulator):
    launcher_anr_dismissals = 0

    def trees(self):
        reply = self.run("shell", "uiautomator", "dump", "--compressed", self.remote, timeout=15)
        if "dumped to:" not in reply.lower():
            raise smoke.Failure("Android accessibility did not return a fresh hierarchy")
        raw = self.run("exec-out", "cat", self.remote)
        nodes = smoke.nodes_from_dump(raw, self.package)
        if nodes:
            return nodes
        button = launcher_anr_close_control(raw)
        if self.launcher_anr_dismissals < 2 and button is not None:
            self.tap(button)
            self.launcher_anr_dismissals += 1
            print("Dismissed disposable emulator's Pixel Launcher ANR; retrying the MONOLINK UI.")
        raise smoke.Failure("MONOLINK is not visible to Android accessibility")


def view_state(nodes, phase, pairing_open=False):
    labels = {value for item in nodes for value in [item.text, item.description] if value}
    if "Save Project" in labels or "Export / Bounce Mix & Stems..." in labels:
        raise smoke.Failure("DAW controls found in standalone MonoLink")
    if pairing_open:
        if {"Studio Link", "Windows pairing code", "Connect"} <= labels and smoke.app_view(nodes):
            return True
        return False
    baseline = APP_LABEL in labels and smoke.app_view(nodes)
    if phase == "shell":
        return baseline and "Pairing unavailable" in labels
    return (baseline and "Not connected" in labels and
            smoke.control(nodes, "Pair with Windows"))


def capture(report, name):
    """Preserve the real foreground and accessibility tree, without weakening the gate."""
    if not report.artifacts:
        return
    report.artifacts.mkdir(parents=True, exist_ok=True)
    try:
        report.snapshot(name)
    except smoke.Failure as exc:
        print(f"MonoLink screenshot unavailable: {exc}", file=sys.stderr)
    try:
        dump = subprocess.run(
            [*report.command, "shell", "uiautomator", "dump", "--compressed", report.remote],
            check=False, capture_output=True, text=True, timeout=16,
        )
        details = (dump.stdout + " " + dump.stderr).strip().lower()
        if "dumped to:" in details:
            raw = report.run("exec-out", "cat", report.remote, permit_error=True, binary=True)
            if raw.lstrip().startswith((b"<?xml", b"<hierarchy")):
                (report.artifacts / f"{name}.xml").write_bytes(raw)
            else:
                print("MonoLink hierarchy was reported but did not contain XML", file=sys.stderr)
        else:
            reason = "Android UIAutomator reported no idle state" if "idle" in details else (
                "Android UIAutomator produced no fresh hierarchy")
            print(f"MonoLink hierarchy unavailable: {reason} (exit {dump.returncode})", file=sys.stderr)
    except subprocess.TimeoutExpired:
        print("MonoLink hierarchy unavailable: bounded UIAutomator dump timed out", file=sys.stderr)
    except (OSError, smoke.Failure) as exc:
        print(f"MonoLink hierarchy unavailable: {exc}", file=sys.stderr)
    try:
        window = report.run("shell", "dumpsys", "activity", "activities", timeout=10, permit_error=True)
        (report.artifacts / f"{name}-foreground.txt").write_text(
            "\n".join(line for line in window.splitlines()
                      if "mResumedActivity" in line or "topResumedActivity" in line), encoding="utf-8")
    except smoke.Failure as exc:
        print(f"MonoLink foreground diagnostics unavailable: {exc}", file=sys.stderr)


def verify_riff_lap(report):
    # Take the real screenshot during the finite animation. UIAutomator waits
    # for idle, so only require a fresh accessibility tree after the lap.
    report.tap_control("Say hi to RIFF")
    started = time.monotonic()
    time.sleep(0.65)
    report.snapshot("monolink-riff-mid-lap")
    time.sleep(max(0, 3.4 - (time.monotonic() - started)))

    def returned():
        nodes = report.trees()
        if not view_state(nodes, "shell"):
            return False
        return (
            smoke.control(nodes, "Say hi to RIFF") is not None
            and any(node.exact("Let’s make some noise!") for node in nodes)
            and smoke.control(nodes, "Pair with Windows") is None
        )

    smoke.wait(returned, "RIFF returned with capability-off pairing intact", 35)
    capture(report, "monolink-riff-returned")
    print("PASS installed MonoLink RIFF tap/return; pairing remains unavailable")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apk", required=True, type=Path)
    parser.add_argument("--serial", required=True)
    parser.add_argument("--adb", default="adb")
    parser.add_argument("--artifacts", type=Path)
    parser.add_argument("--phase", required=True, choices=("shell", "lan"))
    parser.add_argument("--verify-riff-lap", action="store_true")
    parser.add_argument("--public-preview", action="store_true")
    args = parser.parse_args()
    if args.verify_riff_lap and args.phase != "shell":
        parser.error("RIFF installed verification only runs with pairing disabled")
    if args.public_preview and args.phase != "shell":
        parser.error("Public preview verification requires the pairing-disabled shell")
    args.package = PREVIEW_APP_ID if args.public_preview else APP_ID
    if not args.apk.is_file():
        parser.error("APK path not found")
    report = None
    try:
        report = PreviewEmulator(args) if args.public_preview else smoke.Emulator(args)
        # This gate proves it launches without needing any DAW (stable or
        # co-installable preview). Coexistence is a separate hardware gate.
        excluded = [DAW_ID, DAW_ID + ".preview"]
        if args.public_preview:
            excluded.extend([APP_ID, APP_ID + ".lanqa"])
        for package in excluded:
            if report.run("shell", "pm", "path", package, permit_error=True).startswith("package:"):
                raise smoke.Failure("Run the independent-install gate on an emulator without the DAW")
        report.install(args.apk, reinstall=False)
        report.launch()
        smoke.wait(lambda: view_state(report.trees(), args.phase), "standalone MonoLink entry page", 90)
        capture(report, "monolink-home")
        if args.verify_riff_lap:
            verify_riff_lap(report)
        if args.phase == "lan":
            report.tap_control("Pair with Windows")
            smoke.wait(lambda: view_state(report.trees(), args.phase, True), "native pairing entry", 35)
            report.snapshot("monolink-pairing-entry")
        print(f"PASS independent MONOLINK installed APK {args.phase} entry; exact accessible heading MONOLINK; no DAW installed")
        return 0
    except smoke.Failure as exc:
        print(f"MONOLINK INSTALLED SMOKE FAILED: {exc}", file=sys.stderr)
        if report:
            capture(report, "monolink-entry-failure")
            if hasattr(report, "collect_failure"):
                report.collect_failure()
        return 1
    finally:
        if report:
            try:
                report.run("shell", "rm", "-f", report.remote, permit_error=True)
            except smoke.Failure:
                pass


if __name__ == "__main__":
    sys.exit(main())
