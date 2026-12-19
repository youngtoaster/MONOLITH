"""Prove exact installed preview visible on-screen and responds to transport/tempo."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import sys
from types import SimpleNamespace

p = Path(__file__).parents[1] / "android" / "installed-smoke.py"
spec = importlib.util.spec_from_file_location("installed_smoke", p)
smoke = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = smoke
spec.loader.exec_module(smoke)

# Android WebView's numeric EditText can combine its current value with
# the unchanged aria-label. Do not use substring clicks or static coordinates.
BPM_FIELD = re.compile(r"(?:(?:[1-9]\d{0,2})(?:\.\d+)?, )?Project BPM")


def find_bpm_editor(nodes):
    matching = [node for node in nodes if node.class_name == "android.widget.EditText"
                and node.enabled and (node.clickable or node.focusable)
                and any(BPM_FIELD.fullmatch(value) for value in (node.text, node.description))]
    return matching[0] if len(matching) == 1 else None


SETUP = "MONOLITH Workspace Setup"
PRIVATE_VAULT = "/data/user/0/com.monolith.daw.preview2/Monolith Projects"


def label(nodes, name):
    return next((node for node in nodes if node.exact(name)), None)


def finish_first_run(app):
    def setup_private():
        nodes = app.trees()
        return label(nodes, SETUP) and label(nodes, PRIVATE_VAULT)

    smoke.wait(setup_private, "first-run wizard with the fresh emulator app-private vault", 90)
    app.snapshot("01b-first-run-workspace")

    def initialize_visible():
        nodes = app.trees()
        initialize = smoke.control(nodes, "Initialize Projects Folder")
        if initialize:
            return initialize
        dialog = label(nodes, SETUP)
        if not dialog:
            return False
        # Swipe inside the visible Android dialog, not at a guessed button.
        x0, y0, x1, y1 = dialog.bounds
        x = (x0 + x1) // 2
        end = y0 + (y1 - y0) // 3
        start = y0 + (y1 - y0) * 4 // 5
        app.run("shell", "input", "swipe", str(x), str(start), str(x), str(end), "430")
        return False

    app.tap(smoke.wait(initialize_visible, "Initialize Projects Folder in the real scrollable wizard", 45))
    app.tap(smoke.wait(lambda: smoke.control(app.trees(), "Create project"),
                       "native Projects Hub default empty project creation", 90))

    def foreground_studio():
        nodes = app.trees()
        if label(nodes, SETUP):
            return False
        later = smoke.control(nodes, "Not now")
        if later and any("RIFF" in (node.text + node.description) for node in nodes):
            app.tap(later)
            return False
        return bool(label(nodes, "Arrange Timeline") and smoke.control(nodes, "Play")
                    and smoke.control(nodes, "Stop") and smoke.control(nodes, smoke.BPM_LABEL)
                    and smoke.app_view(nodes))

    # Two independent accessibility reads keep a briefly observable
    # background timeline from being counted as an interactable Studio.
    for _ in range(2):
        smoke.wait(foreground_studio, "foreground Arrange Timeline after first-run project creation", 65)


def edit_tempo_on_android(app):
    app.tap_control(smoke.BPM_LABEL)
    smoke.wait(lambda: find_bpm_editor(app.trees()), "one Android Project BPM numeric editor")
    app.run("shell", "input", "keyevent", "KEYCODE_MOVE_END")
    app.run("shell", "input", "keyevent", *("KEYCODE_DEL" for _ in range(12)))
    app.run("shell", "input", "text", "127")
    app.run("shell", "input", "keyevent", "KEYCODE_ENTER")
    app.wait_tempo("127")


def write_pass_receipt(apk, folder):
    evidence = [
        "01-immediately-after-launch.png", "01b-first-run-workspace.png",
        "02-studio-transport-ready.png",
        "03-tempo-edited-and-playing.png", "04-stopped-and-tempo-retained.png",
    ]
    for name in evidence:
        if not (folder / name).is_file():
            raise smoke.Failure("Required installed UI evidence screenshot is missing")
    with apk.open("rb") as file:
        sha256 = hashlib.file_digest(file, "sha256").hexdigest()
    if sha256 != os.environ["APK_EXPECTED_SHA256"]:
        raise smoke.Failure("Unexpected exact signed APK digest after test")
    data = {
        "sourceCommit": os.environ["APK_SOURCE_SHA"],
        "apkSha256": sha256,
        "asset": apk.name,
        "originalQaRun": int(os.environ["ANDROID_SIGNED_RUN_ID"]),
        "originalArtifact": int(os.environ["ANDROID_SIGNED_ARTIFACT_ID"]),
        "test": "exact-installed-studio-tempo-transport",
        "status": "passed",
        "screenshots": evidence,
    }
    with (folder / "studio-proof.json").open("x", encoding="utf-8") as handle:
        json.dump(data, handle, indent=2, sort_keys=True)
        handle.write("\n")


apk, serial, folder = sys.argv[1:]
app = smoke.Emulator(SimpleNamespace(serial=serial, adb="adb",
    package="com.monolith.daw.preview2", artifacts=Path(folder)))
try:
    app.install(Path(apk), reinstall=False)
    app.launch()
    # First capture occurs before the first UIAutomator invocation to
    # distinguish startup/repaint from a dead emulator after accessibility.
    app.snapshot("01-immediately-after-launch")
    print("Captured rendered Android screen before accessibility probe", flush=True)
    finish_first_run(app)
    app.snapshot("02-studio-transport-ready")
    edit_tempo_on_android(app)
    app.tap_control("Play")
    smoke.wait(lambda: smoke.control(app.trees(), "Pause"), "Play visibly changes to Pause")
    app.snapshot("03-tempo-edited-and-playing")
    app.tap_control("Stop")
    smoke.wait(lambda: smoke.control(app.trees(), "Play"), "Stop visibly restores Play")
    app.wait_tempo("127")
    app.snapshot("04-stopped-and-tempo-retained")
    write_pass_receipt(Path(apk), Path(folder))
    print("PASS exact installed Android Studio rendered, tempo edited to 127, Play/Pause/Stop verified")
except smoke.Failure as exc:
    print(f"EXACT STUDIO PROOF FAILED: {exc}", file=sys.stderr)
    app.collect_failure()
    sys.exit(1)
finally:
    try:
        app.run("shell", "rm", "-f", app.remote, timeout=4, permit_error=True)
    except smoke.Failure:
        pass
