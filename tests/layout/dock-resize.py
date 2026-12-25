"""Exercise the actual lower-workspace splitter in the production bundle."""
import os
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from playwright.sync_api import expect, sync_playwright

server = ThreadingHTTPServer(('127.0.0.1', 0), partial(SimpleHTTPRequestHandler, directory='dist'))
Thread(target=server.serve_forever, daemon=True).start()
with sync_playwright() as pw:
    exe = os.getenv('MONOLITH_CHROMIUM')
    browser = pw.chromium.launch(**({'executable_path': exe} if exe else {'channel': 'msedge'}))
    page = browser.new_page(viewport={'width':1440,'height':900})
    page.add_init_script(path='tests/layout/layout-demo.js')
    page.goto(f'http://127.0.0.1:{server.server_port}/')
    page.locator('.launch-stage').wait_for(state='detached')
    hub = page.get_by_role('dialog', name='MONOLITH Projects & Templates')
    if hub.is_visible():
        hub.get_by_role('button',name='Close modal').click()
    tabs = page.get_by_role('tablist',name='Editor views')
    tabs.get_by_role('tab',name='Mixer',exact=True).click()
    dock = page.get_by_role('region',name='Multi-Editor Drawer')
    mixer = page.get_by_test_id('desk-mixer')
    expect(mixer).to_be_visible()
    handle = page.get_by_role('separator',name='Resize bottom editor drawer')
    def size():
        return round(dock.bounding_box()['height'])
    def check_split():
        top = page.locator('.studio-workspace').bounding_box()
        bot = dock.bounding_box()
        assert top['height'] >= 115 and top['y'] + top['height'] <= bot['y'] + 1
        assert bot['y'] + bot['height'] <= page.viewport_size['height']
        assert page.evaluate('document.documentElement.scrollWidth === innerWidth')
    initial = size()
    label = handle.get_by_text('Drag to resize editors', exact=True)
    expect(label).to_be_visible()
    rect = label.bounding_box()
    x, y = rect['x'] + rect['width']/2, rect['y'] + rect['height']/2
    page.mouse.move(x,y); page.mouse.down(); page.mouse.move(x,y-400,steps=10); page.mouse.up()
    assert size() > max(initial + 90,640), (initial,size())
    check_split()
    handle.press('Home')
    assert size() == int(handle.get_attribute('aria-valuemin'))
    handle.press('Shift+ArrowUp')
    saved = size()
    assert saved > 144
    handle.press('Space')
    expect(page.locator('.monolith-shell')).to_have_attribute('data-transport-state','stopped')
    for tab in ('Lyrics','Piano roll','Waveform','Master Rack','Mixer'):
        tabs.get_by_role('tab',name=tab,exact=True).click()
        assert size() == saved
        expect(label).to_be_visible()
        box = label.bounding_box()
        x, y = box['x'] + box['width']/2, box['y'] + box['height']/2
        page.mouse.move(x,y); page.mouse.down(); page.mouse.move(x,y-32,steps=4); page.mouse.up()
        assert size() == saved + 32, tab
        handle.press('ArrowDown')
        handle.press('ArrowDown')
        assert size() == saved, tab
    page.get_by_role('button',name='Expand editor',exact=True).click()
    expect(page.locator('.studio-workspace')).to_be_hidden()
    page.get_by_role('button',name='Restore split view',exact=True).click()
    assert size() == saved
    page.set_viewport_size({'width':640,'height':480})
    handle.press('End')
    expect(handle).to_have_attribute('aria-valuenow',handle.get_attribute('aria-valuemax'))
    check_split()
    scroll = mixer.locator('.overflow-auto').last
    assert scroll.evaluate('(e)=>e.scrollHeight>e.clientHeight && e.scrollWidth>e.clientWidth')
    scroll.evaluate('(e)=>{e.scrollTop=999; e.scrollLeft=999}')
    assert scroll.evaluate('(e)=>e.scrollTop>0 && e.scrollLeft>0')
    tabs.get_by_role('tab',name='Lyrics',exact=True).click()
    expect(page.get_by_role('textbox',name='Project lyrics')).to_be_visible()
    print(f'PASS pointer/keyboard/Mixer scroll/other tabs/expand-restore; desktop default {initial}px; compact dock {size()}px')
    browser.close()
server.shutdown()
