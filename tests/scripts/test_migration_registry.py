"""Regression checks for the SQLite migration registry gate (stdlib only)."""
import unittest

from check_architecture import ROOT, check_migration_registry, check_migration_registry_values

DB_RS = ROOT / "crates/omniview-storage/src/db.rs"
MIGRATIONS_DIR = ROOT / "crates/omniview-storage/migrations"


class MigrationRegistryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.db = DB_RS.read_text(encoding="utf-8")
        self.files = sorted(p.name for p in MIGRATIONS_DIR.iterdir() if p.is_file())
        self.latest = len(self.files)
        self.next_file = f"V{self.latest + 1:03}__next_feature.sql"

    def register_next(self, version: int, latest: int) -> str:
        """db.rs source with `self.next_file` registered as `version` and the latest set to `latest`."""
        source = self.db.replace(
            "const MIGRATIONS: &[(i64, &str)] = &[",
            f'const NEXT_SQL: &str = include_str!("../migrations/{self.next_file}");\n'
            "const MIGRATIONS: &[(i64, &str)] = &[",
        )
        source = source.replace("];", f"    ({version}, NEXT_SQL),\n];", 1)
        return source.replace(
            f"LATEST_SCHEMA_VERSION: i64 = {self.latest};", f"LATEST_SCHEMA_VERSION: i64 = {latest};"
        )

    def test_current_registry_agrees(self) -> None:
        self.assertEqual(check_migration_registry(), [])

    def test_fully_registered_new_migration_passes(self) -> None:
        source = self.register_next(self.latest + 1, self.latest + 1)
        self.assertEqual(check_migration_registry_values(self.files + [self.next_file], source), [])

    def test_unregistered_migration_file_is_rejected(self) -> None:
        errors = check_migration_registry_values(self.files + [self.next_file], self.db)
        self.assertTrue(any("not registered" in e for e in errors), errors)
        self.assertTrue(any("LATEST_SCHEMA_VERSION" in e for e in errors), errors)

    def test_stale_latest_version_is_rejected(self) -> None:
        source = self.register_next(self.latest + 1, self.latest)
        errors = check_migration_registry_values(self.files + [self.next_file], source)
        self.assertEqual(len(errors), 1, errors)
        self.assertIn("LATEST_SCHEMA_VERSION", errors[0])

    def test_version_number_mismatch_is_rejected(self) -> None:
        source = self.register_next(self.latest + 2, self.latest + 1)
        errors = check_migration_registry_values(self.files + [self.next_file], source)
        self.assertTrue(any("file name says" in e for e in errors), errors)

    def test_reused_version_number_is_rejected(self) -> None:
        duplicate = f"V{self.latest:03}__tags_notes_fts_sync.sql"
        errors = check_migration_registry_values(self.files + [duplicate], self.db)
        self.assertTrue(any("unique" in e for e in errors), errors)

    def test_gap_in_versions_is_rejected(self) -> None:
        skipped = f"V{self.latest + 2:03}__skipped_number.sql"
        errors = check_migration_registry_values(self.files + [skipped], self.db)
        self.assertTrue(any("without gaps" in e for e in errors), errors)

    def test_bad_file_name_is_rejected(self) -> None:
        errors = check_migration_registry_values(self.files + ["V4__Mixed-Case.sql"], self.db)
        self.assertTrue(any("VNNN__snake_case" in e for e in errors), errors)

    def test_include_of_missing_file_is_rejected(self) -> None:
        source = self.register_next(self.latest + 1, self.latest + 1)
        errors = check_migration_registry_values(self.files, source)
        self.assertTrue(any("missing migration file" in e for e in errors), errors)

    def test_out_of_order_registry_is_rejected(self) -> None:
        source = self.db.replace("(1, V001_INIT_SQL),", "").replace("];", "    (1, V001_INIT_SQL),\n];", 1)
        errors = check_migration_registry_values(self.files, source)
        self.assertTrue(any("strictly ascending" in e for e in errors), errors)


if __name__ == "__main__":
    unittest.main()
