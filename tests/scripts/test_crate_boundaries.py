"""Regression tests for the crate dependency guard in check_architecture.py."""

from __future__ import annotations

import sys
import tomllib
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import check_architecture as guard


def crate_errors(name: str, manifest: str) -> list[str]:
    return guard.check_crate_manifest(name, tomllib.loads(manifest))


class CrateBoundaryTests(unittest.TestCase):
    def test_every_spelling_of_a_dependency_is_seen(self) -> None:
        spellings = {
            "dotted": "[dependencies]\nomniview-vfs.workspace = true\n",
            "inline": "[dependencies]\nomniview-vfs = { workspace = true }\n",
            "table": "[dependencies.omniview-vfs]\nworkspace = true\n",
            "quoted": '[dependencies]\n"omniview-vfs".workspace = true\n',
            "dev": "[dev-dependencies]\nomniview-vfs.workspace = true\n",
            "build": "[build-dependencies]\nomniview-vfs.workspace = true\n",
            "target": "[target.'cfg(windows)'.dependencies]\nomniview-vfs.workspace = true\n",
            "renamed": '[dependencies]\nfiles = { package = "omniview-vfs", path = "../omniview-vfs" }\n',
        }
        for label, manifest in spellings.items():
            with self.subTest(label):
                self.assertTrue(crate_errors("omniview-viewer-text", manifest))

    def test_forbidden_edges_are_reported(self) -> None:
        for crate, dep in (
            ("omniview-core", "tauri"),
            ("omniview-notes", "tokio"),
            ("omniview-engine", "omniview-viewer-pdf"),
            ("omniview-engine", "omniview-ext-text-insights"),
            ("omniview-engine", "omniview-editor-text"),
            ("omniview-engine", "omniview-notes"),
            ("omniview-engine", "rusqlite"),
            ("omniview-viewer-text", "omniview-viewer-pdf"),
            ("omniview-viewer-text", "omniview-editor-text"),
            ("omniview-viewer-text", "omniview-notes"),
            ("omniview-editor-text", "omniview-vfs"),
            ("omniview-editor-text", "omniview-viewer-text"),
            ("omniview-editor-text", "omniview-notes"),
            ("omniview-notes", "omniview-vfs"),
            ("omniview-notes", "omniview-editor-text"),
            (guard.DESKTOP_SHELL, "omniview-viewer-text"),
            (guard.DESKTOP_SHELL, "omniview-notes"),
            (guard.DESKTOP_SHELL, "omniview-ffi"),
        ):
            with self.subTest(f"{crate} -> {dep}"):
                errors = crate_errors(crate, f"[dependencies]\n{dep}.workspace = true\n")
                self.assertEqual(len(errors), 1, errors)
                self.assertIn(dep, errors[0])

    def test_allowed_edges_pass(self) -> None:
        for crate, dep in (
            ("omniview-engine", "omniview-vfs"),
            ("omniview-engine", "omniview-storage"),
            ("omniview-storage", "rusqlite"),
            ("omniview-viewer-text", "omniview-core"),
            ("omniview-ext-text-insights", "omniview-viewer-text"),
            ("omniview-wiring", "omniview-notes"),
            (guard.DESKTOP_SHELL, "tauri"),
            (guard.DESKTOP_SHELL, "omniview-wiring"),
        ):
            with self.subTest(f"{crate} -> {dep}"):
                self.assertEqual(crate_errors(crate, f"[dependencies]\n{dep}.workspace = true\n"), [])

    def test_repository_manifests_are_actually_read(self) -> None:
        manifests = guard.load_crate_manifests()
        self.assertIn(guard.DESKTOP_SHELL, manifests)
        self.assertIn("omniview-core", guard.manifest_dependencies(manifests["omniview-engine"]))
        self.assertIn("tauri", guard.manifest_dependencies(manifests[guard.DESKTOP_SHELL]))


if __name__ == "__main__":
    unittest.main()
