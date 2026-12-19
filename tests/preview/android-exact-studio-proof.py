"""Prove exact installed preview visible on-screen and responds to transport/tempo."""
import importlib.util
from pathlib import Path
import sys
from types import SimpleNamespace

p = Path(__file__).parents[1] / "android" / "installed-smoke.py"
spec = importlib.util.spec_from_file_location("installed_smoke", p)
smoke = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = smoke
spec.loader.exec_module(smoke)

apk, serial, folder = sys.argv[1:]
app = smoke.Emulator(SimpleNamespace(serial=serial, adb="adb",
    package="com.monolith.daw.preview", artifacts=Path(folder)))
try:
    app.install(Path(apk), reinstall=False)
    app.launch()
    # First capture occurs before the first UIAutomator invocation to
    # distinguish startup/repaint from a dead emulator after accessibility.
    app.snapshot("01-immediately-after-launch")
    print("Captured rendered Android screen before accessibility probe", flush=True)
    app.session_controls()
    app.snapshot("02-studio-transport-ready")
    app.edit_tempo("127")
    app.tap_control("Play")
    smoke.wait(lambda: smoke.control(app.trees(), "Pause"), "Play visibly changes to Pause")
    app.snapshot("03-tempo-edited-and-playing")
    app.tap_control("Stop")
    smoke.wait(lambda: smoke.control(app.trees(), "Play"), "Stop visibly restores Play")
    app.wait_tempo("127")
    app.snapshot("04-stopped-and-tempo-retained")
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
