"""Validate the version shipped by each part of MONOLITH and extract its notes."""
import json
import re
import sys
import tomllib
from pathlib import Path


def check_release(root: Path) -> tuple[str, str]:
    def read(path):
        return (root / path).read_text(encoding="utf-8")

    version = json.loads(read("package.json"))["version"]
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError(f"Expected a stable version in package.json, found {version!r}")
    lock = json.loads(read("package-lock.json"))
    cargo_lock = tomllib.loads(read("src-tauri/Cargo.lock"))
    installer = re.search(r'^#define MyAppVersion "([^"]+)"$', read("src-tauri/installer/monolith.iss"), re.M)
    for location, actual in {
        "package-lock.json": lock["version"],
        "package-lock.json (root package)": lock["packages"][""]["version"],
        "src-tauri/Cargo.toml": tomllib.loads(read("src-tauri/Cargo.toml"))["package"]["version"],
        "src-tauri/Cargo.lock": next((p["version"] for p in cargo_lock["package"] if p["name"] == "monolith-daw"), None),
        "src-tauri/tauri.conf.json": json.loads(read("src-tauri/tauri.conf.json"))["version"],
        "Inno Setup MyAppVersion": installer[1] if installer else None,
    }.items():
        if actual != version:
            raise ValueError(f"{location}: expected {version}, found {actual!r}")

    sections = re.split(r"^## +", read("CHANGELOG.md"), maxsplit=2, flags=re.M)
    heading, _, notes = sections[1].partition("\n") if len(sections) > 1 else ("", "", "")
    if heading.strip() != version or not notes.strip():
        raise ValueError(f"CHANGELOG.md must start with a nonempty '## {version}' entry")
    return version, notes.strip()


if __name__ == "__main__":
    version, notes = check_release(Path(__file__).resolve().parents[1])
    if len(sys.argv) > 1:
        Path(sys.argv[1]).write_text(notes + "\n", encoding="utf-8")
    print(f"Verified MONOLITH {version} release metadata.")
