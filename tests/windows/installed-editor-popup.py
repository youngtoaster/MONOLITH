"""Windows-only installed native popup smoke; no app-side test flags or IPC."""
import argparse
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
from urllib.request import Request, build_opener, ProxyHandler

from playwright.sync_api import expect, sync_playwright

MARKER = 'about:blank#monolith-editor-workspace'
TITLE = 'MONOLITH · Editors'


def top_windows(pid):
    user32 = ctypes.WinDLL('user32', use_last_error=True)
    callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user32.EnumWindows.argtypes = [callback_type, wintypes.LPARAM]
    user32.IsWindowVisible.argtypes = [wintypes.HWND]
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    result = {}

    @callback_type
    def inspect(hwnd, _):
        owner = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == pid and user32.IsWindowVisible(hwnd):
            name = ctypes.create_unicode_buffer(512)
            if user32.GetWindowTextW(hwnd, name, len(name)):
                result[int(hwnd)] = name.value
        return True

    user32.EnumWindows(inspect, 0)
    return result


def until(check, limit, reason, process):
    deadline = time.monotonic() + limit
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f'Installed app exited ({process.returncode}): {reason}')
        value = check()
        if value:
            return value
        time.sleep(0.15)
    raise RuntimeError(f'{reason}; visible native windows: {top_windows(process.pid)}')


def probe_endpoint(endpoint):
    try:
        with build_opener(ProxyHandler({})).open(Request(endpoint + '/json/version'), timeout=1) as http:
            return json.load(http).get('webSocketDebuggerUrl')
    except (OSError, ValueError):
        return None


def run(installed, logs):
    with tempfile.TemporaryDirectory(prefix='monolith-detach-qa-') as profile:
        root = Path(profile)
        for area in ('roaming', 'local', 'webview'):
            (root / area).mkdir()
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        endpoint = f'http://127.0.0.1:{port}'
        env = dict(os.environ, APPDATA=str(root / 'roaming'), LOCALAPPDATA=str(root / 'local'),
                   WEBVIEW2_USER_DATA_FOLDER=str(root / 'webview'),
                   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=f'--remote-debugging-address=127.0.0.1 --remote-debugging-port={port}')
        env.pop('WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER', None)
        with (logs / 'installed-app.log').open('wb') as native_log:
            app = subprocess.Popen([str(installed)], env=env, cwd=installed.parent, stdout=native_log, stderr=subprocess.STDOUT)
            try:
                until(lambda: probe_endpoint(endpoint), 25,
                      'RUNTIME NOT VERIFIED: installed WebView2 did not expose loopback CDP (no browser fallback counted)', app)
                with sync_playwright() as api:
                    connected = api.chromium.connect_over_cdp(endpoint, timeout=7000)
                    def pages():
                        return [p for context in connected.contexts for p in context.pages]
                    main = until(lambda: next((p for p in pages() if p.url.startswith(('http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost'))), None),
                                 15, 'Could not find the installed app’s main Tauri page', app)
                    main.set_default_timeout(10000)
                    main.locator('.launch-stage').wait_for(state='detached')
                    setup = main.get_by_role('dialog', name='MONOLITH Workspace Setup')
                    if setup.is_visible():
                        setup.get_by_role('button', name='Skip Setup').click()
                    projects = main.get_by_role('dialog', name='MONOLITH Projects & Templates')
                    if projects.is_visible():
                        projects.get_by_role('button', name='Close modal').click()
                    main.get_by_role('tab', name='Lyrics', exact=True).click()
                    main.get_by_role('textbox', name='Project lyrics').fill('Disposable installed-app lyric')
                    main.evaluate('window.qaEditorNode = document.querySelector(\'[aria-label="Project lyrics"]\')')
                    baseline = top_windows(app.pid)
                    assert any('Monolith DAW' in v for v in baseline.values()), baseline
                    main.get_by_role('button', name='Pop out editors').click()
                    hwnd = until(lambda: next((h for h, name in top_windows(app.pid).items()
                                              if h not in baseline and name == TITLE), None),
                                 12, 'No second native top-level editor HWND', app)
                    child = until(lambda: next((p for p in pages() if p.url == MARKER), None),
                                  10, 'No second native WebView2 target for the editor HWND', app)
                    lyrics = child.get_by_role('textbox', name='Project lyrics')
                    expect(lyrics).to_have_value('Disposable installed-app lyric', timeout=10000)
                    assert child.evaluate('document.querySelector(\'[aria-label="Project lyrics"]\') === opener.qaEditorNode')
                    expect(main.get_by_role('tab', name='Lyrics', exact=True)).to_have_count(0)
                    lyrics.fill('Edited in the real second native window')
                    child.get_by_role('button', name='Dock editors').click()
                    expect(main.get_by_role('textbox', name='Project lyrics')).to_have_value('Edited in the real second native window')
                    until(lambda: hwnd not in top_windows(app.pid), 8, 'Editor HWND remained open after Re-dock', app)
                    print(f'PASS installed WebView2 popup HWND={hwnd}, shared DOM/session, and native Re-dock.')
            finally:
                if app.poll() is None:
                    subprocess.run(['taskkill', '/PID', str(app.pid), '/T', '/F'], capture_output=True, timeout=10, check=False)
                    if app.poll() is None:
                        app.kill()
                    app.wait(timeout=10)


if __name__ == '__main__':
    args = argparse.ArgumentParser()
    args.add_argument('installed_exe', type=Path)
    args.add_argument('logs', type=Path)
    options = args.parse_args()
    if os.name != 'nt':
        raise SystemExit('SKIPPED (nonzero): installed runtime verification needs Windows and WebView2')
    executable = options.installed_exe.resolve(strict=True)
    options.logs.mkdir(parents=True, exist_ok=True)
    run(executable, options.logs)
