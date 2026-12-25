use crate::repo::StorageRepo;
use omniview_core::{
    AppError, CanvasAttachmentDto, CanvasBlockDto, CanvasEdgeDto, CanvasViewport, NotePageSnapshot,
    NotePageSummary, NoteSectionSummary, NotebookSummary, NotesAttachmentMode,
    NotesSavePagePatchArgs, NotesStoragePort, NotesTreeSnapshot,
};
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use std::collections::BTreeSet;

fn db_err(label: &str, err: rusqlite::Error) -> AppError {
    AppError::internal(format!("{label}: {err}"))
}

fn extract_attachment_id(payload_json: &str) -> Option<String> {
    let val = serde_json::from_str::<serde_json::Value>(payload_json).ok()?;
    let id = val.get("attachmentId")?.as_str()?.trim();
    if id.is_empty() {
        None
    } else {
        Some(id.to_string())
    }
}

fn reconcile_attachment_refs(
    tx: &Transaction<'_>,
    touched_att_ids: &BTreeSet<String>,
    hlc_ts: &str,
) -> Result<(), AppError> {
    for att_id in touched_att_ids {
        let mut stmt = tx
            .prepare(
                "SELECT payload_json FROM canvas_blocks
                 WHERE deleted_at_hlc IS NULL AND instr(payload_json, ?1) > 0",
            )
            .map_err(|e| db_err("prepare reconcile attachment refs", e))?;
        let rows = stmt
            .query_map(params![att_id], |row| row.get::<_, String>(0))
            .map_err(|e| db_err("query reconcile attachment refs", e))?;
        let mut live_count = 0i64;
        for row in rows {
            let payload = row.map_err(|e| db_err("read reconcile attachment payload", e))?;
            if extract_attachment_id(&payload).as_deref() == Some(att_id.as_str()) {
                live_count += 1;
            }
        }
        drop(stmt);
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
    let payloads = stmt
        .query_map(params![scope_id], |row| row.get::<_, String>(0))
        .map_err(|e| db_err("query block attachment refs", e))?;
    for row in payloads {
        let payload = row.map_err(|e| db_err("read block attachment payload", e))?;
        if let Some(att_id) = extract_attachment_id(&payload) {
            ids.insert(att_id);
        }
    }
    Ok(ids)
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
            "SELECT payload_json FROM canvas_blocks
             WHERE deleted_at_hlc IS NULL AND page_id IN (
               SELECT p.id FROM note_pages p
               JOIN note_sections s ON s.id = p.section_id
               WHERE s.notebook_id = ?1
             )",
            notebook_id,
        )?;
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
            "SELECT payload_json FROM canvas_blocks
             WHERE deleted_at_hlc IS NULL AND page_id IN (
               SELECT id FROM note_pages WHERE section_id = ?1
             )",
            section_id,
        )?;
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
            "INSERT INTO note_pages (id, section_id, title, viewport_x, viewport_y, viewport_zoom, sort_order, device_id, hlc_ts, deleted_at_hlc, created_at, updated_at)
             VALUES (?1, ?2, ?3, 0.0, 0.0, 1.0, ?4, ?5, ?6, NULL, ?7, ?7)",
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
            "SELECT payload_json FROM canvas_blocks
             WHERE deleted_at_hlc IS NULL AND page_id = ?1",
            page_id,
        )?;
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

    fn load_page(&self, page_id: &str) -> Result<NotePageSnapshot, AppError> {
        let conn = self.lock_reader();
        let (page, viewport) = conn
            .query_row(
                "SELECT p.id, p.section_id, p.title, p.sort_order, p.updated_at,
                        p.viewport_x, p.viewport_y, p.viewport_zoom
                 FROM note_pages p
                 JOIN note_sections s ON s.id = p.section_id
                 JOIN notebooks n ON n.id = s.notebook_id
                 WHERE p.id = ?1
                   AND p.deleted_at_hlc IS NULL
                   AND s.deleted_at_hlc IS NULL
                   AND n.deleted_at_hlc IS NULL",
                params![page_id],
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

        let mut blk_stmt = conn
            .prepare(
                "SELECT id, page_id, block_type, x, y, w, h, z_index,
                        payload_json, source_uri, anchor_json, fallback_text,
                        schema_version, updated_at
                 FROM canvas_blocks
                 WHERE page_id = ?1 AND deleted_at_hlc IS NULL
                 ORDER BY z_index ASC, id ASC",
            )
            .map_err(|e| db_err("prepare canvas_blocks", e))?;
        let blocks = blk_stmt
            .query_map(params![page_id], |row| {
                Ok(CanvasBlockDto {
                    id: row.get(0)?,
                    page_id: row.get(1)?,
                    block_type: row.get(2)?,
                    x: row.get(3)?,
                    y: row.get(4)?,
                    w: row.get(5)?,
                    h: row.get(6)?,
                    z_index: row.get(7)?,
                    payload_json: row.get(8)?,
                    source_uri: row.get(9)?,
                    anchor_json: row.get(10)?,
                    fallback_text: row.get(11)?,
                    schema_version: row.get(12)?,
                    updated_at: row.get(13)?,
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

        if let Some(vp) = patch.viewport {
            tx.execute(
                "UPDATE note_pages
                 SET viewport_x = ?2, viewport_y = ?3, viewport_zoom = ?4, hlc_ts = ?5, updated_at = ?6
                 WHERE id = ?1",
                params![&patch.page_id, vp.x, vp.y, vp.zoom, hlc_ts, now_ms],
            )
            .map_err(|e| db_err("update viewport", e))?;
        } else {
            tx.execute(
                "UPDATE note_pages SET hlc_ts = ?2, updated_at = ?3 WHERE id = ?1",
                params![&patch.page_id, hlc_ts, now_ms],
            )
            .map_err(|e| db_err("touch note_page", e))?;
        }

        let mut touched_att_ids: BTreeSet<String> = BTreeSet::new();
        for b in &patch.upsert_blocks {
            if let Some(att_id) = extract_attachment_id(&b.payload_json) {
                touched_att_ids.insert(att_id);
            }
            let existing: Option<String> = tx
                .query_row(
                    "SELECT payload_json FROM canvas_blocks
                     WHERE id = ?1 AND page_id = ?2",
                    params![&b.id, &patch.page_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| db_err("check existing canvas_block", e))?;
            if let Some(old_payload) = existing {
                if let Some(att_id) = extract_attachment_id(&old_payload) {
                    touched_att_ids.insert(att_id);
                }
            }
            tx.execute(
                "INSERT INTO canvas_blocks (
                    id, page_id, block_type, x, y, w, h, z_index,
                    payload_json, source_uri, anchor_json, fallback_text,
                    schema_version, device_id, hlc_ts, deleted_at_hlc, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, NULL, ?16)
                 ON CONFLICT(id) DO UPDATE SET
                    block_type = excluded.block_type,
                    x = excluded.x,
                    y = excluded.y,
                    w = excluded.w,
                    h = excluded.h,
                    z_index = excluded.z_index,
                    payload_json = excluded.payload_json,
                    source_uri = excluded.source_uri,
                    anchor_json = excluded.anchor_json,
                    fallback_text = excluded.fallback_text,
                    schema_version = excluded.schema_version,
                    device_id = excluded.device_id,
                    hlc_ts = excluded.hlc_ts,
                    deleted_at_hlc = NULL,
                    updated_at = excluded.updated_at
                 WHERE canvas_blocks.page_id = excluded.page_id",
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
                    &b.source_uri,
                    &b.anchor_json,
                    &b.fallback_text,
                    b.schema_version,
                    device_id,
                    hlc_ts,
                    now_ms,
                ],
            )
            .map_err(|e| db_err("upsert canvas_block", e))?;
        }

        for id in &patch.delete_block_ids {
            let old_payload: Option<String> = tx
                .query_row(
                    "SELECT payload_json FROM canvas_blocks
                     WHERE id = ?1 AND page_id = ?2 AND deleted_at_hlc IS NULL",
                    params![id, &patch.page_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| db_err("read deleted block payload", e))?;
            if let Some(payload) = old_payload {
                if let Some(att_id) = extract_attachment_id(&payload) {
                    touched_att_ids.insert(att_id);
                }
            }
            tx.execute(
                "UPDATE canvas_blocks SET deleted_at_hlc = ?3, hlc_ts = ?3, updated_at = ?4
                 WHERE id = ?1 AND page_id = ?2 AND deleted_at_hlc IS NULL",
                params![id, &patch.page_id, hlc_ts, now_ms],
            )
            .map_err(|e| db_err("tombstone canvas_block", e))?;
            // Cascade-tombstone edges connected to the removed block.
            tx.execute(
                "UPDATE canvas_edges SET deleted_at_hlc = ?3, hlc_ts = ?3, updated_at = ?4
                 WHERE page_id = ?2 AND deleted_at_hlc IS NULL
                   AND (from_block_id = ?1 OR to_block_id = ?1)",
                params![id, &patch.page_id, hlc_ts, now_ms],
            )
            .map_err(|e| db_err("cascade tombstone canvas_edge", e))?;
        }

        for e in &patch.upsert_edges {
            tx.execute(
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
                    updated_at = excluded.updated_at
                 WHERE canvas_edges.page_id = excluded.page_id",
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
                ],
            )
            .map_err(|e| db_err("upsert canvas_edge", e))?;
        }

        for id in &patch.delete_edge_ids {
            tx.execute(
                "UPDATE canvas_edges SET deleted_at_hlc = ?3, hlc_ts = ?3, updated_at = ?4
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

    fn list_orphan_managed_attachments(&self) -> Result<Vec<CanvasAttachmentDto>, AppError> {
        let conn = self.lock_reader();
        let mut stmt = conn
            .prepare(
                "SELECT id, blake3_hash, mime, size_bytes, storage_mode, local_uri, ref_count
                 FROM canvas_attachments
                 WHERE storage_mode = 'managed'
                   AND (ref_count <= 0 OR deleted_at_hlc IS NOT NULL)
                   AND NOT EXISTS (
                     SELECT 1 FROM canvas_attachments live
                     WHERE live.storage_mode = 'managed'
                       AND live.deleted_at_hlc IS NULL
                       AND live.ref_count > 0
                       AND live.blake3_hash = canvas_attachments.blake3_hash
                       AND live.mime = canvas_attachments.mime
                   )",
            )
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

    fn relocate_uris(
        &self,
        old_uri: &str,
        new_uri: &str,
        is_dir: bool,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<u64, AppError> {
        let mut conn = self.lock_writer();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("tx relocate_uris", e))?;
        let mut updated = 0u64;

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
        for (id, cur_uri) in att_rows {
            if let Some(next_uri) = relocate_uri_value(&cur_uri, old_uri, new_uri, is_dir) {
                tx.execute(
                    "UPDATE canvas_attachments SET local_uri = ?2, hlc_ts = ?3 WHERE id = ?1",
                    params![id, next_uri, hlc_ts],
                )
                .map_err(|e| db_err("update attachment uri", e))?;
                updated += 1;
            }
        }

        let blk_rows: Vec<(String, Option<String>, String)> = {
            let mut stmt = tx
                .prepare(
                    "SELECT id, source_uri, payload_json FROM canvas_blocks
                     WHERE deleted_at_hlc IS NULL
                       AND (source_uri IS NOT NULL OR payload_json LIKE '%://%')",
                )
                .map_err(|e| db_err("prepare relocate blocks", e))?;
            let rows = stmt
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
                .map_err(|e| db_err("query relocate blocks", e))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| db_err("read relocate blocks", e))?;
            rows
        };
        for (id, source_uri, payload_json) in blk_rows {
            let next_source = source_uri
                .as_deref()
                .and_then(|s| relocate_uri_value(s, old_uri, new_uri, is_dir));
            let next_payload = relocate_payload_uris(&payload_json, old_uri, new_uri, is_dir);
            if next_source.is_some() || next_payload.is_some() {
                let final_source = next_source.as_deref().or(source_uri.as_deref());
                let final_payload = next_payload.as_deref().unwrap_or(&payload_json);
                tx.execute(
                    "UPDATE canvas_blocks
                     SET source_uri = ?2, payload_json = ?3, hlc_ts = ?4, updated_at = ?5
                     WHERE id = ?1",
                    params![id, final_source, final_payload, hlc_ts, now_ms],
                )
                .map_err(|e| db_err("update block uri", e))?;
                updated += 1;
            }
        }

        tx.commit().map_err(|e| db_err("commit relocate_uris", e))?;
        Ok(updated)
    }

    fn mark_uri_missing(
        &self,
        uri: &str,
        is_dir: bool,
        hlc_ts: &str,
        now_ms: i64,
    ) -> Result<u64, AppError> {
        let mut conn = self.lock_writer();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("tx mark_uri_missing", e))?;
        let blk_rows: Vec<(String, String, Option<String>, String)> = {
            let mut stmt = tx
                .prepare(
                    "SELECT id, block_type, source_uri, payload_json FROM canvas_blocks
                     WHERE deleted_at_hlc IS NULL
                       AND block_type IN ('file', 'doc_ref', 'video', 'audio')
                       AND (source_uri IS NOT NULL OR payload_json LIKE '%://%')",
                )
                .map_err(|e| db_err("prepare mark_uri_missing blocks", e))?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })
                .map_err(|e| db_err("query mark_uri_missing blocks", e))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| db_err("read mark_uri_missing blocks", e))?;
            rows
        };

        let mut updated = 0u64;
        for (id, _block_type, source_uri, payload_json) in blk_rows {
            let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&payload_json) else {
                continue;
            };
            let Some(obj) = value.as_object_mut() else {
                continue;
            };
            let matched = source_uri
                .as_deref()
                .is_some_and(|s| uri_matches_target(s, uri, is_dir))
                || ["uri", "sourceUri", "localUri"].iter().any(|key| {
                    obj.get(*key)
                        .and_then(|v| v.as_str())
                        .is_some_and(|s| uri_matches_target(s, uri, is_dir))
                });
            if !matched {
                continue;
            }
            if obj.get("sourceMissing").and_then(|v| v.as_bool()) == Some(true) {
                continue;
            }
            obj.insert("sourceMissing".to_string(), serde_json::Value::Bool(true));
            if let Ok(next_payload) = serde_json::to_string(&value) {
                tx.execute(
                    "UPDATE canvas_blocks
                     SET payload_json = ?2, hlc_ts = ?3, updated_at = ?4
                     WHERE id = ?1",
                    params![id, next_payload, hlc_ts, now_ms],
                )
                .map_err(|e| db_err("update block sourceMissing", e))?;
                updated += 1;
            }
        }
        tx.commit()
            .map_err(|e| db_err("commit mark_uri_missing", e))?;
        Ok(updated)
    }
}

fn normalize_uri_key(raw: &str) -> String {
    let base = raw.split(['?', '#']).next().unwrap_or(raw);
    if let Some(scheme_end) = base.find("://") {
        let scheme = base[..scheme_end].to_ascii_lowercase();
        let rest = &base[scheme_end + 3..];
        if scheme == "file" && rest.len() >= 3 {
            let b = rest.as_bytes();
            if b[0] == b'/' && b[2] == b':' {
                return format!(
                    "{scheme}:///{}{}",
                    rest[1..2].to_ascii_lowercase(),
                    &rest[2..]
                );
            }
        }
        return format!("{scheme}://{rest}");
    }
    base.to_string()
}

fn uri_matches_target(current: &str, target: &str, is_dir: bool) -> bool {
    let cur_norm = normalize_uri_key(current);
    let tgt_norm = normalize_uri_key(target);
    if cur_norm == tgt_norm {
        return true;
    }
    if is_dir {
        let prefix = format!("{}/", tgt_norm.trim_end_matches('/'));
        return cur_norm.starts_with(&prefix);
    }
    false
}

fn uri_display_name(uri: &str) -> String {
    let without_query = uri.split(['?', '#']).next().unwrap_or(uri);
    let seg = without_query.rsplit(['/', '\\']).next().unwrap_or("");
    let mut out = Vec::with_capacity(seg.len());
    let bytes = seg.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn relocate_uri_value(current: &str, old_uri: &str, new_uri: &str, is_dir: bool) -> Option<String> {
    let cur_norm = normalize_uri_key(current);
    let old_norm = normalize_uri_key(old_uri);
    if cur_norm == old_norm {
        return Some(new_uri.to_string());
    }
    if is_dir {
        let old_prefix = format!("{}/", old_norm.trim_end_matches('/'));
        if cur_norm.starts_with(&old_prefix) {
            let cur_base = current.split(['?', '#']).next().unwrap_or(current);
            let rest = cur_base.get(old_prefix.len()..)?;
            return Some(format!("{}/{rest}", new_uri.trim_end_matches('/')));
        }
    }
    None
}

fn relocate_payload_uris(
    payload_json: &str,
    old_uri: &str,
    new_uri: &str,
    is_dir: bool,
) -> Option<String> {
    let Ok(mut value) = serde_json::from_str::<serde_json::Value>(payload_json) else {
        return None;
    };
    let obj = value.as_object_mut()?;
    let mut changed = false;
    let mut renamed_to: Option<String> = None;
    for key in ["uri", "localUri", "originalUri", "sourceUri"] {
        if let Some(serde_json::Value::String(cur)) = obj.get(key) {
            if let Some(next) = relocate_uri_value(cur, old_uri, new_uri, is_dir) {
                let old_name = uri_display_name(cur);
                let new_name = uri_display_name(&next);
                if !is_dir && !new_name.is_empty() && new_name != old_name {
                    renamed_to = Some(new_name);
                }
                obj.insert(key.to_string(), serde_json::Value::String(next));
                changed = true;
            }
        }
    }
    if changed {
        if let Some(new_name) = renamed_to {
            let old_name = uri_display_name(old_uri);
            let is_file_or_ref = obj.contains_key("ext") || obj.contains_key("excerpt");
            if let Some(serde_json::Value::String(cur_title)) = obj.get("title") {
                if cur_title == &old_name || (is_file_or_ref && !cur_title.is_empty()) {
                    obj.insert(
                        "title".to_string(),
                        serde_json::Value::String(new_name.clone()),
                    );
                }
            } else if is_file_or_ref {
                obj.insert(
                    "title".to_string(),
                    serde_json::Value::String(new_name.clone()),
                );
            }
            if obj.contains_key("ext") {
                let ext = new_name
                    .rsplit_once('.')
                    .filter(|(stem, e)| !stem.is_empty() && !e.is_empty())
                    .map(|(_, e)| e.to_ascii_lowercase())
                    .unwrap_or_default();
                obj.insert("ext".to_string(), serde_json::Value::String(ext));
            }
        }
        serde_json::to_string(&value).ok()
    } else {
        None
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
    fn v007_migration_is_idempotent_and_preserves_unknown_blocks_and_tombstones() {
        let db_path = temp_db_path("v007");
        let repo = StorageRepo::open(&db_path).expect("open v007");
        assert_eq!(LATEST_SCHEMA_VERSION, 7);

        let nb = repo
            .create_notebook("nb-1", "Main", "dev-1", "0001:0:dev-1", 10)
            .unwrap();
        let sec = repo
            .create_section("sec-1", &nb.id, "Ideas", "dev-1", "0002:0:dev-1", 20)
            .unwrap();
        let page = repo
            .create_page("pg-1", &sec.id, "Board", "dev-1", "0003:0:dev-1", 30)
            .unwrap();

        let unknown_payload = r#"{"nodes":[1,2,3],"meta":{"v":9}}"#;
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: page.id.clone(),
                viewport: Some(CanvasViewport {
                    x: -120.5,
                    y: 44.0,
                    zoom: 1.5,
                }),
                upsert_blocks: vec![
                    CanvasBlockDto {
                        id: "b-unk".into(),
                        page_id: page.id.clone(),
                        block_type: "future.mindmap".into(),
                        x: 0.0,
                        y: 0.0,
                        w: 200.0,
                        h: 120.0,
                        z_index: 1,
                        payload_json: unknown_payload.into(),
                        source_uri: None,
                        anchor_json: None,
                        fallback_text: Some("mindmap".into()),
                        schema_version: 2,
                        updated_at: 30,
                    },
                    CanvasBlockDto {
                        id: "b-txt".into(),
                        page_id: page.id.clone(),
                        block_type: "text".into(),
                        x: 300.0,
                        y: 40.0,
                        w: 240.0,
                        h: 100.0,
                        z_index: 0,
                        payload_json: r#"{"text":"hello"}"#.into(),
                        source_uri: None,
                        anchor_json: None,
                        fallback_text: None,
                        schema_version: 1,
                        updated_at: 30,
                    },
                ],
                delete_block_ids: vec![],
                upsert_edges: vec![CanvasEdgeDto {
                    id: "e-1".into(),
                    page_id: page.id.clone(),
                    from_block_id: "b-txt".into(),
                    to_block_id: "b-unk".into(),
                    from_port: "right".into(),
                    to_port: "left".into(),
                    style_json: "{}".into(),
                    label: Some("links".into()),
                    updated_at: 30,
                }],
                delete_edge_ids: vec![],
            },
            "dev-1",
            "0004:0:dev-1",
            40,
        )
        .unwrap();

        // Patch only the text block and delete the edge; unknown block stays untouched.
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: page.id.clone(),
                viewport: None,
                upsert_blocks: vec![CanvasBlockDto {
                    id: "b-txt".into(),
                    page_id: page.id.clone(),
                    block_type: "text".into(),
                    x: 320.0,
                    y: 40.0,
                    w: 240.0,
                    h: 100.0,
                    z_index: 0,
                    payload_json: r#"{"text":"updated"}"#.into(),
                    source_uri: None,
                    anchor_json: None,
                    fallback_text: None,
                    schema_version: 1,
                    updated_at: 50,
                }],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec!["e-1".into()],
            },
            "dev-1",
            "0005:0:dev-1",
            50,
        )
        .unwrap();

        drop(repo);
        // Reopen to confirm idempotent V007 migration.
        let repo = StorageRepo::open(&db_path).expect("reopen v007");
        let loaded = repo.load_page(&page.id).unwrap();
        assert_eq!(loaded.viewport.zoom, 1.5);
        assert_eq!(loaded.blocks.len(), 2);
        assert!(loaded.edges.is_empty());
        let unk = loaded.blocks.iter().find(|b| b.id == "b-unk").unwrap();
        assert_eq!(unk.payload_json, unknown_payload);
        assert_eq!(unk.schema_version, 2);

        // Soft-delete hides rows from API while keeping tombstones in SQLite.
        repo.soft_delete_notebook(&nb.id, "0006:0:dev-1", 60)
            .unwrap();
        let tree = repo.list_tree().unwrap();
        assert!(tree.notebooks.is_empty());
        assert!(tree.pages.is_empty());
        let raw_count: i64 = repo
            .lock_reader()
            .query_row(
                "SELECT COUNT(*) FROM canvas_blocks WHERE deleted_at_hlc IS NOT NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(raw_count, 2);

        let _ = std::fs::remove_file(&db_path);
    }

    #[test]
    fn relocate_uris_handles_single_file_and_dir_prefix_with_wildcards() {
        let db_path = temp_db_path("relocate");
        let repo = StorageRepo::open(&db_path).expect("open relocate");
        let nb = repo
            .create_notebook("nb-r", "NB", "dev-1", "0001:0:dev-1", 10)
            .unwrap();
        let sec = repo
            .create_section("sec-r", &nb.id, "SEC", "dev-1", "0002:0:dev-1", 20)
            .unwrap();
        let page = repo
            .create_page("pg-r", &sec.id, "PG", "dev-1", "0003:0:dev-1", 30)
            .unwrap();

        let dir_old = "file:///D:/proj%20_100%";
        let dir_new = "file:///D:/archive/proj%20_100%";
        let video_old = format!("{dir_old}/clip.mp4");
        let decoy_uri = "file:///D:/projX_100%/other.mp4";
        let note_old = "file:///D:/single/a.md";
        let note_new = "file:///D:/single/b.md";

        repo.insert_attachment(
            &CanvasAttachmentDto {
                id: "att-v".into(),
                blake3_hash: "aaaa".into(),
                mime: "video/mp4".into(),
                size_bytes: 100,
                storage_mode: NotesAttachmentMode::Linked,
                local_uri: Some(video_old.clone()),
                ref_count: 1,
            },
            "dev-1",
            "0004:0:dev-1",
            40,
        )
        .unwrap();
        repo.insert_attachment(
            &CanvasAttachmentDto {
                id: "att-d".into(),
                blake3_hash: "bbbb".into(),
                mime: "video/mp4".into(),
                size_bytes: 100,
                storage_mode: NotesAttachmentMode::Linked,
                local_uri: Some(decoy_uri.into()),
                ref_count: 1,
            },
            "dev-1",
            "0004:0:dev-1",
            40,
        )
        .unwrap();

        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: page.id.clone(),
                viewport: None,
                upsert_blocks: vec![
                    CanvasBlockDto {
                        id: "blk-vid".into(),
                        page_id: page.id.clone(),
                        block_type: "video".into(),
                        x: 0.0,
                        y: 0.0,
                        w: 300.0,
                        h: 200.0,
                        z_index: 0,
                        payload_json: serde_json::json!({
                            "attachmentId": "att-v",
                            "localUri": video_old,
                            "keep": 1
                        })
                        .to_string(),
                        source_uri: Some(video_old.clone()),
                        anchor_json: None,
                        fallback_text: None,
                        schema_version: 1,
                        updated_at: 40,
                    },
                    CanvasBlockDto {
                        id: "blk-ref".into(),
                        page_id: page.id.clone(),
                        block_type: "doc_ref".into(),
                        x: 320.0,
                        y: 0.0,
                        w: 280.0,
                        h: 140.0,
                        z_index: 1,
                        payload_json: serde_json::json!({
                            "title": "a.md",
                            "sourceUri": note_old,
                            "excerpt": "hello"
                        })
                        .to_string(),
                        source_uri: Some(note_old.into()),
                        anchor_json: None,
                        fallback_text: None,
                        schema_version: 1,
                        updated_at: 40,
                    },
                ],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
            },
            "dev-1",
            "0005:0:dev-1",
            50,
        )
        .unwrap();

        let dir_hits = repo
            .relocate_uris(dir_old, dir_new, true, "0006:0:dev-1", 60)
            .unwrap();
        assert_eq!(dir_hits, 2);
        assert_eq!(
            repo.get_attachment("att-v")
                .unwrap()
                .unwrap()
                .local_uri
                .as_deref(),
            Some("file:///D:/archive/proj%20_100%/clip.mp4")
        );
        // Wildcard decoy must stay untouched.
        assert_eq!(
            repo.get_attachment("att-d")
                .unwrap()
                .unwrap()
                .local_uri
                .as_deref(),
            Some(decoy_uri)
        );

        let file_hits = repo
            .relocate_uris(note_old, note_new, false, "0007:0:dev-1", 70)
            .unwrap();
        assert_eq!(file_hits, 1);

        let loaded = repo.load_page(&page.id).unwrap();
        let vid = loaded.blocks.iter().find(|b| b.id == "blk-vid").unwrap();
        assert_eq!(
            vid.source_uri.as_deref(),
            Some("file:///D:/archive/proj%20_100%/clip.mp4")
        );
        assert!(vid
            .payload_json
            .contains("file:///D:/archive/proj%20_100%/clip.mp4"));
        let doc_ref = loaded.blocks.iter().find(|b| b.id == "blk-ref").unwrap();
        assert_eq!(doc_ref.source_uri.as_deref(), Some(note_new));
        assert!(doc_ref.payload_json.contains(note_new));

        let _ = std::fs::remove_file(&db_path);
    }

    #[test]
    fn clearing_history_does_not_delete_notes_or_attachments() {
        let dir = std::env::temp_dir();
        let db_path = dir.join(format!("omniview_notes_iso_{}.db", uuid::Uuid::new_v4()));
        let repo = StorageRepo::open(&db_path).expect("open temp db");
        let nb = repo
            .create_notebook("nb-iso", "My Notes", "dev-1", "0001:0:dev-1", 10)
            .unwrap();
        let sec = repo
            .create_section("sec-iso", &nb.id, "Ideas", "dev-1", "0002:0:dev-1", 20)
            .unwrap();
        let page = repo
            .create_page("pg-iso", &sec.id, "Canvas", "dev-1", "0003:0:dev-1", 30)
            .unwrap();
        repo.insert_attachment(
            &CanvasAttachmentDto {
                id: "att-iso".into(),
                blake3_hash: "deadbeefdeadbeef".into(),
                mime: "image/png".into(),
                size_bytes: 128,
                storage_mode: NotesAttachmentMode::Managed,
                local_uri: None,
                ref_count: 1,
            },
            "dev-1",
            "0004:0:dev-1",
            40,
        )
        .unwrap();
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: page.id.clone(),
                viewport: None,
                upsert_blocks: vec![CanvasBlockDto {
                    id: "blk-iso".into(),
                    page_id: page.id.clone(),
                    block_type: "text".into(),
                    x: 0.0,
                    y: 0.0,
                    w: 200.0,
                    h: 100.0,
                    z_index: 1,
                    payload_json: r#"{"text":"Keep me forever"}"#.into(),
                    source_uri: None,
                    anchor_json: None,
                    fallback_text: None,
                    schema_version: 1,
                    updated_at: 45,
                }],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
            },
            "dev-1",
            "0005:0:dev-1",
            45,
        )
        .unwrap();

        // Clear device recent history (ADR-010 #11: cache/history purge MUST NOT touch user notes).
        repo.clear_recent_files("dev-1").unwrap();

        let tree = repo.list_tree().unwrap();
        assert_eq!(tree.notebooks.len(), 1);
        assert_eq!(tree.sections.len(), 1);
        assert_eq!(tree.pages.len(), 1);
        let loaded = repo.load_page(&page.id).unwrap();
        assert_eq!(loaded.blocks.len(), 1);
        assert!(repo.get_attachment("att-iso").unwrap().is_some());

        let _ = std::fs::remove_file(&db_path);
    }

    #[test]
    fn attachment_ref_count_decrements_revives_on_undo_and_lists_orphans_safely() {
        let dir = std::env::temp_dir();
        let db_path = dir.join(format!("omniview_notes_gc_{}.db", uuid::Uuid::new_v4()));
        let repo = StorageRepo::open(&db_path).expect("open temp db");
        let nb = repo
            .create_notebook("nb-gc", "GC Notes", "dev-1", "0001:0:dev-1", 10)
            .unwrap();
        let sec = repo
            .create_section("sec-gc", &nb.id, "Sec", "dev-1", "0002:0:dev-1", 20)
            .unwrap();
        let pg1 = repo
            .create_page("pg-gc-1", &sec.id, "P1", "dev-1", "0003:0:dev-1", 30)
            .unwrap();
        let pg2 = repo
            .create_page("pg-gc-2", &sec.id, "P2", "dev-1", "0004:0:dev-1", 31)
            .unwrap();

        repo.insert_attachment(
            &CanvasAttachmentDto {
                id: "att-1".into(),
                blake3_hash: "aaaa1111bbbb2222".into(),
                mime: "image/png".into(),
                size_bytes: 100,
                storage_mode: NotesAttachmentMode::Managed,
                local_uri: None,
                ref_count: 1,
            },
            "dev-1",
            "0005:0:dev-1",
            32,
        )
        .unwrap();
        // Separate row sharing same (hash, mime) protects CAS blob from GC while live.
        repo.insert_attachment(
            &CanvasAttachmentDto {
                id: "att-shared".into(),
                blake3_hash: "cccc3333dddd4444".into(),
                mime: "image/png".into(),
                size_bytes: 200,
                storage_mode: NotesAttachmentMode::Managed,
                local_uri: None,
                ref_count: 1,
            },
            "dev-1",
            "0005:1:dev-1",
            33,
        )
        .unwrap();
        repo.insert_attachment(
            &CanvasAttachmentDto {
                id: "att-shared-live".into(),
                blake3_hash: "cccc3333dddd4444".into(),
                mime: "image/png".into(),
                size_bytes: 200,
                storage_mode: NotesAttachmentMode::Managed,
                local_uri: None,
                ref_count: 1,
            },
            "dev-1",
            "0005:2:dev-1",
            34,
        )
        .unwrap();
        repo.insert_attachment(
            &CanvasAttachmentDto {
                id: "att-linked".into(),
                blake3_hash: "eeee5555ffff6666".into(),
                mime: "video/mp4".into(),
                size_bytes: 9999,
                storage_mode: NotesAttachmentMode::Linked,
                local_uri: Some("file:///D:/videos/big.mp4".into()),
                ref_count: 1,
            },
            "dev-1",
            "0005:3:dev-1",
            35,
        )
        .unwrap();

        let blk1 = CanvasBlockDto {
            id: "blk-1".into(),
            page_id: pg1.id.clone(),
            block_type: "image".into(),
            x: 0.0,
            y: 0.0,
            w: 100.0,
            h: 100.0,
            z_index: 1,
            payload_json: r#"{"attachmentId":"att-1"}"#.into(),
            source_uri: None,
            anchor_json: None,
            fallback_text: None,
            schema_version: 1,
            updated_at: 40,
        };
        let blk_shared = CanvasBlockDto {
            id: "blk-shared".into(),
            page_id: pg1.id.clone(),
            block_type: "image".into(),
            x: 120.0,
            y: 0.0,
            w: 100.0,
            h: 100.0,
            z_index: 2,
            payload_json: r#"{"attachmentId":"att-shared"}"#.into(),
            source_uri: None,
            anchor_json: None,
            fallback_text: None,
            schema_version: 1,
            updated_at: 40,
        };
        let blk_linked = CanvasBlockDto {
            id: "blk-linked".into(),
            page_id: pg2.id.clone(),
            block_type: "video".into(),
            x: 0.0,
            y: 0.0,
            w: 200.0,
            h: 120.0,
            z_index: 1,
            payload_json: r#"{"attachmentId":"att-linked"}"#.into(),
            source_uri: Some("file:///D:/videos/big.mp4".into()),
            anchor_json: None,
            fallback_text: None,
            schema_version: 1,
            updated_at: 40,
        };

        // Insert new blocks (must not double-increment initial ref_count = 1).
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: pg1.id.clone(),
                viewport: None,
                upsert_blocks: vec![blk1.clone(), blk_shared],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
            },
            "dev-1",
            "0006:0:dev-1",
            40,
        )
        .unwrap();
        assert_eq!(repo.get_attachment("att-1").unwrap().unwrap().ref_count, 1);

        // Delete blk-1 -> att-1 hits ref_count 0 and is tombstoned.
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: pg1.id.clone(),
                viewport: None,
                upsert_blocks: vec![],
                delete_block_ids: vec!["blk-1".into()],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
            },
            "dev-1",
            "0007:0:dev-1",
            50,
        )
        .unwrap();
        assert!(repo.get_attachment("att-1").unwrap().is_none());
        let orphans = repo.list_orphan_managed_attachments().unwrap();
        assert_eq!(orphans.len(), 1);
        assert_eq!(orphans[0].id, "att-1");

        // Undo re-upserts blk-1 -> att-1 revived with ref_count = 1.
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: pg1.id.clone(),
                viewport: None,
                upsert_blocks: vec![blk1],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
            },
            "dev-1",
            "0008:0:dev-1",
            60,
        )
        .unwrap();
        assert_eq!(repo.get_attachment("att-1").unwrap().unwrap().ref_count, 1);
        assert!(repo.list_orphan_managed_attachments().unwrap().is_empty());

        // Soft-delete pg1 -> att-1 orphan; att-shared excluded because att-shared-live is live.
        repo.soft_delete_page(&pg1.id, "0009:0:dev-1", 70).unwrap();
        let orphans_after_page = repo.list_orphan_managed_attachments().unwrap();
        assert_eq!(orphans_after_page.len(), 1);
        assert_eq!(orphans_after_page[0].id, "att-1");

        // Attach linked block to pg2 and soft-delete notebook -> Linked MUST NOT appear in orphans.
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: pg2.id.clone(),
                viewport: None,
                upsert_blocks: vec![blk_linked],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
            },
            "dev-1",
            "0010:0:dev-1",
            80,
        )
        .unwrap();
        repo.soft_delete_notebook(&nb.id, "0011:0:dev-1", 90)
            .unwrap();
        let orphan_ids: Vec<String> = repo
            .list_orphan_managed_attachments()
            .unwrap()
            .into_iter()
            .map(|a| a.id)
            .collect();
        assert!(orphan_ids.contains(&"att-1".to_string()));
        assert!(!orphan_ids.contains(&"att-shared".to_string()));
        assert!(!orphan_ids.contains(&"att-linked".to_string()));

        let _ = std::fs::remove_file(&db_path);
    }

    #[test]
    fn duplicate_attachment_block_then_delete_original_keeps_attachment_live() {
        let db_path = temp_db_path("dup_ref");
        let repo = StorageRepo::open(&db_path).expect("open dup_ref db");
        let nb = repo
            .create_notebook("nb-d", "NB", "dev-1", "0001:0:dev-1", 10)
            .unwrap();
        let sec = repo
            .create_section("sec-d", &nb.id, "Sec", "dev-1", "0002:0:dev-1", 20)
            .unwrap();
        let page = repo
            .create_page("pg-d", &sec.id, "Page", "dev-1", "0003:0:dev-1", 30)
            .unwrap();
        repo.insert_attachment(
            &CanvasAttachmentDto {
                id: "att-dup".into(),
                blake3_hash: "1111222233334444".into(),
                mime: "image/png".into(),
                size_bytes: 64,
                storage_mode: NotesAttachmentMode::Managed,
                local_uri: None,
                ref_count: 1,
            },
            "dev-1",
            "0004:0:dev-1",
            31,
        )
        .unwrap();

        let blk1 = CanvasBlockDto {
            id: "blk-orig".into(),
            page_id: page.id.clone(),
            block_type: "image".into(),
            x: 0.0,
            y: 0.0,
            w: 100.0,
            h: 100.0,
            z_index: 1,
            payload_json: r#"{"attachmentId":"att-dup","caption":"orig"}"#.into(),
            source_uri: None,
            anchor_json: None,
            fallback_text: None,
            schema_version: 1,
            updated_at: 40,
        };
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: page.id.clone(),
                viewport: None,
                upsert_blocks: vec![blk1],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
            },
            "dev-1",
            "0005:0:dev-1",
            40,
        )
        .unwrap();
        assert_eq!(
            repo.get_attachment("att-dup").unwrap().unwrap().ref_count,
            1
        );

        // Ctrl+D duplicate block sharing the same attachmentId.
        let blk2 = CanvasBlockDto {
            id: "blk-copy".into(),
            page_id: page.id.clone(),
            block_type: "image".into(),
            x: 24.0,
            y: 24.0,
            w: 100.0,
            h: 100.0,
            z_index: 2,
            payload_json: r#"{"attachmentId":"att-dup","caption":"orig"}"#.into(),
            source_uri: None,
            anchor_json: None,
            fallback_text: None,
            schema_version: 1,
            updated_at: 45,
        };
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: page.id.clone(),
                viewport: None,
                upsert_blocks: vec![blk2],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
            },
            "dev-1",
            "0006:0:dev-1",
            45,
        )
        .unwrap();
        assert_eq!(
            repo.get_attachment("att-dup").unwrap().unwrap().ref_count,
            2
        );

        // Delete original; copy must keep attachment alive with ref_count == 1.
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: page.id.clone(),
                viewport: None,
                upsert_blocks: vec![],
                delete_block_ids: vec!["blk-orig".into()],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
            },
            "dev-1",
            "0007:0:dev-1",
            50,
        )
        .unwrap();
        let alive = repo.get_attachment("att-dup").unwrap().expect("still live");
        assert_eq!(alive.ref_count, 1);
        assert!(repo.list_orphan_managed_attachments().unwrap().is_empty());

        let _ = std::fs::remove_file(&db_path);
    }

    #[test]
    fn relocate_uris_updates_title_and_ext_on_file_rename() {
        let db_path = temp_db_path("relocate_title");
        let repo = StorageRepo::open(&db_path).expect("open relocate_title db");
        let nb = repo
            .create_notebook("nb-t", "NB", "dev-1", "0001:0:dev-1", 10)
            .unwrap();
        let sec = repo
            .create_section("sec-t", &nb.id, "Sec", "dev-1", "0002:0:dev-1", 20)
            .unwrap();
        let page = repo
            .create_page("pg-t", &sec.id, "Page", "dev-1", "0003:0:dev-1", 30)
            .unwrap();

        let old_uri = "file:///D:/docs/a.txt";
        let new_uri = "file:///D:/docs/b.md";
        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: page.id.clone(),
                viewport: None,
                upsert_blocks: vec![
                    CanvasBlockDto {
                        id: "blk-ref".into(),
                        page_id: page.id.clone(),
                        block_type: "doc_ref".into(),
                        x: 0.0,
                        y: 0.0,
                        w: 240.0,
                        h: 120.0,
                        z_index: 1,
                        payload_json: serde_json::json!({
                            "title": "a.txt",
                            "sourceUri": old_uri,
                            "excerpt": "hello"
                        })
                        .to_string(),
                        source_uri: Some(old_uri.into()),
                        anchor_json: None,
                        fallback_text: None,
                        schema_version: 1,
                        updated_at: 40,
                    },
                    CanvasBlockDto {
                        id: "blk-file".into(),
                        page_id: page.id.clone(),
                        block_type: "file".into(),
                        x: 260.0,
                        y: 0.0,
                        w: 240.0,
                        h: 120.0,
                        z_index: 2,
                        payload_json: serde_json::json!({
                            "title": "a.txt",
                            "ext": "txt",
                            "sizeBytes": 12,
                            "uri": "file:///d:/docs/a.txt"
                        })
                        .to_string(),
                        source_uri: Some("file:///d:/docs/a.txt".into()),
                        anchor_json: None,
                        fallback_text: None,
                        schema_version: 1,
                        updated_at: 40,
                    },
                ],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
            },
            "dev-1",
            "0004:0:dev-1",
            40,
        )
        .unwrap();

        let hits = repo
            .relocate_uris(old_uri, new_uri, false, "0005:0:dev-1", 50)
            .unwrap();
        assert_eq!(hits, 2);

        let loaded = repo.load_page(&page.id).unwrap();
        let ref_val: serde_json::Value = serde_json::from_str(
            &loaded
                .blocks
                .iter()
                .find(|b| b.id == "blk-ref")
                .unwrap()
                .payload_json,
        )
        .unwrap();
        assert_eq!(ref_val["title"], "b.md");
        assert_eq!(ref_val["sourceUri"], new_uri);

        let file_val: serde_json::Value = serde_json::from_str(
            &loaded
                .blocks
                .iter()
                .find(|b| b.id == "blk-file")
                .unwrap()
                .payload_json,
        )
        .unwrap();
        assert_eq!(file_val["title"], "b.md");
        assert_eq!(file_val["ext"], "md");
        assert_eq!(file_val["uri"], new_uri);

        let _ = std::fs::remove_file(&db_path);
    }

    #[test]
    fn mark_uri_missing_flags_doc_ref_file_and_linked_video() {
        let db_path = temp_db_path("missing");
        let repo = StorageRepo::open(&db_path).expect("open missing db");
        let nb = repo
            .create_notebook("nb-m", "NB", "dev-1", "0001:0:dev-1", 10)
            .unwrap();
        let sec = repo
            .create_section("sec-m", &nb.id, "Sec", "dev-1", "0002:0:dev-1", 20)
            .unwrap();
        let page = repo
            .create_page("pg-m", &sec.id, "Page", "dev-1", "0003:0:dev-1", 30)
            .unwrap();

        repo.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: page.id.clone(),
                viewport: None,
                upsert_blocks: vec![
                    CanvasBlockDto {
                        id: "blk-ref".into(),
                        page_id: page.id.clone(),
                        block_type: "doc_ref".into(),
                        x: 0.0,
                        y: 0.0,
                        w: 200.0,
                        h: 100.0,
                        z_index: 1,
                        payload_json: serde_json::json!({
                            "title": "note.md",
                            "sourceUri": "file:///D:/work/note.md",
                            "excerpt": "kept"
                        })
                        .to_string(),
                        source_uri: Some("file:///D:/work/note.md".into()),
                        anchor_json: None,
                        fallback_text: None,
                        schema_version: 1,
                        updated_at: 40,
                    },
                    CanvasBlockDto {
                        id: "blk-file".into(),
                        page_id: page.id.clone(),
                        block_type: "file".into(),
                        x: 220.0,
                        y: 0.0,
                        w: 200.0,
                        h: 100.0,
                        z_index: 2,
                        payload_json: serde_json::json!({
                            "title": "spec.pdf",
                            "ext": "pdf",
                            "sizeBytes": 10,
                            "uri": "file:///D:/work/spec.pdf"
                        })
                        .to_string(),
                        source_uri: Some("file:///D:/work/spec.pdf".into()),
                        anchor_json: None,
                        fallback_text: None,
                        schema_version: 1,
                        updated_at: 40,
                    },
                    CanvasBlockDto {
                        id: "blk-vid".into(),
                        page_id: page.id.clone(),
                        block_type: "video".into(),
                        x: 440.0,
                        y: 0.0,
                        w: 200.0,
                        h: 100.0,
                        z_index: 3,
                        payload_json: serde_json::json!({
                            "attachmentId": "att-v1",
                            "title": "demo.mp4",
                            "localUri": "file:///d:/work/demo.mp4",
                            "storageMode": "linked"
                        })
                        .to_string(),
                        source_uri: Some("file:///d:/work/demo.mp4".into()),
                        anchor_json: None,
                        fallback_text: None,
                        schema_version: 1,
                        updated_at: 40,
                    },
                ],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
            },
            "dev-1",
            "0004:0:dev-1",
            40,
        )
        .unwrap();

        let flagged = repo
            .mark_uri_missing("file:///D:/work", true, "0005:0:dev-1", 50)
            .unwrap();
        assert_eq!(flagged, 3);

        let loaded = repo.load_page(&page.id).unwrap();
        for blk in &loaded.blocks {
            let v: serde_json::Value = serde_json::from_str(&blk.payload_json).unwrap();
            assert_eq!(v["sourceMissing"], true, "block {} missing flag", blk.id);
        }

        let _ = std::fs::remove_file(&db_path);
    }
}
