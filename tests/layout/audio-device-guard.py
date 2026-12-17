"""Exercise Settings ↔ Record/Stop races in the production renderer.

Run npm run build first. MONOLITH_CHROMIUM is an optional local Chromium path;
Windows CI uses Edge. The controlled desktop bridge never uses real projects.
"""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
import json
import os

from playwright.sync_api import expect, sync_playwright

server = ThreadingHTTPServer(('127.0.0.1', 0), partial(SimpleHTTPRequestHandler, directory='dist'))
Thread(target=server.serve_forever, daemon=True).start()
ipc = Path('tests/layout/recording-ipc.js').read_text() + """
(() => {
  const base = __TAURI_INTERNALS__.invoke.bind(__TAURI_INTERNALS__);
  let inventory = {
    output_devices: ['Out', 'Other out'], input_devices: ['Mic', 'Other mic'],
    active_output: 'Out', selected_output: 'Out', active_input: 'Mic',
    sample_rate: 48000, buffer_size: 256, stream_active: true,
  };
  const m = mockRecorder;
  m.audioChanges = [];
  m.audioStarts = [];
  m.audioStops = [];
  m.genericStops = 0;
  __TAURI_INTERNALS__.invoke = async (cmd, args = {}) => {
    if (cmd === 'get_audio_inventory') {
      const snapshot = structuredClone(inventory);
      if (m.holdInventory) {
        m.holdInventory = false;
        await new Promise(resolve => m.releaseInventory = resolve);
      }
      return snapshot;
    }
    if (cmd === 'start_recording_take') {
      m.audioStarts.push({ ...args, sampleRate: inventory.sample_rate });
      if (m.holdAudioStart) {
        m.holdAudioStart = false;
        await new Promise(resolve => m.releaseAudioStart = resolve);
      }
    }
    if (cmd === 'transport_command' && args.action === 'stop') m.genericStops++;
    if (cmd === 'stop_recording_take') {
      m.audioStops.push(args);
      if (m.pendingStop) {
        m.pendingStop = false;
        return {pending: true};
      }
    }
    if (cmd === 'update_audio_config') {
      m.audioChanges.push(args.config);
      if (m.holdAudioChange) await new Promise(resolve => m.releaseAudioChange = resolve);
      if (m.rejectAudioChange) throw 'Audio device change refused. Try again.';
      inventory = {
        ...inventory, active_output: args.config.output_device, selected_output: args.config.output_device,
        active_input: args.config.input_device, sample_rate: args.config.sample_rate,
        buffer_size: args.config.buffer_size,
      };
      return structuredClone(inventory);
    }
    return base(cmd, args);
  };
})()
"""
lock_text = 'Stop recording and let the take finish before changing Audio Settings.'

with sync_playwright() as playwright:
    chromium = os.environ.get('MONOLITH_CHROMIUM')
    browser = playwright.chromium.launch(executable_path=chromium, args=['--no-sandbox']) if chromium else playwright.chromium.launch(channel='msedge')
    page = browser.new_page(viewport={'width': 1440, 'height': 900}, reduced_motion='reduce')
    page.set_default_timeout(8000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.add_init_script(script=ipc)
    page.goto(f'http://127.0.0.1:{server.server_port}/')
    page.locator('.launch-stage').wait_for(state='detached')
    page.get_by_role('dialog', name='MONOLITH Projects & Templates').get_by_role('button', name='Close modal').click()
    arrange = page.locator('.studio-arrange')
    transport = page.locator('.monolith-shell')

    def command(name):
        page.get_by_role('button', name='Commands', exact=True).click()
        find = page.get_by_role('textbox', name='Search commands')
        find.fill(name)
        find.press('Enter')

    def settings():
        command('Settings')
        dlg = page.get_by_role('dialog', name='Studio Settings', exact=True)
        expect(dlg).to_be_visible()
        return dlg

    def close_settings():
        page.get_by_role('dialog', name='Studio Settings', exact=True).get_by_role('button', name='Close modal').click()

    def record_key(key):
        arrange.focus()
        page.keyboard.press(key)

    def locked(dlg):
        expect(dlg.get_by_role('status')).to_have_text(lock_text)
        for name, choice in [('Sample Rate', '96000'), ('Input Device (Mic / Interface)', 'Other mic'),
                             ('Output Device', 'Other out'), ('Buffer Size (Samples)', '512')]:
            control = dlg.get_by_role('combobox', name=name, exact=True)
            expect(control).to_be_disabled()
            # Also exercise the store's guard when an already-dispatched
            # control event reaches the renderer after recording has started.
            control.evaluate("""(el,value) => {
                el.value = value; el.dispatchEvent(new Event('change', {bubbles: true}));
            }""", choice)
        expect(dlg.get_by_role('checkbox', name='Zero-Latency Direct Input Monitor', exact=True)).to_be_disabled()
        assert page.evaluate('mockRecorder.audioChanges.length') == 0

    command('Prepare vocal recording')
    page.get_by_label('Audio recording count-in').select_option('2')
    page.evaluate('mockRecorder.holdAudioStart = true')
    record_key('r')
    page.wait_for_function("typeof mockRecorder.releaseAudioStart === 'function'")
    dlg = settings()
    locked(dlg)
    assert page.evaluate('mockRecorder.audioStarts[0].countIn && mockRecorder.audioStarts[0].sampleRate === 48000')

    # Monolith stays in its recording transport while counting in and during
    # the actual take. Neither the acknowledgement nor a settings reopen
    # unlocks a device change.
    page.evaluate('mockRecorder.releaseAudioStart()')
    expect(transport).to_have_attribute('data-transport-state', 'recording')
    locked(dlg)
    close_settings()
    dlg = settings()
    locked(dlg)
    close_settings()
    record_key('Space')
    page.wait_for_function("typeof mockRecorder.finish === 'function'")
    expect(transport).to_have_attribute('data-transport-state', 'stopped')
    dlg = settings()
    locked(dlg)  # The sound has stopped, but the take has not committed yet.
    page.evaluate('mockRecorder.finish(true)')
    rate = dlg.get_by_role('combobox', name='Sample Rate', exact=True)
    expect(rate).to_be_enabled()
    expect(rate).to_have_value('48000')
    page.wait_for_function("mockRecorder.session.regions.some(r => r.wav_path === 'audio/rec01.wav' && r.duration_beats > 0)")
    assert page.evaluate('mockRecorder.audioChanges.length') == 0  # No replay after Stop.

    # A late inventory read must not roll back the manually retried change.
    page.evaluate('mockRecorder.holdInventory = true; mockRecorder.holdAudioChange = true')
    dlg.get_by_role('button', name='Refresh Hardware').click()
    page.wait_for_function("typeof mockRecorder.releaseInventory === 'function'")
    rate.select_option('96000')
    page.wait_for_function("typeof mockRecorder.releaseAudioChange === 'function'")
    expect(dlg.get_by_role('status')).to_contain_text('Applying audio device settings')
    expect(rate).to_have_value('48000')
    expect(rate).to_be_disabled()
    close_settings()
    record_key('r')
    expect(page.get_by_text('Wait for Audio Settings to finish, then press Record again.', exact=True)).to_be_visible()
    assert page.evaluate('mockRecorder.audioStarts.length') == 1
    page.evaluate('mockRecorder.holdAudioChange=false; mockRecorder.releaseAudioChange()')
    dlg = settings()
    rate = dlg.get_by_role('combobox', name='Sample Rate', exact=True)
    expect(rate).to_have_value('96000')
    page.evaluate('''async () => {
        mockRecorder.releaseInventory();
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    }''')
    expect(rate).to_have_value('96000')
    assert page.evaluate('mockRecorder.audioChanges.length') == 1

    # Native rejection must not leave an optimistic number or switch later.
    page.evaluate('mockRecorder.rejectAudioChange = true')
    rate.select_option('44100')
    expect(dlg.get_by_role('alert')).to_have_text('Audio device change refused. Try again.')
    expect(rate).to_have_value('96000')
    expect(rate).to_be_enabled()
    page.set_viewport_size({'width': 640, 'height': 480})
    expect(dlg).to_be_visible()
    close_settings()
    # Start with an older, real transport frame. The engine's first
    # admitted frame arrives later and is authoritative even after a retry.
    receipt_file = os.environ.get('MONOLITH_CAPTURE_RECEIPT')
    capture_start = json.loads(Path(receipt_file).read_text())['capture_start_beat'] if receipt_file else 9.5
    page.evaluate('() => mockRecorder.frame(-Infinity, false, 8)')
    page.evaluate('beat => mockRecorder.captureStartBeat = beat', capture_start)
    record_key('r')
    expect(transport).to_have_attribute('data-transport-state', 'recording')
    assert page.evaluate('mockRecorder.audioStarts.length === 2 && mockRecorder.audioStarts[1].sampleRate === 96000')
    assert page.evaluate('mockRecorder.session.regions.some(r => r.wav_path === "audio/rec01.wav")')
    # A stopped device can still have the last PCM block owned by its
    # callback. Keep that specific take pending, rather than sending a
    # generic Stop that could be dropped or land on another take.
    changes = page.evaluate('mockRecorder.audioChanges.length')
    generic_stops = page.evaluate('mockRecorder.genericStops')
    page.evaluate('mockRecorder.pendingStop=true')
    record_key('Space')
    retry = page.get_by_role('button', name='Retry finishing take', exact=True)
    expect(retry).to_be_visible()
    expect(transport).to_have_attribute('data-transport-state', 'stopped')
    assert page.evaluate('mockRecorder.audioStops.map(s=>s.expectedWav)') == ['audio/rec01.wav', 'audio/rec02.wav']
    assert page.evaluate('mockRecorder.genericStops') == generic_stops
    assert page.evaluate('mockRecorder.session.regions.every(r=>r.wav_path!=="audio/rec02.wav")')
    dlg = settings()
    expect(dlg.get_by_role('status')).to_have_text(lock_text)
    expect(dlg.get_by_role('combobox', name='Sample Rate', exact=True)).to_be_disabled()
    close_settings()
    record_key('r')
    assert page.evaluate('mockRecorder.audioStarts.length') == 2
    retry.click()
    page.wait_for_function("typeof mockRecorder.finish === 'function'")
    assert page.evaluate('mockRecorder.audioStops.map(s=>s.expectedWav)') == [
        'audio/rec01.wav', 'audio/rec02.wav', 'audio/rec02.wav',
    ]
    page.evaluate('mockRecorder.finish(true)')
    page.wait_for_function('mockRecorder.session.regions.some(r=>r.wav_path==="audio/rec02.wav")')
    assert page.evaluate('mockRecorder.session.regions.find(r=>r.wav_path==="audio/rec02.wav").start_beat') == capture_start
    expect(retry).to_be_hidden()
    assert page.evaluate('mockRecorder.audioChanges.length') == changes
    arrange.focus()
    page.keyboard.press('Control+z')
    page.wait_for_function('mockRecorder.session.regions.some(r=>r.wav_path==="audio/rec01.wav")')
    assert page.evaluate('mockRecorder.session.regions.every(r=>r.wav_path!=="audio/rec02.wav")')
    assert not errors, errors
    print(f'PASS device exclusion and bounded Stop retry; take anchored at {capture_start} rather than 8; prior take remains on Undo', flush=True)
    browser.close()
server.shutdown()
