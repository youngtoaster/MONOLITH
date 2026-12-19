"""Run the Windows MONOLITH File menu with test-only native IPC and host adapter."""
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


def prepare(page, url, server, windows=True, main=True, native=True, capable=True):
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
            route.fulfill(response=route.fetch(url=f'http://127.0.0.1:{server.server_port}{path.path}'))
        page.route('http://tauri.localhost/**', route_local)
    page.goto(url + 'tests/layout/lan-host-entry.html')
    page.locator('.launch-stage').wait_for(state='detached')
    page.get_by_role('dialog', name='MONOLITH Projects & Templates').get_by_role('button', name='Close modal').click()
    file = page.get_by_role('button', name='File', exact=True)
    file.press('ArrowDown')
    return file, page.get_by_role('menu', name='File menu')


def actions(page):
    return page.evaluate('lanHostFixture.actions')


with TemporaryDirectory(prefix='monolith-lan-host-entry-') as directory:
    subprocess.run(['node','--input-type=module','-e','''
      import { build } from "vite";
      await build({build:{outDir:process.argv[1],rolldownOptions:{input:"tests/layout/lan-host-entry.html"}}});
    ''', directory], check=True)
    server = ThreadingHTTPServer(('127.0.0.1',0), partial(SimpleHTTPRequestHandler,directory=directory))
    Thread(target=server.serve_forever,daemon=True).start()
    try:
        with sync_playwright() as api:
            chromium = os.getenv('MONOLITH_CHROMIUM')
            browser = api.chromium.launch(executable_path=chromium) if chromium else api.chromium.launch(channel='msedge')
            for platform, native, main, packaged, capable, should_ask in [
                ('Windows', True, True, True, False, True),
                ('Windows', True, False, True, True, False),
                ('Windows', True, True, False, True, False),
                ('Windows', False, True, True, True, False),
                ('Android', True, True, True, True, False),
            ]:
                page = browser.new_page(user_agent=WINDOWS if platform == 'Windows' else 'Mozilla/5.0 (Android 16)')
                prefix = 'http://tauri.localhost/' if packaged else f'http://127.0.0.1:{server.server_port}/'
                _, menu = prepare(page, prefix, server, main=main, native=native, capable=capable)
                expect(menu.get_by_role('menuitem',name='MonoLink Studio Link...')).to_have_count(0)
                assert page.evaluate('hostNativeCalls') == (['get_lan_native_capability'] if should_ask else [])
                assert not actions(page)
                page.close()

            page = browser.new_page(user_agent=WINDOWS)
            file, menu = prepare(page, 'http://tauri.localhost/', server)
            expect(menu.get_by_role('menuitem',name='MonoLink Studio Link...')).to_be_visible()
            assert page.evaluate('hostNativeCalls') == ['get_lan_native_capability']
            assert actions(page) == []
            menu.get_by_role('menuitem',name='MonoLink Studio Link...').click()
            dialog = page.get_by_role('dialog', name='Studio Link')
            expect(dialog.get_by_role('button', name='Start link')).to_be_disabled()
            assert actions(page) == [{'kind':'open'}]
            dialog.get_by_label('Private network').select_option('fixture-lan')
            dialog.get_by_role('button',name='Start link').click()
            expect(dialog.get_by_label('Private pairing code')).to_have_value(page.evaluate('lanHostFixture.code'))
            assert actions(page)[-1] == {'kind':'start','interfaceId':'fixture-lan'}
            page.evaluate("lanHostFixture.request('request-1')")
            expect(dialog.get_by_text('Galaxy Fold',exact=True)).to_be_visible()
            assert actions(page)[-1]['kind'] == 'start'
            dialog.get_by_role('button',name='Decline').click()
            assert actions(page)[-1] == {'kind':'decide','approved':False,'requestId':'request-1'}
            page.evaluate("lanHostFixture.request('request-2')")
            dialog.get_by_role('button',name='Approve device').click()
            assert actions(page)[-1] == {'kind':'decide','approved':True,'requestId':'request-2'}
            dialog.get_by_role('button',name='Stop link').click()
            assert actions(page)[-1] == {'kind':'stop'}
            page.keyboard.press('Escape')
            expect(dialog).not_to_be_visible()
            expect(file).to_be_focused()
            assert page.evaluate('hostNativeCalls') == ['get_lan_native_capability']
            print('PASS: Windows File menu host gate, explicit private interface/start, approve/decline/stop, focus; blocked on Android/browser/detached origin')
            browser.close()
    finally:
        server.shutdown()
