"""Verify the bundled editor window using a real popup and one renderer/store."""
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
        main = browser.new_page(viewport={'width': 1440, 'height': 900}, reduced_motion='reduce')
        main.set_default_timeout(8000)
        main.add_init_script(path='tests/layout/recording-ipc.js')
        main.goto(f'http://127.0.0.1:{server.server_port}/')
        main.locator('.launch-stage').wait_for(state='detached')
        main.get_by_role('dialog', name='MONOLITH Projects & Templates').get_by_role('button', name='Close modal').click()
        release = 'https://github.com/youngtoaster/MONOLITH/releases/tag/v99.0.0'
        main.evaluate("""url => {
          const invoke = __TAURI_INTERNALS__.invoke.bind(__TAURI_INTERNALS__);
          __TAURI_INTERNALS__.invoke = (command, args) => {
            if (command === 'check_for_updates') return Promise.resolve({
              update_available: true, current_version: '3.3.47', latest_version: '99.0.0',
              release_name: 'Disposable update', release_notes: '', release_url: url,
              installer_name: null, installer_url: null, installer_size_bytes: 0, published_at: '',
            });
            if (command === 'open_external_url') mockRecorder.externalRelease = args.url;
            return invoke(command, args);
          };
        }""", release)
        main.locator('.studio-transport button[aria-haspopup=menu]').filter(has_text='File').click()
        main.get_by_role('menuitem', name='Check for Updates (GitHub)...', exact=True).click()
        update = main.get_by_role('dialog', name='MONOLITH Software Update')
        update.get_by_role('link', name='GitHub Release').click()
        assert main.evaluate('mockRecorder.externalRelease') == release
        update.get_by_role('button', name='Close modal').click()
        main.get_by_role('tab', name='Lyrics', exact=True).click()
        main.get_by_role('textbox', name='Project lyrics').fill('Keep this one live session')
        main.evaluate("""() => { window.originalEditor = document.querySelector('[aria-label="Project lyrics"]'); }""")
        def pop():
            with main.expect_popup() as popup:
                main.get_by_role('button', name='Pop out editors').click()
            return popup.value
        dock_height = main.locator('.studio-drawer').bounding_box()['height']
        child = pop()
        lyrics = child.get_by_role('textbox', name='Project lyrics')
        expect(lyrics).to_have_value('Keep this one live session')
        assert child.evaluate('document.querySelector(\'[aria-label="Project lyrics"]\') === opener.originalEditor')
        expect(main.get_by_role('tab', name='Lyrics', exact=True)).to_have_count(0)
        child.wait_for_function("document.querySelector('.studio-drawer').clientHeight >= innerHeight - 4")
        child.set_viewport_size({'width': 780, 'height': 520})
        child.wait_for_function("document.querySelector('.studio-drawer').clientHeight >= innerHeight - 4")
        expect(child.get_by_role('separator', name='Resize bottom editor drawer')).to_have_count(0)
        expect(main.locator('.studio-arrange')).to_be_visible()
        assert child.evaluate("document.documentElement.dataset.studioTheme === opener.document.documentElement.dataset.studioTheme")
        main.evaluate("document.documentElement.style.setProperty('--mono-accent', '#ffaa11')")
        child.wait_for_function("getComputedStyle(document.documentElement).getPropertyValue('--mono-accent').trim() === '#ffaa11'")
        lyrics.fill('Edit from the second window')
        for name in ('Mixer', 'Waveform', 'Piano roll', 'Master Rack', 'Lyrics'):
            child.get_by_role('tab', name=name, exact=True).click()
            expect(child.get_by_role('tab', name=name, exact=True)).to_have_attribute('aria-selected', 'true')
            expect(child.get_by_role('tabpanel')).to_be_visible()
        expect(lyrics).to_have_value('Edit from the second window')
        main.evaluate('mockRecorder.close()')
        prompt = main.get_by_role('dialog', name='Save changes to')
        expect(prompt).to_be_visible()
        assert not child.is_closed()
        child.wait_for_function("document.querySelector('[data-editor-portal]').inert")
        prompt.get_by_role('button', name='Cancel', exact=True).click()
        child.wait_for_function("!document.querySelector('[data-editor-portal]').inert")
        expect(lyrics).to_have_value('Edit from the second window')
        child.get_by_role('tab', name='Piano roll', exact=True).click()
        key = child.get_by_role('button', name='Audition piano key C4', exact=True)
        key.press('Enter')
        assert main.evaluate('mockRecorder.virtual.slice(-2)') == [[144, 60, 102], [128, 60, 0]]
        child.get_by_role('tab', name='Lyrics', exact=True).click()
        child.get_by_role('button', name='Dock editors').click()
        expect(main.get_by_role('textbox', name='Project lyrics')).to_have_value('Edit from the second window')
        assert child.is_closed()
        assert abs(main.locator('.studio-drawer').bounding_box()['height'] - dock_height) < 2
        child = pop()
        expect(child.get_by_role('textbox', name='Project lyrics')).to_have_value('Edit from the second window')
        child.close()
        expect(main.get_by_role('textbox', name='Project lyrics')).to_have_value('Edit from the second window')
        main.evaluate("() => { window.realOpen = window.open; window.open = () => null; }")
        main.get_by_role('button', name='Pop out editors').click()
        expect(main.get_by_text('The editor window could not open.', exact=False)).to_be_visible()
        expect(main.get_by_role('textbox', name='Project lyrics')).to_have_value('Edit from the second window')
        # Simulate WebView2's deferred WindowProxy: early closed state, then
        # an inaccessible document and an initial blank URL, before the
        # reserved generation's document actually commits.
        main.evaluate("""() => {
          window.blankProbeCount = 0;
          window.allowReservedCommit = false;
          window.open = (...args) => {
            const child = window.realOpen(...args);
            const started = performance.now();
            return new Proxy(child, { get(target, key) {
              const elapsed = performance.now() - started;
              if (key === 'closed' && elapsed < 300) return true;
              if (key === 'location' && !window.allowReservedCommit) {
                if (elapsed >= 650) window.blankProbeCount += 1;
                return { href: 'about:blank' };
              }
              if (key === 'document' && elapsed < 650) throw new DOMException('Deferred binding', 'SecurityError');
              const value = Reflect.get(target, key, target);
              return typeof value === 'function' ? value.bind(target) : value;
            }});
          };
        }""")
        child = pop()
        main.wait_for_function('window.blankProbeCount >= 4')
        assert child.locator('[data-editor-portal]').count() == 0
        assert main.get_by_role('textbox', name='Project lyrics').input_value() == 'Edit from the second window'
        main.evaluate('() => { window.allowReservedCommit = true; }')
        expect(child.get_by_role('textbox', name='Project lyrics')).to_have_value('Edit from the second window')
        child.get_by_role('button', name='Dock editors').click()
        expect(main.get_by_role('textbox', name='Project lyrics')).to_have_value('Edit from the second window')
        main.evaluate("""() => {
          window.open = window.realOpen;
          window.originalInvoke = __TAURI_INTERNALS__.invoke;
          __TAURI_INTERNALS__.invoke = function (cmd, args) {
            if (cmd === 'finish_editor_popup' && args.adopted) return new Promise(() => {});
            return window.originalInvoke.call(this, cmd, args);
          };
        }""")
        failed_child = pop()
        expect(main.get_by_text('native acknowledgement pending', exact=False)).to_be_visible(timeout=8000)
        assert failed_child.is_closed()
        expect(main.get_by_role('textbox', name='Project lyrics')).to_have_value('Edit from the second window')
        main.evaluate('() => { __TAURI_INTERNALS__.invoke = window.originalInvoke; }')
        child = pop()
        child.get_by_role('textbox', name='Project lyrics').press('Control+s')
        naming = main.get_by_role('dialog', name='Name & Save Project')
        naming.get_by_label('Project Name').fill('Across Two Windows')
        naming.get_by_role('button', name='Save Project', exact=True).click()
        main.wait_for_function("mockRecorder.saves.some(s => s.manifest.session.notebook.lyrics === 'Edit from the second window')")
        expect(child.get_by_role('textbox', name='Project lyrics')).to_have_value('Edit from the second window')
        child.get_by_role('textbox', name='Project lyrics').fill('Save my last detached edit')
        main.evaluate('mockRecorder.close()')
        main.get_by_role('dialog', name='Save changes to').get_by_role('button', name='Save and close').click()
        main.wait_for_function("mockRecorder.destroyed === 1 && mockRecorder.saves.at(-1).manifest.session.notebook.lyrics === 'Save my last detached edit'")
        # The mock destroy verifies the real close guard. A real window
        # close also tears down the child on native Destroyed; exercise the
        # renderer's parent pagehide cleanup separately in Chromium.
        with child.expect_event('close'):
            main.evaluate("window.dispatchEvent(new PageTransitionEvent('pagehide'))")
        print('PASS real popup, one DOM/store, live theme, all tabs, MIDI, Re-dock, window close, failure fallback')
        browser.close()
finally:
    server.shutdown()
