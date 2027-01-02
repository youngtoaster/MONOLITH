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


def studio_checks(page, width, height):
    assert page.evaluate("matchMedia('(pointer: coarse)').matches")
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
    row = contained(page.locator('.studio-transport-row'), width)
    assert row['height'] < height * 0.55, row
    dock = contained(page.locator('.phone-dock'), width)
    assert dock['y'] + dock['height'] <= height + 1
    for name in ['File', 'Save Project', 'Tracks', 'Play', 'Record']:
        control = page.get_by_role('button', name=re.compile(r'^File(?: Unsaved changes)?$') if name == 'File' else name, exact=True)
        bounds = contained(control, width)
        assert bounds['height'] >= 43 and bounds['width'] >= 43, (name, bounds)
        bar = row if name in ('File', 'Save Project') else dock
        assert bounds['y'] >= bar['y'] - 1 and bounds['y'] + bounds['height'] <= bar['y'] + bar['height'] + 1, (name, bounds, bar)
    scroll = contained(page.get_by_test_id('tracks-scroll-container'), width)
    header = contained(page.get_by_test_id('tracks-corner-header'), width)
    ruler = page.get_by_test_id('timeline-ruler').bounding_box()
    grip = contained(page.locator('[data-track-grip]').first, width)
    assert min(grip['width'], grip['height']) >= 43, grip
    assert ruler and abs(header['x'] + header['width'] - ruler['x']) <= 1
    assert scroll['width'] - header['width'] >= 105 and scroll['height'] >= min(112, height * 0.28), (scroll, header)
    page.get_by_role('button', name='More', exact=True).tap()
    target = page.get_by_label('Record on track')
    bars = page.get_by_label('Vocal pre-roll')
    for selector in (target, bars):
        assert contained(selector, width)['height'] >= 43
    target.select_option('trk_vox')
    bars.select_option('2')
    page.get_by_role('button', name='Close sheet').tap()
    page.get_by_role('button', name='More', exact=True).tap()
    expect(target).to_have_value('trk_vox')
    expect(bars).to_have_value('2')
    page.get_by_role('button', name='Close sheet').tap()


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
            studio_checks(page, width, height)
            ruler = page.get_by_test_id('timeline-ruler').bounding_box()
            page.touchscreen.tap(ruler['x'] + 75, ruler['y'] + ruler['height'] - 6)
            page.wait_for_function('mockRecorder.playhead > 0')
            file = page.get_by_role('button', name=re.compile(r'^File(?: Unsaved changes)?$'))
            file.tap()
            contained(page.get_by_role('menu', name='File menu'), width)
            file.tap()
            expect(page.get_by_role('menu', name='File menu')).to_be_hidden()
            add = page.get_by_role('button', name='Add to song', exact=True)
            add.tap()
            track_count = page.locator('[data-testid^="track-row-"]').count()
            add_menu = page.get_by_role('dialog', name='Add to this song')
            contained(add_menu, width)
            add_menu.get_by_role('button', name=re.compile('^MIDI')).tap()
            expect(page.locator('[data-testid^="track-row-"]')).to_have_count(track_count + 1)
            expect(add_menu).to_be_hidden()
            print(f'PASS {name} {width}x{height}: project hub, 44px transport, timeline, touch File / Add Track')
            if name == 'Fold cover':
                page.get_by_role('button', name='More', exact=True).tap()
                page.get_by_role('button', name='Lyrics', exact=True).tap()
                lyrics = page.get_by_role('textbox', name='Project lyrics')
                lyrics.fill('A line survives folding and rotation.')
                page.get_by_role('button', name='Tracks', exact=True).tap()
                for w, h in [(720, 800), (844, 360), (360, 840)]:
                    page.set_viewport_size({'width': w, 'height': h})
                    page.wait_for_function("document.querySelector('.phone-dock').offsetWidth === innerWidth")
                    page.get_by_role('button', name='More', exact=True).tap()
                    expect(page.get_by_label('Record on track')).to_have_value('trk_vox')
                    expect(page.get_by_label('Vocal pre-roll')).to_have_value('2')
                    page.get_by_role('button', name='Close sheet').tap()
                    studio_checks(page, w, h)
                expect(page.locator('[data-testid^="track-row-"]')).to_have_count(track_count + 1)
                page.get_by_role('button', name='More', exact=True).tap()
                page.get_by_role('button', name='Lyrics', exact=True).tap()
                expect(lyrics).to_have_value('A line survives folding and rotation.')
                print('PASS Fold inner, landscape, and return to cover in one tab: rulers, track and editor state preserved')
            context.close()
        browser.close()
finally:
    server.shutdown()
