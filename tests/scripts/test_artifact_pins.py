"""Regression checks for desktop release metadata and PDFium pins."""
import json
import re
import tomllib
import unittest

from check_architecture import ROOT, check_pdfium_pin_values, check_pdfium_pins


class ReleaseVersionTests(unittest.TestCase):
    def test_desktop_versions_and_release_notes_agree(self) -> None:
        cargo = tomllib.loads((ROOT / "Cargo.toml").read_text(encoding="utf-8"))
        version = cargo["workspace"]["package"]["version"]
        for path in ("apps/desktop/package.json", "apps/desktop/src-tauri/tauri.conf.json"):
            with self.subTest(path=path):
                self.assertEqual(json.loads((ROOT / path).read_text(encoding="utf-8"))["version"], version)
        changelog = (ROOT / "CHANGELOG.md").read_text(encoding="utf-8")
        notes = re.search(r"(?ms)^## \[" + re.escape(version) + r"\][^\n]*\n(.*?)(?=^## \[|\Z)", changelog)
        self.assertIsNotNone(notes, f"Missing release notes for {version}")
        self.assertTrue(notes.group(1).strip(), f"Empty release notes for {version}")


class PdfiumPinTests(unittest.TestCase):
    def setUp(self) -> None:
        self.fetch = (ROOT / "scripts/fetch_pdfium.py").read_text(encoding="utf-8")
        self.descriptor = (ROOT / "crates/omniview-plugin-host/src/descriptor.rs").read_text(encoding="utf-8")

    def test_current_pins_agree(self) -> None:
        self.assertEqual(check_pdfium_pins(), [])

    def test_one_sided_upgrade_is_rejected(self) -> None:
        changed = re.sub(r'chromium/[0-9]+', 'chromium/999999', self.descriptor)
        self.assertTrue(check_pdfium_pin_values(self.fetch, changed))

    def test_missing_pin_is_rejected(self) -> None:
        changed = self.descriptor.replace("PDFIUM_WINDOWS_X64_SHA256", "REMOVED_PIN")
        self.assertTrue(check_pdfium_pin_values(self.fetch, changed))

    def test_floating_url_is_rejected_even_when_pins_agree(self) -> None:
        changed = self.descriptor.replace("/releases/download/", "/releases/latest/download/")
        self.assertTrue(check_pdfium_pin_values(self.fetch, changed))


if __name__ == "__main__":
    unittest.main()
