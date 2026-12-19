"""Check exact owner artwork in the standalone build, not the DAW."""
from hashlib import sha256
from pathlib import Path
import re
import subprocess
import sys
from zipfile import ZipFile


WORDMARK = "23e5a2066488854993973d4dfa494e3230184786ffc3990474534ec4ae8ac982"
ICON = "afa5f4ec125fee7cd7f6c7f47ca2b0095f18e31243114ab46d21344acff60055"
RESOURCE_LINE = re.compile(r"^[ \t]+resource (0x[\da-fA-F]+) \S+", re.M)
FILE_LINE = re.compile(r"\(file\)\s+(res/[A-Za-z0-9_.\-/]+)")
XML_NAME = r"(?:android|http://schemas\.android\.com/apk/res/android)"


def resource_file(resources: str, resource_id: str) -> str:
    # Compiled release resources can have short opaque filenames. Resolve
    # by resource ID, not a filename, extension or resource-name heuristic.
    heads = list(RESOURCE_LINE.finditer(resources))
    found = [(head.end(), heads[i + 1].start() if i + 1 < len(heads) else len(resources))
             for i, head in enumerate(heads) if head[1].lower() == resource_id.lower()]
    if len(found) != 1:
        raise ValueError(f"Expected one compiled resource {resource_id}")
    start, end = found[0]
    paths = FILE_LINE.findall(resources[start:end])
    if len(paths) != 1 or any(part in {"", ".", ".."} for part in paths[0].split("/")):
        raise ValueError(f"Expected one contained APK resource file for {resource_id}")
    return paths[0]


def xml_reference(xml: str, node: str, attribute: str) -> str:
    matches = []
    stack = []
    for line in xml.splitlines():
        element = re.match(r"^( *)E: (\S+)", line)
        if element:
            indent = len(element[1])
            while stack and stack[-1][0] >= indent:
                stack.pop()
            stack.append((indent, element[2]))
            continue
        attr = re.match(rf"^( *)A: {XML_NAME}:{re.escape(attribute)}"
                        r"(?:\(0x[\da-fA-F]+\))?=@(0x[\da-fA-F]+)(?:\s|$)", line)
        if attr and stack and len(attr[1]) > stack[-1][0] and stack[-1][1] == node:
            matches.append(attr[2])
    if len(matches) != 1:
        raise ValueError(f"Expected one {node} {attribute} compiled reference")
    return matches[0]


def verify(apk: Path, aapt2: Path, dist: Path):
    wordmarks = list((dist / "assets").glob("monolink-official-wordmark-*.jpg"))
    if len(wordmarks) != 1 or sha256(wordmarks[0].read_bytes()).hexdigest() != WORDMARK:
        raise ValueError("The web bundle does not contain the official MONOLINK wordmark")

    def dump_xml(file: str) -> str:
        return subprocess.check_output(
            [str(aapt2), "dump", "xmltree", str(apk), "--file", file], text=True, timeout=20)

    manifest = dump_xml("AndroidManifest.xml")
    icon = xml_reference(manifest, "application", "icon")
    if icon != xml_reference(manifest, "application", "roundIcon"):
        raise ValueError("MONOLINK launcher icon and round icon differ")
    resources = subprocess.check_output(
        [str(aapt2), "dump", "resources", str(apk)], text=True, timeout=20)
    adaptive = dump_xml(resource_file(resources, icon))
    if not re.search(r"^\s*E: adaptive-icon(?:\s|$)", adaptive, re.M):
        raise ValueError("MONOLINK launcher does not use the adaptive icon")
    foreground = xml_reference(adaptive, "foreground", "drawable")
    inset = dump_xml(resource_file(resources, foreground))
    artwork = xml_reference(inset, "bitmap", "src")
    image_path = resource_file(resources, artwork)
    with ZipFile(apk) as archive:
        if archive.namelist().count(image_path) != 1 or sha256(archive.read(image_path)).hexdigest() != ICON:
            raise ValueError("The APK launcher foreground does not contain the exact official MONOLINK artwork")
    print("Official MONOLINK wordmark and resolved standard/round adaptive icon verified byte-for-byte")


if __name__ == "__main__":
    verify(*(Path(arg) for arg in sys.argv[1:]))
