use crate::db::{open_and_migrate, open_readonly};
pub use omniview_core::{
    AnchorCoordinate, AppError, BookmarkRecord, OpenedFileRecord, PreferenceScope, ReadingOrder,
    RecentFileSummary, ResourceUri, StoragePort,
};
use omniview_core::{BookmarkIntent, BookmarkOutcome, HistoryChange, ReplacedContent};
use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

pub const DEFAULT_READER_POOL_SIZE: usize = 2;
/// Bounds enforced at the storage boundary regardless of caller.
pub const MAX_RECENT_LIMIT: usize = 200;
pub const MAX_BOOKMARKS_PER_FILE: usize = 5_000;
pub const MAX_BOOKMARK_TITLE_CHARS: usize = 512;
pub const MAX_PREFERENCE_VALUE_BYTES: usize = 64 * 1024;
pub const MAX_VIEW_STATE_BYTES: usize = 64 * 1024;
const ORPHAN_IDENTITY_MIN_AGE_SECS: i64 = 30 * 24 * 60 * 60;
const ORPHAN_CLEANUP_BATCH: i64 = 500;

fn invalid_input(reason: &'static str) -> AppError {
    AppError::internal(reason)
}

fn validate_id(value: &str, reason: &'static str) -> Result<(), AppError> {
    if value.is_empty()
        || value.len() > 256
        || value.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(invalid_input(reason));
    }
    Ok(())
}

fn validate_preference_key(key: &str) -> Result<(), AppError> {
    let valid = !key.is_empty()
        && key.len() <= 128
        && key.bytes().next().is_some_and(|b| b.is_ascii_lowercase())
        && key.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'.' | b'-')
        });
    if valid {
        Ok(())
    } else {
        Err(invalid_input("invalid_preference_key"))
    }
}

fn validate_bookmark_title(title: &str) -> Result<(), AppError> {
    if title.chars().count() > MAX_BOOKMARK_TITLE_CHARS
        || title.chars().any(|c| c.is_control() && c != '\t')
    {
        return Err(invalid_input("invalid_bookmark_title"));
    }
    Ok(())
}

fn validate_zoom(zoom_scale: f64) -> Result<(), AppError> {
    if !zoom_scale.is_finite() || !(0.01..=100.0).contains(&zoom_scale) {
        return Err(invalid_input("invalid_zoom_scale"));
    }
    Ok(())
}

/// SQLite storage adapter using WAL single-writer + bounded read-only reader pool.
pub struct StorageRepo {
    writer: Mutex<Connection>,
    readers: Vec<Mutex<Connection>>,
    next_reader: AtomicUsize,
}

impl StorageRepo {
    pub fn open(db_path: &Path) -> Result<Self, AppError> {
        Self::open_with_readers(db_path, DEFAULT_READER_POOL_SIZE)
    }

    pub fn open_with_readers(db_path: &Path, reader_count: usize) -> Result<Self, AppError> {
        let writer = open_and_migrate(db_path)?;
        let count = reader_count.max(1);
        let mut readers = Vec::with_capacity(count);
        for _ in 0..count {
            readers.push(Mutex::new(open_readonly(db_path)?));
        }
        let repo = Self {
            writer: Mutex::new(writer),
            readers,
            next_reader: AtomicUsize::new(0),
        };
        // Bounded best-effort cleanup of orphan identity rows; failure must not
        // prevent opening the database.
        let _ = repo.cleanup_orphan_identities(now_epoch_secs());
        let _ = forget_unlisted_names(&repo.lock_writer(), None);
        Ok(repo)
    }

    pub fn reader_pool_size(&self) -> usize {
        self.readers.len()
    }

    pub(crate) fn lock_writer(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.writer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn lock_reader(&self) -> std::sync::MutexGuard<'_, Connection> {
        let idx = self.next_reader.fetch_add(1, Ordering::Relaxed) % self.readers.len();
        self.readers[idx]
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Upserts global file identity without storing OS paths in `files`.
    /// Existing path bindings are reused only if `fast_fingerprint`, `file_size`, and any known
    /// `canonical_key` still match; unbound opens only merge by exact `full_blake3_hex`, never by `fast_fingerprint`.
    #[allow(clippy::too_many_arguments)]
    pub fn upsert_opened_file(
        &self,
        device_id: &str,
        uri: &ResourceUri,
        fast_fingerprint: &str,
        full_blake3_hex: Option<&str>,
        file_size: Option<u64>,
        mime_or_ext: &str,
        display_name: &str,
        hlc_ts: &str,
    ) -> Result<OpenedFileRecord, AppError> {
        self.upsert_with_history(
            device_id,
            true,
            uri,
            fast_fingerprint,
            full_blake3_hex,
            &|_| None,
            file_size,
            mime_or_ext,
            display_name,
            hlc_ts,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn upsert_with_history(
        &self,
        device_id: &str,
        allow_binding: bool,
        uri: &ResourceUri,
        fast_fingerprint: &str,
        full_blake3_hex: Option<&str>,
        prefix_hash: &dyn Fn(u64) -> Option<String>,
        file_size: Option<u64>,
        mime_or_ext: &str,
        display_name: &str,
        hlc_ts: &str,
    ) -> Result<OpenedFileRecord, AppError> {
        let now = now_epoch_secs();
        let canonical_opt = full_blake3_hex.map(|h| format!("blake3:{h}"));
        let mut conn = self.lock_writer();
        let tx = conn.transaction().map_err(db_err)?;

        let record = allow_binding && history_enabled(&tx, device_id, "record_recent_files")?;
        let display_name = if record { display_name } else { "" };
        struct BoundFileRow {
            id: String,
            fast_fingerprint: Option<String>,
            file_size: Option<i64>,
            canonical_key: Option<String>,
            blake3_hash: Option<String>,
        }

        // 1. Check whether this device's local URI is still bound to the exact same file.
        let existing: Option<BoundFileRow> = tx
            .query_row(
                "SELECT f.id, f.fast_fingerprint, f.file_size, f.canonical_key, f.blake3_hash
                 FROM device_file_bindings b
                 JOIN files f ON f.id = b.file_id
                 WHERE ?3 AND b.device_id = ?1 AND b.local_uri = ?2 AND f.deleted_at_hlc IS NULL
                 LIMIT 1;",
                params![device_id, uri.as_str(), record],
                |row| {
                    Ok(BoundFileRow {
                        id: row.get(0)?,
                        fast_fingerprint: row.get(1)?,
                        file_size: row.get(2)?,
                        canonical_key: row.get(3)?,
                        blake3_hash: row.get(4)?,
                    })
                },
            )
            .optional()
            .map_err(db_err)?;

        let mut detached: Option<(String, Option<ReplacedContent>)> = None;
        let matched_bound = match existing {
            Some(bound) => {
                let fp_matches = bound.fast_fingerprint.as_deref() == Some(fast_fingerprint);
                // Unknown size on either side is not evidence of replacement:
                // only a known-vs-known mismatch detaches the binding.
                let size_matches = match (bound.file_size, file_size) {
                    (Some(a), Some(b)) => a == b as i64,
                    _ => true,
                };
                let canonical_matches = match (&bound.canonical_key, &canonical_opt) {
                    (Some(old_ck), Some(new_ck)) => old_ck == new_ck,
                    _ => true,
                };
                if fp_matches && size_matches && canonical_matches {
                    Some((bound.id, bound.canonical_key))
                } else {
                    // File at this local URI was replaced or modified: detach stale binding
                    // while keeping the old `files` row intact for any moved copy.
                    tx.execute(
                        "DELETE FROM device_file_bindings WHERE device_id = ?1 AND local_uri = ?2;",
                        params![device_id, uri.as_str()],
                    )
                    .map_err(db_err)?;
                    forget_unlisted_names(&tx, Some(&bound.id))?;
                    let content = bound
                        .file_size
                        .and_then(|size| u64::try_from(size).ok())
                        .zip(bound.blake3_hash)
                        .map(|(size_bytes, blake3_hex)| ReplacedContent {
                            size_bytes,
                            blake3_hex,
                        });
                    detached = Some((bound.id, content));
                    None
                }
            }
            None => None,
        };

        let (file_id, canonical_key) = match matched_bound {
            Some((bound_id, None)) if full_blake3_hex.is_some() => {
                let hex = full_blake3_hex.expect("checked is_some");
                let (effective_id, canonical) =
                    apply_full_hash_in_tx(&tx, &bound_id, hex, hlc_ts, now)?;
                tx.execute(
                    "UPDATE files
                     SET fast_fingerprint = ?2,
                         file_size = COALESCE(?3, file_size),
                         mime_or_ext = ?4,
                         display_name = ?5,
                         hlc_ts = ?6,
                         updated_at = ?7
                     WHERE id = ?1;",
                    params![
                        effective_id,
                        fast_fingerprint,
                        file_size.map(|s| s as i64),
                        mime_or_ext,
                        display_name,
                        hlc_ts,
                        now
                    ],
                )
                .map_err(db_err)?;
                (effective_id, Some(canonical))
            }
            Some((bound_id, bound_canonical)) => {
                tx.execute(
                    "UPDATE files
                     SET mime_or_ext = ?2,
                         display_name = ?3,
                         hlc_ts = ?4,
                         updated_at = ?5
                     WHERE id = ?1;",
                    params![bound_id, mime_or_ext, display_name, hlc_ts, now],
                )
                .map_err(db_err)?;
                (bound_id, bound_canonical)
            }
            None => {
                if let (Some(hex), Some(canonical)) = (full_blake3_hex, canonical_opt.as_ref()) {
                    let by_canonical: Option<String> = tx
                        .query_row(
                            "SELECT id FROM files
                             WHERE canonical_key = ?1 AND deleted_at_hlc IS NULL
                             LIMIT 1;",
                            params![canonical],
                            |row| row.get(0),
                        )
                        .optional()
                        .map_err(db_err)?;

                    match by_canonical {
                        Some(existing_id) if !record => (existing_id, Some(canonical.clone())),
                        Some(existing_id) => {
                            tx.execute(
                                "UPDATE files
                                 SET fast_fingerprint = ?2,
                                     file_size = COALESCE(?3, file_size),
                                     mime_or_ext = ?4,
                                     display_name = ?5,
                                     hlc_ts = ?6,
                                     updated_at = ?7
                                 WHERE id = ?1;",
                                params![
                                    existing_id,
                                    fast_fingerprint,
                                    file_size.map(|s| s as i64),
                                    mime_or_ext,
                                    display_name,
                                    hlc_ts,
                                    now
                                ],
                            )
                            .map_err(db_err)?;
                            (existing_id, Some(canonical.clone()))
                        }
                        None => {
                            let new_id = Uuid::now_v7().to_string();
                            tx.execute(
                                "INSERT INTO files (
                                    id, fast_fingerprint, canonical_key, blake3_hash, file_size,
                                    mime_or_ext, display_name, hlc_ts, deleted_at_hlc, created_at, updated_at
                                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, ?9, ?9);",
                                params![
                                    new_id,
                                    fast_fingerprint,
                                    canonical,
                                    hex,
                                    file_size.map(|s| s as i64),
                                    mime_or_ext,
                                    display_name,
                                    hlc_ts,
                                    now
                                ],
                            )
                            .map_err(db_err)?;
                            (new_id, Some(canonical.clone()))
                        }
                    }
                } else {
                    // Large file without full BLAKE3 yet: never merge on fast_fingerprint alone.
                    let new_id = Uuid::now_v7().to_string();
                    tx.execute(
                        "INSERT INTO files (
                            id, fast_fingerprint, canonical_key, blake3_hash, file_size,
                            mime_or_ext, display_name, hlc_ts, deleted_at_hlc, created_at, updated_at
                        ) VALUES (?1, ?2, NULL, NULL, ?3, ?4, ?5, ?6, NULL, ?7, ?7);",
                        params![
                            new_id,
                            fast_fingerprint,
                            file_size.map(|s| s as i64),
                            mime_or_ext,
                            display_name,
                            hlc_ts,
                            now
                        ],
                    )
                    .map_err(db_err)?;
                    (new_id, None)
                }
            }
        };

        if record {
            bind_recent(&tx, device_id, &file_id, uri, now)?;
        }
        let mut replaced = None;
        if let Some((old_id, content)) = detached {
            let carried = carry_to_new_content(&tx, device_id, &old_id, &file_id, hlc_ts)?;
            // Only content that got longer can be a continuation of the old one.
            if let Some(old) =
                content.filter(|old| carried && file_size.is_some_and(|size| size > old.size_bytes))
            {
                if full_blake3_hex.is_none() {
                    replaced = Some(old);
                } else if prefix_hash(old.size_bytes).as_ref() == Some(&old.blake3_hex) {
                    accept_appended(&tx, &file_id, old.size_bytes, hlc_ts)?;
                }
            }
        }

        // LOG-48: the append proof belongs to this provisional content identity,
        // not to the open that first carried the bookmarks. Reopening the same
        // content before its background hash lands must hand the proof out
        // again, or the newer session settles the hash with nothing to lift.
        if replaced.is_none() && full_blake3_hex.is_none() && canonical_key.is_none() {
            if let Some(size) = file_size {
                replaced = pending_append_proof(&tx, &file_id, size)?;
            }
        }

        let reading_row: Option<(String, f64, Option<String>)> = tx
            .query_row(
                "SELECT anchor_json, zoom_scale, view_state_json
                 FROM reading_states
                 WHERE file_id = ?1
                 ORDER BY (device_id = ?2) DESC, last_opened_at DESC, device_id
                 LIMIT 1;",
                params![file_id, device_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(db_err)?;

        tx.commit().map_err(db_err)?;

        let (last_anchor, zoom_scale, view_state) = match reading_row {
            Some((json_str, scale, view_state_raw)) => {
                let parsed = if json_str.trim().is_empty() {
                    None
                } else {
                    serde_json::from_str::<AnchorCoordinate>(&json_str).ok()
                };
                let parsed_view = view_state_raw
                    .filter(|raw| !raw.trim().is_empty())
                    .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok());
                (parsed, scale, parsed_view)
            }
            None => (None, 1.0, None),
        };

        Ok(OpenedFileRecord {
            file_id,
            canonical_key,
            last_anchor,
            zoom_scale,
            view_state,
            replaced,
        })
    }

    /// Updates `canonical_key`/`blake3_hash` for `file_id`, safely merging duplicate file identities
    /// inside a transaction when another active `files` row already owns the same `canonical_key`.
    /// Returns `(effective_file_id, canonical_key)`.
    pub fn update_full_hash(
        &self,
        file_id: &str,
        blake3_hex: &str,
        hlc_ts: &str,
    ) -> Result<(String, String), AppError> {
        let now = now_epoch_secs();
        let mut conn = self.lock_writer();
        let tx = conn.transaction().map_err(db_err)?;
        let res = apply_full_hash_in_tx(&tx, file_id, blake3_hex, hlc_ts, now)?;
        tx.commit().map_err(db_err)?;
        Ok(res)
    }

    /// Reconciles a background full-BLAKE3 result for an opened session.
    /// If `file_id` has no `canonical_key` yet, applies/merges it normally; if `file_id` already
    /// owns a *different* `canonical_key` (e.g. middle bytes of a large file at the same path
    /// changed while head/tail stayed identical), detaches `(device_id, uri)` into a distinct
    /// identity. The old identity keeps its records; the new one gets them for review (ADR-022).
    #[allow(clippy::too_many_arguments)]
    pub fn reconcile_opened_file_hash(
        &self,
        device_id: &str,
        uri: &ResourceUri,
        file_id: &str,
        fast_fingerprint: &str,
        file_size: Option<u64>,
        mime_or_ext: &str,
        display_name: &str,
        blake3_hex: &str,
        hlc_ts: &str,
    ) -> Result<(String, String), AppError> {
        self.reconcile_with_history(
            device_id,
            true,
            uri,
            file_id,
            fast_fingerprint,
            file_size,
            mime_or_ext,
            display_name,
            blake3_hex,
            None,
            hlc_ts,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn reconcile_with_history(
        &self,
        device_id: &str,
        owns_binding: bool,
        uri: &ResourceUri,
        file_id: &str,
        fast_fingerprint: &str,
        file_size: Option<u64>,
        mime_or_ext: &str,
        display_name: &str,
        blake3_hex: &str,
        appended_after: Option<u64>,
        hlc_ts: &str,
    ) -> Result<(String, String), AppError> {
        let canonical = format!("blake3:{blake3_hex}");
        let now = now_epoch_secs();
        let mut conn = self.lock_writer();
        let tx = conn.transaction().map_err(db_err)?;

        let binding: Option<String> = tx
            .query_row(
                "SELECT local_uri FROM device_file_bindings WHERE device_id = ?1 AND file_id = ?2",
                params![device_id, file_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_err)?;
        let can_move = owns_binding
            && binding.as_deref() == Some(uri.as_str())
            && history_enabled(&tx, device_id, "record_recent_files")?;
        let current_canonical: Option<Option<String>> = tx
            .query_row(
                "SELECT canonical_key FROM files WHERE id = ?1 LIMIT 1;",
                params![file_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_err)?;

        // Before a merge: bookmarks the known content already has are not covered by this proof.
        if let Some(size) = appended_after {
            accept_appended(&tx, file_id, size, hlc_ts)?;
        }
        let effective = match current_canonical {
            // A newer open now owns this provisional row. Only its hash may reparent it.
            Some(None) if binding.is_some() && !can_move => {
                return Err(invalid_input("stale_binding"))
            }
            Some(None) => apply_full_hash_in_tx(&tx, file_id, blake3_hex, hlc_ts, now)?,
            Some(Some(existing_ck)) if existing_ck == canonical => (file_id.to_string(), canonical),
            _ => {
                // Content at this path changed relative to the bound `file_id`: detach only this
                // device's local URI binding from `file_id` and resolve/create the true content row.
                if can_move {
                    tx.execute(
                        "DELETE FROM device_file_bindings
                         WHERE device_id = ?1 AND file_id = ?2 AND local_uri = ?3;",
                        params![device_id, file_id, uri.as_str()],
                    )
                    .map_err(db_err)?;
                    forget_unlisted_names(&tx, Some(file_id))?;
                }
                let display_name = if can_move { display_name } else { "" };

                let existing_owner: Option<String> = tx
                    .query_row(
                        "SELECT id FROM files WHERE canonical_key = ?1 LIMIT 1;",
                        params![canonical],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(db_err)?;

                let new_effective_id = match existing_owner {
                    Some(owner_id) if !can_move => owner_id,
                    Some(owner_id) => {
                        tx.execute(
                            "UPDATE files
                             SET fast_fingerprint = ?2,
                                 blake3_hash = ?3,
                                 file_size = COALESCE(?4, file_size),
                                 mime_or_ext = ?5,
                                 display_name = ?6,
                                 deleted_at_hlc = NULL,
                                 hlc_ts = ?7,
                                 updated_at = ?8
                             WHERE id = ?1;",
                            params![
                                owner_id,
                                fast_fingerprint,
                                blake3_hex,
                                file_size.map(|s| s as i64),
                                mime_or_ext,
                                display_name,
                                hlc_ts,
                                now
                            ],
                        )
                        .map_err(db_err)?;
                        owner_id
                    }
                    None => {
                        let new_id = Uuid::now_v7().to_string();
                        tx.execute(
                            "INSERT INTO files (
                                id, fast_fingerprint, canonical_key, blake3_hash, file_size,
                                mime_or_ext, display_name, hlc_ts, deleted_at_hlc, created_at, updated_at
                            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, ?9, ?9);",
                            params![
                                new_id,
                                fast_fingerprint,
                                canonical,
                                blake3_hex,
                                file_size.map(|s| s as i64),
                                mime_or_ext,
                                display_name,
                                hlc_ts,
                                now
                            ],
                        )
                        .map_err(db_err)?;
                        new_id
                    }
                };

                if can_move {
                    bind_recent(&tx, device_id, &new_effective_id, uri, now)?;
                    carry_to_new_content(&tx, device_id, file_id, &new_effective_id, hlc_ts)?;
                }

                (new_effective_id, canonical)
            }
        };

        tx.commit().map_err(db_err)?;
        Ok(effective)
    }

    pub fn begin_reading_epoch(&self, device_id: &str) -> Result<u64, AppError> {
        validate_id(device_id, "invalid_device_id")?;
        self.lock_writer()
            .query_row(
                "INSERT INTO reading_epochs(device_id, write_epoch) VALUES (?1, 1)
                 ON CONFLICT(device_id) DO UPDATE SET write_epoch = write_epoch + 1
                 RETURNING write_epoch;",
                [device_id],
                |row| row.get(0),
            )
            .map_err(db_err)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn save_reading_state(
        &self,
        file_id: &str,
        device_id: &str,
        order: ReadingOrder,
        anchor: Option<&AnchorCoordinate>,
        zoom_scale: f64,
        view_state: Option<&serde_json::Value>,
        hlc_ts: &str,
    ) -> Result<Option<String>, AppError> {
        order.validate()?;
        validate_id(file_id, "invalid_file_id")?;
        validate_id(device_id, "invalid_device_id")?;
        validate_zoom(zoom_scale)?;
        if let Some(a) = anchor {
            a.validate()?;
        }
        let anchor_json = match anchor {
            Some(a) => {
                serde_json::to_string(a).map_err(|e| AppError::internal(format!("json: {e}")))?
            }
            None => String::new(),
        };
        let view_state_json = match view_state {
            Some(v) => {
                let encoded = serde_json::to_string(v)
                    .map_err(|e| AppError::internal(format!("view_state json: {e}")))?;
                if encoded.len() > MAX_VIEW_STATE_BYTES {
                    return Err(invalid_input("view_state_too_large"));
                }
                Some(encoded)
            }
            None => None,
        };
        let now = now_epoch_secs();
        let mut conn = self.lock_writer();
        let tx = conn.transaction().map_err(db_err)?;
        // Resolve merged-away tombstones to the surviving identity; never
        // write reading state onto a tombstone row itself.
        let effective_file_id = resolve_live_file_id(&tx, file_id)?
            .ok_or_else(|| invalid_input("identity_not_live"))?;
        let epoch: Option<u64> = tx
            .query_row(
                "SELECT write_epoch FROM reading_epochs WHERE device_id = ?1",
                [device_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_err)?;
        match epoch {
            Some(value) if value > order.write_epoch => return Ok(None),
            Some(value) if value == order.write_epoch => {}
            _ => return Err(invalid_input("unallocated_reading_epoch")),
        }
        // The V004 trigger applies the same comparison when a merge moves this row.
        let changed = tx.execute(
            "INSERT INTO reading_states (
                file_id, device_id, anchor_json, zoom_scale, view_state_json, hlc_ts, last_opened_at,
                write_epoch, action_seq
             )
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(file_id, device_id) DO UPDATE SET
                 anchor_json = excluded.anchor_json,
                 zoom_scale = excluded.zoom_scale,
                 view_state_json = excluded.view_state_json,
                 hlc_ts = excluded.hlc_ts,
                 last_opened_at = excluded.last_opened_at,
                 write_epoch = excluded.write_epoch, action_seq = excluded.action_seq;",
            params![
                effective_file_id,
                device_id,
                anchor_json,
                zoom_scale,
                view_state_json,
                hlc_ts,
                now,
                order.write_epoch,
                order.action_seq
            ],
        )
        .map_err(db_err)?;
        tx.commit().map_err(db_err)?;
        Ok((changed != 0).then_some(effective_file_id))
    }

    pub fn get_reading_state(
        &self,
        file_id: &str,
        device_id: &str,
    ) -> Result<Option<(AnchorCoordinate, f64)>, AppError> {
        let conn = self.lock_reader();
        let Some(effective_file_id) = resolve_live_file_id(&conn, file_id)? else {
            return Ok(None);
        };
        let row: Option<(String, f64)> = conn
            .query_row(
                "SELECT anchor_json, zoom_scale FROM reading_states WHERE file_id = ?1 AND device_id = ?2;",
                params![effective_file_id, device_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(db_err)?;
        match row {
            Some((json_str, scale)) => {
                if json_str.trim().is_empty() {
                    return Ok(None);
                }
                let anchor = serde_json::from_str(&json_str)
                    .map_err(|e| AppError::internal(format!("decode anchor: {e}")))?;
                Ok(Some((anchor, scale)))
            }
            None => Ok(None),
        }
    }

    pub fn get_reading_view_state(
        &self,
        file_id: &str,
        device_id: &str,
    ) -> Result<Option<serde_json::Value>, AppError> {
        let conn = self.lock_reader();
        let Some(effective_file_id) = resolve_live_file_id(&conn, file_id)? else {
            return Ok(None);
        };
        let raw: Option<Option<String>> = conn
            .query_row(
                "SELECT view_state_json FROM reading_states WHERE file_id = ?1 AND device_id = ?2;",
                params![effective_file_id, device_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(db_err)?;
        match raw.flatten() {
            Some(text) if !text.trim().is_empty() => {
                let parsed = serde_json::from_str(&text)
                    .map_err(|e| AppError::internal(format!("decode view_state: {e}")))?;
                Ok(Some(parsed))
            }
            _ => Ok(None),
        }
    }

    pub fn list_recent_files(
        &self,
        device_id: &str,
        limit: usize,
    ) -> Result<Vec<RecentFileSummary>, AppError> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let limit = limit.min(MAX_RECENT_LIMIT);
        let conn = self.lock_reader();
        let mut stmt = conn
            .prepare(
                "SELECT f.id, f.display_name, b.local_uri, f.mime_or_ext, f.file_size,
                        MAX(b.last_seen_at, COALESCE(r.last_opened_at, 0)) AS opened_at
                 FROM device_file_bindings b
                 JOIN files f ON f.id = b.file_id
                 LEFT JOIN reading_states r ON r.file_id = f.id AND r.device_id = b.device_id
                 WHERE b.device_id = ?1 AND f.deleted_at_hlc IS NULL
                 ORDER BY opened_at DESC
                 LIMIT ?2;",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![device_id, limit as i64], |row| {
                let sz: Option<i64> = row.get(4)?;
                Ok(RecentFileSummary {
                    file_id: row.get(0)?,
                    display_name: row.get(1)?,
                    local_uri: row.get(2)?,
                    mime_or_ext: row.get(3)?,
                    file_size: sz.map(|v| v.max(0) as u64),
                    last_opened_at: row.get(5)?,
                })
            })
            .map_err(db_err)?;

        let mut out = Vec::new();
        for item in rows {
            out.push(item.map_err(db_err)?);
        }
        Ok(out)
    }

    pub fn remove_recent_file(&self, device_id: &str, uri: &str) -> Result<(), AppError> {
        self.forget_recent(
            "DELETE FROM device_file_bindings WHERE device_id = ?1 AND local_uri = ?2;",
            params![device_id, uri],
        )
    }

    pub fn clear_recent_files(&self, device_id: &str) -> Result<(), AppError> {
        self.forget_recent(
            "DELETE FROM device_file_bindings WHERE device_id = ?1;",
            params![device_id],
        )
    }

    fn forget_recent(&self, delete: &str, args: &[&dyn rusqlite::ToSql]) -> Result<(), AppError> {
        let mut conn = self.lock_writer();
        let tx = conn.transaction().map_err(db_err)?;
        tx.execute(delete, args).map_err(db_err)?;
        forget_unlisted_names(&tx, None)?;
        tx.commit().map_err(db_err)
    }

    pub fn list_bookmarks(&self, file_id: &str) -> Result<Vec<BookmarkRecord>, AppError> {
        let conn = self.lock_reader();
        let effective = resolve_live_file_id(&conn, file_id)?;
        let Some(effective_file_id) = effective else {
            return Ok(Vec::new());
        };
        let file_id = effective_file_id.as_str();
        let mut stmt = conn
            .prepare(
                "SELECT id, file_id, device_id, title, anchor_json, hlc_ts, created_at, needs_review <> 0
                 FROM bookmarks
                 WHERE file_id = ?1 AND deleted_at_hlc IS NULL
                 ORDER BY created_at ASC, id ASC
                 LIMIT ?2;",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![file_id, MAX_BOOKMARKS_PER_FILE as i64], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, i64>(6)?,
                    row.get::<_, bool>(7)?,
                ))
            })
            .map_err(db_err)?;

        let mut out = Vec::new();
        for item in rows {
            let (id, row_file_id, device_id, title, anchor_json, hlc_ts, created_at, needs_review) =
                item.map_err(db_err)?;
            let anchor: AnchorCoordinate = serde_json::from_str(&anchor_json)
                .map_err(|e| AppError::internal(format!("decode bookmark anchor: {e}")))?;
            out.push(BookmarkRecord {
                id,
                file_id: row_file_id,
                device_id,
                title,
                anchor,
                hlc_ts,
                created_at,
                needs_review,
            });
        }
        Ok(out)
    }

    pub fn upsert_bookmark(
        &self,
        file_id: &str,
        device_id: &str,
        bookmark_id: Option<&str>,
        title: &str,
        anchor: &AnchorCoordinate,
        hlc_ts: &str,
    ) -> Result<BookmarkRecord, AppError> {
        validate_id(file_id, "invalid_file_id")?;
        validate_id(device_id, "invalid_device_id")?;
        validate_bookmark_title(title)?;
        anchor.validate()?;
        if let Some(bid) = bookmark_id {
            validate_id(bid, "invalid_bookmark_id")?;
        }
        let anchor_json =
            serde_json::to_string(anchor).map_err(|e| AppError::internal(format!("json: {e}")))?;
        let mut conn = self.lock_writer();
        let tx = conn.transaction().map_err(db_err)?;

        // Resolve merged-away tombstones to the surviving identity; never
        // attach bookmarks to a tombstone row itself.
        let effective_file_id = resolve_live_file_id(&tx, file_id)?
            .ok_or_else(|| invalid_input("identity_not_live"))?;
        let file_id = effective_file_id.as_str();

        // Explicit-ID ownership: an ID that already exists must belong to this
        // file and be live. Foreign or soft-deleted IDs are rejected instead
        // of being silently rebound/resurrected onto this file.
        let existing_by_id: Option<(String, i64)> = if let Some(bid) = bookmark_id {
            let owner: Option<(String, Option<String>, i64)> = tx
                .query_row(
                    "SELECT file_id, deleted_at_hlc, created_at FROM bookmarks
                     WHERE id = ?1 LIMIT 1;",
                    params![bid],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()
                .map_err(db_err)?;
            match owner {
                Some((owner_file, None, created_at)) if owner_file == file_id => {
                    Some((bid.to_string(), created_at))
                }
                Some(_) => return Err(invalid_input("bookmark_id_conflict")),
                None => None,
            }
        } else {
            None
        };

        let existing_match = match existing_by_id {
            Some(found) => Some(found),
            None => Self::match_anchor(&tx, file_id, anchor, &anchor_json)?,
        };
        let record = Self::write_bookmark(
            &tx,
            file_id,
            device_id,
            bookmark_id,
            title,
            anchor,
            hlc_ts,
            &anchor_json,
            existing_match,
        )?;
        tx.commit().map_err(db_err)?;
        Ok(record)
    }

    fn match_anchor(
        tx: &Connection,
        file_id: &str,
        anchor: &AnchorCoordinate,
        anchor_json: &str,
    ) -> Result<Option<(String, i64)>, AppError> {
        // Dedup only on a complete anchor match. Same line_hint with a
        // different selection is a different bookmark. The exact-JSON query
        // uses the (file_id, deleted_at_hlc, ...) index; a bounded parsed
        // scan covers legacy JSON formatting differences.
        let exact: Option<(String, i64)> = tx
            .query_row(
                "SELECT id, created_at FROM bookmarks
                         WHERE file_id = ?1 AND deleted_at_hlc IS NULL AND anchor_json = ?2
                         ORDER BY created_at ASC, id ASC LIMIT 1;",
                params![file_id, anchor_json],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(db_err)?;
        Ok(match exact {
            Some(found) => Some(found),
            None => {
                let mut stmt = tx
                    .prepare(
                        "SELECT id, anchor_json, created_at
                                 FROM bookmarks
                                 WHERE file_id = ?1 AND deleted_at_hlc IS NULL
                                 ORDER BY created_at ASC, id ASC
                                 LIMIT ?2;",
                    )
                    .map_err(db_err)?;
                let rows = stmt
                    .query_map(params![file_id, MAX_BOOKMARKS_PER_FILE as i64], |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, i64>(2)?,
                        ))
                    })
                    .map_err(db_err)?;
                let mut matched = None;
                for item in rows {
                    let (id, existing_json, created_at) = item.map_err(db_err)?;
                    if let Ok(existing_anchor) =
                        serde_json::from_str::<AnchorCoordinate>(&existing_json)
                    {
                        if existing_anchor == *anchor {
                            matched = Some((id, created_at));
                            break;
                        }
                    }
                }
                matched
            }
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn write_bookmark(
        tx: &rusqlite::Transaction<'_>,
        file_id: &str,
        device_id: &str,
        bookmark_id: Option<&str>,
        title: &str,
        anchor: &AnchorCoordinate,
        hlc_ts: &str,
        anchor_json: &str,
        existing_match: Option<(String, i64)>,
    ) -> Result<BookmarkRecord, AppError> {
        let record = match existing_match {
            Some((id, created_at)) => {
                // Editing a note is not a confirmation: needs_review stays as it is.
                let needs_review: bool = tx
                    .query_row(
                        "UPDATE bookmarks
                         SET device_id = ?2, title = ?3, anchor_json = ?4, hlc_ts = ?5
                         WHERE id = ?1 AND file_id = ?6 AND deleted_at_hlc IS NULL
                         RETURNING needs_review <> 0;",
                        params![id, device_id, title, anchor_json, hlc_ts, file_id],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(db_err)?
                    .ok_or_else(|| invalid_input("bookmark_id_conflict"))?;
                BookmarkRecord {
                    id,
                    file_id: file_id.to_string(),
                    device_id: device_id.to_string(),
                    title: title.to_string(),
                    anchor: anchor.clone(),
                    hlc_ts: hlc_ts.to_string(),
                    created_at,
                    needs_review,
                }
            }
            None => {
                // Enforce the per-file bound on live bookmarks.
                let live_count: i64 = tx
                    .query_row(
                        "SELECT COUNT(*) FROM bookmarks
                         WHERE file_id = ?1 AND deleted_at_hlc IS NULL;",
                        params![file_id],
                        |row| row.get(0),
                    )
                    .map_err(db_err)?;
                if live_count >= MAX_BOOKMARKS_PER_FILE as i64 {
                    return Err(invalid_input("bookmark_limit_reached"));
                }
                let id = bookmark_id
                    .map(str::to_string)
                    .unwrap_or_else(|| Uuid::now_v7().to_string());
                let created_at = now_epoch_secs();
                // Plain INSERT: ownership was checked above, so a conflict
                // here is an error, never a silent rebind/resurrect.
                tx.execute(
                    "INSERT INTO bookmarks (
                        id, file_id, device_id, title, anchor_json, hlc_ts, deleted_at_hlc, created_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7);",
                    params![id, file_id, device_id, title, anchor_json, hlc_ts, created_at],
                )
                .map_err(db_err)?;
                BookmarkRecord {
                    id,
                    file_id: file_id.to_string(),
                    device_id: device_id.to_string(),
                    title: title.to_string(),
                    anchor: anchor.clone(),
                    hlc_ts: hlc_ts.to_string(),
                    created_at,
                    needs_review: false,
                }
            }
        };

        Ok(record)
    }

    pub fn soft_delete_bookmark(
        &self,
        file_id: &str,
        bookmark_id: &str,
        hlc_ts: &str,
    ) -> Result<bool, AppError> {
        let conn = self.lock_writer();
        let Some(effective_file_id) = resolve_live_file_id(&conn, file_id)? else {
            return Ok(false);
        };
        let affected = conn
            .execute(
                "UPDATE bookmarks
                 SET hlc_ts = ?3, deleted_at_hlc = ?3
                 WHERE id = ?1 AND file_id = ?2 AND deleted_at_hlc IS NULL;",
                params![bookmark_id, effective_file_id, hlc_ts],
            )
            .map_err(db_err)?;
        Ok(affected > 0)
    }

    pub fn soft_delete_all_bookmarks(
        &self,
        file_id: &str,
        hlc_ts: &str,
    ) -> Result<usize, AppError> {
        let conn = self.lock_writer();
        let Some(effective_file_id) = resolve_live_file_id(&conn, file_id)? else {
            return Ok(0);
        };
        let affected = conn
            .execute(
                "UPDATE bookmarks
                 SET hlc_ts = ?2, deleted_at_hlc = ?2
                 WHERE file_id = ?1 AND deleted_at_hlc IS NULL;",
                params![effective_file_id, hlc_ts],
            )
            .map_err(db_err)?;
        Ok(affected)
    }

    pub fn set_preference(
        &self,
        key: &str,
        scope: PreferenceScope,
        device_id: &str,
        value: &serde_json::Value,
        hlc_ts: &str,
    ) -> Result<(), AppError> {
        if matches!(
            key,
            "record_recent_files" | "restore_session" | "workspace_session"
        ) {
            return Err(invalid_input("history_command_required"));
        }
        validate_preference_key(key)?;
        validate_id(device_id, "invalid_device_id")?;
        write_preference(&self.lock_writer(), key, scope, device_id, value, hlc_ts)
    }

    /// Reads a preference for `device_id`: a device-local value for this
    /// device wins; otherwise the newest global-sync value (any device) is
    /// returned. Other devices' device-local values are never visible.
    pub fn get_preference(
        &self,
        key: &str,
        device_id: &str,
    ) -> Result<Option<(String, serde_json::Value)>, AppError> {
        validate_preference_key(key)?;
        let conn = self.lock_reader();
        read_preference(&conn, key, device_id)
    }
}

fn bind_recent(
    tx: &rusqlite::Transaction<'_>,
    device_id: &str,
    file_id: &str,
    uri: &ResourceUri,
    now: i64,
) -> Result<(), AppError> {
    tx.execute(
        "INSERT INTO device_file_bindings (device_id, file_id, uri_scheme, local_uri, last_seen_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(device_id, file_id) DO UPDATE SET
             uri_scheme = excluded.uri_scheme,
             local_uri = excluded.local_uri,
             last_seen_at = excluded.last_seen_at;",
        params![device_id, file_id, uri.scheme(), uri.as_str(), now],
    )
    .map_err(db_err)?;
    Ok(())
}

/// A file name is private history: it stays only while the recent list shows the
/// file. Bookmarks and reading positions do not need it. `None` checks every file.
fn forget_unlisted_names(conn: &Connection, file_id: Option<&str>) -> Result<(), AppError> {
    conn.execute(
        "UPDATE files SET display_name = ''
         WHERE display_name <> '' AND (?1 IS NULL OR id = ?1)
           AND id NOT IN (SELECT file_id FROM device_file_bindings);",
        params![file_id],
    )
    .map_err(db_err)?;
    Ok(())
}

fn history_enabled(conn: &Connection, device_id: &str, key: &str) -> Result<bool, AppError> {
    Ok(match read_preference(conn, key, device_id)? {
        None => true,
        Some((_, serde_json::Value::Bool(value))) => value,
        Some((_, serde_json::Value::String(value))) => value == "true",
        _ => false,
    })
}

fn write_preference(
    conn: &Connection,
    key: &str,
    scope: PreferenceScope,
    device_id: &str,
    value: &serde_json::Value,
    hlc_ts: &str,
) -> Result<(), AppError> {
    let value_json =
        serde_json::to_string(value).map_err(|e| AppError::internal(format!("json: {e}")))?;
    if value_json.len() > MAX_PREFERENCE_VALUE_BYTES {
        return Err(invalid_input("preference_value_too_large"));
    }
    let now = now_epoch_secs();
    conn.execute(
        "INSERT INTO preferences (key, scope, device_id, value_json, hlc_ts, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(scope, device_id, key) DO UPDATE SET
                 value_json = excluded.value_json,
                 hlc_ts = excluded.hlc_ts,
                 updated_at = excluded.updated_at;",
        params![key, scope.as_str(), device_id, value_json, hlc_ts, now],
    )
    .map_err(db_err)?;
    Ok(())
}

fn read_preference(
    conn: &Connection,
    key: &str,
    device_id: &str,
) -> Result<Option<(String, serde_json::Value)>, AppError> {
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT scope, value_json FROM preferences
                 WHERE key = ?1
                   AND ((scope = 'device_local' AND device_id = ?2)
                        OR scope = 'global_sync')
                 ORDER BY CASE WHEN scope = 'device_local' THEN 0 ELSE 1 END,
                          hlc_ts DESC,
                          updated_at DESC
                 LIMIT 1;",
            params![key, device_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(db_err)?;
    match row {
        Some((scope, raw)) => {
            if raw.len() > MAX_PREFERENCE_VALUE_BYTES {
                return Err(invalid_input("preference_value_too_large"));
            }
            let val = serde_json::from_str(&raw)
                .map_err(|e| AppError::internal(format!("decode pref: {e}")))?;
            Ok(Some((scope, val)))
        }
        None => Ok(None),
    }
}

impl StorageRepo {
    /// Bounded cleanup of ephemeral local-only orphan placeholders: unhashed
    /// live rows (`deleted_at_hlc IS NULL`, no `canonical_key`, no `blake3_hash`)
    /// with no device binding, no bookmarks, no reading state, and no incoming
    /// `merged_into_file_id` pointers, older than 30 days. Tombstones and synced
    /// canonical identities are never physically deleted.
    pub fn cleanup_orphan_identities(&self, now_epoch_secs: i64) -> Result<usize, AppError> {
        let cutoff = now_epoch_secs.saturating_sub(ORPHAN_IDENTITY_MIN_AGE_SECS);
        let conn = self.lock_writer();
        let removed = conn
            .execute(
                "DELETE FROM files
                 WHERE id IN (
                     SELECT f.id FROM files f
                     WHERE f.updated_at < ?1
                       AND f.deleted_at_hlc IS NULL
                       AND f.canonical_key IS NULL
                       AND f.blake3_hash IS NULL
                       AND NOT EXISTS (SELECT 1 FROM files c WHERE c.merged_into_file_id = f.id)
                       AND NOT EXISTS (SELECT 1 FROM device_file_bindings b WHERE b.file_id = f.id)
                       AND NOT EXISTS (SELECT 1 FROM bookmarks bm WHERE bm.file_id = f.id)
                       AND NOT EXISTS (SELECT 1 FROM reading_states r WHERE r.file_id = f.id)
                       AND NOT EXISTS (SELECT 1 FROM canvas_block_refs cr WHERE cr.file_id = f.id)
                     ORDER BY f.updated_at ASC
                     LIMIT ?2
                 );",
                params![cutoff, ORPHAN_CLEANUP_BATCH],
            )
            .map_err(db_err)?;
        Ok(removed)
    }

    /// Relocates device-local URI bindings (single file or directory prefix) in one
    /// IMMEDIATE transaction, preserving `file_id`, bookmarks, and reading progress (ADR-023).
    pub fn relocate_device_bindings(
        &self,
        device_id: &str,
        from_uri: &ResourceUri,
        to_uri: &ResourceUri,
        is_dir: bool,
        hlc_ts: &str,
    ) -> Result<usize, AppError> {
        validate_id(device_id, "invalid_device_id")?;
        if from_uri == to_uri {
            return Ok(0);
        }
        let now = now_epoch_secs();
        let mut conn = self.lock_writer();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(db_err)?;

        let relocated = if !is_dir {
            let bound: Option<String> = tx
                .query_row(
                    "SELECT file_id FROM device_file_bindings WHERE device_id = ?1 AND local_uri = ?2 LIMIT 1;",
                    params![device_id, from_uri.as_str()],
                    |row| row.get(0),
                )
                .optional()
                .map_err(db_err)?;
            let Some(file_id) = bound else {
                return Ok(0);
            };
            let displaced: Option<String> = tx
                .query_row(
                    "SELECT file_id FROM device_file_bindings WHERE device_id = ?1 AND local_uri = ?2 AND file_id != ?3 LIMIT 1;",
                    params![device_id, to_uri.as_str(), file_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(db_err)?;
            if let Some(old_target_id) = displaced {
                tx.execute(
                    "DELETE FROM device_file_bindings WHERE device_id = ?1 AND file_id = ?2;",
                    params![device_id, old_target_id],
                )
                .map_err(db_err)?;
                forget_unlisted_names(&tx, Some(&old_target_id))?;
            }
            tx.execute(
                "UPDATE device_file_bindings
                 SET local_uri = ?1, uri_scheme = ?2, last_seen_at = ?3
                 WHERE device_id = ?4 AND file_id = ?5;",
                params![to_uri.as_str(), to_uri.scheme(), now, device_id, file_id],
            )
            .map_err(db_err)?;
            let new_name = omniview_core::error::display_name_for_uri(to_uri.as_str());
            tx.execute(
                "UPDATE files SET display_name = ?1, hlc_ts = ?2, updated_at = ?3 WHERE id = ?4;",
                params![new_name, hlc_ts, now, file_id],
            )
            .map_err(db_err)?;
            1usize
        } else {
            let from_prefix = if from_uri.as_str().ends_with('/') {
                from_uri.as_str().to_string()
            } else {
                format!("{}/", from_uri.as_str())
            };
            let to_prefix = if to_uri.as_str().ends_with('/') {
                to_uri.as_str().to_string()
            } else {
                format!("{}/", to_uri.as_str())
            };
            let rows: Vec<(String, String)> = {
                let mut stmt = tx
                    .prepare(
                        "SELECT file_id, local_uri FROM device_file_bindings WHERE device_id = ?1;",
                    )
                    .map_err(db_err)?;
                let iter = stmt
                    .query_map(params![device_id], |row| Ok((row.get(0)?, row.get(1)?)))
                    .map_err(db_err)?;
                let mut collected = Vec::new();
                for row in iter {
                    collected.push(row.map_err(db_err)?);
                }
                collected
            };
            // Filter in Rust with `relocate_uri_str` (case-insensitive on file: URIs, no LIKE bugs).
            let matches: Vec<(String, String)> = rows
                .into_iter()
                .filter_map(|(file_id, local_uri)| {
                    omniview_core::relocate_uri_str(&local_uri, &from_prefix, &to_prefix, true)
                        .map(|new_uri| (file_id, new_uri))
                })
                .collect();
            let count = matches.len();
            let to_scheme = to_uri.scheme();
            for (file_id, new_uri) in matches {
                let displaced: Option<String> = tx
                    .query_row(
                        "SELECT file_id FROM device_file_bindings WHERE device_id = ?1 AND local_uri = ?2 AND file_id != ?3 LIMIT 1;",
                        params![device_id, new_uri, file_id],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(db_err)?;
                if let Some(old_target_id) = displaced {
                    tx.execute(
                        "DELETE FROM device_file_bindings WHERE device_id = ?1 AND file_id = ?2;",
                        params![device_id, old_target_id],
                    )
                    .map_err(db_err)?;
                    forget_unlisted_names(&tx, Some(&old_target_id))?;
                }
                tx.execute(
                    "UPDATE device_file_bindings
                     SET local_uri = ?1, uri_scheme = ?2, last_seen_at = ?3
                     WHERE device_id = ?4 AND file_id = ?5;",
                    params![new_uri, to_scheme, now, device_id, file_id],
                )
                .map_err(db_err)?;
            }
            count
        };
        tx.commit().map_err(db_err)?;
        Ok(relocated)
    }

    /// Exposes FTS5 compilation check for Phase 3 readiness without creating Phase 3 tables in V001.
    pub fn check_fts5_compiled(&self) -> Result<bool, AppError> {
        let conn = self.lock_reader();
        let ok: i64 = conn
            .query_row(
                "SELECT sqlite_compileoption_used('ENABLE_FTS5');",
                [],
                |r| r.get(0),
            )
            .map_err(db_err)?;
        Ok(ok == 1)
    }

    /// Test-only escape hatch; never available in production builds.
    #[cfg(test)]
    pub fn raw_connection_execute_for_test(&self, sql: &str) -> Result<usize, rusqlite::Error> {
        let conn = self.lock_writer();
        conn.execute(sql, [])
    }
}

impl StoragePort for StorageRepo {
    fn apply_history_change(
        &self,
        device_id: &str,
        change: HistoryChange,
        hlc_ts: &str,
    ) -> Result<(), AppError> {
        validate_id(device_id, "invalid_device_id")?;
        let mut conn = self.lock_writer();
        let tx = conn.transaction().map_err(db_err)?;
        let put = |key, value| {
            write_preference(
                &tx,
                key,
                PreferenceScope::DeviceLocal,
                device_id,
                &value,
                hlc_ts,
            )
        };
        match change {
            HistoryChange::SetRecording { enabled } => put("record_recent_files", enabled.into())?,
            HistoryChange::SetRestore { enabled } => put("restore_session", enabled.into())?,
            HistoryChange::ClearAll => {}
        }
        if matches!(
            change,
            HistoryChange::ClearAll | HistoryChange::SetRecording { enabled: false }
        ) {
            tx.execute(
                "DELETE FROM device_file_bindings WHERE device_id = ?1",
                [device_id],
            )
            .map_err(db_err)?;
            forget_unlisted_names(&tx, None)?;
        }
        if matches!(
            change,
            HistoryChange::ClearAll | HistoryChange::SetRestore { enabled: false }
        ) {
            put(
                "workspace_session",
                serde_json::json!({"open_uris": [], "active_uri": null}),
            )?;
        }
        tx.commit().map_err(db_err)
    }

    fn save_workspace(
        &self,
        device_id: &str,
        snapshot: &serde_json::Value,
        hlc_ts: &str,
    ) -> Result<bool, AppError> {
        validate_id(device_id, "invalid_device_id")?;
        let mut conn = self.lock_writer();
        let tx = conn.transaction().map_err(db_err)?;
        if !history_enabled(&tx, device_id, "restore_session")? {
            return Ok(false);
        }
        write_preference(
            &tx,
            "workspace_session",
            PreferenceScope::DeviceLocal,
            device_id,
            snapshot,
            hlc_ts,
        )?;
        tx.commit().map_err(db_err)?;
        Ok(true)
    }

    fn upsert_opened_file(
        &self,
        device_id: &str,
        allow_binding: bool,
        uri: &ResourceUri,
        fast_fingerprint: &str,
        full_blake3_hex: Option<&str>,
        prefix_hash: &dyn Fn(u64) -> Option<String>,
        file_size: Option<u64>,
        mime_or_ext: &str,
        display_name: &str,
        hlc_ts: &str,
    ) -> Result<OpenedFileRecord, AppError> {
        self.upsert_with_history(
            device_id,
            allow_binding,
            uri,
            fast_fingerprint,
            full_blake3_hex,
            prefix_hash,
            file_size,
            mime_or_ext,
            display_name,
            hlc_ts,
        )
    }

    fn update_full_hash(
        &self,
        file_id: &str,
        blake3_hex: &str,
        hlc_ts: &str,
    ) -> Result<(String, String), AppError> {
        StorageRepo::update_full_hash(self, file_id, blake3_hex, hlc_ts)
    }

    fn reconcile_opened_file_hash(
        &self,
        device_id: &str,
        owns_binding: bool,
        uri: &ResourceUri,
        file_id: &str,
        fast_fingerprint: &str,
        file_size: Option<u64>,
        mime_or_ext: &str,
        display_name: &str,
        blake3_hex: &str,
        appended_after: Option<u64>,
        hlc_ts: &str,
    ) -> Result<(String, String), AppError> {
        self.reconcile_with_history(
            device_id,
            owns_binding,
            uri,
            file_id,
            fast_fingerprint,
            file_size,
            mime_or_ext,
            display_name,
            blake3_hex,
            appended_after,
            hlc_ts,
        )
    }

    fn begin_reading_epoch(&self, device_id: &str) -> Result<u64, AppError> {
        StorageRepo::begin_reading_epoch(self, device_id)
    }

    fn save_reading_state(
        &self,
        file_id: &str,
        device_id: &str,
        order: ReadingOrder,
        anchor: Option<&AnchorCoordinate>,
        zoom_scale: f64,
        view_state: Option<&serde_json::Value>,
        hlc_ts: &str,
    ) -> Result<Option<String>, AppError> {
        StorageRepo::save_reading_state(
            self, file_id, device_id, order, anchor, zoom_scale, view_state, hlc_ts,
        )
    }

    fn get_reading_state(
        &self,
        file_id: &str,
        device_id: &str,
    ) -> Result<Option<(AnchorCoordinate, f64)>, AppError> {
        StorageRepo::get_reading_state(self, file_id, device_id)
    }

    fn get_reading_view_state(
        &self,
        file_id: &str,
        device_id: &str,
    ) -> Result<Option<serde_json::Value>, AppError> {
        StorageRepo::get_reading_view_state(self, file_id, device_id)
    }

    fn list_recent_files(
        &self,
        device_id: &str,
        limit: usize,
    ) -> Result<Vec<RecentFileSummary>, AppError> {
        StorageRepo::list_recent_files(self, device_id, limit)
    }

    fn remove_recent_file(&self, device_id: &str, uri: &str) -> Result<(), AppError> {
        StorageRepo::remove_recent_file(self, device_id, uri)
    }

    fn clear_recent_files(&self, device_id: &str) -> Result<(), AppError> {
        StorageRepo::clear_recent_files(self, device_id)
    }

    fn list_bookmarks(&self, file_id: &str) -> Result<Vec<BookmarkRecord>, AppError> {
        StorageRepo::list_bookmarks(self, file_id)
    }

    fn apply_bookmark_intent(
        &self,
        file_id: &str,
        device_id: &str,
        intent: &BookmarkIntent,
        hlc_ts: &str,
    ) -> Result<BookmarkOutcome, AppError> {
        let mut writer = self.lock_writer();
        let tx = writer
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(db_err)?;
        if resolve_live_file_id(&tx, file_id)?.as_deref() != Some(file_id) {
            return Err(invalid_input("bookmark_identity_changed"));
        }
        let remove = |id: &str| -> Result<BookmarkOutcome, AppError> {
            validate_id(id, "invalid_bookmark_id")?;
            let n = tx
                .execute(
                    "UPDATE bookmarks SET hlc_ts=?3, deleted_at_hlc=?3
                 WHERE file_id=?1 AND id=?2 AND deleted_at_hlc IS NULL",
                    params![file_id, id, hlc_ts],
                )
                .map_err(db_err)?;
            Ok(if n == 0 {
                BookmarkOutcome::Absent
            } else {
                BookmarkOutcome::Removed { id: id.into() }
            })
        };
        let outcome = match intent {
            BookmarkIntent::Add { title, anchor } | BookmarkIntent::Toggle { title, anchor } => {
                validate_bookmark_title(title)?;
                anchor.validate()?;
                let json =
                    serde_json::to_string(anchor).map_err(|_| invalid_input("invalid_anchor"))?;
                match Self::match_anchor(&tx, file_id, anchor, &json)? {
                    Some((id, _)) if matches!(intent, BookmarkIntent::Toggle { .. }) => {
                        remove(&id)?
                    }
                    Some((id, _)) => BookmarkOutcome::Exists { id },
                    None => BookmarkOutcome::Added {
                        id: Self::write_bookmark(
                            &tx, file_id, device_id, None, title, anchor, hlc_ts, &json, None,
                        )?
                        .id,
                    },
                }
            }
            BookmarkIntent::Remove { id } => remove(id)?,
            BookmarkIntent::Clear => BookmarkOutcome::Cleared {
                count: tx
                    .execute(
                        "UPDATE bookmarks SET hlc_ts=?2, deleted_at_hlc=?2
                 WHERE file_id=?1 AND deleted_at_hlc IS NULL",
                        params![file_id, hlc_ts],
                    )
                    .map_err(db_err)?,
            },
            BookmarkIntent::Confirm { id } => {
                validate_id(id, "invalid_bookmark_id")?;
                let live = tx
                    .execute(
                        "UPDATE bookmarks SET hlc_ts=?3, needs_review=0,
                             review_basis_file_id=?1
                         WHERE file_id=?1 AND id=?2 AND deleted_at_hlc IS NULL",
                        params![file_id, id, hlc_ts],
                    )
                    .map_err(db_err)?;
                if live == 0 {
                    BookmarkOutcome::Absent
                } else {
                    BookmarkOutcome::Updated { id: id.clone() }
                }
            }
            BookmarkIntent::ClearUnreviewed => BookmarkOutcome::Cleared {
                count: tx
                    .execute(
                        "UPDATE bookmarks SET hlc_ts=?2, deleted_at_hlc=?2
                         WHERE file_id=?1 AND needs_review<>0 AND deleted_at_hlc IS NULL",
                        params![file_id, hlc_ts],
                    )
                    .map_err(db_err)?,
            },
            BookmarkIntent::Update {
                id,
                expected_title,
                expected_anchor,
                title,
                anchor,
            } => {
                validate_id(id, "invalid_bookmark_id")?;
                validate_bookmark_title(title)?;
                anchor.validate()?;
                let row: Option<(String, String, i64)> = tx
                    .query_row(
                        "SELECT title, anchor_json, created_at FROM bookmarks
                     WHERE file_id=?1 AND id=?2 AND deleted_at_hlc IS NULL",
                        params![file_id, id],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()
                    .map_err(db_err)?;
                let (old_title, old_anchor, created_at) =
                    row.ok_or_else(|| invalid_input("bookmark_conflict"))?;
                if old_title != *expected_title
                    || serde_json::from_str::<AnchorCoordinate>(&old_anchor)
                        .ok()
                        .as_ref()
                        != Some(expected_anchor)
                {
                    return Err(invalid_input("bookmark_conflict"));
                }
                let json =
                    serde_json::to_string(anchor).map_err(|_| invalid_input("invalid_anchor"))?;
                if anchor != expected_anchor
                    && Self::match_anchor(&tx, file_id, anchor, &json)?.is_some()
                {
                    return Err(invalid_input("bookmark_conflict"));
                }
                Self::write_bookmark(
                    &tx,
                    file_id,
                    device_id,
                    Some(id),
                    title,
                    anchor,
                    hlc_ts,
                    &json,
                    Some((id.clone(), created_at)),
                )?;
                BookmarkOutcome::Updated { id: id.clone() }
            }
        };
        tx.commit().map_err(db_err)?;
        Ok(outcome)
    }

    fn upsert_bookmark(
        &self,
        file_id: &str,
        device_id: &str,
        bookmark_id: Option<&str>,
        title: &str,
        anchor: &AnchorCoordinate,
        hlc_ts: &str,
    ) -> Result<BookmarkRecord, AppError> {
        StorageRepo::upsert_bookmark(self, file_id, device_id, bookmark_id, title, anchor, hlc_ts)
    }

    fn soft_delete_bookmark(
        &self,
        file_id: &str,
        bookmark_id: &str,
        hlc_ts: &str,
    ) -> Result<bool, AppError> {
        StorageRepo::soft_delete_bookmark(self, file_id, bookmark_id, hlc_ts)
    }

    fn soft_delete_all_bookmarks(&self, file_id: &str, hlc_ts: &str) -> Result<usize, AppError> {
        StorageRepo::soft_delete_all_bookmarks(self, file_id, hlc_ts)
    }

    fn set_preference(
        &self,
        key: &str,
        scope: PreferenceScope,
        device_id: &str,
        value: &serde_json::Value,
        hlc_ts: &str,
    ) -> Result<(), AppError> {
        StorageRepo::set_preference(self, key, scope, device_id, value, hlc_ts)
    }

    fn get_preference(
        &self,
        key: &str,
        device_id: &str,
    ) -> Result<Option<(String, serde_json::Value)>, AppError> {
        StorageRepo::get_preference(self, key, device_id)
    }

    fn relocate_device_bindings(
        &self,
        device_id: &str,
        from_uri: &ResourceUri,
        to_uri: &ResourceUri,
        is_dir: bool,
        hlc_ts: &str,
    ) -> Result<usize, AppError> {
        StorageRepo::relocate_device_bindings(self, device_id, from_uri, to_uri, is_dir, hlc_ts)
    }
}

fn apply_full_hash_in_tx(
    tx: &rusqlite::Transaction<'_>,
    file_id: &str,
    blake3_hex: &str,
    hlc_ts: &str,
    now: i64,
) -> Result<(String, String), AppError> {
    let canonical = format!("blake3:{blake3_hex}");
    // Refuse to attach a hash to a missing or soft-deleted (merged-away)
    // identity row; that would resurrect a tombstone as a live file.
    let source_live: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM files WHERE id = ?1 AND deleted_at_hlc IS NULL LIMIT 1;",
            params![file_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_err)?;
    if source_live.is_none() {
        return Err(invalid_input("identity_not_live"));
    }
    let existing_owner: Option<String> = tx
        .query_row(
            "SELECT id FROM files WHERE canonical_key = ?1 LIMIT 1;",
            params![canonical],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_err)?;

    let effective_id = match existing_owner {
        Some(owner_id) if owner_id != file_id => {
            tx.execute(
                "UPDATE files
                 SET blake3_hash = ?2, deleted_at_hlc = NULL, hlc_ts = ?3, updated_at = ?4
                 WHERE id = ?1;",
                params![owner_id, blake3_hex, hlc_ts, now],
            )
            .map_err(db_err)?;

            tx.execute(
                "INSERT INTO device_file_bindings (device_id, file_id, uri_scheme, local_uri, last_seen_at)
                 SELECT device_id, ?1, uri_scheme, local_uri, last_seen_at
                 FROM device_file_bindings
                 WHERE file_id = ?2
                 ON CONFLICT(device_id, file_id) DO UPDATE SET
                     uri_scheme = CASE WHEN excluded.last_seen_at >= device_file_bindings.last_seen_at THEN excluded.uri_scheme ELSE device_file_bindings.uri_scheme END,
                     local_uri = CASE WHEN excluded.last_seen_at >= device_file_bindings.last_seen_at THEN excluded.local_uri ELSE device_file_bindings.local_uri END,
                     last_seen_at = MAX(device_file_bindings.last_seen_at, excluded.last_seen_at);",
                params![owner_id, file_id],
            )
            .map_err(db_err)?;
            // The surviving row is listed under the address it just took over.
            tx.execute(
                "UPDATE files SET display_name = (SELECT display_name FROM files WHERE id = ?2)
                 WHERE id = ?1 AND EXISTS (
                     SELECT 1 FROM device_file_bindings kept
                     JOIN device_file_bindings moved
                       ON moved.device_id = kept.device_id AND moved.local_uri = kept.local_uri
                     WHERE kept.file_id = ?1 AND moved.file_id = ?2
                 );",
                params![owner_id, file_id],
            )
            .map_err(db_err)?;
            tx.execute(
                "DELETE FROM device_file_bindings WHERE file_id = ?1;",
                params![file_id],
            )
            .map_err(db_err)?;

            tx.execute(
                "INSERT INTO reading_states (file_id, device_id, anchor_json, zoom_scale, view_state_json, hlc_ts, last_opened_at, write_epoch, action_seq)
                 SELECT ?1, device_id, anchor_json, zoom_scale, view_state_json, hlc_ts, last_opened_at, write_epoch, action_seq
                 FROM reading_states
                 WHERE file_id = ?2
                 ON CONFLICT(file_id, device_id) DO UPDATE SET
                     anchor_json = excluded.anchor_json, zoom_scale = excluded.zoom_scale,
                     view_state_json = excluded.view_state_json, hlc_ts = excluded.hlc_ts,
                     last_opened_at = excluded.last_opened_at,
                     write_epoch = excluded.write_epoch, action_seq = excluded.action_seq;",
                params![owner_id, file_id],
            )
            .map_err(db_err)?;
            tx.execute(
                "DELETE FROM reading_states WHERE file_id = ?1;",
                params![file_id],
            )
            .map_err(db_err)?;

            // A carried bookmark gives way to what the surviving content already has:
            // the same original (even deleted), or any bookmark of its own (ADR-022).
            tx.execute(
                "UPDATE bookmarks SET hlc_ts = ?3, deleted_at_hlc = ?3
                 WHERE file_id = ?2 AND deleted_at_hlc IS NULL AND carried_from IS NOT NULL
                   AND (EXISTS (SELECT 1 FROM bookmarks own WHERE own.file_id = ?1
                                AND (own.id = bookmarks.carried_from
                                     OR own.carried_from = bookmarks.carried_from))
                        OR EXISTS (
                            SELECT 1 FROM bookmarks own
                            WHERE own.file_id = ?1 AND own.deleted_at_hlc IS NULL));",
                params![owner_id, file_id, hlc_ts],
            )
            .map_err(db_err)?;
            // Rows whose original the owner knows stay behind as tombstones.
            tx.execute(
                "UPDATE bookmarks SET file_id = ?1, hlc_ts = ?3
                 WHERE file_id = ?2 AND NOT EXISTS (
                     SELECT 1 FROM bookmarks own WHERE own.file_id = ?1
                       AND own.carried_from = bookmarks.carried_from);",
                params![owner_id, file_id, hlc_ts],
            )
            .map_err(db_err)?;

            tx.execute(
                "UPDATE files
                 SET canonical_key = NULL, deleted_at_hlc = ?2, hlc_ts = ?2, updated_at = ?3,
                     merged_into_file_id = ?4, display_name = ''
                 WHERE id = ?1;",
                params![file_id, hlc_ts, now, owner_id],
            )
            .map_err(db_err)?;

            owner_id
        }
        _ => {
            tx.execute(
                "UPDATE files
                 SET canonical_key = ?2, blake3_hash = ?3, hlc_ts = ?4, updated_at = ?5
                 WHERE id = ?1;",
                params![file_id, canonical, blake3_hex, hlc_ts, now],
            )
            .map_err(db_err)?;
            file_id.to_string()
        }
    };

    Ok((effective_id, canonical))
}

/// The content behind an address changed: hands bookmarks and the reading position
/// of the old content to the new one (ADR-022). Runs after the old address binding
/// is gone and the new one exists. The old content keeps its own records, so a copy
/// of it, or changing the file back, still finds them.
/// Returns false when the new content already had bookmarks and took none over.
fn carry_to_new_content(
    tx: &rusqlite::Transaction<'_>,
    device_id: &str,
    from: &str,
    to: &str,
    hlc_ts: &str,
) -> Result<bool, AppError> {
    if from == to {
        return Ok(false);
    }
    let has_own: bool = tx
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM bookmarks WHERE file_id = ?1 AND deleted_at_hlc IS NULL);",
            [to],
            |row| row.get(0),
        )
        .map_err(db_err)?;
    if !has_own {
        let still_bound: bool = tx
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM device_file_bindings WHERE file_id = ?1);",
                [from],
                |row| row.get(0),
            )
            .map_err(db_err)?;
        // Content nobody can reach any more passes its carried bookmarks on instead of
        // copying them, so editing a file over and over does not pile up rows.
        if !still_bound {
            tx.execute(
                "UPDATE bookmarks
                 SET file_id = ?2, hlc_ts = ?3,
                     review_basis_file_id = CASE needs_review WHEN 0 THEN ?1
                                                 ELSE review_basis_file_id END,
                     needs_review = CASE needs_review WHEN 0 THEN 2 ELSE 1 END
                 WHERE file_id = ?1 AND deleted_at_hlc IS NULL AND carried_from IS NOT NULL
                   AND NOT EXISTS (
                       SELECT 1 FROM bookmarks known WHERE known.file_id = ?2
                         AND (known.id = bookmarks.carried_from
                              OR known.carried_from = bookmarks.carried_from));",
                params![from, to, hlc_ts],
            )
            .map_err(db_err)?;
        }
        let mut stmt = tx
            .prepare(
                "SELECT id, COALESCE(carried_from, id), needs_review FROM bookmarks b
                 WHERE file_id = ?1 AND deleted_at_hlc IS NULL
                   AND NOT EXISTS (
                       SELECT 1 FROM bookmarks known WHERE known.file_id = ?2
                         AND (known.id = COALESCE(b.carried_from, b.id)
                              OR known.carried_from = COALESCE(b.carried_from, b.id)))
                 ORDER BY created_at, id;",
            )
            .map_err(db_err)?;
        let sources = stmt
            .query_map(params![from, to], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            })
            .and_then(|rows| rows.collect::<Result<Vec<_>, _>>())
            .map_err(db_err)?;
        for (source, original, review) in sources {
            tx.execute(
                "INSERT INTO bookmarks (id, file_id, device_id, title, anchor_json, hlc_ts,
                                        deleted_at_hlc, created_at, carried_from, needs_review,
                                        review_basis_file_id)
                 SELECT ?1, ?2, device_id, title, anchor_json, ?3, NULL, created_at, ?4, ?5,
                        CASE needs_review WHEN 0 THEN file_id ELSE review_basis_file_id END
                 FROM bookmarks WHERE id = ?6;",
                params![
                    Uuid::now_v7().to_string(),
                    to,
                    hlc_ts,
                    original,
                    if review == 0 { 2 } else { 1 },
                    source
                ],
            )
            .map_err(db_err)?;
        }
    }
    // Order (0, 0) loses to every real reading action, so a later merge into content
    // with its own position keeps that one.
    tx.execute(
        "INSERT INTO reading_states (file_id, device_id, anchor_json, zoom_scale,
                                     view_state_json, hlc_ts, last_opened_at, write_epoch, action_seq)
         SELECT ?2, ?3, anchor_json, zoom_scale, view_state_json, ?4, last_opened_at, 0, 0
         FROM reading_states
         WHERE file_id = ?1 AND NOT EXISTS (SELECT 1 FROM reading_states WHERE file_id = ?2)
         ORDER BY (device_id = ?3) DESC, last_opened_at DESC, device_id
         LIMIT 1;",
        params![from, to, device_id, hlc_ts],
    )
    .map_err(db_err)?;
    Ok(!has_own)
}

/// Re-derives the append proof for a provisional identity from its carried
/// bookmarks still flagged by that very change (needs_review = 2). The proof
/// binds to review_basis_file_id — the actual previous content version —
/// never to carried_from, which still points at the original bookmark
/// after intermediate versions were manually confirmed (A -> B -> C).
/// Unknown or ambiguous bases yield no proof: the bookmarks stay flagged.
fn pending_append_proof(
    tx: &rusqlite::Transaction<'_>,
    file_id: &str,
    current_size: u64,
) -> Result<Option<ReplacedContent>, AppError> {
    let bases: Vec<Option<String>> = {
        let mut stmt = tx
            .prepare(
                "SELECT DISTINCT review_basis_file_id FROM bookmarks
                 WHERE file_id = ?1 AND needs_review = 2 AND deleted_at_hlc IS NULL;",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![file_id], |row| row.get::<_, Option<String>>(0))
            .map_err(db_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(db_err)?
    };
    let basis = match bases.as_slice() {
        [Some(basis)] if basis != file_id => basis.clone(),
        _ => return Ok(None),
    };
    let row: Option<(i64, String)> = tx
        .query_row(
            "SELECT file_size, blake3_hash FROM files
             WHERE id = ?1 AND file_size IS NOT NULL AND file_size < ?2
               AND blake3_hash IS NOT NULL;",
            params![basis, current_size as i64],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(db_err)?;
    Ok(row.and_then(|(size, hash)| {
        u64::try_from(size).ok().map(|size_bytes| ReplacedContent {
            size_bytes,
            blake3_hex: hash,
        })
    }))
}

/// The replaced content, `size` bytes long, is an unchanged prefix of this one: byte
/// positions inside it still hold. Only lifts what that very change flagged (2);
/// positions already in doubt before stay in doubt, as do other kinds of anchors.
fn accept_appended(
    tx: &rusqlite::Transaction<'_>,
    file_id: &str,
    size: u64,
    hlc_ts: &str,
) -> Result<(), AppError> {
    tx.execute(
        "UPDATE bookmarks SET needs_review = 0, review_basis_file_id = ?1, hlc_ts = ?3
         WHERE file_id = ?1 AND needs_review = 2 AND deleted_at_hlc IS NULL
           AND json_extract(anchor_json, '$.kind') = 'text_byte_range'
           AND json_extract(anchor_json, '$.end_byte') <= ?2;",
        params![file_id, size as i64, hlc_ts],
    )
    .map_err(db_err)?;
    Ok(())
}

/// Follows `merged_into_file_id` from a tombstone to the live identity row.
/// Returns `None` for missing rows, dead ends, or cycles (bounded hops).
pub(crate) fn resolve_live_file_id(
    conn: &Connection,
    file_id: &str,
) -> Result<Option<String>, AppError> {
    let mut current = file_id.to_string();
    for _ in 0..8 {
        let row: Option<(Option<String>, Option<String>)> = conn
            .query_row(
                "SELECT deleted_at_hlc, merged_into_file_id FROM files WHERE id = ?1 LIMIT 1;",
                params![current],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(db_err)?;
        match row {
            Some((None, _)) => return Ok(Some(current)),
            Some((Some(_), Some(next))) => current = next,
            _ => return Ok(None),
        }
    }
    Ok(None)
}

fn db_err(err: rusqlite::Error) -> AppError {
    AppError::internal(format!("sqlite error: {err}"))
}

fn now_epoch_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_core::NotesStoragePort;
    use std::fs;

    fn first_action(repo: &StorageRepo, device: &str) -> ReadingOrder {
        ReadingOrder {
            write_epoch: repo.begin_reading_epoch(device).unwrap(),
            action_seq: 1,
        }
    }

    #[test]
    fn verifies_wal_idempotency_fts5_decoupling_and_preferences_scope() {
        let dir = std::env::temp_dir().join(format!("omniview_storage_test_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("create temp dir");
        let db_path = dir.join("omniview.db");

        // First open + migrate
        let repo = StorageRepo::open(&db_path).expect("open repo 1");
        assert!(repo.check_fts5_compiled().expect("fts5 check"));

        // Second open verifies idempotent migration
        drop(repo);
        let repo = StorageRepo::open(&db_path).expect("open repo 2");

        let uri_win = ResourceUri::parse("file:///D:/books/spec.pdf").expect("win uri");
        let rec = repo
            .upsert_opened_file(
                "dev-win",
                &uri_win,
                "fp_abc123",
                Some("blake3_abc123"),
                Some(2048),
                "pdf",
                "spec.pdf",
                "0000000000000100-00000-dev-win",
            )
            .expect("upsert win file");
        assert!(rec.last_anchor.is_none());

        let anchor_win = AnchorCoordinate::PdfPageRect {
            page_index: 42,
            x: 0.1,
            y: 0.2,
            w: 0.5,
            h: 0.1,
        };
        repo.save_reading_state(
            &rec.file_id,
            "dev-win",
            first_action(&repo, "dev-win"),
            Some(&anchor_win),
            1.25,
            None,
            "0000000000000200-00000-dev-win",
        )
        .expect("save win reading state");

        // Second device opens same canonical file from different local URI
        let uri_ipad = ResourceUri::parse("file:///var/mobile/spec_copy.pdf").expect("ipad uri");
        let rec_ipad = repo
            .upsert_opened_file(
                "dev-ipad",
                &uri_ipad,
                "fp_abc123",
                Some("blake3_abc123"),
                Some(2048),
                "pdf",
                "spec_copy.pdf",
                "0000000000000300-00000-dev-ipad",
            )
            .expect("upsert ipad file");
        assert_eq!(rec_ipad.file_id, rec.file_id);
        assert_eq!(rec_ipad.last_anchor, Some(anchor_win.clone()));

        // Independent per-device reading state check
        let anchor_ipad = AnchorCoordinate::PdfPageRect {
            page_index: 50,
            x: 0.0,
            y: 0.0,
            w: 1.0,
            h: 1.0,
        };
        repo.save_reading_state(
            &rec.file_id,
            "dev-ipad",
            first_action(&repo, "dev-ipad"),
            Some(&anchor_ipad),
            1.0,
            None,
            "0000000000000400-00000-dev-ipad",
        )
        .expect("save ipad state");
        assert_eq!(
            repo.get_reading_state(&rec.file_id, "dev-win")
                .expect("get win")
                .map(|r| r.0),
            Some(anchor_win.clone())
        );
        assert_eq!(
            repo.get_reading_state(&rec.file_id, "dev-ipad")
                .expect("get ipad")
                .map(|r| r.0),
            Some(anchor_ipad)
        );

        repo.lock_writer()
            .execute(
                "UPDATE reading_states SET last_opened_at = 0 WHERE device_id = 'dev-win'",
                [],
            )
            .unwrap();
        let win = repo
            .upsert_opened_file(
                "dev-win",
                &uri_win,
                "fp_abc123",
                Some("blake3_abc123"),
                Some(2048),
                "pdf",
                "spec.pdf",
                "h5",
            )
            .unwrap();
        assert_eq!(win.last_anchor, Some(anchor_win));

        // Preferences scope constraint test
        repo.set_preference(
            "ui.theme",
            PreferenceScope::GlobalSync,
            "dev-win",
            &serde_json::json!("paper"),
            "0000000000000500-00000-dev-win",
        )
        .expect("valid preference scope");

        let bad_scope = repo.raw_connection_execute_for_test(
            "INSERT INTO preferences (key, scope, device_id, value_json, hlc_ts, updated_at)
             VALUES ('bad', 'invalid_scope', 'dev-win', '1', '0', 0);",
        );
        assert!(
            bad_scope.is_err(),
            "CHECK constraint must reject invalid scope"
        );

        drop(repo);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bookmarks_upsert_deduplicates_and_soft_deletes_with_tombstones() {
        let dir = std::env::temp_dir().join(format!("omniview_bm_storage_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("create temp dir");
        let db_path = dir.join("omniview.db");
        let repo = StorageRepo::open(&db_path).expect("open repo");

        let uri = ResourceUri::parse("file:///D:/logs/app.log").expect("uri");
        let rec = repo
            .upsert_opened_file(
                "dev-win",
                &uri,
                "fp_bm_01",
                None,
                Some(512),
                "log",
                "app.log",
                "0000000000000100-00000-dev-win",
            )
            .expect("upsert file");

        let anchor_a = AnchorCoordinate::TextByteRange {
            start_byte: 100,
            end_byte: 140,
            line_hint: Some(4),
        };
        let created_a = repo
            .upsert_bookmark(
                &rec.file_id,
                "dev-win",
                None,
                "",
                &anchor_a,
                "0000000000000200-00000-dev-win",
            )
            .expect("insert bookmark a");

        // Same line_hint but a different selection is a DIFFERENT bookmark:
        // it must not overwrite the existing one.
        let same_line = repo
            .upsert_bookmark(
                &rec.file_id,
                "dev-win",
                None,
                "Same line other selection",
                &AnchorCoordinate::TextByteRange {
                    start_byte: 100,
                    end_byte: 100,
                    line_hint: Some(4),
                },
                "0000000000000250-00000-dev-win",
            )
            .expect("same-line distinct selection");
        assert_ne!(same_line.id, created_a.id);
        repo.soft_delete_bookmark(
            &rec.file_id,
            &same_line.id,
            "0000000000000260-00000-dev-win",
        )
        .expect("remove same-line probe");

        // Upserting the complete identical anchor deduplicates and preserves
        // ID while updating title.
        let updated_a = repo
            .upsert_bookmark(
                &rec.file_id,
                "dev-win",
                None,
                "Root timeout",
                &anchor_a,
                "0000000000000300-00000-dev-win",
            )
            .expect("dedup update bookmark a");
        assert_eq!(updated_a.id, created_a.id);
        assert_eq!(updated_a.title, "Root timeout");

        let anchor_b = AnchorCoordinate::TextByteRange {
            start_byte: 240,
            end_byte: 280,
            line_hint: Some(9),
        };
        let created_b = repo
            .upsert_bookmark(
                &rec.file_id,
                "dev-win",
                None,
                "Retry failed",
                &anchor_b,
                "0000000000000400-00000-dev-win",
            )
            .expect("insert bookmark b");

        let listed = repo.list_bookmarks(&rec.file_id).expect("list bookmarks");
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].title, "Root timeout");
        assert_eq!(listed[1].id, created_b.id);

        // Soft delete single bookmark and verify tombstone row persists physically
        let deleted = repo
            .soft_delete_bookmark(
                &rec.file_id,
                &created_a.id,
                "0000000000000500-00000-dev-win",
            )
            .expect("soft delete a");
        assert!(deleted);
        let remaining = repo
            .list_bookmarks(&rec.file_id)
            .expect("list after delete");
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, created_b.id);

        let cleared = repo
            .soft_delete_all_bookmarks(&rec.file_id, "0000000000000600-00000-dev-win")
            .expect("soft delete all");
        assert_eq!(cleared, 1);
        assert!(repo
            .list_bookmarks(&rec.file_id)
            .expect("list after clear")
            .is_empty());

        let tombstone_count: i64 = {
            let conn = repo.lock_reader();
            conn.query_row(
                "SELECT COUNT(*) FROM bookmarks WHERE file_id = ?1 AND deleted_at_hlc IS NOT NULL;",
                params![rec.file_id],
                |r| r.get(0),
            )
            .expect("count tombstones")
        };
        assert_eq!(tombstone_count, 3);

        drop(repo);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrates_v001_to_v002_and_persists_view_state_without_clobbering() {
        let dir = std::env::temp_dir().join(format!("omniview_v002_mig_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("create temp dir");
        let db_path = dir.join("omniview.db");

        // Simulate legacy V001-only database without view_state_json column
        {
            let conn = Connection::open(&db_path).expect("open raw v1");
            conn.execute_batch(include_str!("../migrations/V001__init.sql"))
                .expect("apply v1 sql");
            conn.execute(
                "INSERT INTO schema_migrations (version, applied_at) VALUES (1, 100);",
                [],
            )
            .expect("record v1");
        }

        let repo = StorageRepo::open(&db_path).expect("upgrade to v2");
        let v2_applied: i64 = {
            let conn = repo.lock_reader();
            conn.query_row(
                "SELECT version FROM schema_migrations WHERE version = 2;",
                [],
                |r| r.get(0),
            )
            .expect("v2 row")
        };
        assert_eq!(v2_applied, 2);

        let uri = ResourceUri::parse("file:///D:/logs/service.log").expect("uri");
        let rec = repo
            .upsert_opened_file(
                "dev-win",
                &uri,
                "fp_v2",
                None,
                Some(1024),
                "log",
                "service.log",
                "0000000000000100-00000-dev-win",
            )
            .expect("upsert file");
        assert!(rec.view_state.is_none());

        let anchor = AnchorCoordinate::TextByteRange {
            start_byte: 500,
            end_byte: 500,
            line_hint: Some(12),
        };
        let state_json = serde_json::json!({
            "wrap": true,
            "fontSize": 16,
            "searchMode": "filter",
            "highlightRules": [{"id": "h1", "pattern": "timeout", "slot": 1, "enabled": true}]
        });
        let first = first_action(&repo, "dev-win");
        repo.save_reading_state(
            &rec.file_id,
            "dev-win",
            first,
            Some(&anchor),
            1.14,
            Some(&state_json),
            "0000000000000200-00000-dev-win",
        )
        .expect("save state with view_state");

        // The caller completes a partial edit from its own snapshot before writing.
        let anchor2 = AnchorCoordinate::TextByteRange {
            start_byte: 900,
            end_byte: 900,
            line_hint: Some(25),
        };
        repo.save_reading_state(
            &rec.file_id,
            "dev-win",
            ReadingOrder {
                action_seq: 2,
                ..first
            },
            Some(&anchor2),
            1.14,
            Some(&state_json),
            "0000000000000300-00000-dev-win",
        )
        .expect("anchor-only update");

        assert_eq!(
            repo.get_reading_view_state(&rec.file_id, "dev-win")
                .expect("get view state"),
            Some(state_json.clone())
        );

        // View-state-only edit with the current anchor.
        let state_json_2 = serde_json::json!({
            "wrap": false,
            "fontSize": 18
        });
        repo.save_reading_state(
            &rec.file_id,
            "dev-win",
            ReadingOrder {
                action_seq: 3,
                ..first
            },
            Some(&anchor2),
            1.28,
            Some(&state_json_2),
            "0000000000000400-00000-dev-win",
        )
        .expect("view-state-only update");

        let reopened = repo
            .upsert_opened_file(
                "dev-win",
                &uri,
                "fp_v2",
                None,
                Some(1024),
                "log",
                "service.log",
                "0000000000000500-00000-dev-win",
            )
            .expect("reopen file");
        assert_eq!(reopened.last_anchor, Some(anchor2));
        assert!((reopened.zoom_scale - 1.28).abs() < 1e-6);
        assert_eq!(reopened.view_state, Some(state_json_2));

        drop(repo);
        let _ = fs::remove_dir_all(&dir);
    }

    /// EXP-64: a file name is kept only while the file is in the recent list.
    #[test]
    fn names_are_stored_only_for_files_in_the_recent_list() {
        let root = std::env::temp_dir().join(format!("ov-names-{}", Uuid::new_v4()));
        let path = root.join("names.db");
        let repo = StorageRepo::open(&path).unwrap();
        let device = "dev-win";
        let hlc = "0000000000000100-00000-dev-win";
        let open = |repo: &StorageRepo, name: &str, fp: &str, hash: Option<&str>| {
            let uri = ResourceUri::parse(&format!("file:///D:/{name}")).unwrap();
            repo.upsert_opened_file(device, &uri, fp, hash, Some(9), "log", name, hlc)
                .unwrap()
                .file_id
        };
        let settle = |repo: &StorageRepo, name: &str, id: &str, fp: &str, hash: &str| {
            let uri = ResourceUri::parse(&format!("file:///D:/{name}")).unwrap();
            repo.reconcile_opened_file_hash(device, &uri, id, fp, Some(9), "log", name, hash, hlc)
                .unwrap()
                .0
        };
        let stored = |repo: &StorageRepo| -> Vec<String> {
            let conn = repo.lock_reader();
            let mut stmt = conn
                .prepare("SELECT display_name FROM files WHERE display_name <> '' ORDER BY 1;")
                .unwrap();
            let names = stmt.query_map([], |row| row.get(0)).unwrap();
            names.map(Result::unwrap).collect()
        };
        let recording = |repo: &StorageRepo, enabled| {
            repo.apply_history_change(device, HistoryChange::SetRecording { enabled }, hlc)
                .unwrap();
        };

        // Replaced content leaves the list, and its name goes with it.
        let first = open(&repo, "a.log", "fp-a", Some("hash-a"));
        repo.upsert_bookmark(
            &first,
            device,
            None,
            "Keep",
            &AnchorCoordinate::TextByteRange {
                start_byte: 0,
                end_byte: 1,
                line_hint: Some(1),
            },
            hlc,
        )
        .unwrap();
        open(&repo, "a.log", "fp-a2", Some("hash-a2"));
        open(&repo, "b.log", "fp-b", Some("hash-b"));
        assert_eq!(stored(&repo), ["a.log", "b.log"]);
        assert_eq!(repo.list_bookmarks(&first).unwrap().len(), 1);

        // Each way of leaving the list forgets the name.
        repo.remove_recent_file(device, "file:///D:/a.log").unwrap();
        assert_eq!(stored(&repo), ["b.log"]);
        repo.clear_recent_files(device).unwrap();
        assert!(stored(&repo).is_empty());
        open(&repo, "b.log", "fp-b", Some("hash-b"));
        repo.apply_history_change(device, HistoryChange::ClearAll, hlc)
            .unwrap();
        assert!(stored(&repo).is_empty());
        open(&repo, "b.log", "fp-b", Some("hash-b"));
        recording(&repo, false);
        assert!(stored(&repo).is_empty());

        // Nothing opened while recording is off leaves one, hashed or not.
        open(&repo, "small.log", "fp-s", Some("hash-s"));
        let big = open(&repo, "big.log", "fp-big", None);
        let big = settle(&repo, "big.log", &big, "fp-big", "hash-big");
        settle(&repo, "big.log", &big, "fp-big", "hash-big-edited");
        assert!(stored(&repo).is_empty());

        // Back on: a large file merging into its nameless row is listed by name.
        recording(&repo, true);
        let again = open(&repo, "big.log", "fp-big", None);
        assert_eq!(settle(&repo, "big.log", &again, "fp-big", "hash-big"), big);
        let recent = repo.list_recent_files(device, 10).unwrap();
        assert_eq!(recent.len(), 1);
        assert_eq!(recent[0].display_name, "big.log");
        assert_eq!(stored(&repo), ["big.log"]);

        // Names kept by earlier versions go on the next start.
        repo.lock_writer()
            .execute(
                "UPDATE files SET display_name = 'old.log' WHERE id = ?1",
                [&first],
            )
            .unwrap();
        drop(repo);
        let repo = StorageRepo::open(&path).unwrap();
        assert_eq!(stored(&repo), ["big.log"]);
        assert_eq!(repo.list_bookmarks(&first).unwrap().len(), 1);

        drop(repo);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn recent_files_rank_by_latest_open_or_read() {
        let root = std::env::temp_dir().join(format!("ov-recent-{}", Uuid::new_v4()));
        let repo = StorageRepo::open(&root.join("recent.db")).unwrap();
        let old = open_test_file(&repo, "file:///D:/logs/old.log", "fp_old");
        let other = open_test_file(&repo, "file:///D:/logs/other.log", "fp_other");
        let set_times = |file_id: &str, opened: i64, read: Option<i64>| {
            let conn = repo.lock_writer();
            conn.execute(
                "UPDATE device_file_bindings SET last_seen_at = ?2 WHERE file_id = ?1;",
                params![file_id, opened],
            )
            .unwrap();
            if let Some(read) = read {
                conn.execute(
                    "INSERT INTO reading_states (file_id, device_id, anchor_json, zoom_scale, hlc_ts, last_opened_at)
                     VALUES (?1, 'dev-win', '{}', 1.0, 'h', ?2)
                     ON CONFLICT(file_id, device_id) DO UPDATE SET last_opened_at = excluded.last_opened_at;",
                    params![file_id, read],
                )
                .unwrap();
            }
        };
        let order = || {
            repo.list_recent_files("dev-win", 10)
                .unwrap()
                .into_iter()
                .map(|file| (file.file_id, file.last_opened_at))
                .collect::<Vec<_>>()
        };
        // Read long ago, reopened just now without moving: it leads the list.
        set_times(&old.file_id, 300, Some(100));
        set_times(&other.file_id, 200, None);
        assert_eq!(
            order(),
            [(old.file_id.clone(), 300), (other.file_id.clone(), 200)]
        );
        // Reading on in a file opened earlier still counts as use.
        set_times(&other.file_id, 200, Some(400));
        assert_eq!(order(), [(other.file_id, 400), (old.file_id, 300)]);

        drop(repo);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn history_changes_roll_back_on_partial_failure() {
        let root = std::env::temp_dir().join(format!("ov-history-{}", Uuid::new_v4()));
        let repo = StorageRepo::open(&root.join("history.db")).unwrap();
        let device = "dev-win";
        let uri = "file:///samples/test.log";
        let file = open_test_file(&repo, uri, "edges");
        let snapshot = serde_json::json!({"open_uris":[uri], "active_uri":uri});
        assert!(repo.save_workspace(device, &snapshot, "h1").unwrap());
        repo.lock_writer()
            .execute_batch(
                "CREATE TEMP TRIGGER stop_snapshot BEFORE UPDATE ON preferences
             WHEN NEW.key='workspace_session' BEGIN SELECT RAISE(ABORT,'injected'); END;",
            )
            .unwrap();
        for action in [
            HistoryChange::ClearAll,
            HistoryChange::SetRestore { enabled: false },
        ] {
            assert!(repo.apply_history_change(device, action, "h2").is_err());
            assert_eq!(
                repo.list_recent_files(device, 10).unwrap()[0].file_id,
                file.file_id
            );
            assert_eq!(
                repo.get_preference("workspace_session", device)
                    .unwrap()
                    .unwrap()
                    .1,
                snapshot
            );
            assert!(repo
                .get_preference("restore_session", device)
                .unwrap()
                .is_none());
        }
        repo.lock_writer()
            .execute_batch(
                "CREATE TEMP TRIGGER stop_recent BEFORE DELETE ON device_file_bindings
             BEGIN SELECT RAISE(ABORT,'injected'); END;",
            )
            .unwrap();
        assert!(repo
            .apply_history_change(device, HistoryChange::SetRecording { enabled: false }, "h3")
            .is_err());
        assert!(repo
            .get_preference("record_recent_files", device)
            .unwrap()
            .is_none());
        assert_eq!(repo.list_recent_files(device, 10).unwrap().len(), 1);
        drop(repo);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reading_order_survives_merge_direction_delayed_saves_and_restart() {
        for reverse in [false, true] {
            for delayed in [false, true] {
                let dir = std::env::temp_dir().join(format!("ov-order-{}", Uuid::new_v4()));
                let path = dir.join("test.db");
                let repo = StorageRepo::open(&path).unwrap();
                let a = open_test_file(&repo, "file:///D:/a.pdf", "edges").file_id;
                let b = open_test_file(&repo, "file:///D:/b.pdf", "edges").file_id;
                assert_ne!(a, b);
                let first = first_action(&repo, "dev-win");
                let second = ReadingOrder {
                    action_seq: 2,
                    ..first
                };
                let page = |page_index| AnchorCoordinate::PdfPageRect {
                    page_index,
                    x: 0.0,
                    y: 0.0,
                    w: 1.0,
                    h: 1.0,
                };
                let early = || {
                    repo.save_reading_state(
                        &a,
                        "dev-win",
                        first,
                        Some(&page(15)),
                        1.25,
                        Some(&serde_json::json!({"page":15})),
                        "later-clock",
                    )
                };
                let late = || {
                    repo.save_reading_state(
                        &b,
                        "dev-win",
                        second,
                        Some(&page(85)),
                        2.0,
                        None,
                        "earlier-clock",
                    )
                };
                assert_eq!(late().unwrap(), Some(b.clone()));
                if !delayed {
                    assert_eq!(early().unwrap(), Some(a.clone()));
                    // Reproduce ADR-008 #23 deterministically even across a second boundary.
                    repo.lock_writer()
                        .execute("UPDATE reading_states SET last_opened_at = 100", [])
                        .unwrap();
                }
                let (owner, other) = if reverse { (&b, &a) } else { (&a, &b) };
                repo.update_full_hash(owner, "same", "h1").unwrap();
                repo.update_full_hash(other, "same", "h2").unwrap();
                assert_eq!(early().unwrap(), None);
                assert_eq!(late().unwrap(), None);
                assert!(repo
                    .save_reading_state(other, "dev-win", second, Some(&page(15)), 2.0, None, "h3")
                    .is_err());
                drop(repo);
                let repo = StorageRepo::open(&path).unwrap();
                assert_eq!(
                    repo.get_reading_state(other, "dev-win").unwrap(),
                    Some((page(85), 2.0))
                );
                assert_eq!(repo.get_reading_view_state(owner, "dev-win").unwrap(), None);
                let next = first_action(&repo, "dev-win");
                assert!(next > second);
                assert_eq!(
                    repo.save_reading_state(other, "dev-win", next, None, 1.0, None, "h4")
                        .unwrap()
                        .as_ref(),
                    Some(owner)
                );
                assert_eq!(
                    repo.save_reading_state(
                        owner,
                        "dev-win",
                        ReadingOrder {
                            action_seq: 99,
                            ..first
                        },
                        Some(&page(15)),
                        1.0,
                        None,
                        "h5"
                    )
                    .unwrap(),
                    None
                );
                assert!(repo.get_reading_state(owner, "dev-win").unwrap().is_none());
                drop(repo);
                fs::remove_dir_all(dir).unwrap();
            }
        }
    }

    #[test]
    fn update_full_hash_merges_duplicate_identities_with_tombstone() {
        let dir = std::env::temp_dir().join(format!("omniview_merge_hash_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("create temp dir");
        let db_path = dir.join("omniview.db");
        let repo = StorageRepo::open(&db_path).expect("open repo");

        let uri_a = ResourceUri::parse("file:///D:/a/report.pdf").expect("uri a");
        let rec_a = repo
            .upsert_opened_file(
                "dev-win",
                &uri_a,
                "fp_copy_a",
                None,
                Some(4096),
                "pdf",
                "report.pdf",
                "0000000000000100-00000-dev-win",
            )
            .expect("open a");
        let (eff_a, key_a) = repo
            .update_full_hash(
                &rec_a.file_id,
                "deadbeef1234",
                "0000000000000150-00000-dev-win",
            )
            .expect("hash a");
        assert_eq!(eff_a, rec_a.file_id);
        assert_eq!(key_a, "blake3:deadbeef1234");

        // Second file row with distinct fast fingerprint gets identical full BLAKE3 hash
        let uri_b = ResourceUri::parse("file:///D:/b/report_copy.pdf").expect("uri b");
        let rec_b = repo
            .upsert_opened_file(
                "dev-ipad",
                &uri_b,
                "fp_copy_b",
                None,
                Some(4096),
                "pdf",
                "report_copy.pdf",
                "0000000000000200-00000-dev-ipad",
            )
            .expect("open b");
        assert_ne!(rec_a.file_id, rec_b.file_id);

        let anchor_b = AnchorCoordinate::PdfPageRect {
            page_index: 9,
            x: 0.0,
            y: 0.0,
            w: 1.0,
            h: 1.0,
        };
        repo.upsert_bookmark(
            &rec_b.file_id,
            "dev-ipad",
            None,
            "Chapter 3",
            &anchor_b,
            "0000000000000250-00000-dev-ipad",
        )
        .expect("bookmark on b");
        repo.save_reading_state(
            &rec_b.file_id,
            "dev-ipad",
            first_action(&repo, "dev-ipad"),
            Some(&anchor_b),
            1.5,
            None,
            "0000000000000260-00000-dev-ipad",
        )
        .expect("state on b");

        // Merging b's hash must not fail UNIQUE(canonical_key) and must re-parent b's records to a
        let (eff_b, key_b) = repo
            .update_full_hash(
                &rec_b.file_id,
                "deadbeef1234",
                "0000000000000300-00000-dev-ipad",
            )
            .expect("merge hash b into a");
        assert_eq!(eff_b, rec_a.file_id);
        assert_eq!(key_b, "blake3:deadbeef1234");

        let bookmarks = repo.list_bookmarks(&rec_a.file_id).expect("list merged bm");
        assert_eq!(bookmarks.len(), 1);
        assert_eq!(bookmarks[0].title, "Chapter 3");

        let ipad_state = repo
            .get_reading_state(&rec_a.file_id, "dev-ipad")
            .expect("ipad reading state migrated");
        assert_eq!(ipad_state.map(|(a, _)| a), Some(anchor_b));

        // Duplicate row must be soft-deleted with deleted_at_hlc rather than physically deleted
        let tombstoned: Option<String> = {
            let conn = repo.lock_reader();
            conn.query_row(
                "SELECT deleted_at_hlc FROM files WHERE id = ?1;",
                params![rec_b.file_id],
                |r| r.get(0),
            )
            .expect("query tombstoned")
        };
        assert_eq!(
            tombstoned.as_deref(),
            Some("0000000000000300-00000-dev-ipad")
        );

        drop(repo);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn wal_reader_pool_reads_concurrently_during_write_tx_and_rejects_reader_writes() {
        use std::sync::Arc;

        let dir = std::env::temp_dir().join(format!("omniview_wal_pool_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("mkdir");
        let db_path = dir.join("omniview.db");

        let repo = Arc::new(StorageRepo::open_with_readers(&db_path, 3).expect("open pool"));
        assert_eq!(repo.reader_pool_size(), 3);

        let uri = ResourceUri::parse("file:///D:/wal_pool.txt").expect("uri");
        let rec = repo
            .upsert_opened_file(
                "dev-win",
                &uri,
                "fp_wal_1",
                None,
                Some(128),
                "txt",
                "wal_pool.txt",
                "0000000000000010-00000-dev-win",
            )
            .expect("seed file");
        repo.set_preference(
            "theme",
            PreferenceScope::DeviceLocal,
            "dev-win",
            &serde_json::json!("dark"),
            "0000000000000011-00000-dev-win",
        )
        .expect("seed pref");

        // Hold an active write transaction on the writer connection while another thread reads via the reader pool.
        {
            let mut writer_guard = repo.lock_writer();
            let tx = writer_guard
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .expect("begin immediate write tx");
            tx.execute(
                "UPDATE preferences SET value_json = '\"paper\"' WHERE key = 'theme';",
                [],
            )
            .expect("uncommitted update");

            let repo_bg = Arc::clone(&repo);
            let file_id_bg = rec.file_id.clone();
            let handle = std::thread::spawn(move || {
                let recent = repo_bg
                    .list_recent_files("dev-win", 10)
                    .expect("read recent");
                assert_eq!(recent.len(), 1);
                let pref = repo_bg
                    .get_preference("theme", "dev-win")
                    .expect("read pref")
                    .expect("pref exists");
                // Snapshot isolation: reader sees committed 'dark', not uncommitted 'paper'.
                assert_eq!(pref.1, serde_json::json!("dark"));
                let bookmarks = repo_bg.list_bookmarks(&file_id_bg).expect("read bookmarks");
                assert!(bookmarks.is_empty());
            });
            handle
                .join()
                .expect("reader thread must not deadlock or fail");
            tx.commit().expect("commit write tx");
        }

        // After commit, reader pool sees the updated value.
        let updated_pref = repo
            .get_preference("theme", "dev-win")
            .expect("read updated pref")
            .expect("pref exists");
        assert_eq!(updated_pref.1, serde_json::json!("paper"));

        // Verify reader connection enforces PRAGMA query_only = ON.
        let reader_write_err = {
            let reader_conn = repo.lock_reader();
            reader_conn.execute(
                "UPDATE preferences SET value_json = '\"bad\"' WHERE key = 'theme';",
                [],
            )
        };
        assert!(
            reader_write_err.is_err(),
            "read-only pool connection must reject write statements"
        );

        drop(repo);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn same_uri_replaced_file_detaches_old_identity_and_carries_state_for_review() {
        let dir = std::env::temp_dir().join(format!("omniview_replace_id_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("mkdir");
        let db_path = dir.join("omniview.db");
        let repo = StorageRepo::open(&db_path).expect("open repo");

        let uri = ResourceUri::parse("file:///D:/work/draft.md").expect("uri");
        let rec_v1 = repo
            .upsert_opened_file(
                "dev-win",
                &uri,
                "fp_v1",
                Some("hash_v1"),
                Some(1200),
                "md",
                "draft.md",
                "0000000000000100-00000-dev-win",
            )
            .expect("open v1");
        assert_eq!(rec_v1.canonical_key.as_deref(), Some("blake3:hash_v1"));

        let anchor_v1 = AnchorCoordinate::TextByteRange {
            start_byte: 500,
            end_byte: 500,
            line_hint: Some(15),
        };
        repo.save_reading_state(
            &rec_v1.file_id,
            "dev-win",
            first_action(&repo, "dev-win"),
            Some(&anchor_v1),
            1.25,
            None,
            "0000000000000150-00000-dev-win",
        )
        .expect("save state v1");
        repo.upsert_bookmark(
            &rec_v1.file_id,
            "dev-win",
            None,
            "Old note",
            &anchor_v1,
            "0000000000000160-00000-dev-win",
        )
        .expect("bookmark v1");

        // Replace file at the exact same URI -> new identity, old records carried for review
        let rec_v2 = repo
            .upsert_opened_file(
                "dev-win",
                &uri,
                "fp_v2",
                Some("hash_v2"),
                Some(32),
                "md",
                "draft.md",
                "0000000000000200-00000-dev-win",
            )
            .expect("open v2");
        assert_ne!(rec_v2.file_id, rec_v1.file_id);
        assert_eq!(rec_v2.canonical_key.as_deref(), Some("blake3:hash_v2"));
        assert_eq!(rec_v2.last_anchor, Some(anchor_v1.clone()));
        let carried = repo.list_bookmarks(&rec_v2.file_id).expect("bms v2");
        assert_eq!(carried.len(), 1);
        assert!(carried[0].needs_review);

        // Old `files` row and its bookmarks must remain intact if the original file opens elsewhere
        let old_bms = repo.list_bookmarks(&rec_v1.file_id).expect("bms v1");
        assert_eq!(old_bms.len(), 1);
        assert_eq!(old_bms[0].title, "Old note");

        let moved_uri = ResourceUri::parse("file:///D:/archive/draft_old.md").expect("moved");
        let rec_moved = repo
            .upsert_opened_file(
                "dev-win",
                &moved_uri,
                "fp_v1",
                Some("hash_v1"),
                Some(1200),
                "md",
                "draft_old.md",
                "0000000000000300-00000-dev-win",
            )
            .expect("open moved v1");
        assert_eq!(rec_moved.file_id, rec_v1.file_id);
        assert_eq!(rec_moved.last_anchor, Some(anchor_v1));

        drop(repo);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn identical_fast_fingerprint_without_full_hash_does_not_merge_distinct_files() {
        let dir = std::env::temp_dir().join(format!("omniview_fp_split_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("mkdir");
        let db_path = dir.join("omniview.db");
        let repo = StorageRepo::open(&db_path).expect("open repo");

        let uri_a = ResourceUri::parse("file:///D:/big/a.bin").expect("uri a");
        let uri_b = ResourceUri::parse("file:///D:/big/b.bin").expect("uri b");
        let rec_a = repo
            .upsert_opened_file(
                "dev-win",
                &uri_a,
                "same_edge_fp",
                None,
                Some(2_000_000),
                "log",
                "a.bin",
                "0000000000000100-00000-dev-win",
            )
            .expect("open a");
        let rec_b = repo
            .upsert_opened_file(
                "dev-win",
                &uri_b,
                "same_edge_fp",
                None,
                Some(2_000_000),
                "log",
                "b.bin",
                "0000000000000200-00000-dev-win",
            )
            .expect("open b");

        assert_ne!(rec_a.file_id, rec_b.file_id);

        drop(repo);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reconcile_opened_file_hash_splits_when_large_file_middle_changes() {
        let dir = std::env::temp_dir().join(format!("omniview_reconcile_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("mkdir");
        let db_path = dir.join("omniview.db");
        let repo = StorageRepo::open(&db_path).expect("open repo");

        let uri = ResourceUri::parse("file:///D:/logs/huge.log").expect("uri");
        let rec1 = repo
            .upsert_opened_file(
                "dev-win",
                &uri,
                "edge_fp_same",
                None,
                Some(2_000_000),
                "log",
                "huge.log",
                "0000000000000100-00000-dev-win",
            )
            .expect("open 1");
        let (eff1, ck1) = repo
            .reconcile_opened_file_hash(
                "dev-win",
                &uri,
                &rec1.file_id,
                "edge_fp_same",
                Some(2_000_000),
                "log",
                "huge.log",
                "full_hash_one",
                "0000000000000150-00000-dev-win",
            )
            .expect("reconcile 1");
        assert_eq!(eff1, rec1.file_id);
        assert_eq!(ck1, "blake3:full_hash_one");

        let anchor = AnchorCoordinate::TextByteRange {
            start_byte: 42,
            end_byte: 42,
            line_hint: Some(2),
        };
        repo.upsert_bookmark(
            &rec1.file_id,
            "dev-win",
            None,
            "Important line",
            &anchor,
            "0000000000000160-00000-dev-win",
        )
        .expect("bm");

        // Reopen same path: middle changed so edge fp and size match, then background hash differs
        let rec2 = repo
            .upsert_opened_file(
                "dev-win",
                &uri,
                "edge_fp_same",
                None,
                Some(2_000_000),
                "log",
                "huge.log",
                "0000000000000200-00000-dev-win",
            )
            .expect("open 2");
        assert_eq!(rec2.file_id, rec1.file_id);

        let (eff2, ck2) = repo
            .reconcile_opened_file_hash(
                "dev-win",
                &uri,
                &rec2.file_id,
                "edge_fp_same",
                Some(2_000_000),
                "log",
                "huge.log",
                "full_hash_two",
                "0000000000000250-00000-dev-win",
            )
            .expect("reconcile 2");
        assert_ne!(eff2, rec1.file_id);
        assert_eq!(ck2, "blake3:full_hash_two");
        let carried = repo.list_bookmarks(&eff2).expect("new bms");
        assert_eq!(carried.len(), 1);
        assert!(carried[0].needs_review);
        assert_eq!(
            repo.list_bookmarks(&rec1.file_id).expect("old bms").len(),
            1
        );

        drop(repo);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remove_and_clear_recent_files_preserve_file_and_bookmark_records() {
        let dir = std::env::temp_dir().join(format!("omniview_recent_rm_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let repo = StorageRepo::open(&dir.join("db.sqlite")).unwrap();

        let uri1 = ResourceUri::parse("file:///D:/a.txt").unwrap();
        let uri2 = ResourceUri::parse("file:///D:/b.txt").unwrap();
        let rec1 = repo
            .upsert_opened_file(
                "dev-win",
                &uri1,
                "fp-a",
                Some("hash-a"),
                Some(10),
                "text/plain",
                "a.txt",
                "0000000000000100-00000-dev-win",
            )
            .unwrap();
        repo.upsert_opened_file(
            "dev-win",
            &uri2,
            "fp-b",
            Some("hash-b"),
            Some(20),
            "text/plain",
            "b.txt",
            "0000000000000110-00000-dev-win",
        )
        .unwrap();
        repo.upsert_bookmark(
            &rec1.file_id,
            "dev-win",
            None,
            "Keep me",
            &AnchorCoordinate::TextByteRange {
                start_byte: 0,
                end_byte: 5,
                line_hint: Some(1),
            },
            "0000000000000120-00000-dev-win",
        )
        .unwrap();

        assert_eq!(repo.list_recent_files("dev-win", 10).unwrap().len(), 2);
        repo.remove_recent_file("dev-win", uri1.as_str()).unwrap();
        let remaining = repo.list_recent_files("dev-win", 10).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].local_uri, uri2.as_str());
        assert_eq!(repo.list_bookmarks(&rec1.file_id).unwrap().len(), 1);

        repo.clear_recent_files("dev-win").unwrap();
        assert!(repo.list_recent_files("dev-win", 10).unwrap().is_empty());
        assert_eq!(repo.list_bookmarks(&rec1.file_id).unwrap().len(), 1);

        drop(repo);
        let _ = fs::remove_dir_all(&dir);
    }

    fn open_test_file(repo: &StorageRepo, uri_str: &str, fp: &str) -> OpenedFileRecord {
        let uri = ResourceUri::parse(uri_str).expect("uri");
        repo.upsert_opened_file(
            "dev-win",
            &uri,
            fp,
            None,
            Some(1024),
            "log",
            "app.log",
            "0000000000000100-00000-dev-win",
        )
        .expect("open file")
    }

    #[test]
    fn bookmark_explicit_id_ownership_is_enforced() {
        let dir = std::env::temp_dir().join(format!("omniview_bm_owner_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let repo = StorageRepo::open(&dir.join("omniview.db")).unwrap();
        let rec_a = open_test_file(&repo, "file:///D:/logs/a.log", "fp_a");
        let rec_b = open_test_file(&repo, "file:///D:/logs/b.log", "fp_b");
        let anchor = AnchorCoordinate::TextByteRange {
            start_byte: 0,
            end_byte: 10,
            line_hint: Some(1),
        };
        let created = repo
            .upsert_bookmark(
                &rec_a.file_id,
                "dev-win",
                Some("bm-fixed"),
                "A",
                &anchor,
                "h1",
            )
            .unwrap();
        assert_eq!(created.id, "bm-fixed");
        // Same ID on another file: rejected, original untouched.
        assert!(repo
            .upsert_bookmark(
                &rec_b.file_id,
                "dev-win",
                Some("bm-fixed"),
                "steal",
                &anchor,
                "h2"
            )
            .is_err());
        assert_eq!(repo.list_bookmarks(&rec_a.file_id).unwrap()[0].title, "A");
        assert!(repo.list_bookmarks(&rec_b.file_id).unwrap().is_empty());
        // Soft-deleted ID: rejected instead of resurrecting the tombstone.
        repo.soft_delete_bookmark(&rec_a.file_id, "bm-fixed", "h3")
            .unwrap();
        assert!(repo
            .upsert_bookmark(
                &rec_a.file_id,
                "dev-win",
                Some("bm-fixed"),
                "revive",
                &anchor,
                "h4"
            )
            .is_err());
        assert!(repo.list_bookmarks(&rec_a.file_id).unwrap().is_empty());
        // Oversized title / invalid anchor rejected.
        assert!(repo
            .upsert_bookmark(
                &rec_a.file_id,
                "dev-win",
                None,
                &"x".repeat(MAX_BOOKMARK_TITLE_CHARS + 1),
                &anchor,
                "h5",
            )
            .is_err());
        assert!(repo
            .upsert_bookmark(
                &rec_a.file_id,
                "dev-win",
                None,
                "bad anchor",
                &AnchorCoordinate::TextByteRange {
                    start_byte: 9,
                    end_byte: 1,
                    line_hint: None,
                },
                "h6",
            )
            .is_err());
        drop(repo);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn preferences_scopes_coexist_and_inputs_are_bounded() {
        let dir = std::env::temp_dir().join(format!("omniview_prefs_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let repo = StorageRepo::open(&dir.join("omniview.db")).unwrap();
        repo.set_preference(
            "theme",
            PreferenceScope::GlobalSync,
            "dev-win",
            &serde_json::json!("paper"),
            "h1",
        )
        .unwrap();
        repo.set_preference(
            "theme",
            PreferenceScope::DeviceLocal,
            "dev-win",
            &serde_json::json!("dark"),
            "h2",
        )
        .unwrap();
        repo.set_preference(
            "theme",
            PreferenceScope::DeviceLocal,
            "dev-ipad",
            &serde_json::json!("light"),
            "h3",
        )
        .unwrap();
        // Device-local wins for its device; other device sees its own;
        // a third device falls back to global-sync.
        assert_eq!(
            repo.get_preference("theme", "dev-win").unwrap().unwrap().1,
            serde_json::json!("dark")
        );
        assert_eq!(
            repo.get_preference("theme", "dev-ipad").unwrap().unwrap().1,
            serde_json::json!("light")
        );
        assert_eq!(
            repo.get_preference("theme", "dev-other")
                .unwrap()
                .unwrap()
                .1,
            serde_json::json!("paper")
        );
        // Writing device-local must not clobber global-sync.
        repo.set_preference(
            "theme",
            PreferenceScope::DeviceLocal,
            "dev-win",
            &serde_json::json!("sepia"),
            "h4",
        )
        .unwrap();
        assert_eq!(
            repo.get_preference("theme", "dev-other")
                .unwrap()
                .unwrap()
                .1,
            serde_json::json!("paper")
        );
        // Bounds.
        assert!(repo
            .set_preference(
                "Bad Key!",
                PreferenceScope::DeviceLocal,
                "dev-win",
                &serde_json::json!(1),
                "h5"
            )
            .is_err());
        assert!(repo
            .set_preference(
                "theme",
                PreferenceScope::DeviceLocal,
                "dev-win",
                &serde_json::json!("x".repeat(MAX_PREFERENCE_VALUE_BYTES)),
                "h6"
            )
            .is_err());
        // Recent limit clamps instead of overflowing to a negative LIMIT.
        assert!(repo
            .list_recent_files("dev-win", usize::MAX)
            .unwrap()
            .is_empty());
        assert!(repo.list_recent_files("dev-win", 0).unwrap().is_empty());
        // Zoom / view_state validation.
        let rec = open_test_file(&repo, "file:///D:/logs/z.log", "fp_z");
        assert!(repo
            .save_reading_state(
                &rec.file_id,
                "dev-win",
                first_action(&repo, "dev-win"),
                None,
                f64::NAN,
                None,
                "h7"
            )
            .is_err());
        assert!(repo
            .save_reading_state(
                &rec.file_id,
                "dev-win",
                first_action(&repo, "dev-win"),
                None,
                1.0,
                Some(&serde_json::json!("x".repeat(MAX_VIEW_STATE_BYTES))),
                "h8"
            )
            .is_err());
        drop(repo);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrates_legacy_v002_database_preserving_preferences_and_backs_up() {
        let dir = std::env::temp_dir().join(format!("omniview_v003_mig_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("omniview.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(include_str!("../migrations/V001__init.sql"))
                .unwrap();
            conn.execute_batch(include_str!("../migrations/V002__reading_view_state.sql"))
                .unwrap();
            conn.execute_batch(
                "INSERT INTO schema_migrations VALUES (1, 100), (2, 200);
                 INSERT INTO preferences VALUES ('theme', 'global_sync', 'dev-win', '\"paper\"', 'h1', 100);
                 INSERT INTO files VALUES ('f1', 'fp', NULL, NULL, 10, 'log', 'a.log', 'h1', NULL, 100, 100);
                 INSERT INTO bookmarks VALUES ('b1', 'f1', 'dev-win', 'T', '{\"kind\":\"text_byte_range\",\"start_byte\":0,\"end_byte\":1,\"line_hint\":1}', 'h1', NULL, 100);",
            )
            .unwrap();
        }
        let repo = StorageRepo::open(&db_path).expect("upgrade v2 -> v3");
        assert_eq!(
            repo.get_preference("theme", "dev-win").unwrap().unwrap().1,
            serde_json::json!("paper")
        );
        assert_eq!(repo.list_bookmarks("f1").unwrap().len(), 1);
        // Device-local can now coexist with the migrated global row.
        repo.set_preference(
            "theme",
            PreferenceScope::DeviceLocal,
            "dev-win",
            &serde_json::json!("dark"),
            "h2",
        )
        .unwrap();
        assert_eq!(
            repo.get_preference("theme", "dev-other")
                .unwrap()
                .unwrap()
                .1,
            serde_json::json!("paper")
        );
        let version: i64 = {
            let conn = repo.lock_reader();
            conn.query_row("SELECT MAX(version) FROM schema_migrations;", [], |r| {
                r.get(0)
            })
            .unwrap()
        };
        assert_eq!(version, crate::db::LATEST_SCHEMA_VERSION);
        drop(repo);
        // A pre-migration backup was taken.
        let backups: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".bak"))
            .collect();
        assert_eq!(backups.len(), 1, "expected one pre-migration backup");
        // Reopen is idempotent and takes no new backup.
        let repo = StorageRepo::open(&db_path).expect("reopen v3");
        drop(repo);
        let backups: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".bak"))
            .collect();
        assert_eq!(backups.len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_future_schema_version() {
        let dir = std::env::temp_dir().join(format!("omniview_future_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("omniview.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
                 INSERT INTO schema_migrations VALUES (99, 100);",
            )
            .unwrap();
        }
        assert!(StorageRepo::open(&db_path).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn orphan_cleanup_removes_only_old_unbound_rows_without_user_data() {
        let dir = std::env::temp_dir().join(format!("omniview_orphan_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("omniview.db");
        let repo = StorageRepo::open(&db_path).unwrap();
        let now = now_epoch_secs();
        let old = now - ORPHAN_IDENTITY_MIN_AGE_SECS - 100;
        {
            let conn = repo.lock_writer();
            // Orphan: old, unbound, no canonical, no user data -> removed.
            conn.execute(
                "INSERT INTO files VALUES ('orphan', 'fp', NULL, NULL, 10, 'log', 'o.log', 'h', NULL, ?1, ?1, NULL);",
                params![old],
            )
            .unwrap();
            // With bookmark -> kept.
            conn.execute(
                "INSERT INTO files VALUES ('kept-bm', 'fp', NULL, NULL, 10, 'log', 'k.log', 'h', NULL, ?1, ?1, NULL);",
                params![old],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bookmarks VALUES ('bm1', 'kept-bm', 'dev-win', 'T', '{\"kind\":\"text_byte_range\",\"start_byte\":0,\"end_byte\":1,\"line_hint\":1}', 'h', NULL, ?1, NULL, 0, NULL);",
                params![old],
            )
            .unwrap();
            // Recent orphan -> kept (not old enough).
            conn.execute(
                "INSERT INTO files VALUES ('fresh', 'fp', NULL, NULL, 10, 'log', 'f.log', 'h', NULL, ?1, ?1, NULL);",
                params![now],
            )
            .unwrap();
            // Canonical identity -> kept even when unbound.
            conn.execute(
                "INSERT INTO files VALUES ('canon', 'fp', 'blake3:abc', 'abc', 10, 'log', 'c.log', 'h', NULL, ?1, ?1, NULL);",
                params![old],
            )
            .unwrap();
            // Quoted on a canvas -> kept. Hashed later under another record -> the card finds it.
            conn.execute_batch(
                "INSERT INTO files VALUES ('kept-ref', 'fp', NULL, NULL, 10, 'log', 'r.log', 'h', NULL, 1, 1, NULL);
                 INSERT INTO files VALUES ('merged', 'fp', NULL, NULL, 10, 'log', 'm.log', 'h', 'h2', 1, 1, 'canon');",
            )
            .unwrap();
        }
        repo.create_notebook("nb", "N", "dev-win", "1", 1).unwrap();
        repo.create_section("sec", "nb", "S", "dev-win", "1", 1)
            .unwrap();
        repo.create_page("pg", "sec", "P", "dev-win", "1", 1)
            .unwrap();
        let quote = |file_id: &str| omniview_core::CanvasBlockDto {
            id: format!("quote-{file_id}"),
            page_id: "pg".into(),
            block_type: "doc_ref".into(),
            x: 0.0,
            y: 0.0,
            w: 300.0,
            h: 150.0,
            z_index: 1,
            payload_json: "{}".into(),
            attachment_ids: vec![],
            file_id: Some(file_id.into()),
            canonical_key: None,
            source_uri: None,
            anchor_json: None,
            source_missing: false,
            fallback_text: None,
            schema_version: 2,
            updated_at: 1,
        };
        repo.apply_page_patch(
            &omniview_core::NotesSavePagePatchArgs {
                page_id: "pg".into(),
                viewport: None,
                upsert_blocks: vec![quote("kept-ref"), quote("merged")],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
                expected_deletes: None,
                source_view_id: None,
            },
            "dev-win",
            "2",
            2,
        )
        .unwrap();
        let key_of = |id: &str| {
            let page = repo.load_page("pg", "dev-win").unwrap();
            let block = page.blocks.into_iter().find(|b| b.id == id).unwrap();
            block.canonical_key
        };
        assert_eq!(key_of("quote-merged").as_deref(), Some("blake3:abc"));
        assert_eq!(key_of("quote-kept-ref"), None);
        assert_eq!(repo.cleanup_orphan_identities(now).unwrap(), 1);
        let remaining: Vec<String> = {
            let conn = repo.lock_reader();
            let mut stmt = conn.prepare("SELECT id FROM files ORDER BY id;").unwrap();
            let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
            rows.map(|r| r.unwrap()).collect()
        };
        assert_eq!(
            remaining,
            vec!["canon", "fresh", "kept-bm", "kept-ref", "merged"]
        );
        drop(repo);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn orphan_cleanup_preserves_tombstones_and_merged_chains_and_resolves_reads_deletes() {
        let dir = std::env::temp_dir().join(format!("omniview_tombstone_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let repo = StorageRepo::open(&dir.join("omniview.db")).unwrap();
        let now = now_epoch_secs();
        let old = now - ORPHAN_IDENTITY_MIN_AGE_SECS - 100;
        {
            let conn = repo.lock_writer();
            conn.execute(
                "INSERT INTO files VALUES ('id-a', 'fp', NULL, NULL, 10, 'log', 'a.log', 'h1', 'h2', ?1, ?1, 'id-b');",
                params![old],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO files VALUES ('id-b', 'fp', NULL, NULL, 10, 'log', 'b.log', 'h1', 'h3', ?1, ?1, 'id-c');",
                params![old],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO files VALUES ('id-c', 'fp', 'blake3:ccc', 'ccc', 10, 'log', 'c.log', 'h3', NULL, ?1, ?1, NULL);",
                params![old],
            )
            .unwrap();
        }
        // Tombstones and merge-chain rows are never physically deleted.
        assert_eq!(repo.cleanup_orphan_identities(now).unwrap(), 0);

        let anchor = AnchorCoordinate::TextByteRange {
            start_byte: 1,
            end_byte: 5,
            line_hint: Some(1),
        };
        repo.save_reading_state(
            "id-c",
            "dev-win",
            first_action(&repo, "dev-win"),
            Some(&anchor),
            1.5,
            Some(&serde_json::json!({"wrap": true})),
            "h4",
        )
        .unwrap();
        let bm = repo
            .upsert_bookmark("id-c", "dev-win", None, "B", &anchor, "h5")
            .unwrap();

        // Reading state, view state, and bookmark deletes follow A -> B -> C.
        assert_eq!(
            repo.get_reading_state("id-a", "dev-win")
                .unwrap()
                .map(|(_, z)| z),
            Some(1.5)
        );
        assert_eq!(
            repo.get_reading_view_state("id-a", "dev-win").unwrap(),
            Some(serde_json::json!({"wrap": true}))
        );
        assert!(repo.soft_delete_bookmark("id-a", &bm.id, "h6").unwrap());
        assert!(repo.list_bookmarks("id-a").unwrap().is_empty());

        let _bm2 = repo
            .upsert_bookmark("id-c", "dev-win", None, "B2", &anchor, "h7")
            .unwrap();
        assert_eq!(repo.soft_delete_all_bookmarks("id-a", "h8").unwrap(), 1);
        assert!(repo.list_bookmarks("id-c").unwrap().is_empty());

        drop(repo);
        let _ = fs::remove_dir_all(&dir);
    }

    /// ADR-022 fixture: one address whose content keeps changing.
    struct Address {
        dir: std::path::PathBuf,
        repo: StorageRepo,
        uri: ResourceUri,
    }

    impl Address {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("ov-carry-{}", Uuid::new_v4()));
            let repo = StorageRepo::open(&dir.join("t.db")).unwrap();
            let uri = ResourceUri::parse("file:///D:/logs/live.log").unwrap();
            Self { dir, repo, uri }
        }
        fn try_open(&self, content: &str) -> Result<OpenedFileRecord, AppError> {
            self.repo.upsert_opened_file(
                "dev-win",
                &self.uri,
                &format!("fp-{content}"),
                Some(content),
                Some(100),
                "log",
                "live.log",
                "h",
            )
        }
        fn open(&self, content: &str) -> String {
            self.try_open(content).unwrap().file_id
        }
        /// A large file: identified by its edges now, by its full hash later.
        fn open_large(&self, edges: &str) -> String {
            self.repo
                .upsert_opened_file(
                    "dev-win",
                    &self.uri,
                    edges,
                    None,
                    Some(100),
                    "log",
                    "live.log",
                    "h",
                )
                .unwrap()
                .file_id
        }
        fn settle(&self, file: &str, edges: &str, content: &str) -> String {
            self.repo
                .reconcile_opened_file_hash(
                    "dev-win",
                    &self.uri,
                    file,
                    edges,
                    Some(100),
                    "log",
                    "live.log",
                    content,
                    "h",
                )
                .unwrap()
                .0
        }
        fn mark(&self, file: &str, at: u64, title: &str) -> String {
            self.repo
                .upsert_bookmark(file, "dev-win", None, title, &byte(at), "h")
                .unwrap()
                .id
        }
        fn intent(&self, file: &str, intent: BookmarkIntent) -> BookmarkOutcome {
            self.repo
                .apply_bookmark_intent(file, "dev-win", &intent, "h")
                .unwrap()
        }
        /// (title, needs_review) in list order.
        fn marks(&self, file: &str) -> Vec<(String, bool)> {
            let rows = self.repo.list_bookmarks(file).unwrap();
            rows.into_iter()
                .map(|b| (b.title, b.needs_review))
                .collect()
        }
        fn count(&self, sql: &str) -> i64 {
            self.repo
                .lock_writer()
                .query_row(sql, [], |row| row.get(0))
                .unwrap()
        }
    }

    impl Drop for Address {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    fn byte(at: u64) -> AnchorCoordinate {
        AnchorCoordinate::TextByteRange {
            start_byte: at,
            end_byte: at,
            line_hint: Some(1),
        }
    }

    #[test]
    fn changed_content_carries_bookmarks_once_and_changing_back_restores_its_own() {
        let a = Address::new();
        let v1 = a.open("one");
        a.mark(&v1, 1, "kept");
        let gone = a.mark(&v1, 2, "deleted");
        a.intent(&v1, BookmarkIntent::Remove { id: gone });

        let v2 = a.open("two");
        assert_eq!(a.marks(&v2), [("kept".into(), true)]);
        assert_eq!(a.marks(&v1), [("kept".into(), false)]);
        a.mark(&v2, 9, "new");

        // Back to known content: it shows its own bookmarks, untouched.
        assert_eq!(a.open("one"), v1);
        assert_eq!(a.marks(&v1), [("kept".into(), false)]);
        assert_eq!(a.open("two"), v2);
        assert_eq!(a.marks(&v2).len(), 2);

        // Deleted from this content once: it does not return with the next visit.
        a.intent(&v2, BookmarkIntent::Clear);
        a.open("one");
        assert_eq!(a.open("two"), v2);
        assert!(a.marks(&v2).is_empty());
    }

    #[test]
    fn review_ends_by_confirming_or_clearing_but_not_by_editing_the_note() {
        let a = Address::new();
        let v1 = a.open("one");
        a.mark(&v1, 1, "first");
        a.mark(&v1, 2, "second");
        let v2 = a.open("two");
        let own = a.mark(&v2, 3, "own");
        let carried = a.repo.list_bookmarks(&v2).unwrap()[0].clone();
        a.intent(
            &v2,
            BookmarkIntent::Update {
                id: carried.id.clone(),
                expected_title: "first".into(),
                expected_anchor: byte(1),
                title: "edited".into(),
                anchor: byte(1),
            },
        );
        assert_eq!(a.marks(&v2)[0], ("edited".into(), true));
        assert_eq!(
            a.intent(
                &v2,
                BookmarkIntent::Confirm {
                    id: carried.id.clone()
                }
            ),
            BookmarkOutcome::Updated { id: carried.id }
        );
        assert_eq!(
            a.intent(&v2, BookmarkIntent::ClearUnreviewed),
            BookmarkOutcome::Cleared { count: 1 }
        );
        assert_eq!(
            a.marks(&v2),
            [("edited".into(), false), ("own".into(), false)]
        );
        // Another content's bookmark cannot be confirmed from here.
        assert_eq!(
            a.intent(&v1, BookmarkIntent::Confirm { id: own }),
            BookmarkOutcome::Absent
        );
    }

    #[test]
    fn repeated_edits_keep_at_most_one_extra_copy_per_bookmark() {
        let a = Address::new();
        let first = a.open("v0");
        for at in 0..10 {
            a.mark(&first, at, "m");
        }
        for n in 1..=50 {
            let file = a.open(&format!("v{n}"));
            assert_eq!(a.marks(&file).len(), 10);
        }
        assert_eq!(a.count("SELECT COUNT(*) FROM bookmarks"), 20);
        assert_eq!(a.marks(&first).len(), 10);
    }

    #[test]
    fn content_still_open_elsewhere_keeps_its_carried_bookmarks() {
        let a = Address::new();
        let v1 = a.open("one");
        a.mark(&v1, 1, "m");
        let v2 = a.open("two");
        // Another device still lists this content under an address of its own.
        let other = ResourceUri::parse("file:///D:/copy.log").unwrap();
        a.repo
            .upsert_opened_file(
                "dev-b",
                &other,
                "fp-two",
                Some("two"),
                Some(100),
                "log",
                "c",
                "h",
            )
            .unwrap();
        let v3 = a.open("three");
        assert_eq!(a.marks(&v2), [("m".into(), true)]);
        assert_eq!(a.marks(&v3), [("m".into(), true)]);
    }

    #[test]
    fn large_file_carries_at_open_and_yields_to_known_content_after_hashing() {
        let a = Address::new();
        let v1 = a.open_large("edges-1");
        assert_eq!(a.settle(&v1, "edges-1", "one"), v1);
        a.mark(&v1, 1, "m");

        // Changed edges: shown for review right away and after the hash is known.
        let v2 = a.open_large("edges-2");
        assert_eq!(a.marks(&v2), [("m".into(), true)]);
        assert_eq!(a.settle(&v2, "edges-2", "two"), v2);
        assert_eq!(a.marks(&v2), [("m".into(), true)]);

        // Changed back: the temporary identity merges into v1, which keeps its own.
        let back = a.open_large("edges-1");
        assert_ne!(back, v1);
        assert_eq!(a.settle(&back, "edges-1", "one"), v1);
        assert_eq!(a.marks(&v1), [("m".into(), false)]);

        // Same edges, other middle: only the background hash can tell.
        assert_eq!(a.open_large("edges-1"), v1);
        let v3 = a.settle(&v1, "edges-1", "three");
        assert_ne!(v3, v1);
        assert_eq!(a.marks(&v3), [("m".into(), true)]);
    }

    #[test]
    fn carried_position_never_replaces_one_made_in_the_content_itself() {
        let a = Address::new();
        let save = |file: &str, seq, at| {
            let order = ReadingOrder {
                write_epoch: 1,
                action_seq: seq,
            };
            a.repo
                .save_reading_state(file, "dev-win", order, Some(&byte(at)), 1.5, None, "h")
                .unwrap();
        };
        a.repo.begin_reading_epoch("dev-win").unwrap();
        let v1 = a.open_large("edges-1");
        a.settle(&v1, "edges-1", "one");
        save(&v1, 1, 10);
        let v2 = a.try_open("two").unwrap();
        assert_eq!((v2.last_anchor, v2.zoom_scale), (Some(byte(10)), 1.5));
        save(&v2.file_id, 2, 20);

        // The later position made in v2 is offered while v1 is not yet recognised...
        let back = a.open_large("edges-1");
        let state = |file: &str| a.repo.get_reading_state(file, "dev-win").unwrap();
        assert_eq!(state(&back), Some((byte(20), 1.5)));
        // ...and gives way to v1's own one afterwards.
        a.settle(&back, "edges-1", "one");
        assert_eq!(state(&v1), Some((byte(10), 1.5)));
    }

    #[test]
    fn failed_carry_leaves_address_and_bookmarks_unchanged() {
        let a = Address::new();
        let v1 = a.open("one");
        a.mark(&v1, 1, "m");
        a.repo
            .lock_writer()
            .execute_batch(
                "CREATE TEMP TRIGGER stop BEFORE INSERT ON bookmarks
                 BEGIN SELECT RAISE(ABORT, 'injected'); END;",
            )
            .unwrap();
        assert!(a.try_open("two").is_err());
        let recent = a.repo.list_recent_files("dev-win", 9).unwrap();
        assert_eq!(recent.len(), 1);
        assert_eq!(recent[0].file_id, v1);
        assert_eq!(a.marks(&v1), [("m".into(), false)]);
        assert_eq!(a.count("SELECT COUNT(*) FROM files"), 1);
    }

    #[test]
    fn migrates_v004_bookmarks_as_reviewed_originals() {
        let dir = std::env::temp_dir().join(format!("ov-v005-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.db");
        {
            let conn = Connection::open(&path).unwrap();
            for sql in [
                include_str!("../migrations/V001__init.sql"),
                include_str!("../migrations/V002__reading_view_state.sql"),
                include_str!("../migrations/V003__identity_hardening.sql"),
                include_str!("../migrations/V004__reading_order.sql"),
            ] {
                conn.execute_batch(sql).unwrap();
            }
            conn.execute_batch(
                "INSERT INTO schema_migrations VALUES (1, 1), (2, 1), (3, 1), (4, 1);
                 INSERT INTO files VALUES ('f1', 'fp', NULL, NULL, 10, 'log', '', 'h', NULL, 1, 1, NULL);
                 INSERT INTO bookmarks VALUES ('b1', 'f1', 'dev-win', 'T', '{\"kind\":\"text_byte_range\",\"start_byte\":0,\"end_byte\":1,\"line_hint\":1}', 'h', NULL, 1);",
            )
            .unwrap();
        }
        let repo = StorageRepo::open(&path).unwrap();
        let rows = repo.list_bookmarks("f1").unwrap();
        assert_eq!(rows.len(), 1);
        assert!(!rows[0].needs_review);
        drop(repo);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn proven_append_lifts_only_byte_positions_flagged_by_that_change() {
        let a = Address::new();
        let port: &dyn StoragePort = &a.repo;
        // Content is named by its hash; `grow` offers the hash of its first 100 bytes.
        let grow = |content: &str, size, prefix: &str| {
            port.upsert_opened_file(
                "dev-win",
                true,
                &a.uri,
                &format!("fp-{content}"),
                Some(content),
                &|len| (len == 100).then(|| prefix.to_string()),
                Some(size),
                "log",
                "live.log",
                "h",
            )
            .unwrap()
            .file_id
        };
        let v1 = a.open("one");
        a.mark(&v1, 100, "inside");
        a.mark(&v1, 101, "beyond");
        a.repo
            .upsert_bookmark(
                &v1,
                "dev-win",
                None,
                "page",
                &AnchorCoordinate::PdfPageRect {
                    page_index: 0,
                    x: 0.0,
                    y: 0.0,
                    w: 1.0,
                    h: 1.0,
                },
                "h",
            )
            .unwrap();
        let flags = |file: &str| {
            let mut marks = a.marks(file);
            marks.sort();
            marks
                .into_iter()
                .map(|(_, review)| review)
                .collect::<Vec<_>>()
        };
        // Order: beyond, inside, page.
        let v2 = grow("two", 150, "one");
        assert_eq!(flags(&v2), [true, false, true]);

        // An edit puts all in doubt; appending to the edited content does not clear that.
        let v3 = grow("three", 100, "other");
        assert_eq!(flags(&v3), [true, true, true]);
        let v4 = grow("four", 150, "three");
        assert_eq!(flags(&v4), [true, true, true]);

        // Longer, but the old part differs.
        a.open("one");
        let v5 = grow("five", 150, "changed");
        assert_eq!(flags(&v5), [true, true, true]);
    }

    #[test]
    fn large_append_is_lifted_with_the_background_hash() {
        let a = Address::new();
        let port: &dyn StoragePort = &a.repo;
        let open = |edges: &str, size| {
            port.upsert_opened_file(
                "dev-win",
                true,
                &a.uri,
                edges,
                None,
                &|_| None,
                Some(size),
                "log",
                "live.log",
                "h",
            )
            .unwrap()
        };
        let settle = |file: &str, edges: &str, content: &str, appended| {
            port.reconcile_opened_file_hash(
                "dev-win", true, &a.uri, file, edges, None, "log", "live.log", content, appended,
                "h",
            )
            .unwrap()
            .0
        };
        let v1 = open("e1", 100);
        assert_eq!(v1.replaced, None);
        // Never hashed: there is nothing to prove an append against.
        assert_eq!(open("e1b", 120).replaced, None);
        let v1 = open("e1", 100).file_id;
        settle(&v1, "e1", "one", None);
        a.mark(&v1, 1, "m");

        let v2 = open("e2", 150);
        let expected = ReplacedContent {
            size_bytes: 100,
            blake3_hex: "one".into(),
        };
        assert_eq!(v2.replaced, Some(expected.clone()));
        assert_eq!(a.marks(&v2.file_id), [("m".into(), true)]);
        // LOG-48: reopening the same appended content before the background
        // hash lands keeps the proof with the content identity.
        let reopened = open("e2", 150);
        assert_eq!(reopened.file_id, v2.file_id);
        assert_eq!(reopened.replaced, Some(expected));
        settle(&v2.file_id, "e2", "two", Some(100));
        assert_eq!(a.marks(&v2.file_id), [("m".into(), false)]);

        // Shorter content cannot continue the old one.
        assert_eq!(open("e3", 90).replaced, None);
    }

    #[test]
    fn append_proof_binds_to_actual_previous_version_across_manual_confirm() {
        // LOG-48 A -> B -> C: confirmed on B, so C's proof must be B's hash,
        // never A's (carried_from still points at the original bookmark).
        // C's prefix matches A but not B; using A would wrongly clear review.
        let a = Address::new();
        let port: &dyn StoragePort = &a.repo;
        let open = |edges: &str, size| {
            port.upsert_opened_file(
                "dev-win",
                true,
                &a.uri,
                edges,
                None,
                &|_| None,
                Some(size),
                "log",
                "live.log",
                "h",
            )
            .unwrap()
        };
        let settle = |file: &str, edges: &str, content: &str, appended| {
            port.reconcile_opened_file_hash(
                "dev-win", true, &a.uri, file, edges, None, "log", "live.log", content, appended,
                "h",
            )
            .unwrap()
            .0
        };
        let v_a = open("e-a", 100);
        settle(&v_a.file_id, "e-a", "one", None);
        a.mark(&v_a.file_id, 1, "m");

        let v_b = open("e-b", 120);
        assert_eq!(
            v_b.replaced,
            Some(ReplacedContent {
                size_bytes: 100,
                blake3_hex: "one".into()
            })
        );
        settle(&v_b.file_id, "e-b", "two", None);
        assert_eq!(a.marks(&v_b.file_id), [("m".into(), true)]);
        let carried = a.repo.list_bookmarks(&v_b.file_id).unwrap()[0].clone();
        a.intent(&v_b.file_id, BookmarkIntent::Confirm { id: carried.id });
        assert_eq!(a.marks(&v_b.file_id), [("m".into(), false)]);

        let v_c = open("e-c", 150);
        let proof_b = ReplacedContent {
            size_bytes: 120,
            blake3_hex: "two".into(),
        };
        assert_eq!(v_c.replaced, Some(proof_b.clone()));
        // Double-open before C's background hash lands: still B, not A.
        let reopened = open("e-c", 150);
        assert_eq!(reopened.file_id, v_c.file_id);
        assert_eq!(reopened.replaced, Some(proof_b));
        // Prefix matches A only, so no append proof against B: stays flagged.
        settle(&v_c.file_id, "e-c", "three", None);
        assert_eq!(a.marks(&v_c.file_id), [("m".into(), true)]);
    }

    #[test]
    fn unknown_review_basis_yields_no_append_proof() {
        // Rows flagged before V006 have no recorded predecessor; reopening
        // must not guess one from carried_from.
        let a = Address::new();
        let port: &dyn StoragePort = &a.repo;
        let open = |edges: &str, size| {
            port.upsert_opened_file(
                "dev-win",
                true,
                &a.uri,
                edges,
                None,
                &|_| None,
                Some(size),
                "log",
                "live.log",
                "h",
            )
            .unwrap()
        };
        let v1 = open("e1", 100);
        port.reconcile_opened_file_hash(
            "dev-win",
            true,
            &a.uri,
            &v1.file_id,
            "e1",
            None,
            "log",
            "live.log",
            "one",
            None,
            "h",
        )
        .unwrap();
        a.mark(&v1.file_id, 1, "m");
        let v2 = open("e2", 150);
        assert!(v2.replaced.is_some());
        a.repo
            .lock_writer()
            .execute("UPDATE bookmarks SET review_basis_file_id = NULL", [])
            .unwrap();
        assert_eq!(open("e2", 150).replaced, None);
        assert_eq!(a.marks(&v2.file_id), [("m".into(), true)]);
    }

    #[test]
    fn unknown_file_size_does_not_detach_binding() {
        let dir = std::env::temp_dir().join(format!("omniview_size_none_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let repo = StorageRepo::open(&dir.join("omniview.db")).unwrap();
        let uri = ResourceUri::parse("file:///D:/logs/s.log").unwrap();
        let first = repo
            .upsert_opened_file(
                "dev-win",
                &uri,
                "fp_s",
                None,
                Some(2048),
                "log",
                "s.log",
                "h1",
            )
            .unwrap();
        // Reopen with unknown size: same identity, binding kept.
        let second = repo
            .upsert_opened_file("dev-win", &uri, "fp_s", None, None, "log", "s.log", "h2")
            .unwrap();
        assert_eq!(first.file_id, second.file_id);
        assert_eq!(repo.list_recent_files("dev-win", 10).unwrap().len(), 1);
        drop(repo);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn relocate_device_bindings_handles_single_file_and_dir_prefix_with_wildcards() {
        let dir = std::env::temp_dir().join(format!("omniview_relocate_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let repo = StorageRepo::open(&dir.join("omniview.db")).unwrap();

        let f_old = ResourceUri::parse("file:///D:/work/old.txt").unwrap();
        let f_new = ResourceUri::parse("file:///D:/work/renamed.txt").unwrap();
        let f_target = ResourceUri::parse("file:///D:/work/renamed.txt").unwrap();
        let rec_old = repo
            .upsert_opened_file(
                "dev-1",
                &f_old,
                "fp_old",
                Some("aa"),
                Some(10),
                "txt",
                "old.txt",
                "h1",
            )
            .unwrap();
        let rec_displaced = repo
            .upsert_opened_file(
                "dev-1",
                &f_target,
                "fp_disp",
                Some("bb"),
                Some(20),
                "txt",
                "renamed.txt",
                "h2",
            )
            .unwrap();
        repo.upsert_bookmark(
            &rec_old.file_id,
            "dev-1",
            None,
            "keep-bm",
            &AnchorCoordinate::TextByteRange {
                start_byte: 0,
                end_byte: 5,
                line_hint: Some(1),
            },
            "h3",
        )
        .unwrap();
        let epoch = repo.begin_reading_epoch("dev-1").unwrap();
        repo.save_reading_state(
            &rec_old.file_id,
            "dev-1",
            ReadingOrder {
                write_epoch: epoch,
                action_seq: 1,
            },
            Some(&AnchorCoordinate::TextByteRange {
                start_byte: 2,
                end_byte: 4,
                line_hint: Some(1),
            }),
            1.25,
            None,
            "h4",
        )
        .unwrap();

        let count = repo
            .relocate_device_bindings("dev-1", &f_old, &f_new, false, "h5")
            .unwrap();
        assert_eq!(count, 1);

        let recents = repo.list_recent_files("dev-1", 10).unwrap();
        let moved = recents
            .iter()
            .find(|r| r.file_id == rec_old.file_id)
            .unwrap();
        assert_eq!(moved.local_uri, f_new.as_str());
        assert_eq!(moved.display_name, "renamed.txt");
        assert!(recents.iter().all(|r| r.file_id != rec_displaced.file_id));
        assert_eq!(repo.list_bookmarks(&rec_old.file_id).unwrap().len(), 1);
        assert_eq!(
            repo.get_reading_state(&rec_old.file_id, "dev-1")
                .unwrap()
                .unwrap()
                .1,
            1.25
        );

        // Directory prefix with SQL LIKE wildcard characters (`%`, `_`).
        let d_child = ResourceUri::parse("file:///D:/a%25_b/sub/doc.txt").unwrap();
        let d_other = ResourceUri::parse("file:///D:/aX_b/sub/doc.txt").unwrap();
        let d_from = ResourceUri::parse("file:///D:/a%25_b/").unwrap();
        let d_to = ResourceUri::parse("file:///D:/moved_dir/").unwrap();
        let r_child = repo
            .upsert_opened_file(
                "dev-1",
                &d_child,
                "fp_c",
                Some("cc"),
                Some(5),
                "txt",
                "doc.txt",
                "h6",
            )
            .unwrap();
        let r_other = repo
            .upsert_opened_file(
                "dev-1",
                &d_other,
                "fp_o",
                Some("dd"),
                Some(6),
                "txt",
                "doc.txt",
                "h7",
            )
            .unwrap();

        let moved_dir_count = repo
            .relocate_device_bindings("dev-1", &d_from, &d_to, true, "h8")
            .unwrap();
        assert_eq!(moved_dir_count, 1);
        let recents2 = repo.list_recent_files("dev-1", 10).unwrap();
        assert_eq!(
            recents2
                .iter()
                .find(|r| r.file_id == r_child.file_id)
                .unwrap()
                .local_uri,
            "file:///D:/moved_dir/sub/doc.txt"
        );
        assert_eq!(
            recents2
                .iter()
                .find(|r| r.file_id == r_other.file_id)
                .unwrap()
                .local_uri,
            d_other.as_str()
        );

        drop(repo);
        let _ = fs::remove_dir_all(&dir);
    }
}
