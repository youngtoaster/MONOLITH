from pathlib import Path
import struct
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZipFile

import installed_smoke
import verify_apk
import verify_native_graph

BADGING = """package: name='com.monolith.monolink' versionCode='1' versionName='0.1.0'
application-label:'MONOLINK'
launchable-activity: name='com.monolith.monolink.MainActivity'  label='MONOLINK' icon=''
"""
LAN_BADGING = BADGING + """uses-permission: name='android.permission.INTERNET'
uses-permission: name='android.permission.ACCESS_NETWORK_STATE'
"""


def elf(machine, alignment=16384):
    header = bytearray(64)
    header[:7] = b"\x7fELF\x02\x01\x01"
    struct.pack_into("<HH", header, 16, 3, machine)
    struct.pack_into("<Q", header, 32, 64)
    struct.pack_into("<HH", header, 54, 56, 1)
    return header + struct.pack("<IIQQQQQQ", 1, 0, 0, 0, 0, 1, 1, alignment)


class PackageTests(unittest.TestCase):
    def test_package_and_strict_permissions(self):
        self.assertEqual(verify_apk.verify_badging(BADGING, "shell"), ("1", "0.1.0"))
        self.assertEqual(verify_apk.verify_badging(LAN_BADGING, "lan"), ("1", "0.1.0"))
        for line in ("uses-permission-sdk-23: name='android.permission.RECORD_AUDIO'",
                     "uses-permission: name='android.permission.CAMERA'",
                     "uses-permission: name='android.permission.READ_MEDIA_AUDIO'",
                     "application-debuggable"):
            with self.subTest(line=line), self.assertRaises(ValueError):
                verify_apk.verify_badging(LAN_BADGING + line, "lan")
        with self.assertRaisesRegex(ValueError, "not interchangeable"):
            verify_apk.verify_badging(BADGING.replace("com.monolith.monolink", "com.monolith.daw"), "shell")

    def test_application_and_launcher_labels_and_aapt_padding_are_exact(self):
        self.assertEqual(verify_apk.verify_badging(BADGING.replace("  label=", " label="), "shell"),
                         ("1", "0.1.0"))
        self.assertEqual(verify_apk.verify_badging(BADGING.replace("  label=", "\tlabel="), "shell"),
                         ("1", "0.1.0"))
        with self.assertRaisesRegex(ValueError, "exactly one launcher"):
            verify_apk.verify_badging(BADGING + "launchable-activity: name='malformed'\n", "shell")
        for wrong in (
            BADGING.replace("application-label:'MONOLINK'", "application-label:'MonoLink'"),
            BADGING.replace(" label='MONOLINK'", " label='MonoLink'"),
            BADGING.replace(" label='MONOLINK'", " label=''"),
            BADGING.replace("application-label:'MONOLINK'", "application-label:'MONOLINK QA'"),
        ):
            with self.subTest(badging=wrong), self.assertRaisesRegex(ValueError, "label MONOLINK"):
                verify_apk.verify_badging(wrong, "shell")

    def test_receiver_permission_is_exact_and_signature_only(self):
        permission = verify_apk.ANDROIDX_RECEIVER_PERMISSION
        badge = f"uses-permission: name='{permission}'\n"
        declaration = ("N: android=http://schemas.android.com/apk/res/android\n"
                       "  E: manifest (line=1)\n"
                       "    E: permission (line=3)\n"
                       f'      A: android:name(0x01010003)="{permission}" (Raw: "{permission}")\n'
                       "      A: android:protectionLevel(0x01010009)=(type 0x11)0x2\n")
        self.assertEqual(verify_apk.verify_badging(LAN_BADGING + badge, "lan",
                         manifest_tree=declaration), ("1", "0.1.0"))
        for text, tree in ((badge, ""), (badge, declaration.replace("0x2\n", "0x1\n")),
                           (badge, declaration.replace("0x2\n", "0x12\n")),
                           (badge, declaration + declaration[declaration.index("    E: permission"):]),
                           (badge, declaration.replace("    E: permission", "    E: application\n      E: permission")),
                           (badge, declaration.replace(permission, "com.monolith.daw.similar")),
                           (badge + badge, declaration),
                           (badge.replace("uses-permission:", "uses-permission-sdk-23:"), declaration)):
            with self.subTest(text=text, tree=tree), self.assertRaises(ValueError):
                verify_apk.verify_badging(LAN_BADGING + text, "lan", manifest_tree=tree)
        with self.assertRaises(ValueError):
            verify_apk.verify_badging(LAN_BADGING + badge +
                                      "uses-permission: name='android.permission.RECORD_AUDIO'\n",
                                      "lan", manifest_tree=declaration)

    def test_aapt2_36_namespace_and_flags_from_real_compiled_manifest(self):
        # AAPT2 36.0.0 output excerpt from the compiled standalone MonoLink APK.
        permission = verify_apk.ANDROIDX_RECEIVER_PERMISSION
        tree = (
            "N: android=http://schemas.android.com/apk/res/android (line=2)\n"
            "  E: manifest (line=2)\n"
            '    A: package="com.monolith.monolink" (Raw: "com.monolith.monolink")\n'
            "      E: permission (line=14)\n"
            f'        A: http://schemas.android.com/apk/res/android:name(0x01010003)="{permission}" (Raw: "{permission}")\n'
            "        A: http://schemas.android.com/apk/res/android:protectionLevel(0x01010009)=0x00000002\n"
            "      E: uses-permission (line=18)\n"
            f'        A: http://schemas.android.com/apk/res/android:name(0x01010003)="{permission}" (Raw: "{permission}")\n'
        )
        badge = LAN_BADGING + f"uses-permission: name='{permission}'\n"
        self.assertEqual(verify_apk.verify_badging(badge, "lan", manifest_tree=tree), ("1", "0.1.0"))
        for output in ("0x00000000", "0x00000001", "0x00000012", "@0x00000002", '"2"'):
            with self.subTest(level=output), self.assertRaises(ValueError):
                verify_apk.verify_badging(badge, "lan", manifest_tree=tree.replace("0x00000002", output))
        with self.assertRaises(ValueError):
            verify_apk.verify_badging(badge, "lan", manifest_tree=tree.replace("0x01010009", "0x01010003"))

    def test_physical_package_is_explicit_debug_lan_only(self):
        qa = verify_apk.PHYSICAL_QA_APP_ID
        qa_receiver = qa + ".DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION"
        badge = LAN_BADGING.replace("package: name='com.monolith.monolink'", f"package: name='{qa}'")
        badge = badge.replace("application-label:'MONOLINK'", "application-label:'MONOLINK QA'")
        badge = badge.replace(" label='MONOLINK'", " label='MONOLINK QA'")
        badge += f"\napplication-debuggable\nuses-permission: name='{qa_receiver}'\n"
        tree = (f'  E: manifest\n    E: permission\n      A: android:name(0x01010003)="{qa_receiver}"\n'
                '      A: android:protectionLevel(0x01010009)=0x00000002\n')
        self.assertEqual(verify_apk.verify_badging(badge, "lan", True, physical_qa=True,
                                                  manifest_tree=tree), ("1", "0.1.0"))
        for kwargs in ({}, {"physical_qa": True}, {"allow_debug": True}):
            with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                verify_apk.verify_badging(badge, "lan", manifest_tree=tree, **kwargs)
        with self.assertRaises(ValueError):
            verify_apk.verify_badging(badge.replace("application-debuggable", ""), "lan", True,
                                      manifest_tree=tree, physical_qa=True)
        with self.assertRaises(ValueError):
            verify_apk.verify_badging(badge + "uses-permission: name='android.permission.ACCESS_LOCAL_NETWORK'\n",
                                      "lan", True, manifest_tree=tree, physical_qa=True)
        with self.assertRaises(ValueError):
            verify_apk.verify_badging(badge, "lan", True, physical_qa=True,
                                      manifest_tree=tree.replace(qa_receiver, verify_apk.ANDROIDX_RECEIVER_PERMISSION))

    def test_nearby_identity_cannot_be_used_as_manual_or_stock(self):
        badge = LAN_BADGING.replace("package: name='com.monolith.monolink'",
                                    "package: name='com.monolith.monolink.nearbyqa'")
        badge = badge.replace("'MONOLINK'", "'MONOLINK Nearby QA'") + "application-debuggable\n"
        self.assertEqual(verify_apk.verify_badging(badge, "lan", True, nearby_qa=True), ("1", "0.1.0"))
        for kwargs in ({}, {"physical_qa": True}, {"physical_qa": True, "nearby_qa": True}):
            with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                verify_apk.verify_badging(badge, "lan", True, **kwargs)
        with self.assertRaises(ValueError):
            verify_apk.verify_badging(badge, "lan", nearby_qa=True)
        with self.assertRaises(ValueError):
            verify_apk.verify_badging(badge.replace("nearbyqa", "lanqa"), "lan", True, nearby_qa=True)
        with self.assertRaises(ValueError):
            verify_apk.verify_badging(badge + "uses-permission: name='android.permission.ACCESS_LOCAL_NETWORK'\n",
                                      "lan", True, nearby_qa=True)

    def test_false_only_cleartext(self):
        verify_apk.verify_cleartext("A: android:usesCleartextTraffic(0x010104ec)=(type 0x12)0x0")
        with self.assertRaises(ValueError):
            verify_apk.verify_cleartext("A: android:usesCleartextTraffic(0x010104ec)=(type 0x12)0xffffffff")

    def test_archive_isolates_daw_and_requires_both_abis(self):
        with TemporaryDirectory() as directory:
            apk = Path(directory) / "MonoLink.apk"
            lib = "libmonolink_lib.so"
            for extra, align in ((None, 16384), ("lib/x86_64/libmonolith_daw_lib.so", 16384),
                                 ("assets/logic-reader.exe", 16384), (None, 4096)):
                with ZipFile(apk, "w") as output:
                    output.writestr("AndroidManifest.xml", "synthetic")
                    output.writestr("classes.dex", b"Lcom/monolith/monolink/MainActivity;")
                    for abi, machine in verify_apk.ABIS.items():
                        output.writestr(f"lib/{abi}/{lib}", elf(machine, align))
                    if extra:
                        output.writestr(extra, "synthetic")
                if extra or align != 16384:
                    with self.assertRaises(ValueError):
                        verify_apk.verify_archive(apk, lib)
                else:
                    verify_apk.verify_archive(apk, lib)

    def test_signer_and_authenticated_signature_scheme(self):
        hex_pin = "12" * 32
        good = f"Verified using v2 scheme (APK Signature Scheme v2): true\nSigner #1 certificate SHA-256 digest: {hex_pin}"
        self.assertEqual(verify_apk.verify_signer(good, hex_pin), hex_pin)
        for data, pin in ((good, "34" * 32), (good.replace("true", "false"), hex_pin)):
            with self.assertRaises(ValueError):
                verify_apk.verify_signer(data, pin)

    def test_dependency_gate(self):
        good = "monolink v0.1.0\nmonolith-lan-transport v0.1.0\ntauri v2.0.0\n"
        verify_native_graph.verify(good, "lan")
        for forbidden in ("monolith-daw", "cpal", "oboe-sys", "symphonia-core"):
            with self.subTest(forbidden=forbidden), self.assertRaises(ValueError):
                verify_native_graph.verify(good + f"{forbidden} v1.0\n", "lan")

    def test_nearby_dismisses_only_the_system_pixel_launcher_anr(self):
        raw = """<hierarchy>
          <node package="android" text="Pixel Launcher isn't responding" bounds="[0,0][200,100]" />
          <node package="android" text="Close app" class="android.widget.Button"
                enabled="true" clickable="true" bounds="[0,101][200,180]" />
        </hierarchy>"""
        button = installed_smoke.launcher_anr_close_control(raw)
        self.assertIsNotNone(button)
        self.assertEqual(button.center, (100, 140))
        for wrong in (raw.replace("Pixel Launcher", "MONOLINK"),
                      raw.replace('package="android"', 'package="com.monolith.monolink.preview"'),
                      raw.replace('clickable="true"', 'clickable="false"'),
                      raw.replace("Close app", "Wait")):
            self.assertIsNone(installed_smoke.launcher_anr_close_control(wrong))

    def test_installed_view_needs_correct_phase_and_real_webview(self):
        node = installed_smoke.smoke.Node
        webview = node((0, 0, 640, 800), "", "", "android.webkit.WebView", False, True, False)
        def control(label):
            return node((10, 10, 40, 40), label, "", "android.widget.Button", True, True, True)
        nodes = [webview, control("MONOLINK"), control("Not connected"), control("Pair with Windows")]
        self.assertTrue(installed_smoke.view_state(nodes, "lan"))
        self.assertFalse(installed_smoke.view_state(nodes, "shell"))
        with self.assertRaises(installed_smoke.smoke.Failure):
            installed_smoke.view_state(nodes + [control("Save Project")], "lan")


if __name__ == "__main__":
    unittest.main()
