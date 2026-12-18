"""Verify themed Save and Updates dialogs through their real File/keyboard entry points."""
import os
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

from playwright.sync_api import expect, sync_playwright

server = ThreadingHTTPServer(('127.0.0.1', 0), partial(SimpleHTTPRequestHandler, directory='dist'))
Thread(target=server.serve_forever, daemon=True).start()
try:
    with sync_playwright() as api:
        chromium = os.environ.get('MONOLITH_CHROMIUM')
        browser = api.chromium.launch(executable_path=chromium, args=['--no-sandbox']) if chromium else api.chromium.launch(channel='msedge')
        for width, height in [(390, 480), (1440, 900)]:
            page = browser.new_page(viewport={'width': width, 'height': height}, reduced_motion='reduce')
            page.set_default_timeout(8000)
            page.add_init_script(path='tests/layout/recording-ipc.js')
            page.add_init_script("localStorage.setItem('monolith.riff-enabled', 'false')")
            page.goto(f'http://127.0.0.1:{server.server_port}/')
            page.locator('.launch-stage').wait_for(state='detached')
            page.get_by_role('dialog', name='MONOLITH Projects & Templates').get_by_role('button', name='Close modal').click()
            file_menu = page.get_by_role('button', name='File', exact=True)

            def assert_layout(dialog, primary):
                panel = dialog.locator('.studio-dialog')
                card = dialog.locator('.studio-task-card').first
                expect(card).to_be_visible()
                for locator in [panel, primary, dialog.locator('footer')]:
                    box = locator.bounding_box()
                    assert box and box['x'] >= 0 and box['y'] >= 0
                    assert box['x'] + box['width'] <= width + 1 and box['y'] + box['height'] <= height + 1
                assert card.evaluate("""el => {
                    const probe = document.createElement('span');
                    probe.style.backgroundColor = 'var(--desk-surface)';
                    el.append(probe);
                    const matches = getComputedStyle(el).backgroundColor === getComputedStyle(probe).backgroundColor;
                    probe.remove();
                    return matches;
                }""")
                assert panel.evaluate('el => el.scrollWidth <= el.clientWidth+1')

            page.keyboard.press('Control+Shift+s')
            save = page.get_by_role('dialog', name='Save Project As')
            name = save.get_by_label('Project Name')
            expect(name).to_be_focused()
            submit = save.get_by_role('button', name='Save As', exact=True)
            name.fill('')
            expect(submit).to_be_disabled()
            name.fill('Studio dialog design test')
            expect(save.get_by_text('Studio dialog design test.mono', exact=False)).to_be_visible()
            assert_layout(save, submit)
            page.keyboard.press('Escape')
            expect(save).to_have_count(0)
            assert page.evaluate('mockRecorder.saves.length') == 0
            page.keyboard.press('Control+Shift+s')
            save.get_by_label('Project Name').fill('Studio dialog design test')
            submit.click()
            page.wait_for_function('mockRecorder.saves.length > 0')
            expect(save).to_have_count(0)

            release = 'https://github.com/youngtoaster/MONOLITH/releases/tag/v99.0.0'
            page.evaluate("""url => {
              const invoke = __TAURI_INTERNALS__.invoke.bind(__TAURI_INTERNALS__);
              __TAURI_INTERNALS__.invoke = (command, args) => {
                if (command === 'check_for_updates') return Promise.resolve({
                  update_available: true, current_version: '3.3.54', latest_version: '99.0.0',
                  release_name: 'Release studio dialogue settings', release_notes: 'New layout\u0020' + 'long_token_'.repeat(20),
                  release_url: url, installer_name: 'Monolith-Setup-99.0.0.exe',
                  installer_url: null, installer_size_bytes: 0, published_at: '',
                });
                if (command === 'open_external_url') mockRecorder.externalRelease = args.url;
                return invoke(command, args);
              };
            }""", release)
            file_menu.click()
            page.get_by_role('menuitem', name='Check for Updates (GitHub)...', exact=True).click()
            update = page.get_by_role('dialog', name='MONOLITH Software Update')
            expect(update.get_by_role('heading', name='What’s new in v99.0.0')).to_be_visible()
            install = update.get_by_role('button', name='Update Now & Restart')
            expect(install).to_be_disabled()
            assert_layout(update, install)
            update.get_by_role('link', name='GitHub Release').click()
            assert page.evaluate('mockRecorder.externalRelease') == release
            update.get_by_role('button', name='Later').click()
            expect(update).to_have_count(0)
            print(f'PASS studio Save and Software Update dialogs at {width}×{height}')
            page.close()
        browser.close()
finally:
    server.shutdown()
