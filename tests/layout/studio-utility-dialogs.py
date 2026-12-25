"""Exercise the actual File menu utility dialogs with disposable desktop IPC."""
import os
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import expect, sync_playwright

mock = Path('tests/layout/recording-ipc.js').read_text().replace(
    '      switch (cmd) {',
    '''      switch (cmd) {
        case 'scan_plugins': return [[
          {id:'fixture-eq',name:'Glass EQ',vendor:'Test Fixture',format:'VST3',category:'EQ',path:'Fixtures/Glass EQ.vst3',sandboxed:true,has_native_gui:false,version:'1'},
          {id:'fixture-delay',name:'Tape Echo',vendor:'Test Fixture',format:'CLAP',category:'Reverb/Delay',path:'Fixtures/Tape Echo.clap',sandboxed:true,has_native_gui:false,version:'1'},
        ], []];
        case 'export_bounce': {
          mock.lastBounce = args.request;
          return {files:['Fixtures/Wide Mix.wav'],integrated_lufs:-14,true_peak_dbtp:-1,output_dir:'Fixtures'};
        }
    ''', 1)

server = ThreadingHTTPServer(('127.0.0.1', 0), partial(SimpleHTTPRequestHandler, directory='dist'))
Thread(target=server.serve_forever, daemon=True).start()
try:
    with sync_playwright() as playwright:
        exe = os.getenv('MONOLITH_CHROMIUM')
        for width, height in [(390, 640), (640, 480), (1440, 900)]:
            # On hosted Edge, closing the only page after a download can
            # terminate the browser. Give each viewport its own process.
            browser = playwright.chromium.launch(**({'executable_path': exe} if exe else {'channel': 'msedge'}))
            page = browser.new_page(viewport={'width': width, 'height': height}, reduced_motion='reduce')
            page.set_default_timeout(7000)
            page.add_init_script("localStorage.setItem('monolith.riff-enabled', 'false');" + mock)
            page.goto(f'http://127.0.0.1:{server.server_port}/')
            page.locator('.launch-stage').wait_for(state='detached')
            page.get_by_role('dialog', name='MONOLITH Projects & Templates').get_by_role('button', name='Close modal').click()

            def open_dialog(menu_item, dialog_title):
                page.get_by_role('button', name='File', exact=True).click()
                page.get_by_role('menuitem', name=menu_item).click()
                dialog = page.get_by_role('dialog', name=dialog_title, exact=True)
                expect(dialog).to_be_visible()
                body = dialog.locator('.studio-tools-body')
                assert body.evaluate('(el) => el.scrollWidth <= el.clientWidth + 1'), (width, dialog_title)
                assert dialog.locator('.studio-dialog').evaluate('el => el.getBoundingClientRect().bottom <= innerHeight')
                return dialog

            bounce = open_dialog('Save song / Export mix...', 'Offline Mixdown and Stems Bounce')
            bounce.get_by_role('button', name='Advanced export').click()
            bounce.get_by_role('button', name='Track Stems').click()
            expect(bounce.get_by_role('button', name='Track Stems')).to_have_attribute('aria-pressed', 'true')
            expect(bounce.get_by_label('16-Bit Dither')).to_be_disabled()
            bounce.get_by_label('Output Format').select_option('wav-16')
            bounce.get_by_label('16-Bit Dither').select_option('tpdf')
            bounce.get_by_label('Render Sample Rate').select_option('96000')
            bounce.get_by_label('Output Directory').fill('Fixtures')
            bounce.get_by_label('File Prefix').fill('Wide Mix')
            expect(bounce.get_by_text('Off preserves the relative levels in your mix.')).to_be_visible()
            bounce.get_by_role('button', name='Start Bounce').click()
            expect(bounce.get_by_text('Bounce Complete (1 file)')).to_be_visible()
            assert page.evaluate('mockRecorder.lastBounce.sample_rate') == 96000
            assert page.evaluate('mockRecorder.lastBounce.dither') == 'Tpdf'
            assert page.evaluate('mockRecorder.lastBounce.base_name') == 'Wide Mix'
            assert page.evaluate('mockRecorder.lastBounce.normalize_loudness') is False
            page.keyboard.press('Escape')
            expect(bounce).to_have_count(0)

            plugins = open_dialog('VST3 / CLAP Plugin Host...', 'System VST3 / CLAP Plugin Scanner')
            expect(plugins.get_by_text('2 of 2 plug-ins')).to_be_visible()
            plugins.get_by_role('button', name='CLAP', exact=True).press('Space')
            expect(plugins.get_by_role('button', name='CLAP', exact=True)).to_have_attribute('aria-pressed', 'true')
            expect(plugins.get_by_text('Tape Echo', exact=True)).to_be_visible()
            expect(plugins.get_by_text('Glass EQ', exact=True)).to_have_count(0)
            plugins.get_by_role('searchbox', name='Search plug-ins').fill('does not match')
            expect(plugins.get_by_text('0 of 2 plug-ins')).to_be_visible()
            plugins.get_by_role('searchbox', name='Search plug-ins').clear()
            expect(plugins.get_by_role('button', name='+ Insert')).to_be_enabled()
            plugins.get_by_text('Scan folders', exact=True).click()
            expect(plugins.get_by_text('System VST3 and CLAP folders')).to_be_visible()
            plugins.get_by_role('button', name='Close modal').click()

            files = open_dialog('Import / Export .mono Manifest...', 'Project files')
            expect(files.get_by_role('heading', name='Active session')).to_be_visible()
            expect(files.get_by_label('Import JSON Manifest')).to_have_attribute('accept', '.json,.mono.json')
            expect(files.get_by_text('JSON backups do not contain audio.', exact=False)).to_be_visible()
            with page.expect_download() as backup:
                files.get_by_role('button', name='Export JSON Backup').click()
            assert backup.value.suggested_filename.endswith('.mono.json')
            # expect_download observes the start; finish writing before cleanup.
            assert backup.value.path().stat().st_size > 0
            files.get_by_role('button', name='Save As...', exact=True).click()
            save = page.get_by_role('dialog', name='Save Project As')
            expect(save).to_be_visible()
            save.get_by_role('button', name='Cancel').click()
            expect(save).to_have_count(0)
            assert page.evaluate('mockRecorder.saves.length') == 0
            browser.close()
            print(f'PASS utility dialogs {width}x{height}: export payload and result, plug-in filters, manifest download and Save As handoff')
finally:
    server.shutdown()
