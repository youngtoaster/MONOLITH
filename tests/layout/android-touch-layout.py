"""Production renderer touch layout, not an Android APK or hardware test.

CSS viewport sizes model ordinary Galaxy portrait, a narrow Fold cover and a
near-square open Fold (Samsung Fold7 cover 21:9, inner 1968:2184), plus rotation.
"""
import os
import re
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

from playwright.sync_api import expect, sync_playwright

server = ThreadingHTTPServer(('127.0.0.1', 0), partial(SimpleHTTPRequestHandler, directory='dist'))
Thread(target=server.serve_forever, daemon=True).start()


def contained(locator, width):
    expect(locator).to_be_visible()
    bounds = locator.bounding_box()
    assert bounds and bounds['x'] >= -1 and bounds['x'] + bounds['width'] <= width + 1, bounds
    return bounds


def studio_checks(page, width, height, compact):
    assert page.evaluate("matchMedia('(pointer: coarse)').matches")
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
    row = contained(page.locator('.studio-transport-row'), width)
    assert row['height'] < height * 0.55, row
    for name in ['File', 'Save Project', 'Toggle Left Inspector', 'Play', 'Record']:
        control = page.get_by_role('button', name=re.compile(r'^File(?: Unsaved changes)?$') if name == 'File' else name, exact=True)
        bounds = contained(control, width)
        assert bounds['height'] >= 43 and bounds['width'] >= 43, (name, bounds)
        assert bounds['y'] >= row['y'] - 1 and bounds['y'] + bounds['height'] <= row['y'] + row['height'] + 1, (name, bounds, row)
    scroll = contained(page.get_by_test_id('tracks-scroll-container'), width)
    header = contained(page.get_by_test_id('tracks-corner-header'), width)
    ruler = page.get_by_test_id('timeline-ruler').bounding_box()
    assert abs(header['width'] - (180 if compact else 244)) <= 1, header
    assert ruler and abs(header['x'] + header['width'] - ruler['x']) <= 1
    assert scroll['width'] - header['width'] >= 105 and scroll['height'] >= min(112, height * 0.28), (scroll, header)
    drawer = contained(page.get_by_role('region', name='Multi-Editor Drawer'), width)
    assert drawer['height'] >= 47 and drawer['y'] + drawer['height'] <= height + 1, drawer


try:
    with sync_playwright() as api:
        executable = os.getenv('MONOLITH_CHROMIUM')
        browser = api.chromium.launch(executable_path=executable) if executable else api.chromium.launch(channel='msedge')
        for name, width, height in [('Galaxy portrait', 412, 861), ('Fold cover', 360, 840)]:
            context = browser.new_context(
                viewport={'width': width, 'height': height}, is_mobile=True,
                has_touch=True, device_scale_factor=3, reduced_motion='reduce',
            )
            page = context.new_page()
            page.set_default_timeout(9000)
            page.add_init_script(path='tests/layout/recording-ipc.js')
            page.add_init_script("localStorage.setItem('monolith.riff-enabled','false')")
            page.goto(f'http://127.0.0.1:{server.server_port}/')
            page.locator('.launch-stage').wait_for(state='detached')
            project_hub = page.get_by_role('dialog', name='MONOLITH Projects & Templates')
            contained(project_hub, width)
            project_hub.get_by_role('button', name='Close modal').tap()
            studio_checks(page, width, height, compact=True)
            ruler = page.get_by_test_id('timeline-ruler').bounding_box()
            page.touchscreen.tap(ruler['x'] + 75, ruler['y'] + ruler['height'] - 6)
            page.wait_for_function('mockRecorder.playhead > 0')
            file = page.get_by_role('button', name='File', exact=True)
            file.tap()
            contained(page.get_by_role('menu', name='File menu'), width)
            file.tap()
            expect(page.get_by_role('menu', name='File menu')).to_be_hidden()
            add = page.get_by_role('button', name='Add New Track', exact=True)
            add.tap()
            track_count = page.locator('[data-testid^="track-row-"]').count()
            add_menu = page.get_by_role('menu', name='Add track type')
            contained(add_menu, width)
            add_menu.get_by_role('menuitem', name='MIDI / Instrument').tap()
            expect(page.locator('[data-testid^="track-row-"]')).to_have_count(track_count + 1)
            expect(add_menu).to_be_hidden()
            print(f'PASS {name} {width}x{height}: project hub, 44px transport, timeline, touch File / Add Track')
            if name == 'Fold cover':
                drawer = page.get_by_role('region', name='Multi-Editor Drawer')
                drawer.get_by_role('tab', name='Lyrics').tap()
                expect(drawer.get_by_role('tab', name='Lyrics')).to_have_attribute('aria-selected', 'true')
                lyrics = drawer.get_by_role('textbox', name='Project lyrics')
                lyrics.fill('A line survives folding and rotation.')
                page.set_viewport_size({'width': 720, 'height': 800})
                page.wait_for_function("document.querySelector('[data-testid=tracks-corner-header]').offsetWidth === 244")
                expect(lyrics).to_have_value('A line survives folding and rotation.')
                expect(drawer.get_by_role('tab', name='Lyrics')).to_have_attribute('aria-selected', 'true')
                drawer.get_by_role('button', name='Collapse Editor Drawer').tap()
                studio_checks(page, 720, 800, compact=False)
                page.set_viewport_size({'width': 844, 'height': 360})
                studio_checks(page, 844, 360, compact=False)
                page.set_viewport_size({'width': 360, 'height': 840})
                page.wait_for_function("document.querySelector('[data-testid=tracks-corner-header]').offsetWidth === 180")
                studio_checks(page, 360, 840, compact=True)
                expect(page.locator('[data-testid^="track-row-"]')).to_have_count(track_count + 1)
                drawer.get_by_role('tab', name='Lyrics').tap()
                expect(lyrics).to_have_value('A line survives folding and rotation.')
                print('PASS Fold inner, landscape, and return to cover in one tab: rulers, track and editor state preserved')
            context.close()
        browser.close()
finally:
    server.shutdown()
