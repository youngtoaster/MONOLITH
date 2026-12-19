"""Check exact owner artwork in the standalone build, not the DAW."""
from hashlib import sha256
from pathlib import Path
import re
import subprocess
import sys
from zipfile import ZipFile


WORDMARK = "23e5a2066488854993973d4dfa494e3230184786ffc3990474534ec4ae8ac982"
ICON = "afa5f4ec125fee7cd7f6c7f47ca2b0095f18e31243114ab46d21344acff60055"


def verify(apk: Path, aapt2: Path, dist: Path):
    wordmarks = list((dist / "assets").glob("monolink-official-wordmark-*.jpg"))
    assert len(wordmarks) == 1
    assert sha256(wordmarks[0].read_bytes()).hexdigest() == WORDMARK
    with ZipFile(apk) as archive:
        entries = [name for name in archive.namelist()
                   if name.endswith("/monolink_official_launcher.jpg")]
        assert len(entries) == 1
        assert sha256(archive.read(entries[0])).hexdigest() == ICON
    manifest = subprocess.check_output([
        str(aapt2), "dump", "xmltree", str(apk), "--file", "AndroidManifest.xml",
    ], text=True)
    resources = subprocess.check_output([str(aapt2), "dump", "resources", str(apk)], text=True)
    icon = re.search(r"android:icon\([^\n]+\)=@(?P<id>0x[\da-fA-F]+)", manifest)
    round_icon = re.search(r"android:roundIcon\([^\n]+\)=@(?P<id>0x[\da-fA-F]+)", manifest)
    assert icon and round_icon and icon["id"] == round_icon["id"]
    assert re.search(rf"resource {icon['id']} mipmap/ic_monolink_official\b", resources)
    print("Official MonoLink wordmark and standard/round adaptive icon verified byte-for-byte")


if __name__ == "__main__":
    verify(*(Path(arg) for arg in sys.argv[1:]))
