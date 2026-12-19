"""Synthetic-native Windows host availability UI; never starts a socket."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/141 Safari/537.36'


def prepare(page, url, server, main=True, native=True, capable=True):
    page.set_default_timeout(8000)
    page.add_init_script(script=Path('tests/layout/recording-ipc.js').read_text(encoding='utf-8') + f'''
      window.isTauri = {str(native).lower()};
      localStorage.setItem('monolith.riff-enabled', 'false');
      window.__TAURI_INTERNALS__.metadata.currentWebview.label = {"'main'" if main else "'detached-workspace'"};
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.hostNativeCalls = [];
      window.__TAURI_INTERNALS__.invoke = (command, args) => {{
        if (command.includes('lan_native_capability') || command.startsWith('plugin:studio-link|')) {{
          hostNativeCalls.push(command);
          return Promise.resolve({str(capable).lower()});
        }}
        return invoke(command, args);
      }};
    ''')
    if url.startswith('http://tauri.localhost'):
        def route_local(route):
            path = urlsplit(route.request.url)
            route.fulfill(response=route.fetch(url=f'http://127.0.0.1:{server.server_port}{path.path}?{path.query}'))
        page.route('http://tauri.localhost/**', route_local)
    page.goto(url + 'tests/layout/lan-host-entry.html?discovery=1')
    page.locator('.launch-stage').wait_for(state='detached')
    page.get_by_role('dialog', name='MONOLITH Projects & Templates').get_by_role('button', name='Close modal').click()
    file = page.get_by_role('button', name='File', exact=True)
    file.press('ArrowDown')
    return file, page.get_by_role('menu', name='File menu')



def action_log(page):
    return page.evaluate("lanDiscoveryFixture.actions")


def update(page, changes):
    page.evaluate("next => lanDiscoveryFixture.setDiscovery(next)", changes)


with TemporaryDirectory(prefix='monolith-lan-host-discovery-') as directory:
    subprocess.run(['node','--input-type=module','-e',"""
      import { build } from "vite";
      await build({build:{outDir:process.argv[1],rolldownOptions:{input:"tests/layout/lan-host-entry.html"}}});
    """, directory], check=True)
    server = ThreadingHTTPServer(('127.0.0.1',0), partial(SimpleHTTPRequestHandler,directory=directory))
    Thread(target=server.serve_forever,daemon=True).start()
    try:
        with sync_playwright() as api:
            executable = os.getenv('MONOLITH_CHROMIUM')
            browser = api.chromium.launch(executable_path=executable) if executable else api.chromium.launch(channel='msedge')
            for capable, packaged in [(False, True), (True, False)]:
                page = browser.new_page(user_agent=WINDOWS, reduced_motion='reduce')
                home = 'http://tauri.localhost/' if packaged else f'http://127.0.0.1:{server.server_port}/'
                _, menu = prepare(page, home, server, capable=capable)
                expect(menu.get_by_role('menuitem', name='MonoLink availability...')).to_have_count(0)
                assert not action_log(page)
                page.close()

            for width,height in [(640,480), (1440,900)]:
                page = browser.new_page(user_agent=WINDOWS, viewport={'width':width,'height':height}, reduced_motion='reduce')
                _, menu = prepare(page, 'http://tauri.localhost/', server)
                expect(menu.get_by_role('menuitem', name='MonoLink Studio Link...')).to_be_visible()
                expect(menu.get_by_role('menuitem', name='MonoLink availability...')).to_be_visible()
                assert not action_log(page)
                menu.get_by_role('menuitem', name='MonoLink availability...').click()
                dialog = page.get_by_role('dialog', name='MonoLink availability', exact=True)
                enable = dialog.get_by_role('button', name='Make available to MonoLink')
                expect(enable).to_be_disabled()
                expect(dialog.get_by_role('status')).to_have_text('Not available to other devices.')
                assert action_log(page) == [{'kind':'open'}]
                bounds = dialog.bounding_box()
                assert bounds['width'] <= width and bounds['height'] <= height
                dialog.get_by_label('Private Wi-Fi network').select_option('fixture-lan')
                enable.click()
                assert action_log(page)[-1] == {'kind':'enable','interfaceId':'fixture-lan'}
                expect(dialog.get_by_role('status')).to_contain_text('Waiting for a project')
                expect(dialog.get_by_text('MONOLITH Studio')).to_have_count(0)
                update(page, {'status':'advertising','studioSuffix':'AB1234'})
                expect(dialog.get_by_text('MONOLITH Studio AB1234', exact=True)).to_be_visible()

                page.evaluate("lanDiscoveryFixture.request('r1', 20_000)")
                expect(dialog.get_by_label('Comparison code')).to_have_text('080125')
                assert action_log(page)[-1]['kind'] == 'enable'
                dialog.get_by_role('button', name='Decline', exact=True).click()
                assert action_log(page)[-1] == {'kind':'decide','requestId':'r1','approved':False}
                page.evaluate("lanDiscoveryFixture.request('r2', 20_000)")
                pair_button = dialog.get_by_role('button', name='Pair', exact=True)
                expect(pair_button).to_be_disabled()
                dialog.get_by_role('checkbox', name='Confirm that the codes match').check()
                pair_button.click()
                assert action_log(page)[-1] == {'kind':'decide','requestId':'r2','approved':True,'matchConfirmed':True}
                expect(dialog.get_by_role('button', name='Forget Galaxy Fold')).to_be_visible()
                dialog.get_by_role('button', name='Forget Galaxy Fold').click()
                expect(dialog.get_by_role('button', name='Forget this phone')).to_be_visible()
                assert action_log(page)[-1]['kind'] == 'decide'
                dialog.get_by_role('button', name='Keep trusted').click()
                dialog.get_by_role('button', name='Forget Galaxy Fold').click()
                dialog.get_by_role('button', name='Forget this phone').click()
                assert action_log(page)[-1] == {'kind':'forget','deviceId':'phone-1'}

                page.evaluate("lanDiscoveryFixture.request('expired', -50)")
                expect(dialog.get_by_role('button', name='Pair', exact=True)).to_have_count(0)
                assert action_log(page)[-1]['kind'] == 'forget'
                page.evaluate("lanDiscoveryFixture.request('r3', 20_000)")
                expect(dialog.get_by_label('Comparison code')).to_be_visible()
                expect(dialog.get_by_role('button', name='Pair', exact=True)).to_be_disabled()
                update(page, {'status':'network-loss'})
                expect(dialog.get_by_label('Comparison code')).to_have_count(0)
                expect(dialog.get_by_text('MONOLITH Studio AB1234')).to_have_count(0)
                expect(dialog.get_by_role('status')).to_contain_text('Nothing is being advertised')
                dialog.get_by_role('button', name='Turn off availability').click()
                assert action_log(page)[-1] == {'kind':'disable'}
                expect(dialog.get_by_role('status')).to_have_text('Not available to other devices.')
                dialog.get_by_role('button', name='Close').click()
                expect(dialog).not_to_be_visible()
                assert all(call == 'get_lan_native_capability' for call in page.evaluate('hostNativeCalls'))
                print(f'PASS {width}x{height}: fail-closed opt-in, generic listing, explicit comparison, revoke, loss and opt-out')
                page.close()
            browser.close()
    finally:
        server.shutdown()
