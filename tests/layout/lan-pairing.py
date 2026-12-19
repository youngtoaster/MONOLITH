"""Production-bundled Studio Link modal with synthetic pairing only."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread

from playwright.sync_api import expect, sync_playwright


def exercise(page, width, touch):
    tap = lambda item: item.tap() if touch else item.click()
    read = lambda: page.evaluate("pairingFixture.requests")
    state = lambda payload: page.evaluate("data => pairingFixture.setState(data)", payload)
    trigger = page.get_by_role("button", name="Open Studio Link")
    tap(trigger)
    dialog = page.get_by_role("dialog", name="Studio Link")
    expect(dialog.get_by_role("status")).to_have_text("Studio Link pairing isn’t available on this device.")
    assert not read()
    page.evaluate("pairingFixture.setCapable(true)")
    start = dialog.get_by_role("button", name="Start link")
    expect(start).to_be_disabled()
    network = dialog.get_by_label("Private network")
    network.select_option("wlan-7")
    box = dialog.bounding_box()
    assert box and box["x"] >= 0 and box["x"] + box["width"] <= width + 1
    assert start.bounding_box()["height"] >= 44
    assert not read()
    tap(start)
    expect(dialog.get_by_role("heading", name="Pairing code", exact=True)).to_be_visible()
    code = page.evaluate("pairingFixture.code")
    expect(dialog.get_by_label("Private pairing code")).to_have_value(code)
    assert read() == [{"kind":"start", "interfaceId":"wlan-7"}]
    tap(dialog.get_by_role("button", name="Copy code"))
    assert read()[-1] == {"kind":"clipboard", "text":code}
    page.evaluate("pairingFixture.offer(50)")
    expect(dialog.get_by_role("heading", name="Pairing code expired")).to_be_visible()
    expect(dialog.get_by_label("Private pairing code")).to_have_count(0)
    tap(dialog.get_by_role("button", name="Stop link"))
    assert read()[-1] == {"kind":"stop"}

    state({"role":"host","phase":"approval","requestId":"r1","deviceName":"Fold phone"})
    expect(dialog.get_by_text("Fold phone", exact=True)).to_be_visible()
    assert read()[-1] == {"kind":"stop"}
    tap(dialog.get_by_role("button", name="Decline"))
    assert read()[-1] == {"kind":"decide","requestId":"r1","approved":False}
    expect(dialog.get_by_role("alert")).to_contain_text("declined")
    state({"role":"host","phase":"approval","requestId":"r2","deviceName":"Galaxy phone"})
    tap(dialog.get_by_role("button", name="Approve device"))
    assert read()[-1] == {"kind":"decide","requestId":"r2","approved":True}

    state({"role":"guest","phase":"setup"})
    field = dialog.get_by_label("Windows pairing code")
    field.fill("not a code")
    tap(dialog.get_by_role("button", name="Connect"))
    expect(dialog.get_by_role("alert")).to_contain_text("full pairing code")
    assert read()[-1]["kind"] == "decide"
    field.fill(code)
    tap(dialog.get_by_role("button", name="Connect"))
    expect(dialog.get_by_role("heading", name="Waiting for Windows approval")).to_be_visible()
    expect(field).to_have_count(0)
    assert read()[-1] == {"kind":"join","code":code}
    tap(dialog.get_by_role("button", name="Cancel pairing"))
    assert read()[-1] == {"kind":"cancel"}
    expect(field).to_have_value("")
    field.fill(code)
    page.evaluate("pairingFixture.setCapable(false)")
    expect(field).to_have_count(0)
    page.evaluate("pairingFixture.setCapable(true)")
    expect(field).to_have_value("")

    state({"role":"guest","phase":"error","issue":"network-loss"})
    expect(dialog.get_by_role("alert")).to_contain_text("network changed")
    assert read()[-1] == {"kind":"cancel"}
    state({"role":"guest","phase":"error","issue":"permission"})
    tap(dialog.get_by_role("button", name="Allow local network"))
    assert read()[-1] == {"kind":"request-permission"}
    field.fill(code)
    if touch:
        tap(dialog.get_by_role("button", name="Close"))
    else:
        page.keyboard.press("Escape")
    expect(dialog).not_to_be_visible()
    tap(trigger)
    expect(field).to_have_value("")
    assert page.evaluate("Object.keys(localStorage).length + Object.keys(sessionStorage).length") == 0


with TemporaryDirectory(prefix="monolith-lan-pairing-ui-") as files:
    assets = Path(files)
    subprocess.run(["node", "--input-type=module", "-e", '''
      import { build } from "esbuild";
      await build({entryPoints:["tests/layout/lan-pairing-fixture.tsx"], bundle:true,
        jsx:"automatic", minify:true, define:{"process.env.NODE_ENV":'"production"'},
        outfile:process.argv[1]});
    ''', str(assets / "pairing.js")], check=True)
    (assets / "index.html").write_text("""<!doctype html><html lang="en"><head>
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <link rel="stylesheet" href="./pairing.css"><title>Pairing test</title></head>
      <body style="margin:0"><div id="root"></div><script src="./pairing.js"></script></body></html>""", encoding="utf-8")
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
                print(f"PASS {name} {width}x{height}: capability, explicit actions, private code expiry, host decisions, loss", flush=True)
                page.close()
            browser.close()
    finally:
        server.shutdown()
