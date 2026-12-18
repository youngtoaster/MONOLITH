"""Check real Import Audio and BPM/Key views with a disposable desktop bridge."""
import os
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from playwright.sync_api import expect, sync_playwright

server = ThreadingHTTPServer(('127.0.0.1', 0), partial(SimpleHTTPRequestHandler, directory='dist'))
Thread(target=server.serve_forever, daemon=True).start()
fixture = Path('tests/layout/recording-ipc.js').read_text()
patch = """
        case 'get_yt_tool_status': return { yt_dlp_found: true, ffmpeg_found: true, bin_dir: 'Studio/bin' };
        case 'fetch_youtube_info':
          mock.queriedURL = args.url;
          return { url: args.url, video_id: 'abcdefghijk', title: 'Example beat', channel: 'Fixture',
            duration_seconds: 125, upload_date: '', format_note: 'AUDIO' };
        case 'find_region_bpm': return {
          detected_bpm: 126, half_time_bpm: 63, double_time_bpm: 252,
          confidence: 0.9, onset_peaks_count: 12, detected_key_root: 'C', detected_key_scale: 'Major',
          key_confidence: 0.8, alt_key_root: 'A', alt_key_scale: 'Minor',
        };
"""
fixture = fixture.replace("        case 'get_yt_tool_status': return { yt_dlp_found: false, ffmpeg_found: false, bin_dir: '' };", patch)
fixture += "\nlocalStorage.setItem('monolith.riff-enabled','false');"
with sync_playwright() as pw:
    exe = os.environ.get('MONOLITH_CHROMIUM')
    browser = pw.chromium.launch(**({'executable_path': exe} if exe else {'channel': 'msedge'}))
    for width, height in ((390, 520), (640, 480), (1440, 900)):
        page = browser.new_page(viewport={'width': width, 'height': height}, reduced_motion='reduce')
        page.add_init_script(fixture)
        page.goto(f'http://127.0.0.1:{server.server_port}/')
        page.locator('.launch-stage').wait_for(state='detached')
        hub = page.get_by_role('dialog', name='MONOLITH Projects & Templates')
        hub.get_by_role('button', name='Close modal').click()
        file_button = page.get_by_role('button', name='File', exact=True)
        file_button.click()
        page.get_by_role('menuitem', name='YT Beat Importer (Online)...').click()
        dialog = page.get_by_role('dialog', name='Import audio')
        sources = dialog.get_by_role('group', name='Audio source')
        local = sources.get_by_role('button', name='Local Audio File (100% Offline)')
        online = sources.get_by_role('button', name='YouTube URL (Online)')
        expect(local).to_have_attribute('aria-pressed', 'true')
        expect(dialog.get_by_role('button', name='Browse Local Audio File...')).to_be_visible()
        online.press('Space')
        expect(online).to_have_attribute('aria-pressed', 'true')
        expect(local).to_have_attribute('aria-pressed', 'false')
        locate = dialog.get_by_label('YouTube Video URL')
        look_up = dialog.get_by_role('button', name='Get Info')
        expect(look_up).to_be_disabled()
        source = 'https://www.youtube.com/watch?v=abcdefghijk'
        locate.fill(source)
        look_up.click()
        expect(dialog.get_by_text('Example beat', exact=True)).to_be_visible()
        assert page.evaluate('mockRecorder.queriedURL') == source
        assert dialog.locator('.studio-audio-flow-scroll').evaluate('e=>e.scrollWidth<=e.clientWidth+1')
        page.keyboard.press('Escape')
        expect(dialog).to_be_hidden()
        page.evaluate("mockRecorder.files = ['Metro.wav']")
        file_button.click()
        page.get_by_role('menuitem', name='Import Audio (WAV/MP3)...').click()
        clip = page.locator('[data-region-id^="reg_imp_"]').first
        clip.click()
        page.get_by_role('button', name='Find BPM & Key').click()
        finder = page.get_by_role('dialog', name='BPM & Key Finder')
        expect(finder.get_by_role('button', name='Detected Primary (1x) 126.0')).to_have_attribute('aria-pressed', 'true')
        half = finder.get_by_role('button', name='Half-Time (0.5x) 63.0')
        alt = finder.get_by_role('button', name='Relative / Alt A Minor')
        half.click()
        alt.click()
        expect(half).to_have_attribute('aria-pressed', 'true')
        expect(alt).to_have_attribute('aria-pressed', 'true')
        assert finder.locator('.studio-audio-flow-scroll').evaluate('e=>e.scrollWidth<=e.clientWidth+1')
        finder.get_by_role('button', name='Cancel').click()
        expect(finder).to_be_hidden()
        print(f'PASS {width}×{height}: import modes, mocked metadata, analysis choices, keyboard and bounds')
        page.close()
    browser.close()
server.shutdown()
