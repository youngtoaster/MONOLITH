#!/usr/bin/env python3
"""Verify Android-target Cargo resolves LAN transport but no DAW/audio dependencies."""
import argparse
from pathlib import Path
import re
import subprocess
import sys

DAW_OR_AUDIO = re.compile(r"^(monolith-daw|cpal|oboe(?:-sys)?|midir|hound|"
                          r"symphonia(?:-.*)?|rubato|flacenc|ebur128)$")


def dependency_names(graph):
    return {line.split()[0] for line in graph.splitlines() if line.strip()}


def verify(graph, phase):
    names = dependency_names(graph)
    if not names or "monolink" not in names:
        raise ValueError("Was not given the MonoLink Cargo graph.")
    bad = sorted(name for name in names if DAW_OR_AUDIO.fullmatch(name))
    if bad:
        raise ValueError("Unexpected audio or DAW graph dependencies: " + ", ".join(bad))
    if phase == "lan" and "monolith-lan-transport" not in names:
        raise ValueError("LAN app does not resolve the shared transport crate.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", default=Path("apps/monolink/src-tauri/Cargo.toml"), type=Path)
    parser.add_argument("--phase", choices=("shell", "lan"), required=True)
    args = parser.parse_args()
    try:
        for arch in ("aarch64", "x86_64"):
            graph = subprocess.check_output(["cargo", "tree", "--locked", "--manifest-path",
                str(args.manifest), "--target", f"{arch}-linux-android", "-e", "normal",
                "--prefix", "none", "--format", "{p}"], text=True, timeout=120)
            verify(graph, args.phase)
            print(f"PASS MonoLink {arch} Android Cargo graph")
        return 0
    except (ValueError, OSError, subprocess.SubprocessError) as exc:
        print(f"MONOLINK GRAPH CHECK FAILED: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
