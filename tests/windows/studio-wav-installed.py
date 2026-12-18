#!/usr/bin/env python3
"""Two real installed Windows/WebView2 MONOLITH instances, one synthetic WAV."""
import argparse
import ctypes
from ctypes import wintypes
import hashlib
import json
import math
import os
from pathlib import Path
import re
import socket
import struct
import subprocess
import tempfile
import time
import urllib.request
import wave

from playwright.sync_api import expect, sync_playwright, Error

RATE = 48_000
HOST_TEMPO = 120
PORT = 45831
ROOT = Path(__file__).resolve().parents[2]
FIXTURE_REGION = "studio-qa-wav-clip"
CLIP_LABEL = "Studio QA WAV"
APP_TITLE = "Studio QA Host"
GUEST_TITLE = "Studio QA Received"


def wait_for(fn, seconds=22):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        try:
            value = fn()
            if value:
                return value
        except (OSError, ValueError):
            pass
        time.sleep(0.1)
    raise RuntimeError("Installed Studio Session did not reach the expected state")


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def http_get(url):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(url, timeout=0.5) as response:
        return response.read()


def teardown(proc):
    if proc and proc.poll() is None:
        subprocess.run(["taskkill.exe","/PID",str(proc.pid),"/T","/F"], stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, check=False, timeout=8)
        proc.wait(timeout=8)


def settings(base, last=None):
    workspace = base / "workspace"
    for name in ("Projects", "Templates", "Bounces", "Library"):
        (workspace / name).mkdir(parents=True, exist_ok=True)
    for name in ("roaming", "local", "webview"):
        (base / name).mkdir(parents=True, exist_ok=True)
    store = base / "roaming" / "com.monolith.daw"
    store.mkdir(exist_ok=True)
    (store / "app_settings.json").write_text(json.dumps({
        "projects_root": str(workspace), "last_opened_bundle": str(last) if last else None,
        "recent_bundles": [str(last)] if last else [], "auto_check_updates": False, "never_ask_updates": True,
    }), encoding="utf-8")
    return workspace


def fixture(base):
    bundle = base / "workspace" / "Projects" / "studio-qa-host.mono"
    audio = bundle / "audio"
    audio.mkdir(parents=True)
    (bundle / "peaks").mkdir()
    # One second of two known tones with simple edge envelopes; signed PCM24.
    pcm = bytearray()
    for frame in range(RATE):
        edge = min(1, frame / 180, (RATE - 1 - frame) / 180)
        for frequency, gain in ((997, 0.24), (1237, 0.17)):
            value = round(math.sin(2 * math.pi * frequency * frame / RATE) * gain * edge * (2**23 - 1))
            pcm.extend(value.to_bytes(3, byteorder="little", signed=True))
    fmt = b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 2, RATE, RATE * 6, 6, 24)

    def riff(extra=b""):
        body = fmt + extra + b"data" + struct.pack("<I", len(pcm)) + pcm
        return b"RIFF" + struct.pack("<I", len(body)) + body

    canonical = riff()
    (audio / "source.wav").write_bytes(riff(b"JUNK" + struct.pack("<I", 8) + b"FIXTURE!"))
    track = dict(id="audio-qa", index=0, name="WAV source", kind="audio", color="#71c7e8",
                 inputSource="None", outputBusId="master", trimDb=0, faderDb=0, pan=0, mute=False,
                 solo=False, soloSafe=False, recordArm=False, inputMonitor=False, phaseInvert=False,
                 groupId=None, automationMode="Off", automationLanes=[], showAutomation=False,
                 inserts=[], sends=[], heightPx=100)
    master = {**track, "id": "master", "index": 1, "name": "Master", "kind": "master", "outputBusId": "hw_out"}
    region = dict(id=FIXTURE_REGION, trackId="audio-qa", name=CLIP_LABEL, kind="audio", startBeat=2,
                  durationBeats=2, offsetBeats=0, clipGainDb=0, fadeInBeats=0, fadeOutBeats=0,
                  fadeInCurve=0, fadeOutCurve=0, crossfadeOutBeats=0, color="#71c7e8", muted=False,
                  wavPath="audio/source.wav", sourceDurationSeconds=1)
    reference = dict(loaded=False, name="", filePath="", integratedLufs=0, mixIntegratedLufs=0,
                     autoLoudnessMatch=False, activeB=False, gainOffsetDb=0)
    manifest = dict(format="monolith.project.bundle", schemaVersion=1, bundleName=APP_TITLE,
                    savedAt="2026-12-18T00:00:00Z", session=dict(title=APP_TITLE, playheadBeat=0,
                    sampleRate=RATE, bitDepth=24, bpm=HOST_TEMPO, timeSigNum=4, timeSigDen=4,
                    keyRoot="C", keyScale="Major", tempoMap=[], loopEnabled=False, loopStartBeat=0,
                    loopEndBeat=8, notebook={"sections":[],"mixes":[]}), tracks=[track, master],
                    regions=[region], referenceTrack=reference, sourceBeats=[],
                    directories={"audio":["audio/source.wav"],"peaks":[]})
    launch = bundle / "Host.monolith"
    manifest_bytes = json.dumps(manifest).encode()
    for f in (launch, bundle / "project.json"):
        f.write_bytes(manifest_bytes)
    settings(base, bundle)
    return launch, canonical


def owned_windows(pid):
    """Non-invasive diagnostics: report a count, never UI text or command lines."""
    owns = []
    prototype = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    def inspect(hwnd, _):
        owner = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == pid and user32.IsWindowVisible(hwnd):
            owns.append(hwnd)
        return True
    user32.EnumWindows(prototype(inspect), 0)
    return len(owns)


def start_desktop(exe, base, driver, launch=None):
    debug = port()
    env = dict(os.environ, APPDATA=str(base / "roaming"), LOCALAPPDATA=str(base / "local"),
               WEBVIEW2_USER_DATA_FOLDER=str(base / "webview"),
               MONOLITH_QA_WEBVIEW2_PORT=str(debug))
    env.pop("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", None)
    env.pop("WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER", None)
    cmd = [str(exe)] + ([str(launch)] if launch else [])
    app = subprocess.Popen(cmd, cwd=exe.parent, env=env)
    try:
        endpoint = f"http://127.0.0.1:{debug}"
        def discover():
            if app.poll() is not None:
                raise RuntimeError(f"Test installation exited before webview discovery: {app.returncode}")
            descriptor = json.loads(http_get(endpoint + "/json/version"))
            return isinstance(descriptor.get("webSocketDebuggerUrl"), str)
        try:
            wait_for(discover, seconds=40)
        except RuntimeError as error:
            raise RuntimeError(f"No owned QA WebView2 inspector; visible app windows={owned_windows(app.pid)}, process alive={app.poll() is None}") from error
        browser = driver.chromium.connect_over_cdp(endpoint, timeout=12000)
        # Reading candidate.url is cached in synchronous Playwright. Polling it
        # with time.sleep starves navigation and target events in the sync driver.
        inspector = browser.new_browser_cdp_session()
        ready = """() => (
            (location.hostname === 'tauri.localhost' &&
              (location.protocol === 'http:' || location.protocol === 'https:')) ||
            (location.protocol === 'tauri:' && location.hostname === 'localhost')
        ) && typeof window.__TAURI_INTERNALS__?.invoke === 'function'"""
        last = {"targets": [], "contexts": 0, "pages": 0}
        def packaged_page():
            if app.poll() is not None:
                raise RuntimeError(f"Test installation exited before packaged UI: {app.returncode}")
            # A real RPC pumps the sync driver even if no page is attached yet.
            infos = inspector.send("Target.getTargets")["targetInfos"]
            pages = [candidate for ctx in browser.contexts for candidate in ctx.pages]
            def classification(url):
                if url == "about:blank":
                    return "blank"
                if url.startswith(("http://tauri.localhost/", "https://tauri.localhost/", "tauri://localhost/")):
                    return "packaged"
                if url.startswith("http://127.0.0.1:3000"):
                    return "dev"
                if url.startswith("chrome-error:"):
                    return "error"
                return "other"
            kinds = {"page", "webview", "iframe", "other", "browser"}
            last.update(targets=[(item["type"] if item["type"] in kinds else "unknown",
                                  classification(item["url"])) for item in infos],
                        contexts=len(browser.contexts), pages=len(pages))
            for candidate in pages:
                try:
                    candidate.wait_for_function(ready, timeout=700)
                    return candidate
                except Error:
                    continue
            return None
        try:
            page = wait_for(packaged_page, seconds=40)
        except RuntimeError as error:
            raise RuntimeError(f"No packaged UI with native IPC; {last}, visible app windows={owned_windows(app.pid)}") from error
        finally:
            inspector.detach()
        expect(page.get_by_test_id("multiplayer-status-btn")).to_be_attached(timeout=40000)
        return app, browser, page
    except BaseException:
        teardown(app)
        raise


def close_hub(page):
    hub = page.get_by_role("dialog", name="MONOLITH Projects & Templates")
    expect(hub).to_be_visible(timeout=40000)
    hub.get_by_role("button", name="Close modal", exact=True).click()
    expect(hub).to_be_hidden(timeout=30000)


def collab(page):
    page.get_by_test_id("multiplayer-status-btn").click(timeout=30000)
    surface = page.get_by_role("dialog", name="Studio Settings")
    expect(surface).to_be_visible()
    panel = surface.get_by_role("region", name="Studio Session", exact=True)
    expect(panel).to_be_visible()
    return surface, panel


def close_settings(dialog):
    dialog.get_by_role("button", name="Close modal", exact=True).click()
    expect(dialog).to_be_hidden()


def set_bpm(page, value):
    page.get_by_role("button", name=re.compile(r"^Tempo .* BPM, click to edit$")).click()
    entry = page.get_by_role("spinbutton", name="Project BPM")
    entry.fill(str(value))
    entry.press("Enter")
    expect(page.get_by_role("button", name=re.compile(rf"^Tempo {value}\.0 BPM, click to edit$"))).to_be_visible()


def assert_bounce(path):
    with wave.open(str(path), "rb") as f:
        assert f.getnchannels() == 2 and f.getframerate() == RATE and f.getsampwidth() == 3, "Unexpected WAV render format"
        data = f.readframes(f.getnframes())
    # Verify route, direction, and beat placement. Do not make a bit-exact
    # assertion for a bounced mix that applies the audio engine's own pan law.
    def sample(frame, ch):
        index = frame * 6 + ch * 3
        return int.from_bytes(data[index:index+3], "little", signed=True) / 2**23

    assert len(data) >= RATE * 6 * 2, "Bounce lost the end of the shared clip"
    silence = max(abs(sample(i, 0)) + abs(sample(i, 1)) for i in range(0, RATE // 2, 179))
    assert silence < 0.00015, "Shared clip did not preserve the silent lead-in"

    def strength(ch, hz):
        values = [sample(i, ch) for i in range(RATE + 2400, RATE + 14400)]
        xy = complex(sum(v * math.cos(2*math.pi*hz*n/RATE) for n, v in enumerate(values)),
                     sum(v * math.sin(2*math.pi*hz*n/RATE) for n, v in enumerate(values)))
        return abs(xy) * 2 / len(values)

    left, right = strength(0, 997), strength(1, 1237)
    assert left > 0.045 and right > 0.035, "Shared WAV did not render audible fixture tones"
    assert left > 15 * strength(0, 1237) and right > 15 * strength(1, 997), "Wrong tone or channel leaked into bounced audio"


def bounce(page, folder, prefix):
    folder.mkdir(exist_ok=True)
    page.get_by_role("button", name="File", exact=True).click()
    page.get_by_role("menuitem", name="Export / Bounce Mix & Stems...", exact=True).click()
    dialog = page.get_by_role("dialog", name="Offline Mixdown and Stems Bounce")
    dialog.get_by_role("combobox", name="Output Format").select_option("wav-24")
    dialog.get_by_role("combobox", name="Render Sample Rate").select_option("48000")
    normalize = dialog.get_by_role("checkbox", name=re.compile("EBU R128 Loudness Normalize"))
    if normalize.is_checked():
        normalize.uncheck()
    dialog.get_by_role("textbox", name="File Prefix").fill(prefix)
    dialog.get_by_role("textbox", name="Output Directory").fill(str(folder))
    dialog.get_by_role("button", name="Start Bounce", exact=True).click()
    expect(dialog.get_by_text("Bounce Complete (1 file)")).to_be_visible(timeout=40000)
    created = list(folder.glob(f"{prefix}*.wav"))
    assert len(created) == 1
    assert_bounce(created[0])
    dialog.get_by_role("button", name="Close", exact=True).click()


def saved_copy(workspace, digest):
    for path in (workspace / "Projects").glob("*/project.json"):
        doc = json.loads(path.read_text(encoding="utf-8-sig"))
        if doc.get("session", {}).get("title") != GUEST_TITLE:
            continue
        [region] = [r for r in doc["regions"] if r["id"] == FIXTURE_REGION]
        assert region["startBeat"] == 2 and region["durationBeats"] == 2
        assert region["wavPath"] == f"audio/studio-{digest}.wav"
        launch = list(path.parent.glob("*.monolith"))
        assert len(launch) == 1
        return launch[0]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--installed-exe", type=Path, required=True)
    args = parser.parse_args()
    if not (os.getenv("GITHUB_ACTIONS") == "true" and os.getenv("RUNNER_OS") == "Windows"
            and os.getenv("GITHUB_REF") == "refs/heads/qa/studio-sessions"):
        raise SystemExit("Use only disposable Windows Studio QA.")
    exe = args.installed_exe.resolve(strict=True)
    temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    if not exe.is_relative_to(temp) or exe.name != "Monolith.exe":
        raise SystemExit("Use only the runner's staged test installation.")

    with tempfile.TemporaryDirectory(prefix="monolith-studio-installed-", dir=temp) as work:
        base = Path(work).resolve()
        host_base = base / "host"
        guest_base = base / "guest"
        launch, bytes_expected = fixture(host_base)
        digest = hashlib.sha256(bytes_expected).hexdigest()
        workspace = settings(guest_base)
        logs = base / "service.log"
        with logs.open("wb") as log:
            service = subprocess.Popen(["node", "--import", "tsx", "server.ts"], cwd=ROOT, stdout=log, stderr=log,
                env=dict(os.environ, HOST="127.0.0.1", PORT=str(PORT), MONOLITH_STUDIO_ENABLED="1", NODE_ENV="production"))
            host = guest = reopened = None
            try:
                wait_for(lambda: http_get(f"http://127.0.0.1:{PORT}/api/health"))
                with sync_playwright() as player:
                    host, _, h = start_desktop(exe, host_base, player, launch)
                    guest, _, g = start_desktop(exe, guest_base, player)
                    expect(h.get_by_test_id(f"region-{FIXTURE_REGION}")).to_be_visible(timeout=50000)
                    close_hub(g)
                    h.get_by_test_id(f"region-{FIXTURE_REGION}").click(timeout=30000)
                    host_dialog, host_panel = collab(h)
                    host_panel.get_by_role("textbox", name="Your name in the studio").fill("QA Host")
                    host_panel.get_by_role("button", name="Create session", exact=True).click()
                    code_entry = host_panel.get_by_role("textbox", name="Session code", exact=True)
                    expect(code_entry).to_be_visible(timeout=22000)
                    code = code_entry.input_value()
                    assert re.fullmatch(r"MONO-[0-9A-F]{24}", code), "Invalid room code"
                    guest_dialog, guest_panel = collab(g)
                    guest_panel.get_by_role("textbox", name="Your name in the studio").fill("QA Guest")
                    guest_panel.get_by_role("textbox", name="Invite link or code").fill(code)
                    guest_panel.get_by_role("button", name="Join session", exact=True).click()
                    host_roster = host_panel.get_by_role("list", name="Six studio spots", exact=True)
                    guest_roster = guest_panel.get_by_role("list", name="Six studio spots", exact=True)
                    expect(host_roster.get_by_text("QA Guest", exact=True)).to_be_visible(timeout=22000)
                    expect(guest_roster.get_by_text("QA Host", exact=True)).to_be_visible(timeout=22000)
                    print("PASS two installed MONOLITH apps joined and displayed each other in the Studio roster.", flush=True)

                    # A genuine edit must invalidate a prior grant. Never
                    # accept the expired one or materialize its bytes.
                    offer = host_panel.get_by_role("button", name="Offer WAV copy", exact=True)
                    expect(offer).to_be_visible(timeout=30000)
                    offer.click()
                    accept = guest_panel.get_by_role("button", name="Accept WAV", exact=True)
                    expect(accept).to_be_visible(timeout=22000)
                    close_settings(host_dialog)
                    set_bpm(h, 121)
                    expect(accept).to_be_hidden(timeout=16000)
                    assert not list(workspace.rglob("studio-*.wav")) and not list(workspace.rglob(".studio-receive-*.part")), "An unaccepted offer changed local audio"
                    set_bpm(h, HOST_TEMPO)
                    g.locator(f'button[aria-label^="Tempo {HOST_TEMPO}.0 BPM"]').wait_for(state="attached", timeout=15000)
                    host_dialog, host_panel = collab(h)
                    host_panel.get_by_role("button", name="Offer WAV copy", exact=True).click(timeout=20000)
                    expect(accept).to_be_visible(timeout=22000)
                    assert not list(workspace.rglob("studio-*.wav")) and not list(workspace.rglob(".studio-receive-*.part")), "Local audio changed before consent"
                    accept.click()
                    expect(guest_panel.get_by_text("WAV copy ready in this studio.")).to_be_visible(timeout=40000)
                    [received] = list(workspace.rglob(f"studio-{digest}.wav"))
                    assert received.read_bytes() == bytes_expected, "Guest WAV does not match normalized source bytes"
                    assert not list(workspace.rglob(".studio-receive-*.part")), "Successful transfer left staging behind"
                    expect(host_panel.get_by_text("WAV copy delivered.")).to_be_visible()
                    guest_panel.get_by_role("button", name="Leave session", exact=True).click()
                    close_settings(guest_dialog)
                    expect(g.get_by_test_id(f"region-{FIXTURE_REGION}")).to_be_visible(timeout=30000)
                    g.get_by_role("button", name="Save Project", exact=True).click()
                    save = g.get_by_role("dialog", name="Name & Save Project")
                    expect(save).to_be_visible()
                    save.get_by_role("textbox", name="Project Name").fill(GUEST_TITLE)
                    save.get_by_role("button", name="Save Project", exact=True).click()
                    expect(save).to_be_hidden(timeout=30000)
                    guest_launch = wait_for(lambda: saved_copy(workspace, digest))
                    print("PASS installed Studio WAV: stale offer revoked, guest consent enforced, exact PCM bytes and saved clip verified.", flush=True)
                    bounce(g, base / "first-bounce", "studio-first")
                    print("PASS installed guest rendered the accepted WAV at its original beat with both stereo tones.", flush=True)
                    teardown(guest)
                    guest = None
                    reopened, _, g2 = start_desktop(exe, guest_base, player, guest_launch)
                    expect(g2.get_by_test_id(f"region-{FIXTURE_REGION}")).to_be_visible(timeout=40000)
                    bounce(g2, base / "reopen-bounce", "studio-reopened")
                    print("PASS two installed Windows WebView2 apps: consent, stale grant rejected, verified PCM bytes, saved/reopened clip, audible stereo bounce before and after restart.")
            finally:
                teardown(reopened)
                teardown(guest)
                teardown(host)
                teardown(service)

if __name__ == "__main__":
    main()
