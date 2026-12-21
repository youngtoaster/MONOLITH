#!/usr/bin/env python3
"""Run a real installed MONOLITH UI smoke on a disposable Android emulator only."""
from __future__ import annotations

import argparse
from dataclasses import dataclass
from pathlib import Path
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from uuid import uuid4

BOUNDS = re.compile(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]")
SIZE = re.compile(r"(Physical|Override) size: (\d+)x(\d+)")
PACKAGE = re.compile(r"[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+\Z", re.ASCII)
ACTIVITY = re.compile(r"[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+/(?:\.)?[A-Za-z][\w.$]*\Z", re.ASCII)
BPM_LABEL = re.compile(r"Tempo [\d.]+ BPM, click to edit")


class Failure(RuntimeError):
    """A missing gate, never a quiet pass."""


def geometry(raw: str) -> tuple[int, int]:
    sizes = {label: (int(w), int(h)) for label, w, h in SIZE.findall(raw)}
    result = sizes.get("Override", sizes.get("Physical"))
    if not result or min(result) < 100:
        raise Failure("Could not read usable Android display geometry")
    return result


@dataclass(frozen=True)
class Node:
    bounds: tuple[int, int, int, int]
    text: str
    description: str
    class_name: str
    clickable: bool
    enabled: bool
    focusable: bool

    @property
    def width(self) -> int:
        return self.bounds[2] - self.bounds[0]

    @property
    def height(self) -> int:
        return self.bounds[3] - self.bounds[1]

    @property
    def center(self) -> tuple[int, int]:
        x0, y0, x1, y1 = self.bounds
        return (x0 + x1) // 2, (y0 + y1) // 2

    def exact(self, name: str) -> bool:
        return name in (self.text, self.description)


def nodes_from_dump(data: str, package: str) -> list[Node]:
    if len(data) > 4_000_000 or "<!DOCTYPE" in data:
        raise Failure("Unexpected Android accessibility payload")
    try:
        root = ET.fromstring(data)
    except ET.ParseError as error:
        raise Failure("Android accessibility output was not XML") from error
    if root.tag != "hierarchy":
        raise Failure("Android accessibility output was not an app hierarchy")
    result = []
    for entry in root.iter("node"):
        if entry.get("package") != package or entry.get("visible-to-user") == "false":
            continue
        match = BOUNDS.fullmatch(entry.get("bounds", ""))
        if not match:
            continue
        bounds = tuple(map(int, match.groups()))
        if bounds[0] >= bounds[2] or bounds[1] >= bounds[3]:
            continue
        result.append(Node(bounds, entry.get("text", ""), entry.get("content-desc", ""),
                           entry.get("class", ""), entry.get("clickable") == "true",
                           entry.get("enabled") == "true", entry.get("focusable") == "true"))
    return result


def control(nodes: list[Node], name: str | re.Pattern[str]) -> Node | None:
    match = (lambda node: node.exact(name)) if isinstance(name, str) else (
        lambda node: any(name.fullmatch(value) for value in (node.text, node.description)))
    return next((node for node in nodes if node.enabled and
                 (node.clickable or node.focusable) and match(node)), None)


def field_control(nodes: list[Node], label: str) -> Node | None:
    # Android WebView can merge the value and accessible name in EditText.
    return control([n for n in nodes if n.class_name == "android.widget.EditText"],
                   re.compile(r"(?:.*, )?" + re.escape(label)))


def app_view(nodes: list[Node]) -> tuple[int, int]:
    webviews = [node for node in nodes if node.class_name == "android.webkit.WebView"]
    if not webviews:
        raise Failure("MONOLITH WebView is not visible in Android accessibility")
    best = max(webviews, key=lambda item: item.width * item.height)
    return best.width, best.height


def wait(check, description: str, timeout: int = 25):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        try:
            result = check()
            if result is not None and result is not False:
                return result
        except Failure:
            pass
        time.sleep(0.4)
    raise Failure(f"Timed out: {description}")


class Emulator:
    def __init__(self, options):
        if not re.fullmatch(r"emulator-\d+", options.serial):
            raise Failure("This smoke only accepts an explicitly selected disposable emulator serial")
        if not PACKAGE.fullmatch(options.package):
            raise Failure("Invalid Android application ID")
        self.command = [options.adb, "-s", options.serial]
        self.package = options.package
        self.artifacts = options.artifacts
        self.last_launch = ""
        self.remote = f"/data/local/tmp/monolith-qa-{uuid4().hex}.xml"

    def run(self, *args: str, timeout: int = 20, binary: bool = False, permit_error: bool = False):
        try:
            result = subprocess.run([*self.command, *args], check=False, capture_output=True, timeout=timeout)
        except (OSError, subprocess.TimeoutExpired) as error:
            raise Failure(f"ADB command unavailable or timed out: {' '.join(args[:2])}") from error
        if result.returncode and not permit_error:
            # Only print the action name, not raw log or emulator content.
            raise Failure(f"ADB failed: {' '.join(args[:2])}")
        return result.stdout if binary else result.stdout.decode("utf-8", "replace")

    def trees(self) -> list[Node]:
        reply = self.run("shell", "uiautomator", "dump", "--compressed", self.remote, timeout=15)
        if "dumped to:" not in reply.lower():
            raise Failure("Android accessibility did not return a fresh hierarchy")
        raw = self.run("exec-out", "cat", self.remote)
        result = nodes_from_dump(raw, self.package)
        if not result:
            raise Failure("MONOLITH is not visible to Android accessibility")
        return result

    def tap(self, button: Node) -> None:
        x, y = button.center
        self.run("shell", "input", "tap", str(x), str(y))

    def tap_control(self, name: str | re.Pattern[str]) -> None:
        self.tap(wait(lambda: control(self.trees(), name), f"control {name}"))

    def snapshot(self, name: str) -> None:
        if not self.artifacts:
            return
        image = self.run("exec-out", "screencap", "-p", binary=True)
        if not image.startswith(b"\x89PNG\r\n\x1a\n") or len(image) < 500:
            raise Failure("The emulator screenshot was not a usable PNG")
        self.artifacts.mkdir(parents=True, exist_ok=True)
        (self.artifacts / f"{name}.png").write_bytes(image)

    def collect_failure(self) -> None:
        if not self.artifacts:
            return
        self.artifacts.mkdir(parents=True, exist_ok=True)

        def capture(name, get):
            # Preserve independent evidence if one signal (such as UIAutomator)
            # fails because a process is hung or the emulator is shutting down.
            try:
                (self.artifacts / name).write_text(get()[-180_000:], encoding="utf-8")
            except (Failure, OSError):
                pass

        try:
            self.snapshot("failure")
        except (Failure, OSError):
            pass
        capture("launcher.txt", lambda: self.last_launch)
        capture("foreground.txt", lambda: self.foreground_diagnostic())
        capture("app-logcat.txt", lambda: self.app_log_diagnostic())
        capture("accessibility.txt", lambda: self.accessibility_diagnostic())

    def foreground_diagnostic(self) -> str:
        details = []
        for service, scope in (("activity", "activities"), ("window", "windows")):
            raw = self.run("shell", "dumpsys", service, scope, timeout=8, permit_error=True)
            details.extend(line.strip() for line in raw.splitlines() if any(
                marker in line for marker in (
                    "mResumedActivity", "topResumedActivity", "mCurrentFocus", "mFocusedApp"
                )))
        return "\n".join(details) + "\n"

    def app_log_diagnostic(self) -> str:
        # Package UID captures native/Chromium diagnostics across process
        # death; lifecycle/crash events are emitted by the system, so filter
        # those separately by exact app package (not all emulator log contents).
        listing = self.run("shell", "pm", "list", "packages", "-U", self.package,
                           timeout=8, permit_error=True)
        match = re.search(r"^package:" + re.escape(self.package) + r" uid:(\d+)\s*$", listing, re.M)
        app_log = self.run("logcat", "-d", "-b", "main,system,crash", "--uid", match.group(1),
                           "-t", "500", timeout=8, permit_error=True) if match else "No app UID found.\n"
        events = self.run("logcat", "-d", "-b", "events", "-t", "1600", timeout=8, permit_error=True)
        token = re.compile(r"(?<![A-Za-z0-9_.])" + re.escape(self.package) + r"(?![A-Za-z0-9_.])")
        app_events = [line for line in events.splitlines() if token.search(line)]
        return app_log + "\nPackage-matched lifecycle events:\n" + "\n".join(app_events) + "\n"

    def accessibility_diagnostic(self) -> str:
        reply = self.run("shell", "uiautomator", "dump", "--compressed", self.remote, timeout=10)
        if "dumped to:" not in reply.lower():
            return "No fresh Android accessibility hierarchy.\n"
        raw = self.run("exec-out", "cat", self.remote, timeout=8)
        nodes = nodes_from_dump(raw, self.package)
        packages = sorted(set(re.findall(r' package="([A-Za-z0-9_.]+)"', raw)))
        lines = ["Packages in visible hierarchy: " + ", ".join(packages)]
        lines.extend(f"{n.class_name} {n.bounds} enabled={n.enabled} "
                     f"label={n.text or n.description!r}" for n in nodes[:300])
        return "\n".join(lines) + "\n"

    def install(self, apk: Path, reinstall: bool) -> None:
        if self.run("get-state").strip() != "device":
            raise Failure("The selected emulator is not online")
        wait(lambda: self.run("shell", "getprop", "sys.boot_completed").strip() == "1", "Android boot", 90)
        existing = self.run("shell", "pm", "path", self.package, permit_error=True)
        if existing.strip() and not reinstall:
            raise Failure("Use a fresh emulator or explicitly allow replacing an existing test install")
        args = ["install"] + (["-r"] if reinstall else []) + [str(apk.resolve())]
        if "Success" not in self.run(*args, timeout=120):
            raise Failure("Android did not install the APK")
        if not self.run("shell", "pm", "path", self.package).startswith("package:"):
            raise Failure("APK did not install as the requested application ID")

    def launch(self) -> None:
        package = self.package
        candidates = self.run("shell", "cmd", "package", "resolve-activity", "--brief",
                              "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER",
                              "-p", package).splitlines()
        launch = next((candidate.strip() for candidate in reversed(candidates)
                       if candidate.startswith(package + "/") and ACTIVITY.fullmatch(candidate.strip())), None)
        if not launch:
            raise Failure("Could not resolve the APK's own launcher Activity")
        output = self.run("shell", "am", "start", "-W", "-n", launch, timeout=40)
        self.last_launch = output
        if "Status: ok" not in output:
            raise Failure("Android did not start MONOLITH's launcher Activity")

    def session_controls(self) -> list[Node]:
        # A transient timeline is exposed while the initial workspace scan runs.
        dismissed_home = False
        last_close = None
        def ready():
            nonlocal dismissed_home, last_close
            nodes = self.trees()
            for action in ("Skip Setup", "Not now"):
                close = control(nodes, action)
                if close:
                    self.tap(close)
                    return False
            # Android may flatten the dialog label and only expose its child controls.
            home_labels = ("MONOLITH Projects & Templates", "Project library", "Studio home",
                           "My studio", "New project", "Search library", "Resume project")
            if any(node.exact(label) for node in nodes for label in home_labels):
                dismiss = control(nodes, "Close modal")
                if dismiss and dismiss.bounds != last_close:
                    last_close = dismiss.bounds
                    return False
                if dismiss and not dismissed_home:
                    self.snapshot("studio-home")
                    self.tap(dismiss)
                    dismissed_home = True
                return False
            return nodes if (dismissed_home and control(nodes, BPM_LABEL) and control(nodes, "Play")
                             and control(nodes, "Stop") and app_view(nodes)) else False
        return wait(ready, "app finish loading with accessible transport", 130)

    def edit_tempo(self, bpm: str) -> None:
        self.tap_control(BPM_LABEL)
        wait(lambda: field_control(self.trees(), "Project BPM"), "tempo editor")
        self.run("shell", "input", "keyevent", "KEYCODE_MOVE_END")
        self.run("shell", "input", "keyevent", *("KEYCODE_DEL" for _ in range(12)))
        self.run("shell", "input", "text", bpm)
        self.run("shell", "input", "keyevent", "KEYCODE_ENTER")
        self.wait_tempo(bpm)

    def wait_tempo(self, bpm: str) -> None:
        expected = f"Tempo {bpm}.0 BPM, click to edit"
        wait(lambda: control(self.trees(), expected), f"the unchanged fixture tempo ({bpm} BPM)")

    def transport(self) -> None:
        # The soft keyboard and system bars can resize the WebView on commit.
        # Tap only after two fresh reads agree on Play's screen coordinates.
        previous = None
        def stable_play():
            nonlocal previous
            button = control(self.trees(), "Play")
            stable = button and previous == button.bounds
            previous = button.bounds if button else None
            return button if stable else False
        self.tap(wait(stable_play, "stable Play target", 40))
        time.sleep(1)
        self.snapshot("transport-tap")
        time.sleep(2)
        self.snapshot("transport-playing")
        def pause_visible():
            try:
                nodes = self.trees()
            except Failure as exc:
                print("Transport accessibility:", exc)
                return False
            print("Transport controls:", [n.text or n.description for n in nodes
                   if n.exact("Play") or n.exact("Pause") or "Playback unavailable" in n.text])
            return control(nodes, "Pause")
        wait(pause_visible, "Play changes transport to Pause", 45)
        self.tap_control("Stop")
        wait(lambda: control(self.trees(), "Play"), "Stop returns transport to Play")

    def save_reopen(self, bpm: str) -> None:
        title = "AndroidQAFixture" + uuid4().hex[:8]
        self.tap_control("Save Project")
        def project_name():
            nodes = self.trees()
            field = field_control(nodes, "Project Name")
            if field:
                return field
            # WebView sometimes exposes the HTML label and its input separately.
            fields = [n for n in nodes if n.class_name == "android.widget.EditText" and n.enabled]
            if len(fields) == 1 and any(n.exact("Project Name") for n in nodes):
                return fields[0]
            return None
        field = wait(project_name, "name first saved project", 35)
        self.tap(field)
        self.run("shell", "input", "keyevent", "KEYCODE_MOVE_END")
        self.run("shell", "input", "keyevent", *("KEYCODE_DEL" for _ in range(40)))
        self.run("shell", "input", "text", title)
        self.run("shell", "input", "keyevent", "KEYCODE_ENTER")

        def visible_title():
            nodes = self.trees()
            return control(nodes, "Play") and any(
                n.exact(title) and "EditText" not in n.class_name for n in nodes
            ) and not field_control(nodes, "Project Name")

        wait(visible_title, "saved fixture title in the timeline", 35)
        self.wait_tempo(bpm)
        self.snapshot("saved-fixture")

        self.run("shell", "am", "force-stop", self.package)
        wait(lambda: self.run("shell", "pidof", self.package, permit_error=True).strip() == "",
             "confirmed application process stop")
        self.launch()
        self.tap_control("Resume project")
        wait(visible_title, "same named project reopened from native storage", 45)
        self.wait_tempo(bpm)
        self.transport()
        self.snapshot("reopened-fixture")
        print("PASS Android Emulator saved project, process restart, exact project and tempo reopened")

    def posture(self, mode: str) -> None:
        result = self.run("emu", mode)
        if "OK" not in result.splitlines() or "KO:" in result:
            raise Failure(f"Android Emulator does not support {mode} on this device profile")

    def capture_size(self) -> tuple[int, int]:
        # wm size attests device geometry; the in-app WebView geometry is the
        # fold gate, independently of density overrides and system chrome.
        geometry(self.run("shell", "wm", "size"))
        return app_view(self.trees())

    def fold_roundtrip(self, bpm: str) -> None:
        self.posture("unfold")
        time.sleep(1.2)
        unfolded = wait(self.capture_size, "unfolded in-app display geometry")
        self.wait_tempo(bpm)
        self.snapshot("fold-unfolded")
        self.posture("fold")
        def narrower():
            size = self.capture_size()
            return size if size[0] + 64 < unfolded[0] else False
        folded = wait(narrower, "fold command yields a genuinely narrower cover WebView", 40)
        self.wait_tempo(bpm)
        self.transport()
        self.snapshot("fold-cover")
        self.posture("unfold")
        def wider():
            size = self.capture_size()
            return size if size[0] >= folded[0] + 64 and abs(size[0] - unfolded[0]) <= 16 else False
        restored = wait(wider, "unfold command restores the large WebView", 40)
        self.wait_tempo(bpm)
        self.transport()
        print(f"PASS Android Emulator real fold/unfold: cover={folded}, inner={restored}, unsaved tempo retained")

    def rotate_roundtrip(self, bpm: str) -> None:
        previous = {key: self.run("shell", "settings", "get", "system", key).strip()
                    for key in ("accelerometer_rotation", "user_rotation")}
        portrait = self.capture_size()
        if portrait[0] >= portrait[1]:
            raise Failure("Phone rotation proof requires initially portrait geometry")
        try:
            self.run("shell", "settings", "put", "system", "accelerometer_rotation", "0")
            self.run("shell", "settings", "put", "system", "user_rotation", "1")
            def landscape():
                size = self.capture_size()
                return size if size[0] > size[1] else False
            wait(landscape, "phone applies rotation to landscape", 30)
            self.wait_tempo(bpm)
            self.transport()
            self.snapshot("phone-landscape")
            self.run("shell", "settings", "put", "system", "user_rotation", "0")
            def back():
                size = self.capture_size()
                return size if size[1] > size[0] else False
            wait(back, "phone applies rotation back to portrait", 30)
            self.wait_tempo(bpm)
            self.transport()
            print("PASS Android Emulator portrait → landscape → portrait retains unsaved tempo")
        finally:
            for key, value in previous.items():
                if value in {"0", "1", "2", "3"}:
                    self.run("shell", "settings", "put", "system", key, value, permit_error=True)
                elif value == "null":
                    self.run("shell", "settings", "delete", "system", key, permit_error=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apk", type=Path, required=True)
    parser.add_argument("--serial", required=True, help="A disposable Android Emulator such as emulator-5554")
    parser.add_argument("--package", default="com.monolith.daw")
    parser.add_argument("--adb", default="adb")
    parser.add_argument("--profile", choices=("phone", "fold"), required=True)
    parser.add_argument("--rotate", action="store_true", help="Additionally prove Android phone rotation")
    parser.add_argument("--save-reopen", action="store_true", help="Require native save and reopening after force-stop on a fresh emulator")
    parser.add_argument("--allow-reinstall", action="store_true", help="Only for an emulator with disposable test data")
    parser.add_argument("--artifacts", type=Path)
    args = parser.parse_args()
    if not args.apk.is_file():
        parser.error("the APK file does not exist")
    if args.rotate and args.profile != "phone":
        parser.error("--rotate is only valid for --profile phone")
    target = None
    try:
        target = Emulator(args)
        target.install(args.apk, args.allow_reinstall)
        target.launch()
        target.session_controls()
        target.edit_tempo("127")
        target.transport()
        target.snapshot("phone-portrait" if args.profile == "phone" else "fold-initial")
        print("PASS Android Emulator installed APK launch, explicit Play/Pause/Stop UI and unsaved tempo edit")
        if args.profile == "fold":
            target.fold_roundtrip("127")
        if args.rotate:
            target.rotate_roundtrip("127")
        if args.save_reopen:
            target.save_reopen("127")
        return 0
    except Failure as error:
        print(f"ANDROID SMOKE FAILED: {error}", file=sys.stderr)
        if target:
            target.collect_failure()
            if target.artifacts:
                report = target.artifacts / "accessibility.txt"
                if report.is_file():
                    print(report.read_text(encoding="utf-8")[:6000], file=sys.stderr)
        return 1
    finally:
        if target:
            try:
                target.run("shell", "rm", "-f", target.remote, permit_error=True)
            except Failure:
                pass


if __name__ == "__main__":
    raise SystemExit(main())
