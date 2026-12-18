#!/usr/bin/env python3
"""Six independent *installed* MONOLITH WebView2 apps on one Windows QA runner.

Counterpart to the two-user WAV test; it uses no media transfer or
external service. Six installed apps and one lightweight same-room capacity
probe. Named real cursor and BPM coverage
only: this is not TURN, separate networks, or public hosting evidence.
"""
import argparse
import ctypes
from ctypes import wintypes
import os
import json
from pathlib import Path
import re
import runpy
import subprocess
import tempfile

from playwright.sync_api import expect, sync_playwright

WAV_QA = Path(__file__).with_name("studio-wav-installed.py")
helper = runpy.run_path(str(WAV_QA))
NAMES = ["Studio Lead", "Producer Amber", "Producer Blue", "Producer Dawn",
         "Producer Jade", "Producer Rose"]
VISITOR = "Capacity Probe"
PORT = helper["PORT"]


class MemoryStatus(ctypes.Structure):
    _fields_ = [("length", wintypes.DWORD), ("load", wintypes.DWORD),
                ("total_physical", ctypes.c_uint64), ("available_physical", ctypes.c_uint64),
                ("total_page_file", ctypes.c_uint64), ("available_page_file", ctypes.c_uint64),
                ("total_virtual", ctypes.c_uint64), ("available_virtual", ctypes.c_uint64),
                ("extended_virtual", ctypes.c_uint64)]


def guard_memory(stage):
    status = MemoryStatus()
    status.length = ctypes.sizeof(status)
    if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
        raise RuntimeError("Could not read available runner memory")
    remaining = status.available_physical // (1024 * 1024)
    print(f"{stage}: runner available memory {remaining} MiB", flush=True)
    if remaining < 768:
        raise RuntimeError("Not enough free memory for another independent installed WebView2")


def close_modal_with_keyboard(dialog):
    # The renderer can be slow to produce animation frames when six
    # WebViews share a CI desktop. Use the visible close button's actual
    # keyboard activation, which doesn't require pointer stability.
    button = dialog.get_by_role("button", name="Close modal", exact=True)
    expect(button).to_be_visible(timeout=40_000)
    expect(button).to_be_enabled()
    button.press("Enter", timeout=25_000)
    expect(dialog).to_be_hidden(timeout=35_000)


def open_studio_with_keyboard(page):
    button = page.get_by_test_id("multiplayer-status-btn")
    expect(button).to_be_visible(timeout=30_000)
    expect(button).to_be_enabled()
    button.press("Enter", timeout=25_000)
    dialog = page.get_by_role("dialog", name="Studio Settings")
    panel = dialog.get_by_role("region", name="Studio Session", exact=True)
    expect(panel).to_be_visible(timeout=30_000)
    return dialog, panel


def set_tempo_with_keyboard(page, bpm):
    button = page.get_by_role("button", name=re.compile(r"^Tempo .* BPM, click to edit$"))
    expect(button).to_be_visible(timeout=30_000)
    button.press("Enter", timeout=25_000)
    entry = page.get_by_role("spinbutton", name="Project BPM")
    entry.fill(str(bpm), timeout=30_000)
    entry.press("Enter", timeout=25_000)


def join(page, name, code):
    dialog, panel = open_studio_with_keyboard(page)
    panel.get_by_role("textbox", name="Your name in the studio").fill(name)
    panel.get_by_role("textbox", name="Invite link or code").fill(code)
    panel.get_by_role("button", name="Join session", exact=True).press("Enter", timeout=22_000)
    return dialog, panel


def assert_roster(panel):
    # Names also occur in host WAV cards; restrict to the true roster.
    roster = panel.get_by_role("list", name="Six studio spots", exact=True)
    names = roster.locator(".studio-session-person-name")
    expect(names).to_have_count(6, timeout=18_000)
    assert sorted(names.all_text_contents()) == sorted(NAMES)
    expect(panel.get_by_text("6 of 6 spots filled", exact=True)).to_be_visible()
    expect(roster.get_by_text(VISITOR, exact=True)).to_have_count(0)


def named_live_cursor(host, observer):
    # Real public pointer events, not calling a studio probe or its store.
    # The synthetic host's first audio lane is present on all peer layouts.
    host.bring_to_front()
    host.wait_for_function("document.visibilityState === 'visible'", timeout=12_000)
    lane = host.get_by_test_id("track-lane-audio-qa")
    cursor = observer.locator("[data-testid^='remote-timeline-cursor-']").filter(
        has=observer.get_by_text(NAMES[0], exact=True))
    expect(lane).to_be_visible(timeout=15_000)
    rect = lane.bounding_box(timeout=15_000)
    assert rect and rect["width"] > 125 and rect["height"] > 30
    host.mouse.move(rect["x"] + 46, rect["y"] + 24)
    expect(cursor.locator("bdi")).to_be_visible(timeout=12_000)
    first = cursor.evaluate("el => el.style.transform")
    assert first.startswith("translate3d(")
    host.mouse.move(rect["x"] + 116, rect["y"] + 24)
    expect(cursor).not_to_have_attribute("style", re.compile(r"transform:\s*" + re.escape(first)),
                                         timeout=8_000)
    expect(cursor.locator("bdi")).to_be_visible(timeout=8_000)
    next_position = cursor.evaluate("el => el.style.transform")
    assert next_position.startswith("translate3d(") and next_position != first
    expect(cursor.locator("bdi")).to_have_text(NAMES[0], timeout=3_000)


def reject_seventh(code):
    # The seventh is a real WebSocket protocol client in the same room, not a
    # seventh WebView2 runtime. Real Edge already exercises the full-room UI.
    # Don't pass the ephemeral room code in command arguments or CI logs.
    script = """
        import WebSocket from 'ws';
        const socket = new WebSocket('ws://127.0.0.1:' + process.env.MONOLITH_QA_PORT + '/ws/collab');
        let errors = 0;
        const deadline = setTimeout(() => { socket.terminate(); process.exit(2); }, 9000);
        socket.once('open', () => socket.send(JSON.stringify({
            type: 'room:join', roomCode: process.env.MONOLITH_QA_ROOM, displayName: 'Capacity Probe'
        })));
        socket.on('message', (raw) => {
            let reply;
            try { reply = JSON.parse(raw.toString()); } catch { return process.exit(3); }
            if (reply.type !== 'error' || reply.message !== 'This studio is full (six people total).') process.exit(4);
            errors += 1;
        });
        socket.once('close', (status) => {
            clearTimeout(deadline);
            process.exit(status === 1013 && errors === 1 ? 0 : 5);
        });
        socket.once('error', () => process.exit(6));
    """
    result = subprocess.run(["node", "--input-type=module", "-e", script], cwd=helper["ROOT"],
        env=dict(os.environ, MONOLITH_QA_PORT=str(PORT), MONOLITH_QA_ROOM=code),
        capture_output=True, timeout=14, check=False)
    assert result.returncode == 0, f"Live capacity rejection probe failed ({result.returncode})"


def start_light_peers(code, result_dir):
    # Four actual socket members receive the room's real live revisions.
    # Each has an independent connection with no DOM or store substitution.
    script = """
        import WebSocket from 'ws';
        import { writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        const names = JSON.parse(process.env.MONOLITH_QA_NAMES);
        const result = process.env.MONOLITH_QA_RESULT;
        const joined = new Set(), updated = new Set();
        let sharedVersion;
        const url = 'ws://127.0.0.1:' + process.env.MONOLITH_QA_PORT + '/ws/collab';
        const sockets = names.map((displayName, index) => {
            const socket = new WebSocket(url);
            socket.once('open', () => socket.send(JSON.stringify({
                type: 'room:join', roomCode: process.env.MONOLITH_QA_ROOM, displayName
            })));
            socket.on('message', raw => {
                const item = JSON.parse(raw.toString());
                if (item.type === 'error') process.exit(4);
                if (item.type === 'room:init') {
                    if (typeof item.peerId !== 'string') process.exit(5);
                    joined.add(item.peerId);
                }
                if (item.type === 'state:updated' && item.delta?.bpm === 127) {
                    if (item.senderName !== 'Studio Lead' || !Number.isSafeInteger(item.version)) process.exit(6);
                    sharedVersion ??= item.version;
                    if (sharedVersion !== item.version) process.exit(7);
                    updated.add(index);
                }
                if (joined.size === names.length) writeFileSync(join(result, 'socket-joined'), 'ok');
                if (updated.size === names.length) writeFileSync(join(result, 'socket-tempo'), 'ok');
            });
            socket.once('error', () => process.exit(8));
            socket.once('close', () => process.exit(9));
            return socket;
        });
        setTimeout(() => { for (const socket of sockets) socket.terminate(); process.exit(10); }, 150000);
    """
    return subprocess.Popen(["node", "--input-type=module", "-e", script], cwd=helper["ROOT"],
        env=dict(os.environ, MONOLITH_QA_PORT=str(PORT), MONOLITH_QA_ROOM=code,
                 MONOLITH_QA_NAMES=json.dumps(NAMES[2:]), MONOLITH_QA_RESULT=str(result_dir)),
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def wait_for_socket_marker(proc, result_dir, marker):
    def reached():
        if proc.poll() is not None:
            raise RuntimeError(f"Light studio peers ended early ({proc.returncode}).")
        return (result_dir / marker).is_file()
    helper["wait_for"](reached, seconds=22)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--installed-exe", type=Path, required=True)
    parser.add_argument("--two-installed-plus-four-ws", action="store_true")
    opts = parser.parse_args()
    mixed = opts.two_installed_plus_four_ws
    if not (os.getenv("GITHUB_ACTIONS") == "true" and os.getenv("RUNNER_OS") == "Windows"
            and os.getenv("GITHUB_REF") == "refs/heads/qa/studio-sessions"):
        raise SystemExit("Use only the disposable installed Studio Windows QA workflow.")
    temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    exe = opts.installed_exe.resolve(strict=True)
    if exe.name != "Monolith.exe" or not exe.is_relative_to(temp):
        raise SystemExit("Use only the runner's staged QA installation.")

    with tempfile.TemporaryDirectory(prefix="monolith-six-installed-", dir=temp, ignore_cleanup_errors=True) as work:
        base = Path(work)
        host_base = base / "host"
        launch, _ = helper["fixture"](host_base)
        processes, browsers, pages, dialogs, panels = [], [], [], [], []
        light_peers = None
        with (base / "service.log").open("wb") as log:
            service = subprocess.Popen(["node", "--import", "tsx", "server.ts"],
                cwd=helper["ROOT"], stdout=log, stderr=log, env=dict(os.environ,
                    HOST="127.0.0.1", PORT=str(PORT), MONOLITH_STUDIO_ENABLED="1", NODE_ENV="production"))
            try:
                helper["wait_for"](lambda: helper["http_get"](f"http://127.0.0.1:{PORT}/api/health"))
                with sync_playwright() as driver:
                    guard_memory("Before opening installed host")
                    proc, browser, host = helper["start_desktop"](exe, host_base, driver, launch)
                    processes.append(proc)
                    browsers.append(browser)
                    pages.append(host)
                    expect(host.get_by_test_id("region-" + helper["FIXTURE_REGION"])).to_be_visible()
                    host.get_by_test_id("region-" + helper["FIXTURE_REGION"]).click()
                    dialog, panel = open_studio_with_keyboard(host)
                    panels.append(panel)
                    dialogs.append(dialog)
                    panel.get_by_role("textbox", name="Your name in the studio").fill(NAMES[0])
                    panel.get_by_role("button", name="Create session", exact=True).click()
                    code = panel.get_by_role("textbox", name="Session code", exact=True).input_value(timeout=20_000)
                    assert re.fullmatch(r"MONO-[0-9A-F]{24}", code), "Invalid room code"

                    # One WebView2 initialization at a time limits memory spikes.
                    for index, name in enumerate((NAMES[1:2] if mixed else NAMES[1:]), 2):
                        guard_memory(f"Before opening installed participant {index}")
                        guest_base = base / f"peer-{index}"
                        # A bound project intentionally blocks joining; use fresh drafts.
                        helper["settings"](guest_base)
                        proc, browser, page = helper["start_desktop"](exe, guest_base, driver)
                        processes.append(proc)
                        browsers.append(browser)
                        pages.append(page)
                        page.bring_to_front()
                        close_modal_with_keyboard(page.get_by_role("dialog", name="MONOLITH Projects & Templates"))
                        dialog, panel = join(page, name, code)
                        dialogs.append(dialog)
                        panels.append(panel)
                        expect(panel.get_by_role("list", name="Six studio spots").get_by_text(
                            name, exact=True)).to_be_visible(timeout=18_000)
                    installed_count = 2 if mixed else 6
                    if mixed:
                        light_peers = start_light_peers(code, base)
                        wait_for_socket_marker(light_peers, base, "socket-joined")
                    assert len({proc.pid for proc in processes}) == installed_count and all(
                        proc.poll() is None and helper["owned_windows"](proc.pid) >= 1 for proc in processes)
                    for panel in panels:
                        assert_roster(panel)
                    print(f"{installed_count} distinct installed Windows apps show the same six-person roster", flush=True)

                    for dialog in dialogs:
                        close_modal_with_keyboard(dialog)
                    host.bring_to_front()
                    set_tempo_with_keyboard(host, 127)
                    for page in pages:
                        expect(page.get_by_role("button", name="Tempo 127.0 BPM, click to edit",
                                                exact=True)).to_be_visible(timeout=12_000)
                    if mixed:
                        wait_for_socket_marker(light_peers, base, "socket-tempo")
                    print("Live tempo edit reached all six room members", flush=True)
                    named_live_cursor(host, pages[1])
                    print("Named timeline cursor moved in a second installed app", flush=True)
                    reject_seventh(code)
                    for page in pages:
                        _, member_panel = open_studio_with_keyboard(page)
                        assert_roster(member_panel)
                    print("Seventh connection denied by the live server; six members remained connected", flush=True)

                    assert all(proc.poll() is None for proc in processes)
                    if mixed:
                        print("PASS full MONOLITH room (2 installed Windows + 4 WebSocket): common names, rejected seventh, "
                              "one live BPM revision on all six, and a named moving cursor between installed apps.")
                    else:
                        print("PASS six installed MONOLITH apps: common roster, rejected seventh, "
                              "BPM propagated to all six, and a named moving timeline cursor on a second app.")
            finally:
                for process in [light_peers, *reversed(processes), service]:
                    try:
                        helper["teardown"](process)
                    except (OSError, subprocess.TimeoutExpired):
                        print("A QA process needed job-level cleanup", flush=True)


if __name__ == "__main__":
    main()
