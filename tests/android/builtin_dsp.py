#!/usr/bin/env python3
"""Check native Android WAV bounces; never treats a screenshot or UI state as DSP evidence."""
import argparse
import json
import math
from pathlib import Path
import re
import struct
import subprocess
import sys
import wave

RATE = 48_000
PCM_TOL = 3 / 32768
MAX_BYTES = 12 * 1024 * 1024
SIGNALS = {"gain", "sample-delay", "bpm-counter", "click-synth"}


def signal(n, silence=False):
    if silence:
        return 0, 0
    # Distinct stereo transient and low-level segments; nonzero and invertible.
    if n in (RATE // 4, RATE * 3 // 4):
        return 16100, -9980
    if RATE // 2 <= n < RATE * 3 // 4 or RATE <= n < RATE * 3 // 2:
        return (round(6600 * math.sin(2 * math.pi * 220 * n / RATE)),
                round(4200 * math.sin(2 * math.pi * 660 * n / RATE)))
    return 0, 0


def generate(folder):
    folder.mkdir(parents=True, exist_ok=True)
    for name, silence in (("monolith-dsp-probe.wav", False), ("monolith-dsp-silence.wav", True)):
        with (folder / name).open("xb") as handle, wave.open(handle, "wb") as wav:
            wav.setparams((2, 2, RATE, 0, "NONE", "not compressed"))
            frames = bytearray()
            for n in range(2 * RATE):
                frames.extend(struct.pack("<hh", *signal(n, silence)))
            wav.writeframes(frames)


def read(path):
    if not 44 <= path.stat().st_size <= MAX_BYTES:
        raise ValueError(f"Missing or invalid-sized WAV: {path.name}")
    try:
        with wave.open(str(path), "rb") as wav:
            if (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) != (2, 2, RATE):
                raise ValueError(f"Not stereo 48 kHz, 16-bit PCM: {path.name}")
            frames = wav.getnframes()
            if not 2 * RATE <= frames <= 50 * RATE:
                raise ValueError(f"Unexpected render duration: {path.name}")
            raw = wav.readframes(frames)
    except (EOFError, wave.Error) as error:
        raise ValueError(f"Invalid WAV: {path.name}") from error
    if len(raw) != frames * 4:
        raise ValueError(f"Truncated WAV: {path.name}")
    return [tuple(v / 32768 for v in frame) for frame in struct.iter_unpack("<hh", raw)]


def peak(values):
    return max(abs(x) for frame in values for x in frame)


def test_pair(kind, dry, wet):
    if len(dry) != len(wet):
        raise ValueError("Wet and bypass must contain the same number of frames")
    if max(peak(dry), peak(wet)) >= 0.99:
        raise ValueError("Clipped test bounce; lower the fixture's track level")
    if kind == "click-synth":
        if peak(dry) > PCM_TOL:
            raise ValueError("Click bypass and global metronome must be silent")
        # At 120 BPM each 15 ms beat window must have a transient; away
        # from beats the probe must remain silent (no constant noise or tone).
        measured = min(peak(wet[n:n + 720]) for n in range(0, 96_000, 24_000))
        quiet = max(peak(wet[n + 12_000:n + 20_000]) for n in range(0, 96_000, 24_000))
        if measured < 0.01 or quiet > PCM_TOL:
            raise ValueError("Click does not generate isolated transport-synced beats")
        return {"minimum_beat_peak": measured, "off_beat_peak": quiet}

    if peak(dry) < 0.05 or any(max(abs(x[c]) for x in dry) < 0.04 for c in (0, 1)):
        raise ValueError("Bypass signal missing in one or both channels")
    # Verify actual stereo fixture and source timing, not just nonzero output.
    pulse = RATE // 4
    for c, sign in enumerate((1, -1)):
        if sign * dry[pulse][c] < 0.04 or max(abs(f[c]) for f in dry[:pulse]) > PCM_TOL:
            raise ValueError("Bypass does not contain the original stereo fixture transient at frame 12000")

    if kind == "gain":
        residual = max(abs(w - (10**(-6 / 20)) * d) for a, b in zip(dry, wet) for d, w in zip(a, b))
        if residual > PCM_TOL:
            raise ValueError("Gain is not the expected -6.0 dB (~half amplitude)")
        return {"max_minus_six_db_residual": residual}
    if kind == "sample-delay":
        # Distinct known channel delays verify delay, block continuity and channel ordering.
        shifts = [0, 300]
        residual = max(abs(wet[n][c] - (dry[n - s][c] if n >= s else 0))
                       for c, s in enumerate(shifts) for n in range(len(dry)))
        if residual > PCM_TOL:
            raise ValueError("Expected 0 samples left and exactly 300 samples right")
        return {"expected_sample_offsets": shifts, "max_residual": residual}
    if kind == "bpm-counter":
        residual = max(abs(w - d) for a, b in zip(dry, wet) for d, w in zip(a, b))
        if residual > PCM_TOL:
            raise ValueError("Read-only analyzer changed the audio")
        return {"max_passthrough_residual": residual, "tempo_readout_verified": False}
    raise ValueError("Undefined plug-in oracle")


def pull_bounces(folder, adb, serial, package, kinds):
    if not re.fullmatch(r"emulator-\d+", serial):
        raise ValueError("ADB capture is only allowed on disposable emulators")
    if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+", package):
        raise ValueError("Invalid Android application ID")
    folder.mkdir(parents=True, exist_ok=False)
    for kind in kinds:
        for state in ("bypass", "enabled"):
            name = f"qa-{kind}-{state}.wav"
            remote = f"files/Monolith Projects/Bounces/qa-{kind}-{state}_Master.wav"
            result = subprocess.run([adb, "-s", serial, "exec-out", "run-as", package,
                                     "cat", "'" + remote + "'"], capture_output=True, check=False, timeout=30)
            if result.returncode or not result.stdout.startswith(b"RIFF"):
                raise ValueError(f"Unable to capture {name} from a debuggable installed APK")
            (folder / name).write_bytes(result.stdout)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    source = modes.add_parser("fixtures")
    source.add_argument("folder", type=Path)
    verify = modes.add_parser("verify")
    verify.add_argument("folder", type=Path)
    install = modes.add_parser("pull-and-verify")
    install.add_argument("folder", type=Path)
    install.add_argument("--adb", default="adb")
    install.add_argument("--serial", required=True)
    install.add_argument("--package", default="com.monolith.daw")
    for mode in [verify, install]:
        mode.add_argument("kinds", nargs="+", choices=sorted(SIGNALS))
    args = parser.parse_args()
    try:
        if args.mode == "fixtures":
            generate(args.folder)
            return 0
        kinds = sorted(set(args.kinds))
        if args.mode == "pull-and-verify":
            pull_bounces(args.folder, args.adb, args.serial, args.package, kinds)
        results = {}
        for kind in kinds:
            dry, wet = (read(args.folder / f"qa-{kind}-{state}.wav") for state in ("bypass", "enabled"))
            results[kind] = test_pair(kind, dry, wet)
        print(json.dumps({"passed_native_bounce_oracles": results}, sort_keys=True))
        return 0
    except (ValueError, OSError, subprocess.TimeoutExpired) as error:
        print(f"FAIL: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
