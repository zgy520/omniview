"""Regression tests for the file-association guard (QA-06)."""

from __future__ import annotations

import unittest

from check_architecture import (
    REQUIRED_ASSOCIATION_EXTS,
    check_file_association_values,
    check_file_associations,
)

RAW_SOURCE = 'pub const SUPPORTED_RAW_EXTENSIONS: &[&str] = &["cr2", "nef"];\n'


def conf_with(exts: list[str]) -> dict:
    return {"bundle": {"fileAssociations": [{"ext": exts, "name": "X", "role": "Viewer"}]}}


class FileAssociationGuardTests(unittest.TestCase):
    def test_repository_associations_cover_engine(self) -> None:
        self.assertEqual(check_file_associations(), [])

    def test_missing_psd_and_raw_reported(self) -> None:
        exts = sorted((REQUIRED_ASSOCIATION_EXTS | {"cr2", "nef"}) - {"psd", "cr2"})
        errors = check_file_association_values(conf_with(exts), RAW_SOURCE)
        self.assertTrue(any("psd" in e for e in errors), errors)
        self.assertTrue(any("cr2" in e for e in errors), errors)

    def test_duplicate_extension_reported(self) -> None:
        exts = sorted(REQUIRED_ASSOCIATION_EXTS | {"cr2", "nef"}) + ["pdf"]
        errors = check_file_association_values(conf_with(exts), RAW_SOURCE)
        self.assertTrue(any("Duplicate" in e for e in errors), errors)


if __name__ == "__main__":
    unittest.main()
