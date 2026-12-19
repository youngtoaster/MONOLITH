import importlib.util
from pathlib import Path
import unittest

script = Path(__file__).resolve().parents[2] / "scripts" / "check-android-preview.py"
spec = importlib.util.spec_from_file_location("preview_check", script)
preview = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preview)


class Policy(unittest.TestCase):
    def test_only_isolated_preview_identity(self):
        good = "package: name='com.monolith.daw.preview2' versionCode='3003060' versionName='3.3.60'\napplication-label:'MONOLITH'\nlaunchable-activity: name='com.monolith.daw.MainActivity'  label='MONOLITH' icon=''\n"
        preview.verify_preview_manifest(good)
        preview.verify_preview_manifest(good.replace("  label", " label"))
        for bad in [
            good.replace(".preview2", ""), good.replace(".preview2", ".preview"), good.replace("3003060", "3003058"),
            good.replace("3.3.60", "3.3.58"), good.replace("application-label:'MONOLITH'", "application-label:'MONOLITH Preview'"),
            good.replace(" label='MONOLITH'", " label='MONOLITH Preview'"),
            good.replace("com.monolith.daw.MainActivity", "com.monolith.daw.preview.MainActivity"),
            good + "application-debuggable\n",
            good.replace("  label='MONOLITH'", "  label=''"),
            good.replace("  label='MONOLITH'", "\nlabel='MONOLITH'"),
            good + "launchable-activity: name='com.monolith.daw.MainActivity'  label='MONOLITH' icon=''\n",
        ]:
            with self.assertRaises(ValueError):
                preview.verify_preview_manifest(bad)


if __name__ == "__main__":
    unittest.main()
