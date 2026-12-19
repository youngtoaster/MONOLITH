"""Production browser Studio host kit UI with local static & synthetic service fixture."""
import functools
import http.server
import os
from pathlib import Path
from threading import Thread
from urllib.parse import urlencode

from playwright.sync_api import expect, sync_playwright

DIST = Path(os.getenv("MONOLITH_STUDIO_TEST_DIST", "dist")).resolve()
TOKEN = "MONO-" + "B" * 24
HOST_KEY = "synthetic-pilot-operator-key"
assert 'name="monolith-browser-host" content="enabled"' in (DIST / "studio-join.html").read_text()


class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Handler, directory=DIST))
thread = Thread(target=server.serve_forever, daemon=True)
thread.start()
origin = f"http://127.0.0.1:{server.server_port}"
try:
    with sync_playwright() as pw:
        chromium = os.getenv("MONOLITH_CHROMIUM")
        browser = pw.chromium.launch(executable_path=chromium) if chromium else pw.chromium.launch(channel="msedge")
        page = browser.new_page()
        page.add_init_script("window.testSocketUrls=[];window.WebSocket=new Proxy(window.WebSocket,{construct(target,args){window.testSocketUrls.push(String(args[0]));return Reflect.construct(target,args);}});")
        writes = []
        page.route(origin + "/api/collab/sessions", lambda route: (
            writes.append(route.request.post_data_json),
            route.fulfill(status=403, json={"message": "test deny"}),
        ))
        sockets = []
        page.on("websocket", lambda ws: sockets.append(ws.url))
        landing = f"{origin}/studio-join.html#{urlencode({'session': TOKEN})}"
        page.goto(landing)
        link = page.get_by_role("link", name="Open in browser")
        expect(link).to_have_attribute("href", f"{origin}/#session={TOKEN}")
        expect(page.get_by_role("link", name="Open MONOLITH", exact=True)).to_have_count(0)
        assert writes == [] and sockets == []
        link.click()
        panel = page.get_by_role("region", name="Studio Session")
        expect(panel.get_by_role("textbox", name="Invite link or code")).to_have_value(TOKEN, timeout=15000)
        assert writes == [] and sockets == []
        key = panel.get_by_label("Studio host key")
        key.fill(HOST_KEY)
        panel.get_by_role("button", name="Create session", exact=True).click()
        expect(panel.get_by_role("alert")).to_contain_text("correct Studio host key")
        assert len(writes) == 1 and writes[0]["hostKey"] == HOST_KEY
        assert "snapshot" in writes[0]
        expect(key).to_have_value("")
        assert HOST_KEY not in page.url
        assert not page.evaluate("key => [localStorage,sessionStorage].some(storage => JSON.stringify(storage).includes(key))", HOST_KEY)
        panel.get_by_role("button", name="Join session", exact=True).click()
        page.wait_for_function("testSocketUrls.length === 1")
        assert len(writes) == 1
        assert page.evaluate("testSocketUrls") == [origin.replace("http:", "ws:") + "/ws/collab"]
        assert all(HOST_KEY not in url for url in sockets)
        bad = browser.new_page()
        bad.goto(landing + "&origin=https://wrong.invalid")
        expect(bad.get_by_role("link", name="Open in browser")).to_have_count(0)
        browser.close()
        print("PASS browser Studio kit: explicit same-origin review, protected Create body only, no stored key or guest leak.")
finally:
    server.shutdown()
    server.server_close()
    thread.join()
