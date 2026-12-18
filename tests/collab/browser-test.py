"""Six real Chromium peers and an actual loopback server; not a NAT/TURN test."""
import os
import socket
import subprocess
import time
import urllib.request
from contextlib import closing
from pathlib import Path
from playwright.sync_api import sync_playwright, Error

root = Path(__file__).resolve().parents[2]
mode = os.environ.get('MONOLITH_STUDIO_TEST_TRANSPORT', 'direct')
if mode not in ('direct', 'ws-fallback', 'force-relay'):
    raise ValueError('Choose direct, ws-fallback, or force-relay')
if mode == 'force-relay' and not (os.environ.get('MONOLITH_TURN_URLS') and os.environ.get('MONOLITH_TURN_SECRET')):
    raise ValueError('Force-relay requires real TURN credentials on the test service')
relay = mode == 'force-relay'
with closing(socket.socket()) as available:
    available.bind(('127.0.0.1', 0))
    port = available.getsockname()[1]
origin = f'http://127.0.0.1:{port}'
env = dict(os.environ, HOST='127.0.0.1', PORT=str(port), MONOLITH_STUDIO_ENABLED='1',
           VITE_MONOLITH_STUDIO_URL=origin, NODE_ENV='development')
server = subprocess.Popen(['node', '--import', 'tsx', 'server.ts'], cwd=root, env=env,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    for attempt in range(100):
        try:
            urllib.request.urlopen(origin + '/api/health', timeout=1).close()
            break
        except OSError:
            if server.poll() is not None:
                raise RuntimeError('Development server exited')
            time.sleep(.1)
    else:
        raise RuntimeError('Development server never became ready')
    with sync_playwright() as pw:
        supplied = os.environ.get('MONOLITH_CHROMIUM')
        options = {'executable_path': supplied} if supplied else (
            {'channel': 'msedge'} if os.name == 'nt' else {'executable_path': '/usr/bin/chromium'})
        browser = pw.chromium.launch(**options, args=['--no-sandbox'])
        for fallback in [mode == 'ws-fallback']:
            contexts = [browser.new_context() for _ in range(7)]
            pages = [ctx.new_page() for ctx in contexts]
            for i, page in enumerate(pages):
                page.goto(origin + '/tests/collab/browser-fixture.html' + ('?fallback' if fallback else '?relay' if relay else ''))
                page.wait_for_function('window.studioProbe')
            invite = pages[0].evaluate("studioProbe.create('Producer 1')")
            code = invite['roomCode']
            # Hash avoids sending the invite as an HTTP query string.
            assert '?session=' not in invite['inviteUrl'] and '#session=' in invite['inviteUrl']
            for i, page in enumerate(pages[1:6], start=2):
                page.evaluate("([code, name]) => studioProbe.join(code, name)", [code, f'Producer {i}'])
            for page in pages[:6]:
                page.wait_for_function("studioProbe.view().peers.length === 6")
            try:
                pages[6].evaluate("code => studioProbe.join(code, 'Seventh')", code)
                raise AssertionError('seventh accepted')
            except Error as ex:
                assert 'full' in str(ex).lower(), str(ex)
            expected = 0 if fallback else 5
            for i, page in enumerate(pages[:6]):
                try:
                    page.wait_for_function('want => studioProbe.view().connectedRtc === want',
                                           arg=expected, timeout=15000)
                except Error:
                    for j, peer in enumerate(pages[:6]):
                        print('RTC', j, peer.evaluate('studioProbe.debugRtc()'), flush=True)
                    raise
            for i, page in enumerate(pages[:6], start=1):
                page.evaluate("x => studioProbe.cursor(x)", i/10)
            for i, page in enumerate(pages[:6], start=1):
                peers = sorted(f'Producer {j}' for j in range(1, 7) if j != i)
                page.wait_for_function("names => names.every(n => studioProbe.view().cursors[n]?.x > 0)", arg=peers)
                assert sorted(page.evaluate('Object.keys(studioProbe.view().cursors)')) == peers
            for i, page in enumerate(pages[:6]):
                stats = page.evaluate('studioProbe.stats()')
                if not fallback:
                    assert len(stats) == expected and all(stat['bytes'] > 0 and stat['type'] == ('relay' if relay else 'host') for stat in stats), stats
            pages[0].evaluate("studioProbe.cursor(null)")
            for page in pages[1:6]:
                page.wait_for_function("studioProbe.view().cursors['Producer 1'] === null")
            pages[0].evaluate("studioProbe.edit({ bpm: 127 })")
            pages[1].evaluate("studioProbe.edit({ projectTitle: 'Two live changes' })")
            for page in pages[:6]:
                page.wait_for_function("studioProbe.view().snapshot.bpm === 127 && studioProbe.view().snapshot.projectTitle === 'Two live changes'")
            pages[5].evaluate('studioProbe.leave()')
            pages[0].wait_for_function('studioProbe.view().peers.length === 5')
            try:
                pages[6].evaluate("code => studioProbe.join(code, 'Draft Guard', false)", code)
                raise AssertionError('dirty-draft guard bypassed')
            except Error as ex:
                assert 'project changed' in str(ex).lower(), str(ex)
            assert pages[6].evaluate('studioProbe.view().snapshot.projectTitle') == 'Blank'
            pages[6].evaluate("code => studioProbe.join(code, 'Replacement')", code)
            pages[0].wait_for_function('studioProbe.view().peers.some(p => p.name === "Replacement")')
            for ctx in contexts:
                ctx.close()
            print('PASS six real Chromium peers, named cursor/clear, concurrent edits, blocked seventh, draft guard and slot reuse: ' +
                  ('six clients forced to WebSocket cursor fallback' if fallback else '15 forced TURN WebRTC pairs' if relay else '15 direct WebRTC pairs'))
        browser.close()
finally:
    server.terminate()
    try:
        server.wait(timeout=5)
    except subprocess.TimeoutExpired:
        server.kill()
