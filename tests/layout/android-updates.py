"""Production renderer contract; this is not a native WebView or signing test."""
import os
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import expect, sync_playwright

API = 'https://api.github.com/repos/youngtoaster/MONOLITH/releases/latest'
BASE = 'https://github.com/youngtoaster/MONOLITH/releases'
APK = 'Monolith-Setup-99.1.2-android.apk'
APK_URL = f'{BASE}/download/v99.1.2/{APK}'
PAYLOAD = {
    'tag_name': 'v99.1.2',
    'draft': False,
    'prerelease': False,
    'html_url': f'{BASE}/tag/v99.1.2',
    'published_at': '2026-12-19T15:01:20Z',
    'name': 'MONOLITH 99.1.2',
    'body': '- Verified fixture changelog',
    'assets': [{'name': APK, 'browser_download_url': APK_URL, 'state': 'uploaded',
                'digest': 'sha256:' + 'a' * 64, 'size': 1000000}],
}

server = ThreadingHTTPServer(('127.0.0.1', 0), partial(SimpleHTTPRequestHandler, directory='dist'))
Thread(target=server.serve_forever, daemon=True).start()
try:
    with sync_playwright() as api:
        chromium = os.getenv('MONOLITH_CHROMIUM')
        browser = api.chromium.launch(executable_path=chromium) if chromium else api.chromium.launch(channel='msedge')
        for width, height in [(390, 844), (695, 786)]:
            page = browser.new_page(viewport={'width': width, 'height': height},
                                    has_touch=True, reduced_motion='reduce',
                                    user_agent='Mozilla/5.0 (Linux; Android 16; Galaxy) AppleWebKit/537.36 Mobile Safari/537.36')
            page.add_init_script(Path('tests/layout/recording-ipc.js').read_text(encoding='utf-8') + r'''
(() => {
  const previous = window.__TAURI_INTERNALS__.invoke;
  const auto = window.innerWidth === 390;
  window.updateCommands = [];
  window.__TAURI_INTERNALS__.invoke = (name, args) => {
    if (auto && name === 'get_update_settings') return Promise.resolve({auto_check_updates:true, never_ask_updates:false, ignored_update_versions:[]});
    if (['install_android_update', 'check_for_updates', 'open_external_url', 'download_and_install_update'].includes(name)) {
      window.updateCommands.push({name, args});
      return Promise.resolve(null);
    }
    return previous(name, args);
  };
})();
''')
            page.route(API, lambda route: route.fulfill(json=PAYLOAD, headers={'Access-Control-Allow-Origin': '*'}))
            page.goto(f'http://127.0.0.1:{server.server_port}/')
            page.locator('.launch-stage').wait_for(state='detached')
            if width == 390:
                startup = page.get_by_role('dialog', name='MONOLITH Software Update')
                expect(startup.get_by_text(APK, exact=False)).to_be_visible()
                startup.get_by_role('button', name='Later', exact=True).click()
            page.get_by_role('dialog', name='MONOLITH Projects & Templates').get_by_role('button', name='Close modal').click()
            page.get_by_role('button', name='File', exact=True).click()
            page.get_by_role('menuitem', name='Studio Settings (Audio, MIDI & Updates)...').click()
            settings = page.get_by_role('dialog', name='Studio Settings', exact=True)
            settings.get_by_role('navigation', name='Settings pages').get_by_role('button', name='Updates').click()
            settings.get_by_role('button', name='Check for updates', exact=True).click()
            update = page.get_by_role('dialog', name='MONOLITH Software Update')
            expect(update.get_by_text(APK, exact=False)).to_be_visible()
            expect(update.get_by_role('button', name='Update Now & Restart')).to_have_count(0)
            assert page.evaluate('window.updateCommands') == []
            update.get_by_role('button', name='Install Android update').click()
            assert page.evaluate('window.updateCommands') == [{'name': 'install_android_update', 'args': {'version': '99.1.2', 'digest': 'a' * 64, 'size': 1000000}}]
            print(f'PASS Android update renderer {width}×{height}: exact APK and verified native handoff')
            page.close()
        browser.close()
finally:
    server.shutdown()
