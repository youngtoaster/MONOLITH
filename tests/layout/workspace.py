"""Check workspace bounds and inspector interaction using the bundled frontend."""
import json
import os
from pathlib import Path
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from playwright.sync_api import sync_playwright

server = ThreadingHTTPServer(("127.0.0.1", 0), partial(SimpleHTTPRequestHandler, directory="dist"))
Thread(target=server.serve_forever, daemon=True).start()
with sync_playwright() as playwright:
    chromium = os.environ.get("MONOLITH_CHROMIUM")
    browser = playwright.chromium.launch(executable_path=chromium, args=["--no-sandbox"]) if chromium else playwright.chromium.launch(channel="msedge")
    for motion, width in [("no-preference", 1280), ("reduce", 390)]:
        splash = browser.new_page(viewport={"width": width, "height": 720}, reduced_motion=motion)
        splash.clock.install()
        splash.clock.pause_at("2030-01-01T00:00:00")
        splash.add_init_script(path="tests/layout/layout-demo.js")
        splash.goto(f"http://127.0.0.1:{server.server_port}/")
        desk = splash.locator(".launch-backdrop")
        desk.evaluate("img => img.decode()")
        assert desk.evaluate("""img => {
            const box = img.getBoundingClientRect()
            return img.naturalWidth === 2048 && img.naturalHeight === 877
                && box.width > innerWidth && box.height <= innerHeight + 1
                && Math.abs(box.x + box.width / 2 - innerWidth / 2) < 1
                && Math.abs(box.width / box.height - 2048 / 877) < .01
        }""")
        artwork = splash.locator(".launch-desk")
        artwork.evaluate("el => Promise.all([...el.querySelectorAll('img')].map(img => img.decode()))")
        assert artwork.locator("img").count() == 4
        assert artwork.get_by_role("progressbar").is_visible()
        disc = artwork.locator(".launch-disc")
        sleeve = artwork.locator(".launch-sleeve")
        if motion == "reduce":
            assert artwork.evaluate("el => el.getAnimations({subtree:true}).length") == 0
        else:
            def seek(ms):
                artwork.evaluate("""(el, time) => {
                    for (const animation of el.getAnimations({subtree:true})) {
                        animation.pause()
                        animation.currentTime = time
                    }
                }""", ms)
            seek(0)
            assert disc.bounding_box()["x"] < sleeve.bounding_box()["x"] + 50
            seek(1400)
            transforms = "el => [...el.children].map(img => getComputedStyle(img).transform)"
            first = disc.evaluate(transforms)
            seek(2200)
            second = disc.evaluate(transforms)
            assert len(first) == 2 and all(a != b for a, b in zip(first, second))
            assert first[0] != first[1]
        box = disc.bounding_box()
        jacket = sleeve.bounding_box()
        assert jacket["x"] < box["x"] < jacket["x"] + jacket["width"]
        assert box["x"] + box["width"] < width
        assert box["y"] + box["height"] < artwork.get_by_role("progressbar").bounding_box()["y"]
        splash.set_viewport_size({"width": 2560, "height": 1080})
        assert desk.evaluate("""img => {
            const box = img.getBoundingClientRect()
            return box.left >= -1 && box.right <= innerWidth + 1 && Math.abs(box.height - innerHeight) < 1
        }""")
        splash.clock.resume()
        splash.locator(".launch-stage").wait_for(state="detached")
        splash.close()
    for width, height in [(640, 480), (1024, 768), (1440, 900), (2560, 1440)]:
        page = browser.new_page(viewport={"width": width, "height": height})
        page.add_init_script(path="tests/layout/layout-demo.js")
        page.goto(f"http://127.0.0.1:{server.server_port}/")
        arrange = page.locator(".studio-arrange")
        arrange.wait_for()
        box = arrange.bounding_box()
        assert box["width"] > width * .45 and box["height"] > 85, (width, height, box)
        assert page.evaluate("document.documentElement.scrollWidth") == width
        page.get_by_role("button", name="File", exact=True).click()
        file_menu = page.get_by_role("menu", name="File menu")
        file_menu.wait_for()
        rows = file_menu.get_by_role("menuitem")
        assert rows.evaluate_all("""rows => {
            const rect = element => element.getBoundingClientRect();
            return rows.length > 0
                && new Set(rows.map(row => rect(row.children[1]).left)).size === 1
                && new Set(rows.map(row => rect(row.children[0]).left + rect(row.children[0]).width / 2)).size === 1
                && new Set(rows.filter(row => row.children[2]).map(row => rect(row.children[2]).right)).size === 1;
        }""")
        fl_icon = file_menu.get_by_role("menuitem", name="Import FL Studio project…").locator("img")
        fl_icon.evaluate("image => image.decode()")
        assert fl_icon.evaluate("image => image.naturalWidth < image.naturalHeight")
        page.keyboard.press("Escape")
        file_menu.wait_for(state="hidden")
        page.get_by_role("button", name="Add New Track").click()
        page.get_by_role("menuitem", name="Import audio file…").click(trial=True)
        page.get_by_role("button", name="Add New Track").click()
        assert page.get_by_role("button", name="Save Project", exact=True).count() == 1
        assert page.get_by_role("button", name="Save Project As", exact=True).count() == 0
        if width == 1440:
            count_in = page.get_by_label("Audio recording count-in")
            count_in.click()
            assert count_in.evaluate("el => el === document.activeElement")
            count_in.press("Escape")
            count_in.select_option("2")
            assert count_in.input_value() == "2"
            # Keyboard activation belongs to the focused control. The default
            # armed MIDI track lets us test Record without microphone hardware.
            transport = page.locator(".monolith-shell")
            count_in.press("Space")
            page.keyboard.press("Escape")
            assert transport.get_attribute("data-transport-state") == "stopped"
            cycle_button = page.get_by_role("button", name="Loop Cycle", exact=True)
            original_cycle = cycle_button.get_attribute("aria-pressed")
            cycle_button.press("Space")
            assert cycle_button.get_attribute("aria-pressed") != original_cycle
            cycle_button.press("Enter")
            assert cycle_button.get_attribute("aria-pressed") == original_cycle
            arrange.focus()
            page.keyboard.press("Alt+r")
            assert transport.get_attribute("data-transport-state") == "stopped"
            page.keyboard.down("r")
            assert transport.get_attribute("data-transport-state") == "recording"
            page.keyboard.down("r")  # OS auto-repeat must not split the take.
            page.keyboard.up("r")
            assert transport.get_attribute("data-transport-state") == "recording"
            page.keyboard.press("Space")
            assert transport.get_attribute("data-transport-state") == "stopped"
            page.keyboard.press("Control+Shift+s")
            save_as = page.get_by_role("dialog", name="Save Project As")
            project_name = save_as.get_by_label("Project Name")
            project_name.fill("Keep my mix")
            page.keyboard.press("Control+s")
            assert project_name.input_value() == "Keep my mix"
            cancel = save_as.get_by_role("button", name="Cancel", exact=True)
            cancel.press("r")
            assert transport.get_attribute("data-transport-state") == "stopped"
            cancel.press("Space")
            save_as.wait_for(state="hidden")
            assert transport.get_attribute("data-transport-state") == "stopped"
            header = arrange.locator('[data-testid^="track-header-"]').first
            volume = header.get_by_role("slider", name="Track volume", exact=False)
            volume.press("Home")
            volume.press("ArrowRight")
            assert volume.input_value() == "-71.9"
            header.get_by_role("button", name="Delete track", exact=False).click()
            confirm = page.get_by_role("dialog", name="Delete track?")
            confirm.get_by_role("button", name="Cancel").press("Space")
            confirm.wait_for(state="hidden")
            assert transport.get_attribute("data-transport-state") == "stopped"
            assert header.is_visible()
            cycle = arrange.get_by_test_id("loop-cycle-bar")
            cycle_box = cycle.bounding_box()
            x, y = cycle_box["x"] + 15, cycle_box["y"] + 5
            page.mouse.move(x, y)
            page.mouse.down()
            page.mouse.move(x + 85, y, steps=5)
            page.mouse.up()
            assert cycle.bounding_box()["x"] > cycle_box["x"]
            assert page.get_by_role("button", name="Loop Cycle", exact=True).get_attribute("aria-pressed") == "true"
        if width in (640, 1440):
            # Selecting an audio clip exposes its editing actions.
            lane = arrange.get_by_role("button", name="Import audio stem on", exact=False).first.locator("..")
            lane.dispatch_event("dblclick", {"clientX": lane.bounding_box()["x"] + 20})
            audio_clip = arrange.locator('[data-region-id^="reg_audio_"]')
            audio_clip.click()
            toolbar = arrange.locator(".arrange-toolbar")
            toolbar.get_by_role("button", name="Find BPM & Key").wait_for()
            assert toolbar.evaluate("""bar => {
                const actions = bar.querySelector('[aria-label="Track and clip actions"]').getBoundingClientRect();
                const view = bar.querySelector('[aria-label="Timeline view controls"]').getBoundingClientRect();
                return bar.scrollWidth <= bar.clientWidth + 1
                    && actions.right <= view.left + 1 && Math.abs(actions.y + actions.height/2 - view.y - view.height/2) < 2;
            }""")
            follow = toolbar.get_by_role("button", name="Follow playhead")
            pressed = follow.get_attribute("aria-pressed")
            follow.click()
            assert follow.get_attribute("aria-pressed") != pressed
            follow.click()
            toolbar.get_by_role("button", name="Fit selection").click()
            toolbar.get_by_role("button", name="Fit song").click()
            reset_zoom = toolbar.get_by_role("button", name="Reset timeline zoom to 100%")
            if reset_zoom.is_enabled():
                reset_zoom.click()
            audio_clip.click()
            page.keyboard.press("Delete")
            audio_clip.wait_for(state="detached")
        if width == 640:
            assert page.get_by_role("button", name="Expand Editor Drawer", exact=True).is_visible()
            toolbar = arrange.locator(":scope > .studio-panel-bar")
            assert toolbar.evaluate("bar => bar.scrollWidth <= bar.clientWidth + 1")
            page.get_by_role("button", name="Expand inspector", exact=True).click(timeout=30000)
            assert page.get_by_test_id("inspector-panel").is_visible()
            page.get_by_role("button", name="Collapse inspector", exact=True).click()
        assert page.get_by_role("navigation", name="Studio navigation").count() == 0
        def run_command(label):
            page.get_by_role("button", name="Commands", exact=True).click()
            query = page.get_by_role("textbox", name="Search commands")
            query.fill(label)
            query.press("Enter")
        run_command("Session map")
        session_map = page.get_by_role("dialog", name="Session map", exact=True)
        search = session_map.get_by_role("searchbox")
        search.fill("no_such_track_or_clip")
        assert session_map.get_by_text("No matching tracks, clips or sections.").is_visible()
        search.fill("")
        page.keyboard.press("Control+k")
        assert not page.get_by_role("dialog", name="Find a studio command").is_visible()
        session_map.get_by_role("button", name="Close session map").click()
        page.get_by_role("button", name="Commands", exact=True).click()
        query = page.get_by_role("textbox", name="Search commands")
        query.fill("mixer")
        query.press("Enter")
        mixer = page.get_by_test_id("desk-mixer")
        assert mixer.is_visible()
        channel_search = mixer.get_by_role("searchbox", name="Find mixer channels")
        channel_search.fill("no_such_channel")
        assert mixer.get_by_text("No matching channels").is_visible()
        channel_search.fill("")
        if width == 1440:
            assert page.locator("html").get_attribute("data-studio-theme") == "studio-black"
            first_strip = mixer.locator(".studio-mixer-strip").first
            assert first_strip.locator(".channel-name").inner_text().strip()
            slot = mixer.locator("button[aria-label^='Toggle bypass ']").first
            effect = slot.get_attribute("aria-label").removeprefix("Toggle bypass ")
            slot.locator("..").get_by_role("button", name=effect, exact=True).click()
            editor = page.get_by_role("dialog", name=effect + " plugin editor")
            title = editor.locator("[data-plugin-titlebar]").get_by_text(effect, exact=True)
            rect = title.bounding_box()
            before = editor.bounding_box()
            page.mouse.move(rect["x"] + 3, rect["y"] + 4)
            page.mouse.down()
            page.mouse.move(rect["x"] - 150, rect["y"] + 90, steps=6)
            page.mouse.up()
            after = editor.bounding_box()
            assert after["x"] < before["x"] - 100 and after["y"] > before["y"] + 60
            editor.get_by_role("button", name="Close " + effect).click()
            first_strip.get_by_role("button", name="Insert plugin into").click()
            picker = first_strip.get_by_placeholder("Filter...")
            picker.fill("EQ")
            picker.press("Escape")
            assert not picker.is_visible()
            run_command("Settings")
            appearance = page.get_by_role("dialog", name="Studio Settings")
            assert appearance.get_by_role("heading", name="Audio", exact=True).is_visible()
            appearance.screenshot(path="monolith-settings.png")
            for section in ("MIDI", "Updates", "Appearance"):
                appearance.get_by_role("navigation").get_by_role("button", name=section, exact=True).click()
                assert appearance.get_by_role("heading", name=section, exact=True).is_visible()
                if section == "MIDI":
                    timing = appearance.get_by_role("combobox", name="MIDI input quantize")
                    assert timing.input_value() == "1/16"
                    timing.select_option("played")
                    assert appearance.get_by_text("Keep the timing of your performance.", exact=False).is_visible()
                    assert page.evaluate("localStorage.getItem('monolith.midi.inputTiming.v1')") == "played"
                    timing.select_option("1/16")
                if section == "Updates":
                    assert appearance.get_by_role("switch", name="Check on startup").is_visible()
                    assert appearance.get_by_role("button", name="Check for updates").is_visible()
                    assert appearance.get_by_role("heading", name="What’s new in v", exact=False).is_visible()
                    appearance.locator(".studio-dialog").screenshot(path="monolith-updates.png")
            appearance.get_by_role("button", name="Graphite Pro").click()
            assert page.locator("html").get_attribute("data-studio-theme") == "graphite-mono"
            appearance.get_by_role("button", name="Studio Black").click()
            assert page.evaluate("localStorage.getItem('monolith.theme.id')") == "studio-black"
            page.keyboard.press("Escape")
            appearance.wait_for(state="hidden")
        if width == 640:
            assert mixer.locator(":scope > :last-child").evaluate("body => body.scrollHeight > body.clientHeight")
        page.get_by_role("button", name="Expand editor", exact=True).click()
        assert not arrange.is_visible()
        page.get_by_role("button", name="Restore split view").click()
        assert arrange.is_visible()
        if width == 1440:
            header = arrange.locator('[data-testid^="track-header-"]').first
            header.click(button="right")
            assert arrange.get_by_role("menuitem", name="Rename track").is_visible()
            run_command("Prepare vocal recording")
            assert not arrange.get_by_role("menu").count()
            assert not page.get_by_test_id("multiplayer-status-btn").count()
            run_command("Sections")
            book = page.get_by_role("dialog", name="Song sections")
            book.get_by_role("textbox", name="Name").fill("Chorus")
            book.get_by_role("button", name="Capture").click()
            book.get_by_role("button", name="Cycle", exact=True).click()
            assert arrange.get_by_title("Jump to Chorus").is_visible()
            run_command("Mix versions")
            mixes = page.get_by_role("dialog", name="Mix versions")
            mixes.get_by_role("textbox", name="Name").fill("Balance A")
            mixes.get_by_role("button", name="Capture").click()
            mixes.get_by_role("button", name="Recall").click()
            mixes.get_by_role("button", name="Close", exact=True).click()
            page.screenshot(path="monolith-studio.png")
            assert not page.get_by_test_id("inspector-beat-info").count()
            lyrics_tab = page.get_by_role("tab", name="Lyrics", exact=True)
            lyrics_tab.click()
            lyrics = page.get_by_role("textbox", name="Project lyrics")
            assert lyrics_tab.evaluate("tab => tab !== document.activeElement")
            transport = page.locator(".monolith-shell")
            page.keyboard.press("Space")
            assert transport.get_attribute("data-transport-state") == "playing"
            page.keyboard.press("Space")
            assert transport.get_attribute("data-transport-state") == "stopped"
            lyrics.fill("Verse")
            lyrics.press("End")
            lyrics.press("Space")
            assert lyrics.input_value() == "Verse "
            assert transport.get_attribute("data-transport-state") == "stopped"
            lyrics.fill("Verse one\nChorus")
            page.get_by_role("button", name="Collapse Editor Drawer").click()
            lyrics_tab.click()
            assert lyrics.input_value() == "Verse one\nChorus"
            page.get_by_role("button", name="Collapse Editor Drawer").click()
            clips = arrange.locator("[data-region-id]")
            original = clips.count()
            assert original > 1
            clips.first.click()
            page.keyboard.press("Control+a")
            page.keyboard.press("Backspace")
            assert clips.count() == 0
            page.keyboard.press("Control+z")
            assert clips.count() == original
            clips.first.click(button="right")
            arrange.get_by_role("menuitem", name="Select all clips").click()
            page.keyboard.press("Control+c")
            page.keyboard.press("Control+v")
            assert clips.count() == original * 2
            page.keyboard.press("Delete")
            assert clips.count() == original
        run_command("Plug-ins")
        page.get_by_role("dialog", name="System VST3 / CLAP Plugin Scanner").wait_for()
        page.keyboard.press("Escape")
        if width == 1440:
            header = arrange.locator('[data-testid^="track-header-"]').first
            header.click(button="right")
            assert arrange.get_by_role("menuitem", name="Rename track").is_visible()
            run_command("Prepare vocal recording")
            assert not arrange.get_by_role("menu").count()
            assert not page.get_by_test_id("multiplayer-status-btn").count()
            run_command("Prepare vocal recording")
            assert page.get_by_test_id("inspector-panel").is_visible()
            page.get_by_role("button", name="Track presets…").click()
            presets = page.get_by_role("dialog", name="Track presets")
            presets.get_by_label("Track preset name").fill("Vocal test chain")
            presets.get_by_role("button", name="Save new preset").click()
            presets.get_by_text("Saved for use in any project.").wait_for()
            presets.get_by_role("button", name="Close").click()
            run_command("Prepare vocal recording")
            page.get_by_role("button", name="Track presets…").click()
            presets.get_by_label("Saved track presets").select_option(label="Vocal test chain")
            presets.get_by_role("button", name="Apply to Vocal", exact=False).click()
            presets.get_by_text("Applied to Vocal", exact=False).wait_for()
            presets.get_by_role("button", name="Close").click()
            page.get_by_role("button", name="Commands", exact=True).click()
            query.fill("open master rack")
            query.press("Enter")
            rack = page.get_by_test_id("master-rack-view")
            page.wait_for_timeout(180)
            height = rack.evaluate("e=>e.scrollHeight")
            page.wait_for_timeout(350)
            assert rack.evaluate("e=>e.scrollHeight") == height
            rack.get_by_role("button", name="Export mix…").click()
            export = page.get_by_role("dialog", name="Offline Mixdown and Stems Bounce")
            export.wait_for()
            # Keep the real dialog and bridge; replace just the native desktop boundary.
            page.evaluate("""() => {
                let id = 0;
                const callbacks = new Map();
                window.__TAURI_INTERNALS__ = {
                  transformCallback(cb) { callbacks.set(++id, cb); return id; },
                  unregisterCallback(key) { callbacks.delete(key); },
                  invoke: async (cmd, args) => {
                    if (cmd === 'dialog_pick_folder') return 'D:/Bounces';
                    if (cmd === 'workspace_open_explorer') window.openedFolder = args.path;
                    if (cmd === 'cancel_export_bounce') {
                        window.cancelRequest = args.jobId;
                        return 'requested';
                    }
                    if (cmd === 'export_bounce') {
                        const jobId = String(args.onProgress.id);
                        let index = 0;
                        window.bounceProgress = step => callbacks.get(args.onProgress.id)({index: index++, message: {jobId, ...step}});
                        window.bounceProgress({stage:'rendering',percent:37});
                        window.bounceRequest = args.request;
                        return new Promise(resolve => {
                            window.confirmCancelled = () => resolve(null);
                            window.finishBounce = () => resolve({
                                output_dir: 'D:/Bounces/Dry_Takes_Track_Stems_2',
                                files: ['D:/Bounces/Dry_Takes_Track_Stems_2/lead.wav', 'D:/Bounces/Dry_Takes_Track_Stems_2/pad.wav'],
                                integrated_lufs: -32.1, true_peak_dbtp: -22, dither_applied: 'None'
                            });
                        });
                    }
                }};
            }""")
            export.get_by_role("button", name="Advanced export").click()
            normalize = export.get_by_role("checkbox")
            assert normalize.is_checked()
            export.get_by_role("button", name="Track Stems").click()
            assert not normalize.is_checked()
            assert export.get_by_label("Target loudness (LUFS)").is_disabled()
            prefix = export.get_by_role("textbox", name="File Prefix")
            prefix.fill("Dry Takes")
            export.get_by_role("combobox", name="Render Sample Rate").select_option("96000")
            export.get_by_role("button", name="Browse...").click()
            export.get_by_role("button", name="Start Bounce").click()
            request = page.evaluate("window.bounceRequest")
            assert request["scope"] == "TrackStems" and request["normalize_loudness"] is False
            assert request["output_dir"] == "D:/Bounces" and request["base_name"] == "Dry Takes"
            assert request["sample_rate"] == 96000 and request["session"]["tracks"]
            assert prefix.is_disabled() and export.get_by_role("button", name="Close", exact=True).is_disabled()
            meter = export.get_by_role("progressbar", name="Rendering audio")
            assert meter.get_attribute("aria-valuenow") == "37"
            cancel = export.get_by_role("button", name="Cancel bounce")
            page.keyboard.press("Escape")
            assert export.is_visible()
            cancel.click()
            assert page.evaluate("window.cancelRequest") == "1"
            assert cancel.is_disabled() and prefix.is_disabled()
            page.evaluate("window.confirmCancelled()")
            export.get_by_text("Export cancelled. No files published.").wait_for()
            assert prefix.is_enabled() and not export.get_by_text("Bounce Complete", exact=False).count()
            export.get_by_role("button", name="Start Bounce").click()
            page.evaluate("window.bounceProgress({stage:'encoding',file:2,total:2})")
            export.get_by_text("Encoding file 2 of 2").wait_for()
            page.evaluate("window.bounceProgress({stage:'publishing'})")
            export.get_by_text("Finishing export…").wait_for()
            assert cancel.is_disabled()
            page.evaluate("window.finishBounce()")
            export.get_by_text("Bounce Complete (2 files)").wait_for()
            assert "-32.1 LUFS" not in export.inner_text()
            export.get_by_placeholder("Select output folder...").fill("E:/Other")
            export.get_by_role("button", name="Open Output Folder in Explorer").click()
            assert page.evaluate("window.openedFolder") == "D:/Bounces/Dry_Takes_Track_Stems_2"
            normalize.check()
            export.get_by_role("button", name="Bus Stems").click()
            assert not normalize.is_checked()
            export.get_by_role("button", name="Master Stereo").click()
            assert normalize.is_checked()
            export.get_by_role("button", name="Track Stems").click()
            assert normalize.is_checked()
            export.get_by_role("button", name="Close", exact=True).click()
            rack.get_by_role("button", name="Export mix…").click()
            export.get_by_role("button", name="Save song").wait_for()
            export.get_by_role("button", name="Advanced export").click()
            assert export.get_by_role("button", name="Master Stereo").get_attribute("aria-pressed") == "true"
            assert normalize.is_checked()
        if width == 2560:
            headers = arrange.locator('[data-testid^="track-header-"]')
            original_ids = headers.evaluate_all("nodes => nodes.map(n => n.dataset.testid)")
            last = headers.last
            headers.first.locator('[data-track-grip]').first.drag_to(last, target_position={"x": 20, "y": int(last.bounding_box()["height"]) - 4})
            assert headers.evaluate_all("nodes => nodes.map(n => n.dataset.testid)") == original_ids[1:] + original_ids[:1]
            page.keyboard.press("Control+z")
            assert headers.evaluate_all("nodes => nodes.map(n => n.dataset.testid)") == original_ids
        page.close()
    # The same serialized packet shape as the native router test, with two
    # different key lengths. One Space-stopped pass is one undo/redo step.
    page = browser.new_page(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
    page.add_init_script(path="tests/layout/recording-ipc.js")
    page.goto(f"http://127.0.0.1:{server.server_port}/")
    page.locator(".launch-stage").wait_for(state="detached")
    library = page.get_by_role("dialog", name="MONOLITH Projects & Templates")
    library.get_by_role("button", name="Close modal").click()
    page.get_by_role("tab", name="Piano roll", exact=True).click()
    # Low factory notes must be editable, not merely shown in the timeline.
    # Wait for ResizeObserver + auto-framing; count visible notes, not just DOM nodes.
    roll = page.get_by_label("Select MIDI region")
    def assert_notes_framed(count):
        page.wait_for_function("""count => {
            const grid = document.querySelector('[data-testid=keymatrix-grid]');
            const view = grid.parentElement.parentElement.getBoundingClientRect();
            const notes = [...grid.querySelectorAll('[aria-label^="MIDI note "]')];
            return view.height > 0 && notes.length === count && notes.every(note => {
                const r = note.getBoundingClientRect();
                return r.top >= view.top && r.bottom <= view.bottom && r.left >= view.left && r.left < view.right;
            });
        }""", arg=count)
    assert page.locator('[aria-label^="Audition piano key "]').count() == 128
    for region_id, count in (("reg_808_1", 6), ("reg_pad_1", 12), ("reg_drums_1", 24)):
        roll.select_option(region_id)
        assert_notes_framed(count)
    # A Shift-click selection must not swallow the next empty-grid click.
    grid = page.get_by_test_id("keymatrix-grid")
    page.get_by_role("button", name="MIDI note C2 beat 3.5 velocity 96", exact=True).click(modifiers=["Shift"])
    blank = grid.evaluate('''g => {
        const r = g.getBoundingClientRect(), v = g.parentElement.parentElement.getBoundingClientRect();
        for (let y = Math.max(v.top, r.top) + 12; y < Math.min(v.bottom, r.bottom) - 10; y += 7)
            for (let x = Math.max(v.left, r.left) + 50; x < Math.min(v.right, r.right) - 16; x += 29) {
                const el = document.elementFromPoint(x, y);
                if (el && g.contains(el) && !el.closest('[aria-label^="MIDI note "]')) return [x, y];
            }
        throw Error("No blank cell in MIDI grid");
    }''')
    grid_notes = grid.locator('[aria-label^="MIDI note "]')
    page.mouse.click(*blank)
    assert grid_notes.count() == 25
    page.keyboard.press("Control+z")
    assert grid_notes.count() == 24
    page.wait_for_function("mockRecorder.virtual.some(bytes => (bytes[0] & 240) === 128)")
    page.evaluate("mockRecorder.virtual.splice(0)")
    # Quantize one kick, then the whole clip. The last pickup must not
    # disappear at beat 8, and a coarse grid must not merge repeated hats.
    division = page.get_by_label("MIDI grid division")
    division.select_option("1")
    kick = page.get_by_role("button", name="MIDI note C2 beat 3.5 velocity 96", exact=True)
    kick.click()
    quantize = page.get_by_role("button", name="Quantize", exact=True)
    quantize.click()
    page.get_by_role("button", name="MIDI note C2 beat 4 velocity 96", exact=True).wait_for()
    hat = page.get_by_role("button", name="MIDI note A#2 beat 5.5 velocity 80", exact=True)
    assert hat.count() == 1
    # The pointer click on Quantize must not route Backspace to the timeline.
    notes = page.locator('[aria-label^="MIDI note "]')
    page.keyboard.press("Backspace")
    assert notes.count() == 23 and page.get_by_test_id("region-reg_drums_1").count() == 1
    page.keyboard.press("Control+z")
    page.get_by_role("button", name="MIDI note C2 beat 4 velocity 96", exact=True).wait_for()
    page.keyboard.press("Control+z")
    kick.click()
    # Quickly transposing, then deleting, must remain two distinct undo steps.
    page.keyboard.press("Alt+ArrowUp")
    page.keyboard.press("Delete")
    assert notes.count() == 23
    page.keyboard.press("Control+z")
    page.get_by_role("button", name="MIDI note C#2 beat 3.5 velocity 96", exact=True).wait_for()
    page.keyboard.press("Control+z")
    kick.click()
    page.keyboard.press("Control+a")
    page.get_by_role("button", name="Clear MIDI note selection").click()
    quantize.click()
    page.wait_for_function("""() => {
        const clip = mockRecorder.session?.regions.find(r => r.id === 'reg_drums_1');
        const notes = clip?.midi_notes;
        return notes?.some(n => n.pitch === 46 && n.start_beat === 6)
            && notes.every(n => n.start_beat + n.duration_beats <= clip.duration_beats)
            && new Set(notes.map(n => n.pitch + ':' + n.start_beat)).size === 24;
    }""")
    page.keyboard.press("Control+z")
    hat.wait_for()
    division.select_option("0.5")
    page.get_by_title("Zoom in MIDI grid").click()
    page.get_by_role("button", name="Fit piano roll to notes").click()
    assert_notes_framed(24)
    page.set_viewport_size({"width": 640, "height": 480})
    page.locator('[aria-label="Velocity editor"][aria-pressed=false]').wait_for()
    assert_notes_framed(24)
    velocity = page.get_by_role("button", name="Velocity editor")
    velocity.click()
    page.get_by_test_id("velocity-lane").wait_for()
    velocity.click()
    assert_notes_framed(24)
    page.set_viewport_size({"width": 1440, "height": 900})
    for name, pitch in (("C-1", 0), ("G9", 127)):
        edge = page.get_by_role("button", name=f"Audition piano key {name}", exact=True)
        edge.press("Enter")
        assert page.evaluate("mockRecorder.virtual.splice(0)") == [[144, pitch, 102], [128, pitch, 0]]
    edge.press("Shift+ArrowDown")
    assert page.evaluate("document.activeElement.dataset.pitch") == "115"
    clip = page.get_by_test_id("region-reg_drums_2")
    clip.click(position={"x": clip.bounding_box()["width"] * .25, "y": 28})
    options = page.get_by_label("Select MIDI region").locator("option")
    with open("tests/fixtures/midi-monitor.json", encoding="utf-8") as f:
        packets = json.load(f)
    # A delayed desktop monitor must not leave a key stuck, nor should
    # simply hovering an active hardware note issue a virtual note-off.
    key = page.get_by_role("button", name="Audition piano key C4", exact=True)
    key.scroll_into_view_if_needed()
    box = key.bounding_box()
    x, y = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
    def virtual_events():
        return page.evaluate("mockRecorder.virtual.splice(0)")
    pair = [[144, 60, 102], [128, 60, 0]]
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x + 105, y)
    page.mouse.up()
    assert virtual_events() == pair
    page.evaluate("p => mockRecorder.midi(p)", packets[0])
    page.get_by_test_id("midi-activity-monitor").get_by_text("C4 · v102").wait_for()
    page.mouse.move(x, y)
    page.mouse.move(x + 105, y)
    assert virtual_events() == []
    page.evaluate("p => mockRecorder.midi(p)", packets[1])
    page.mouse.move(x, y)
    page.mouse.down()
    page.evaluate("window.dispatchEvent(new Event('blur'))")
    assert virtual_events() == pair
    page.mouse.up()
    assert virtual_events() == []
    key.focus()
    page.keyboard.down("Space")
    page.keyboard.down("Space")
    page.keyboard.up("Space")
    assert virtual_events() == pair
    key.press("Enter")
    assert virtual_events() == pair
    # A filter change can prevent the original hardware note-off reaching
    # the editor, so close the old gate and use the new channel immediately.
    page.evaluate("p => mockRecorder.midi(p)", packets[0])
    page.locator('[data-pitch="60"][aria-pressed=true]').wait_for()
    channel = page.get_by_label("MIDI Input Channel Filter")
    channel.select_option("7")
    assert key.get_attribute("aria-pressed") == "false"
    key.press("Enter")
    assert virtual_events() == [[150, 60, 102], [134, 60, 0]]
    channel.select_option("0")
    assert page.locator(".monolith-shell").get_attribute("data-transport-state") == "stopped"
    page.locator(".studio-arrange").focus()
    before = options.all_text_contents()
    page.keyboard.press("r")
    page.locator('[data-transport-state="recording"]').wait_for()
    # Drag a velocity stroke across both incoming notes. A stale pointer-down
    # snapshot must not replace newly recorded events or note-off durations.
    velocity.click()
    lane = page.get_by_test_id("velocity-curve-canvas")
    lane.wait_for()
    box = lane.bounding_box()
    page.mouse.move(box["x"] + 30, box["y"] + 20)
    page.mouse.down()
    page.evaluate("""([on, off]) => {
        for (const [note, start, duration] of [[60, 0, 750000], [62, 800000, 150000]]) {
            mockRecorder.midi({...on, timestamp_us:start, message:{...on.message, note}});
            mockRecorder.midi({...off, timestamp_us:start + duration, message:{...off.message, note}});
        }
    }""", packets[:2])
    page.mouse.move(box["x"] + 330, box["y"] + 36, steps=4)
    page.mouse.up()
    page.locator(".studio-arrange").focus()
    page.keyboard.press("Backspace")
    assert clip.count() == 1
    page.keyboard.press("Space")
    page.wait_for_function("""() => {
        const clip = mockRecorder.session?.regions.find(r => r.id === 'reg_drums_2');
        return clip && clip.midi_notes.at(-2)?.duration_beats === 1.75
            && clip.midi_notes.at(-1)?.duration_beats === .35;
    }""")
    recorded = options.all_text_contents()
    assert before[0] == recorded[0] and before[1] != recorded[1]
    page.keyboard.press("Control+z")
    assert options.all_text_contents() == before
    page.keyboard.press("Control+y")
    assert options.all_text_contents() == recorded
    page.close()
    # The transport picker arms a single destination, even if another strip
    # is selected. The punch request must survive microphone setup latency.
    page = browser.new_page(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
    page.add_init_script(path="tests/layout/recording-ipc.js")
    page.goto(f"http://127.0.0.1:{server.server_port}/")
    page.locator(".launch-stage").wait_for(state="detached")
    page.get_by_role("dialog", name="MONOLITH Projects & Templates").get_by_role("button", name="Close modal").click()
    destination = page.get_by_label("Recording destination")
    destination.select_option("trk_vox")
    page.get_by_label("Audio recording count-in").select_option("2")
    page.evaluate("mockRecorder.frame(0, false, 12.25)")
    page.get_by_role("button", name="Record", exact=True).click()
    page.wait_for_function("!!mockRecorder.startTake")
    assert destination.is_disabled()
    assert page.evaluate("mockRecorder.startTake.punchBeat") == 12.25
    assert page.evaluate("mockRecorder.startTake.timeSigNum") == 8
    assert page.evaluate("mockRecorder.session.tracks.filter(t => t.record_arm).map(t => t.id)") == ["trk_vox"]
    page.get_by_role("button", name="Stop Recording", exact=True).click()
    page.wait_for_function("typeof mockRecorder.finish === 'function'")
    page.evaluate("mockRecorder.finish(true)")
    page.wait_for_function("mockRecorder.session.regions.some(r => r.wav_path === 'audio/rec01.wav' && r.start_beat === 12.25)")
    assert destination.is_enabled()
    page.close()

    # Reorder while playing a hardware note on the armed instrument.
    # The receiving strip and held gate follow the instrument, not the row.
    page = browser.new_page(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
    page.add_init_script(path="tests/layout/recording-ipc.js")
    page.goto(f"http://127.0.0.1:{server.server_port}/")
    page.locator(".launch-stage").wait_for(state="detached")
    page.get_by_role("dialog", name="MONOLITH Projects & Templates").get_by_role("button", name="Close modal").click()
    arrange = page.locator(".studio-arrange")
    drums = arrange.get_by_test_id("track-header-trk_drums")
    bass = arrange.get_by_test_id("track-header-trk_808")
    bass.get_by_role("button", name="Arm record on Sub 808 Bass").click()
    bass.get_by_text("Sub 808 Bass", exact=True).click()
    arrange.focus()
    page.keyboard.press("r")
    page.locator('[data-transport-state="recording"]').wait_for()
    page.wait_for_function("""() => mockRecorder.session?.tracks[1]?.id === 'trk_808'
        && mockRecorder.session.midi_track_keys?.[1] === mockRecorder.midiRoute?.active_track_key""")
    bass_key = page.evaluate("mockRecorder.midiRoute.active_track_key")

    def perform(note, velocity, timestamp, down):
        page.evaluate("""([note, velocity, timestamp_us, down, key]) => mockRecorder.midi({
          timestamp_us, port_index: 1, port_name: 'MIDI controller',
          message: {kind: down ? 'note_on' : 'note_off', channel: 1, note, velocity}
        }, key)""", [note, velocity, timestamp, down, bass_key])

    perform(101, 110, 1_000_000, True)
    # Drag the unselected drums by the grip, not the track header.
    drums.locator("[data-track-grip]").first.drag_to(bass, target_position={
        "x": 20, "y": int(bass.bounding_box()["height"]) - 4,
    })
    page.wait_for_function("""key => mockRecorder.session.tracks[0].id === 'trk_808'
        && mockRecorder.session.midi_track_keys[0] === key""", arg=bass_key)
    assert page.evaluate("mockRecorder.midiRoute.active_track_key") == bass_key
    perform(101, 0, 1_400_000, False)
    perform(104, 101, 1_500_000, True)
    perform(104, 0, 1_700_000, False)
    arrange.focus()
    page.keyboard.press("Space")
    page.wait_for_function("""() => {
      const setup = mockRecorder.session;
      const notes = setup.regions.flatMap(r => r.midi_notes.filter(n => [101, 104].includes(n.pitch))
        .map(n => [setup.tracks[r.track_index].id, n.pitch, n.duration_beats]));
      return notes.length === 2 && notes.every(n => n[0] === 'trk_808')
        && notes.find(n => n[1] === 101)[2] > .8
        && notes.find(n => n[1] === 104)[2] > .4;
    }""")
    page.keyboard.press("Control+z")  # recording
    page.keyboard.press("Control+z")  # reorder
    page.wait_for_function("""key => mockRecorder.session.tracks[1].id === 'trk_808'
        && mockRecorder.session.midi_track_keys[1] === key""", arg=bass_key)
    page.keyboard.press("Control+y")
    page.wait_for_function("""key => mockRecorder.session.tracks[0].id === 'trk_808'
        && mockRecorder.session.midi_track_keys[0] === key""", arg=bass_key)
    page.close()
    # Two simulated vocal passes. A single gesture must create one edit,
    # redraw the chosen audio and keep both lanes available after a split.
    page = browser.new_page(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
    page.add_init_script(path="tests/layout/recording-ipc.js")
    page.goto(f"http://127.0.0.1:{server.server_port}/")
    page.locator(".launch-stage").wait_for(state="detached")
    page.get_by_role("dialog", name="MONOLITH Projects & Templates").get_by_role("button", name="Close modal").click()
    run_command("Prepare vocal recording")
    arrange = page.locator(".studio-arrange")
    page.evaluate("mockRecorder.beats = 16")
    for pass_number in (1, 2):
        arrange.focus()
        page.keyboard.press("r")
        page.locator('[data-transport-state="recording"]').wait_for()
        page.keyboard.press("Space")
        page.wait_for_function("typeof mockRecorder.finish === 'function'")
        page.evaluate("mockRecorder.finish(true)")
        page.wait_for_function("i => mockRecorder.session.regions.some(r => r.wav_path === 'audio/rec0'+i+'.wav')", arg=pass_number)
    page.get_by_role("tab", name="Waveform", exact=True).click()
    lane = page.get_by_role("button", name="Swipe comp on Take 1")
    lane.scroll_into_view_if_needed()
    page.evaluate("mockRecorder.reads = []")
    def check_comp(start, end):
        page.wait_for_function("""([a,b]) => {
          const selected = mockRecorder.session.regions.find(r => r.kind === 'audio').take_segments;
          const chosen = selected.filter(s => s.wav_path === 'audio/rec01.wav');
          return chosen.length === 1 && chosen[0].start_beat === a && chosen[0].end_beat === b;
        }""", arg=[start, end])
        page.keyboard.press("Control+z")
        page.wait_for_function("""() => {
          const s = mockRecorder.session.regions.find(r => r.kind === 'audio').take_segments;
          return s.length === 1 && s[0].wav_path === 'audio/rec02.wav';
        }""")
    box = lane.bounding_box()
    def x(beat):
        return box["x"] + beat / 16 * box["width"]
    y = box["y"] + box["height"] / 2
    page.mouse.click(x(5.5), y)
    page.wait_for_function("mockRecorder.reads.some(r => r.wavPath === 'audio/rec01.wav')")
    check_comp(4, 8)
    for start, end, fine in [(11.8, 5.3, False), (5.3, 11.8, False), (9.3, 9.4, True)]:
        if fine:
            page.keyboard.down("Shift")
        page.mouse.move(x(start), y)
        page.mouse.down()
        page.mouse.move(x(end), y, steps=4)
        page.mouse.up()
        if fine:
            page.keyboard.up("Shift")
        check_comp(*((9.25, 9.5) if fine else (5, 12)))
    lane.press("Enter")
    check_comp(0, 4)
    page.get_by_role("button", name="Cycle take for phrase 1", exact=True).click()
    arrange.focus()
    page.keyboard.press("Control+Shift+t")
    page.wait_for_function("""() => {
      const clips = mockRecorder.session.regions.filter(r => r.kind === 'audio');
      return clips.length === 2 && clips[1].offset_beats === 8 &&
        clips.every(r => r.take_segments.length === 1 && r.take_segments[0].wav_path === 'audio/rec01.wav');
    }""")
    assert page.get_by_role("button", name="Swipe comp on").count() == 2
    page.close()
    # Simulate desktop close events while a WAV is still being finalized.
    for success in (True, False):
        page = browser.new_page(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
        page.add_init_script(path="tests/layout/recording-ipc.js")
        page.goto(f"http://127.0.0.1:{server.server_port}/")
        page.locator(".launch-stage").wait_for(state="detached")
        library = page.get_by_role("dialog", name="MONOLITH Projects & Templates")
        library.get_by_role("button", name="Close modal").click()
        run_command("Prepare vocal recording")
        page.locator(".studio-arrange").focus()
        page.keyboard.press("r")
        page.locator('[data-transport-state="recording"]').wait_for()
        assert page.evaluate("mockRecorder.scratchDeferred && !mockRecorder.cleared")
        assert page.evaluate("mockRecorder.scratchAccepted") == "Studio/Projects/Untitled Session.mono"
        page.keyboard.press("Control+s")
        page.evaluate("mockRecorder.close()")
        assert page.evaluate("!mockRecorder.destroyed && !mockRecorder.saves.length")
        assert not page.get_by_role("dialog").count()
        page.keyboard.press("Space")
        page.wait_for_function("typeof mockRecorder.finish === 'function'")
        page.keyboard.press("Control+o")
        page.keyboard.press("Control+s")
        page.evaluate("mockRecorder.close()")
        assert page.evaluate("!mockRecorder.destroyed && !mockRecorder.saves.length")
        assert not page.get_by_role("dialog").count()
        page.evaluate("success => mockRecorder.finish(success)", success)
        if not success:
            error = page.get_by_role("dialog", name="Could not finish the recording")
            error.wait_for()
            assert "Disk full" in error.inner_text() and "audio/rec01.wav" in error.inner_text()
            page.evaluate("mockRecorder.close()")
            assert page.evaluate("!mockRecorder.destroyed && !mockRecorder.saves.length")
            error.get_by_role("button", name="Show project folder").click()
            assert page.evaluate("mockRecorder.openedFolder") == "Studio/Projects/Untitled Session.mono"
            error.get_by_role("button", name="Keep editing").click()
            page.evaluate("mockRecorder.close()")
            prompt = page.get_by_role("dialog", name="Save changes to")
            prompt.get_by_role("button", name="Save and close").click()
        naming = page.get_by_role("dialog", name="Name & Save Project")
        if success:
            naming.get_by_label("Project Name").fill("Existing")
            naming.get_by_role("button", name="Save Project", exact=True).click()
            naming.get_by_role("alert").get_by_text("already exists", exact=False).wait_for()
            assert not naming.get_by_role("button", name="Overwrite", exact=False).count()
            assert not page.evaluate("mockRecorder.saves.length")
            naming.get_by_role("button", name="Choose another name").click()
            assert naming.get_by_label("Project Name").evaluate("el => el === document.activeElement")
        naming.get_by_label("Project Name").fill("Chorus")
        naming.get_by_role("button", name="Save Project", exact=True).click()
        naming.wait_for(state="hidden")
        assert page.evaluate("mockRecorder.saves.length") == 1
        assert not page.evaluate("mockRecorder.saves[0].requestedRemoval")
        assert page.evaluate("mockRecorder.saves[0].manifest.regions.some(r=>r.wavPath==='audio/rec01.wav')") == success
        if success:
            assert not page.evaluate("mockRecorder.destroyed")
            page.evaluate("mockRecorder.close()")
        page.wait_for_function("mockRecorder.destroyed === 1")
        page.close()
    # Ctrl+S while a WAV is still decoding should save one complete group.
    page = browser.new_page(viewport={"width": 640, "height": 480}, reduced_motion="reduce")
    page.add_init_script(path="tests/layout/recording-ipc.js")
    page.goto(f"http://127.0.0.1:{server.server_port}/")
    page.locator(".launch-stage").wait_for(state="detached")
    library = page.get_by_role("dialog", name="MONOLITH Projects & Templates")
    library.get_by_role("button", name="Close modal").click()
    page.evaluate("mockRecorder.files = ['Lead.wav', 'Double.wav', 'Extra.wav']")
    page.locator(".studio-arrange").focus()
    page.keyboard.press("Control+i")
    bar = page.get_by_role("complementary", name="Audio import")
    bar.get_by_text("Double.wav").wait_for()
    assert bar.get_by_role("progressbar").get_attribute("aria-valuenow") == "1"
    assert bar.evaluate("el => el.scrollWidth <= el.clientWidth + 1")
    page.keyboard.press("Control+s")
    page.keyboard.press("Control+o")
    page.evaluate("mockRecorder.close()")
    bar.get_by_text("Save queued").wait_for()
    assert page.evaluate("!mockRecorder.destroyed && !mockRecorder.saves.length")
    assert not page.get_by_role("dialog").count()
    bar.get_by_role("button", name="Finish after this file").click()
    page.evaluate("mockRecorder.finishFile()")
    bar.wait_for(state="hidden")
    naming = page.get_by_role("dialog", name="Name & Save Project")
    naming.get_by_label("Project Name").fill("Doubles")
    naming.get_by_role("button", name="Save Project", exact=True).click()
    naming.wait_for(state="hidden")
    assert page.evaluate("mockRecorder.saves.length") == 1
    assert page.evaluate("mockRecorder.saves[0].manifest.directories.audio") == ["audio/Lead.wav", "audio/Double.wav"]
    # Two ordinary saves must keep the newer lyric even when the first
    # native write stalls. A failed third write must offer a real retry.
    page.get_by_role("tab", name="Lyrics", exact=True).click()
    lyrics = page.get_by_role("textbox", name="Project lyrics")
    # Typing and live A/B controls must not rebuild all plug-ins.
    page.wait_for_timeout(80)
    before_lyrics = page.evaluate("mockRecorder.graphs")
    lyrics.fill("Bridge")
    page.locator(".studio-arrange").focus()
    page.keyboard.press("Control+z")
    assert lyrics.input_value() == ""
    page.keyboard.press("Control+Shift+z")
    assert lyrics.input_value() == "Bridge"
    page.evaluate("mockRecorder.holdWrite = true")
    lyrics.fill("Verse 1")
    lyrics.press("Control+s")
    page.wait_for_function("typeof mockRecorder.releaseWrite === 'function'")
    assert page.get_by_role("button", name="Save Project", exact=True).get_attribute("aria-busy") == "true"
    lyrics.fill("Verse 2")
    lyrics.press("Control+s")
    page.evaluate("mockRecorder.close()")
    assert page.evaluate("!mockRecorder.destroyed && mockRecorder.saves.length === 1")
    page.evaluate("mockRecorder.releaseWrite()")
    page.wait_for_function("mockRecorder.saves.length === 3")
    assert page.evaluate("mockRecorder.saves.slice(1).map(s => s.manifest.session.notebook.lyrics)") == ["Verse 1", "Verse 2"]
    page.locator(".studio-arrange").focus()
    page.keyboard.press("Control+z")
    assert lyrics.input_value() == "Verse 1"
    page.keyboard.press("Control+Shift+z")
    assert lyrics.input_value() == "Verse 2"
    lyrics.fill("Chorus")
    page.evaluate("mockRecorder.failWrite = true")
    lyrics.press("Control+s")
    notice = page.get_by_role("complementary", name="Project not saved")
    notice.get_by_text("Save failed: Disk full", exact=True).wait_for()
    assert notice.evaluate("el => el.scrollWidth <= el.clientWidth + 1")
    assert notice.get_by_role("button", name="Save As").count() == 1
    page.evaluate("mockRecorder.folderMoved = true")
    notice.get_by_role("button", name="Retry save").click()
    notice.get_by_text("Restore it and retry", exact=False).wait_for()
    assert not notice.get_by_role("button", name="Save As").count()
    assert lyrics.input_value() == "Chorus" and page.evaluate("mockRecorder.saves.length === 3")
    page.evaluate("mockRecorder.folderMoved = false")
    notice.get_by_role("button", name="Retry save").click()
    notice.wait_for(state="hidden")
    assert page.evaluate("mockRecorder.saves.at(-1).manifest.session.notebook.lyrics") == "Chorus"
    page.wait_for_timeout(80)
    assert page.evaluate("mockRecorder.graphs") == before_lyrics
    # Opt-in recovery must include both imported WAVs without masquerading
    # as a regular Save. Drive the actual timer without waiting a minute.
    page.evaluate("""() => {
        const interval = window.setInterval.bind(window);
        window.setInterval = (fn, ms, ...args) => {
            if (ms === 60000) mockRecorder.minute = fn;
            return interval(fn, ms, ...args);
        };
    }""")
    lyrics.fill("Recovery only")
    lyrics.press("Control+o")
    # Templates must capture unsaved session edits without saving the original.
    library.get_by_label("Search library").fill("unrelated")
    library.locator(".library-settings summary").click()
    library.get_by_label("Template name").fill("Vocal pair")
    library.get_by_role("button", name="Save session as template").click()
    library.locator(".session-row").get_by_text("Vocal pair", exact=True).wait_for()
    assert library.get_by_label("Search library").input_value() == ""
    template = page.evaluate("mockRecorder.templates[0]")
    assert template["manifest"]["session"]["notebook"]["lyrics"] == "Recovery only"
    assert template["manifest"]["directories"]["audio"] == ["audio/Lead.wav", "audio/Double.wav"]
    assert template["source"] == "Studio/Projects/Chorus.mono"
    assert page.evaluate("mockRecorder.saves.at(-1).manifest.session.notebook.lyrics") == "Chorus"
    library.get_by_role("button", name="Recovery", exact=True).click()
    toggle = library.get_by_role("checkbox", name="Keep local recovery copies")
    assert not toggle.is_checked()
    toggle.check()
    library.get_by_role("button", name="Close modal").click()
    page.wait_for_function("typeof mockRecorder.minute === 'function'")
    page.evaluate("mockRecorder.minute()")
    page.wait_for_function("mockRecorder.recoveries.length === 1")
    doc = page.evaluate("mockRecorder.recoveries[0].manifest")
    assert doc["session"]["notebook"]["lyrics"] == "Recovery only"
    assert doc["directories"]["audio"] == ["audio/Lead.wav", "audio/Double.wav"]
    assert page.evaluate("mockRecorder.saves.at(-1).manifest.session.notebook.lyrics") == "Chorus"
    page.wait_for_timeout(80)
    assert page.evaluate("mockRecorder.graphs") == before_lyrics
    lyrics.press("Control+o")
    library.get_by_role("button", name="Recovery", exact=True).click()
    panel = library.get_by_role("region", name="Local recovery copies")
    remove = panel.get_by_role("button", name="Remove recovery copy", exact=False)
    remove.click()
    panel.get_by_role("button", name="Cancel", exact=True).click()
    assert panel.evaluate("el => el.scrollWidth <= el.clientWidth + 1")
    assert page.evaluate("mockRecorder.recoveries.length === 1")
    remove.click()
    panel.get_by_role("button", name="Remove copy", exact=True).click()
    panel.get_by_text("No recovery copies on this computer yet.").wait_for()
    assert page.evaluate("mockRecorder.recoveries.length === 0")
    # Reference A/B uses the same save barrier as imported stems.
    library.get_by_role("button", name="Close modal").click()
    page.get_by_role("tab", name="Master Rack", exact=True).click()
    compare = page.get_by_role("button", name="B · Reference", exact=True)
    assert compare.is_disabled()
    page.evaluate("mockRecorder.referenceFile = 'Compare.flac'")
    load = page.get_by_role("button", name="Load Ref...", exact=True)
    load.click()
    bar.get_by_text("Analyzing reference", exact=True).wait_for()
    page.keyboard.press("Control+s")
    bar.get_by_text("Save queued").wait_for()
    page.wait_for_function("typeof mockRecorder.finishReference === 'function'")
    page.evaluate("mockRecorder.finishReference()")
    page.wait_for_function("mockRecorder.saves.at(-1).manifest.referenceTrack.loaded")
    assert "audio/ref.wav" in page.evaluate("mockRecorder.saves.at(-1).manifest.directories.audio")
    page.wait_for_function("mockRecorder.session?.reference?.wav_path === 'audio/ref.wav'")
    builds = page.evaluate("mockRecorder.graphs")
    page.evaluate("mockRecorder.rejectReferenceSwitch = true")
    compare.click()
    page.get_by_text("Reference switch failed: Reference file unavailable.", exact=True).wait_for()
    assert compare.get_attribute("aria-pressed") == "false"
    page.evaluate("mockRecorder.rejectReferenceSwitch = false")
    compare.click()
    assert page.evaluate("mockRecorder.referenceAB") == {
        "activeB": True, "matchGainDb": -2, "autoMatch": True,
        "bundleDir": "Studio/Projects/Chorus.mono", "wavPath": "audio/ref.wav",
    }
    page.get_by_role("button", name="Auto LUFS -2.0 dB", exact=True).click()
    page.get_by_role("button", name="Auto LUFS Off", exact=True).click()
    page.wait_for_timeout(80)
    assert page.evaluate("mockRecorder.graphs") == builds
    assert page.evaluate("mockRecorder.referenceAB.matchGainDb") == -2
    page.evaluate("mockRecorder.failReference = true")
    load.click()
    page.get_by_role("alert").get_by_text("Reference import failed: Reference unavailable.", exact=True).wait_for()
    assert compare.get_attribute("aria-pressed") == "true"
    page.get_by_role("button", name="Dismiss reference error").click()
    assert load.is_enabled()
    # dBTP must follow the oversampled field rather than the lower dBFS sample peak.
    peak = page.get_by_label("Current true peak (dBTP)")
    held = page.get_by_role("button", name="Peak hold", exact=False)
    assert peak.inner_text().strip() == "-∞" and "—" in held.inner_text()
    page.evaluate("mockRecorder.frame(1.39)")
    assert peak.inner_text() == "1.4" and "1.4 dBTP" in held.inner_text()
    assert page.get_by_label("Integrated loudness (LUFS)").inner_text() == "-∞"
    page.evaluate("mockRecorder.frame(-96)")
    assert peak.inner_text() == "-∞" and "1.4 dBTP" in held.inner_text()
    held.click()
    page.evaluate("mockRecorder.frame(NaN)")
    assert peak.inner_text() == "—" and "—" in held.inner_text()
    # A duplicate must keep the user's input and original template. Accept a
    # delayed copy only when its manifest has arrived, never while closing.
    page.locator(".studio-arrange").focus()
    page.keyboard.press("Control+o")
    library.get_by_role("button", name="Templates", exact=False).click()
    settings = library.locator(".library-settings")
    if not settings.evaluate("el => el.open"):
        settings.locator("summary").click()
    library.get_by_label("Template name").fill("Vocal pair")
    library.get_by_role("button", name="Save session as template").click()
    library.get_by_role("alert").get_by_text("Template already exists.", exact=False).wait_for()
    assert library.get_by_label("Template name").input_value() == "Vocal pair"
    assert page.evaluate("mockRecorder.templates.length") == 1
    library.locator(".session-row").get_by_text("Vocal pair", exact=True).click()
    assert library.locator(".create-session select").input_value() == "Studio/Templates/Vocal pair.mono"
    library.locator(".create-session input").fill("Pair")
    template_doc = page.evaluate("mockRecorder.templates[0].manifest")
    invalid = json.loads(json.dumps(template_doc))
    invalid["session"]["keyRoot"] = {}
    page.evaluate("doc => { mockRecorder.templates[0].manifest = doc; }", invalid)
    before_template = page.evaluate("({prompts: mockRecorder.switchPrompts ?? 0, writes: mockRecorder.templateWrites ?? 0})")
    library.get_by_role("button", name="Create project", exact=True).click()
    library.get_by_role("alert").get_by_text("Cannot use this template", exact=False).wait_for()
    assert library.locator(".create-session input").input_value() == "Pair"
    assert page.evaluate("({prompts: mockRecorder.switchPrompts ?? 0, writes: mockRecorder.templateWrites ?? 0})") == before_template
    assert page.evaluate("!mockRecorder.accepted && !mockRecorder.cleared")
    page.evaluate("doc => { mockRecorder.templates[0].manifest = doc; }", template_doc)
    page.evaluate("() => { mockRecorder.allowProjectSwitch = true; mockRecorder.holdCreate = true; }")
    library.get_by_role("button", name="Create project", exact=True).click()
    page.wait_for_function("typeof mockRecorder.finishCreate === 'function'")
    library.get_by_text("Copying template into a new project…", exact=True).wait_for()
    assert library.get_by_role("button", name="Close modal").is_disabled()
    page.keyboard.press("Escape")
    page.evaluate("mockRecorder.close()")
    assert library.is_visible()
    assert page.evaluate("!mockRecorder.accepted && !mockRecorder.cleared && !mockRecorder.destroyed")
    page.evaluate("mockRecorder.finishCreate()")
    library.wait_for(state="hidden")
    page.wait_for_function("mockRecorder.accepted === 'Studio/Projects/Pair 2.mono' && !mockRecorder.cleared")
    page.get_by_role("tab", name="Lyrics", exact=True).click()
    assert lyrics.input_value() == "Recovery only"
    # An active song cannot be moved to Trash. Cancelling a different row or
    # changing tabs withdraws confirmation before the simulated native call.
    page.locator(".studio-arrange").focus()
    page.keyboard.press("Control+o")
    library.locator(".session-row").get_by_text("Pair 2", exact=True).wait_for()
    assert not library.get_by_role("button", name="Move Pair 2 to Trash", exact=True).count()
    remove = library.get_by_role("button", name="Move Old mix to Trash", exact=True)
    confirm = library.get_by_role("group", name="Confirm moving Old mix to Trash")
    remove.click()
    assert "Old mix.mono" in confirm.inner_text() and "restore" in confirm.inner_text()
    assert confirm.get_by_role("button", name="Cancel").evaluate("button => button === document.activeElement")
    assert confirm.get_by_role("button", name="Move to Trash", exact=True).evaluate("""button => {
        const box = button.getBoundingClientRect()
        return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
    }""")
    confirm.get_by_role("button", name="Cancel").click()
    assert not confirm.count()
    remove.click()
    library.get_by_role("button", name="Templates", exact=False).click()
    library.locator(".library-tabs").get_by_role("button", name="Projects", exact=False).click()
    assert not confirm.count() and page.evaluate("mockRecorder.moves.length") == 0
    remove.click()
    confirm.get_by_role("button", name="Move to Trash", exact=True).click()
    remove.wait_for(state="detached")
    assert page.evaluate("mockRecorder.moves") == ["trash"]
    assert library.locator(".session-row").get_by_text("Pair 2", exact=True).is_visible()
    assert "Moved “Old mix” to Trash." in library.locator(".library-notice").inner_text()
    library.get_by_role("button", name="View Trash", exact=True).click()
    trash = library.get_by_role("region", name="Workspace Trash")
    restore = trash.get_by_role("button", name="Restore Old mix", exact=True)
    restore.wait_for()
    assert not trash.get_by_role("button", name="Delete", exact=False).count()
    page.evaluate("mockRecorder.restoreConflict = true")
    restore.click()
    assert "already exists" in trash.get_by_role("alert").inner_text()
    assert page.evaluate("mockRecorder.moves") == ["trash"] and restore.is_enabled()
    page.evaluate("mockRecorder.restoreConflict = false")
    restore.click()
    remove.wait_for()
    assert page.evaluate("mockRecorder.moves") == ["trash", "restore"]
    assert "Restored “Old mix” to Projects." in library.locator(".library-notice").inner_text()
    assert page.evaluate("mockRecorder.accepted") == "Studio/Projects/Pair 2.mono"
    assert library.locator(".session-row").get_by_text("Pair 2", exact=True).is_visible()
    page.keyboard.press("Escape")
    assert lyrics.input_value() == "Recovery only"
    # Project files must not bypass the ordinary dirty-project prompt.
    # Export and a cancelled import leave the working song untouched.
    lyrics.fill("Keep this draft")
    page.set_viewport_size({"width": 1440, "height": 720})
    page.locator(".studio-transport button[aria-haspopup=menu]").filter(has_text="File").click()
    page.get_by_role("menuitem", name="Import / Export .mono Manifest...").click()
    files = page.get_by_role("dialog", name="Project files")
    page.set_viewport_size({"width": 640, "height": 480})
    assert "JSON backups do not contain audio" in files.inner_text()
    with page.expect_download() as downloaded:
        files.get_by_role("button", name="Export JSON Backup").click()
    backup = json.loads(downloaded.value.path().read_bytes())
    assert backup["session"]["notebook"]["lyrics"] == "Keep this draft"
    page.evaluate("""() => {
        mockRecorder.allowProjectSwitch = false;
        mockRecorder.switchPrompts = 0;
        mockRecorder.openFolder = 'Studio/Projects/Old mix.mono';
    }""")
    files.get_by_role("button", name="Open Folder Bundle...").click()
    page.wait_for_function("mockRecorder.switchPrompts === 1")
    assert files.is_visible() and lyrics.input_value() == "Keep this draft"
    upload = files.locator('input[type=file]')
    upload.set_input_files({"name": "broken.json", "mimeType": "application/json", "buffer": b"{"})
    files.get_by_role("alert").get_by_text("Could not parse", exact=False).wait_for()
    assert page.evaluate("mockRecorder.switchPrompts") == 1
    # A malformed but parseable document must not reach either the dirty
    # prompt or the studio. These four shapes previously blanked React.
    template_doc = page.evaluate("mockRecorder.templates[0].manifest")
    for field in ("automation", "session key", "clip name", "plugin name"):
        bad = json.loads(json.dumps(backup))
        if field == "automation":
            bad["tracks"][0].update(showAutomation=True, automationLanes=[
                {"param": "volume", "visible": True, "points": [None]}
            ])
        elif field == "session key":
            bad["session"]["keyRoot"] = {}
        elif field == "clip name":
            bad["regions"][0]["name"] = {}
        else:
            next(slot for track in bad["tracks"] for slot in track["inserts"])["name"] = {}
        page.evaluate("doc => { mockRecorder.templates[0].manifest = doc; }", bad)
        for folder in (False, True):
            if folder:
                files.get_by_role("button", name="Open Folder Bundle...").click()
            else:
                upload.set_input_files({"name": "unsafe.json", "mimeType": "application/json",
                                        "buffer": json.dumps(bad).encode()})
            files.get_by_role("alert").get_by_text("Invalid MONOLITH manifest", exact=False).wait_for()
            assert page.evaluate("mockRecorder.switchPrompts") == 1
            assert page.evaluate("mockRecorder.accepted") == "Studio/Projects/Pair 2.mono"
            assert files.is_visible() and lyrics.input_value() == "Keep this draft"
    page.evaluate("doc => { mockRecorder.templates[0].manifest = doc; }", template_doc)
    backup["session"]["notebook"]["lyrics"] = "Imported draft"
    backup.update(regions=[], directories={"audio": [], "peaks": []}, sourceBeats=[])
    backup["referenceTrack"]["loaded"] = False
    backup_file = {"name": "backup.mono.json", "mimeType": "application/json", "buffer": json.dumps(backup).encode()}
    upload.set_input_files(backup_file)
    page.wait_for_function("mockRecorder.switchPrompts === 2")
    assert files.is_visible() and lyrics.input_value() == "Keep this draft"
    page.evaluate("mockRecorder.allowProjectSwitch = true")
    upload.set_input_files(backup_file)
    files.wait_for(state="hidden")
    assert lyrics.input_value() == "Imported draft"
    lyrics.press("Control+s")
    page.get_by_role("dialog", name="Name & Save Project").wait_for()
    # Restart recovery is not an escape hatch around the dirty or close
    # guards. Neither a cancelled restore nor cancelling first Save removes it.
    page.keyboard.press("Escape")
    naming.wait_for(state="hidden")
    backup["session"]["notebook"]["lyrics"] = "Before the restart"
    page.evaluate("""raw => {
        mockRecorder.restartBackup = { project_json: raw, revision: 'older-restart' };
        mockRecorder.allowProjectSwitch = false;
        mockRecorder.switchPrompts = 0;
    }""", json.dumps(backup))
    lyrics.press("Control+o")
    restore_draft = library.get_by_role("button", name="Restore unsaved session")
    restore_draft.click()
    page.wait_for_function("mockRecorder.switchPrompts === 1")
    assert lyrics.input_value() == "Imported draft" and library.is_visible()
    assert page.evaluate("!!mockRecorder.restartBackup && !mockRecorder.cleared")
    page.evaluate("() => { mockRecorder.allowProjectSwitch = true; mockRecorder.holdChoice = true; }")
    restore_draft.click()
    page.wait_for_function("typeof mockRecorder.finishChoice === 'function'")
    assert library.get_by_role("button", name="Close modal").is_disabled()
    page.keyboard.press("Escape")
    page.evaluate("mockRecorder.close()")
    assert page.evaluate("!mockRecorder.destroyed && !mockRecorder.cleared") and library.is_visible()
    page.evaluate("mockRecorder.finishChoice()")
    library.wait_for(state="hidden")
    assert lyrics.input_value() == "Before the restart"
    lyrics.press("Control+s")
    naming.wait_for()
    page.keyboard.press("Escape")
    naming.wait_for(state="hidden")
    assert page.evaluate("!!mockRecorder.restartBackup && !mockRecorder.cleared")
    lyrics.press("Control+s")
    naming.get_by_label("Project Name").fill("Recovered lyrics")
    naming.get_by_role("button", name="Save Project", exact=True).click()
    page.wait_for_function("mockRecorder.cleared && !mockRecorder.restartBackup")
    assert page.evaluate("mockRecorder.saves.at(-1).manifest.session.notebook.lyrics") == "Before the restart"
    page.close()
    # A cold restart after Skip Setup has no Projects root. Both first
    # launch and Ctrl+O must offer the draft before any folder is initialized.
    page = browser.new_page(viewport={"width": 640, "height": 480}, reduced_motion="reduce")
    pending = {"project_json": json.dumps(backup), "revision": "scratch-restart"}
    page.add_init_script(script=Path("tests/layout/recording-ipc.js").read_text(encoding="utf-8") +
                         "\nmockRecorder.skipSetup = true; mockRecorder.restartBackup = " + json.dumps(pending))
    page.goto(f"http://127.0.0.1:{server.server_port}/")
    page.locator(".launch-stage").wait_for(state="detached")
    setup = page.get_by_role("dialog", name="MONOLITH Workspace Setup")
    restore_draft = setup.get_by_role("button", name="Restore unsaved session")
    restore_draft.wait_for()
    skip = setup.get_by_role("button", name="Skip Setup")
    skip.click()
    page.get_by_role("tab", name="Lyrics", exact=True).click()
    lyrics = page.get_by_role("textbox", name="Project lyrics")
    lyrics.fill("After restart")
    page.evaluate("mockRecorder.restartBackup.project_json = '{'")
    lyrics.press("Control+o")
    restore_draft.click()
    setup.get_by_role("alert").get_by_text("Could not parse", exact=False).wait_for()
    assert page.evaluate("!mockRecorder.switchPrompts && !mockRecorder.cleared")
    assert lyrics.input_value() == "After restart"
    skip.click()
    page.evaluate("backup => { mockRecorder.restartBackup = backup; }", pending)
    lyrics.press("Control+o")
    restore_draft.click()
    page.wait_for_function("mockRecorder.switchPrompts === 1")
    assert setup.is_visible() and lyrics.input_value() == "After restart"
    page.evaluate("mockRecorder.allowProjectSwitch = true")
    restore_draft.click()
    setup.wait_for(state="hidden")
    assert lyrics.input_value() == "Before the restart"
    lyrics.press("Control+s")
    setup.wait_for()
    assert page.evaluate("!!mockRecorder.restartBackup && !mockRecorder.cleared && !mockRecorder.saves.length")
    page.close()
    # A linked file can be launched before the splash disappears. Leave
    # a persistent error in Projects and keep the previous Resume choice.
    managed = "Studio/Projects/Managed.mono"
    external = "External/Concert.mono"
    clicked = external + "/concert.monolith"
    session = json.loads(json.dumps(backup))
    session["session"].update(title="Managed", keyRoot="C")
    session["session"]["notebook"]["lyrics"] = "Home song"
    good = {"bundle_dir": managed, "project_json": json.dumps(session), "manifest_revision": "a" * 64}
    session["session"].update(title="Concert", keyRoot={})
    session["session"]["notebook"]["lyrics"] = "Live song"
    broken = {"bundle_dir": external, "project_json": json.dumps(session), "manifest_revision": "b" * 64}
    session["session"]["keyRoot"] = "G"
    fixed = {**broken, "project_json": json.dumps(session), "manifest_revision": "c" * 64}
    rows = [{"name": title + ".mono", "title": title, "bundle_dir": folder, "is_template": False,
             "bpm": 120, "sample_rate": 48000, "key_root": "C", "key_scale": "Major", "track_count": 2,
             "region_count": 0, "saved_at": session["savedAt"]} for folder, title in [(managed, "Managed"), (external, "Concert")]]
    initial = {"projects": rows, "lastOpened": managed, "launchFile": clicked, "openFile": clicked,
               "documents": {managed: good, external: broken, clicked: broken}}
    page = browser.new_page(viewport={"width": 1280, "height": 720}, reduced_motion="reduce")
    page.add_init_script(script=Path("tests/layout/recording-ipc.js").read_text(encoding="utf-8") +
                         "\nObject.assign(mockRecorder, " + json.dumps(initial) + ")")
    page.goto(f"http://127.0.0.1:{server.server_port}/")
    page.locator(".launch-stage").wait_for(state="detached")
    library = page.get_by_role("dialog", name="MONOLITH Projects & Templates")
    library.get_by_role("alert").get_by_text("Could not open the selected project", exact=False).wait_for()
    assert page.evaluate("mockRecorder.lastOpened") == managed
    library.get_by_role("button", name="Resume project").click()
    library.wait_for(state="hidden")
    page.get_by_role("tab", name="Lyrics", exact=True).click()
    lyrics = page.get_by_role("textbox", name="Project lyrics")
    assert lyrics.input_value() == "Home song"
    lyrics.fill("Unsaved line")
    lyrics.press("Control+o")
    row = library.locator(".session-row").get_by_text("Concert", exact=True)
    row.click()
    library.get_by_role("alert").get_by_text("Invalid MONOLITH manifest", exact=False).wait_for()
    assert not page.evaluate("mockRecorder.switchPrompts") and lyrics.input_value() == "Unsaved line"
    assert page.evaluate("mockRecorder.lastOpened") == managed
    page.evaluate("doc => { mockRecorder.documents[doc.bundle_dir] = doc; }", fixed)
    row.click()
    page.wait_for_function("mockRecorder.switchPrompts === 1")
    assert lyrics.input_value() == "Unsaved line" and library.is_visible()
    page.evaluate("mockRecorder.allowProjectSwitch = true")
    row.click()
    library.wait_for(state="hidden")
    assert lyrics.input_value() == "Live song" and page.evaluate("mockRecorder.lastOpened") == external
    lyrics.press("Control+o")
    library.locator(".session-row").get_by_text("Managed", exact=True).click()
    library.wait_for(state="hidden")
    assert lyrics.input_value() == "Home song"
    page.evaluate("doc => { mockRecorder.documents[mockRecorder.openFile] = doc; }", fixed)
    lyrics.press("Control+o")
    library.get_by_role("button", name="Open file…").click()
    library.wait_for(state="hidden")
    assert lyrics.input_value() == "Live song" and page.evaluate("mockRecorder.lastOpened") == external
    # Open folder must validate a non-project without offering to discard
    # the live draft. A complete renamed native project beats nearby imports.
    lyrics.fill("Unsaved before picker")
    lyrics.press("Control+o")
    page.evaluate("""() => Object.assign(mockRecorder, {
        openFolder: "External/Unknown", switchPrompts: 0, folderLoads: 0,
    })""")
    open_folder = library.get_by_role("button", name="Open folder…", exact=True)
    open_folder.click()
    library.get_by_role("alert").get_by_text("Open the original .mono", exact=False).wait_for()
    assert page.evaluate("!mockRecorder.switchPrompts && mockRecorder.folderLoads === 1")
    assert lyrics.input_value() == "Unsaved before picker" and page.evaluate("mockRecorder.lastOpened") == external
    renamed = "External/Renamed legacy"
    page.evaluate("""doc => {
        mockRecorder.documents[doc.bundle_dir] = doc;
        Object.assign(mockRecorder, {
            openFolder: doc.bundle_dir, markedProject: doc.bundle_dir,
            logicCandidates: ["Nearby.logicx"], flCandidates: ["Nearby.flp"], flLookups: 0, logicLookups: 0,
        });
    }""", {**good, "bundle_dir": renamed})
    open_folder.click()
    library.wait_for(state="hidden")
    assert lyrics.input_value() == "Home song" and page.evaluate("mockRecorder.lastOpened") == renamed
    assert page.evaluate("!mockRecorder.logicLookups && !mockRecorder.flLookups")
    for count, text in enumerate(("Legacy saved", "Legacy saved twice"), 1):
        lyrics.fill(text)
        lyrics.press("Control+s")
        page.wait_for_function("count => mockRecorder.saves.length === count", arg=count)
        assert page.evaluate("mockRecorder.saves.at(-1).manifest.session.notebook.lyrics") == text
    # Reach the real frontend importer, stopping at the native decoder
    # boundary so no foreign project is created in this routing test.
    lyrics.press("Control+o")
    for picked, target, is_folder in [
        ("External/Logic", "External/Logic/Test.logicx", True),
        ("External/Live.logicx", "External/Live.logicx", True),
        ("External/FL", "External/FL/Beat.flp", True),
        ("External/Beat.flp", "External/Beat.flp", False),
    ]:
        fl = target.endswith(".flp")
        page.evaluate("args => Object.assign(mockRecorder, args)", {
            "openFolder" if is_folder else "openFile": picked, "flReader": None, "logicReader": None,
            "logicCandidates": [] if fl else [target], "flCandidates": [target] if fl else [],
        })
        (open_folder if is_folder else library.get_by_role("button", name="Open file…")).click()
        page.wait_for_function("reader => !!mockRecorder[reader]", arg="flReader" if fl else "logicReader")
        assert page.evaluate("mockRecorder.flReader ?? mockRecorder.logicReader") == target
        assert lyrics.input_value() == "Legacy saved twice" and page.evaluate("mockRecorder.lastOpened") == renamed
    # A non-grid playhead on a fractional imported clip must split at
    # one shared boundary. Inspect the actual renderer-to-native payload.
    fractional = json.loads(good["project_json"])
    fractional["session"]["playheadBeat"] = 0
    track = next((t for t in fractional["tracks"] if t["kind"] == "midi"), fractional["tracks"][0])
    track["kind"] = "midi"
    fractional["regions"] = [{
        "id": "fractional-midi", "trackId": track["id"], "name": "Fractional MIDI",
        "kind": "midi", "startBeat": 0.733, "durationBeats": 3.583, "offsetBeats": 0.137,
        "clipGainDb": 0, "fadeInBeats": 0, "fadeOutBeats": 0, "fadeInCurve": 0,
        "fadeOutCurve": 0, "crossfadeOutBeats": 0, "muted": False, "color": track["color"],
        "midiNotes": [
            {"id": "cross", "pitch": 60, "velocity": 88, "startBeat": 0.3125, "durationBeats": 2},
            {"id": "late", "pitch": 62, "velocity": 96, "startBeat": 2.709, "durationBeats": 0.341},
        ],
    }]
    project_path = "External/Fractional MIDI.mono"
    original = json.dumps(fractional)
    page.evaluate("""([path, doc]) => {
        mockRecorder.openFolder = path;
        mockRecorder.markedProject = path;
        mockRecorder.documents[path] = { bundle_dir: path, project_json: doc, manifest_revision: 'f'.repeat(64) };
    }""", [project_path, original])
    open_folder.click()
    library.wait_for(state="hidden")
    selector = page.get_by_test_id("region-fractional-midi")
    selector.focus()  # Pointer-up inside a clip seeks to a separate snapped beat.
    graphs = page.evaluate("mockRecorder.graphs")
    page.evaluate("() => { mockRecorder.frame(-Infinity, false, 0); mockRecorder.frame(-Infinity, false, 1.8709); }")
    page.keyboard.press("Control+t")
    page.wait_for_function("count => mockRecorder.graphs > count && mockRecorder.session.regions.length === 2", arg=graphs)
    left, right = page.evaluate("mockRecorder.session.regions")
    assert abs(left["start_beat"] + left["duration_beats"] - right["start_beat"]) < 1e-9, (left, right)
    assert right["start_beat"] == 1.87, (left, right)  # unchanged once-only split snapping
    assert abs(right["start_beat"] + right["duration_beats"] - 4.316) < 1e-9
    assert abs(left["midi_notes"][0]["duration_beats"] + right["midi_notes"][0]["duration_beats"] - 2) < 1e-9
    assert abs(right["start_beat"] + right["midi_notes"][1]["start_beat"] - 3.442) < 1e-9
    page.evaluate("mockRecorder.frame(-Infinity, false, 2.6374)")
    page.keyboard.press("Control+t")
    page.wait_for_function("mockRecorder.session.regions.length === 3")
    page.keyboard.press("Control+z")
    page.wait_for_function("mockRecorder.session.regions.length === 2")
    page.keyboard.press("Control+z")
    page.wait_for_function("mockRecorder.session.regions.length === 1")
    page.keyboard.press("Control+Shift+z")
    page.wait_for_function("mockRecorder.session.regions.length === 2")
    page.keyboard.press("Control+Shift+z")
    page.wait_for_function("mockRecorder.session.regions.length === 3")
    assert page.evaluate("path => mockRecorder.documents[path].project_json", project_path) == original
    print("PASS fractional MIDI split: Ctrl+T, native payload continuity, repeated split, Undo/Redo, untouched source")
    page.close()
    browser.close()
server.shutdown()
