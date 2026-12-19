import unittest
from verify_brand_assets import resource_file, xml_reference


class BrandAssetTests(unittest.TestCase):
    def test_release_filename_can_be_shortened_but_the_resource_id_is_exact(self):
        resources = ("  type drawable id=01 entryCount=2\n"
                     "    resource 0x7f010001 drawable/logo\n"
                     "      (nodpi) (file) res/aQ.jpg type=UNKNOWN\n"
                     "    resource 0x7f010002 drawable/forged\n"
                     "      (nodpi) (file) res/other.jpg type=UNKNOWN\n")
        self.assertEqual(resource_file(resources, "0x7f010001"), "res/aQ.jpg")
        for wrong in (resources.replace("res/aQ.jpg", "res/../aQ.jpg"), resources + resources):
            with self.assertRaises(ValueError):
                resource_file(wrong, "0x7f010001")
        with self.assertRaises(ValueError):
            resource_file(resources, "0x7f010000")

    def test_xml_references_are_scoped_to_the_intended_compiled_element(self):
        tree = ("  E: adaptive-icon\n"
                "    E: background\n"
                "      A: android:drawable(0x01010199)=@0x7f010004\n"
                "    E: foreground\n"
                "      A: http://schemas.android.com/apk/res/android:drawable(0x01010199)=@0x7f010001\n")
        self.assertEqual(xml_reference(tree, "foreground", "drawable"), "0x7f010001")
        with self.assertRaises(ValueError):
            xml_reference(tree.replace("foreground", "ignored"), "foreground", "drawable")
