"""Exercise the shipped --host-plugin entry point with real stereo blocks and controls."""
import base64
from contextlib import contextmanager
import json
from pathlib import Path
import struct
import subprocess
import sys
from threading import Timer


def frame(value):
    payload = json.dumps(value).encode()
    return struct.pack("<I", len(payload)) + payload


def reply(worker, expected_error=None):
    length, = struct.unpack("<I", worker.stdout.read(4))
    result = json.loads(worker.stdout.read(length))
    if expected_error:
        assert expected_error in result.get("Err", ""), result
        return
    assert "Ok" in result, result
    return result["Ok"]


@contextmanager
def start(uid, offline=False, expected_error=None, **options):
    with subprocess.Popen([sys.argv[1], "--host-plugin"], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE) as worker:
        timeout = Timer(30, worker.kill)
        timeout.start()
        try:
            spec = dict(uid=uid, path=str(Path(sys.argv[2]).resolve()),
                        format="Clap", name=uid, **options)
            worker.stdin.write(frame([spec, 48000.0, offline]))
            worker.stdin.flush()
            if uid != "crash":
                assert reply(worker, expected_error) is None
            yield worker
            if uid != "crash":
                worker.stdin.close()
                assert worker.wait(timeout=15) == 0
        finally:
            timeout.cancel()
            if worker.poll() is None:
                worker.kill()


def control(worker, request, expected_error=None):
    worker.stdin.write(b"\x02" + frame(request))
    worker.stdin.flush()
    return reply(worker, expected_error)


def check_audio(worker, gain, tempo=120.0):
    samples = (1, -1, 0.5, -0.5)
    worker.stdin.write(struct.pack("<BId4f", 1, 2, tempo, *samples))
    worker.stdin.flush()
    assert worker.stdout.read(1) == b"\xa6"
    actual = struct.unpack("<4f", worker.stdout.read(16))
    expected = tuple(value * gain for value in samples)
    assert actual == expected, (actual, expected)


with start("gain") as healthy:
    with start("crash") as failed:
        assert failed.wait(timeout=15) != 0
    check_audio(healthy, 0.5)
    assert control(healthy, {"SetParameter": [7, 0.375]}) is None
    check_audio(healthy, 0.75)
    # A second live instance must not pick up this track's knob position.
    with start("gain") as sibling:
        check_audio(sibling, 0.5)
    check_audio(healthy, 0.75)

with start("sync") as synced:
    check_audio(synced, 0.375, tempo=90)
    check_audio(synced, 0.75, tempo=180)

with start("dropout") as recovering:
    check_audio(recovering, 1.0)  # bypass exactly the rejected block
    check_audio(recovering, 0.5)

# An offline renderer must not accept the live fallback as rendered PCM.
with start("dropout", offline=True) as exporting:
    exporting.stdin.write(struct.pack("<BId4f", 1, 2, 120.0, 1, -1, 0.5, -0.5))
    exporting.stdin.flush()
    assert exporting.stdout.read(1) == b"\xa7"
    check_audio(exporting, 0.5)  # No partial frame contaminates the next reply.

capture = {"CapturePreset": False}
with start("bad-save") as broken:
    assert control(broken, "State") == ""  # compatibility with the old best-effort command
    control(broken, {"SetParameter": [7, 0.3125]})
    control(broken, capture, expected_error="failed to save its preset")
    check_audio(broken, 0.625)

for uid in ("no-state", "empty-save"):
    with start(uid) as controls_only:
        control(controls_only, {"SetParameter": [7, 0.3125]})
        assert control(controls_only, capture) == ["", {"7": 0.3125}]
        check_audio(controls_only, 0.625)

with start("changing-save") as moving:
    control(moving, capture, expected_error="controls changed during capture")
    chunk, values = control(moving, capture)
    assert base64.b64decode(chunk) == struct.pack("<d", 0.625)
    assert values == {"7": 0.3125}
    check_audio(moving, 0.625)

# A failed live query must not save/reopen at the display default.
with start("unreadable") as unreadable:
    control(unreadable, {"SetParameter": [7, 0.8125]})
    check_audio(unreadable, 1.625)
    assert control(unreadable, "Parameters")[0]["value_normalized"] == 0.25
    control(unreadable, "CheckedParameters", expected_error="could not read control 7")
    control(unreadable, capture, expected_error="could not read control 7")
    check_audio(unreadable, 1.625)
    control(unreadable, {"SetParameter": [7, 0.3125]})
    check_audio(unreadable, 0.625)
    assert control(unreadable, "CheckedParameters") == {"7": 0.3125}
    state, values = control(unreadable, capture)
    assert state == "" and values == {"7": 0.3125}
with start("unreadable", param_overrides=values) as recalled:
    check_audio(recalled, 0.625)

# An invalid ABI result cannot be mistaken for a healthy stateless effect.
for uid, reason in (
    ("false-value", "could not read control 7"),
    ("unwritten-value", "invalid value or range for control 7"),
    ("no-count", "could not report its control count"),
    ("no-value", "could not read its control values"),
    ("read-after-save", "could not read control 7"),
):
    with start(uid) as rejected:
        control(rejected, capture, expected_error=reason)
        check_audio(rejected, 0.5)

with start("missing-info") as partial:
    control(partial, {"SetParameter": [7, 0.8125]})
    check_audio(partial, 1.625)
    assert [p["id"] for p in control(partial, "Parameters")] == [8, 9]
    control(partial, capture, expected_error="could not describe control #0")
    check_audio(partial, 1.625)

for uid in ("stateless", "readonly"):
    with start(uid) as empty:
        assert control(empty, "CheckedParameters") == {}
        assert control(empty, capture) == ["", {}]
        check_audio(empty, 0.5)

# Display stays bounded at 512; persistence verifies and restores even a
# writable plain-range control after that boundary.
with start("late-control") as many:
    assert len(control(many, "Parameters")) == 512
    control(many, {"SetParameter": [519, 0.8125]})
    check_audio(many, 1.625)
    assert control(many, capture) == ["", {"519": 0.8125}]
with start("late-control", param_overrides={"519": 0.8125}) as recalled:
    check_audio(recalled, 1.625)

with start("queued-unreadable") as pending:
    control(pending, capture, expected_error="could not read control 7")
    control(pending, {"SetParameter": [7, 0.625]})
    assert control(pending, capture) == ["", {"7": 0.625}]
    check_audio(pending, 1.25)
    assert control(pending, capture) == ["", {"7": 0.625}]

with start("gain") as edited:
    # Save while transport is stopped, without a process call to apply edits.
    control(edited, {"SetParameter": [7, 0.375]})
    control(edited, {"SetParameter": [8, 0.5]})
    params = control(edited, "Parameters")
    assert params[0]["value_normalized"] == 0.375 and params[1]["read_only"]
    saved = control(edited, "State")
    assert base64.b64decode(saved) == struct.pack("<d", 0.75)
    control(edited, {"SetParameter": [7, 0.125]})
    assert control(edited, {"Restore": saved})
    check_audio(edited, 0.75)

with start("gain", offline=True, state_chunk_b64=saved) as bounce:
    check_audio(bounce, 0.75)

# A fresh offline instance must apply the requested preset, not merely
# launch. Invalid bytes and a native rejection are distinct failures.
for bad, reason in (("bad!", "preset is invalid"), ("AA==", "rejected its saved preset")):
    with start("gain", offline=True, state_chunk_b64=bad, expected_error=reason):
        pass
    with start("gain", state_chunk_b64=bad) as live:
        check_audio(live, 0.5)  # Keep damaged sessions openable for repair.
legacy = base64.b64encode(b"MONOLITH_STATE::placeholder").decode()
with start("gain", offline=True, state_chunk_b64=legacy) as old:
    check_audio(old, 0.5)
with start("no-state", offline=True, param_overrides={"7": 0.3125}) as controls:
    check_audio(controls, 0.625)

with start("process-only") as deferred:
    control(deferred, {"SetParameter": [7, 0.625]})
    # The host must not flush process-only events or overwrite the queued value
    # with the stale preset value when snapshotting during stopped transport.
    assert base64.b64decode(control(deferred, "State")) == struct.pack("<d", 0.5)
    assert control(deferred, "Parameters")[0]["value_normalized"] == 0.625
    stopped, overrides = control(deferred, capture)
    assert base64.b64decode(stopped) == struct.pack("<d", 0.5)
    assert overrides == {"7": 0.625}
    assert not control(deferred, {"Restore": "AA=="})
    check_audio(deferred, 1.25)
    assert base64.b64decode(control(deferred, "State")) == struct.pack("<d", 1.25)

with start("stepped") as discrete:
    control(discrete, {"SetParameter": [7, 0.875]})
    assert control(discrete, "Parameters")[0]["step_count"] == 2
    check_audio(discrete, 1.0)
