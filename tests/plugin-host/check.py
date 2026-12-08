"""Exercise the shipped Windows worker with a crashing insert and a healthy sibling."""
import json
import struct
import subprocess
import sys
from pathlib import Path


def frame(value):
    payload = json.dumps(value).encode()
    return struct.pack("<I", len(payload)) + payload


def start(uid):
    worker = subprocess.Popen([sys.argv[1], "--host-plugin"], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE)
    spec = dict(uid=uid, path=str(Path(sys.argv[2]).resolve()), format="Clap", name=uid)
    worker.stdin.write(frame([spec, 48000.0, False]))
    worker.stdin.flush()
    return worker


with start("gain") as healthy:
    length, = struct.unpack("<I", healthy.stdout.read(4))
    assert json.loads(healthy.stdout.read(length)) == {"Ok": None}
    with start("crash") as failed:
        assert failed.wait(timeout=15) != 0
    healthy.stdin.write(struct.pack("<BId4f", 1, 2, 120.0, 1, -1, 0.5, -0.5))
    healthy.stdin.flush()
    assert healthy.stdout.read(1) == bytes([0xa6])
    assert struct.unpack("<4f", healthy.stdout.read(16)) == (0.5, -0.5, 0.25, -0.25)
    healthy.stdin.close()
    assert healthy.wait(timeout=15) == 0
