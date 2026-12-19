"""Exercise the settings UI at compact and desktop sizes, using disposable profiles."""
import os
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import expect, sync_playwright

server = ThreadingHTTPServer(('127.0.0.1', 0), partial(SimpleHTTPRequestHandler, directory='dist'))
Thread(target=server.serve_forever, daemon=True).start()
try:
    with sync_playwright() as api:
        exe = os.getenv('MONOLITH_CHROMIUM')
        browser = api.chromium.launch(executable_path=exe) if exe else api.chromium.launch(channel='msedge')
        for width, height in [(390, 520), (640, 480), (1440, 900)]:
            page = browser.new_page(viewport={'width': width, 'height': height}, reduced_motion='reduce')
            page.add_init_script(Path('tests/layout/recording-ipc.js').read_text(encoding='utf-8') + r'''
(() => {
  const previous = window.__TAURI_INTERNALS__.invoke;
  window.soloPresenceCalls = [];
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'get_discord_daw_presence_capability') return true;
    if (command === 'set_discord_daw_presence') {
      window.soloPresenceCalls.push(args);
      return;
    }
    return previous(command, args);
  };
})();
''')
            page.goto(f'http://127.0.0.1:{server.server_port}/')
            page.locator('.launch-stage').wait_for(state='detached')
            page.get_by_role('dialog', name='MONOLITH Projects & Templates').get_by_role('button', name='Close modal').click()
            page.get_by_role('button', name='File', exact=True).click()
            page.get_by_role('menuitem', name='Studio Settings (Audio, MIDI & Updates)...').click()
            settings = page.get_by_role('dialog', name='Studio Settings', exact=True)
            expect(settings).to_be_focused()
            nav = settings.get_by_role('navigation', name='Settings pages', exact=True)

            def pick(name):
                item = nav.get_by_role('button', name=name, exact=True)
                item.focus()
                item.press('Enter')
                expect(item).to_be_focused()
                expect(item).to_have_attribute('aria-current', 'page')
                section = settings.get_by_role('region', name=name, exact=True)
                expect(section).to_be_visible()
                assert section.evaluate('e => e.scrollWidth <= e.clientWidth + 1')
                bounds = section.bounding_box()
                assert bounds['width'] > 0 and bounds['height'] > 0
                assert bounds['x'] >= 0 and bounds['x'] + bounds['width'] <= width + 1
                return section

            audio = pick('Audio')
            expect(audio.get_by_role('heading', name='Hardware and format')).to_be_visible()
            expect(audio.get_by_role('combobox', name='Output Device', exact=True)).to_be_enabled()
            monitor = audio.get_by_role('checkbox', name='Zero-Latency Direct Input Monitor', exact=True)
            monitor.scroll_into_view_if_needed()
            expect(monitor).to_be_in_viewport()
            if width < 491:
                labels = audio.locator('.studio-preferences-field')
                assert labels.nth(1).bounding_box()['y'] > labels.first.bounding_box()['y']

            midi = pick('MIDI')
            timing = midi.get_by_role('combobox', name='MIDI input quantize')
            timing.select_option('played')
            expect(midi.get_by_text('Keep the timing of your performance.', exact=False)).to_be_visible()
            assert page.evaluate("localStorage.getItem('monolith.midi.inputTiming.v1')") == 'played'
            expect(midi.get_by_role('heading', name='Detected MIDI Controllers', exact=False)).to_be_visible()

            appearance = pick('Appearance')
            presence = appearance.get_by_role('checkbox', name='Discord Rich Presence')
            expect(presence).not_to_be_checked()
            assert page.evaluate('soloPresenceCalls') == []
            presence.check()
            page.wait_for_function('soloPresenceCalls.length === 1')
            assert page.evaluate('soloPresenceCalls') == [{'active': True}]
            assert page.evaluate("localStorage.getItem('monolith.discord.daw-presence.v1')") == 'true'
            presence.uncheck()
            page.wait_for_function('soloPresenceCalls.length === 2')
            assert page.evaluate('soloPresenceCalls') == [{'active': True}, {'active': False}]
            assert page.evaluate("localStorage.getItem('monolith.discord.daw-presence.v1')") == 'false'
            mascot = appearance.get_by_role('checkbox', name='RIFF mascot')
            mascot.check()
            assert page.evaluate("localStorage.getItem('monolith.riff-enabled')") == 'true'
            mascot.uncheck()
            assert page.evaluate("localStorage.getItem('monolith.riff-enabled')") == 'false'
            root = page.locator('html')
            expect(root).to_have_attribute('data-studio-theme', 'studio-black')
            vector = appearance.get_by_role('button', name='Vector', exact=False)
            vector.click()
            expect(vector).to_have_attribute('aria-pressed', 'true')
            expect(root).to_have_attribute('data-studio-theme', 'vector')
            assert page.evaluate("localStorage.getItem('monolith.theme.id')") == 'vector'
            assert root.evaluate("el => getComputedStyle(el).getPropertyValue('--desk-base').trim()") == '#080e18'
            appearance.get_by_role('button', name='Studio Black', exact=False).click()
            expect(root).to_have_attribute('data-studio-theme', 'studio-black')
            expect(vector).to_have_attribute('aria-pressed', 'false')
            graphite = appearance.get_by_role('button', name='Graphite Pro', exact=False)
            graphite.click()
            expect(graphite).to_have_attribute('aria-pressed', 'true')
            dark = appearance.get_by_role('button', name='Dark Mode', exact=True)
            light = appearance.get_by_role('button', name='Light Mode', exact=True)
            light.click()
            expect(light).to_have_attribute('aria-pressed', 'true')
            dark.click()
            expect(dark).to_have_attribute('aria-pressed', 'true')

            updates = pick('Updates')
            update_button = updates.get_by_role('button', name='Check for updates', exact=True)
            expect(update_button).to_be_visible()
            expect(updates.get_by_role('switch', name='Check on startup')).to_be_visible()
            page.keyboard.press('Escape')
            expect(settings).to_have_count(0)
            print(f'PASS Studio Settings {width}×{height}: keyboard categories, scroll bounds, Audio, MIDI, Appearance/RIFF, solo Discord consent and Updates')
            page.close()
        browser.close()
finally:
    server.shutdown()
