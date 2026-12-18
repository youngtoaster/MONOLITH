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

# This also stays in the disposable Windows checkout. Release builds disable
# inspector by default, so explicitly create an isolated QA WebView environment.
rust = Path("src-tauri/src/lib.rs")
native = rust.read_text(encoding="utf-8")
builder = "            WebviewWindowBuilder::from_config(app, main_config)?"
if native.count(builder) != 1:
    raise SystemExit("Native main window builder changed.")
rust.write_text(native.replace(builder, """            let test_debug = std::env::var("MONOLITH_QA_WEBVIEW2_PORT").ok()
                .and_then(|value| value.parse::<u16>().ok()).filter(|port| *port >= 1024)
                .ok_or("Missing isolated QA WebView2 port.")?;
            let test_profile = std::env::var_os("WEBVIEW2_USER_DATA_FOLDER")
                .map(PathBuf::from).filter(|dir| dir.is_dir())
                .ok_or("Missing isolated QA WebView2 profile.")?;
            let qa_browser_args = format!("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --remote-debugging-address=127.0.0.1 --remote-debugging-port={test_debug}");
            WebviewWindowBuilder::from_config(app, main_config)?
                .data_directory(test_profile)
                .additional_browser_args(&qa_browser_args)
                .devtools(true)"""), encoding="utf-8")
print("Prepared one loopback-only test endpoint and explicit isolated WebView2 inspector; do not distribute.")
