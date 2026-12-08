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
        page.close()
    browser.close()
server.shutdown()
