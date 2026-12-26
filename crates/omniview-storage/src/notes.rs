use crate::repo::StorageRepo;
use omniview_core::{
    relocate_uri_str, uri_matches_target, AppError, CanvasAttachmentDto, CanvasBlockDto,
    CanvasEdgeDto, CanvasViewport, NotePageSnapshot, NotePageSummary, NoteSectionSummary,
    NotebookSummary, NotesAttachmentMode, NotesSavePagePatchArgs, NotesStoragePort,
    NotesTreeSnapshot,
};
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use std::collections::{BTreeSet, HashMap};

fn db_err(label: &str, err: rusqlite::Error) -> AppError {
    AppError::internal(format!("{label}: {err}"))
}

fn primary_ref_id(block_id: &str) -> String {
    format!("ref:{block_id}")
}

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

    fn load_page(&self, page_id: &str, device_id: &str) -> Result<NotePageSnapshot, AppError> {
        let conn = self.lock_reader();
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
                let (block_id, ref_tuple) = row.map_err(|e| db_err("read page block ref", e))?;
                ref_map.insert(block_id, ref_tuple);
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
                        &b.fallback_text,
                        b.schema_version,
                        device_id,
                        hlc_ts,
                        now_ms,
                    ],
                )
                .map_err(|e| db_err("upsert canvas_block", e))?;
            if affected == 0 {
                return Err(AppError::internal("note_block_page_mismatch"));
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
                    "UPDATE canvas_blocks SET deleted_at_hlc = ?3, hlc_ts = ?3, updated_at = ?4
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
            .prepare(
                "SELECT id, blake3_hash, mime, size_bytes, storage_mode, local_uri, ref_count
                 FROM canvas_attachments
                 WHERE storage_mode = 'managed'
                   AND deleted_at_hlc IS NULL
                   AND ref_count > 0",
            )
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
            .prepare(
                "SELECT id, blake3_hash, mime, size_bytes, storage_mode, local_uri, ref_count
                 FROM canvas_attachments
                 WHERE storage_mode = 'managed'
                   AND (ref_count <= 0 OR deleted_at_hlc IS NOT NULL)",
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
                       AND r.source_uri IS NOT NULL",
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
                source_view_id: None,
            },
            "dev-1",
            "0007:0:dev-1",
            7,
        )
        .unwrap();
        assert!(repo.list_orphan_managed_attachments().unwrap().is_empty());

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
}
