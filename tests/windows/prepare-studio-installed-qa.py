"""Permit one fixed loopback origin in a disposable Windows QA build only."""
import json
import os
from pathlib import Path

if not (os.getenv("GITHUB_ACTIONS") == "true" and os.getenv("RUNNER_OS") == "Windows"
        and os.getenv("GITHUB_REF") == "refs/heads/qa/studio-sessions"):
    raise SystemExit("Run only in the Studio Sessions Windows QA workflow.")

PORT = 45831
expected = f"http://127.0.0.1:{PORT}"
if os.getenv("VITE_MONOLITH_STUDIO_URL") != expected or os.getenv("VITE_MONOLITH_STUDIO_WAV") != "1":
    raise SystemExit("Refusing to compile a non-loopback QA endpoint.")

features = Path("src/utils/features.ts")
source = features.read_text(encoding="utf-8")
needle = "  import.meta.env?.DEV === true,"
if source.count(needle) != 1:
    raise SystemExit("Studio origin build guard changed.")
features.write_text(source.replace(
    needle, "  import.meta.env?.DEV === true || (import.meta.env?.MODE === 'studio-installed-qa' &&\n"
    f"    import.meta.env?.VITE_MONOLITH_STUDIO_URL === '{expected}'),"
), encoding="utf-8")

tauri = Path("src-tauri/tauri.conf.json")
config = json.loads(tauri.read_text(encoding="utf-8"))
security = config["app"]["security"]
parts = security["csp"].split(";")
found = [i for i, value in enumerate(parts) if value.strip().startswith("connect-src ")]
if len(found) != 1:
    raise SystemExit("Desktop CSP connect-src changed.")
parts[found[0]] += f" {expected} ws://127.0.0.1:{PORT}"
security["csp"] = ";".join(parts)
tauri.write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
print("Prepared one loopback-only test endpoint; do not package this build for distribution.")
