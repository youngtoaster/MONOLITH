"""Real production Windows renderer with synthetic native IPC; no sockets."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/141 Safari/537.36"
MOCK = r"""
localStorage.setItem('monolith.riff-enabled', 'false');
window.isTauri = true;
window.hostBridgeQA = { calls: [], sent: [], approve: false, runs: 0, queued: null };
const q = window.hostBridgeQA;
const selectionId = 'I'.repeat(43), runId = 'R'.repeat(43), leaseId = 'L'.repeat(43), peerId = 'P'.repeat(43);
const record = window.__TAURI_INTERNALS__.invoke;
window.__TAURI_INTERNALS__.invoke = (command, args) => {
  if (command === 'get_lan_native_capability') return Promise.resolve(%s);
  if (!command.startsWith('plugin:studio-link|')) return record(command, args);
  const name = command.split('|')[1];
  q.calls.push({name, args});
  if (name === 'lan_list_private_interfaces') return Promise.resolve([{selectionId, label:'QA Wi-Fi', address:'192.168.1.45', prefix:24}]);
  if (name === 'lan_start_host') {
    if (args.selectionId !== selectionId) return Promise.reject(new Error('wrong opaque selection'));
    q.runs++;
    return Promise.resolve({runId,pairingCode:'ML1|192.168.1.45:51234|'+'X'.repeat(43)+'|'+'Y'.repeat(43),expiresInSeconds:90});
  }
  if (name === 'lan_approve_peer') {
    if (args.runId !== runId || args.peerId !== peerId) return Promise.reject(new Error('wrong approval IDs'));
    q.approve = true;
    return Promise.resolve(null);
  }
  if (name === 'lan_poll') {
    const base = {runId, phase:q.approve?'paired':'awaiting-approval', events:[], nextSeq:args.afterSeq,
      terminal:null, mustReset:false, leaseId:q.approve?leaseId:null};
    if (args.afterSeq === 0) {
      base.nextSeq = 2;
      base.events = [{seq:1,type:'host-ready'},{seq:2,type:'pair-request',peerId,deviceName:'QA Fold'}];
    } else if (q.approve && args.afterSeq < 3) {
      base.nextSeq = 3;
      base.events = [{seq:3,type:'paired'}];
    } else if (q.queued) {
      base.nextSeq = 4;
      base.events = [{seq:4,type:'payload',payload:q.queued}];
      q.queued = null;
    }
    return Promise.resolve(base);
  }
  if (name === 'lan_send') {
    if (args.runId !== runId || args.leaseId !== leaseId || !q.approve)
      return Promise.reject(new Error('wrong active lease'));
    q.sent.push(args.payload);
    return Promise.resolve(null);
  }
  if (name === 'lan_stop' && args.runId === runId) return Promise.resolve(null);
  return Promise.reject(new Error('unexpected Studio Link IPC'));
};
"""


def smoke(browser, port, capable):
    page = browser.new_page(user_agent=WINDOWS)
    page.set_default_timeout(8000)
    page.add_init_script(script=Path("tests/layout/recording-ipc.js").read_text(encoding="utf-8")
                         + MOCK % ("true" if capable else "false"))

    def route_local(route):
        path = urlsplit(route.request.url)
        route.fulfill(response=route.fetch(url=f"http://127.0.0.1:{port}{path.path}"))

    page.route("http://tauri.localhost/**", route_local)
    page.goto("http://tauri.localhost/")
    page.locator(".launch-stage").wait_for(state="detached")
    page.get_by_role("dialog", name="MONOLITH Projects & Templates").get_by_role("button", name="Close modal").click()
    page.get_by_role("button", name="File", exact=True).press("ArrowDown")
    menu = page.get_by_role("menu", name="File menu")
    entry = menu.get_by_role("menuitem", name="MonoLink Studio Link...")
    if not capable:
        expect(entry).to_have_count(0)
        assert page.evaluate("hostBridgeQA.calls") == []
        page.close()
        return
    expect(entry).to_be_visible()
    assert page.evaluate("hostBridgeQA.calls") == []
    entry.click()
    dialog = page.get_by_role("dialog", name="Studio Link")
    expect(dialog.get_by_role("button", name="Start link")).to_be_disabled()
    dialog.get_by_label("Private network").select_option("I" * 43)
    dialog.get_by_role("button", name="Start link").click()
    expect(dialog.get_by_text("QA Fold", exact=True)).to_be_visible()
    assert page.evaluate("hostBridgeQA.sent") == []
    dialog.get_by_role("button", name="Approve device").click()
    expect(dialog.get_by_text("Connected over your local network.")).to_be_visible()
    page.wait_for_function("hostBridgeQA.sent.some(x => x.type === 'session')")
    first = page.evaluate("hostBridgeQA.sent.find(x => x.type === 'session')")
    assert first["session"]["capabilities"] == ["select-track", "set-tempo", "set-track-mute", "set-track-solo", "set-track-volume"]
    assert first["session"]["writable"]
    page.evaluate("first => { hostBridgeQA.queued = { version:1, type:'command', sessionId:first.sessionId, revision:first.revision, commandId:'fixture-tempo', command:{kind:'set-tempo',bpm:136} }; }", first)
    page.wait_for_function("hostBridgeQA.sent.some(x => x.type === 'result' && x.commandId === 'fixture-tempo')")
    emitted = page.evaluate("hostBridgeQA.sent")
    assert emitted[-1]["status"] == "applied" and emitted[-2]["session"]["bpm"] == 136
    dialog.get_by_role("button", name="Close", exact=True).click()
    expect(dialog).not_to_be_visible()
    page.wait_for_function("hostBridgeQA.calls.some(x => x.name === 'lan_stop')")
    assert page.evaluate("hostBridgeQA.runs") == 1
    page.close()


server = ThreadingHTTPServer(("127.0.0.1", 0), partial(SimpleHTTPRequestHandler, directory="dist"))
Thread(target=server.serve_forever, daemon=True).start()
try:
    with sync_playwright() as api:
        override = os.getenv("MONOLITH_CHROMIUM")
        browser = api.chromium.launch(executable_path=override) if override else api.chromium.launch(channel="msedge")
        for capable in (False, True):
            smoke(browser, server.server_port, capable)
        browser.close()
finally:
    server.shutdown()
    server.server_close()
print("Windows packaged renderer mock: capability-off, manual approval, scoped tempo receipt, close and stop passed.")
