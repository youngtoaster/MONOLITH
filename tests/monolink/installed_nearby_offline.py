#!/usr/bin/env python3
"""Exercise MONOLINK's real Connect dialog in an offline disposable emulator."""
import argparse
from pathlib import Path
import sys

from installed_smoke import PreviewEmulator, smoke
from verify_apk import APP_ID, APP_LABEL, DAW_ID, PREVIEW_APP_ID


def main():
    options = argparse.ArgumentParser(description=__doc__)
    options.add_argument("--apk", type=Path, required=True)
    options.add_argument("--serial", required=True)
    args = options.parse_args()
    args.adb = "adb"
    args.artifacts = None
    args.package = PREVIEW_APP_ID
    report = PreviewEmulator(args)
    try:
        for package in (DAW_ID, DAW_ID + ".preview", APP_ID, APP_ID + ".lanqa", APP_ID + ".nearbyqa"):
            if report.run("shell", "pm", "path", package, permit_error=True).startswith("package:"):
                raise smoke.Failure("This gate requires only the exact standalone preview install.")
        report.install(args.apk, reinstall=False)
        report.launch()

        def home():
            nodes = report.trees()
            labels = {value for node in nodes for value in (node.text, node.description)}
            return APP_LABEL in labels and smoke.app_view(nodes) and smoke.control(nodes, "Connect")

        def offline_dialog():
            nodes = report.trees()
            labels = {value for node in nodes for value in (node.text, node.description)}
            forbidden = {"Pair with Windows", "Codes match · Pair", "Save Project"}
            return ("Connect to Windows" in labels
                    and "Couldn’t search this Wi-Fi. Check the connection and try again." in labels
                    and not forbidden.intersection(labels)
                    and not any(value.startswith("MONOLITH Studio ") for value in labels)
                    and smoke.control(nodes, "Close")
                    and smoke.control(nodes, "Search again"))

        for _ in range(2):
            smoke.wait(home, "standalone MONOLINK Connect entry", 90)
            report.tap_control("Connect")
            smoke.wait(offline_dialog, "Connect automatically checks native Wi-Fi and fails closed offline", 40)
            report.tap_control("Search again")
            smoke.wait(offline_dialog, "Retry stays offline without showing pairing", 40)
            report.tap_control("Close")
        smoke.wait(home, "MONOLINK returns to its home view", 40)
        print("PASS exact standalone Android APK: Connect checks the native Wi-Fi gate, never pairs/offers live project controls, and retries/closes offline.")
        return 0
    except smoke.Failure as exc:
        print(f"MONOLINK OFFLINE NEARBY QA FAILED: {exc}", file=sys.stderr)
        return 1
    finally:
        report.run("shell", "rm", "-f", report.remote, permit_error=True)


if __name__ == "__main__":
    sys.exit(main())
