#!/usr/bin/env python3
"""Exercise MONOLINK's real Connect dialog in an offline disposable emulator."""
import argparse
from pathlib import Path
import re
import unicodedata
import sys

from installed_smoke import PreviewEmulator, smoke
from verify_apk import APP_ID, APP_LABEL, DAW_ID, PREVIEW_APP_ID, CONNECT_QA_APP_ID


def main():
    options = argparse.ArgumentParser(description=__doc__)
    options.add_argument("--apk", type=Path, required=True)
    options.add_argument("--serial", required=True)
    options.add_argument("--connect-qa", action="store_true")
    args = options.parse_args()
    args.adb = "adb"
    args.artifacts = None
    args.package = CONNECT_QA_APP_ID if args.connect_qa else PREVIEW_APP_ID
    report = PreviewEmulator(args)
    try:
        for package in (DAW_ID, DAW_ID + ".preview", APP_ID, APP_ID + ".lanqa", APP_ID + ".nearbyqa", PREVIEW_APP_ID if args.connect_qa else CONNECT_QA_APP_ID):
            if report.run("shell", "pm", "path", package, permit_error=True).startswith("package:"):
                raise smoke.Failure("This gate requires only the exact standalone preview install.")
        report.install(args.apk, reinstall=False)
        report.launch()

        def home():
            nodes = report.trees()
            labels = {value for node in nodes for value in (node.text, node.description)}
            return APP_LABEL in labels and smoke.app_view(nodes) and smoke.control(nodes, "Connect")

        seen = set()
        markers = {
            "heading": "Connect to Windows",
            "offline": "Couldn’t search this Wi-Fi. Check the connection and try again.",
            "permission": "MONOLINK doesn’t have local-network access.",
            "idle": "Ready to search your Wi-Fi.",
            "searching": "Looking for MONOLITH studios",
            "interrupted": "Search stopped.",
            "none": "No studios found.",
            "close": "Close",
            "retry": "Search again",
        }

        def norm(value):
            return " ".join(unicodedata.normalize("NFKC", value).replace("’", "'").split())

        def offline_dialog():
            nodes = report.trees()
            labels = {value for node in nodes for value in (node.text, node.description)}
            forbidden = {"Pair with Windows", "Codes match · Pair", "Save Project"}
            normalized = {norm(value) for value in labels}
            found = {key for key, phrase in markers.items()
                     if any(norm(phrase) in value for value in normalized)}
            status = bool({"offline", "interrupted", "none"}.intersection(found))
            close = smoke.control(nodes, re.compile(r"^Close(?:,.*)?$"))
            retry = smoke.control(nodes, re.compile(r"^Search again(?:,.*)?$"))
            forbidden_absent = not forbidden.intersection(labels) and not any(
                value.startswith("MONOLITH Studio ") for value in labels)
            seen.add(tuple(sorted(found | ({"close-control"} if close else set())
                                  | ({"retry-control"} if retry else set())
                                  | (set() if forbidden_absent else {"unexpected-result"}))))
            return "heading" in found and status and forbidden_absent and close and retry

        for _ in range(2):
            smoke.wait(home, "standalone MONOLINK Connect entry", 90)
            report.tap_control("Connect")
            smoke.wait(offline_dialog, "Connect automatically checks native Wi-Fi and fails closed offline", 40)
            if home():
                raise smoke.Failure("Connect returned home without explicit dismissal.")
            report.tap_control(re.compile(r"^Search again(?:,.*)?$"))
            smoke.wait(offline_dialog, "Retry leaves Connect open through the terminal result", 40)
            report.tap_control(re.compile(r"^Close(?:,.*)?$"))
        smoke.wait(home, "MONOLINK returns to its home view", 40)
        print("PASS exact standalone Android APK: Connect stays open through terminal Wi-Fi status and retry, never offers pairing or project controls, and closes explicitly.")
        return 0
    except smoke.Failure as exc:
        if "seen" in locals():
            print(f"Offline emulator UI markers observed (fixed labels only): {sorted(seen)}", file=sys.stderr)
        print(f"MONOLINK OFFLINE NEARBY QA FAILED: {exc}", file=sys.stderr)
        return 1
    finally:
        report.run("shell", "rm", "-f", report.remote, permit_error=True)


if __name__ == "__main__":
    sys.exit(main())
