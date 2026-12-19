"""Packaged Windows WebView2 test on a disposable runner, no host listener."""
import argparse
import json
import os
from pathlib import Path
import socket
import subprocess
from tempfile import TemporaryDirectory
import time
from urllib.parse import urlsplit
from urllib.request import urlopen

from playwright.sync_api import expect, sync_playwright


def endpoint():
    with socket.socket() as port:
        port.bind(("127.0.0.1", 0))
        return port.getsockname()[1]


def packaged(url):
    parsed = urlsplit(url)
    if parsed.scheme == "tauri":
        return parsed.netloc == "localhost"
    return parsed.scheme in {"http", "https"} and parsed.netloc == "tauri.localhost"


def ready(process, port):
    end = time.monotonic() + 30
    while time.monotonic() < end:
        if process.poll() is not None:
            raise AssertionError(f"Native Windows app exited unexpectedly: {process.returncode}")
        try:
            with urlopen(f"http://127.0.0.1:{port}/json/list", timeout=1) as response:
                data = json.load(response)
            if any(packaged(target.get("url", "")) for target in data):
                # The debugger must remain loopback-only in CI. No artifact
                # embeds this process environment or a debugger flag.
                command = ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
                           f"$r = @(Get-NetTCPConnection -LocalPort {port} -State Listen); "
                           "if (!$r.Count -or ($r.LocalAddress | Where-Object { $_ -notin @('127.0.0.1','::1') })) { exit 1 }"]
                subprocess.run(command, check=True, timeout=15)
                return
        except OSError:
            pass
        time.sleep(.4)
    raise AssertionError("Timed out waiting for packaged Windows WebView2 page")


def test(executable, tester):
    with TemporaryDirectory(prefix="monolink-native-webview-", ignore_cleanup_errors=True) as path:
        profile = Path(path)
        env = os.environ.copy()
        for key, leaf in {"APPDATA":"roaming", "LOCALAPPDATA":"local", "WEBVIEW2_USER_DATA_FOLDER":"webview"}.items():
            dest = profile / leaf
            dest.mkdir()
            env[key] = str(dest)
        identifier = "com.monolith.daw.lanqa" if tester else "com.monolith.daw"
        settings = profile / "roaming" / identifier
        settings.mkdir()
        (settings / "app_settings.json").write_text('{"auto_check_updates":false}', encoding="utf-8")
        port = endpoint()
        env.pop("WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER", None)
        env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = f"--remote-debugging-port={port} --remote-debugging-address=127.0.0.1"
        process = subprocess.Popen([str(executable)], cwd=executable.parent, env=env)
        try:
            ready(process, port)
            with sync_playwright() as playwright:
                native = playwright.chromium.connect_over_cdp(f"http://127.0.0.1:{port}")
                page = next(p for ctx in native.contexts for p in ctx.pages if packaged(p.url))
                page.set_default_timeout(8000)
                page.locator(".launch-stage").wait_for(state="detached", timeout=25_000)
                # Dismiss only known startup controls in this fresh synthetic profile.
                for label, action in [
                    ("MONOLITH Software Update", "Later"),
                    ("MONOLITH Workspace Setup", "Skip Setup"),
                    ("MONOLITH Projects & Templates", "Close modal"),
                ]:
                    dialog = page.get_by_role("dialog", name=label, exact=True)
                    if dialog.is_visible():
                        dialog.get_by_role("button", name=action, exact=True).click()
                riff = page.get_by_role("button", name="Not now", exact=True)
                if riff.is_visible():
                    riff.click()
                assert page.evaluate("window.__TAURI_INTERNALS__.invoke('get_lan_native_capability')") is tester
                file = page.get_by_role("button", name="File", exact=True)
                file.click()
                menu = page.get_by_role("menu", name="File menu")
                expect(menu).to_be_visible()
                entry = menu.get_by_role("menuitem", name="MonoLink Studio Link...", exact=True)
                if tester:
                    expect(entry).to_be_visible()
                    entry.click()
                    dialog = page.get_by_role("dialog", name="Studio Link", exact=True)
                    expect(dialog).to_be_visible()
                    expect(dialog.get_by_label("Private pairing code")).to_have_count(0)
                    expect(dialog.get_by_role("heading", name="Approve this device?")).to_have_count(0)
                    # CI may have no physical Wi-Fi, but opening only reads
                    # interfaces and must never start a listener or share a code.
                    expect(dialog.get_by_role("button", name="Close", exact=True)).to_be_enabled()
                    dialog.get_by_role("button", name="Close", exact=True).click()
                    expect(dialog).not_to_be_visible()
                    print("PASS packaged native Windows tester opens MonoLink only on explicit click; no host started")
                else:
                    expect(entry).to_have_count(0)
                    print("PASS packaged native Windows public identity reports false capability and no MonoLink menu")
                native.close()
        finally:
            if process.poll() is None:
                subprocess.run(["taskkill.exe", "/pid", str(process.pid), "/t", "/f"],
                               check=False, capture_output=True, timeout=20)
                process.wait(timeout=20)


if __name__ == "__main__":
    if os.getenv("GITHUB_ACTIONS") != "true" or os.getenv("RUNNER_OS") != "Windows":
        raise SystemExit("Run only in an isolated Windows Actions runner")
    parser = argparse.ArgumentParser()
    parser.add_argument("executable", type=Path)
    parser.add_argument("--tester", action="store_true")
    args = parser.parse_args()
    test(args.executable.resolve(strict=True), args.tester)
