"""Exercise the actual invitation document in Chromium against disposable loopback HTTPS."""
import functools
import http.server
import os
from pathlib import Path
import ssl
import subprocess
import tempfile
import threading
from urllib.parse import parse_qs, urlencode, urlsplit
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[2]
CODE = "MONO-0123456789abcdef"
request_targets = []


class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        request_targets.append(self.path)
        super().do_GET()


with tempfile.TemporaryDirectory() as tmp:
    cert, key = Path(tmp) / "cert.pem", Path(tmp) / "key.pem"
    subprocess.run(["openssl", "req", "-x509", "-days", "1", "-newkey",
                    "rsa:2048", "-nodes", "-subj", "/CN=localhost",
                    "-addext", "subjectAltName=DNS:localhost",
                    "-keyout", key, "-out", cert], check=True, capture_output=True)
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0),
            functools.partial(Handler, directory=ROOT / "public")) as server:
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(cert, key)
        server.socket = tls.wrap_socket(server.socket, server_side=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        origin = f"https://localhost:{server.server_port}"
        try:
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM_EXECUTABLE"))
                # Trust override is scoped to this disposable test context only.
                context = browser.new_context(ignore_https_errors=True,
                    permissions=["clipboard-read", "clipboard-write"],
                    viewport={"height": 640, "width": 390})
                page = context.new_page()
                sockets, errors = [], []
                page.on("websocket", lambda socket: sockets.append(socket.url))
                page.on("pageerror", lambda error: errors.append(str(error)))
                base = origin + "/studio-join.html"
                expect(page.locator("#open-monolith")).not_to_be_visible()
                invite = base + "#" + urlencode({"session": CODE})
                page.goto(invite)
                button = page.get_by_role("link", name="Open MONOLITH")
                expect(button).to_be_visible()
                native = urlsplit(button.get_attribute("href"))
                assert (native.scheme, native.netloc, native.path, native.query) == ("monolith-studio", "join", "/", "")
                assert parse_qs(native.fragment) == {"session": [CODE], "origin": [origin]}
                page.get_by_role("button", name="Copy invite").click()
                expect(page.locator("#copy-status")).to_contain_text("Invite copied")
                assert page.evaluate("navigator.clipboard.readText()") == invite
                for malformed in ["", "session=short", "session=abcdef%0A",
                                  "session=abcdef&session=ghijkl", "session=abcdef&origin=https://bad.invalid"]:
                    # Reload the actual document rather than changing only its hash.
                    page.goto("about:blank")
                    page.goto(base + "#" + malformed)
                    expect(page.locator("#invite-status")).to_contain_text("missing a valid invitation")
                    expect(page.locator("#open-monolith")).not_to_be_visible()
                assert not sockets
                assert not errors
                assert request_targets
                assert all(CODE not in target and "#session=" not in target
                           and not target.startswith("/api/") for target in request_targets)
                print("PASS invite landing: real Chromium HTTPS, exact native origin/secret, copy fallback, malformed URLs, no connection or secret in HTTP")
        finally:
            server.shutdown()
            thread.join()
