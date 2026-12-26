-- OmniView V007: free-form notes & infinite canvas metadata (ADR-025).
-- All syncable entities use UUID v7 keys and HLC soft-delete tombstones (no physical DELETE).
-- Binary media payloads live in external BLAKE3 CAS (`notes_assets/`), never SQLite BLOBs.
-- Device-local state (viewports, source_missing) and explicit relations (attachments, refs)
-- are separated from `payload_json` so plugin blocks remain opaque and sync stays clean.

CREATE TABLE IF NOT EXISTS notebooks (
    id              TEXT PRIMARY KEY,
    title           TEXT NOT NULL,
    sort_order      INTEGER NOT NULL DEFAULT 0,
    device_id       TEXT NOT NULL,
    hlc_ts          TEXT NOT NULL,
    deleted_at_hlc  TEXT,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notebooks_hlc ON notebooks(hlc_ts);

CREATE TABLE IF NOT EXISTS note_sections (
    id              TEXT PRIMARY KEY,
    notebook_id     TEXT NOT NULL REFERENCES notebooks(id),
    title           TEXT NOT NULL,
    sort_order      INTEGER NOT NULL DEFAULT 0,
    device_id       TEXT NOT NULL,
    hlc_ts          TEXT NOT NULL,
    deleted_at_hlc  TEXT,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_note_sections_notebook ON note_sections(notebook_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_note_sections_hlc ON note_sections(hlc_ts);

CREATE TABLE IF NOT EXISTS note_pages (
    id              TEXT PRIMARY KEY,
    section_id      TEXT NOT NULL REFERENCES note_sections(id),
    title           TEXT NOT NULL,
    sort_order      INTEGER NOT NULL DEFAULT 0,
    device_id       TEXT NOT NULL,
    hlc_ts          TEXT NOT NULL,
    deleted_at_hlc  TEXT,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_note_pages_section ON note_pages(section_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_note_pages_hlc ON note_pages(hlc_ts);

CREATE TABLE IF NOT EXISTS note_page_viewports (
    page_id         TEXT NOT NULL REFERENCES note_pages(id),
    device_id       TEXT NOT NULL,
    viewport_x      REAL NOT NULL DEFAULT 0.0,
    viewport_y      REAL NOT NULL DEFAULT 0.0,
    viewport_zoom   REAL NOT NULL DEFAULT 1.0,
    updated_at      INTEGER NOT NULL,
    PRIMARY KEY (page_id, device_id)
);

CREATE TABLE IF NOT EXISTS canvas_blocks (
    id              TEXT PRIMARY KEY,
    page_id         TEXT NOT NULL REFERENCES note_pages(id),
    block_type      TEXT NOT NULL,
    x               REAL NOT NULL DEFAULT 0.0,
    y               REAL NOT NULL DEFAULT 0.0,
    w               REAL NOT NULL DEFAULT 240.0,
    h               REAL NOT NULL DEFAULT 120.0,
    z_index         INTEGER NOT NULL DEFAULT 0,
    payload_json    TEXT NOT NULL DEFAULT '{}',
    fallback_text   TEXT,
    schema_version  INTEGER NOT NULL DEFAULT 1,
    device_id       TEXT NOT NULL,
    hlc_ts          TEXT NOT NULL,
    deleted_at_hlc  TEXT,
    updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_canvas_blocks_page ON canvas_blocks(page_id, z_index);
CREATE INDEX IF NOT EXISTS idx_canvas_blocks_hlc ON canvas_blocks(hlc_ts);

CREATE TABLE IF NOT EXISTS canvas_edges (
    id              TEXT PRIMARY KEY,
    page_id         TEXT NOT NULL REFERENCES note_pages(id),
    from_block_id   TEXT NOT NULL,
    to_block_id     TEXT NOT NULL,
    from_port       TEXT NOT NULL DEFAULT 'right',
    to_port         TEXT NOT NULL DEFAULT 'left',
    style_json      TEXT NOT NULL DEFAULT '{}',
    label           TEXT,
    device_id       TEXT NOT NULL,
    hlc_ts          TEXT NOT NULL,
    deleted_at_hlc  TEXT,
    updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_canvas_edges_page ON canvas_edges(page_id);
CREATE INDEX IF NOT EXISTS idx_canvas_edges_hlc ON canvas_edges(hlc_ts);

CREATE TABLE IF NOT EXISTS canvas_attachments (
    id              TEXT PRIMARY KEY,
    blake3_hash     TEXT NOT NULL,
    mime            TEXT NOT NULL,
    size_bytes      INTEGER NOT NULL,
    storage_mode    TEXT NOT NULL CHECK (storage_mode IN ('managed', 'linked')),
    local_uri       TEXT,
    ref_count       INTEGER NOT NULL DEFAULT 1,
    device_id       TEXT NOT NULL,
    hlc_ts          TEXT NOT NULL,
    deleted_at_hlc  TEXT,
    created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_canvas_attachments_hash ON canvas_attachments(blake3_hash, storage_mode);
CREATE INDEX IF NOT EXISTS idx_canvas_attachments_uri ON canvas_attachments(local_uri);
CREATE INDEX IF NOT EXISTS idx_canvas_attachments_hlc ON canvas_attachments(hlc_ts);

CREATE TABLE IF NOT EXISTS canvas_block_attachments (
    block_id        TEXT NOT NULL REFERENCES canvas_blocks(id),
    attachment_id   TEXT NOT NULL REFERENCES canvas_attachments(id),
    PRIMARY KEY (block_id, attachment_id)
);
CREATE INDEX IF NOT EXISTS idx_canvas_block_attachments_att ON canvas_block_attachments(attachment_id);

CREATE TABLE IF NOT EXISTS canvas_block_refs (
    id              TEXT PRIMARY KEY,
    block_id        TEXT NOT NULL REFERENCES canvas_blocks(id),
    file_id         TEXT,
    canonical_key   TEXT,
    source_uri      TEXT,
    anchor_json     TEXT,
    hlc_ts          TEXT NOT NULL,
    deleted_at_hlc  TEXT,
    updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_canvas_block_refs_block ON canvas_block_refs(block_id);
CREATE INDEX IF NOT EXISTS idx_canvas_block_refs_file ON canvas_block_refs(file_id);
CREATE INDEX IF NOT EXISTS idx_canvas_block_refs_uri ON canvas_block_refs(source_uri);
CREATE INDEX IF NOT EXISTS idx_canvas_block_refs_hlc ON canvas_block_refs(hlc_ts);

CREATE TABLE IF NOT EXISTS canvas_block_local_state (
    block_id        TEXT NOT NULL REFERENCES canvas_blocks(id),
    device_id       TEXT NOT NULL,
    source_missing  INTEGER NOT NULL DEFAULT 0,
    updated_at      INTEGER NOT NULL,
    PRIMARY KEY (block_id, device_id)
);
