"""Production menu smoke: no handler changes, compact and wide layouts."""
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
        for width, height in [(640, 480), (1440, 900)]:
            page = browser.new_page(viewport={'width': width, 'height': height}, reduced_motion='reduce')
            page.set_default_timeout(8000)
            page.add_init_script(path='tests/layout/recording-ipc.js')
            page.add_init_script("localStorage.setItem('monolith.riff-enabled','false')")
            page.goto(f'http://127.0.0.1:{server.server_port}/')
            page.locator('.launch-stage').wait_for(state='detached')
            page.get_by_role('dialog', name='MONOLITH Projects & Templates').get_by_role('button', name='Close modal').click()

            def surface(locator):
                expect(locator).to_be_visible()
                info = locator.evaluate("""el => {
                    const computed = getComputedStyle(el);
                    const probe = document.createElement('div');
                    probe.style.background = 'var(--desk-surface)';
                    document.body.append(probe);
                    const expected = getComputedStyle(probe).backgroundColor;
                    probe.remove();
                    return [computed.backgroundColor, expected, el.getBoundingClientRect().left, el.getBoundingClientRect().right, el.classList.contains('studio-menu-surface')];
                }""")
                assert info[4] and info[0] == info[1] and info[2] >= 0 and info[3] <= width + 1, info

            file = page.get_by_role('button', name='File', exact=True)
            file.press('ArrowDown')
            menu = page.get_by_role('menu', name='File menu')
            surface(menu)
            project = menu.get_by_role('menuitem', name='Project library…')
            expect(project).to_be_focused()
            expect(project.locator('kbd')).to_have_text('Ctrl+O')
            page.keyboard.press('End')
            expect(menu.get_by_role('menuitem').last).to_be_focused()
            page.keyboard.press('Escape')
            expect(menu).to_be_hidden()
            expect(file).to_be_focused()

            page.get_by_role('button', name='Add New Track', exact=True).click()
            add = page.get_by_role('menu', name='Add track type')
            surface(add)
            before = page.locator('[data-testid^="track-row-"]').count()
            add.get_by_role('menuitem', name='MIDI / Instrument').click()
            expect(add).to_be_hidden()
            expect(page.locator('[data-testid^="track-row-"]')).to_have_count(before + 1)

            page.get_by_role('button', name='Command History', exact=True).click()
            history = page.get_by_role('menu', name='Command History')
            surface(history)
            expect(history.locator('[aria-current=true]')).to_have_count(1)
            page.get_by_role('button', name='Command History', exact=True).click()
            expect(history).to_be_hidden()

            header = page.locator('[data-testid^="track-header-"]').first
            header.click(button='right')
            context = page.get_by_role('menu', name='Timeline commands')
            surface(context)
            delete = context.get_by_role('menuitem', name='Delete track', exact=True)
            expect(delete).to_have_attribute('data-tone', 'danger')
            page.keyboard.press('Escape')
            expect(context).to_be_hidden()

            if width == 1440:
                rows = page.locator('[data-reorder-track]')
                drums = page.get_by_test_id('track-header-trk_drums')
                bass = page.get_by_test_id('track-header-trk_808')
                # Both names are in the top half of their rows. Dropping onto
                # the next name should move the track one slot in either direction.
                drums.get_by_text('Studio Drum Kit', exact=True).drag_to(bass.get_by_text('Sub 808 Bass', exact=True))
                expect(rows.first).to_have_attribute('data-reorder-track', 'trk_808')
                expect(context).to_be_hidden()
                drums.get_by_text('Studio Drum Kit', exact=True).drag_to(bass.get_by_text('Sub 808 Bass', exact=True))
                expect(rows.first).to_have_attribute('data-reorder-track', 'trk_drums')
                grip = drums.get_by_role('button', name='Track options for Studio Drum Kit')
                grip.press('Enter')
                expect(context.get_by_role('menuitem', name='Move track up')).to_be_disabled()
                context.get_by_role('menuitem', name='Move track down').click()
                expect(rows.first).to_have_attribute('data-reorder-track', 'trk_808')
                page.keyboard.press('Control+z')
                expect(rows.first).to_have_attribute('data-reorder-track', 'trk_drums')
                grip.click()
                context.get_by_role('menuitem', name='Duplicate track with clips').click()
                expect(rows).to_have_count(before + 2)
                expect(rows.nth(1).locator('[data-region-id]')).to_have_count(2)
                expect(rows.nth(1).get_by_role('button', name='Arm record on Studio Drum Kit Copy')).to_have_attribute('aria-pressed', 'false')
                page.keyboard.press('Control+z')
                expect(rows).to_have_count(before + 1)
                drums.click(button='right')
                context.get_by_role('menuitem', name='Duplicate settings & plug-ins only').click()
                expect(rows).to_have_count(before + 2)
                expect(rows.nth(1).locator('[data-region-id]')).to_have_count(0)
                expect(rows.first.locator('[data-region-id]')).to_have_count(2)
                page.keyboard.press('Control+z')
                expect(rows).to_have_count(before + 1)

            page.keyboard.press('Control+k')
            palette = page.get_by_role('dialog', name='Find a studio command')
            surface(palette)
            search = palette.get_by_role('textbox', name='Search commands')
            expect(search).to_be_focused()
            search.fill('workspace')
            highlighted = palette.locator('[data-highlight=true]')
            previous = highlighted.inner_text()
            page.keyboard.press('ArrowDown')
            assert previous != highlighted.inner_text()
            page.keyboard.press('Escape')
            expect(palette).to_be_hidden()
            page.keyboard.press('Control+k')
            palette.get_by_role('button', name='Close commands').click()
            expect(palette).to_be_hidden()
            print(f'PASS {width}×{height}: File shortcuts/focus, add track, current history, context danger, and command search/navigation')
            page.close()
        browser.close()
finally:
    server.shutdown()
