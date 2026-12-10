"""Check workspace bounds and inspector interaction using the bundled frontend."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from playwright.sync_api import sync_playwright

server = ThreadingHTTPServer(("127.0.0.1", 0), partial(SimpleHTTPRequestHandler, directory="dist"))
Thread(target=server.serve_forever, daemon=True).start()
with sync_playwright() as playwright:
    browser = playwright.chromium.launch(channel="msedge")
    for width, height in [(640, 480), (1024, 768), (1440, 900), (2560, 1440)]:
        page = browser.new_page(viewport={"width": width, "height": height})
        page.goto(f"http://127.0.0.1:{server.server_port}/")
        arrange = page.locator(".studio-arrange")
        arrange.wait_for()
        box = arrange.bounding_box()
        assert box["width"] > width * .45 and box["height"] > 85, (width, height, box)
        assert page.evaluate("document.documentElement.scrollWidth") == width
        if width == 640:
            page.get_by_role("button", name="Expand inspector", exact=True).click(timeout=30000)
            assert page.get_by_test_id("inspector-panel").is_visible()
            page.get_by_role("button", name="Collapse inspector", exact=True).click()
        nav = page.get_by_role("navigation", name="Studio navigation")
        nav.get_by_role("button", name="Commands").click()
        query = page.get_by_role("textbox", name="Search commands")
        query.fill("mixer")
        query.press("Enter")
        assert page.get_by_test_id("desk-mixer").is_visible()
        page.get_by_role("button", name="Expand editor", exact=True).click()
        assert not arrange.is_visible()
        page.get_by_role("button", name="Restore split view").click()
        assert arrange.is_visible()
        if width == 1440:
            nav.get_by_role("button", name="Sections", exact=True).click()
            book = page.get_by_role("dialog", name="Song sections")
            book.get_by_role("textbox", name="Name").fill("Chorus")
            book.get_by_role("button", name="Capture").click()
            book.get_by_role("button", name="Cycle", exact=True).click()
            assert arrange.get_by_title("Jump to Chorus").is_visible()
            nav.get_by_role("button", name="Mix versions").click()
            mixes = page.get_by_role("dialog", name="Mix versions")
            mixes.get_by_role("textbox", name="Name").fill("Balance A")
            mixes.get_by_role("button", name="Capture").click()
            mixes.get_by_role("button", name="Recall").click()
            mixes.get_by_role("button", name="Close", exact=True).click()
            page.screenshot(path="monolith-studio.png")
            clips = arrange.locator("[data-region-id]")
            original = clips.count()
            assert original > 1
            clips.first.click()
            page.keyboard.press("Control+a")
            page.keyboard.press("Backspace")
            assert clips.count() == 0
            page.keyboard.press("Control+z")
            assert clips.count() == original
            clips.first.click(button="right")
            arrange.get_by_role("menuitem", name="Select all clips").click()
            page.keyboard.press("Control+c")
            page.keyboard.press("Control+v")
            assert clips.count() == original * 2
            page.keyboard.press("Delete")
            assert clips.count() == original
        nav.get_by_role("button", name="Plug-ins").click()
        page.get_by_role("dialog", name="System VST3 / CLAP Plugin Scanner").wait_for()
        page.keyboard.press("Escape")
        if width == 1440:
            nav.get_by_role("button", name="Prepare vocal recording").click()
            assert page.get_by_test_id("inspector-panel").is_visible()
            page.get_by_role("button", name="Track presets…").click()
            presets = page.get_by_role("dialog", name="Track presets")
            presets.get_by_label("Track preset name").fill("Vocal test chain")
            presets.get_by_role("button", name="Save new preset").click()
            presets.get_by_text("Saved for use in any project.").wait_for()
            presets.get_by_role("button", name="Close").click()
            nav.get_by_role("button", name="Prepare vocal recording").click()
            page.get_by_role("button", name="Track presets…").click()
            presets.get_by_label("Saved track presets").select_option(label="Vocal test chain")
            presets.get_by_role("button", name="Apply to Vocal", exact=False).click()
            presets.get_by_text("Applied to Vocal", exact=False).wait_for()
            presets.get_by_role("button", name="Close").click()
            nav.get_by_role("button", name="Commands").click()
            query.fill("open master rack")
            query.press("Enter")
            rack = page.get_by_test_id("master-rack-view")
            rack.get_by_role("button", name="Export mix…").click()
            page.get_by_role("dialog", name="Offline Mixdown and Stems Bounce").wait_for()
        page.close()
    browser.close()
server.shutdown()
