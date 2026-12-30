use crate::repo::{resolve_live_file_id, StorageRepo};
use omniview_core::{
    relocate_uri_str, uri_matches_target, AppError, CanvasAttachmentDto, CanvasBlockDto,
    CanvasEdgeDto, CanvasViewport, ErasedTrash, NotePageSnapshot, NotePageSummary,
    NoteSectionSummary, NotebookSummary, NotesAttachmentMode, NotesListReferencesArgs,
    NotesReference, NotesSavePagePatchArgs, NotesSearchHit, NotesStoragePort, NotesTrashItem,
    NotesTrashItemKind, NotesTrashSnapshot, NotesTreeSnapshot, RelinkedSource,
};
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use std::collections::{BTreeSet, HashMap};
use uuid::Uuid;

fn db_err(label: &str, err: rusqlite::Error) -> AppError {
    AppError::internal(format!("{label}: {err}"))
}

fn primary_ref_id(block_id: &str) -> String {
    format!("ref:{block_id}")
}

fn strip_wysiwyg_internal_markup(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while !rest.is_empty() {
        if let Some(after) = rest.strip_prefix("<div data-ov-align=\"") {
            if let Some(end) = after.find("\">") {
                rest = &after[end + 2..];
                continue;
            }
        }
        if let Some(after) = rest.strip_prefix("</div>") {
            rest = after;
            continue;
        }
        if let Some(after) = rest.strip_prefix("<span data-ov-color=\"") {
            if let Some(end) = after.find("\">") {
                rest = &after[end + 2..];
                continue;
            }
        }
        if let Some(after) = rest.strip_prefix("</span>") {
            rest = after;
            continue;
        }
        if let Some(after) = rest.strip_prefix("<u>") {
            rest = after;
            continue;
        }
        if let Some(after) = rest.strip_prefix("</u>") {
            rest = after;
            continue;
        }
        if let Some(after) = rest.strip_prefix("![") {
            if let Some(alt_end) = after.find("](ov-att://") {
                let after_marker = &after[alt_end + "](ov-att://".len()..];
                if let Some(close_paren) = after_marker.find(')') {
                    out.push_str(&after[..alt_end]);
                    rest = &after_marker[close_paren + 1..];
                    continue;
                }
            }
        }
        let ch = rest.chars().next().unwrap();
        out.push(ch);
        rest = &rest[ch.len_utf8()..];
    }
    out
}

fn extract_searchable_block_text(payload_json: &str, fallback_text: Option<&str>) -> Vec<String> {
    let mut parts = Vec::new();
    if let Some(fb) = fallback_text.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(fb.to_string());
    }
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(payload_json) {
        if let Some(obj) = val.as_object() {
            for key in ["text", "title", "url", "note", "caption", "excerpt"] {
                if let Some(s) = obj.get(key).and_then(|v| v.as_str()) {
                    let cleaned = if key == "text" {
                        strip_wysiwyg_internal_markup(s)
                    } else {
                        s.to_string()
                    };
                    let trimmed = cleaned.trim();
                    if !trimmed.is_empty() {
                        parts.push(trimmed.to_string());
                    }
                }
            }
            // Table cells. Joined, so words next to each other in a row are found together.
            for row in obj
                .get("rows")
                .and_then(|v| v.as_array())
                .into_iter()
                .flatten()
            {
                let cells: Vec<&str> = row
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|cell| cell.as_str().map(str::trim))
                    .filter(|cell| !cell.is_empty())
                    .collect();
                if !cells.is_empty() {
                    parts.push(cells.join(" "));
                }
            }
            if let Some(ts_arr) = obj.get("timestamps").and_then(|v| v.as_array()) {
                for item in ts_arr {
                    if let Some(s) = item.get("text").and_then(|v| v.as_str()) {
                        let trimmed = s.trim();
                        if !trimmed.is_empty() {
                            parts.push(trimmed.to_string());
                        }
                    }
                }
            }
        }
    }
    parts
}

fn build_search_snippet(text: &str, query_lower: &str) -> Option<String> {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let lower = collapsed.to_lowercase();
    let match_pos = lower.find(query_lower)?;
    let chars: Vec<(usize, char)> = collapsed.char_indices().collect();
    let match_char_idx = chars
        .iter()
        .position(|(byte_idx, _)| *byte_idx >= match_pos)
        .unwrap_or(0);
    let start_idx = match_char_idx.saturating_sub(32);
    let end_idx = (match_char_idx + 68).min(chars.len());
    let byte_start = chars.get(start_idx).map(|(i, _)| *i).unwrap_or(0);
    let byte_end = chars
        .get(end_idx)
        .map(|(i, _)| *i)
        .unwrap_or(collapsed.len());
    let mut snippet = String::new();
    if start_idx > 0 {
        snippet.push('…');
    }
    snippet.push_str(&collapsed[byte_start..byte_end]);
    if end_idx < chars.len() {
        snippet.push('…');
    }
    Some(snippet)
}

/// Whether a block that went to the trash together with its page uses the attachment. Blocks
/// deleted on their own carry a different tombstone and do not come back with the page.
const ATTACHMENT_IN_TRASH: &str = "EXISTS (
    SELECT 1
    FROM canvas_block_attachments cba
    JOIN canvas_blocks cb ON cb.id = cba.block_id
    JOIN note_pages p ON p.id = cb.page_id
    WHERE cba.attachment_id = canvas_attachments.id
      AND cba.deleted_at_hlc IS NULL
      AND cb.deleted_at_hlc = p.deleted_at_hlc
      AND p.title <> char(1)
)";

/// Title of a tombstone whose content was erased by emptying the trash (`char(1)` in SQL).
/// The row must stay for sync. Real titles cannot contain control characters.
const ERASED_TITLE: &str = "\u{1}";

fn reconcile_attachment_refs(
    tx: &Transaction<'_>,
    touched_att_ids: &BTreeSet<String>,
    hlc_ts: &str,
) -> Result<(), AppError> {
    for att_id in touched_att_ids {
        let live_count: i64 = tx
            .query_row(
                "SELECT COUNT(*)
                 FROM canvas_block_attachments cba
                 JOIN canvas_blocks cb ON cb.id = cba.block_id
                 WHERE cba.attachment_id = ?1
                   AND cba.deleted_at_hlc IS NULL
                   AND cb.deleted_at_hlc IS NULL",
                params![att_id],
                |row| row.get(0),
            )
            .map_err(|e| db_err("count live attachment refs", e))?;
        if live_count > 0 {
            tx.execute(
                "UPDATE canvas_attachments
                 SET ref_count = ?2,
                     hlc_ts = ?3,
                     deleted_at_hlc = NULL
                 WHERE id = ?1",
                params![att_id, live_count, hlc_ts],
            )
            .map_err(|e| db_err("reconcile live attachment ref", e))?;
        } else {
            tx.execute(
                "UPDATE canvas_attachments
                 SET ref_count = 0,
                     hlc_ts = ?2,
                     deleted_at_hlc = ?2
                 WHERE id = ?1",
                params![att_id, hlc_ts],
            )
            .map_err(|e| db_err("reconcile zero attachment ref", e))?;
        }
    }
    Ok(())
}

fn collect_block_attachment_ids(
    tx: &Transaction<'_>,
    sql: &str,
    scope_id: &str,
) -> Result<BTreeSet<String>, AppError> {
    let mut ids = BTreeSet::new();
    let mut stmt = tx
        .prepare(sql)
        .map_err(|e| db_err("prepare block attachment refs", e))?;
    let rows = stmt
        .query_map(params![scope_id], |row| row.get::<_, String>(0))
        .map_err(|e| db_err("query block attachment refs", e))?;
    for row in rows {
        ids.insert(row.map_err(|e| db_err("read block attachment id", e))?);
    }
    Ok(ids)
}

// Called under BEGIN IMMEDIATE, before the first write (including viewport changes).
// A block deletion must not cascade to a line that appeared after the view's read.
fn check_delete_versions(
    tx: &Transaction<'_>,
    patch: &NotesSavePagePatchArgs,
) -> Result<(), AppError> {
    let Some(expected) = &patch.expected_deletes else {
        if patch.source_view_id.is_some()
            && (!patch.delete_block_ids.is_empty() || !patch.delete_edge_ids.is_empty())
        {
            return Err(AppError::internal("note_delete_versions_required"));
        }
        return Ok(());
    };
    let blocks: BTreeSet<_> = patch.delete_block_ids.iter().collect();
    let edges: BTreeSet<_> = patch.delete_edge_ids.iter().collect();
    if blocks.len() != patch.delete_block_ids.len()
        || edges.len() != patch.delete_edge_ids.len()
        || !blocks.iter().copied().eq(expected.blocks.keys())
        || !edges.iter().copied().eq(expected.edges.keys())
        || patch.upsert_blocks.iter().any(|b| blocks.contains(&b.id))
        || patch.upsert_edges.iter().any(|e| edges.contains(&e.id))
    {
        return Err(AppError::internal("note_delete_versions_invalid"));
    }

    for (items, sql, conflict) in [
        (&expected.blocks, "SELECT updated_at FROM canvas_blocks WHERE page_id = ?1 AND id = ?2 AND deleted_at_hlc IS NULL", "note_block_conflict"),
        (&expected.edges, "SELECT updated_at FROM canvas_edges WHERE page_id = ?1 AND id = ?2 AND deleted_at_hlc IS NULL", "note_edge_conflict"),
    ] {
        if items.is_empty() {
            continue;
        }
        let mut stmt = tx.prepare_cached(sql).map_err(|e| db_err("prepare delete version", e))?;
        for (id, version) in items {
            let actual: Option<i64> = stmt.query_row(params![&patch.page_id, id], |row| row.get(0))
                .optional()
                .map_err(|e| db_err("read delete version", e))?;
            if actual != Some(*version) {
                return Err(AppError::internal(conflict));
            }
        }
    }

    if !blocks.is_empty() {
        let mut stmt = tx
            .prepare_cached(
                "SELECT id FROM canvas_edges WHERE page_id = ?1 AND deleted_at_hlc IS NULL
             AND (from_block_id = ?2 OR to_block_id = ?2)",
            )
            .map_err(|e| db_err("prepare incident edges", e))?;
        for block in blocks {
            let rows = stmt
                .query_map(params![&patch.page_id, block], |row| {
                    row.get::<_, String>(0)
                })
                .map_err(|e| db_err("list incident edges", e))?;
            for row in rows {
                let id = row.map_err(|e| db_err("read incident edge", e))?;
                if !expected.edges.contains_key(&id) {
                    return Err(AppError::internal("note_edge_conflict"));
                }
            }
        }
    }
    Ok(())
}

fn invalidate_block_snapshots(
    tx: &rusqlite::Transaction<'_>,
    ids: &BTreeSet<String>,
    now_ms: i64,
) -> Result<(), AppError> {
    for id in ids {
        tx.execute(
            "UPDATE canvas_blocks SET updated_at = MAX(updated_at + 1, ?2) WHERE id = ?1",
            params![id, now_ms],
        )
        .map_err(|e| db_err("invalidate block snapshot", e))?;
    }
    Ok(())
}

fn clear_source_missing_for_blocks(
    tx: &Transaction<'_>,
    device_id: &str,
    block_ids: &BTreeSet<String>,
    now_ms: i64,
) -> Result<(), AppError> {
    for block_id in block_ids {
        tx.execute(
            "UPDATE canvas_block_local_state
             SET source_missing = 0, updated_at = ?3
             WHERE block_id = ?1 AND device_id = ?2 AND source_missing != 0",
            params![block_id, device_id, now_ms],
        )
        .map_err(|e| db_err("clear source_missing", e))?;
    }
    Ok(())
}

const REFERENCE_SNIPPET_CHARS: usize = 120;

fn reference_snippet(payload_json: &str, fallback_text: Option<&str>) -> String {
    let text = extract_searchable_block_text(payload_json, fallback_text)
        .into_iter()
        .next()
        .unwrap_or_default();
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    match line.char_indices().nth(REFERENCE_SNIPPET_CHARS) {
        Some((end, _)) => format!("{}\u{2026}", &line[..end]),
        None => line,
    }
}

/// Content key of what a card quoted. The file may have been hashed only after the card was made.
fn quoted_key(
    conn: &rusqlite::Connection,
    key: Option<String>,
    file_id: Option<&str>,
) -> Result<Option<String>, AppError> {
    let (None, Some(file_id)) = (&key, file_id) else {
        return Ok(key);
    };
    let Some(live) = resolve_live_file_id(conn, file_id)? else {
        return Ok(None);
    };
    conn.query_row(
        "SELECT canonical_key FROM files WHERE id = ?1",
        params![live],
        |row| row.get(0),
    )
    .map_err(|e| db_err("read quoted file key", e))
}

fn bind_local_uri(
    tx: &Transaction<'_>,
    owner_kind: &str,
    owner_id: &str,
    device_id: &str,
    uri: &str,
    now_ms: i64,
) -> Result<(), AppError> {
    tx.execute(
        "INSERT INTO canvas_local_uri_bindings (owner_kind, owner_id, device_id, local_uri, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(owner_kind, owner_id, device_id) DO UPDATE SET
            local_uri = excluded.local_uri,
            updated_at = excluded.updated_at",
        params![owner_kind, owner_id, device_id, uri, now_ms],
    )
    .map_err(|e| db_err("bind local uri", e))?;
    Ok(())
}

/// Whether a block other than `block_id` uses the attachment, including one that can come back
/// from the trash.
fn attachment_is_shared(
    tx: &Transaction<'_>,
    att_id: &str,
    block_id: &str,
) -> Result<bool, AppError> {
    tx.query_row(
        "SELECT EXISTS (
             SELECT 1 FROM canvas_block_attachments
             WHERE attachment_id = ?1 AND block_id <> ?2 AND deleted_at_hlc IS NULL)",
        params![att_id, block_id],
        |row| row.get(0),
    )
    .map_err(|e| db_err("check shared attachment", e))
}

/// Gives the block an attachment of its own, a copy of the shared one. Returns its id.
fn split_attachment(
    tx: &Transaction<'_>,
    att_id: &str,
    block_id: &str,
    hlc_ts: &str,
) -> Result<String, AppError> {
    let own_id = Uuid::now_v7().to_string();
    tx.execute(
        "INSERT INTO canvas_attachments (
            id, blake3_hash, mime, size_bytes, storage_mode, local_uri,
            ref_count, device_id, hlc_ts, deleted_at_hlc, created_at)
         SELECT ?2, blake3_hash, mime, size_bytes, storage_mode, local_uri,
                1, device_id, ?3, NULL, created_at
         FROM canvas_attachments WHERE id = ?1",
        params![att_id, &own_id, hlc_ts],
    )
    .map_err(|e| db_err("copy shared attachment", e))?;
    tx.execute(
        "UPDATE canvas_block_attachments SET deleted_at_hlc = ?3, hlc_ts = ?3
         WHERE block_id = ?1 AND attachment_id = ?2",
        params![block_id, att_id, hlc_ts],
    )
    .map_err(|e| db_err("release shared attachment", e))?;
    tx.execute(
        "INSERT INTO canvas_block_attachments (block_id, attachment_id, hlc_ts, deleted_at_hlc)
         VALUES (?1, ?2, ?3, NULL)",
        params![block_id, &own_id, hlc_ts],
    )
    .map_err(|e| db_err("attach own copy", e))?;
    let payload: String = tx
        .query_row(
            "SELECT payload_json FROM canvas_blocks WHERE id = ?1",
            params![block_id],
            |row| row.get(0),
        )
        .map_err(|e| db_err("read block payload", e))?;
    if let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&payload) {
        if value.get("attachmentId").and_then(|v| v.as_str()) == Some(att_id) {
            value["attachmentId"] = serde_json::Value::String(own_id.clone());
            tx.execute(
                "UPDATE canvas_blocks SET payload_json = ?2, hlc_ts = ?3 WHERE id = ?1",
                params![block_id, value.to_string(), hlc_ts],
            )
            .map_err(|e| db_err("point block at own attachment", e))?;
        }
    }
    let touched = BTreeSet::from([att_id.to_string(), own_id.clone()]);
    reconcile_attachment_refs(tx, &touched, hlc_ts)?;
    Ok(own_id)
}

impl NotesStoragePort for StorageRepo {
    fn list_tree(&self) -> Result<NotesTreeSnapshot, AppError> {
        let conn = self.lock_reader();

        let mut nb_stmt = conn
            .prepare(
                "SELECT id, title, sort_order, updated_at
                 FROM notebooks
                 WHERE deleted_at_hlc IS NULL
                 ORDER BY sort_order ASC, created_at ASC",
            )
            .map_err(|e| db_err("prepare notebooks", e))?;
        let notebooks = nb_stmt
            .query_map([], |row| {
                Ok(NotebookSummary {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    sort_order: row.get(2)?,
                    updated_at: row.get(3)?,
                })
            })
            .map_err(|e| db_err("query notebooks", e))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| db_err("read notebooks", e))?;

        let mut sec_stmt = conn
            .prepare(
                "SELECT s.id, s.notebook_id, s.title, s.sort_order, s.updated_at
                 FROM note_sections s
                 JOIN notebooks n ON n.id = s.notebook_id
                 WHERE s.deleted_at_hlc IS NULL AND n.deleted_at_hlc IS NULL
                 ORDER BY s.sort_order ASC, s.created_at ASC",
            )
            .map_err(|e| db_err("prepare note_sections", e))?;
        let sections = sec_stmt
            .query_map([], |row| {
                Ok(NoteSectionSummary {
                    id: row.get(0)?,
                    notebook_id: row.get(1)?,
                    title: row.get(2)?,
                    sort_order: row.get(3)?,
                    updated_at: row.get(4)?,
                })
            })
            .map_err(|e| db_err("query note_sections", e))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| db_err("read note_sections", e))?;

        let mut page_stmt = conn
            .prepare(
                "SELECT p.id, p.section_id, p.title, p.sort_order, p.updated_at
                 FROM note_pages p
                 JOIN note_sections s ON s.id = p.section_id
                 JOIN notebooks n ON n.id = s.notebook_id
                 WHERE p.deleted_at_hlc IS NULL
                   AND s.deleted_at_hlc IS NULL
                   AND n.deleted_at_hlc IS NULL
                 ORDER BY p.sort_order ASC, p.created_at ASC",
            )
            .map_err(|e| db_err("prepare note_pages", e))?;
        let pages = page_stmt
            .query_map([], |row| {
                Ok(NotePageSummary {
                    id: row.get(0)?,
                    section_id: row.get(1)?,
                    title: row.get(2)?,
                    sort_order: row.get(3)?,
                    updated_at: row.get(4)?,
                })
            })
            .map_err(|e| db_err("query note_pages", e))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| db_err("read note_pages", e))?;

        Ok(NotesTreeSnapshot {
            notebooks,
            sections,
            pages,
        })
    }

    fn page_exists(&self, page_id: &str) -> Result<bool, AppError> {
        let conn = self.lock_reader();
        let found: Option<i64> = conn
            .query_row(
                "SELECT 1
                 FROM note_pages p
                 JOIN note_sections s ON s.id = p.section_id
                 JOIN notebooks n ON n.id = s.notebook_id
                 WHERE p.id = ?1
                   AND p.deleted_at_hlc IS NULL
                   AND s.deleted_at_hlc IS NULL
                   AND n.deleted_at_hlc IS NULL",
                params![page_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| db_err("check note_page exists", e))?;
        Ok(found.is_some())
    }

    fn create_notebook(
        &self,
        id: &str,
        title: &str,
        device_id: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<NotebookSummary, AppError> {
        let conn = self.lock_writer();
        let sort_order: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(sort_order) + 1, 0) FROM notebooks WHERE deleted_at_hlc IS NULL",
                [],
                |row| row.get(0),
            )
            .map_err(|e| db_err("notebook sort_order", e))?;
        conn.execute(
            "INSERT INTO notebooks (id, title, sort_order, device_id, hlc_ts, deleted_at_hlc, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6, ?6)",
            params![id, title, sort_order, device_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("insert notebook", e))?;
        Ok(NotebookSummary {
            id: id.to_string(),
            title: title.to_string(),
            sort_order,
            updated_at: now_ms,
        })
    }

    fn rename_notebook(
        &self,
        notebook_id: &str,
        title: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<NotebookSummary, AppError> {
        let conn = self.lock_writer();
        let changed = conn
            .execute(
                "UPDATE notebooks SET title = ?2, hlc_ts = ?3, updated_at = ?4
                 WHERE id = ?1 AND deleted_at_hlc IS NULL",
                params![notebook_id, title, hlc_ts, now_ms],
            )
            .map_err(|e| db_err("rename notebook", e))?;
        if changed == 0 {
            return Err(AppError::internal("notebook_not_found"));
        }
        let sort_order: i64 = conn
            .query_row(
                "SELECT sort_order FROM notebooks WHERE id = ?1",
                params![notebook_id],
                |row| row.get(0),
            )
            .map_err(|e| db_err("read notebook sort_order", e))?;
        Ok(NotebookSummary {
            id: notebook_id.to_string(),
            title: title.to_string(),
            sort_order,
            updated_at: now_ms,
        })
    }

    fn soft_delete_notebook(
        &self,
        notebook_id: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<(), AppError> {
        let mut conn = self.lock_writer();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("tx delete notebook", e))?;
        let touched_att_ids = collect_block_attachment_ids(
            &tx,
            "SELECT DISTINCT cba.attachment_id
             FROM canvas_block_attachments cba
             JOIN canvas_blocks cb ON cb.id = cba.block_id
             JOIN note_pages p ON p.id = cb.page_id
             JOIN note_sections s ON s.id = p.section_id
             WHERE cba.deleted_at_hlc IS NULL AND cb.deleted_at_hlc IS NULL AND s.notebook_id = ?1",
            notebook_id,
        )?;
        tx.execute(
            "UPDATE canvas_block_refs SET deleted_at_hlc = ?2, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc IS NULL AND block_id IN (
               SELECT cb.id FROM canvas_blocks cb
               JOIN note_pages p ON p.id = cb.page_id
               JOIN note_sections s ON s.id = p.section_id
               WHERE s.notebook_id = ?1
             )",
            params![notebook_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("tombstone notebook refs", e))?;
        tx.execute(
            "UPDATE canvas_edges SET deleted_at_hlc = ?2, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc IS NULL AND page_id IN (
               SELECT p.id FROM note_pages p
               JOIN note_sections s ON s.id = p.section_id
               WHERE s.notebook_id = ?1
             )",
            params![notebook_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("tombstone notebook edges", e))?;
        tx.execute(
            "UPDATE canvas_blocks SET deleted_at_hlc = ?2, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc IS NULL AND page_id IN (
               SELECT p.id FROM note_pages p
               JOIN note_sections s ON s.id = p.section_id
               WHERE s.notebook_id = ?1
             )",
            params![notebook_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("tombstone notebook blocks", e))?;
        reconcile_attachment_refs(&tx, &touched_att_ids, hlc_ts)?;
        tx.execute(
            "UPDATE note_pages SET deleted_at_hlc = ?2, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc IS NULL AND section_id IN (
               SELECT id FROM note_sections WHERE notebook_id = ?1
             )",
            params![notebook_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("tombstone notebook pages", e))?;
        tx.execute(
            "UPDATE note_sections SET deleted_at_hlc = ?2, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc IS NULL AND notebook_id = ?1",
            params![notebook_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("tombstone notebook sections", e))?;
        tx.execute(
            "UPDATE notebooks SET deleted_at_hlc = ?2, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc IS NULL AND id = ?1",
            params![notebook_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("tombstone notebook", e))?;
        tx.commit().map_err(|e| db_err("commit delete notebook", e))
    }

    fn create_section(
        &self,
        id: &str,
        notebook_id: &str,
        title: &str,
        device_id: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<NoteSectionSummary, AppError> {
        let conn = self.lock_writer();
        let nb_ok: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM notebooks WHERE id = ?1 AND deleted_at_hlc IS NULL",
                params![notebook_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| db_err("check notebook exists", e))?;
        if nb_ok.is_none() {
            return Err(AppError::internal("notebook_not_found"));
        }
        let sort_order: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(sort_order) + 1, 0) FROM note_sections WHERE notebook_id = ?1 AND deleted_at_hlc IS NULL",
                params![notebook_id],
                |row| row.get(0),
            )
            .map_err(|e| db_err("section sort_order", e))?;
        conn.execute(
            "INSERT INTO note_sections (id, notebook_id, title, sort_order, device_id, hlc_ts, deleted_at_hlc, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, ?7)",
            params![id, notebook_id, title, sort_order, device_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("insert note_section", e))?;
        Ok(NoteSectionSummary {
            id: id.to_string(),
            notebook_id: notebook_id.to_string(),
            title: title.to_string(),
            sort_order,
            updated_at: now_ms,
        })
    }

    fn rename_section(
        &self,
        section_id: &str,
        title: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<NoteSectionSummary, AppError> {
        let conn = self.lock_writer();
        let changed = conn
            .execute(
                "UPDATE note_sections SET title = ?2, hlc_ts = ?3, updated_at = ?4
                 WHERE id = ?1 AND deleted_at_hlc IS NULL",
                params![section_id, title, hlc_ts, now_ms],
            )
            .map_err(|e| db_err("rename note_section", e))?;
        if changed == 0 {
            return Err(AppError::internal("note_section_not_found"));
        }
        conn.query_row(
            "SELECT notebook_id, sort_order FROM note_sections WHERE id = ?1",
            params![section_id],
            |row| {
                Ok(NoteSectionSummary {
                    id: section_id.to_string(),
                    notebook_id: row.get(0)?,
                    title: title.to_string(),
                    sort_order: row.get(1)?,
                    updated_at: now_ms,
                })
            },
        )
        .map_err(|e| db_err("read note_section", e))
    }

    fn soft_delete_section(
        &self,
        section_id: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<(), AppError> {
        let mut conn = self.lock_writer();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("tx delete section", e))?;
        let touched_att_ids = collect_block_attachment_ids(
            &tx,
            "SELECT DISTINCT cba.attachment_id
             FROM canvas_block_attachments cba
             JOIN canvas_blocks cb ON cb.id = cba.block_id
             JOIN note_pages p ON p.id = cb.page_id
             WHERE cba.deleted_at_hlc IS NULL AND cb.deleted_at_hlc IS NULL AND p.section_id = ?1",
            section_id,
        )?;
        tx.execute(
            "UPDATE canvas_block_refs SET deleted_at_hlc = ?2, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc IS NULL AND block_id IN (
               SELECT cb.id FROM canvas_blocks cb
               JOIN note_pages p ON p.id = cb.page_id
               WHERE p.section_id = ?1
             )",
            params![section_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("tombstone section refs", e))?;
        tx.execute(
            "UPDATE canvas_edges SET deleted_at_hlc = ?2, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc IS NULL AND page_id IN (
               SELECT id FROM note_pages WHERE section_id = ?1
             )",
            params![section_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("tombstone section edges", e))?;
        tx.execute(
            "UPDATE canvas_blocks SET deleted_at_hlc = ?2, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc IS NULL AND page_id IN (
               SELECT id FROM note_pages WHERE section_id = ?1
             )",
            params![section_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("tombstone section blocks", e))?;
        reconcile_attachment_refs(&tx, &touched_att_ids, hlc_ts)?;
        tx.execute(
            "UPDATE note_pages SET deleted_at_hlc = ?2, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc IS NULL AND section_id = ?1",
            params![section_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("tombstone section pages", e))?;
        tx.execute(
            "UPDATE note_sections SET deleted_at_hlc = ?2, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc IS NULL AND id = ?1",
            params![section_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("tombstone section", e))?;
        tx.commit().map_err(|e| db_err("commit delete section", e))
    }

    fn create_page(
        &self,
        id: &str,
        section_id: &str,
        title: &str,
        device_id: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<NotePageSummary, AppError> {
        let conn = self.lock_writer();
        let sec_ok: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM note_sections WHERE id = ?1 AND deleted_at_hlc IS NULL",
                params![section_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| db_err("check section exists", e))?;
        if sec_ok.is_none() {
            return Err(AppError::internal("note_section_not_found"));
        }
        let sort_order: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(sort_order) + 1, 0) FROM note_pages WHERE section_id = ?1 AND deleted_at_hlc IS NULL",
                params![section_id],
                |row| row.get(0),
            )
            .map_err(|e| db_err("page sort_order", e))?;
        conn.execute(
            "INSERT INTO note_pages (id, section_id, title, sort_order, device_id, hlc_ts, deleted_at_hlc, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, ?7)",
            params![id, section_id, title, sort_order, device_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("insert note_page", e))?;
        Ok(NotePageSummary {
            id: id.to_string(),
            section_id: section_id.to_string(),
            title: title.to_string(),
            sort_order,
            updated_at: now_ms,
        })
    }

    fn rename_page(
        &self,
        page_id: &str,
        title: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<NotePageSummary, AppError> {
        let conn = self.lock_writer();
        let changed = conn
            .execute(
                "UPDATE note_pages SET title = ?2, hlc_ts = ?3, updated_at = ?4
                 WHERE id = ?1 AND deleted_at_hlc IS NULL",
                params![page_id, title, hlc_ts, now_ms],
            )
            .map_err(|e| db_err("rename note_page", e))?;
        if changed == 0 {
            return Err(AppError::internal("note_page_not_found"));
        }
        conn.query_row(
            "SELECT section_id, sort_order FROM note_pages WHERE id = ?1",
            params![page_id],
            |row| {
                Ok(NotePageSummary {
                    id: page_id.to_string(),
                    section_id: row.get(0)?,
                    title: title.to_string(),
                    sort_order: row.get(1)?,
                    updated_at: now_ms,
                })
            },
        )
        .map_err(|e| db_err("read note_page", e))
    }

    fn soft_delete_page(&self, page_id: &str, hlc_ts: &str, now_ms: i64) -> Result<(), AppError> {
        let mut conn = self.lock_writer();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("tx delete page", e))?;
        let touched_att_ids = collect_block_attachment_ids(
            &tx,
            "SELECT DISTINCT cba.attachment_id
             FROM canvas_block_attachments cba
             JOIN canvas_blocks cb ON cb.id = cba.block_id
             WHERE cba.deleted_at_hlc IS NULL AND cb.deleted_at_hlc IS NULL AND cb.page_id = ?1",
            page_id,
        )?;
        tx.execute(
            "UPDATE canvas_block_refs SET deleted_at_hlc = ?2, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc IS NULL AND block_id IN (
               SELECT id FROM canvas_blocks WHERE page_id = ?1
             )",
            params![page_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("tombstone page refs", e))?;
        tx.execute(
            "UPDATE canvas_edges SET deleted_at_hlc = ?2, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc IS NULL AND page_id = ?1",
            params![page_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("tombstone page edges", e))?;
        tx.execute(
            "UPDATE canvas_blocks SET deleted_at_hlc = ?2, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc IS NULL AND page_id = ?1",
            params![page_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("tombstone page blocks", e))?;
        reconcile_attachment_refs(&tx, &touched_att_ids, hlc_ts)?;
        tx.execute(
            "UPDATE note_pages SET deleted_at_hlc = ?2, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc IS NULL AND id = ?1",
            params![page_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("tombstone page", e))?;
        tx.commit().map_err(|e| db_err("commit delete page", e))
    }

    fn reorder_sections(
        &self,
        notebook_id: &str,
        ordered_ids: &[String],
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<(), AppError> {
        let mut conn = self.lock_writer();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("tx reorder sections", e))?;
        let mut seen = BTreeSet::new();
        let mut next_order: i64 = 0;
        for id in ordered_ids {
            if !seen.insert(id.as_str()) {
                continue;
            }
            let updated = tx
                .execute(
                    "UPDATE note_sections
                     SET sort_order = ?3, hlc_ts = ?4, updated_at = ?5
                     WHERE id = ?1 AND notebook_id = ?2 AND deleted_at_hlc IS NULL",
                    params![id, notebook_id, next_order, hlc_ts, now_ms],
                )
                .map_err(|e| db_err("reorder section", e))?;
            if updated > 0 {
                next_order += 1;
            }
        }
        // Keep any remaining live sections in their relative order after the explicit list.
        let rest: Vec<String> = {
            let mut stmt = tx
                .prepare(
                    "SELECT id FROM note_sections
                     WHERE notebook_id = ?1 AND deleted_at_hlc IS NULL
                     ORDER BY sort_order ASC, created_at ASC",
                )
                .map_err(|e| db_err("query remaining sections", e))?;
            let rows = stmt
                .query_map(params![notebook_id], |row| row.get::<_, String>(0))
                .map_err(|e| db_err("read remaining sections", e))?;
            let mut out = Vec::new();
            for row in rows {
                let id = row.map_err(|e| db_err("row remaining section", e))?;
                if !seen.contains(id.as_str()) {
                    out.push(id);
                }
            }
            out
        };
        for id in rest {
            tx.execute(
                "UPDATE note_sections
                 SET sort_order = ?2, hlc_ts = ?3, updated_at = ?4
                 WHERE id = ?1",
                params![id, next_order, hlc_ts, now_ms],
            )
            .map_err(|e| db_err("reorder trailing section", e))?;
            next_order += 1;
        }
        tx.commit()
            .map_err(|e| db_err("commit reorder sections", e))
    }

    fn move_section(
        &self,
        section_id: &str,
        target_notebook_id: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<NoteSectionSummary, AppError> {
        let mut conn = self.lock_writer();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("tx move section", e))?;
        let nb_ok: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM notebooks WHERE id = ?1 AND deleted_at_hlc IS NULL",
                params![target_notebook_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| db_err("check target notebook", e))?;
        if nb_ok.is_none() {
            return Err(AppError::internal("notebook_not_found"));
        }
        let sort_order: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(sort_order) + 1, 0)
                 FROM note_sections
                 WHERE notebook_id = ?1 AND deleted_at_hlc IS NULL",
                params![target_notebook_id],
                |row| row.get(0),
            )
            .map_err(|e| db_err("target section sort_order", e))?;
        let changed = tx
            .execute(
                "UPDATE note_sections
                 SET notebook_id = ?2, sort_order = ?3, hlc_ts = ?4, updated_at = ?5
                 WHERE id = ?1 AND deleted_at_hlc IS NULL",
                params![section_id, target_notebook_id, sort_order, hlc_ts, now_ms],
            )
            .map_err(|e| db_err("move section", e))?;
        if changed == 0 {
            return Err(AppError::internal("note_section_not_found"));
        }
        let title: String = tx
            .query_row(
                "SELECT title FROM note_sections WHERE id = ?1",
                params![section_id],
                |row| row.get(0),
            )
            .map_err(|e| db_err("read moved section title", e))?;
        tx.commit().map_err(|e| db_err("commit move section", e))?;
        Ok(NoteSectionSummary {
            id: section_id.to_string(),
            notebook_id: target_notebook_id.to_string(),
            title,
            sort_order,
            updated_at: now_ms,
        })
    }

    fn reorder_pages(
        &self,
        section_id: &str,
        ordered_ids: &[String],
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<(), AppError> {
        let mut conn = self.lock_writer();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("tx reorder pages", e))?;
        let mut seen = BTreeSet::new();
        let mut next_order: i64 = 0;
        for id in ordered_ids {
            if !seen.insert(id.as_str()) {
                continue;
            }
            let updated = tx
                .execute(
                    "UPDATE note_pages
                     SET sort_order = ?3, hlc_ts = ?4, updated_at = ?5
                     WHERE id = ?1 AND section_id = ?2 AND deleted_at_hlc IS NULL",
                    params![id, section_id, next_order, hlc_ts, now_ms],
                )
                .map_err(|e| db_err("reorder page", e))?;
            if updated > 0 {
                next_order += 1;
            }
        }
        let rest: Vec<String> = {
            let mut stmt = tx
                .prepare(
                    "SELECT id FROM note_pages
                     WHERE section_id = ?1 AND deleted_at_hlc IS NULL
                     ORDER BY sort_order ASC, created_at ASC",
                )
                .map_err(|e| db_err("query remaining pages", e))?;
            let rows = stmt
                .query_map(params![section_id], |row| row.get::<_, String>(0))
                .map_err(|e| db_err("read remaining pages", e))?;
            let mut out = Vec::new();
            for row in rows {
                let id = row.map_err(|e| db_err("row remaining page", e))?;
                if !seen.contains(id.as_str()) {
                    out.push(id);
                }
            }
            out
        };
        for id in rest {
            tx.execute(
                "UPDATE note_pages
                 SET sort_order = ?2, hlc_ts = ?3, updated_at = ?4
                 WHERE id = ?1",
                params![id, next_order, hlc_ts, now_ms],
            )
            .map_err(|e| db_err("reorder trailing page", e))?;
            next_order += 1;
        }
        tx.commit().map_err(|e| db_err("commit reorder pages", e))
    }

    fn move_page(
        &self,
        page_id: &str,
        target_section_id: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<NotePageSummary, AppError> {
        let mut conn = self.lock_writer();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("tx move page", e))?;
        let sec_ok: Option<i64> = tx
            .query_row(
                "SELECT 1
                 FROM note_sections s
                 JOIN notebooks n ON n.id = s.notebook_id
                 WHERE s.id = ?1 AND s.deleted_at_hlc IS NULL AND n.deleted_at_hlc IS NULL",
                params![target_section_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| db_err("check target section", e))?;
        if sec_ok.is_none() {
            return Err(AppError::internal("note_section_not_found"));
        }
        let sort_order: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(sort_order) + 1, 0)
                 FROM note_pages
                 WHERE section_id = ?1 AND deleted_at_hlc IS NULL",
                params![target_section_id],
                |row| row.get(0),
            )
            .map_err(|e| db_err("target page sort_order", e))?;
        let changed = tx
            .execute(
                "UPDATE note_pages
                 SET section_id = ?2, sort_order = ?3, hlc_ts = ?4, updated_at = ?5
                 WHERE id = ?1 AND deleted_at_hlc IS NULL",
                params![page_id, target_section_id, sort_order, hlc_ts, now_ms],
            )
            .map_err(|e| db_err("move page", e))?;
        if changed == 0 {
            return Err(AppError::internal("note_page_not_found"));
        }
        let title: String = tx
            .query_row(
                "SELECT title FROM note_pages WHERE id = ?1",
                params![page_id],
                |row| row.get(0),
            )
            .map_err(|e| db_err("read moved page title", e))?;
        tx.commit().map_err(|e| db_err("commit move page", e))?;
        Ok(NotePageSummary {
            id: page_id.to_string(),
            section_id: target_section_id.to_string(),
            title,
            sort_order,
            updated_at: now_ms,
        })
    }

    fn duplicate_page(
        &self,
        source_page_id: &str,
        new_page_id: &str,
        new_title: &str,
        device_id: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<NotePageSnapshot, AppError> {
        let mut conn = self.lock_writer();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("tx duplicate page", e))?;

        let (section_id, src_sort, viewport) = tx
            .query_row(
                "SELECT p.section_id, p.sort_order,
                        COALESCE(v.viewport_x, 0.0),
                        COALESCE(v.viewport_y, 0.0),
                        COALESCE(v.viewport_zoom, 1.0)
                 FROM note_pages p
                 JOIN note_sections s ON s.id = p.section_id
                 JOIN notebooks n ON n.id = s.notebook_id
                 LEFT JOIN note_page_viewports v
                   ON v.page_id = p.id AND v.device_id = ?2
                 WHERE p.id = ?1
                   AND p.deleted_at_hlc IS NULL
                   AND s.deleted_at_hlc IS NULL
                   AND n.deleted_at_hlc IS NULL",
                params![source_page_id, device_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        CanvasViewport {
                            x: row.get(2)?,
                            y: row.get(3)?,
                            zoom: row.get(4)?,
                        },
                    ))
                },
            )
            .optional()
            .map_err(|e| db_err("load source page for duplicate", e))?
            .ok_or_else(|| AppError::internal("note_page_not_found"))?;

        let new_sort = src_sort + 1;
        tx.execute(
            "UPDATE note_pages
             SET sort_order = sort_order + 1, hlc_ts = ?3, updated_at = ?4
             WHERE section_id = ?1 AND sort_order >= ?2 AND deleted_at_hlc IS NULL",
            params![&section_id, new_sort, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("shift sibling pages for duplicate", e))?;

        tx.execute(
            "INSERT INTO note_pages (id, section_id, title, sort_order, device_id, hlc_ts, deleted_at_hlc, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, ?7)",
            params![new_page_id, &section_id, new_title, new_sort, device_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("insert duplicated page", e))?;

        tx.execute(
            "INSERT INTO note_page_viewports (page_id, device_id, viewport_x, viewport_y, viewport_zoom, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![new_page_id, device_id, viewport.x, viewport.y, viewport.zoom, now_ms],
        )
        .map_err(|e| db_err("insert duplicated page viewport", e))?;

        let mut att_map: HashMap<String, Vec<String>> = HashMap::new();
        {
            let mut stmt = tx
                .prepare(
                    "SELECT cba.block_id, cba.attachment_id
                     FROM canvas_block_attachments cba
                     JOIN canvas_blocks cb ON cb.id = cba.block_id
                     WHERE cb.page_id = ?1 AND cb.deleted_at_hlc IS NULL AND cba.deleted_at_hlc IS NULL",
                )
                .map_err(|e| db_err("prepare source block atts", e))?;
            let rows = stmt
                .query_map(params![source_page_id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|e| db_err("query source block atts", e))?;
            for row in rows {
                let (bid, aid) = row.map_err(|e| db_err("read source block att", e))?;
                att_map.entry(bid).or_default().push(aid);
            }
        }

        type RefRow = (
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
        );
        let mut ref_map: HashMap<String, RefRow> = HashMap::new();
        {
            let mut stmt = tx
                .prepare(
                    "SELECT r.block_id, r.file_id, r.canonical_key, r.source_uri, r.anchor_json
                     FROM canvas_block_refs r
                     JOIN canvas_blocks cb ON cb.id = r.block_id
                     WHERE cb.page_id = ?1 AND cb.deleted_at_hlc IS NULL AND r.deleted_at_hlc IS NULL",
                )
                .map_err(|e| db_err("prepare source block refs", e))?;
            let rows = stmt
                .query_map(params![source_page_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        (row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?),
                    ))
                })
                .map_err(|e| db_err("query source block refs", e))?;
            for row in rows {
                let (bid, tup) = row.map_err(|e| db_err("read source block ref", e))?;
                ref_map.insert(bid, tup);
            }
        }

        struct SrcBlock {
            id: String,
            block_type: String,
            x: f64,
            y: f64,
            w: f64,
            h: f64,
            z_index: i64,
            payload_json: String,
            fallback_text: Option<String>,
            schema_version: i64,
            source_missing: bool,
        }
        let src_blocks: Vec<SrcBlock> = {
            let mut stmt = tx
                .prepare(
                    "SELECT b.id, b.block_type, b.x, b.y, b.w, b.h, b.z_index,
                            b.payload_json, b.fallback_text, b.schema_version,
                            COALESCE(ls.source_missing, 0)
                     FROM canvas_blocks b
                     LEFT JOIN canvas_block_local_state ls
                       ON ls.block_id = b.id AND ls.device_id = ?2
                     WHERE b.page_id = ?1 AND b.deleted_at_hlc IS NULL
                     ORDER BY b.z_index ASC, b.id ASC",
                )
                .map_err(|e| db_err("prepare source blocks", e))?;
            let rows = stmt
                .query_map(params![source_page_id, device_id], |row| {
                    let missing_int: i64 = row.get(10)?;
                    Ok(SrcBlock {
                        id: row.get(0)?,
                        block_type: row.get(1)?,
                        x: row.get(2)?,
                        y: row.get(3)?,
                        w: row.get(4)?,
                        h: row.get(5)?,
                        z_index: row.get(6)?,
                        payload_json: row.get(7)?,
                        fallback_text: row.get(8)?,
                        schema_version: row.get(9)?,
                        source_missing: missing_int != 0,
                    })
                })
                .map_err(|e| db_err("query source blocks", e))?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| db_err("read source blocks", e))?
        };

        let mut id_map: HashMap<String, String> = HashMap::new();
        let mut touched_att_ids: BTreeSet<String> = BTreeSet::new();
        let mut new_blocks: Vec<CanvasBlockDto> = Vec::with_capacity(src_blocks.len());

        for sb in src_blocks {
            let new_bid = Uuid::now_v7().to_string();
            id_map.insert(sb.id.clone(), new_bid.clone());
            tx.execute(
                "INSERT INTO canvas_blocks (
                    id, page_id, block_type, x, y, w, h, z_index,
                    payload_json, fallback_text, schema_version, device_id, hlc_ts, deleted_at_hlc, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, NULL, ?14)",
                params![
                    &new_bid,
                    new_page_id,
                    &sb.block_type,
                    sb.x,
                    sb.y,
                    sb.w,
                    sb.h,
                    sb.z_index,
                    &sb.payload_json,
                    &sb.fallback_text,
                    sb.schema_version,
                    device_id,
                    hlc_ts,
                    now_ms,
                ],
            )
            .map_err(|e| db_err("insert duplicated block", e))?;

            let atts = att_map.remove(&sb.id).unwrap_or_default();
            for aid in &atts {
                tx.execute(
                    "INSERT INTO canvas_block_attachments (block_id, attachment_id, hlc_ts, deleted_at_hlc)
                     VALUES (?1, ?2, ?3, NULL)",
                    params![&new_bid, aid, hlc_ts],
                )
                .map_err(|e| db_err("insert duplicated block att", e))?;
                touched_att_ids.insert(aid.clone());
            }

            let (file_id, canonical_key, source_uri, anchor_json) =
                ref_map.remove(&sb.id).unwrap_or((None, None, None, None));
            if file_id.is_some()
                || canonical_key.is_some()
                || source_uri.is_some()
                || anchor_json.is_some()
            {
                let ref_id = primary_ref_id(&new_bid);
                tx.execute(
                    "INSERT INTO canvas_block_refs (
                        id, block_id, file_id, canonical_key, source_uri, anchor_json,
                        device_id, hlc_ts, deleted_at_hlc, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, ?9)",
                    params![
                        &ref_id,
                        &new_bid,
                        &file_id,
                        &canonical_key,
                        &source_uri,
                        &anchor_json,
                        device_id,
                        hlc_ts,
                        now_ms,
                    ],
                )
                .map_err(|e| db_err("insert duplicated block ref", e))?;
                if let Some(ref src_uri) = source_uri {
                    if !src_uri.is_empty() {
                        tx.execute(
                            "INSERT INTO canvas_local_uri_bindings (owner_kind, owner_id, device_id, local_uri, updated_at)
                             VALUES ('block_ref', ?1, ?2, ?3, ?4)
                             ON CONFLICT(owner_kind, owner_id, device_id) DO UPDATE SET
                                local_uri = excluded.local_uri,
                                updated_at = excluded.updated_at",
                            params![&ref_id, device_id, src_uri, now_ms],
                        )
                        .map_err(|e| db_err("insert duplicated block ref binding", e))?;
                    }
                }
            }

            if sb.source_missing {
                tx.execute(
                    "INSERT INTO canvas_block_local_state (block_id, device_id, source_missing, updated_at)
                     VALUES (?1, ?2, 1, ?3)",
                    params![&new_bid, device_id, now_ms],
                )
                .map_err(|e| db_err("insert duplicated block local state", e))?;
            }

            new_blocks.push(CanvasBlockDto {
                id: new_bid,
                page_id: new_page_id.to_string(),
                block_type: sb.block_type,
                x: sb.x,
                y: sb.y,
                w: sb.w,
                h: sb.h,
                z_index: sb.z_index,
                payload_json: sb.payload_json,
                attachment_ids: atts,
                file_id,
                canonical_key,
                source_uri,
                anchor_json,
                source_missing: sb.source_missing,
                fallback_text: sb.fallback_text,
                schema_version: sb.schema_version,
                updated_at: now_ms,
            });
        }

        reconcile_attachment_refs(&tx, &touched_att_ids, hlc_ts)?;

        struct SrcEdge {
            from_block_id: String,
            to_block_id: String,
            from_port: String,
            to_port: String,
            style_json: String,
            label: Option<String>,
        }
        let src_edges: Vec<SrcEdge> = {
            let mut stmt = tx
                .prepare(
                    "SELECT from_block_id, to_block_id, from_port, to_port, style_json, label
                     FROM canvas_edges
                     WHERE page_id = ?1 AND deleted_at_hlc IS NULL",
                )
                .map_err(|e| db_err("prepare source edges", e))?;
            let rows = stmt
                .query_map(params![source_page_id], |row| {
                    Ok(SrcEdge {
                        from_block_id: row.get(0)?,
                        to_block_id: row.get(1)?,
                        from_port: row.get(2)?,
                        to_port: row.get(3)?,
                        style_json: row.get(4)?,
                        label: row.get(5)?,
                    })
                })
                .map_err(|e| db_err("query source edges", e))?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| db_err("read source edges", e))?
        };

        let mut new_edges: Vec<CanvasEdgeDto> = Vec::with_capacity(src_edges.len());
        for se in src_edges {
            let (Some(new_from), Some(new_to)) =
                (id_map.get(&se.from_block_id), id_map.get(&se.to_block_id))
            else {
                continue;
            };
            let new_eid = Uuid::now_v7().to_string();
            tx.execute(
                "INSERT INTO canvas_edges (
                    id, page_id, from_block_id, to_block_id, from_port, to_port,
                    style_json, label, device_id, hlc_ts, deleted_at_hlc, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL, ?11)",
                params![
                    &new_eid,
                    new_page_id,
                    new_from,
                    new_to,
                    &se.from_port,
                    &se.to_port,
                    &se.style_json,
                    &se.label,
                    device_id,
                    hlc_ts,
                    now_ms,
                ],
            )
            .map_err(|e| db_err("insert duplicated edge", e))?;
            new_edges.push(CanvasEdgeDto {
                id: new_eid,
                page_id: new_page_id.to_string(),
                from_block_id: new_from.clone(),
                to_block_id: new_to.clone(),
                from_port: se.from_port,
                to_port: se.to_port,
                style_json: se.style_json,
                label: se.label,
                updated_at: now_ms,
            });
        }

        tx.commit()
            .map_err(|e| db_err("commit duplicate page", e))?;
        Ok(NotePageSnapshot {
            page: NotePageSummary {
                id: new_page_id.to_string(),
                section_id,
                title: new_title.to_string(),
                sort_order: new_sort,
                updated_at: now_ms,
            },
            viewport,
            blocks: new_blocks,
            edges: new_edges,
        })
    }

    fn list_trash(&self) -> Result<NotesTrashSnapshot, AppError> {
        let conn = self.lock_reader();
        let mut items: Vec<NotesTrashItem> = Vec::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT id, title, deleted_at_hlc, updated_at
                     FROM notebooks
                     WHERE deleted_at_hlc IS NOT NULL AND title <> char(1)",
                )
                .map_err(|e| db_err("prepare trashed notebooks", e))?;
            let rows = stmt
                .query_map([], |row| {
                    Ok(NotesTrashItem {
                        kind: NotesTrashItemKind::Notebook,
                        id: row.get(0)?,
                        title: row.get(1)?,
                        parent_title: None,
                        deleted_at_hlc: row.get(2)?,
                        updated_at: row.get(3)?,
                    })
                })
                .map_err(|e| db_err("query trashed notebooks", e))?;
            for row in rows {
                items.push(row.map_err(|e| db_err("read trashed notebook", e))?);
            }
        }
        {
            let mut stmt = conn
                .prepare(
                    "SELECT s.id, s.title, n.title, s.deleted_at_hlc, s.updated_at
                     FROM note_sections s
                     JOIN notebooks n ON n.id = s.notebook_id
                     WHERE s.deleted_at_hlc IS NOT NULL AND s.title <> char(1)
                       AND n.deleted_at_hlc IS NULL",
                )
                .map_err(|e| db_err("prepare trashed sections", e))?;
            let rows = stmt
                .query_map([], |row| {
                    Ok(NotesTrashItem {
                        kind: NotesTrashItemKind::Section,
                        id: row.get(0)?,
                        title: row.get(1)?,
                        parent_title: Some(row.get(2)?),
                        deleted_at_hlc: row.get(3)?,
                        updated_at: row.get(4)?,
                    })
                })
                .map_err(|e| db_err("query trashed sections", e))?;
            for row in rows {
                items.push(row.map_err(|e| db_err("read trashed section", e))?);
            }
        }
        {
            let mut stmt = conn
                .prepare(
                    "SELECT p.id, p.title, s.title, p.deleted_at_hlc, p.updated_at
                     FROM note_pages p
                     JOIN note_sections s ON s.id = p.section_id
                     JOIN notebooks n ON n.id = s.notebook_id
                     WHERE p.deleted_at_hlc IS NOT NULL AND p.title <> char(1)
                       AND s.deleted_at_hlc IS NULL
                       AND n.deleted_at_hlc IS NULL",
                )
                .map_err(|e| db_err("prepare trashed pages", e))?;
            let rows = stmt
                .query_map([], |row| {
                    Ok(NotesTrashItem {
                        kind: NotesTrashItemKind::Page,
                        id: row.get(0)?,
                        title: row.get(1)?,
                        parent_title: Some(row.get(2)?),
                        deleted_at_hlc: row.get(3)?,
                        updated_at: row.get(4)?,
                    })
                })
                .map_err(|e| db_err("query trashed pages", e))?;
            for row in rows {
                items.push(row.map_err(|e| db_err("read trashed page", e))?);
            }
        }
        items.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| b.deleted_at_hlc.cmp(&a.deleted_at_hlc))
        });
        items.truncate(200);
        Ok(NotesTrashSnapshot { items })
    }

    fn restore_notebook(
        &self,
        notebook_id: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<Vec<(String, String)>, AppError> {
        let mut conn = self.lock_writer();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("tx restore notebook", e))?;
        let tombstone: String = tx
            .query_row(
                "SELECT deleted_at_hlc FROM notebooks
                 WHERE id = ?1 AND deleted_at_hlc IS NOT NULL AND title <> char(1)",
                params![notebook_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| db_err("find trashed notebook", e))?
            .ok_or_else(|| AppError::internal("notebook_not_found"))?;
        tx.execute(
            "UPDATE notebooks SET deleted_at_hlc = NULL, hlc_ts = ?2, updated_at = ?3
             WHERE id = ?1 AND deleted_at_hlc = ?4",
            params![notebook_id, hlc_ts, now_ms, &tombstone],
        )
        .map_err(|e| db_err("restore notebook", e))?;
        tx.execute(
            "UPDATE note_sections SET deleted_at_hlc = NULL, hlc_ts = ?2, updated_at = ?3
             WHERE notebook_id = ?1 AND deleted_at_hlc = ?4",
            params![notebook_id, hlc_ts, now_ms, &tombstone],
        )
        .map_err(|e| db_err("restore notebook sections", e))?;
        tx.execute(
            "UPDATE note_pages SET deleted_at_hlc = NULL, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc = ?4 AND section_id IN (
               SELECT id FROM note_sections WHERE notebook_id = ?1
             )",
            params![notebook_id, hlc_ts, now_ms, &tombstone],
        )
        .map_err(|e| db_err("restore notebook pages", e))?;
        tx.execute(
            "UPDATE canvas_blocks SET deleted_at_hlc = NULL, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc = ?4 AND page_id IN (
               SELECT p.id FROM note_pages p
               JOIN note_sections s ON s.id = p.section_id
               WHERE s.notebook_id = ?1
             )",
            params![notebook_id, hlc_ts, now_ms, &tombstone],
        )
        .map_err(|e| db_err("restore notebook blocks", e))?;
        tx.execute(
            "UPDATE canvas_edges SET deleted_at_hlc = NULL, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc = ?4 AND page_id IN (
               SELECT p.id FROM note_pages p
               JOIN note_sections s ON s.id = p.section_id
               WHERE s.notebook_id = ?1
             )",
            params![notebook_id, hlc_ts, now_ms, &tombstone],
        )
        .map_err(|e| db_err("restore notebook edges", e))?;
        tx.execute(
            "UPDATE canvas_block_refs SET deleted_at_hlc = NULL, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc = ?4 AND block_id IN (
               SELECT cb.id FROM canvas_blocks cb
               JOIN note_pages p ON p.id = cb.page_id
               JOIN note_sections s ON s.id = p.section_id
               WHERE s.notebook_id = ?1
             )",
            params![notebook_id, hlc_ts, now_ms, &tombstone],
        )
        .map_err(|e| db_err("restore notebook refs", e))?;
        let revived: Vec<(String, String)> = {
            let mut stmt = tx
                .prepare(
                    "SELECT cba.block_id, cba.attachment_id
                     FROM canvas_block_attachments cba
                     JOIN canvas_blocks cb ON cb.id = cba.block_id
                     JOIN note_pages p ON p.id = cb.page_id
                     JOIN note_sections s ON s.id = p.section_id
                     WHERE s.notebook_id = ?1
                       AND cb.deleted_at_hlc IS NULL
                       AND cba.deleted_at_hlc IS NULL",
                )
                .map_err(|e| db_err("query revived notebook atts", e))?;
            let rows = stmt
                .query_map(params![notebook_id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|e| db_err("read revived notebook atts", e))?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| db_err("collect revived notebook atts", e))?
        };
        let touched_att_ids: BTreeSet<String> = revived.iter().map(|(_, a)| a.clone()).collect();
        reconcile_attachment_refs(&tx, &touched_att_ids, hlc_ts)?;
        tx.commit()
            .map_err(|e| db_err("commit restore notebook", e))?;
        Ok(revived)
    }

    fn restore_section(
        &self,
        section_id: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<Vec<(String, String)>, AppError> {
        let mut conn = self.lock_writer();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("tx restore section", e))?;
        let (notebook_id, tombstone): (String, String) = tx
            .query_row(
                "SELECT notebook_id, deleted_at_hlc FROM note_sections
                 WHERE id = ?1 AND deleted_at_hlc IS NOT NULL AND title <> char(1)",
                params![section_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|e| db_err("find trashed section", e))?
            .ok_or_else(|| AppError::internal("note_section_not_found"))?;
        tx.execute(
            "UPDATE notebooks SET deleted_at_hlc = NULL, hlc_ts = ?2, updated_at = ?3
             WHERE id = ?1 AND deleted_at_hlc IS NOT NULL",
            params![&notebook_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("ensure parent notebook live", e))?;
        tx.execute(
            "UPDATE note_sections SET deleted_at_hlc = NULL, hlc_ts = ?2, updated_at = ?3
             WHERE id = ?1 AND deleted_at_hlc = ?4",
            params![section_id, hlc_ts, now_ms, &tombstone],
        )
        .map_err(|e| db_err("restore section", e))?;
        tx.execute(
            "UPDATE note_pages SET deleted_at_hlc = NULL, hlc_ts = ?2, updated_at = ?3
             WHERE section_id = ?1 AND deleted_at_hlc = ?4",
            params![section_id, hlc_ts, now_ms, &tombstone],
        )
        .map_err(|e| db_err("restore section pages", e))?;
        tx.execute(
            "UPDATE canvas_blocks SET deleted_at_hlc = NULL, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc = ?4 AND page_id IN (
               SELECT id FROM note_pages WHERE section_id = ?1
             )",
            params![section_id, hlc_ts, now_ms, &tombstone],
        )
        .map_err(|e| db_err("restore section blocks", e))?;
        tx.execute(
            "UPDATE canvas_edges SET deleted_at_hlc = NULL, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc = ?4 AND page_id IN (
               SELECT id FROM note_pages WHERE section_id = ?1
             )",
            params![section_id, hlc_ts, now_ms, &tombstone],
        )
        .map_err(|e| db_err("restore section edges", e))?;
        tx.execute(
            "UPDATE canvas_block_refs SET deleted_at_hlc = NULL, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc = ?4 AND block_id IN (
               SELECT cb.id FROM canvas_blocks cb
               JOIN note_pages p ON p.id = cb.page_id
               WHERE p.section_id = ?1
             )",
            params![section_id, hlc_ts, now_ms, &tombstone],
        )
        .map_err(|e| db_err("restore section refs", e))?;
        let revived: Vec<(String, String)> = {
            let mut stmt = tx
                .prepare(
                    "SELECT cba.block_id, cba.attachment_id
                     FROM canvas_block_attachments cba
                     JOIN canvas_blocks cb ON cb.id = cba.block_id
                     JOIN note_pages p ON p.id = cb.page_id
                     WHERE p.section_id = ?1
                       AND cb.deleted_at_hlc IS NULL
                       AND cba.deleted_at_hlc IS NULL",
                )
                .map_err(|e| db_err("query revived section atts", e))?;
            let rows = stmt
                .query_map(params![section_id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|e| db_err("read revived section atts", e))?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| db_err("collect revived section atts", e))?
        };
        let touched_att_ids: BTreeSet<String> = revived.iter().map(|(_, a)| a.clone()).collect();
        reconcile_attachment_refs(&tx, &touched_att_ids, hlc_ts)?;
        tx.commit()
            .map_err(|e| db_err("commit restore section", e))?;
        Ok(revived)
    }

    fn restore_page(
        &self,
        page_id: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<Vec<(String, String)>, AppError> {
        let mut conn = self.lock_writer();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("tx restore page", e))?;
        let (section_id, tombstone): (String, String) = tx
            .query_row(
                "SELECT section_id, deleted_at_hlc FROM note_pages
                 WHERE id = ?1 AND deleted_at_hlc IS NOT NULL AND title <> char(1)",
                params![page_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|e| db_err("find trashed page", e))?
            .ok_or_else(|| AppError::internal("note_page_not_found"))?;
        let notebook_id: String = tx
            .query_row(
                "SELECT notebook_id FROM note_sections WHERE id = ?1",
                params![&section_id],
                |row| row.get(0),
            )
            .map_err(|e| db_err("find parent section notebook", e))?;
        tx.execute(
            "UPDATE notebooks SET deleted_at_hlc = NULL, hlc_ts = ?2, updated_at = ?3
             WHERE id = ?1 AND deleted_at_hlc IS NOT NULL",
            params![&notebook_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("ensure parent notebook live", e))?;
        tx.execute(
            "UPDATE note_sections SET deleted_at_hlc = NULL, hlc_ts = ?2, updated_at = ?3
             WHERE id = ?1 AND deleted_at_hlc IS NOT NULL",
            params![&section_id, hlc_ts, now_ms],
        )
        .map_err(|e| db_err("ensure parent section live", e))?;
        tx.execute(
            "UPDATE note_pages SET deleted_at_hlc = NULL, hlc_ts = ?2, updated_at = ?3
             WHERE id = ?1 AND deleted_at_hlc = ?4",
            params![page_id, hlc_ts, now_ms, &tombstone],
        )
        .map_err(|e| db_err("restore page", e))?;
        tx.execute(
            "UPDATE canvas_blocks SET deleted_at_hlc = NULL, hlc_ts = ?2, updated_at = ?3
             WHERE page_id = ?1 AND deleted_at_hlc = ?4",
            params![page_id, hlc_ts, now_ms, &tombstone],
        )
        .map_err(|e| db_err("restore page blocks", e))?;
        tx.execute(
            "UPDATE canvas_edges SET deleted_at_hlc = NULL, hlc_ts = ?2, updated_at = ?3
             WHERE page_id = ?1 AND deleted_at_hlc = ?4",
            params![page_id, hlc_ts, now_ms, &tombstone],
        )
        .map_err(|e| db_err("restore page edges", e))?;
        tx.execute(
            "UPDATE canvas_block_refs SET deleted_at_hlc = NULL, hlc_ts = ?2, updated_at = ?3
             WHERE deleted_at_hlc = ?4 AND block_id IN (
               SELECT id FROM canvas_blocks WHERE page_id = ?1
             )",
            params![page_id, hlc_ts, now_ms, &tombstone],
        )
        .map_err(|e| db_err("restore page refs", e))?;
        let revived: Vec<(String, String)> = {
            let mut stmt = tx
                .prepare(
                    "SELECT cba.block_id, cba.attachment_id
                     FROM canvas_block_attachments cba
                     JOIN canvas_blocks cb ON cb.id = cba.block_id
                     WHERE cb.page_id = ?1
                       AND cb.deleted_at_hlc IS NULL
                       AND cba.deleted_at_hlc IS NULL",
                )
                .map_err(|e| db_err("query revived page atts", e))?;
            let rows = stmt
                .query_map(params![page_id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|e| db_err("read revived page atts", e))?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| db_err("collect revived page atts", e))?
        };
        let touched_att_ids: BTreeSet<String> = revived.iter().map(|(_, a)| a.clone()).collect();
        reconcile_attachment_refs(&tx, &touched_att_ids, hlc_ts)?;
        tx.commit().map_err(|e| db_err("commit restore page", e))?;
        Ok(revived)
    }

    fn empty_trash(&self, hlc_ts: &str, now_ms: i64) -> Result<ErasedTrash, AppError> {
        let mut conn = self.lock_writer();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("tx empty trash", e))?;
        // Blocks the user deleted earlier are on these pages too: the page takes them along.
        const PAGES: &str =
            "SELECT id FROM note_pages WHERE deleted_at_hlc IS NOT NULL AND title <> char(1)";
        let blocks = format!("SELECT id FROM canvas_blocks WHERE page_id IN ({PAGES})");
        tx.execute(
            &format!(
                "DELETE FROM canvas_local_uri_bindings WHERE owner_kind = 'block_ref'
                 AND owner_id IN (SELECT id FROM canvas_block_refs WHERE block_id IN ({blocks}))"
            ),
            [],
        )
        .map_err(|e| db_err("erase trashed ref bindings", e))?;
        for (what, sql) in [
            (
                "erase trashed refs",
                format!(
                    "UPDATE canvas_block_refs
                     SET file_id = NULL, canonical_key = NULL, source_uri = NULL,
                         anchor_json = NULL, hlc_ts = ?1, updated_at = ?2
                     WHERE block_id IN ({blocks})"
                ),
            ),
            (
                "erase trashed edges",
                format!(
                    "UPDATE canvas_edges
                     SET label = NULL, style_json = '{{}}', hlc_ts = ?1, updated_at = ?2
                     WHERE page_id IN ({PAGES})"
                ),
            ),
            (
                "erase trashed blocks",
                format!(
                    "UPDATE canvas_blocks
                     SET payload_json = '{{}}', fallback_text = NULL, hlc_ts = ?1, updated_at = ?2
                     WHERE page_id IN ({PAGES})"
                ),
            ),
        ] {
            tx.execute(&sql, params![hlc_ts, now_ms])
                .map_err(|e| db_err(what, e))?;
        }
        // Titles last: they mark what the statements above still had to erase.
        let mut items = 0usize;
        for table in ["note_pages", "note_sections", "notebooks"] {
            items += tx
                .execute(
                    &format!(
                        "UPDATE {table} SET title = ?3, hlc_ts = ?1, updated_at = ?2
                         WHERE deleted_at_hlc IS NOT NULL AND title <> char(1)"
                    ),
                    params![hlc_ts, now_ms, ERASED_TITLE],
                )
                .map_err(|e| db_err("erase trashed titles", e))?;
        }
        // Skips attachments any remaining page still knows, even through a deleted block:
        // that deletion may still be undone.
        let attachment_ids = {
            let mut stmt = tx
                .prepare(
                    "SELECT a.id FROM canvas_attachments a
                     WHERE EXISTS (SELECT 1 FROM canvas_block_attachments WHERE attachment_id = a.id)
                       AND NOT EXISTS (
                         SELECT 1 FROM canvas_block_attachments cba
                         JOIN canvas_blocks cb ON cb.id = cba.block_id
                         JOIN note_pages p ON p.id = cb.page_id
                         WHERE cba.attachment_id = a.id AND p.title <> char(1)
                       )",
                )
                .map_err(|e| db_err("prepare erased attachments", e))?;
            let rows = stmt
                .query_map([], |row| row.get::<_, String>(0))
                .map_err(|e| db_err("query erased attachments", e))?;
            rows.collect::<Result<BTreeSet<_>, _>>()
                .map_err(|e| db_err("read erased attachments", e))?
        };
        for id in &attachment_ids {
            tx.execute(
                "UPDATE canvas_attachments SET local_uri = NULL, hlc_ts = ?2
                 WHERE id = ?1 AND local_uri IS NOT NULL",
                params![id, hlc_ts],
            )
            .map_err(|e| db_err("erase attachment address", e))?;
            tx.execute(
                "DELETE FROM canvas_local_uri_bindings
                 WHERE owner_kind = 'attachment' AND owner_id = ?1",
                params![id],
            )
            .map_err(|e| db_err("erase attachment binding", e))?;
        }
        tx.commit().map_err(|e| db_err("commit empty trash", e))?;
        Ok(ErasedTrash {
            items: u32::try_from(items).unwrap_or(u32::MAX),
            attachment_ids,
        })
    }

    fn set_block_source_missing(
        &self,
        block_id: &str,
        device_id: &str,
        missing: bool,
        now_ms: i64,
    ) -> Result<(), AppError> {
        let conn = self.lock_writer();
        conn.execute(
            "INSERT INTO canvas_block_local_state (block_id, device_id, source_missing, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(block_id, device_id) DO UPDATE SET
                source_missing = excluded.source_missing,
                updated_at = excluded.updated_at",
            params![
                block_id,
                device_id,
                if missing { 1i64 } else { 0i64 },
                now_ms
            ],
        )
        .map_err(|e| db_err("set block source_missing", e))?;
        Ok(())
    }

    fn list_references(
        &self,
        args: &NotesListReferencesArgs,
        limit: usize,
    ) -> Result<Vec<NotesReference>, AppError> {
        let conn = self.lock_reader();
        let live_file = match args.file_id.as_deref() {
            Some(id) => resolve_live_file_id(&conn, id)?,
            None => None,
        };
        // An address can only match one that differs in letter case; Rust decides which case
        // matters. Cards keep the identity they were made with, even after it was merged.
        let mut stmt = conn
            .prepare(
                "WITH RECURSIVE same_file(id) AS (
                     SELECT ?2 WHERE ?2 IS NOT NULL
                     UNION
                     SELECT f.id FROM files f JOIN same_file s ON f.merged_into_file_id = s.id
                 )
                 SELECT n.title, s.title, p.id, p.title, b.id, b.block_type, b.payload_json,
                        b.fallback_text, r.anchor_json, r.source_uri,
                        (r.canonical_key = ?3 OR r.file_id IN (SELECT id FROM same_file)),
                        (SELECT a.local_uri
                         FROM canvas_block_attachments cba
                         JOIN canvas_attachments a ON a.id = cba.attachment_id
                         WHERE cba.block_id = b.id AND cba.deleted_at_hlc IS NULL
                           AND a.deleted_at_hlc IS NULL AND a.storage_mode = 'linked'
                           AND lower(a.local_uri) = lower(?1)
                         LIMIT 1) AS linked_uri
                 FROM canvas_blocks b
                 JOIN note_pages p ON p.id = b.page_id
                 JOIN note_sections s ON s.id = p.section_id
                 JOIN notebooks n ON n.id = s.notebook_id
                 LEFT JOIN canvas_block_refs r ON r.block_id = b.id AND r.deleted_at_hlc IS NULL
                 WHERE b.deleted_at_hlc IS NULL
                   AND p.deleted_at_hlc IS NULL
                   AND s.deleted_at_hlc IS NULL
                   AND n.deleted_at_hlc IS NULL
                   AND (lower(r.source_uri) = lower(?1)
                        OR r.canonical_key = ?3
                        OR r.file_id IN (SELECT id FROM same_file)
                        OR linked_uri IS NOT NULL)
                 ORDER BY p.updated_at DESC, p.id ASC, b.y ASC, b.x ASC, b.id ASC",
            )
            .map_err(|e| db_err("prepare note references", e))?;
        let mut rows = stmt
            .query(params![&args.uri, live_file, &args.canonical_key])
            .map_err(|e| db_err("query note references", e))?;
        let mut out: Vec<NotesReference> = Vec::new();
        while out.len() < limit {
            let Some(row) = rows.next().map_err(|e| db_err("read note reference", e))? else {
                break;
            };
            let read = |row: &rusqlite::Row<'_>| -> rusqlite::Result<Option<NotesReference>> {
                let source_uri: Option<String> = row.get(9)?;
                let same_content: Option<bool> = row.get(10)?;
                let linked_uri: Option<String> = row.get(11)?;
                let same_address = [source_uri, linked_uri]
                    .iter()
                    .flatten()
                    .any(|uri| uri_matches_target(uri, &args.uri, false));
                if !same_address && same_content != Some(true) {
                    return Ok(None);
                }
                let payload_json: String = row.get(6)?;
                let fallback_text: Option<String> = row.get(7)?;
                Ok(Some(NotesReference {
                    notebook_title: row.get(0)?,
                    section_title: row.get(1)?,
                    page_id: row.get(2)?,
                    page_title: row.get(3)?,
                    block_id: row.get(4)?,
                    block_type: row.get(5)?,
                    snippet: reference_snippet(&payload_json, fallback_text.as_deref()),
                    anchor_json: row.get(8)?,
                }))
            };
            out.extend(read(row).map_err(|e| db_err("read note reference", e))?);
        }
        Ok(out)
    }

    fn quoted_content_keys(
        &self,
        uri: &str,
        block_id: Option<&str>,
    ) -> Result<Vec<String>, AppError> {
        let conn = self.lock_reader();
        let mut stmt = conn
            .prepare(
                "SELECT r.source_uri, r.canonical_key, r.file_id
                 FROM canvas_block_refs r
                 JOIN canvas_blocks cb ON cb.id = r.block_id
                 WHERE r.deleted_at_hlc IS NULL
                   AND cb.deleted_at_hlc IS NULL
                   AND lower(r.source_uri) = lower(?1)
                   AND (?2 IS NULL OR r.block_id = ?2)",
            )
            .map_err(|e| db_err("prepare quoted content keys", e))?;
        let rows = stmt
            .query_map(params![uri, block_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(|e| db_err("query quoted content keys", e))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| db_err("read quoted content key", e))?;
        let mut keys = BTreeSet::new();
        for (source_uri, key, file_id) in rows {
            if uri_matches_target(&source_uri, uri, false) {
                keys.extend(quoted_key(&conn, key, file_id.as_deref())?);
            }
        }
        Ok(keys.into_iter().collect())
    }

    fn relink_source(
        &self,
        device_id: &str,
        old_uri: &str,
        new_uri: &str,
        block_id: Option<&str>,
        linked_meta: Option<(&str, i64, &str)>,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<RelinkedSource, AppError> {
        let mut conn = self.lock_writer();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("tx relink_source", e))?;
        let mut blocks: BTreeSet<String> = BTreeSet::new();
        let mut pages: BTreeSet<String> = BTreeSet::new();

        type RefRow = (
            String,
            String,
            String,
            String,
            Option<String>,
            Option<String>,
        );
        let refs: Vec<RefRow> = {
            let mut stmt = tx
                .prepare(
                    "SELECT r.id, r.block_id, cb.page_id, r.source_uri, r.canonical_key, r.file_id
                     FROM canvas_block_refs r
                     JOIN canvas_blocks cb ON cb.id = r.block_id
                     WHERE r.deleted_at_hlc IS NULL
                       AND cb.deleted_at_hlc IS NULL
                       AND lower(r.source_uri) = lower(?1)
                       AND (?2 IS NULL OR r.block_id = ?2)",
                )
                .map_err(|e| db_err("prepare relink refs", e))?;
            let rows = stmt
                .query_map(params![old_uri, block_id], |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                })
                .map_err(|e| db_err("query relink refs", e))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| db_err("read relink refs", e))?;
            rows
        };
        for (ref_id, owner, page_id, current, key, file_id) in refs {
            if !uri_matches_target(&current, old_uri, false) {
                continue;
            }
            // The old file's record is dropped, so keep the content key only it knew.
            let key = quoted_key(&tx, key, file_id.as_deref())?;
            tx.execute(
                "UPDATE canvas_block_refs
                 SET source_uri = ?2, canonical_key = ?3, file_id = NULL,
                     device_id = ?4, hlc_ts = ?5, updated_at = ?6
                 WHERE id = ?1",
                params![&ref_id, new_uri, key, device_id, hlc_ts, now_ms],
            )
            .map_err(|e| db_err("relink canvas_block_ref", e))?;
            bind_local_uri(&tx, "block_ref", &ref_id, device_id, new_uri, now_ms)?;
            blocks.insert(owner);
            pages.insert(page_id);
        }

        let linked: Vec<(String, String, String, String)> = {
            let mut stmt = tx
                .prepare(
                    "SELECT a.id, cb.id, cb.page_id, a.local_uri
                     FROM canvas_attachments a
                     JOIN canvas_block_attachments cba
                       ON cba.attachment_id = a.id AND cba.deleted_at_hlc IS NULL
                     JOIN canvas_blocks cb ON cb.id = cba.block_id
                     WHERE a.deleted_at_hlc IS NULL
                       AND cb.deleted_at_hlc IS NULL
                       AND a.storage_mode = 'linked'
                       AND lower(a.local_uri) = lower(?1)
                       AND (?2 IS NULL OR cb.id = ?2)",
                )
                .map_err(|e| db_err("prepare relink attachments", e))?;
            let rows = stmt
                .query_map(params![old_uri, block_id], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })
                .map_err(|e| db_err("query relink attachments", e))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| db_err("read relink attachments", e))?;
            rows
        };
        for (att_id, owner, page_id, current) in linked {
            if !uri_matches_target(&current, old_uri, false) {
                continue;
            }
            // Copies of a card share its attachment. Relinking one of them must not move the rest.
            let target = if block_id.is_some() && attachment_is_shared(&tx, &att_id, &owner)? {
                split_attachment(&tx, &att_id, &owner, hlc_ts)?
            } else {
                att_id
            };
            if let Some((mime, size_bytes, blake3_hash)) = linked_meta {
                tx.execute(
                    "UPDATE canvas_attachments
                     SET local_uri = ?2, mime = ?3, size_bytes = ?4, blake3_hash = ?5, hlc_ts = ?6
                     WHERE id = ?1",
                    params![&target, new_uri, mime, size_bytes, blake3_hash, hlc_ts],
                )
                .map_err(|e| db_err("relink attachment", e))?;
            } else {
                tx.execute(
                    "UPDATE canvas_attachments SET local_uri = ?2, hlc_ts = ?3 WHERE id = ?1",
                    params![&target, new_uri, hlc_ts],
                )
                .map_err(|e| db_err("relink attachment", e))?;
            }
            bind_local_uri(&tx, "attachment", &target, device_id, new_uri, now_ms)?;
            blocks.insert(owner);
            pages.insert(page_id);
        }

        invalidate_block_snapshots(&tx, &blocks, now_ms)?;
        clear_source_missing_for_blocks(&tx, device_id, &blocks, now_ms)?;
        tx.commit().map_err(|e| db_err("commit relink_source", e))?;
        Ok(RelinkedSource {
            page_ids: pages.into_iter().collect(),
            blocks: u32::try_from(blocks.len()).unwrap_or(u32::MAX),
        })
    }

    fn search_notebook(
        &self,
        notebook_id: Option<&str>,
        query: &str,
        limit: usize,
    ) -> Result<Vec<NotesSearchHit>, AppError> {
        let query_lower = query.trim().to_lowercase();
        if query_lower.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let conn = self.lock_reader();
        let mut hits: Vec<NotesSearchHit> = Vec::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT p.id, p.section_id, s.title, p.title, n.id, n.title
                     FROM note_pages p
                     JOIN note_sections s ON s.id = p.section_id
                     JOIN notebooks n ON n.id = s.notebook_id
                     WHERE (?1 IS NULL OR n.id = ?1)
                       AND n.deleted_at_hlc IS NULL
                       AND s.deleted_at_hlc IS NULL
                       AND p.deleted_at_hlc IS NULL
                     ORDER BY n.sort_order ASC, n.id ASC, s.sort_order ASC, p.sort_order ASC,
                              p.updated_at DESC",
                )
                .map_err(|e| db_err("prepare search notebook pages", e))?;
            let rows = stmt
                .query_map(params![notebook_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, String>(5)?,
                    ))
                })
                .map_err(|e| db_err("query search notebook pages", e))?;
            for row in rows {
                if hits.len() >= limit {
                    break;
                }
                let (page_id, section_id, section_title, page_title, notebook_id, notebook_title) =
                    row.map_err(|e| db_err("read search page row", e))?;
                if page_title.to_lowercase().contains(&query_lower) {
                    hits.push(NotesSearchHit {
                        notebook_id,
                        notebook_title,
                        page_id,
                        section_id,
                        section_title,
                        page_title: page_title.clone(),
                        block_id: None,
                        snippet: page_title,
                    });
                }
            }
        }

        if hits.len() < limit {
            let mut stmt = conn
                .prepare(
                    "SELECT p.id, p.section_id, s.title, p.title, b.id, b.payload_json,
                            b.fallback_text, n.id, n.title
                     FROM canvas_blocks b
                     JOIN note_pages p ON p.id = b.page_id
                     JOIN note_sections s ON s.id = p.section_id
                     JOIN notebooks n ON n.id = s.notebook_id
                     WHERE (?1 IS NULL OR n.id = ?1)
                       AND n.deleted_at_hlc IS NULL
                       AND s.deleted_at_hlc IS NULL
                       AND p.deleted_at_hlc IS NULL
                       AND b.deleted_at_hlc IS NULL
                     ORDER BY p.updated_at DESC, b.y ASC, b.x ASC",
                )
                .map_err(|e| db_err("prepare search notebook blocks", e))?;
            let rows = stmt
                .query_map(params![notebook_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, String>(5)?,
                        row.get::<_, Option<String>>(6)?,
                        row.get::<_, String>(7)?,
                        row.get::<_, String>(8)?,
                    ))
                })
                .map_err(|e| db_err("query search notebook blocks", e))?;
            for row in rows {
                if hits.len() >= limit {
                    break;
                }
                let (
                    page_id,
                    section_id,
                    section_title,
                    page_title,
                    block_id,
                    payload_json,
                    fallback_text,
                    notebook_id,
                    notebook_title,
                ) = row.map_err(|e| db_err("read search block row", e))?;
                let fields = extract_searchable_block_text(&payload_json, fallback_text.as_deref());
                for field in fields {
                    if let Some(snippet) = build_search_snippet(&field, &query_lower) {
                        hits.push(NotesSearchHit {
                            notebook_id,
                            notebook_title,
                            page_id,
                            section_id,
                            section_title,
                            page_title,
                            block_id: Some(block_id),
                            snippet,
                        });
                        break;
                    }
                }
            }
        }
        Ok(hits)
    }

    fn load_page(&self, page_id: &str, device_id: &str) -> Result<NotePageSnapshot, AppError> {
        let mut reader = self.lock_reader();
        // Keep the block, its references and the edges on the same SQLite snapshot.
        let conn = reader
            .transaction()
            .map_err(|e| db_err("read canvas snapshot", e))?;
        let (page, viewport) = conn
            .query_row(
                "SELECT p.id, p.section_id, p.title, p.sort_order, p.updated_at,
                        COALESCE(v.viewport_x, 0.0),
                        COALESCE(v.viewport_y, 0.0),
                        COALESCE(v.viewport_zoom, 1.0)
                 FROM note_pages p
                 JOIN note_sections s ON s.id = p.section_id
                 JOIN notebooks n ON n.id = s.notebook_id
                 LEFT JOIN note_page_viewports v
                   ON v.page_id = p.id AND v.device_id = ?2
                 WHERE p.id = ?1
                   AND p.deleted_at_hlc IS NULL
                   AND s.deleted_at_hlc IS NULL
                   AND n.deleted_at_hlc IS NULL",
                params![page_id, device_id],
                |row| {
                    Ok((
                        NotePageSummary {
                            id: row.get(0)?,
                            section_id: row.get(1)?,
                            title: row.get(2)?,
                            sort_order: row.get(3)?,
                            updated_at: row.get(4)?,
                        },
                        CanvasViewport {
                            x: row.get(5)?,
                            y: row.get(6)?,
                            zoom: row.get(7)?,
                        },
                    ))
                },
            )
            .optional()
            .map_err(|e| db_err("load note_page", e))?
            .ok_or_else(|| AppError::internal("note_page_not_found"))?;

        let mut att_map: HashMap<String, Vec<String>> = HashMap::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT cba.block_id, cba.attachment_id
                     FROM canvas_block_attachments cba
                     JOIN canvas_blocks cb ON cb.id = cba.block_id
                     WHERE cb.page_id = ?1
                       AND cb.deleted_at_hlc IS NULL
                       AND cba.deleted_at_hlc IS NULL
                     ORDER BY cba.attachment_id ASC",
                )
                .map_err(|e| db_err("prepare page block attachments", e))?;
            let rows = stmt
                .query_map(params![page_id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|e| db_err("query page block attachments", e))?;
            for row in rows {
                let (block_id, att_id) =
                    row.map_err(|e| db_err("read page block attachment", e))?;
                att_map.entry(block_id).or_default().push(att_id);
            }
        }

        type RefRow = (
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
        );
        let mut ref_map: HashMap<String, RefRow> = HashMap::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT r.block_id, r.file_id, r.canonical_key, r.source_uri, r.anchor_json
                     FROM canvas_block_refs r
                     JOIN canvas_blocks cb ON cb.id = r.block_id
                     WHERE cb.page_id = ?1
                       AND cb.deleted_at_hlc IS NULL
                       AND r.deleted_at_hlc IS NULL",
                )
                .map_err(|e| db_err("prepare page block refs", e))?;
            let rows = stmt
                .query_map(params![page_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        (row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?),
                    ))
                })
                .map_err(|e| db_err("query page block refs", e))?;
            for row in rows {
                let (block_id, mut refs): (String, RefRow) =
                    row.map_err(|e| db_err("read page block ref", e))?;
                // The file was not hashed yet when it was quoted. Its record may know by now.
                refs.1 = quoted_key(&conn, refs.1.take(), refs.0.as_deref())?;
                ref_map.insert(block_id, refs);
            }
        }

        let mut blk_stmt = conn
            .prepare(
                "SELECT b.id, b.page_id, b.block_type, b.x, b.y, b.w, b.h, b.z_index,
                        b.payload_json, b.fallback_text, b.schema_version, b.updated_at,
                        COALESCE(ls.source_missing, 0)
                 FROM canvas_blocks b
                 LEFT JOIN canvas_block_local_state ls
                   ON ls.block_id = b.id AND ls.device_id = ?2
                 WHERE b.page_id = ?1 AND b.deleted_at_hlc IS NULL
                 ORDER BY b.z_index ASC, b.id ASC",
            )
            .map_err(|e| db_err("prepare canvas_blocks", e))?;
        let blocks = blk_stmt
            .query_map(params![page_id, device_id], |row| {
                let id: String = row.get(0)?;
                let attachment_ids = att_map.remove(&id).unwrap_or_default();
                let (file_id, canonical_key, source_uri, anchor_json) =
                    ref_map.remove(&id).unwrap_or((None, None, None, None));
                let missing_int: i64 = row.get(12)?;
                Ok(CanvasBlockDto {
                    id,
                    page_id: row.get(1)?,
                    block_type: row.get(2)?,
                    x: row.get(3)?,
                    y: row.get(4)?,
                    w: row.get(5)?,
                    h: row.get(6)?,
                    z_index: row.get(7)?,
                    payload_json: row.get(8)?,
                    attachment_ids,
                    file_id,
                    canonical_key,
                    source_uri,
                    anchor_json,
                    source_missing: missing_int != 0,
                    fallback_text: row.get(9)?,
                    schema_version: row.get(10)?,
                    updated_at: row.get(11)?,
                })
            })
            .map_err(|e| db_err("query canvas_blocks", e))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| db_err("read canvas_blocks", e))?;

        let mut edge_stmt = conn
            .prepare(
                "SELECT id, page_id, from_block_id, to_block_id, from_port, to_port,
                        style_json, label, updated_at
                 FROM canvas_edges
                 WHERE page_id = ?1 AND deleted_at_hlc IS NULL
                 ORDER BY id ASC",
            )
            .map_err(|e| db_err("prepare canvas_edges", e))?;
        let edges = edge_stmt
            .query_map(params![page_id], |row| {
                Ok(CanvasEdgeDto {
                    id: row.get(0)?,
                    page_id: row.get(1)?,
                    from_block_id: row.get(2)?,
                    to_block_id: row.get(3)?,
                    from_port: row.get(4)?,
                    to_port: row.get(5)?,
                    style_json: row.get(6)?,
                    label: row.get(7)?,
                    updated_at: row.get(8)?,
                })
            })
            .map_err(|e| db_err("query canvas_edges", e))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| db_err("read canvas_edges", e))?;

        Ok(NotePageSnapshot {
            page,
            viewport,
            blocks,
            edges,
        })
    }

    fn apply_page_patch(
        &self,
        patch: &NotesSavePagePatchArgs,
        device_id: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<(), AppError> {
        let mut conn = self.lock_writer();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("tx save_page_patch", e))?;

        let exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM note_pages WHERE id = ?1 AND deleted_at_hlc IS NULL",
                params![&patch.page_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| db_err("check patch page", e))?;
        if exists.is_none() {
            return Err(AppError::internal("note_page_not_found"));
        }

        check_delete_versions(&tx, patch)?;

        if let Some(vp) = patch.viewport {
            tx.execute(
                "INSERT INTO note_page_viewports (page_id, device_id, viewport_x, viewport_y, viewport_zoom, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(page_id, device_id) DO UPDATE SET
                    viewport_x = excluded.viewport_x,
                    viewport_y = excluded.viewport_y,
                    viewport_zoom = excluded.viewport_zoom,
                    updated_at = excluded.updated_at",
                params![&patch.page_id, device_id, vp.x, vp.y, vp.zoom, now_ms],
            )
            .map_err(|e| db_err("upsert note_page_viewport", e))?;
        }

        let has_content_mutation = !patch.upsert_blocks.is_empty()
            || !patch.delete_block_ids.is_empty()
            || !patch.upsert_edges.is_empty()
            || !patch.delete_edge_ids.is_empty();
        if has_content_mutation {
            tx.execute(
                "UPDATE note_pages SET hlc_ts = ?2, updated_at = ?3 WHERE id = ?1",
                params![&patch.page_id, hlc_ts, now_ms],
            )
            .map_err(|e| db_err("touch note_page", e))?;
        }

        let mut touched_att_ids: BTreeSet<String> = BTreeSet::new();
        for b in &patch.upsert_blocks {
            let affected = tx
                .execute(
                    "INSERT INTO canvas_blocks (
                        id, page_id, block_type, x, y, w, h, z_index,
                        payload_json, fallback_text, schema_version,
                        device_id, hlc_ts, deleted_at_hlc, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, NULL, ?14)
                     ON CONFLICT(id) DO UPDATE SET
                        block_type = excluded.block_type,
                        x = excluded.x,
                        y = excluded.y,
                        w = excluded.w,
                        h = excluded.h,
                        z_index = excluded.z_index,
                        payload_json = excluded.payload_json,
                        fallback_text = excluded.fallback_text,
                        schema_version = excluded.schema_version,
                        device_id = excluded.device_id,
                        hlc_ts = excluded.hlc_ts,
                        deleted_at_hlc = NULL,
                        updated_at = MAX(excluded.updated_at, canvas_blocks.updated_at + 1)
                 WHERE canvas_blocks.page_id = excluded.page_id
                   AND (?15 IS NULL OR
                        (canvas_blocks.deleted_at_hlc IS NULL AND canvas_blocks.updated_at = ?15) OR
                        (canvas_blocks.deleted_at_hlc IS NOT NULL AND canvas_blocks.updated_at < ?15))",
                    params![
                        &b.id,
                        &patch.page_id,
                        &b.block_type,
                        b.x,
                        b.y,
                        b.w,
                        b.h,
                        b.z_index,
                        &b.payload_json,
                        &b.fallback_text,
                        b.schema_version,
                        device_id,
                        hlc_ts,
                        now_ms,
                        patch.source_view_id.as_ref().map(|_| b.updated_at),
                    ],
                )
                .map_err(|e| db_err("upsert canvas_block", e))?;
            if affected == 0 {
                return Err(AppError::internal("note_block_conflict"));
            }

            let prev_atts = collect_block_attachment_ids(
                &tx,
                "SELECT attachment_id FROM canvas_block_attachments WHERE block_id = ?1 AND deleted_at_hlc IS NULL",
                &b.id,
            )?;
            touched_att_ids.extend(prev_atts);
            tx.execute(
                "UPDATE canvas_block_attachments
                 SET deleted_at_hlc = ?2, hlc_ts = ?2
                 WHERE block_id = ?1 AND deleted_at_hlc IS NULL",
                params![&b.id, hlc_ts],
            )
            .map_err(|e| db_err("tombstone canvas_block_attachments", e))?;
            for att_id in &b.attachment_ids {
                let trimmed = att_id.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let inserted = tx
                    .execute(
                        "INSERT INTO canvas_block_attachments (block_id, attachment_id, hlc_ts, deleted_at_hlc)
                         SELECT ?1, ?2, ?3, NULL WHERE EXISTS (SELECT 1 FROM canvas_attachments WHERE id = ?2)
                         ON CONFLICT(block_id, attachment_id) DO UPDATE SET
                            hlc_ts = excluded.hlc_ts,
                            deleted_at_hlc = NULL",
                        params![&b.id, trimmed, hlc_ts],
                    )
                    .map_err(|e| db_err("upsert canvas_block_attachment", e))?;
                if inserted > 0 {
                    touched_att_ids.insert(trimmed.to_string());
                }
            }

            let has_ref = b.file_id.is_some()
                || b.canonical_key.is_some()
                || b.source_uri.is_some()
                || b.anchor_json.is_some();
            if has_ref {
                let ref_id = primary_ref_id(&b.id);
                tx.execute(
                    "INSERT INTO canvas_block_refs (
                        id, block_id, file_id, canonical_key, source_uri, anchor_json,
                        device_id, hlc_ts, deleted_at_hlc, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, ?9)
                     ON CONFLICT(id) DO UPDATE SET
                        file_id = excluded.file_id,
                        canonical_key = excluded.canonical_key,
                        source_uri = excluded.source_uri,
                        anchor_json = excluded.anchor_json,
                        device_id = excluded.device_id,
                        hlc_ts = excluded.hlc_ts,
                        deleted_at_hlc = NULL,
                        updated_at = excluded.updated_at",
                    params![
                        &ref_id,
                        &b.id,
                        &b.file_id,
                        &b.canonical_key,
                        &b.source_uri,
                        &b.anchor_json,
                        device_id,
                        hlc_ts,
                        now_ms,
                    ],
                )
                .map_err(|e| db_err("upsert canvas_block_ref", e))?;
                if let Some(ref src_uri) = b.source_uri {
                    if !src_uri.is_empty() {
                        tx.execute(
                            "INSERT INTO canvas_local_uri_bindings (owner_kind, owner_id, device_id, local_uri, updated_at)
                             VALUES ('block_ref', ?1, ?2, ?3, ?4)
                             ON CONFLICT(owner_kind, owner_id, device_id) DO UPDATE SET
                                local_uri = excluded.local_uri,
                                updated_at = excluded.updated_at",
                            params![&ref_id, device_id, src_uri, now_ms],
                        )
                        .map_err(|e| db_err("upsert block_ref uri binding", e))?;
                    }
                }
            } else {
                tx.execute(
                    "UPDATE canvas_block_refs
                     SET deleted_at_hlc = ?2, hlc_ts = ?2, updated_at = ?3
                     WHERE block_id = ?1 AND deleted_at_hlc IS NULL",
                    params![&b.id, hlc_ts, now_ms],
                )
                .map_err(|e| db_err("tombstone cleared canvas_block_ref", e))?;
            }

            if b.source_missing {
                tx.execute(
                    "INSERT INTO canvas_block_local_state (block_id, device_id, source_missing, updated_at)
                     VALUES (?1, ?2, 1, ?3)
                     ON CONFLICT(block_id, device_id) DO UPDATE SET
                        source_missing = 1,
                        updated_at = excluded.updated_at",
                    params![&b.id, device_id, now_ms],
                )
                .map_err(|e| db_err("upsert source_missing=1", e))?;
            } else {
                tx.execute(
                    "UPDATE canvas_block_local_state
                     SET source_missing = 0, updated_at = ?3
                     WHERE block_id = ?1 AND device_id = ?2 AND source_missing != 0",
                    params![&b.id, device_id, now_ms],
                )
                .map_err(|e| db_err("reset source_missing=0", e))?;
            }
        }

        for id in &patch.delete_block_ids {
            let owned: Option<i64> = tx
                .query_row(
                    "SELECT 1 FROM canvas_blocks WHERE id = ?1 AND page_id = ?2",
                    params![id, &patch.page_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| db_err("check canvas_block ownership", e))?;
            if owned.is_none() {
                continue;
            }
            let block_atts = collect_block_attachment_ids(
                &tx,
                "SELECT attachment_id FROM canvas_block_attachments WHERE block_id = ?1 AND deleted_at_hlc IS NULL",
                id,
            )?;
            let changed = tx
                .execute(
                    "UPDATE canvas_blocks SET deleted_at_hlc = ?3, hlc_ts = ?3, updated_at = MAX(updated_at + 1, ?4)
                     WHERE id = ?1 AND page_id = ?2 AND deleted_at_hlc IS NULL",
                    params![id, &patch.page_id, hlc_ts, now_ms],
                )
                .map_err(|e| db_err("tombstone canvas_block", e))?;
            if changed > 0 {
                touched_att_ids.extend(block_atts);
            }
            tx.execute(
                "UPDATE canvas_block_refs SET deleted_at_hlc = ?2, hlc_ts = ?2, updated_at = ?3
                 WHERE block_id = ?1 AND deleted_at_hlc IS NULL
                   AND EXISTS (SELECT 1 FROM canvas_blocks WHERE id = ?1 AND page_id = ?4)",
                params![id, hlc_ts, now_ms, &patch.page_id],
            )
            .map_err(|e| db_err("cascade tombstone canvas_block_ref", e))?;
            tx.execute(
                "UPDATE canvas_edges SET deleted_at_hlc = ?3, hlc_ts = ?3, updated_at = MAX(updated_at + 1, ?4)
                 WHERE page_id = ?2 AND deleted_at_hlc IS NULL
                   AND (from_block_id = ?1 OR to_block_id = ?1)",
                params![id, &patch.page_id, hlc_ts, now_ms],
            )
            .map_err(|e| db_err("cascade tombstone canvas_edge", e))?;
        }

        for e in &patch.upsert_edges {
            // The inverse race: a competing delete committed before a new edge.
            if patch.source_view_id.is_some() || patch.expected_deletes.is_some() {
                let live: bool = tx.query_row(
                    "SELECT EXISTS (SELECT 1 FROM canvas_blocks WHERE page_id = ?1 AND id = ?2 AND deleted_at_hlc IS NULL)
                        AND EXISTS (SELECT 1 FROM canvas_blocks WHERE page_id = ?1 AND id = ?3 AND deleted_at_hlc IS NULL)",
                    params![&patch.page_id, &e.from_block_id, &e.to_block_id],
                    |row| row.get(0),
                ).map_err(|err| db_err("check edge endpoints", err))?;
                if !live {
                    return Err(AppError::internal("note_edge_conflict"));
                }
            }
            let affected = tx.execute(
                "INSERT INTO canvas_edges (
                    id, page_id, from_block_id, to_block_id, from_port, to_port,
                    style_json, label, device_id, hlc_ts, deleted_at_hlc, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL, ?11)
                 ON CONFLICT(id) DO UPDATE SET
                    from_block_id = excluded.from_block_id,
                    to_block_id = excluded.to_block_id,
                    from_port = excluded.from_port,
                    to_port = excluded.to_port,
                    style_json = excluded.style_json,
                    label = excluded.label,
                    device_id = excluded.device_id,
                    hlc_ts = excluded.hlc_ts,
                    deleted_at_hlc = NULL,
                    updated_at = MAX(excluded.updated_at, canvas_edges.updated_at + 1)
                 WHERE canvas_edges.page_id = excluded.page_id
                   AND (?12 IS NULL OR
                        (canvas_edges.deleted_at_hlc IS NULL AND canvas_edges.updated_at = ?12) OR
                        (canvas_edges.deleted_at_hlc IS NOT NULL AND canvas_edges.updated_at < ?12))",
                params![
                    &e.id,
                    &patch.page_id,
                    &e.from_block_id,
                    &e.to_block_id,
                    &e.from_port,
                    &e.to_port,
                    &e.style_json,
                    &e.label,
                    device_id,
                    hlc_ts,
                    now_ms,
                    patch.source_view_id.as_ref().map(|_| e.updated_at),
                ],
            )
            .map_err(|e| db_err("upsert canvas_edge", e))?;
            if affected == 0 {
                return Err(AppError::internal("note_edge_conflict"));
            }
        }

        for id in &patch.delete_edge_ids {
            tx.execute(
                "UPDATE canvas_edges SET deleted_at_hlc = ?3, hlc_ts = ?3, updated_at = MAX(updated_at + 1, ?4)
                 WHERE id = ?1 AND page_id = ?2 AND deleted_at_hlc IS NULL",
                params![id, &patch.page_id, hlc_ts, now_ms],
            )
            .map_err(|e| db_err("tombstone canvas_edge", e))?;
        }

        reconcile_attachment_refs(&tx, &touched_att_ids, hlc_ts)?;
        tx.commit().map_err(|e| db_err("commit save_page_patch", e))
    }

    fn get_attachment(&self, att_id: &str) -> Result<Option<CanvasAttachmentDto>, AppError> {
        let conn = self.lock_reader();
        conn.query_row(
            "SELECT id, blake3_hash, mime, size_bytes, storage_mode, local_uri, ref_count
             FROM canvas_attachments
             WHERE id = ?1 AND deleted_at_hlc IS NULL",
            params![att_id],
            |row| {
                let mode_raw: String = row.get(4)?;
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                    mode_raw,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, i64>(6)?,
                ))
            },
        )
        .optional()
        .map_err(|e| db_err("get canvas_attachment", e))?
        .map(
            |(id, blake3_hash, mime, size_bytes, mode_raw, local_uri, ref_count)| {
                Ok(CanvasAttachmentDto {
                    id,
                    blake3_hash,
                    mime,
                    size_bytes,
                    storage_mode: NotesAttachmentMode::from_db(&mode_raw)?,
                    local_uri,
                    ref_count,
                })
            },
        )
        .transpose()
    }

    fn page_references_attachment(&self, page_id: &str, att_id: &str) -> Result<bool, AppError> {
        let conn = self.lock_reader();
        let found: Option<i64> = conn
            .query_row(
                "SELECT 1
                 FROM canvas_block_attachments cba
                 JOIN canvas_blocks cb ON cb.id = cba.block_id
                 WHERE cb.page_id = ?1
                   AND cba.attachment_id = ?2
                   AND cb.deleted_at_hlc IS NULL
                   AND cba.deleted_at_hlc IS NULL
                 LIMIT 1",
                params![page_id, att_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| db_err("check page attachment ownership", e))?;
        Ok(found.is_some())
    }

    fn find_attachment_by_hash(
        &self,
        blake3_hash: &str,
        mode: NotesAttachmentMode,
    ) -> Result<Option<CanvasAttachmentDto>, AppError> {
        let conn = self.lock_reader();
        conn.query_row(
            "SELECT id, blake3_hash, mime, size_bytes, storage_mode, local_uri, ref_count
             FROM canvas_attachments
             WHERE blake3_hash = ?1 AND storage_mode = ?2 AND deleted_at_hlc IS NULL
             LIMIT 1",
            params![blake3_hash, mode.as_str()],
            |row| {
                let mode_raw: String = row.get(4)?;
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                    mode_raw,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, i64>(6)?,
                ))
            },
        )
        .optional()
        .map_err(|e| db_err("find canvas_attachment", e))?
        .map(
            |(id, blake3_hash, mime, size_bytes, mode_raw, local_uri, ref_count)| {
                Ok(CanvasAttachmentDto {
                    id,
                    blake3_hash,
                    mime,
                    size_bytes,
                    storage_mode: NotesAttachmentMode::from_db(&mode_raw)?,
                    local_uri,
                    ref_count,
                })
            },
        )
        .transpose()
    }

    fn insert_attachment(
        &self,
        att: &CanvasAttachmentDto,
        device_id: &str,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<(), AppError> {
        let conn = self.lock_writer();
        conn.execute(
            "INSERT INTO canvas_attachments (
                id, blake3_hash, mime, size_bytes, storage_mode, local_uri,
                ref_count, device_id, hlc_ts, deleted_at_hlc, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL, ?10)",
            params![
                &att.id,
                &att.blake3_hash,
                &att.mime,
                att.size_bytes,
                att.storage_mode.as_str(),
                &att.local_uri,
                att.ref_count,
                device_id,
                hlc_ts,
                now_ms,
            ],
        )
        .map_err(|e| db_err("insert canvas_attachment", e))?;
        if let Some(ref local_uri) = att.local_uri {
            if !local_uri.is_empty() {
                conn.execute(
                    "INSERT INTO canvas_local_uri_bindings (owner_kind, owner_id, device_id, local_uri, updated_at)
                     VALUES ('attachment', ?1, ?2, ?3, ?4)
                     ON CONFLICT(owner_kind, owner_id, device_id) DO UPDATE SET
                        local_uri = excluded.local_uri,
                        updated_at = excluded.updated_at",
                    params![&att.id, device_id, local_uri, now_ms],
                )
                .map_err(|e| db_err("insert attachment uri binding", e))?;
            }
        }
        Ok(())
    }

    fn increment_attachment_ref(&self, att_id: &str, hlc_ts: &str) -> Result<i64, AppError> {
        let conn = self.lock_writer();
        let changed = conn
            .execute(
                "UPDATE canvas_attachments SET ref_count = ref_count + 1, hlc_ts = ?2
                 WHERE id = ?1 AND deleted_at_hlc IS NULL",
                params![att_id, hlc_ts],
            )
            .map_err(|e| db_err("increment attachment ref", e))?;
        if changed == 0 {
            return Err(AppError::internal("note_attachment_not_found"));
        }
        conn.query_row(
            "SELECT ref_count FROM canvas_attachments WHERE id = ?1",
            params![att_id],
            |row| row.get(0),
        )
        .map_err(|e| db_err("read attachment ref_count", e))
    }

    fn list_live_managed_attachments(&self) -> Result<Vec<CanvasAttachmentDto>, AppError> {
        let conn = self.lock_reader();
        let mut stmt = conn
            .prepare(&format!(
                "SELECT id, blake3_hash, mime, size_bytes, storage_mode, local_uri, ref_count
                 FROM canvas_attachments
                 WHERE storage_mode = 'managed'
                   AND ((deleted_at_hlc IS NULL AND ref_count > 0) OR {ATTACHMENT_IN_TRASH})"
            ))
            .map_err(|e| db_err("prepare live managed attachments", e))?;
        let rows = stmt
            .query_map([], |row| {
                let mode_raw: String = row.get(4)?;
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                    mode_raw,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, i64>(6)?,
                ))
            })
            .map_err(|e| db_err("query live managed attachments", e))?;
        let mut out = Vec::new();
        for row in rows {
            let (id, blake3_hash, mime, size_bytes, mode_raw, local_uri, ref_count) =
                row.map_err(|e| db_err("read live managed attachment", e))?;
            out.push(CanvasAttachmentDto {
                id,
                blake3_hash,
                mime,
                size_bytes,
                storage_mode: NotesAttachmentMode::from_db(&mode_raw)?,
                local_uri,
                ref_count,
            });
        }
        Ok(out)
    }

    fn list_orphan_managed_attachments(&self) -> Result<Vec<CanvasAttachmentDto>, AppError> {
        let conn = self.lock_reader();
        let mut stmt = conn
            .prepare(&format!(
                "SELECT id, blake3_hash, mime, size_bytes, storage_mode, local_uri, ref_count
                 FROM canvas_attachments
                 WHERE storage_mode = 'managed'
                   AND (ref_count <= 0 OR deleted_at_hlc IS NOT NULL)
                   AND NOT {ATTACHMENT_IN_TRASH}"
            ))
            .map_err(|e| db_err("prepare orphan managed attachments", e))?;
        let rows = stmt
            .query_map([], |row| {
                let mode_raw: String = row.get(4)?;
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                    mode_raw,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, i64>(6)?,
                ))
            })
            .map_err(|e| db_err("query orphan managed attachments", e))?;
        let mut out = Vec::new();
        for row in rows {
            let (id, blake3_hash, mime, size_bytes, mode_raw, local_uri, ref_count) =
                row.map_err(|e| db_err("read orphan managed attachment", e))?;
            out.push(CanvasAttachmentDto {
                id,
                blake3_hash,
                mime,
                size_bytes,
                storage_mode: NotesAttachmentMode::from_db(&mode_raw)?,
                local_uri,
                ref_count,
            });
        }
        Ok(out)
    }

    fn reap_abandoned_managed_attachments(
        &self,
        created_before_ms: i64,
        hlc_ts: &str,
    ) -> Result<usize, AppError> {
        let conn = self.lock_writer();
        conn.execute(
            "UPDATE canvas_attachments
             SET ref_count = 0, hlc_ts = ?2, deleted_at_hlc = ?2
             WHERE storage_mode = 'managed'
               AND deleted_at_hlc IS NULL
               AND created_at < ?1
               AND NOT EXISTS (
                   SELECT 1 FROM canvas_block_attachments cba
                   WHERE cba.attachment_id = canvas_attachments.id
               )",
            params![created_before_ms, hlc_ts],
        )
        .map_err(|e| db_err("reap abandoned managed attachments", e))
    }

    fn relocate_uris(
        &self,
        device_id: &str,
        old_uri: &str,
        new_uri: &str,
        is_dir: bool,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<Vec<String>, AppError> {
        let mut conn = self.lock_writer();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("tx relocate_uris", e))?;
        let mut affected_blocks: BTreeSet<String> = BTreeSet::new();
        let mut affected_pages: BTreeSet<String> = BTreeSet::new();

        let att_rows: Vec<(String, String)> = {
            let mut stmt = tx
                .prepare(
                    "SELECT id, local_uri FROM canvas_attachments
                     WHERE deleted_at_hlc IS NULL AND local_uri IS NOT NULL",
                )
                .map_err(|e| db_err("prepare relocate attachments", e))?;
            let rows = stmt
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                .map_err(|e| db_err("query relocate attachments", e))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| db_err("read relocate attachments", e))?;
            rows
        };
        for (att_id, cur_uri) in att_rows {
            if let Some(next_uri) = relocate_uri_str(&cur_uri, old_uri, new_uri, is_dir) {
                tx.execute(
                    "UPDATE canvas_attachments SET local_uri = ?2, hlc_ts = ?3 WHERE id = ?1",
                    params![&att_id, &next_uri, hlc_ts],
                )
                .map_err(|e| db_err("update attachment uri", e))?;
                tx.execute(
                    "INSERT INTO canvas_local_uri_bindings (owner_kind, owner_id, device_id, local_uri, updated_at)
                     VALUES ('attachment', ?1, ?2, ?3, ?4)
                     ON CONFLICT(owner_kind, owner_id, device_id) DO UPDATE SET
                        local_uri = excluded.local_uri,
                        updated_at = excluded.updated_at",
                    params![&att_id, device_id, &next_uri, now_ms],
                )
                .map_err(|e| db_err("update attachment uri binding", e))?;
                let mut stmt = tx
                    .prepare(
                        "SELECT cb.id, cb.page_id
                         FROM canvas_block_attachments cba
                         JOIN canvas_blocks cb ON cb.id = cba.block_id
                         WHERE cba.attachment_id = ?1
                           AND cba.deleted_at_hlc IS NULL
                           AND cb.deleted_at_hlc IS NULL",
                    )
                    .map_err(|e| db_err("prepare affected blocks by attachment", e))?;
                let blocks = stmt
                    .query_map(params![&att_id], |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                    })
                    .map_err(|e| db_err("query affected blocks by attachment", e))?;
                for row in blocks {
                    let (bid, pid) = row.map_err(|e| db_err("read affected block", e))?;
                    affected_blocks.insert(bid);
                    affected_pages.insert(pid);
                }
            }
        }

        let ref_rows: Vec<(String, String, String, String)> = {
            let mut stmt = tx
                .prepare(
                    "SELECT r.id, r.block_id, cb.page_id, r.source_uri
                     FROM canvas_block_refs r
                     JOIN canvas_blocks cb ON cb.id = r.block_id
                     WHERE r.deleted_at_hlc IS NULL
                       AND cb.deleted_at_hlc IS NULL
                       AND r.source_uri IS NOT NULL",
                )
                .map_err(|e| db_err("prepare relocate refs", e))?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })
                .map_err(|e| db_err("query relocate refs", e))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| db_err("read relocate refs", e))?;
            rows
        };
        for (ref_id, block_id, page_id, cur_uri) in ref_rows {
            if let Some(next_uri) = relocate_uri_str(&cur_uri, old_uri, new_uri, is_dir) {
                tx.execute(
                    "UPDATE canvas_block_refs
                     SET source_uri = ?2, device_id = ?3, hlc_ts = ?4, updated_at = ?5
                     WHERE id = ?1",
                    params![&ref_id, &next_uri, device_id, hlc_ts, now_ms],
                )
                .map_err(|e| db_err("update canvas_block_ref uri", e))?;
                tx.execute(
                    "INSERT INTO canvas_local_uri_bindings (owner_kind, owner_id, device_id, local_uri, updated_at)
                     VALUES ('block_ref', ?1, ?2, ?3, ?4)
                     ON CONFLICT(owner_kind, owner_id, device_id) DO UPDATE SET
                        local_uri = excluded.local_uri,
                        updated_at = excluded.updated_at",
                    params![&ref_id, device_id, &next_uri, now_ms],
                )
                .map_err(|e| db_err("update block_ref uri binding", e))?;
                affected_blocks.insert(block_id);
                affected_pages.insert(page_id);
            }
        }

        invalidate_block_snapshots(&tx, &affected_blocks, now_ms)?;
        clear_source_missing_for_blocks(&tx, device_id, &affected_blocks, now_ms)?;
        tx.commit().map_err(|e| db_err("commit relocate_uris", e))?;
        Ok(affected_pages.into_iter().collect())
    }

    fn mark_uri_missing(
        &self,
        device_id: &str,
        uri: &str,
        is_dir: bool,
        _hlc_ts: &str,
        now_ms: i64,
    ) -> Result<Vec<String>, AppError> {
        let mut conn = self.lock_writer();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("tx mark_uri_missing", e))?;
        let mut affected_blocks: BTreeSet<String> = BTreeSet::new();
        let mut affected_pages: BTreeSet<String> = BTreeSet::new();

        {
            let mut stmt = tx
                .prepare(
                    "SELECT r.block_id, cb.page_id, r.source_uri
                     FROM canvas_block_refs r
                     JOIN canvas_blocks cb ON cb.id = r.block_id
                     WHERE r.deleted_at_hlc IS NULL
                       AND cb.deleted_at_hlc IS NULL
                       AND r.source_uri IS NOT NULL
                       -- A block with its own copy does not need the original. The picture on an
                       -- excerpt card is only a preview of it.
                       AND (cb.block_type = 'doc_ref' OR NOT EXISTS (
                         SELECT 1 FROM canvas_block_attachments cba
                         JOIN canvas_attachments a ON a.id = cba.attachment_id
                         WHERE cba.block_id = cb.id AND cba.deleted_at_hlc IS NULL
                           AND a.storage_mode = 'managed'
                       ))",
                )
                .map_err(|e| db_err("prepare mark missing refs", e))?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })
                .map_err(|e| db_err("query mark missing refs", e))?;
            for row in rows {
                let (block_id, page_id, cur_uri) =
                    row.map_err(|e| db_err("read mark missing ref", e))?;
                if uri_matches_target(&cur_uri, uri, is_dir) {
                    affected_blocks.insert(block_id);
                    affected_pages.insert(page_id);
                }
            }
        }

        {
            let mut stmt = tx
                .prepare(
                    "SELECT cb.id, cb.page_id, a.local_uri
                     FROM canvas_block_attachments cba
                     JOIN canvas_attachments a ON a.id = cba.attachment_id
                     JOIN canvas_blocks cb ON cb.id = cba.block_id
                     WHERE a.deleted_at_hlc IS NULL
                       AND cba.deleted_at_hlc IS NULL
                       AND cb.deleted_at_hlc IS NULL
                       AND a.local_uri IS NOT NULL",
                )
                .map_err(|e| db_err("prepare mark missing attachment blocks", e))?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })
                .map_err(|e| db_err("query mark missing attachment blocks", e))?;
            for row in rows {
                let (block_id, page_id, cur_uri) =
                    row.map_err(|e| db_err("read mark missing attachment block", e))?;
                if uri_matches_target(&cur_uri, uri, is_dir) {
                    affected_blocks.insert(block_id);
                    affected_pages.insert(page_id);
                }
            }
        }

        invalidate_block_snapshots(&tx, &affected_blocks, now_ms)?;
        for block_id in &affected_blocks {
            tx.execute(
                "INSERT INTO canvas_block_local_state (block_id, device_id, source_missing, updated_at)
                 VALUES (?1, ?2, 1, ?3)
                 ON CONFLICT(block_id, device_id) DO UPDATE SET
                    source_missing = 1,
                    updated_at = excluded.updated_at",
                params![block_id, device_id, now_ms],
            )
            .map_err(|e| db_err("upsert source_missing", e))?;
        }

        tx.commit()
            .map_err(|e| db_err("commit mark_uri_missing", e))?;
        Ok(affected_pages.into_iter().collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::LATEST_SCHEMA_VERSION;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_db_path(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("omniview_notes_storage_{tag}_{nanos}.db"))
    }

    #[test]
    fn table_cells_are_searchable_and_odd_rows_are_skipped() {
        let payload = r#"{"rows":[["Name"," Count "],["",""],"odd",[7,"Pears"]]}"#;
        assert_eq!(
            extract_searchable_block_text(payload, None),
            vec!["Name Count".to_string(), "Pears".to_string()]
        );
    }

    fn make_block(id: &str, page_id: &str, block_type: &str, payload: &str) -> CanvasBlockDto {
        CanvasBlockDto {
            id: id.to_string(),
            page_id: page_id.to_string(),
            block_type: block_type.to_string(),
            x: 10.0,
            y: 20.0,
            w: 240.0,
            h: 120.0,
            z_index: 1,
            payload_json: payload.to_string(),
            attachment_ids: Vec::new(),
            file_id: None,
            canonical_key: None,
            source_uri: None,
            anchor_json: None,
            source_missing: false,
            fallback_text: None,
            schema_version: 1,
            updated_at: 100,
        }
    }

    /// Two notebooks: page `p1` in "Work" and `p2` in "Home".
    fn backlink_repo(tag: &str) -> (PathBuf, StorageRepo) {
        let path = temp_db_path(tag);
        let repo = StorageRepo::open(&path).unwrap();
        for (n, title) in [("1", "Work"), ("2", "Home")] {
            repo.create_notebook(&format!("n{n}"), title, "d", "1:0:d", 1)
                .unwrap();
            repo.create_section(&format!("s{n}"), &format!("n{n}"), "Sec", "d", "2:0:d", 2)
                .unwrap();
            repo.create_page(
                &format!("p{n}"),
                &format!("s{n}"),
                &format!("Page {n}"),
                "d",
                "3:0:d",
                3,
            )
            .unwrap();
        }
        (path, repo)
    }

    fn put(repo: &StorageRepo, page_id: &str, blocks: Vec<CanvasBlockDto>) {
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: page_id.into(),
                viewport: None,
                upsert_blocks: blocks,
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
                expected_deletes: None,
                source_view_id: None,
            },
            "d",
            "4:0:d",
            100,
        )
        .unwrap();
    }

    fn quote(id: &str, page_id: &str, uri: &str, key: Option<&str>) -> CanvasBlockDto {
        CanvasBlockDto {
            source_uri: Some(uri.into()),
            canonical_key: key.map(str::to_string),
            anchor_json: Some(r#"{"kind":"future_kind","at":7}"#.into()),
            fallback_text: Some(format!("quoted  {id}")),
            ..make_block(id, page_id, "doc_ref", r#"{"title":"a.txt"}"#)
        }
    }

    fn linked(repo: &StorageRepo, id: &str, uri: &str) {
        repo.insert_attachment(
            &CanvasAttachmentDto {
                id: id.into(),
                blake3_hash: format!("hash-{id}"),
                mime: "video/mp4".into(),
                size_bytes: 1,
                storage_mode: NotesAttachmentMode::Linked,
                local_uri: Some(uri.into()),
                ref_count: 1,
            },
            "d",
            "4:0:d",
            4,
        )
        .unwrap();
    }

    #[test]
    fn references_match_address_or_content_and_skip_the_trash() {
        let (path, repo) = backlink_repo("references");
        const FILE: &str = "file:///C:/docs/a.txt";
        linked(&repo, "att", FILE);
        let mut video = make_block("video", "p1", "video", r#"{"title":"clip"}"#);
        video.attachment_ids = vec!["att".into()];
        video.y = 500.0;
        put(
            &repo,
            "p1",
            vec![
                quote("same-address", "p1", "file:///c:/docs/a.txt", None),
                quote(
                    "other-file",
                    "p1",
                    "file:///C:/docs/b.txt",
                    Some("blake3:b"),
                ),
                quote("other-case", "p1", "file:///C:/docs/A.txt", None),
                video,
            ],
        );
        put(
            &repo,
            "p2",
            vec![quote(
                "moved",
                "p2",
                "file:///D:/old/a.txt",
                Some("blake3:a"),
            )],
        );
        let find = |uri: &str, key: Option<&str>, limit: usize| {
            repo.list_references(
                &NotesListReferencesArgs {
                    uri: uri.into(),
                    file_id: None,
                    canonical_key: key.map(str::to_string),
                },
                limit,
            )
            .unwrap()
        };
        let ids = |refs: &[NotesReference]| {
            let mut ids: Vec<String> = refs.iter().map(|r| r.block_id.clone()).collect();
            ids.sort();
            ids
        };
        let all = find(FILE, Some("blake3:a"), 200);
        assert_eq!(ids(&all), ["moved", "same-address", "video"]);
        let moved = all.iter().find(|r| r.block_id == "moved").unwrap();
        assert_eq!(moved.notebook_title, "Home");
        assert_eq!(moved.page_title, "Page 2");
        assert_eq!(moved.snippet, "quoted moved");
        assert!(moved.anchor_json.is_some());
        assert_eq!(ids(&find(FILE, None, 200)), ["same-address", "video"]);
        assert_eq!(find(FILE, Some("blake3:a"), 1).len(), 1);
        assert!(find("file:///C:/docs/none.txt", None, 200).is_empty());

        repo.soft_delete_page("p2", "5:0:d", 200).unwrap();
        assert_eq!(
            ids(&find(FILE, Some("blake3:a"), 200)),
            ["same-address", "video"]
        );
        drop(repo);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn a_search_without_a_notebook_covers_all_of_them() {
        let (path, repo) = backlink_repo("search_all");
        put(
            &repo,
            "p1",
            vec![make_block("a", "p1", "text", r#"{"text":"blue harbour"}"#)],
        );
        put(
            &repo,
            "p2",
            vec![make_block("b", "p2", "text", r#"{"text":"red harbour"}"#)],
        );
        let everywhere = repo.search_notebook(None, "harbour", 20).unwrap();
        let mut titles: Vec<_> = everywhere
            .iter()
            .map(|h| (h.notebook_title.as_str(), h.block_id.as_deref()))
            .collect();
        titles.sort();
        assert_eq!(titles, [("Home", Some("b")), ("Work", Some("a"))]);
        let one = repo.search_notebook(Some("n2"), "harbour", 20).unwrap();
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].notebook_id, "n2");
        drop(repo);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn relinking_moves_every_card_or_only_the_chosen_one() {
        let (path, repo) = backlink_repo("relink");
        const OLD: &str = "file:///C:/docs/a.txt";
        const NEW: &str = "file:///C:/docs/renamed.txt";
        const THIRD: &str = "file:///C:/docs/third.txt";
        put(
            &repo,
            "p1",
            vec![
                quote("one", "p1", OLD, Some("blake3:a")),
                quote("else", "p1", "file:///C:/docs/b.txt", None),
            ],
        );
        put(&repo, "p2", vec![quote("two", "p2", OLD, Some("blake3:a"))]);
        repo.mark_uri_missing("d", OLD, false, "5:0:d", 200)
            .unwrap();
        assert_eq!(repo.quoted_content_keys(OLD, None).unwrap(), ["blake3:a"]);
        let block = |page: &str, id: &str| {
            repo.load_page(page, "d")
                .unwrap()
                .blocks
                .into_iter()
                .find(|b| b.id == id)
                .unwrap()
        };
        let before = block("p1", "one");
        assert!(before.source_missing);

        let all = repo
            .relink_source("d", OLD, NEW, None, None, "6:0:d", 300)
            .unwrap();
        assert_eq!((all.page_ids.len(), all.blocks), (2, 2));
        let after = block("p1", "one");
        assert_eq!(after.source_uri.as_deref(), Some(NEW));
        assert!(!after.source_missing);
        assert!(after.updated_at > before.updated_at);
        assert_eq!(after.anchor_json, before.anchor_json);
        assert_eq!(after.fallback_text, before.fallback_text);
        assert_eq!(after.canonical_key, before.canonical_key);
        assert_eq!(
            block("p1", "else").source_uri.as_deref(),
            Some("file:///C:/docs/b.txt")
        );

        let one = repo
            .relink_source("d", NEW, THIRD, Some("two"), None, "7:0:d", 400)
            .unwrap();
        assert_eq!((one.page_ids, one.blocks), (vec!["p2".to_string()], 1));
        assert_eq!(block("p2", "two").source_uri.as_deref(), Some(THIRD));
        assert_eq!(block("p1", "one").source_uri.as_deref(), Some(NEW));
        drop(repo);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn relinking_one_card_leaves_the_file_its_copies_share() {
        let (path, repo) = backlink_repo("relink_shared");
        const OLD: &str = "file:///C:/clips/a.mp4";
        const NEW: &str = "file:///C:/clips/b.mp4";
        linked(&repo, "att", OLD);
        let clip = |id: &str| {
            let mut b = make_block(
                id,
                "p1",
                "video",
                r#"{"attachmentId":"att","title":"clip"}"#,
            );
            b.attachment_ids = vec!["att".into()];
            b.source_uri = Some(OLD.into());
            b
        };
        put(&repo, "p1", vec![clip("one"), clip("two")]);

        let done = repo
            .relink_source("d", OLD, NEW, Some("one"), None, "6:0:d", 300)
            .unwrap();
        assert_eq!(done.blocks, 1);
        let page = repo.load_page("p1", "d").unwrap();
        let by_id = |id: &str| page.blocks.iter().find(|b| b.id == id).unwrap();
        let address = |b: &CanvasBlockDto| {
            assert_eq!(b.attachment_ids.len(), 1);
            let att = repo.get_attachment(&b.attachment_ids[0]).unwrap().unwrap();
            let payload: serde_json::Value = serde_json::from_str(&b.payload_json).unwrap();
            assert_eq!(payload["attachmentId"], att.id.as_str());
            assert_eq!(att.ref_count, 1);
            att.local_uri.unwrap()
        };
        assert_eq!(address(by_id("one")), NEW);
        assert_eq!(address(by_id("two")), OLD);

        // Not shared any more: the same attachment is pointed elsewhere, not copied again.
        let own = by_id("one").attachment_ids.clone();
        repo.relink_source("d", NEW, OLD, Some("one"), None, "7:0:d", 400)
            .unwrap();
        let page = repo.load_page("p1", "d").unwrap();
        let one = page.blocks.iter().find(|b| b.id == "one").unwrap();
        assert_eq!(one.attachment_ids, own);
        drop(repo);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn independent_connections_reject_stale_deletes_and_unseen_cascades() {
        use omniview_core::NotesDeleteVersions;
        let path = temp_db_path("delete_versions");
        let first = StorageRepo::open(&path).unwrap();
        let second = StorageRepo::open(&path).unwrap();
        first
            .create_notebook("n", "Board", "d", "1:0:d", 1)
            .unwrap();
        first
            .create_section("s", "n", "Work", "d", "2:0:d", 2)
            .unwrap();
        first
            .create_page("p", "s", "Page", "d", "3:0:d", 3)
            .unwrap();
        let base = NotesSavePagePatchArgs {
            page_id: "p".into(),
            viewport: None,
            upsert_blocks: vec![],
            upsert_edges: vec![],
            delete_block_ids: vec![],
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: Some("first".into()),
        };
        let mut update = NotesSavePagePatchArgs {
            upsert_blocks: vec![
                make_block("a", "p", "text", "{}"),
                make_block("b", "p", "text", "{}"),
            ],
            source_view_id: Some("second".into()),
            ..base.clone()
        };
        let other =
            |patch: &NotesSavePagePatchArgs| second.apply_page_patch(patch, "d", "4:0:d", 100);
        let write =
            |patch: &NotesSavePagePatchArgs| first.apply_page_patch(patch, "d", "5:0:d", 100);
        other(&update).unwrap();
        let original = first.load_page("p", "d").unwrap();
        let mut deletion = NotesSavePagePatchArgs {
            delete_block_ids: vec!["a".into()],
            expected_deletes: Some(NotesDeleteVersions {
                blocks: [("a".into(), 100)].into(),
                edges: Default::default(),
            }),
            viewport: Some(CanvasViewport {
                x: 77.0,
                y: 88.0,
                zoom: 2.0,
            }),
            upsert_blocks: vec![make_block("rollback", "p", "text", "{}")],
            ..base.clone()
        };
        update.upsert_blocks.truncate(1);
        update.upsert_blocks[0].x = 71.0;
        other(&update).unwrap();
        assert!(write(&deletion).is_err());
        let fresh = first.load_page("p", "d").unwrap();
        assert_eq!(fresh.viewport, original.viewport);
        assert_eq!(fresh.blocks.len(), 2);
        let a = fresh.blocks.iter().find(|b| b.id == "a").unwrap();
        assert_eq!(a.x, 71.0);
        deletion
            .expected_deletes
            .as_mut()
            .unwrap()
            .blocks
            .insert("a".into(), a.updated_at);

        // A new edge is not part of the first connection's original deletion.
        update.upsert_blocks.clear();
        update.upsert_edges.push(CanvasEdgeDto {
            id: "line".into(),
            page_id: "p".into(),
            from_block_id: "a".into(),
            to_block_id: "b".into(),
            from_port: "right".into(),
            to_port: "left".into(),
            style_json: "{}".into(),
            label: None,
            updated_at: 100,
        });
        other(&update).unwrap();
        assert!(write(&deletion).is_err());
        deletion.delete_edge_ids.push("line".into());
        deletion
            .expected_deletes
            .as_mut()
            .unwrap()
            .edges
            .insert("line".into(), 100);
        update.upsert_edges[0].label = Some("new".into());
        other(&update).unwrap();
        assert!(write(&deletion).is_err());
        let direct = NotesSavePagePatchArgs {
            delete_edge_ids: vec!["line".into()],
            expected_deletes: Some(NotesDeleteVersions {
                blocks: Default::default(),
                edges: [("line".into(), 100)].into(),
            }),
            ..base.clone()
        };
        assert!(write(&direct).is_err());
        let fresh = first.load_page("p", "d").unwrap();
        assert_eq!(fresh.edges[0].label.as_deref(), Some("new"));
        assert_eq!(fresh.blocks.len(), 2);
        assert_eq!(fresh.viewport, original.viewport);

        deletion
            .expected_deletes
            .as_mut()
            .unwrap()
            .edges
            .insert("line".into(), fresh.edges[0].updated_at);
        write(&deletion).unwrap();
        assert!(write(&deletion).is_err());
        update.upsert_edges[0].id = "too-late".into();
        assert!(other(&update).is_err());
        let after = second.load_page("p", "d").unwrap();
        assert!(after.edges.is_empty());
        assert!(after.blocks.iter().all(|b| b.id != "a"));
        assert!(after.blocks.iter().any(|b| b.id == "rollback"));
        assert_eq!(after.viewport.x, 77.0);
        drop(first);
        drop(second);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn stale_view_cannot_overwrite_or_revive_a_block_even_within_one_millisecond() {
        let db_path = temp_db_path("stale");
        let repo = StorageRepo::open(&db_path).expect("open v007");
        assert_eq!(LATEST_SCHEMA_VERSION, 8);

        let nb = repo
            .create_notebook("nb-1", "Main", "dev-a", "0001:0:dev-a", 10)
            .unwrap();
        let sec = repo
            .create_section("sec-1", &nb.id, "Ideas", "dev-a", "0002:0:dev-a", 20)
            .unwrap();
        let page = repo
            .create_page("pg-1", &sec.id, "Board", "dev-a", "0003:0:dev-a", 30)
            .unwrap();

        let mut patch = NotesSavePagePatchArgs {
            page_id: page.id.clone(),
            viewport: None,
            upsert_blocks: vec![make_block("b", &page.id, "text", "{}")],
            delete_block_ids: vec![],
            upsert_edges: vec![],
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: Some("view".into()),
        };
        let write = |args: &NotesSavePagePatchArgs| {
            repo.apply_page_patch(args, "dev-a", "0004:0:dev-a", 100)
        };
        write(&patch).unwrap();
        patch.upsert_blocks[0].x = 50.0;
        write(&patch).unwrap();
        patch.upsert_blocks[0].x = 60.0;
        assert!(write(&patch).is_err());
        let snap = repo.load_page(&page.id, "dev-a").unwrap();
        assert_eq!(snap.blocks[0].x, 50.0);
        patch.upsert_blocks.clear();
        patch.delete_block_ids.push("b".into());
        assert!(write(&patch).is_err());
        patch.expected_deletes = Some(omniview_core::NotesDeleteVersions {
            blocks: [("b".into(), snap.blocks[0].updated_at)].into(),
            edges: Default::default(),
        });
        write(&patch).unwrap();
        patch.expected_deletes = None;
        patch.delete_block_ids.clear();
        patch.upsert_blocks = snap.blocks;
        assert!(write(&patch).is_err());
        assert!(repo.load_page(&page.id, "dev-a").unwrap().blocks.is_empty());
        patch.upsert_blocks[0].updated_at = 200;
        write(&patch).unwrap();
        drop(repo);
        let _ = std::fs::remove_file(db_path);
    }

    #[test]
    fn v007_isolates_device_viewports_and_preserves_unknown_blocks_and_tombstones() {
        let db_path = temp_db_path("v007_vp");
        let repo = StorageRepo::open(&db_path).expect("open v007");
        assert_eq!(LATEST_SCHEMA_VERSION, 8);

        let nb = repo
            .create_notebook("nb-1", "Main", "dev-a", "0001:0:dev-a", 10)
            .unwrap();
        let sec = repo
            .create_section("sec-1", &nb.id, "Ideas", "dev-a", "0002:0:dev-a", 20)
            .unwrap();
        let page = repo
            .create_page("pg-1", &sec.id, "Board", "dev-a", "0003:0:dev-a", 30)
            .unwrap();

        let unknown_payload = r#"{"nodes":[1,2,3],"meta":{"v":9}}"#;
        let mut blk = make_block("blk-unknown", &page.id, "future.mindmap", unknown_payload);
        blk.fallback_text = Some("Fallback".to_string());
        blk.schema_version = 3;

        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: page.id.clone(),
                viewport: Some(CanvasViewport {
                    x: -120.5,
                    y: 44.0,
                    zoom: 1.5,
                }),
                upsert_blocks: vec![blk],
                delete_block_ids: vec![],
                upsert_edges: vec![CanvasEdgeDto {
                    id: "ed-1".to_string(),
                    page_id: page.id.clone(),
                    from_block_id: "blk-unknown".to_string(),
                    to_block_id: "blk-other".to_string(),
                    from_port: "right".to_string(),
                    to_port: "left".to_string(),
                    style_json: "{}".to_string(),
                    label: None,
                    updated_at: 100,
                }],
                delete_edge_ids: vec![],
                expected_deletes: None,
                source_view_id: None,
            },
            "dev-a",
            "0004:0:dev-a",
            100,
        )
        .unwrap();

        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: page.id.clone(),
                viewport: Some(CanvasViewport {
                    x: 12.0,
                    y: 24.0,
                    zoom: 0.8,
                }),
                upsert_blocks: vec![],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
                expected_deletes: None,
                source_view_id: None,
            },
            "dev-b",
            "0005:0:dev-b",
            110,
        )
        .unwrap();

        let snap_a = repo.load_page(&page.id, "dev-a").unwrap();
        assert_eq!(snap_a.viewport.x, -120.5);
        assert_eq!(snap_a.viewport.zoom, 1.5);
        assert_eq!(snap_a.blocks.len(), 1);
        assert_eq!(snap_a.blocks[0].payload_json, unknown_payload);
        assert_eq!(snap_a.blocks[0].schema_version, 3);

        let snap_b = repo.load_page(&page.id, "dev-b").unwrap();
        assert_eq!(snap_b.viewport.x, 12.0);
        assert_eq!(snap_b.viewport.zoom, 0.8);

        repo.soft_delete_page(&page.id, "0006:0:dev-a", 120)
            .unwrap();
        assert!(repo.load_page(&page.id, "dev-a").is_err());

        drop(repo);
        let _ = std::fs::remove_file(&db_path);
    }

    #[test]
    fn opaque_plugin_blocks_track_multiple_attachments_and_protect_from_gc() {
        let db_path = temp_db_path("plugin_atts");
        let repo = StorageRepo::open(&db_path).unwrap();
        let nb = repo
            .create_notebook("nb-1", "Main", "dev-1", "0001:0:dev-1", 1)
            .unwrap();
        let sec = repo
            .create_section("sec-1", &nb.id, "S", "dev-1", "0002:0:dev-1", 2)
            .unwrap();
        let page = repo
            .create_page("pg-1", &sec.id, "P", "dev-1", "0003:0:dev-1", 3)
            .unwrap();

        for (id, hash) in [("att-1", "aaaa1111"), ("att-2", "bbbb2222")] {
            repo.insert_attachment(
                &CanvasAttachmentDto {
                    id: id.to_string(),
                    blake3_hash: hash.to_string(),
                    mime: "image/png".to_string(),
                    size_bytes: 128,
                    storage_mode: NotesAttachmentMode::Managed,
                    local_uri: None,
                    ref_count: 1,
                },
                "dev-1",
                "0004:0:dev-1",
                4,
            )
            .unwrap();
        }

        // Opaque payload does NOT contain top-level `attachmentId`.
        let mut plugin_blk = make_block(
            "blk-plugin",
            &page.id,
            "future.gallery",
            r#"{"nested":{"items":[1,2]}}"#,
        );
        plugin_blk.attachment_ids = vec!["att-1".to_string(), "att-2".to_string()];

        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: page.id.clone(),
                viewport: None,
                upsert_blocks: vec![plugin_blk.clone()],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
                expected_deletes: None,
                source_view_id: None,
            },
            "dev-1",
            "0005:0:dev-1",
            5,
        )
        .unwrap();

        let loaded = repo.load_page(&page.id, "dev-1").unwrap();
        assert_eq!(
            loaded.blocks[0].attachment_ids,
            vec!["att-1".to_string(), "att-2".to_string()]
        );
        assert!(repo.list_orphan_managed_attachments().unwrap().is_empty());

        // Delete block -> both become orphans.
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: page.id.clone(),
                viewport: None,
                upsert_blocks: vec![],
                delete_block_ids: vec!["blk-plugin".to_string()],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
                expected_deletes: None,
                source_view_id: None,
            },
            "dev-1",
            "0006:0:dev-1",
            6,
        )
        .unwrap();
        assert_eq!(repo.list_orphan_managed_attachments().unwrap().len(), 2);

        // Undo (re-upsert same block) -> both revive cleanly.
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: page.id.clone(),
                viewport: None,
                upsert_blocks: vec![plugin_blk],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
                expected_deletes: None,
                source_view_id: None,
            },
            "dev-1",
            "0007:0:dev-1",
            7,
        )
        .unwrap();
        assert!(repo.list_orphan_managed_attachments().unwrap().is_empty());

        // A page in the trash keeps its attachments, whichever level was deleted.
        repo.soft_delete_page(&page.id, "0008:0:dev-1", 8).unwrap();
        assert!(repo.list_orphan_managed_attachments().unwrap().is_empty());
        assert_eq!(repo.list_live_managed_attachments().unwrap().len(), 2);
        repo.restore_page(&page.id, "0009:0:dev-1", 9).unwrap();
        repo.soft_delete_notebook("nb-1", "0010:0:dev-1", 10)
            .unwrap();
        assert!(repo.list_orphan_managed_attachments().unwrap().is_empty());
        assert_eq!(repo.list_live_managed_attachments().unwrap().len(), 2);

        // Emptying erases the content for good but keeps the tombstones for sync.
        let erased = repo.empty_trash("0011:0:dev-1", 11).unwrap();
        assert_eq!(erased.items, 3);
        assert_eq!(erased.attachment_ids.len(), 2);
        assert!(repo.list_trash().unwrap().items.is_empty());
        assert!(repo.restore_notebook("nb-1", "0012:0:dev-1", 12).is_err());
        assert!(repo.restore_page(&page.id, "0012:0:dev-1", 12).is_err());
        assert_eq!(repo.list_orphan_managed_attachments().unwrap().len(), 2);
        {
            let conn = repo.lock_reader();
            let (rows, payload, tombstone): (i64, String, String) = conn
                .query_row(
                    "SELECT COUNT(*), MAX(payload_json), MIN(deleted_at_hlc) FROM canvas_blocks",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .unwrap();
            assert_eq!((rows, payload.as_str()), (1, "{}"));
            assert_eq!(tombstone, "0010:0:dev-1");
        }
        assert_eq!(repo.empty_trash("0013:0:dev-1", 13).unwrap().items, 0);

        drop(repo);
        let _ = std::fs::remove_file(&db_path);
    }

    #[test]
    fn relocate_and_missing_never_mutate_payload_json_and_scope_missing_to_device() {
        let db_path = temp_db_path("relocate_missing");
        let repo = StorageRepo::open(&db_path).unwrap();
        let nb = repo
            .create_notebook("nb-1", "Main", "dev-a", "0001:0:dev-a", 1)
            .unwrap();
        let sec = repo
            .create_section("sec-1", &nb.id, "S", "dev-a", "0002:0:dev-a", 2)
            .unwrap();
        let page = repo
            .create_page("pg-1", &sec.id, "P", "dev-a", "0003:0:dev-a", 3)
            .unwrap();

        repo.insert_attachment(
            &CanvasAttachmentDto {
                id: "att-vid".to_string(),
                blake3_hash: "deadbeef".to_string(),
                mime: "video/mp4".to_string(),
                size_bytes: 999,
                storage_mode: NotesAttachmentMode::Linked,
                local_uri: Some("file:///D:/proj/media/clip.mp4".to_string()),
                ref_count: 1,
            },
            "dev-a",
            "0004:0:dev-a",
            4,
        )
        .unwrap();

        let ref_payload = r#"{"title":"Spec","excerpt":"quoted"}"#;
        let mut ref_blk = make_block("blk-ref", &page.id, "doc_ref", ref_payload);
        ref_blk.file_id = Some("file-123".to_string());
        ref_blk.canonical_key = Some("blake3:abc".to_string());
        ref_blk.source_uri = Some("file:///D:/proj/docs/spec.md".to_string());
        ref_blk.anchor_json =
            Some(r#"{"kind":"text_byte_range","start_byte":0,"end_byte":5}"#.to_string());
        // A stored preview picture does not replace the source it was taken from.
        repo.insert_attachment(
            &CanvasAttachmentDto {
                id: "att-preview".to_string(),
                blake3_hash: "feed".to_string(),
                mime: "image/webp".to_string(),
                size_bytes: 9,
                storage_mode: NotesAttachmentMode::Managed,
                local_uri: None,
                ref_count: 1,
            },
            "dev-a",
            "0004:1:dev-a",
            4,
        )
        .unwrap();
        ref_blk.attachment_ids = vec!["att-preview".to_string()];

        let vid_payload = r#"{"title":"Clip","attachmentId":"att-vid","mime":"video/mp4"}"#;
        let mut vid_blk = make_block("blk-vid", &page.id, "video", vid_payload);
        vid_blk.attachment_ids = vec!["att-vid".to_string()];
        vid_blk.source_uri = Some("file:///D:/proj/media/clip.mp4".to_string());

        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: page.id.clone(),
                viewport: None,
                upsert_blocks: vec![ref_blk, vid_blk],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
                expected_deletes: None,
                source_view_id: None,
            },
            "dev-a",
            "0005:0:dev-a",
            5,
        )
        .unwrap();

        // Mark missing on dev-a only.
        let missing_pages = repo
            .mark_uri_missing("dev-a", "file:///d:/proj", true, "0006:0:dev-a", 6)
            .unwrap();
        assert_eq!(missing_pages, vec![page.id.clone()]);

        let snap_a = repo.load_page(&page.id, "dev-a").unwrap();
        let snap_b = repo.load_page(&page.id, "dev-b").unwrap();
        assert!(snap_a.blocks.iter().all(|b| b.source_missing));
        assert!(snap_b.blocks.iter().all(|b| !b.source_missing));
        assert_eq!(
            snap_a
                .blocks
                .iter()
                .find(|b| b.id == "blk-ref")
                .unwrap()
                .payload_json,
            ref_payload
        );
        assert_eq!(
            snap_a
                .blocks
                .iter()
                .find(|b| b.id == "blk-vid")
                .unwrap()
                .payload_json,
            vid_payload
        );

        // Relocate directory -> updates refs + attachment local_uri and clears source_missing on dev-a.
        let relocated_pages = repo
            .relocate_uris(
                "dev-a",
                "file:///D:/proj",
                "file:///E:/moved",
                true,
                "0007:0:dev-a",
                7,
            )
            .unwrap();
        assert_eq!(relocated_pages, vec![page.id.clone()]);

        let after = repo.load_page(&page.id, "dev-a").unwrap();
        let after_ref = after.blocks.iter().find(|b| b.id == "blk-ref").unwrap();
        let after_vid = after.blocks.iter().find(|b| b.id == "blk-vid").unwrap();
        assert_eq!(
            after_ref.source_uri.as_deref(),
            Some("file:///E:/moved/docs/spec.md")
        );
        assert_eq!(after_ref.file_id.as_deref(), Some("file-123"));
        assert_eq!(after_ref.canonical_key.as_deref(), Some("blake3:abc"));
        assert!(!after_ref.source_missing);
        assert_eq!(after_ref.payload_json, ref_payload);
        assert_eq!(
            after_vid.source_uri.as_deref(),
            Some("file:///E:/moved/media/clip.mp4")
        );
        assert!(!after_vid.source_missing);
        assert_eq!(after_vid.payload_json, vid_payload);
        assert_eq!(
            repo.get_attachment("att-vid")
                .unwrap()
                .unwrap()
                .local_uri
                .as_deref(),
            Some("file:///E:/moved/media/clip.mp4")
        );

        drop(repo);
        let _ = std::fs::remove_file(&db_path);
    }

    #[test]
    fn clearing_history_does_not_delete_notes_or_attachments() {
        let db_path = temp_db_path("history_isolation");
        let repo = StorageRepo::open(&db_path).unwrap();
        let nb = repo
            .create_notebook("nb-keep", "Keep", "dev-1", "0001:0:dev-1", 1)
            .unwrap();
        let sec = repo
            .create_section("sec-keep", &nb.id, "Sec", "dev-1", "0002:0:dev-1", 2)
            .unwrap();
        let page = repo
            .create_page("pg-keep", &sec.id, "Page", "dev-1", "0003:0:dev-1", 3)
            .unwrap();
        repo.insert_attachment(
            &CanvasAttachmentDto {
                id: "att-keep".to_string(),
                blake3_hash: "11223344".to_string(),
                mime: "image/png".to_string(),
                size_bytes: 64,
                storage_mode: NotesAttachmentMode::Managed,
                local_uri: None,
                ref_count: 1,
            },
            "dev-1",
            "0004:0:dev-1",
            4,
        )
        .unwrap();
        let mut blk = make_block(
            "blk-keep",
            &page.id,
            "image",
            r#"{"attachmentId":"att-keep"}"#,
        );
        blk.attachment_ids = vec!["att-keep".to_string()];
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: page.id.clone(),
                viewport: None,
                upsert_blocks: vec![blk],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
                expected_deletes: None,
                source_view_id: None,
            },
            "dev-1",
            "0005:0:dev-1",
            5,
        )
        .unwrap();

        repo.clear_recent_files("dev-1").unwrap();
        assert_eq!(repo.list_tree().unwrap().pages.len(), 1);
        assert!(repo.get_attachment("att-keep").unwrap().is_some());

        drop(repo);
        let _ = std::fs::remove_file(&db_path);
    }

    #[test]
    fn cross_page_block_upsert_and_delete_are_rejected_without_corrupting_relations() {
        let db_path = temp_db_path("cross_page_guard");
        let repo = StorageRepo::open(&db_path).unwrap();
        let nb = repo
            .create_notebook("nb-1", "NB", "dev-1", "0001:0:dev-1", 1)
            .unwrap();
        let sec = repo
            .create_section("sec-1", &nb.id, "Sec", "dev-1", "0002:0:dev-1", 2)
            .unwrap();
        let page_a = repo
            .create_page("pg-a", &sec.id, "A", "dev-1", "0003:0:dev-1", 3)
            .unwrap();
        let page_b = repo
            .create_page("pg-b", &sec.id, "B", "dev-1", "0004:0:dev-1", 4)
            .unwrap();
        repo.insert_attachment(
            &CanvasAttachmentDto {
                id: "att-a".to_string(),
                blake3_hash: "aabbccdd".to_string(),
                mime: "image/png".to_string(),
                size_bytes: 32,
                storage_mode: NotesAttachmentMode::Managed,
                local_uri: None,
                ref_count: 1,
            },
            "dev-1",
            "0005:0:dev-1",
            5,
        )
        .unwrap();

        let mut blk_a = make_block("blk-a", &page_a.id, "doc_ref", r#"{"title":"Doc"}"#);
        blk_a.attachment_ids = vec!["att-a".to_string()];
        blk_a.source_uri = Some("file:///D:/a.md".to_string());
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: page_a.id.clone(),
                viewport: None,
                upsert_blocks: vec![blk_a.clone()],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
                expected_deletes: None,
                source_view_id: None,
            },
            "dev-1",
            "0006:0:dev-1",
            6,
        )
        .unwrap();

        // Attempt to overwrite Page A's block via Page B patch: must error and roll back.
        let mut spoof = blk_a.clone();
        spoof.page_id = page_b.id.clone();
        spoof.attachment_ids = vec![];
        spoof.source_uri = None;
        let err = repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: page_b.id.clone(),
                viewport: None,
                upsert_blocks: vec![spoof],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
                expected_deletes: None,
                source_view_id: None,
            },
            "dev-1",
            "0007:0:dev-1",
            7,
        );
        assert!(err.is_err(), "cross-page upsert must be rejected");

        // Attempt to delete Page A's block via Page B patch: must leave Page A intact.
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: page_b.id.clone(),
                viewport: None,
                upsert_blocks: vec![],
                delete_block_ids: vec!["blk-a".to_string()],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
                expected_deletes: None,
                source_view_id: None,
            },
            "dev-1",
            "0008:0:dev-1",
            8,
        )
        .unwrap();

        let snap_a = repo.load_page(&page_a.id, "dev-1").unwrap();
        assert_eq!(snap_a.blocks.len(), 1);
        assert_eq!(snap_a.blocks[0].attachment_ids, vec!["att-a".to_string()]);
        assert_eq!(
            snap_a.blocks[0].source_uri.as_deref(),
            Some("file:///D:/a.md")
        );

        drop(repo);
        let _ = std::fs::remove_file(&db_path);
    }

    #[test]
    fn v006_to_v007_to_v008_upgrade_preserves_phase1_data_and_passes_integrity_checks() {
        let db_path = temp_db_path("v006_to_v008");
        {
            let conn = rusqlite::Connection::open(&db_path).expect("create v006 db");
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 PRAGMA foreign_keys = ON;",
            )
            .unwrap();
            let v001_v006: &[(i64, &str)] = &[
                (1, include_str!("../migrations/V001__init.sql")),
                (
                    2,
                    include_str!("../migrations/V002__reading_view_state.sql"),
                ),
                (
                    3,
                    include_str!("../migrations/V003__identity_hardening.sql"),
                ),
                (4, include_str!("../migrations/V004__reading_order.sql")),
                (5, include_str!("../migrations/V005__bookmark_carry.sql")),
                (
                    6,
                    include_str!("../migrations/V006__bookmark_review_basis.sql"),
                ),
            ];
            for (ver, sql) in v001_v006 {
                conn.execute_batch(sql).unwrap();
                conn.execute(
                    "INSERT OR REPLACE INTO schema_migrations (version, applied_at) VALUES (?1, 1000)",
                    params![ver],
                )
                .unwrap();
            }
            conn.execute(
                "INSERT INTO files (id, fast_fingerprint, canonical_key, blake3_hash, file_size, mime_or_ext, display_name, hlc_ts, deleted_at_hlc, created_at, updated_at)
                 VALUES ('f-phase1', 'fp1', 'fast:fp1', NULL, 42, 'txt', 'keep.txt', '0001:0:dev-p1', NULL, 100, 100)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO device_file_bindings (device_id, file_id, uri_scheme, local_uri, last_seen_at)
                 VALUES ('dev-p1', 'f-phase1', 'file', 'file:///D:/keep.txt', 100)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bookmarks (id, file_id, device_id, title, anchor_json, hlc_ts, deleted_at_hlc, created_at)
                 VALUES ('bm-1', 'f-phase1', 'dev-p1', 'Keep Bookmark', '{}', '0002:0:dev-p1', NULL, 100)",
                [],
            )
            .unwrap();
        }

        let repo = StorageRepo::open(&db_path).expect("upgrade v006 -> v007 -> v008");
        {
            let conn = repo.lock_reader();
            let version: i64 = conn
                .query_row("SELECT MAX(version) FROM schema_migrations", [], |r| {
                    r.get(0)
                })
                .unwrap();
            assert_eq!(version, 8);
            let file_name: String = conn
                .query_row(
                    "SELECT display_name FROM files WHERE id = 'f-phase1'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(file_name, "keep.txt");
            let bm_title: String = conn
                .query_row("SELECT title FROM bookmarks WHERE id = 'bm-1'", [], |r| {
                    r.get(0)
                })
                .unwrap();
            assert_eq!(bm_title, "Keep Bookmark");
            let integrity: String = conn
                .query_row("PRAGMA integrity_check;", [], |r| r.get(0))
                .unwrap();
            assert_eq!(integrity, "ok");
            let mut fk_stmt = conn.prepare("PRAGMA foreign_key_check;").unwrap();
            let fk_errors = fk_stmt
                .query_map([], |r| r.get::<_, String>(0))
                .unwrap()
                .count();
            assert_eq!(fk_errors, 0);
        }

        // Verify V008 canvas tables, soft-deleted join rows, and URI bindings work.
        let nb = repo
            .create_notebook("nb-u", "Upgraded", "dev-p1", "0010:0:dev-p1", 200)
            .unwrap();
        let sec = repo
            .create_section("sec-u", &nb.id, "Sec", "dev-p1", "0011:0:dev-p1", 201)
            .unwrap();
        let page = repo
            .create_page("pg-u", &sec.id, "Pg", "dev-p1", "0012:0:dev-p1", 202)
            .unwrap();
        repo.insert_attachment(
            &CanvasAttachmentDto {
                id: "att-u".to_string(),
                blake3_hash: "abcd1234".to_string(),
                mime: "image/png".to_string(),
                size_bytes: 12,
                storage_mode: NotesAttachmentMode::Linked,
                local_uri: Some("file:///D:/pic.png".to_string()),
                ref_count: 1,
            },
            "dev-p1",
            "0013:0:dev-p1",
            203,
        )
        .unwrap();
        let mut blk = make_block("blk-u", &page.id, "image", "{}");
        blk.attachment_ids = vec!["att-u".to_string()];
        blk.source_uri = Some("file:///D:/src.md".to_string());
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: page.id.clone(),
                viewport: None,
                upsert_blocks: vec![blk],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
                expected_deletes: None,
                source_view_id: None,
            },
            "dev-p1",
            "0014:0:dev-p1",
            204,
        )
        .unwrap();
        assert!(repo.page_references_attachment(&page.id, "att-u").unwrap());
        let conn = repo.lock_reader();
        let binding_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM canvas_local_uri_bindings", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(binding_count, 2);
        drop(conn);

        drop(repo);
        let _ = std::fs::remove_file(&db_path);
    }

    #[test]
    fn p2_22_reorder_move_duplicate_trash_restore_and_search() {
        let db_path = temp_db_path("p2_22_org");
        let repo = StorageRepo::open(&db_path).unwrap();
        let nb1 = repo
            .create_notebook("nb-1", "Work", "dev-1", "0001:0:dev-1", 10)
            .unwrap();
        let nb2 = repo
            .create_notebook("nb-2", "Personal", "dev-1", "0002:0:dev-1", 11)
            .unwrap();
        let s1 = repo
            .create_section("sec-1", &nb1.id, "Alpha", "dev-1", "0003:0:dev-1", 12)
            .unwrap();
        let s2 = repo
            .create_section("sec-2", &nb1.id, "Beta", "dev-1", "0004:0:dev-1", 13)
            .unwrap();
        let p1 = repo
            .create_page("pg-1", &s1.id, "Roadmap", "dev-1", "0005:0:dev-1", 14)
            .unwrap();
        let p2 = repo
            .create_page("pg-2", &s1.id, "Retrospective", "dev-1", "0006:0:dev-1", 15)
            .unwrap();

        // Reorder sections & pages
        repo.reorder_sections(&nb1.id, &[s2.id.clone(), s1.id.clone()], "0007:0:dev-1", 16)
            .unwrap();
        repo.reorder_pages(&s1.id, &[p2.id.clone(), p1.id.clone()], "0008:0:dev-1", 17)
            .unwrap();
        let tree = repo.list_tree().unwrap();
        let nb1_secs: Vec<_> = tree
            .sections
            .iter()
            .filter(|s| s.notebook_id == nb1.id)
            .map(|s| s.id.as_str())
            .collect();
        assert_eq!(nb1_secs, vec!["sec-2", "sec-1"]);
        let s1_pages: Vec<_> = tree
            .pages
            .iter()
            .filter(|p| p.section_id == s1.id)
            .map(|p| p.id.as_str())
            .collect();
        assert_eq!(s1_pages, vec!["pg-2", "pg-1"]);

        // Add attachment + 3 blocks (1 individually deleted later) + edge
        repo.insert_attachment(
            &CanvasAttachmentDto {
                id: "att-1".to_string(),
                blake3_hash: "deadbeef".to_string(),
                mime: "image/png".to_string(),
                size_bytes: 100,
                storage_mode: NotesAttachmentMode::Managed,
                local_uri: None,
                ref_count: 1,
            },
            "dev-1",
            "0009:0:dev-1",
            18,
        )
        .unwrap();
        let mut b1 = make_block(
            "b-1",
            &p1.id,
            "text",
            r#"{"text":"Launch alpha milestone"}"#,
        );
        b1.attachment_ids = vec!["att-1".to_string()];
        let b2 = make_block("b-2", &p1.id, "text", r#"{"text":"Second connected note"}"#);
        let b_old_del = make_block("b-del", &p1.id, "text", r#"{"text":"Already deleted"}"#);
        let edge = CanvasEdgeDto {
            id: "e-1".to_string(),
            page_id: p1.id.clone(),
            from_block_id: b1.id.clone(),
            to_block_id: b2.id.clone(),
            from_port: "right".to_string(),
            to_port: "left".to_string(),
            style_json: "{}".to_string(),
            label: Some("next".to_string()),
            updated_at: 19,
        };
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: p1.id.clone(),
                viewport: None,
                upsert_blocks: vec![b1, b2, b_old_del],
                delete_block_ids: vec![],
                upsert_edges: vec![edge],
                delete_edge_ids: vec![],
                expected_deletes: None,
                source_view_id: None,
            },
            "dev-1",
            "0010:0:dev-1",
            19,
        )
        .unwrap();
        // Individually delete b-del before deleting the page
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: p1.id.clone(),
                viewport: None,
                upsert_blocks: vec![],
                delete_block_ids: vec!["b-del".to_string()],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
                expected_deletes: None,
                source_view_id: None,
            },
            "dev-1",
            "0011:0:dev-1",
            20,
        )
        .unwrap();

        // Duplicate page & verify remapped blocks/edges and ref_count = 2
        let dup = repo
            .duplicate_page(
                &p1.id,
                "pg-dup",
                "Roadmap Copy",
                "dev-1",
                "0012:0:dev-1",
                21,
            )
            .unwrap();
        assert_eq!(dup.blocks.len(), 2);
        assert_eq!(dup.edges.len(), 1);
        assert_ne!(dup.edges[0].from_block_id, "b-1");
        assert!(dup
            .blocks
            .iter()
            .any(|b| b.id == dup.edges[0].from_block_id));
        assert!(dup.blocks.iter().any(|b| b.id == dup.edges[0].to_block_id));
        let att_after_dup = repo.get_attachment("att-1").unwrap().unwrap();
        assert_eq!(att_after_dup.ref_count, 2);

        // Search notebook
        let hits = repo
            .search_notebook(Some(&nb1.id), "milestone", 20)
            .unwrap();
        assert_eq!(hits.len(), 2);
        assert!(hits.iter().all(|h| h.snippet.contains("milestone")));

        // Rich-text internal `<div data-ov-align>` / `<span data-ov-color>` tags must not cause
        // false-positive search matches or leak raw HTML into search snippets.
        let b_styled = make_block(
            "b-styled",
            &p1.id,
            "text",
            r#"{"text":"<div data-ov-align=\"center\"><span data-ov-color=\"red\">CleanSearchTarget</span></div>"}"#,
        );
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: p1.id.clone(),
                viewport: None,
                upsert_blocks: vec![b_styled],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
                expected_deletes: None,
                source_view_id: None,
            },
            "dev-1",
            "0012b:0:dev-1",
            21,
        )
        .unwrap();
        assert!(repo
            .search_notebook(Some(&nb1.id), "data-ov-align", 20)
            .unwrap()
            .is_empty());
        assert!(repo
            .search_notebook(Some(&nb1.id), "data-ov-color", 20)
            .unwrap()
            .is_empty());
        let styled_hits = repo
            .search_notebook(Some(&nb1.id), "CleanSearchTarget", 20)
            .unwrap();
        assert_eq!(styled_hits.len(), 1);
        assert!(!styled_hits[0].snippet.contains('<'));
        assert!(styled_hits[0].snippet.contains("CleanSearchTarget"));
        // Remove b-styled before subsequent page-restore assertions expecting 2 blocks on p1.
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: p1.id.clone(),
                viewport: None,
                upsert_blocks: vec![],
                delete_block_ids: vec!["b-styled".to_string()],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
                expected_deletes: None,
                source_view_id: None,
            },
            "dev-1",
            "0012c:0:dev-1",
            21,
        )
        .unwrap();

        // Move page & section
        repo.move_page("pg-dup", &s2.id, "0013:0:dev-1", 22)
            .unwrap();
        repo.move_section(&s2.id, &nb2.id, "0014:0:dev-1", 23)
            .unwrap();
        let moved_tree = repo.list_tree().unwrap();
        assert_eq!(
            moved_tree
                .pages
                .iter()
                .find(|p| p.id == "pg-dup")
                .unwrap()
                .section_id,
            s2.id
        );
        assert_eq!(
            moved_tree
                .sections
                .iter()
                .find(|s| s.id == s2.id)
                .unwrap()
                .notebook_id,
            nb2.id
        );

        // Soft-delete p1 -> appears in trash -> restore preserves tombstone of b-del!
        repo.soft_delete_page(&p1.id, "0015:0:dev-1", 24).unwrap();
        let trash = repo.list_trash().unwrap();
        assert_eq!(trash.items.len(), 1);
        assert_eq!(trash.items[0].kind, NotesTrashItemKind::Page);
        assert_eq!(trash.items[0].id, p1.id);

        let revived = repo.restore_page(&p1.id, "0016:0:dev-1", 25).unwrap();
        assert_eq!(revived.len(), 1);
        let reloaded = repo.load_page(&p1.id, "dev-1").unwrap();
        assert_eq!(reloaded.blocks.len(), 2);
        assert!(!reloaded.blocks.iter().any(|b| b.id == "b-del"));
        assert_eq!(reloaded.edges.len(), 1);
        assert!(repo.list_trash().unwrap().items.is_empty());
        assert_eq!(repo.get_attachment("att-1").unwrap().unwrap().ref_count, 2);

        drop(repo);
        let _ = std::fs::remove_file(&db_path);
    }

    #[test]
    fn relink_source_refreshes_linked_metadata_and_keeps_doc_ref_canonical_key() {
        let (path, repo) = backlink_repo("relink_linked_meta");
        const OLD_MEDIA: &str = "file:///C:/clips/old.mp4";
        const NEW_MEDIA: &str = "file:///C:/clips/new.webm";
        const OLD_DOC: &str = "file:///C:/docs/old.md";
        const NEW_DOC: &str = "file:///C:/docs/new.md";
        linked(&repo, "att-vid", OLD_MEDIA);
        let mut vid = make_block(
            "b-vid",
            "p1",
            "video",
            r#"{"attachmentId":"att-vid","title":"clip"}"#,
        );
        vid.attachment_ids = vec!["att-vid".into()];
        vid.source_uri = Some(OLD_MEDIA.into());

        let mut doc = make_block(
            "b-doc",
            "p1",
            "doc_ref",
            r#"{"title":"doc","excerpt":"hi"}"#,
        );
        doc.source_uri = Some(OLD_DOC.into());
        doc.canonical_key = Some("blake3:original-quote-key".into());
        put(&repo, "p1", vec![vid, doc]);

        repo.relink_source(
            "d",
            OLD_MEDIA,
            NEW_MEDIA,
            None,
            Some(("video/webm", 4096, "linked-new-hash")),
            "6:0:d",
            300,
        )
        .unwrap();
        let att = repo.get_attachment("att-vid").unwrap().unwrap();
        assert_eq!(att.local_uri.as_deref(), Some(NEW_MEDIA));
        assert_eq!(att.mime, "video/webm");
        assert_eq!(att.size_bytes, 4096);
        assert_eq!(att.blake3_hash, "linked-new-hash");

        repo.relink_source(
            "d",
            OLD_DOC,
            NEW_DOC,
            None,
            Some(("text/markdown", 123, "unused")),
            "7:0:d",
            400,
        )
        .unwrap();
        let loaded = repo.load_page("p1", "d").unwrap();
        let doc_after = loaded.blocks.iter().find(|b| b.id == "b-doc").unwrap();
        assert_eq!(doc_after.source_uri.as_deref(), Some(NEW_DOC));
        assert_eq!(
            doc_after.canonical_key.as_deref(),
            Some("blake3:original-quote-key")
        );

        drop(repo);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn reap_abandoned_managed_attachments_only_touches_old_unreferenced_rows() {
        let db_path = temp_db_path("reap_abandoned");
        let repo = StorageRepo::open(&db_path).unwrap();
        let nb = repo.create_notebook("nb", "N", "d", "1:0:d", 10).unwrap();
        let sec = repo
            .create_section("sec", &nb.id, "S", "d", "2:0:d", 10)
            .unwrap();
        let page = repo
            .create_page("pg", &sec.id, "P", "d", "3:0:d", 10)
            .unwrap();
        let managed = |id: &str, hash: &str| CanvasAttachmentDto {
            id: id.into(),
            blake3_hash: hash.into(),
            mime: "image/png".into(),
            size_bytes: 10,
            storage_mode: NotesAttachmentMode::Managed,
            local_uri: None,
            ref_count: 1,
        };
        repo.insert_attachment(&managed("old-abandoned", "h1"), "d", "4:0:d", 100)
            .unwrap();
        repo.insert_attachment(&managed("old-referenced", "h2"), "d", "5:0:d", 100)
            .unwrap();
        repo.insert_attachment(&managed("recent-unsaved", "h3"), "d", "6:0:d", 500)
            .unwrap();
        let mut blk = make_block(
            "b1",
            &page.id,
            "image",
            r#"{"attachmentId":"old-referenced"}"#,
        );
        blk.attachment_ids = vec!["old-referenced".into()];
        put(&repo, &page.id, vec![blk]);

        let reaped = repo
            .reap_abandoned_managed_attachments(300, "7:0:d")
            .unwrap();
        assert_eq!(reaped, 1);
        assert!(repo.get_attachment("old-abandoned").unwrap().is_none());
        assert!(repo.get_attachment("old-referenced").unwrap().is_some());
        assert!(repo.get_attachment("recent-unsaved").unwrap().is_some());

        drop(repo);
        let _ = std::fs::remove_file(&db_path);
    }
}
