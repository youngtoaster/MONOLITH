"""Exercise the standalone production build and a separate synthetic-native fixture."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread

from playwright.sync_api import expect, sync_playwright


def no_overflow(page):
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")


def exercise(page, url, width, height, touch):
    activate = lambda item: item.tap() if touch else item.click()
    external = []
    page.route("**/*", lambda route: route.continue_() if route.request.url.startswith(url)
               else (external.append(route.request.url), route.abort()))
    page.goto(url)
    expect(page.get_by_role("heading", name="MonoLink", exact=True)).to_be_visible()
    wordmark = page.locator(".monolink-wordmark img")
    expect(wordmark).to_be_visible()
    assert wordmark.evaluate("(node) => node.complete && node.naturalWidth === 2048")
    assert wordmark.bounding_box()["width"] >= 150
    expect(page.locator(".monolink-status")).to_have_text("Pairing unavailable")
    expect(page.get_by_role("button", name="Pair with Windows")).to_be_disabled()
    expect(page.get_by_role("button", name="Connect", exact=True)).to_have_count(0)
    expect(page.get_by_role("navigation", name="MonoLink view")).to_have_count(0)
    riff = page.get_by_role("complementary", name="RIFF studio companion")
    greet = riff.get_by_role("button", name="Say hi to RIFF")
    expect(greet).to_be_visible()
    assert greet.bounding_box()["height"] >= 44
    assert riff.locator(".monolink-riff-dock .riff-avatar-figure").evaluate("(node) => getComputedStyle(node).animationName") == "none"
    activate(greet)
    expect(riff.get_by_text("Let’s make some noise!")).to_be_visible()
    expect(riff.locator(".monolink-riff-content")).to_have_attribute("data-lap-running", "false")
    assert riff.locator(".monolink-riff-lap-actor").evaluate("(node) => node.getAnimations().length") == 0
    expect(page.get_by_role("button", name="Pair with Windows")).to_be_disabled()
    activate(riff.get_by_role("button", name="Hide RIFF"))
    expect(greet).to_have_count(0)
    page.reload()
    expect(riff.get_by_role("button", name="Show RIFF")).to_be_visible()
    expect(greet).to_have_count(0)
    activate(riff.get_by_role("button", name="Show RIFF"))
    expect(greet).to_be_visible()
    no_overflow(page)

    page.goto(url + 'fixture.html')
    expect(page.locator(".monolink-status")).to_have_text("Not connected")
    activate(page.get_by_role("button", name="Pair with Windows"))
    dialog = page.get_by_role("dialog", name="Studio Link")
    dialog.get_by_label("Windows pairing code").fill(page.evaluate("monoLinkFixture.code"))
    activate(dialog.get_by_role("button", name="Connect"))
    expect(dialog.get_by_role("heading", name="Waiting for Windows approval")).to_be_visible()
    expect(page.get_by_role("complementary", name="RIFF studio companion")).to_have_count(0)
    expect(page.get_by_text("Windows session", exact=True)).to_have_count(0)
    expect(page.get_by_role("navigation", name="MonoLink view")).to_have_count(0)
    # Closing a pending dialog cancels its run. Receive host approval
    # before dismissing the now-connected dialog.
    page.evaluate("monoLinkFixture.approve()")
    expect(page.locator(".monolink-status")).to_have_text("Connected to Windows")
    activate(dialog.get_by_role("button", name="Close"))
    expect(page.get_by_role("complementary", name="RIFF studio companion")).to_have_count(0)
    nav = page.get_by_role("navigation", name="MonoLink view")
    controls = nav.get_by_role("button", name="Companion")
    assert controls.bounding_box()["height"] >= 44
    expect(controls).to_have_attribute("aria-pressed", "true")
    expect(page.get_by_role("navigation", name="Companion mode")).to_have_count(0)
    expect(page.get_by_role("button", name="Play", exact=True)).to_be_disabled()
    activate(nav.get_by_role("button", name="Session"))
    expect(page.get_by_role("region", name="Windows timeline")).to_be_visible()
    expect(page.get_by_text("Vox take", exact=True)).to_be_visible()
    if touch:
        page.set_viewport_size({"width": 720 if width < 720 else 360, "height": height})
        expect(page.get_by_role("region", name="Windows timeline")).to_be_visible()
    no_overflow(page)
    activate(controls)
    activate(page.get_by_role("button", name="Mute", exact=True))
    assert page.evaluate("monoLinkFixture.commands") == [{"sessionId":"demo","revision":1,
        "command":{"kind":"set-track-mute","trackId":"t1","value":True}}]
    page.evaluate("monoLinkFixture.lose()")
    expect(page.locator(".monolink-status")).to_have_text("Needs attention")
    expect(nav).to_have_count(0)
    expect(page.get_by_text("Windows session", exact=True)).to_have_count(0)
    activate(page.get_by_role("button", name="Resume setup"))
    expect(dialog.get_by_role("alert")).to_contain_text("network changed")
    assert page.evaluate("monoLinkFixture.actions.length") == 1
    assert not external


def exercise_discovery(page, url, width, height, touch):
    activate = lambda item: item.tap() if touch else item.click()
    page.goto(url + 'fixture.html?discovery=1')
    connect = page.get_by_role("button", name="Connect", exact=True)
    if touch:
        activate(connect)
    else:
        connect.focus()
        page.keyboard.press("Enter")
    dialog = page.get_by_role("dialog", name="Connect to Windows")
    expect(dialog.get_by_text("Looking for MONOLITH studios…")).to_be_visible()
    expect(dialog.get_by_text("Allow MonoLink local-network access", exact=False)).to_be_visible()
    expect(page.get_by_role("complementary", name="RIFF studio companion")).to_have_count(0)
    page.evaluate("discoveryFixture.setResult('none')")
    activate(dialog.get_by_role("button", name="Search again"))
    expect(dialog.get_by_text("No open studios found on this Wi-Fi.")).to_be_visible()
    page.evaluate("discoveryFixture.setResult('results')")
    activate(dialog.get_by_role("button", name="Search again"))
    studio = dialog.get_by_role("button", name="MONOLITH Studio B7X")
    expect(studio).to_be_visible()
    expect(dialog.get_by_role("button", name="MONOLITH Studio OLD")).to_have_count(0)
    assert studio.bounding_box()["height"] >= 44
    no_overflow(page)
    activate(studio)
    expect(dialog.get_by_text("238051", exact=True)).to_be_visible()
    expect(page.get_by_role("navigation", name="MonoLink view")).to_have_count(0)
    pair = dialog.get_by_role("button", name="Codes match · Pair")
    page.evaluate("discoveryFixture.expire()")
    expect(pair).to_be_disabled()
    expect(dialog.get_by_text("238051", exact=True)).to_have_count(0)
    activate(dialog.get_by_role("button", name="Cancel pairing"))
    expect(studio).to_be_visible()
    activate(studio)
    if touch:
        page.set_viewport_size({"width": 360 if width == 720 else 720, "height": height})
        no_overflow(page)
    activate(pair)
    expect(dialog.get_by_text("Waiting for approval on Windows", exact=False)).to_be_visible()
    assert page.evaluate("monoLinkFixture.commands.length") == 0
    expect(page.get_by_role("navigation", name="MonoLink view")).to_have_count(0)
    page.evaluate("discoveryFixture.approveOnWindows()")
    expect(dialog).to_have_count(0)
    expect(page.get_by_role("navigation", name="MonoLink view")).to_be_visible()
    page.evaluate("discoveryFixture.offline()")
    activate(connect)
    expect(dialog.get_by_role("checkbox", name="Reconnect automatically", exact=False)).to_be_checked()
    activate(dialog.get_by_role("checkbox", name="Reconnect automatically", exact=False))
    expect(dialog.get_by_role("checkbox", name="Reconnect automatically", exact=False)).not_to_be_checked()
    activate(dialog.get_by_role("button", name="Forget MONOLITH Studio B7X"))
    expect(dialog.get_by_text("No trusted studios yet.")).to_be_visible()
    if not touch:
        page.keyboard.press("Escape")
        expect(dialog).to_have_count(0)
        activate(connect)
    activate(dialog.get_by_role("button", name="Enter code manually"))
    expect(page.get_by_role("dialog", name="Studio Link")).to_be_visible()
    assert page.evaluate("discoveryFixture.discoveryEvents.filter(x => x.startsWith('approve:'))") == ["approve:enrollment-1"]
    assert page.evaluate("discoveryFixture.discoveryEvents.includes('forget:pc1')")
    assert page.evaluate("monoLinkFixture.actions.length") == 0


with TemporaryDirectory(prefix="monolink-web-ui-") as directory:
    assets = Path(directory)
    shutil.copytree("apps/monolink/dist", assets, dirs_exist_ok=True)
    (assets / "fixture.html").write_text("""<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1">
      <link rel="stylesheet" href="fixture.css"><div id="root"></div><script src="fixture.js"></script></html>""",
      encoding="utf-8")
    subprocess.run(["node", "--input-type=module", "-e", '''
      import { build } from "esbuild";
      await build({entryPoints:["tests/layout/monolink-fixture.tsx"], bundle:true,
        jsx:"automatic", minify:true, define:{"process.env.NODE_ENV":'"production"'},
        outfile:process.argv[1]});
    ''', str(assets / "fixture.js")], check=True)
    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(SimpleHTTPRequestHandler, directory=assets))
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        with sync_playwright() as api:
            executable = os.getenv("MONOLITH_CHROMIUM")
            browser = api.chromium.launch(executable_path=executable) if executable else api.chromium.launch(channel="msedge")
            for width, height, touch in [(412, 861, True), (360, 840, True), (720, 800, True), (1440, 900, False)]:
                page = browser.new_page(viewport={"width":width,"height":height}, has_touch=touch,
                    is_mobile=touch, reduced_motion="reduce")
                exercise(page, f"http://127.0.0.1:{server.server_port}/", width, height, touch)
                print(f"PASS {width}x{height}: production boot, gated pairing/session, controls, live resize, loss")
                exercise_discovery(page, f"http://127.0.0.1:{server.server_port}/", width, height, touch)
                print(f"PASS {width}x{height}: capability-injected discovery, compare/expiry, both approvals, trusted roster, manual fallback")
                page.close()
            moving = browser.new_page(viewport={"width":412,"height":861},
                                      has_touch=True, is_mobile=True, reduced_motion="no-preference")
            moving.goto(f"http://127.0.0.1:{server.server_port}/")
            riff = moving.get_by_role("complementary", name="RIFF studio companion")
            button = riff.get_by_role("button", name="Say hi to RIFF")
            panel = riff.locator(".monolink-riff-content")
            actor = riff.locator(".monolink-riff-lap-actor")
            assert actor.evaluate("(node) => getComputedStyle(node).pointerEvents") == "none"
            expect(panel).to_have_attribute("data-lap-running", "false")
            button.tap()
            expect(riff.get_by_text("Let’s make some noise!")).to_be_visible()
            expect(panel).to_have_attribute("data-lap-running", "true")
            assert actor.evaluate("""
              (node) => {
                const a = node.getAnimations()[0];
                const frames = a.effect.getKeyframes();
                return a.effect.getTiming().iterations === 1 &&
                  a.effect.getTiming().duration === 3000 &&
                  frames[0].transform === frames.at(-1).transform &&
                  new Set(frames.map(f => f.transform)).size >= 6;
              }
            """)
            # Measure real visual bounds at the four perimeter positions.
            for at in (960, 1500, 2040, 2520):
                assert actor.evaluate("""
                  (node, at) => {
                    const a = node.getAnimations()[0]; a.pause(); a.currentTime = at;
                    const r = node.getBoundingClientRect();
                    return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
                  }
                """, at)
            moving.set_viewport_size({"width":720,"height":800})
            expect(panel).to_have_attribute("data-lap-running", "false")
            assert actor.evaluate("(node) => node.getAnimations().length") == 0
            button.tap()
            expect(panel).to_have_attribute("data-lap-running", "true")
            actor.evaluate("(node) => node.getAnimations()[0].finish()")
            expect(panel).to_have_attribute("data-lap-running", "false")
            button.tap()
            expect(panel).to_have_attribute("data-lap-running", "true")
            riff.get_by_role("button", name="Hide RIFF").tap()
            expect(actor).to_have_count(0)
            riff.get_by_role("button", name="Show RIFF").tap()
            expect(panel).to_have_attribute("data-lap-running", "false")
            moving.goto(f"http://127.0.0.1:{server.server_port}/fixture.html")
            riff.get_by_role("button", name="Say hi to RIFF").tap()
            expect(panel).to_have_attribute("data-lap-running", "true")
            assert moving.evaluate("monoLinkFixture.actions.length") == 0
            moving.get_by_role("button", name="Pair with Windows").tap()
            expect(moving.get_by_role("dialog", name="Studio Link")).to_be_visible()
            expect(actor).to_have_count(0)
            assert moving.evaluate("monoLinkFixture.actions.length") == 0
            moving.close()
            print("PASS RIFF: finite safe-edge lap, dock return, Fold resize, hide and pairing cancellation")
            browser.close()
    finally:
        server.shutdown()
