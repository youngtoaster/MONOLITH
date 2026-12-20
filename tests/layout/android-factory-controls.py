"""Factory effect/synth touch and graph wiring using production Chromium and mock IPC.

This deliberately does not claim Android native DSP or hardware verification.
MONOLITH_FACTORY_TOUCH_CASE can focus troubleshooting on one insert kind.
"""
import ast
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import math
import os
from pathlib import Path
import re
from threading import Thread
from time import sleep

from playwright.sync_api import expect, sync_playwright

desktop = ast.parse(Path("tests/layout/factory-editors.py").read_text(encoding="utf-8"))
CASES = ast.literal_eval(next(
    statement.value for statement in desktop.body
    if isinstance(statement, ast.Assign)
    and any(isinstance(target, ast.Name) and target.id == "CASES" for target in statement.targets)
))
PATCHES = ("sub-808", "glass-keys", "poly-pluck", "studio-kit", "analog-pad")
PROFILES = ("Galaxy 412x861", "Fold cover 360x840", "Fold inner 720x800")

class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


def point(target, fraction=0.5, vertical=0.5):
    target.scroll_into_view_if_needed()
    box = target.bounding_box()
    assert box and box["width"] >= 10 and box["height"] >= 7, box
    x, y = box["x"] + box["width"] * fraction, box["y"] + box["height"] * vertical
    assert target.evaluate("(node, p) => node.contains(document.elementFromPoint(...p))", [x, y]), (
        target.get_attribute("aria-label"), x, y,
    )
    return x, y


def drag(cdp, x, y, dx, dy):
    cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x, "y": y}]})
    for fraction in (0.2, 0.4, 0.6, 0.8, 1):
        cdp.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [
            {"x": x + dx * fraction, "y": y + dy * fraction},
        ]})
        sleep(.02)  # Distinct contact frames (a realistic short finger gesture).
    cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})


def tap(cdp, target):
    x, y = point(target)
    cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x, "y": y}]})
    sleep(.07)
    cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})


def ipc_insert(page, insert_id):
    page.wait_for_function(
        "(id) => mockRecorder.session?.tracks.some(t => t.inserts.some(i => i.id === id))",
        arg=insert_id,
    )
    return page.evaluate(
        "(id) => mockRecorder.session.tracks.flatMap(t => t.inserts).find(i => i.id === id)", insert_id,
    )


def updated_controls(page, insert_id, start):
    page.wait_for_function(
        """([id, before]) => {
          const insert = mockRecorder.session?.tracks.flatMap(t => t.inserts).find(i => i.id === id);
          return insert && JSON.stringify([insert.params, insert.eq_bands]) !== JSON.stringify(before);
        }""", arg=[insert_id, [start["params"], start["eq_bands"]]], timeout=3000,
    )


def exact_param(page, insert_id, key, number):
    page.wait_for_function(
        """([id, key, value]) => {
          const actual = mockRecorder.session?.tracks.flatMap(t => t.inserts).find(i => i.id === id)?.params[key];
          return typeof actual === 'number' && Math.abs(actual - value) < 1e-6;
        }""", arg=[insert_id, key, number], timeout=3000,
    )


def exercise_effect(page, cdp, strip, label, kind, variant, width, height):
    strip.get_by_role("button", name=re.compile(r"^Insert plugin into ")).tap()
    strip.get_by_role("textbox", name="Filter insert plug-ins").fill(label)
    strip.get_by_role("button", name=label, exact=True).tap()
    editor = page.locator(f'[data-factory-editor][data-effect="{kind}"]')
    expect(editor.locator("[data-factory-display]")).to_have_attribute("data-factory-display", variant)
    bounds = editor.bounding_box()
    assert bounds and 0 <= bounds["x"] < bounds["x"] + bounds["width"] <= width + 1, (kind, bounds)
    assert 0 <= bounds["y"] < bounds["y"] + bounds["height"] <= height + 1, (kind, bounds)
    assert editor.locator(".factory-scroll").evaluate("node => node.scrollWidth <= node.clientWidth + 1"), kind
    insert_id = editor.get_attribute("data-insert-id")
    initial = ipc_insert(page, insert_id)
    if kind == "bpm-counter":
        # Estimate multiplier is display-local, not sent to native DSP.
        expect(editor.get_by_label("Estimated track tempo")).to_be_visible()
        double = editor.get_by_role("button", name="2×", exact=True)
        double.tap()
        expect(double).to_have_attribute("aria-pressed", "true")
    elif kind in {"sculpt-eq", "linear-eq", "prism-eq"}:
        graph = editor.locator("canvas.factory-eq-canvas")
        graph.scroll_into_view_if_needed()
        eq = initial["eq_bands"]
        band = next(b for b in eq if b["enabled"] and b["type"] == "bell")
        scale = initial["params"].get("scaleDb", 6 if kind == "linear-eq" else 18)
        x, y = point(graph, math.log(band["freq"] / 20) / math.log(1000), 0.5 - band["gain"] / scale * 0.44)
        dx = 29 if band["freq"] < 6000 else -29
        drag(cdp, x, y, dx, -19)
        page.wait_for_function("""([id, band]) =>
           mockRecorder.session?.tracks.flatMap(t => t.inserts).find(i => i.id === id)
             ?.eq_bands.some(b => b.id === band.id && b.freq !== band.freq && b.gain !== band.gain)
        """, arg=[insert_id, band], timeout=3000)
    else:
        lane_group = editor.locator(".factory-graphic-lane").first
        lane = lane_group.locator("input")
        lane_key = lane_group.get_attribute("data-graphic-key")
        before = float(lane.input_value())
        minimum, maximum = float(lane.get_attribute("min")), float(lane.get_attribute("max"))
        portion = 0.78 if (before - minimum) / (maximum - minimum) < 0.5 else 0.22
        x, y = point(lane, portion)
        page.touchscreen.tap(x, y)
        after = float(lane.input_value())
        assert after != before, (kind, "touch range did not move", after)
        exact_param(page, insert_id, lane_key, after)
        handle = editor.locator("[data-graphic-handle]").first
        if handle.count():
            before = float(handle.get_attribute("aria-valuenow"))
            minimum, maximum = float(handle.get_attribute("aria-valuemin")), float(handle.get_attribute("aria-valuemax"))
            x, y = point(handle)
            # Plot positions are calibrated SVG coordinates, not knob values.
            # Use a short positive x drag or its opposite, then vertical if the handle maps y.
            directions = (20, -20) if (before - minimum) / (maximum - minimum) < .7 else (-20, 20)
            for swing_x, swing_y in [(directions[0], 0), (directions[1], 0), (0, 16), (0, -16)]:
                drag(cdp, x, y, swing_x, swing_y)
                after = float(handle.get_attribute("aria-valuenow"))
                if after != before:
                    exact_param(page, insert_id, handle.get_attribute("data-graphic-handle"), after)
                    break
            else:
                raise AssertionError((kind, "plot handle does not accept touch at its rendered position"))

    dial = editor.locator("button.studio-dial").first
    if dial.count():
        before = float(dial.get_attribute("aria-valuenow"))
        minimum, maximum = float(dial.get_attribute("aria-valuemin")), float(dial.get_attribute("aria-valuemax"))
        parameters = ipc_insert(page, insert_id)
        hit = dial.bounding_box()
        assert hit and hit["width"] >= 43 and hit["height"] >= 43, (kind, hit)
        x, y = point(dial)
        drag(cdp, x, y, 0, -28 if (before - minimum) / (maximum - minimum) < .65 else 28)
        assert float(dial.get_attribute("aria-valuenow")) != before, (kind, "dial touch drag did not move")
        updated_controls(page, insert_id, parameters)

    bypass = editor.get_by_role("button", name=re.compile(r"^Bypass "))
    hit = bypass.bounding_box()
    assert hit and hit["width"] >= 43 and hit["height"] >= 43, (kind, hit)
    # Separate the hardware-emulated drag sequence from a fresh finger tap.
    # Chromium's touch recognizer suppresses synthetic click during a gesture.
    page.wait_for_timeout(300)
    tap(cdp, bypass)
    expect(bypass).to_have_attribute("aria-pressed", "true")
    page.wait_for_function("""id => mockRecorder.session?.tracks.flatMap(t => t.inserts)
      .some(i => i.id === id && i.bypass)""", arg=insert_id)
    tap(cdp, bypass)
    expect(bypass).to_have_attribute("aria-pressed", "false")
    page.wait_for_function("""id => mockRecorder.session?.tracks.flatMap(t => t.inserts)
      .some(i => i.id === id && !i.bypass)""", arg=insert_id)
    tap(cdp, editor.get_by_role("button", name=re.compile(r"^Close ")))
    expect(editor).to_have_count(0)
    print(f"  PASS {kind}: touch controls and exact native-graph boundary", flush=True)


def exercise_synths(page):
    page.get_by_role("tab", name="Piano roll", exact=True).tap()
    page.get_by_label("Select MIDI region").select_option("reg_pad_1")
    patch_picker = page.get_by_label("Instrument Synth Patch")
    expect(patch_picker).to_be_visible()
    assert set(patch_picker.locator("option").evaluate_all("os => os.map(o => o.value)")) == set(PATCHES)
    key = page.get_by_role("button", name=re.compile(r"^Audition piano key ")).first
    for patch in PATCHES:
        patch_picker.select_option(patch)
        page.wait_for_function(
            "patch => mockRecorder.session?.tracks.some(t => t.id === 'trk_pad' && t.kind === 'midi' && t.synth_patch === patch)",
            arg=patch,
        )
        page.evaluate("mockRecorder.virtual.length = 0")
        key.tap()
        page.wait_for_function("""mockRecorder.virtual.some((note, i, all) =>
          (note[0] & 0xf0) === 0x90 && note[2] > 0 &&
          all.slice(i + 1).some(off => (off[0] & 0xf0) === 0x80 && off[1] === note[1]))""", timeout=4000)
    print(f"  PASS {len(PATCHES)} synth graph patches + touch audition note-on/off", flush=True)


server = ThreadingHTTPServer(("127.0.0.1", 0), partial(Quiet, directory="dist"))
Thread(target=server.serve_forever, daemon=True).start()
try:
    with sync_playwright() as api:
        chromium = os.getenv("MONOLITH_CHROMIUM")
        browser = api.chromium.launch(executable_path=chromium) if chromium else api.chromium.launch(channel="msedge")
        requested_case = os.getenv("MONOLITH_FACTORY_TOUCH_CASE")
        profile_filter = os.getenv("MONOLITH_FACTORY_TOUCH_PROFILE")
        for profile in PROFILES:
            family, dims = profile.rsplit(" ", 1)
            if profile_filter and profile_filter != dims:
                continue
            width, height = map(int, dims.split("x"))
            context = browser.new_context(viewport={"width": width, "height": height},
                has_touch=True, is_mobile=True, device_scale_factor=3, reduced_motion="reduce")
            page = context.new_page()
            cdp = context.new_cdp_session(page)
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.set_default_timeout(7500)
            page.add_init_script(path="tests/layout/recording-ipc.js")
            page.add_init_script("localStorage.setItem('monolith.riff-enabled','false')")
            page.goto(f"http://127.0.0.1:{server.server_port}/")
            page.locator(".launch-stage").wait_for(state="detached")
            assert page.evaluate("matchMedia('(pointer: coarse)').matches")
            page.get_by_role("dialog", name="MONOLITH Projects & Templates").get_by_role("button", name="Close modal").tap()
            page.get_by_role("tab", name="Mixer", exact=True).tap()
            strip = page.get_by_test_id("desk-mixer").locator(".studio-mixer-strip").first
            print(f"Testing {family} {dims}", flush=True)
            for label, (kind, variant) in CASES.items():
                if not requested_case or kind == requested_case:
                    exercise_effect(page, cdp, strip, label, kind, variant, width, height)
            if not requested_case:
                exercise_synths(page)
            assert not errors, errors
            context.close()
        browser.close()
finally:
    server.shutdown()
