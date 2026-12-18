"""Exercise Studio Session controls in a real browser with an isolated store fixture."""
import os
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

from playwright.sync_api import expect, sync_playwright

build = r"""
import { build } from 'esbuild';
const stub = `
import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';
const peers = Array.from({ length: 6 }, (_, index) => ({ id: String(index), name: index ? 'Guest '+index : 'Host A', color: '#38B2C4', isHost: index === 0 }));
const active = { collabStatus: 'connected', collabRoomCode: 'MONO-ROOM', collabInviteUrl: 'https://example.test/#session=MONO-ROOM', collabPeers: peers, collabSelfPeerId: '0', collabError: null };
const solo = { collabStatus: 'disconnected', collabRoomCode: null, collabInviteUrl: null, collabPeers: [], collabSelfPeerId: null, collabError: null };
const store = createStore(set => ({
  ...solo, collabDisplayName: 'Producer', collabMultiplayerView: true,
  setCollabDisplayName: (name) => set({ collabDisplayName: name }),
  setCollabMultiplayerView: (visible) => set({ collabMultiplayerView: visible }),
  createMultiplayerSession: async (name) => { window.testCalls.push(['create', name]); set(active); },
  joinMultiplayerSession: async (invite, name) => {
    window.testCalls.push(['join', invite, name]);
    if (invite === 'MOCK-FULL') {
      const message = 'Studio is full';
      set({ collabError: message });
      throw new Error(message);
    }
    set(active);
  },
  leaveMultiplayerSession: () => { window.testCalls.push(['leave']); set(solo); },
}));
window.testCalls = [];
window.testDisconnect = () => store.setState({ collabStatus: 'reconnecting' });
export function useDawStore(select) { return useStore(store, select); }
`;
const output = await build({
  absWorkingDir: process.cwd(), write: false, bundle: true, outdir: 'studio-session-test',
  entryPoints: [], jsx: 'automatic', platform: 'browser',
  stdin: {
    loader: 'tsx', resolveDir: process.cwd(),
    contents: "import {createRoot} from 'react-dom/client'; import { StudioSessionPanel } from './src/components/StudioSessionPanel'; createRoot(document.getElementById('root')).render(<StudioSessionPanel />);",
  },
  plugins: [{
    name: 'stub-studio-session-store',
    setup(build) {
      build.onResolve({ filter: /store\/useDawStore$/ }, () => ({ path: 'studio-session-store', namespace: 'fixture' }));
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ loader: 'js', contents: stub, resolveDir: process.cwd() }));
    },
  }],
});
const json = Object.fromEntries(output.outputFiles.map(file => [file.path.split('.').pop(), file.text]));
console.log(JSON.stringify(json));
"""
import json
assets = json.loads(subprocess.run(
    ['node', '--input-type=module'], input=build, text=True, capture_output=True, check=True,
).stdout)
markup = '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"></head><body style="margin:8px"><div id="root"></div><script src="/fixture.js"></script></body></html>'

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/':
            body, mime = markup, 'text/html'
        elif self.path == '/fixture.js':
            body, mime = assets['js'], 'text/javascript'
        elif self.path == '/fixture.css':
            body, mime = assets['css'], 'text/css'
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header('Content-Type', mime + '; charset=utf-8')
        self.end_headers()
        self.wfile.write(body.encode())

server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
Thread(target=server.serve_forever, daemon=True).start()
base = f'http://127.0.0.1:{server.server_port}'
try:
    with sync_playwright() as api:
        exe = os.getenv('MONOLITH_CHROMIUM')
        browser = api.chromium.launch(executable_path=exe) if exe else api.chromium.launch(channel='msedge')
        for width, height in [(390, 520), (1440, 900)]:
            page = browser.new_page(viewport={'width': width, 'height': height})
            page.add_init_script("""Object.defineProperty(navigator,'clipboard',{value:{writeText: async value => { if(window.failCopy) throw Error('Clipboard unavailable'); window.testCopied=value; }}})""")
            page.goto(base + '/#session=MONO-WELCOME')
            panel = page.get_by_role('region', name='Studio Session')
            invite = panel.get_by_role('textbox', name='Invite link or code')
            expect(invite).to_have_value('MONO-WELCOME')
            assert page.evaluate('window.testCalls') == []
            assert panel.evaluate('e => e.scrollWidth <= e.clientWidth + 1')
            page.get_by_role('textbox', name='Your name in the studio').fill('New Producer')
            invite.fill('MOCK-FULL')
            invite.press('Enter')
            expect(panel.get_by_role('alert')).to_contain_text('studio is full')
            expect(panel.get_by_role('button', name='Join session')).to_be_enabled()
            invite.fill('MONO-WELCOME')
            invite.press('Enter')
            assert page.evaluate('window.testCalls') == [['join', 'MOCK-FULL', 'New Producer'], ['join', 'MONO-WELCOME', 'New Producer']]
            expect(panel.get_by_role('list', name='Six studio spots').get_by_role('listitem')).to_have_count(6)
            expect(panel.get_by_text('6 of 6 spots filled')).to_be_visible()
            expect(panel.get_by_text('Host A')).to_be_visible()
            assert panel.evaluate('e => e.scrollWidth <= e.clientWidth + 1')
            panel.get_by_role('button', name='Copy invite link').click()
            assert page.evaluate('window.testCopied') == 'https://example.test/#session=MONO-ROOM'
            expect(panel.get_by_text('Invite link copied.')).to_be_visible()
            page.evaluate('window.failCopy = true')
            panel.get_by_role('button', name='Copy code').click()
            code = panel.get_by_role('textbox', name='Session code', exact=True)
            expect(code).to_be_focused()
            assert code.evaluate('e => e.selectionStart === 0 && e.selectionEnd === e.value.length')
            expect(panel.get_by_text('Clipboard unavailable.', exact=False)).to_be_visible()
            cursors = panel.get_by_role('checkbox', name='Show collaborator cursors')
            cursors.uncheck()
            expect(cursors).not_to_be_checked()
            page.evaluate('window.testDisconnect()')
            expect(panel.get_by_text('MONOLITH is trying to reconnect.', exact=False)).to_be_visible()
            panel.get_by_role('button', name='Leave session').click()
            expect(invite).to_have_value('MONO-ROOM')
            panel.get_by_role('button', name='Create session').click()
            expect(panel.get_by_text('6 of 6 spots filled')).to_be_visible()
            assert page.evaluate('window.testCalls.slice(-2)') == [['leave'], ['create', 'New Producer']]
            page.close()
            print(f'PASS {width}x{height}: explicit join, capacity error, named roster, copy, cursors, reconnect and create')
        browser.close()
finally:
    server.shutdown()
    server.server_close()
