"""Drive production piano-roll gestures and check ordered desktop IPC messages."""
import os
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from playwright.sync_api import sync_playwright


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


server = ThreadingHTTPServer(("127.0.0.1", 0), partial(QuietHandler, directory="dist"))
Thread(target=server.serve_forever, daemon=True).start()
try:
    with sync_playwright() as playwright:
        chromium = os.environ.get("MONOLITH_CHROMIUM") or os.environ.get("MONO_CHROMIUM")
        browser = playwright.chromium.launch(**({"executable_path": chromium} if chromium else {"channel": "msedge"}))
        page = browser.new_page(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
        page.add_init_script("""
          window.midiTrace = [];
          window.addEventListener('DOMContentLoaded', () => {
            const original = __TAURI_INTERNALS__.invoke;
            __TAURI_INTERNALS__.invoke = (cmd, args) => {
              if (['set_midi_routing', 'send_virtual_midi', 'midi_panic', 'transport_command'].includes(cmd))
                midiTrace.push([cmd, structuredClone(args ?? {})]);
              return original(cmd, args);
            };
          });
        """)
        page.add_init_script(path="tests/layout/recording-ipc.js")
        page.goto(f"http://127.0.0.1:{server.server_port}/")
        page.locator(".launch-stage").wait_for(state="detached")
        page.get_by_role("button", name="Close modal").click()
        page.get_by_role("tab", name="Piano roll", exact=True).click()
        page.get_by_label("Select MIDI region").select_option("reg_pad_1")
        grid = page.get_by_test_id("keymatrix-grid")
        page.wait_for_function("""() => [...document.querySelectorAll('[aria-label^="MIDI note "]')]
            .some(n => n.getBoundingClientRect().top > 650)""")
        rows = grid.evaluate("""g => {
          const r = g.getBoundingClientRect(), v = g.parentElement.parentElement.getBoundingClientRect();
          const h = parseFloat(g.querySelector(':scope > div').style.height), rows = [];
          for (let i=0; i<128; i++) {
            const y = r.top + (i+.5)*h, blank = [];
            if (y<v.top+15 || y>v.bottom-10) continue;
            for (let x=v.left+75; x<v.right-40; x+=48) {
              const hit = document.elementFromPoint(x,y);
              if (hit && g.contains(hit) && !hit.closest('[aria-label^="MIDI note "]')) blank.push([x,y]);
            }
            if (blank.length>=5) rows.push([127-i, blank]);
          }
          return rows;
        }""")
        assert len(rows) >= 2
        (pitch, positions), (other, other_positions) = rows[:2]
        key = page.locator(f'button[data-pitch="{pitch}"]')
        route = page.get_by_label("Active MIDI Instrument Track")
        page.clock.install()
        page.clock.pause_at("2050-01-01")

        def take():
            return page.evaluate("mockRecorder.virtual.splice(0)")

        def on(note, velocity):
            return [144, note, velocity]

        def off(note):
            return [128, note, 0]

        # A real mouse preview followed immediately by a keyboard hold.
        page.mouse.click(*positions[0])
        key.focus()
        page.keyboard.down("Enter")
        page.clock.run_for(180)
        assert take() == [on(pitch, 96)]
        page.keyboard.up("Enter")
        assert take() == [off(pitch)]

        # Keep keyboard focus while another input clicks the grid. Real mouse
        # focus loss separately releases keyboard ownership (tested below).
        def click_without_focus(position):
            grid.evaluate("""(g, [clientX, clientY]) => g.dispatchEvent(
                new MouseEvent('click', {bubbles:true, clientX, clientY}))""", position)
        key.focus()
        page.keyboard.down("Enter")
        click_without_focus(positions[2])
        click_without_focus(other_positions[0])
        page.clock.run_for(180)
        assert (events := take()) == [on(pitch, 102), on(other, 96), off(other)], (pitch, other, events)
        page.keyboard.up("Enter")
        assert take() == [off(pitch)]

        # Repeated previews refresh one deadline, without a second Note On.
        page.mouse.click(*positions[4])
        page.clock.run_for(80)
        page.mouse.click(*positions[3])
        page.clock.run_for(65)
        assert take() == [on(pitch, 96)]
        page.clock.run_for(80)
        assert take() == [off(pitch)]

        # Keep a held pitch and another preview while routing to a new track.
        # The native router owns old-route All Notes Off, not a late UI timer.
        key.focus()
        page.keyboard.down("Enter")
        click_without_focus(other_positions[2])
        assert take() == [on(pitch, 102), on(other, 96)]
        old_route = page.evaluate("mockRecorder.midiRoute.active_track_key")
        current = route.input_value()
        other_track = next(v for v in route.locator("option").evaluate_all("o => o.map(x=>x.value)") if v != current)
        route.select_option(other_track)
        new_route = page.evaluate("mockRecorder.midiRoute.active_track_key")
        assert new_route != old_route
        page.keyboard.up("Enter")
        page.mouse.click(*other_positions[4])
        page.clock.run_for(50)
        assert take() == [on(other, 96)]
        page.clock.run_for(100)
        assert take() == [off(other)]

        # Blur releases both kinds once, even when key-up/timer arrives later.
        key.focus()
        page.keyboard.down("Enter")
        click_without_focus(other_positions[1])
        assert take() == [on(pitch, 102), on(other, 96)]
        page.evaluate("window.dispatchEvent(new Event('blur'))")
        assert take() == [off(pitch), off(other)]
        page.keyboard.up("Enter")
        page.clock.run_for(180)
        assert take() == []

        # The same takeover works for a real mouse hold on a piano key.
        click_without_focus(positions[0])
        box = key.bounding_box()
        page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        page.mouse.down()
        page.clock.run_for(180)
        assert take() == [on(pitch, 96)]
        page.mouse.up()
        assert take() == [off(pitch)]

        # Closing the editor releases an ordinary preview and cancels the
        # pending timeout even if the user reopens the roll immediately.
        click_without_focus(other_positions[0])
        page.get_by_role("tab", name="Mixer", exact=True).click()
        assert take() == [on(other, 96), off(other)]
        page.get_by_role("tab", name="Piano roll", exact=True).click()
        page.clock.run_for(180)
        assert take() == []

        # Mouse and keyboard on the same piano key share one note until the
        # last owner releases, even when the key is re-focused by the click.
        key.focus()
        page.keyboard.down("Enter")
        box = key.bounding_box()
        page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        page.mouse.down()
        assert take() == [on(pitch, 102)]
        page.keyboard.up("Enter")
        assert take() == []
        page.mouse.up()
        assert take() == [off(pitch)]

        key.focus()
        page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        page.mouse.down()
        page.keyboard.down("Enter")
        assert take() == [on(pitch, 102)]
        page.mouse.up()
        # Some Chromium/Edge builds move focus off the piano button on
        # pointer release. Real blur already releases keyboard ownership.
        still_focused = key.evaluate("el => document.activeElement === el")
        assert take() == ([] if still_focused else [off(pitch)])
        page.keyboard.up("Enter")
        assert take() == ([off(pitch)] if still_focused else [])

        # Stop must invalidate the old preview immediately, not let its
        # deadline swallow another audition of this pitch on the same route.
        click_without_focus(positions[0])
        assert take() == [on(pitch, 96)]
        page.clock.run_for(35)
        page.get_by_role("button", name="Stop", exact=True).first.click()
        assert take() == [off(pitch)]
        click_without_focus(positions[2])
        assert take() == [on(pitch, 96)]
        page.clock.run_for(110)
        assert take() == []
        page.clock.run_for(35)
        assert take() == [off(pitch)]

        # Play itself and Rewind do not flush live synth voices; Pause does.
        click_without_focus(other_positions[0])
        assert take() == [on(other, 96)]
        page.get_by_role("button", name="Play", exact=True).first.click()
        page.clock.run_for(35)
        assert take() == []
        page.get_by_role("button", name="Rewind to Start", exact=True).click()
        assert take() == []
        page.clock.run_for(35)
        page.get_by_role("button", name="Pause", exact=True).click()
        assert take() == [off(other)]
        assert page.evaluate("""midiTrace.filter(([cmd, a]) =>
            cmd === 'transport_command' && a.action === 'stop').length""") == 2
        click_without_focus(other_positions[2])
        assert take() == [on(other, 96)]
        page.clock.run_for(180)
        assert take() == [off(other)]

        # Persist the actual ordered IPC trace for the native replay probe.
        trace = page.evaluate("midiTrace")
        assert any(c == "set_midi_routing" and a["config"]["active_track_key"] == new_route for c, a in trace)
        if os.environ.get("MONO_MIDI_TRACE"):
            import json
            from pathlib import Path
            Path(os.environ["MONO_MIDI_TRACE"]).write_text(json.dumps(trace))
        print("PASS: preview/hold in both orders, different pitches, refresh, track switch, blur, shared key, Stop/Pause/Rewind and balanced releases")
        browser.close()
finally:
    server.shutdown()
