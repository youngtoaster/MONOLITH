#!/usr/bin/env python3
"""Verify the exact installed companion APK on an explicitly disposable Android emulator."""
import argparse
import importlib.util
from pathlib import Path
import sys

from verify_apk import APP_ID, APP_LABEL, DAW_ID, NEARBY_QA_APP_ID, PHYSICAL_QA_APP_ID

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


class NearbyEmulator(smoke.Emulator):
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apk", required=True, type=Path)
    parser.add_argument("--serial", required=True)
    parser.add_argument("--adb", default="adb")
    parser.add_argument("--artifacts", type=Path)
    parser.add_argument("--phase", required=True, choices=("shell", "lan"))
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--physical-qa", action="store_true")
    mode.add_argument("--nearby-qa", action="store_true")
    args = parser.parse_args()
    if args.physical_qa and args.phase != "lan":
        parser.error("--physical-qa requires --phase lan")
    if args.nearby_qa and args.phase != "lan":
        parser.error("--nearby-qa requires --phase lan")
    args.package = NEARBY_QA_APP_ID if args.nearby_qa else PHYSICAL_QA_APP_ID if args.physical_qa else APP_ID
    if not args.apk.is_file():
        parser.error("APK path not found")
    report = None
    try:
        report = NearbyEmulator(args) if args.nearby_qa else smoke.Emulator(args)
        # This gate proves it launches without needing any DAW (stable or
        # co-installable preview). Coexistence is a separate hardware gate.
        for package in [DAW_ID, DAW_ID + ".preview"]:
            if report.run("shell", "pm", "path", package, permit_error=True).startswith("package:"):
                raise smoke.Failure("Run the independent-install gate on an emulator without the DAW")
        report.install(args.apk, reinstall=False)
        report.launch()
        if args.nearby_qa:
            smoke.wait(lambda: smoke.app_view(report.trees()) and smoke.control(report.trees(), "Connect"),
                       "discovery QA entry", 90)
        else:
            smoke.wait(lambda: view_state(report.trees(), args.phase), "standalone MonoLink entry page", 90)
        report.snapshot("monolink-home")
        if args.phase == "lan":
            if args.nearby_qa:
                report.tap_control("Connect")
                smoke.wait(lambda: smoke.control(report.trees(), "Close"), "scoped listing entry", 35)
                nodes = report.trees()
                labels = {v for n in nodes for v in (n.text, n.description) if v}
                if not any("Nearby listing test only" in value for value in labels):
                    raise smoke.Failure("Expected explicit no-enrollment nearby QA notice")
                if {"Enter code manually", "Windows pairing code", "Pair with Windows"} & labels:
                    raise smoke.Failure("Pairing controls escaped the listing-only gate")
                report.tap_control("Close")
                smoke.wait(lambda: not smoke.control(report.trees(), "Close"), "native scan explicit close", 15)
                report.tap_control("Connect")
                smoke.wait(lambda: smoke.control(report.trees(), "Close"), "listing reopens only after another tap", 15)
                report.snapshot("monolink-nearby-listing")
                report.tap_control("Close")
            else:
                report.tap_control("Pair with Windows")
                smoke.wait(lambda: view_state(report.trees(), args.phase, True), "native pairing entry", 35)
                report.snapshot("monolink-pairing-entry")
        print(f"PASS independent MonoLink installed APK {args.phase} entry; no DAW installed")
        return 0
    except smoke.Failure as exc:
        print(f"MONOLINK INSTALLED SMOKE FAILED: {exc}", file=sys.stderr)
        if report and args.nearby_qa:
            # Disposable CI only. Print bounded known-state booleans, not the raw
            # UI tree, user text, network information, or logcat from other apps.
            try:
                foreground = report.run("shell", "dumpsys", "activity", "activities", permit_error=True)
                active = any("ResumedActivity" in line and args.package + "/" in line for line in foreground.splitlines())
                print(f"Nearby QA activity resumed: {active}", file=sys.stderr)
                try:
                    nodes = report.trees()
                    labels = {value for node in nodes for value in (node.text, node.description) if value}
                    print("Nearby QA visible state: " + repr({
                        "webview": any(node.class_name == "android.webkit.WebView" for node in nodes),
                        "heading": APP_LABEL in labels,
                        "connect_ready": bool(smoke.control(nodes, "Connect")),
                        "pairing_unavailable": "Pairing unavailable" in labels,
                        "manual_button_present": "Pair with Windows" in labels,
                    }), file=sys.stderr)
                except smoke.Failure:
                    print("Nearby QA package accessibility not present.", file=sys.stderr)
            except smoke.Failure:
                print("Nearby QA emulator diagnostics unavailable.", file=sys.stderr)
        if report and hasattr(report, "collect_failure"):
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
