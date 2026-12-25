"""Drive all MONOLITH factory inserts through the bundled application's mixer.

Run npm run build, then python tests/layout/factory-editors.py. Edge is the
Windows CI default. A Chromium path may be supplied as MONOLITH_CHROMIUM.
Optional MONOLITH_FACTORY_OUT saves representative fixture-only screenshots.
"""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
import os
import re

from playwright.sync_api import expect, sync_playwright

# Stable menu labels + independently asserted factory dashboard designs.
CASES = {
    'Pulse · BPM Counter': ('bpm-counter', 'tap-tempo'),
    'Contour · Vocal Transformer': ('voice-transform', 'voice-contour'),
    'Twin · Stereo Delay': ('twin-delay', 'twin-taps'),
    'Atrium · PlatinumVerb': ('platinum-room', 'atrium-tail'),
    'Level · RComp': ('level-comp', 'level-transfer'),
    'Vox Level · Renaissance Vox': ('vox-level', 'vox-strip'),
    'Latch · Noise Gate': ('noise-gate', 'gate-envelope'),
    'Edge · Distortion': ('distortion', 'hard-clip'),
    'Ember · Overdrive': ('overdrive', 'soft-drive'),
    'Air · Aphex AX': ('air-exciter', 'air-focus'),
    'Mirror · Doubler': ('double-track', 'double-voices'),
    'Rail · Pedalboard': ('pedalboard', 'stomp-chain'),
    'Tick · Klopfgeist': ('click-synth', 'clock-click'),
    'Pulse Tremolo': ('tremolo', 'tremolo-phase'),
    'Grain Crusher': ('bitcrusher', 'grain-staircase'),
    'Sample Offset · Sample Delay': ('sample-delay', 'sample-ruler'),
    'Prism EQ · REQ': ('prism-eq', 'prism-eq'),
    'Orbit Chorus': ('chorus', 'orbit-modulation'),
    'PitchShift · Pitch Shifter': ('pitch-shift', 'transpose-ledger'),
    'Gain': ('gain', 'precision-trim'),
    'Sculpt EQ · Channel EQ': ('sculpt-eq', 'sculpt-eq'),
    'LinearEQ': ('linear-eq', 'linear-eq'),
    'GlueComp · Compressor': ('glue-comp', 'glue-transfer'),
    'MultiBand Comp': ('multiband-comp', 'four-band-split'),
    'Warmth': ('warmth', 'warmth-circuit'),
    'De-Esser': ('de-esser', 'sibilance-target'),
    'Horizon Reverb': ('horizon-reverb', 'horizon-decay'),
    'EchoCraft Delay': ('echocraft-delay', 'echo-clock'),
    'StereoField': ('stereofield', 'band-width'),
    'Clamp Limiter': ('clamp-limiter', 'limiter-targets'),
    'VocalTune · Pitch Correction': ('vocal-tune', 'tune-target-scale'),
}

class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass

server = ThreadingHTTPServer(("127.0.0.1", 0), partial(Quiet, directory="dist"))
Thread(target=server.serve_forever, daemon=True).start()
out = Path(os.environ["MONOLITH_FACTORY_OUT"]) if os.environ.get("MONOLITH_FACTORY_OUT") else None
if out:
    out.mkdir(parents=True, exist_ok=True)
chromium = os.environ.get("MONOLITH_CHROMIUM")

def command(page, label):
    page.get_by_role("button", name="Commands", exact=True).click()
    query = page.get_by_role("textbox", name="Search commands")
    query.fill(label)
    query.press("Enter")

def resize_viewport(page, width, height):
    page.set_viewport_size({"width": width, "height": height})
    # Windows Edge can return from the viewport resize before the next paint
    # applies the new viewport to the fixed editor and its container queries.
    page.wait_for_function(
        "([width, height]) => innerWidth === width && innerHeight === height",
        arg=[width, height],
        timeout=5000,
    )
    token = page.evaluate("""() => {
        const token = (window.factoryResizeToken ?? 0) + 1;
        window.factoryResizeToken = token;
        requestAnimationFrame(() => requestAnimationFrame(() => {
            window.factoryResizePainted = token;
        }));
        return token;
    }""")
    page.wait_for_function("token => window.factoryResizePainted === token",
                           arg=token, polling=20, timeout=5000)

def inspect_viewport(editor, name):
    actual = editor.evaluate("""element => {
        const box = element.getBoundingClientRect();
        return {box: box.toJSON(), width: innerWidth, height: innerHeight,
            clientWidth: document.documentElement.clientWidth,
            clientHeight: document.documentElement.clientHeight,
            dpr: devicePixelRatio};
    }""")
    box = actual["box"]
    assert (box["width"] > 260 and box["top"] >= 0 and box["bottom"] <= actual["height"] + 1
            and box["left"] >= 0 and box["right"] <= actual["width"] + 1), (name, actual)
    scroller = editor.locator(".factory-scroll")
    scroll = scroller.evaluate("""el => ({
        scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
        clientHeight: el.clientHeight, box: el.getBoundingClientRect().toJSON()
    })""")
    assert scroll["scrollWidth"] <= scroll["clientWidth"] + 1, (name, scroll)
    lowest = scroller.locator("button:not(:disabled), input[type=range], select").last
    lowest.scroll_into_view_if_needed()
    assert lowest.evaluate("""element => {
        const viewport = element.closest('.factory-scroll').getBoundingClientRect();
        const box = element.getBoundingClientRect();
        return box.top >= viewport.top - 1 && box.bottom <= viewport.bottom + 1;
    }"""), name
    scroller.evaluate("el => { el.scrollTop = 0; }")

def exercise(editor, page, kind):
    if kind == 'gain':
        gain = editor.get_by_role("slider", name="Gain", exact=True)
        expect(gain).to_have_attribute("aria-valuetext", "0 dB")
        gain.focus()
        expect(gain).to_be_focused()
        gain.press("Shift+ArrowUp")
        expect(gain).to_have_attribute("aria-valuetext", "+0.1 dB")
        expect(editor.get_by_label("Configured gain")).to_contain_text("+0.1")
        gain.press("Control+z")
        expect(gain).to_have_attribute("aria-valuetext", "0 dB")
        gain.press("Control+Shift+z")
        expect(gain).to_have_attribute("aria-valuetext", "+0.1 dB")
        gain.press("Home")
        expect(gain).to_have_attribute("aria-valuetext", "0 dB")
        gain.press("Enter")
        gain.press("Space")
        expect(page.locator("[data-transport-state]")).to_have_attribute("data-transport-state", "stopped")
    elif kind == 'pedalboard':
        drive = editor.get_by_role("button", name="Drive pedal")
        expect(drive).to_have_attribute("aria-pressed", "true")
        drive.click()
        expect(drive).to_be_focused()
        expect(drive).to_have_attribute("aria-pressed", "false")
        expect(editor.locator('[data-factory-display]').get_by_text('Off', exact=True)).to_be_visible()
        drive.press("Space")
        expect(drive).to_have_attribute("aria-pressed", "true")
    elif kind == 'sample-delay':
        right = editor.get_by_role("slider", name="Right", exact=True)
        right.scroll_into_view_if_needed()
        right.press("Shift+ArrowRight")
        expect(right).to_have_attribute("aria-valuetext", "17 smp")
        expect(editor.get_by_text("+17 smp", exact=True)).to_be_visible()
        right.press("Home")
        expect(right).to_have_attribute("aria-valuetext", "16 smp")
    elif kind == 'bpm-counter':
        expect(editor.get_by_label("Estimated track tempo")).to_contain_text("— — —")
        double = editor.get_by_role("button", name="2×", exact=True)
        double.click()
        expect(double).to_have_attribute("aria-pressed", "true")
        editor.get_by_role("button", name="Reset", exact=True).click()
    elif kind == 'sculpt-eq':
        band = editor.get_by_role("button", name="Band 1", exact=True)
        band.click()
        expect(band).to_have_attribute("aria-pressed", "true")
        expect(editor.get_by_label("EQ band filter type")).to_have_value("hp")
        editor.get_by_label("EQ band filter type").select_option("bell")
        expect(editor.get_by_role("group", name="Band 1 controls")).to_be_visible()
    elif kind == 'glue-comp':
        circuit = editor.get_by_role("button", name="FET", exact=True)
        circuit.click()
        expect(circuit).to_have_attribute("aria-pressed", "true")
        expect(editor.locator('[data-factory-display]').get_by_text('FET', exact=True)).to_be_visible()
    elif kind == 'echocraft-delay':
        editor.get_by_label("Delay tempo sync division").select_option("Free")
        free = editor.get_by_role("slider", name="Echo time", exact=True)
        expect(free).to_have_attribute("aria-valuetext", "320 ms")
        free.press("ArrowRight")
        expect(free).to_have_attribute("aria-valuetext", "321 ms")
        expect(editor.locator("[data-factory-display]").get_by_text("321 ms", exact=True)).to_be_visible()
    elif kind == 'clamp-limiter':
        assert "dBTP" not in editor.locator('[data-factory-display]').inner_text()
        expect(editor.locator('[data-factory-display]')).to_contain_text("not measured loudness")
    elif kind == 'linear-eq':
        assert "FIR" not in editor.inner_text()

def exercise_direct(editor, page, kind):
    if kind == 'bpm-counter':
        assert editor.locator('.factory-graphic-lane').count() == 0
        return
    if kind in {'sculpt-eq','linear-eq','prism-eq'}:
        curve = editor.locator('canvas.factory-eq-canvas')
        curve.scroll_into_view_if_needed()
        frequency = editor.get_by_role('slider', name='Freq', exact=True)
        before = frequency.get_attribute('aria-valuenow')
        curve.press('ArrowRight' if before != '20000' else 'ArrowLeft')
        assert frequency.get_attribute('aria-valuenow') != before, kind
        curve.press('Control+z')
        expect(frequency).to_have_attribute('aria-valuenow', before)
        return
    lane = editor.locator('.factory-graphic-lane input').first
    lane.scroll_into_view_if_needed()
    before = lane.input_value()
    if kind == "gain":
        page.wait_for_timeout(850)  # Separate from the prior knob gesture batch.
    lane.press('End' if before != lane.get_attribute('max') else 'Home')
    assert lane.input_value() != before, kind
    lane.press('Control+z')
    expect(lane).to_have_value(before)
    box = lane.bounding_box()
    if kind == 'pedalboard':
        assert lane.evaluate("""input => {
            const r = input.getBoundingClientRect();
            return document.elementFromPoint(r.x + r.width * .36, r.y + r.height / 2) === input;
        }"""), 'The pedalboard drag must reach its control, not a floating prompt.'
    page.mouse.move(box['x'] + box['width']*.36, box['y'] + box['height']/2)
    page.mouse.down()
    page.mouse.move(box['x'] + box['width']*.7, box['y'] + box['height']/2, steps=5)
    page.mouse.up()
    assert lane.input_value() != before, kind
    if kind == 'noise-gate':
        attack = editor.locator('[data-graphic-handle=attackMs]')
        hold = editor.locator('[data-graphic-handle=holdMs]')
        hold.press('Home')
        assert abs(float(attack.get_attribute("cx")) - float(hold.get_attribute("cx"))) < .001
        assert abs(attack.bounding_box()["y"] - hold.bounding_box()["y"]) >= 25
        before = attack.get_attribute("aria-valuenow")
        hold.press('ArrowRight')
        expect(hold).to_have_attribute("aria-valuenow", "1")
        expect(attack).to_have_attribute("aria-valuenow", before)
    if kind == 'pedalboard':
        drive = editor.get_by_role('button', name='Drive stage', exact=True)
        drive.click()
        expect(editor.get_by_role('button',name='Drive pedal',exact=True)).to_have_attribute('aria-pressed','false')
        drive.click()
    if kind == 'vocal-tune':
        correction = editor.get_by_role('slider',name='Correction graphic',exact=True)
        previous = correction.input_value()
        editor.get_by_label('Effect presets').select_option(label='Natural lead')
        expect(correction).to_have_value('75')
        correction.press('Control+z')
        expect(correction).to_have_value(previous)
        note = editor.locator('.factory-patch-matrix button[aria-pressed=false]').first
        note = editor.locator(".factory-patch-matrix button").filter(has_text=re.compile("^" + re.escape(note.inner_text()) + "$"))
        note.click()
        expect(note).to_have_attribute('aria-pressed','true')
    if kind == 'gain':
        knob = editor.get_by_role('slider',name='Gain',exact=True)
        assert float(knob.get_attribute('aria-valuenow')) == float(lane.input_value())
        knob.press('Home')
        expect(lane).to_have_value('0')
    handle = editor.locator('[data-graphic-handle]').first
    if handle.count():
        handle.scroll_into_view_if_needed()
        prior = handle.get_attribute('aria-valuenow')
        handle.press('End' if prior != handle.get_attribute('aria-valuemax') else 'Home')
        assert handle.get_attribute('aria-valuenow') != prior, kind
        if kind in {'multiband-comp','twin-delay','voice-transform','de-esser'}:
            box = handle.bounding_box()
            now = handle.get_attribute('aria-valuenow')
            direction = -1 if now == handle.get_attribute('aria-valuemax') else 1
            x, y = box['x'] + box['width']/2, box['y'] + box['height']/2
            page.mouse.move(x,y)
            page.mouse.down()
            page.mouse.move(x+direction*36,y,steps=5)
            page.mouse.up()
            assert handle.get_attribute('aria-valuenow') != now, kind

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(executable_path=chromium, args=["--no-sandbox"]) if chromium else playwright.chromium.launch(channel="msedge")
    for width, height in [(1440, 900), (640, 480)]:
        page = browser.new_page(viewport={"width":width, "height":height}, reduced_motion="reduce")
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.add_init_script(path="tests/layout/layout-demo.js")
        page.goto(f"http://127.0.0.1:{server.server_port}/")
        page.locator(".studio-arrange").wait_for()
        page.locator(".launch-stage").wait_for(state="detached")
        command(page, "mixer")
        mixer = page.get_by_test_id("desk-mixer")
        mixer.wait_for()
        strip = mixer.locator(".studio-mixer-strip").first
        riff_choice = page.get_by_role('region', name='Enable the MONOLITH mascot')
        for label, (kind, variant) in CASES.items():
            if kind == 'pedalboard':
                expect(riff_choice).to_be_visible()
            opener = strip.get_by_role("button", name=re.compile(r"^Insert plugin into "))
            opener.click()
            search = strip.get_by_role("textbox", name="Filter insert plug-ins")
            search.fill(label)
            strip.get_by_role("button", name=label, exact=True).click()
            editor = page.locator(f'[data-factory-editor][data-effect="{kind}"]')
            editor.wait_for()
            if kind == 'pedalboard':
                expect(riff_choice).to_have_count(0)
            expect(editor.locator("[data-factory-display]")).to_have_attribute("data-factory-display", variant)
            expect(editor.locator(".factory-face-code")).to_contain_text("Monolith DSP")
            expect(editor.get_by_label("Track output peaks", exact=True)).to_be_visible()
            sidechain = editor.get_by_role("combobox", name=re.compile(r"^External sidechain key for "))
            if kind in {"glue-comp", "level-comp", "noise-gate", "vox-level"}:
                expect(sidechain).to_be_visible()
            else:
                expect(sidechain).to_have_count(0)
            inspect_viewport(editor, label)
            if width == 640:
                resize_viewport(page, 390, 480)
                inspect_viewport(editor, label + " at 390")
                resize_viewport(page, width, height)
            exercise(editor, page, kind)
            exercise_direct(editor, page, kind)
            if out and kind in {'sample-delay','vocal-tune','sculpt-eq','pedalboard','twin-delay','clamp-limiter','gain','bpm-counter','glue-comp','horizon-reverb'}:
                editor.locator(".factory-scroll").evaluate("el => { el.scrollTop = 0; }")
                editor.screenshot(path=str(out / f"{kind}-{width}.png"), animations="disabled")
            bypass = editor.get_by_role("button", name=re.compile(r"^Bypass "))
            bypass.click()
            expect(bypass).to_have_attribute("aria-pressed", "true")
            expect(editor.locator(".insert-owner")).to_contain_text("Bypassed")
            bypass.press("Space")
            expect(bypass).to_have_attribute("aria-pressed", "false")
            page.keyboard.press("Escape")
            editor.wait_for(state="detached")
            if kind == 'pedalboard':
                expect(riff_choice).to_be_visible()
        assert not errors, errors
        print(f"PASS {len(CASES)} distinct factory editors at {width}×{height}; compact bounds, keyboard, bypass and close", flush=True)
        page.close()
    browser.close()
