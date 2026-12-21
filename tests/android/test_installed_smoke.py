import importlib.util
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

loader = importlib.util.spec_from_file_location("android_smoke", Path(__file__).with_name("installed-smoke.py"))
smoke = importlib.util.module_from_spec(loader)
sys.modules[loader.name] = smoke
loader.loader.exec_module(smoke)

PACKAGE = "com.monolith.daw"
FIXTURE = f"""<hierarchy rotation="0">
<node package="unrelated.app" class="android.widget.Button" clickable="true" enabled="true"
 text="Stop" content-desc="" bounds="[3,4][95,24]"/>
<node package="{PACKAGE}" class="android.webkit.WebView" clickable="false" enabled="true"
 text="" content-desc="" bounds="[0,35][1080,2230]">
 <node package="{PACKAGE}" class="android.widget.Button" clickable="true" enabled="true"
 text="" content-desc="Play" bounds="[34,90][136,164]"/>
 <node package="{PACKAGE}" class="android.widget.Button" clickable="true" enabled="false"
 text="" content-desc="Stop" bounds="[143,90][251,164]"/>
 <node package="{PACKAGE}" class="android.widget.Button" clickable="true" enabled="true"
 text="" content-desc="Tempo 127.0 BPM, click to edit" bounds="[283,90][351,164]"/>
 <node package="{PACKAGE}" class="android.widget.Button" clickable="true" enabled="true" visible-to-user="false"
 text="No" content-desc="" bounds="[283,90][351,164]"/>
</node>
</hierarchy>"""


class SmokeUnitTests(unittest.TestCase):
    def test_webview_labeled_input(self):
        xml = FIXTURE.replace("android.widget.Button", "android.widget.EditText").replace(
            'content-desc="Play"', 'text-alt="" content-desc="140.0, Project BPM"')
        nodes = smoke.nodes_from_dump(xml, PACKAGE)
        self.assertEqual(smoke.field_control(nodes, "Project BPM").center, (85, 127))
        self.assertIsNone(smoke.field_control(nodes, "BPM"))

    def test_flattened_home_opens_transport(self):
        home = FIXTURE.replace('content-desc="Play"', 'content-desc="My studio"').replace(
            'Tempo 127.0 BPM, click to edit', 'Close modal')
        editor = FIXTURE.replace('enabled="false"', 'enabled="true"')
        device = Mock()
        device.trees.side_effect = [smoke.nodes_from_dump(xml, PACKAGE) for xml in (editor, home, home, editor)]
        with patch.object(smoke.time, "sleep"):
            smoke.Emulator.session_controls(device)
        device.tap.assert_called_once()
        self.assertTrue(device.tap.call_args.args[0].exact("Close modal"))

    def test_wm_geometry_prefers_effective_override(self):
        self.assertEqual(smoke.geometry("Physical size: 1080x2400\nOverride size: 720x1600"), (720, 1600))
        self.assertEqual(smoke.geometry("Physical size: 2400x1080"), (2400, 1080))
        with self.assertRaises(smoke.Failure):
            smoke.geometry("cannot query")

    def test_only_exact_visible_enabled_controls_from_this_app(self):
        nodes = smoke.nodes_from_dump(FIXTURE, PACKAGE)
        self.assertEqual(len(nodes), 4)
        self.assertEqual(smoke.control(nodes, "Play").center, (85, 127))
        self.assertIsNone(smoke.control(nodes, "Stop"))
        self.assertIsNone(smoke.control(nodes, "Pla"))
        self.assertIsNotNone(smoke.control(nodes, smoke.BPM_LABEL))
        self.assertEqual(smoke.app_view(nodes), (1080, 2195))

    def test_invalid_dump_and_non_emulator_are_refused(self):
        flags = SimpleNamespace(package=PACKAGE, serial="physical-test-device", adb="adb", artifacts=None)
        with self.assertRaises(smoke.Failure):
            smoke.Emulator(flags)
        for raw in ("invalid xml", "<hierarchy><invalid>", "<other/>",
                    '<!DOCTYPE hierarchy><hierarchy/>'):
            with self.assertRaises(smoke.Failure):
                smoke.nodes_from_dump(raw, PACKAGE)

    def test_nonfolding_profile_is_not_allowed_to_pass(self):
        flags = SimpleNamespace(package=PACKAGE, serial="emulator-5554", adb="adb", artifacts=None)
        probe = smoke.Emulator(flags)
        probe.capture_size = Mock(return_value=(1200, 1800))
        probe.posture = Mock()
        probe.wait_tempo = Mock()
        probe.snapshot = Mock()
        with patch.object(smoke.time, "sleep"), patch.object(smoke, "wait") as wait:
            def check_once(check, description, _timeout=25):
                value = check()
                if value is False:
                    raise smoke.Failure(description)
                return value
            wait.side_effect = check_once
            with self.assertRaisesRegex(smoke.Failure, "narrower cover"):
                probe.fold_roundtrip("127")

    def test_diagnostic_uses_app_uid_and_only_matching_lifecycle_events(self):
        flags = SimpleNamespace(package=PACKAGE, serial="emulator-5554", adb="adb", artifacts=None)
        probe = smoke.Emulator(flags)
        probe.run = Mock(side_effect=[
            f"package:{PACKAGE} uid:10475\npackage:{PACKAGE}.other uid:10476\n",
            "App runtime evidence",
            f"am_crash [{PACKAGE},broken]\nam_anr [{PACKAGE}.other,unrelated]\n"
            "am_anr [com.google.android.apps.messaging,unrelated]\n",
        ])
        details = probe.app_log_diagnostic()
        self.assertIn("App runtime evidence", details)
        self.assertIn(f"am_crash [{PACKAGE},broken]", details)
        self.assertNotIn("unrelated", details)
        self.assertIn("10475", probe.run.call_args_list[1].args)

    def test_emulator_process_refusal_is_not_hidden(self):
        flags = SimpleNamespace(package=PACKAGE, serial="emulator-5554", adb="adb", artifacts=None)
        probe = smoke.Emulator(flags)
        error = subprocess.CompletedProcess([], 1, b"", b"private debug output")
        with patch.object(smoke.subprocess, "run", return_value=error):
            with self.assertRaisesRegex(smoke.Failure, "^ADB failed: shell wm$"):
                probe.run("shell", "wm", "size")


if __name__ == "__main__":
    unittest.main()
