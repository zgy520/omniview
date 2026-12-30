-- OmniView V008: Notes & Canvas sync hygiene, soft-deleted attachment join rows,
-- edge lookup indexes, and device-local URI binding table (ADR-025).
-- Append-only migration: V001..V007 remain immutable.

ALTER TABLE canvas_block_attachments ADD COLUMN hlc_ts TEXT NOT NULL DEFAULT '';
ALTER TABLE canvas_block_attachments ADD COLUMN deleted_at_hlc TEXT;

ALTER TABLE canvas_block_refs ADD COLUMN device_id TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_canvas_edges_from ON canvas_edges(from_block_id);
CREATE INDEX IF NOT EXISTS idx_canvas_edges_to ON canvas_edges(to_block_id);

CREATE TABLE IF NOT EXISTS canvas_local_uri_bindings (
    owner_kind      TEXT NOT NULL CHECK (owner_kind IN ('attachment', 'block_ref')),
    owner_id        TEXT NOT NULL,
    device_id       TEXT NOT NULL,
    local_uri       TEXT NOT NULL,
    updated_at      INTEGER NOT NULL,
    PRIMARY KEY (owner_kind, owner_id, device_id)
);
CREATE INDEX IF NOT EXISTS idx_canvas_local_uri_bindings_uri ON canvas_local_uri_bindings(local_uri);

INSERT OR IGNORE INTO canvas_local_uri_bindings (owner_kind, owner_id, device_id, local_uri, updated_at)
SELECT 'attachment', id, device_id, local_uri, created_at
FROM canvas_attachments
WHERE local_uri IS NOT NULL AND local_uri != '';

INSERT OR IGNORE INTO canvas_local_uri_bindings (owner_kind, owner_id, device_id, local_uri, updated_at)
SELECT 'block_ref', r.id, COALESCE(NULLIF(r.device_id, ''), cb.device_id), r.source_uri, r.updated_at
FROM canvas_block_refs r
JOIN canvas_blocks cb ON cb.id = r.block_id
WHERE r.source_uri IS NOT NULL AND r.source_uri != '';
