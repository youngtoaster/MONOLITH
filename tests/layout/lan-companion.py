"""Render the production Companion component with a synthetic paired Windows adapter.

No network discovery, Windows session or Android APK is involved. Use Chromium
through MONOLITH_CHROMIUM on Linux, or installed Edge on Windows.
"""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread

from playwright.sync_api import expect, sync_playwright


def screen(page, width):
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    heading = page.get_by_role("heading", name="Wi-Fi Companion").bounding_box()
    assert heading and heading["x"] >= 0 and heading["x"] + heading["width"] <= width + 1


def end(page, result):
    page.evaluate("result => companionFixture.finish(result)", result)


def check_action(page, expected, count):
    page.wait_for_function("n => companionFixture.requests.length === n", arg=count)
    assert page.evaluate("companionFixture.requests.at(-1)") == expected


def exercise(page, width, touch):
    activate = lambda item: item.tap() if touch else item.click()
    frame = page.get_by_role("region", name="Wi-Fi Companion")
    expect(frame.get_by_role("heading", name="Unavailable")).to_be_visible()
    expect(frame.get_by_role("button")).to_have_count(0)
    screen(page, width)
    page.evaluate("companionFixture.state('unpaired')")
    activate(frame.get_by_role("button", name="Pair with Windows"))
    expect(frame.get_by_role("heading", name="Pairing…")).to_be_visible()
    assert page.evaluate("companionFixture.pairs") == 1
    assert page.evaluate("companionFixture.requests.length") == 0

    page.evaluate("companionFixture.paired('studio1', 1, {writable:false,truncated:true})")
    expect(frame.get_by_text('This summary shows the first tracks', exact=False)).to_be_visible()
    expect(frame.get_by_role("heading", name="Midnight Session (Windows)")).to_be_visible()
    expect(frame.get_by_label("Tempo (BPM)")).to_be_disabled()
    expect(frame.get_by_role("button", name="Mute", exact=True)).to_be_disabled()
    expect(frame.get_by_role("button", name="Play", exact=True)).to_be_disabled()
    activate(frame.get_by_role("button", name="Windows session", exact=True))
    expect(frame.get_by_role("region", name="Windows timeline")).to_be_visible()
    expect(frame.get_by_role("button", name="Select Keys")).to_be_disabled()
    expect(frame.get_by_role("button", name="Add marker")).to_be_disabled()
    expect(frame.locator(".lan-companion-clip").get_by_text("Glass keys")).to_be_visible()
    screen(page, width)

    page.evaluate("companionFixture.paired('studio1', 2)")
    choose = frame.get_by_role("button", name="Select Keys")
    activate(choose)
    check_action(page, {"sessionId":"studio1", "revision":2, "command":{"kind":"select-track","trackId":"t2"}}, 1)
    # Authoritative snapshot, not an optimistic change from the phone.
    expect(choose).to_have_attribute("aria-pressed", "false")
    expect(choose).to_be_disabled()
    end(page, "applied")
    page.evaluate("companionFixture.paired('studio1', 3, {selectedTrackId:'t2'})")
    expect(choose).to_have_attribute("aria-pressed", "true")
    activate(frame.get_by_role("button", name="Quick controls"))
    expect(frame.get_by_role("combobox", name="Track", exact=True)).to_have_value("t2")

    mute = frame.get_by_role("button", name="Mute", exact=True)
    activate(mute)
    check_action(page, {"sessionId":"studio1", "revision":3, "command":{"kind":"set-track-mute","trackId":"t2","value":True}}, 2)
    expect(mute).to_be_disabled()
    expect(mute).to_have_attribute("aria-pressed", "false")
    end(page, "stale")
    expect(frame.get_by_text(re.compile("The Windows session changed"))).to_be_visible()
    solo = frame.get_by_role("button", name="Solo", exact=True)
    activate(solo)
    check_action(page, {"sessionId":"studio1", "revision":3, "command":{"kind":"set-track-solo","trackId":"t2","value":True}}, 3)
    end(page, "rejected")
    expect(frame.get_by_text("Windows did not accept this edit.")).to_be_visible()

    tempo = frame.get_by_label("Tempo (BPM)")
    apply_tempo = frame.get_by_role("button", name="Apply tempo")
    tempo.fill("261")
    expect(apply_tempo).to_be_disabled()
    tempo.fill("128.15")
    expect(apply_tempo).to_be_disabled()
    tempo.fill("128.1")
    expect(apply_tempo).to_be_enabled()
    page.evaluate("companionFixture.paired('studio1', 4, {selectedTrackId:'t2',bpm:91})")
    expect(tempo).to_have_value("91")
    expect(apply_tempo).to_be_disabled()
    assert page.evaluate("companionFixture.requests.length") == 3
    tempo.fill("128.1")
    activate(apply_tempo)
    check_action(page, {"sessionId":"studio1", "revision":4, "command":{"kind":"set-tempo","bpm":128.1}}, 4)
    end(page, "applied")
    expect(tempo).to_have_value("91")
    page.evaluate("companionFixture.paired('studio1', 5, {selectedTrackId:'t2',bpm:128.1})")
    expect(tempo).to_have_value("128.1")

    volume = frame.get_by_role("slider", name="Track volume")
    volume.scroll_into_view_if_needed()
    bounds = volume.bounding_box()
    assert bounds and bounds["height"] >= 43, bounds
    coords = [bounds["x"] + bounds["width"] * .42, bounds["y"] + bounds["height"] * .5]
    page.touchscreen.tap(*coords) if touch else page.mouse.click(*coords)
    new_level = float(volume.input_value())
    assert new_level != -12
    assert page.evaluate("companionFixture.requests.length") == 4
    activate(frame.get_by_role("button", name="Apply volume"))
    check_action(page, {"sessionId":"studio1", "revision":5, "command":{"kind":"set-track-volume","trackId":"t2","db":new_level}}, 5)

    end(page, "applied")
    page.evaluate("companionFixture.paired('studio1', 6, {selectedTrackId:'t2',capabilities:['play','stop','seek']})")
    play = frame.get_by_role("button", name="Play", exact=True)
    pause = frame.get_by_role("button", name="Pause", exact=True)
    expect(play).to_be_enabled()
    expect(pause).to_be_disabled()
    activate(play)
    check_action(page, {"sessionId":"studio1", "revision":6, "command":{"kind":"play"}}, 6)
    end(page, "applied")
    expect(frame.get_by_text("Not playing on Windows", exact=True)).to_be_visible()
    page.evaluate("companionFixture.paired('studio1', 7, {selectedTrackId:'t2',playing:true,capabilities:['pause','stop']})")
    expect(play).to_be_disabled()
    activate(pause)
    check_action(page, {"sessionId":"studio1", "revision":7, "command":{"kind":"pause"}}, 7)
    end(page, "applied")
    page.evaluate("companionFixture.paired('studio1', 8, {selectedTrackId:'t2',capabilities:['play','stop','seek']})")
    activate(frame.get_by_role("button", name="Stop", exact=True))
    check_action(page, {"sessionId":"studio1", "revision":8, "command":{"kind":"stop"}}, 8)
    end(page, "applied")
    activate(frame.get_by_role("button", name="Windows session", exact=True))
    seek = frame.get_by_label("Seek to beat")
    seek_button = frame.get_by_role("button", name="Seek", exact=True)
    seek.fill("-1")
    expect(seek_button).to_be_disabled()
    seek.fill("1.75")
    activate(seek_button)
    check_action(page, {"sessionId":"studio1", "revision":8, "command":{"kind":"seek","beat":1.75}}, 9)

    page.evaluate("companionFixture.state('reconnecting')")
    expect(frame.get_by_role("heading", name="Reconnecting…")).to_be_visible()
    expect(frame.get_by_role("button")).to_have_count(0)
    expect(frame.get_by_text("Midnight Session (Windows)")).to_have_count(0)
    page.evaluate("companionFixture.fail()")
    page.evaluate("companionFixture.paired('studio2', 1, {title:'Different Windows session',capabilities:[]})")
    expect(frame.get_by_role("heading", name="Different Windows session")).to_be_visible()
    assert page.evaluate("companionFixture.requests.length") == 9
    expect(frame.get_by_role("button", name="Mute", exact=True)).to_be_disabled()
    expect(frame.get_by_text("Could not send the edit.", exact=False)).to_have_count(0)
    activate(frame.get_by_role("button", name="Disconnect"))
    expect(frame.get_by_role("heading", name="Not paired")).to_be_visible()
    assert page.evaluate("companionFixture.disconnects") == 1


with TemporaryDirectory(prefix="monolith-lan-companion-ui-") as files:
    assets = Path(files)
    subprocess.run(["node", "--input-type=module", "-e", '''
      import { build } from "esbuild";
      await build({entryPoints:["tests/layout/lan-companion-fixture.tsx"], bundle:true,
        jsx:"automatic", minify:true, define:{"process.env.NODE_ENV":'"production"'},
        outfile:process.argv[1]});
    ''', str(assets / "companion.js")], check=True)
    (assets / "index.html").write_text("""<!doctype html><html lang="en"><head>
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <link rel="stylesheet" href="./companion.css"><title>Companion test</title></head>
      <body style="margin:0"><div id="root"></div><script src="./companion.js"></script></body></html>""", encoding="utf-8")
    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(SimpleHTTPRequestHandler, directory=files))
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        with sync_playwright() as api:
            executable = os.getenv("MONOLITH_CHROMIUM")
            browser = api.chromium.launch(executable_path=executable) if executable else api.chromium.launch(channel="msedge")
            for name, width, height, touch in [
                ("Galaxy portrait", 412, 861, True), ("Fold cover", 360, 840, True),
                ("Fold inner", 720, 800, True), ("Windows", 1440, 900, False),
            ]:
                page = browser.new_page(viewport={"width":width,"height":height}, has_touch=touch,
                    is_mobile=touch, reduced_motion="reduce")
                page.goto(f"http://127.0.0.1:{server.server_port}/")
                exercise(page, width, touch)
                print(f"PASS {name} {width}x{height}: controls/modes, read-only, exact revisions, no replay", flush=True)
                page.close()
            browser.close()
    finally:
        server.shutdown()
