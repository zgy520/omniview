-- OmniView V003: identity/storage hardening
-- 1. Bookmarks: index for bounded per-file lookups and exact-anchor dedup scans.
-- 2. Preferences: primary key becomes (scope, device_id, key) so a device-local
--    value and a global-sync value for the same key can coexist. Migrations are
--    append-only/non-destructive, so the old table is renamed and kept as
--    preferences_legacy_v002 instead of being dropped; rows are copied verbatim.
-- 3. Files: index supporting bounded orphan-identity cleanup, plus a
--    merged-into pointer so tombstones resolve to the surviving identity.

CREATE INDEX IF NOT EXISTS idx_bookmarks_file_live
    ON bookmarks(file_id, deleted_at_hlc, created_at, id);

ALTER TABLE preferences RENAME TO preferences_legacy_v002;

CREATE TABLE preferences (
    key             TEXT NOT NULL,
    scope           TEXT NOT NULL CHECK (scope IN ('device_local', 'global_sync')),
    device_id       TEXT NOT NULL,
    value_json      TEXT NOT NULL,
    hlc_ts          TEXT NOT NULL,
    updated_at      INTEGER NOT NULL,
    PRIMARY KEY (scope, device_id, key)
);

INSERT INTO preferences (key, scope, device_id, value_json, hlc_ts, updated_at)
SELECT key, scope, device_id, value_json, hlc_ts, updated_at FROM preferences_legacy_v002;

CREATE INDEX IF NOT EXISTS idx_files_orphan_cleanup
    ON files(deleted_at_hlc, canonical_key, updated_at);

ALTER TABLE files ADD COLUMN merged_into_file_id TEXT;
