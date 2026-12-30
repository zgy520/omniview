//! Headless lightweight text editor domain (ADR-024 / P2-04).
//!
//! Strictly decoupled from `omniview-viewer-text`, `omniview-vfs`, and any
//! platform/UI framework. All filesystem I/O goes through [`EditorFsPort`].

mod diagnostics;
mod diff;
mod encoding;
mod markdown;
mod pasted_image;
mod recovery;

pub use diagnostics::{format_json, validate_config};
pub use diff::compute_line_diff;
pub use encoding::{
    decode_text, detect_encoding, detect_line_ending, encode_text, normalize_to_lf,
};
pub use markdown::render_markdown_preview;
pub use pasted_image::{save_pasted_image, MAX_PASTED_IMAGE_BYTES};

use omniview_core::{
    normalize_uri_for_compare, relocate_uri, uri_matches_target, AppError, EditorCreateDraftArgs,
    EditorDiffWithDiskArgs, EditorDiffWithDiskResult, EditorEncoding, EditorFormatJsonArgs,
    EditorFormatJsonResult, EditorFsPort, EditorLineEnding, EditorOpenFileArgs, EditorRecoveryItem,
    EditorRecoveryWriteArgs, EditorRenderMarkdownArgs, EditorRenderMarkdownResult, EditorSaveArgs,
    EditorSaveAsArgs, EditorSavePastedImageResult, EditorSaveResult, EditorSaveStatus,
    EditorSessionSnapshot, EditorStatSnapshot, EditorValidateConfigArgs,
    EditorValidateConfigResult, ErrorCode, LiveResourceStat, ResourceMutationKind, ResourceUri,
    TextEditorPort, MAX_LIGHTWEIGHT_EDIT_BYTES,
};
use std::collections::HashMap;
use std::io::Read;
use std::sync::{Arc, Mutex};

const MAX_CONFLICT_DIFF_ROWS: usize = 400;

/// What a save may replace.
#[derive(Clone, Copy)]
enum Expected {
    Anything,
    Absent,
    Version(LiveResourceStat),
}

impl Expected {
    fn from_baseline(baseline: Option<LiveResourceStat>) -> Self {
        baseline.map_or(Self::Absent, Self::Version)
    }
}

struct LiveEditorDraft {
    layout: encoding::FileLayout,
    uri: Option<ResourceUri>,
    title: String,
    baseline: Option<LiveResourceStat>,
    /// The version last shown as a conflict, which is all that overwriting may replace.
    reviewed: Option<(ResourceUri, Expected)>,
    recovery_draft_id: Option<String>,
}

/// Stateful coordinator implementing [`TextEditorPort`].
pub struct TextEditorService {
    fs: Arc<dyn EditorFsPort>,
    app_data_dir_uri: ResourceUri,
    sessions: Mutex<HashMap<String, LiveEditorDraft>>,
}

impl TextEditorService {
    pub fn new(fs: Arc<dyn EditorFsPort>, app_data_dir_uri: ResourceUri) -> Self {
        Self {
            fs,
            app_data_dir_uri,
            sessions: Mutex::new(HashMap::new()),
        }
    }

    fn read_file_bytes_bounded(
        &self,
        uri: &ResourceUri,
    ) -> Result<(Vec<u8>, Option<LiveResourceStat>), AppError> {
        let handle = self.fs.open_read(uri)?;
        if let Some(size) = handle.size_bytes() {
            if size > MAX_LIGHTWEIGHT_EDIT_BYTES {
                return Err(AppError::new(
                    ErrorCode::InternalError,
                    serde_json::json!({
                        "reason": "file_too_large",
                        "size_bytes": size,
                        "limit_bytes": MAX_LIGHTWEIGHT_EDIT_BYTES,
                    }),
                    true,
                ));
            }
        }
        let stat = handle.live_stat().ok().flatten();
        let mut reader = handle.open_reader()?;
        let mut buf = Vec::new();
        reader
            .by_ref()
            .take(MAX_LIGHTWEIGHT_EDIT_BYTES.saturating_add(1))
            .read_to_end(&mut buf)
            .map_err(|e| AppError::internal(format!("editor read error: {}", e.kind())))?;
        if buf.len() as u64 > MAX_LIGHTWEIGHT_EDIT_BYTES {
            return Err(AppError::new(
                ErrorCode::InternalError,
                serde_json::json!({
                    "reason": "file_too_large",
                    "limit_bytes": MAX_LIGHTWEIGHT_EDIT_BYTES,
                }),
                true,
            ));
        }
        Ok((buf, stat))
    }

    /// Reads the version to show as a conflict and remembers it as the one the user reviewed.
    /// A file that is there but cannot be read is an error: shown as empty text, it would
    /// invite the user to overwrite content they never saw.
    fn review_disk(
        &self,
        draft_id: &str,
        uri: &ResourceUri,
        preferred_enc: EditorEncoding,
    ) -> Result<(String, Option<EditorStatSnapshot>), AppError> {
        let (text, stat, expected) = match self.read_file_bytes_bounded(uri) {
            Ok((bytes, stat)) => {
                let disk_enc = detect_encoding(&bytes).unwrap_or(preferred_enc);
                let text = normalize_to_lf(&decode_text(&bytes, disk_enc));
                (
                    text,
                    stat,
                    stat.map_or(Expected::Anything, Expected::Version),
                )
            }
            Err(err) if err.code == ErrorCode::FileNotFound => {
                (String::new(), None, Expected::Absent)
            }
            Err(err) => {
                return Err(AppError::new(
                    err.code,
                    serde_json::json!({ "reason": "conflict_disk_unreadable" }),
                    true,
                ))
            }
        };
        if let Some(draft) = self
            .sessions
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get_mut(draft_id)
        {
            draft.reviewed = Some((uri.clone(), expected));
        }
        Ok((text, stat.as_ref().map(EditorStatSnapshot::from)))
    }

    fn write_target(
        &self,
        uri: &ResourceUri,
        bytes: &[u8],
        expected: Expected,
    ) -> Result<LiveResourceStat, AppError> {
        match expected {
            Expected::Anything => self.fs.write_atomic(uri, bytes, None),
            Expected::Version(stat) => self.fs.write_atomic(uri, bytes, Some(&stat)),
            Expected::Absent => self.fs.create_atomic(uri, bytes),
        }
    }

    fn is_conflict_error(err: &AppError, expected: Expected) -> bool {
        match expected {
            Expected::Anything => false,
            Expected::Absent => err.params["reason"] == "write_conflict",
            Expected::Version(_) => {
                err.params["reason"] == "write_conflict" || err.code == ErrorCode::FileNotFound
            }
        }
    }
}

impl TextEditorPort for TextEditorService {
    fn open_file(&self, args: EditorOpenFileArgs) -> Result<EditorSessionSnapshot, AppError> {
        let uri = ResourceUri::parse(&args.uri)?;
        let entry = self.fs.stat(&uri)?;
        if let Some(size) = entry.size_bytes {
            if size > MAX_LIGHTWEIGHT_EDIT_BYTES {
                return Err(AppError::new(
                    ErrorCode::InternalError,
                    serde_json::json!({
                        "reason": "file_too_large",
                        "size_bytes": size,
                        "limit_bytes": MAX_LIGHTWEIGHT_EDIT_BYTES,
                    }),
                    true,
                ));
            }
        }
        let (bytes, baseline) = self.read_file_bytes_bounded(&uri)?;
        let encoding = match args.preferred_encoding {
            Some(EditorEncoding::Utf8) if bytes.starts_with(&[0xef, 0xbb, 0xbf]) => {
                EditorEncoding::Utf8Bom
            }
            Some(enc) => enc,
            None => detect_encoding(&bytes)?,
        };
        let decoded = encoding::decode_checked(&bytes, encoding)?;
        let line_ending = detect_line_ending(&decoded);
        let content = normalize_to_lf(&decoded);
        let draft_id = uuid::Uuid::now_v7().to_string();
        let title = uri.last_segment().unwrap_or_else(|| entry.name.clone());
        let size_bytes = bytes.len() as u64;

        let layout = encoding::FileLayout::capture(&bytes, &decoded, encoding, line_ending);
        let mixed_line_endings = layout.is_mixed();
        self.sessions
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(
                draft_id.clone(),
                LiveEditorDraft {
                    layout,
                    uri: Some(uri.clone()),
                    title: title.clone(),
                    baseline,
                    reviewed: None,
                    recovery_draft_id: None,
                },
            );

        Ok(EditorSessionSnapshot {
            draft_id,
            uri: Some(uri.as_str().to_string()),
            title,
            content,
            encoding,
            line_ending,
            baseline: baseline.as_ref().map(EditorStatSnapshot::from),
            initial_line: args.initial_line,
            size_bytes,
            mixed_line_endings,
        })
    }

    fn create_draft(
        &self,
        mut args: EditorCreateDraftArgs,
    ) -> Result<EditorSessionSnapshot, AppError> {
        let recovery_id = args.recovery_draft_id.take();
        // Restore one verified envelope. Never mix an old banner's URI or text
        // with a baseline fetched from a newer WAL or from the current disk.
        let recovered_baseline = if let Some(id) = &recovery_id {
            let (saved, baseline) =
                recovery::restore(self.fs.as_ref(), &self.app_data_dir_uri, id)?;
            args.title = Some(saved.title);
            args.uri = saved.uri;
            args.initial_text = Some(saved.content);
            args.encoding = Some(saved.encoding);
            args.line_ending = Some(saved.line_ending);
            baseline
        } else {
            None
        };
        let parsed_uri = args
            .uri
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(ResourceUri::parse)
            .transpose()?;
        let baseline = if recovery_id.is_some() {
            recovered_baseline
        } else {
            parsed_uri
                .as_ref()
                .and_then(|u| self.fs.open_read(u).ok())
                .and_then(|h| h.live_stat().ok().flatten())
        };
        let draft_id = recovery_id
            .clone()
            .unwrap_or_else(|| uuid::Uuid::now_v7().to_string());
        let title = args
            .title
            .or_else(|| parsed_uri.as_ref().and_then(|u| u.last_segment()))
            .unwrap_or_else(|| "untitled.txt".to_string());
        let mut content = args.initial_text.unwrap_or_default();
        if content.contains('\r') {
            content = normalize_to_lf(&content);
        }
        let encoding = args.encoding.unwrap_or(EditorEncoding::Utf8);
        let line_ending = args.line_ending.unwrap_or(EditorLineEnding::Lf);
        let size_bytes = content.len() as u64;
        let layout = parsed_uri
            .as_ref()
            .filter(|_| recovery_id.is_some())
            .and_then(|u| self.read_file_bytes_bounded(u).ok())
            .and_then(|(bytes, stat)| {
                if stat != baseline {
                    return None;
                }
                let enc = detect_encoding(&bytes).ok()?;
                let text = encoding::decode_checked(&bytes, enc).ok()?;
                Some(encoding::FileLayout::capture(
                    &bytes,
                    &text,
                    enc,
                    detect_line_ending(&text),
                ))
            })
            .unwrap_or_default();

        let mixed_line_endings = layout.is_mixed();
        {
            let mut sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            if sessions.contains_key(&draft_id) {
                return Err(AppError::internal("editor_recovery_in_use"));
            }
            sessions.insert(
                draft_id.clone(),
                LiveEditorDraft {
                    layout,
                    uri: parsed_uri.clone(),
                    title: title.clone(),
                    baseline,
                    reviewed: None,
                    recovery_draft_id: recovery_id,
                },
            );
        }

        Ok(EditorSessionSnapshot {
            draft_id,
            uri: parsed_uri.map(|u| u.as_str().to_string()),
            title,
            content,
            encoding,
            line_ending,
            baseline: baseline.as_ref().map(EditorStatSnapshot::from),
            initial_line: None,
            size_bytes,
            mixed_line_endings,
        })
    }

    fn save(&self, args: EditorSaveArgs) -> Result<EditorSaveResult, AppError> {
        let (uri, title, expected, layout) = {
            let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            let draft = sessions
                .get(&args.draft_id)
                .ok_or_else(|| AppError::internal("editor_draft_not_found"))?;
            let uri = draft
                .uri
                .clone()
                .ok_or_else(|| AppError::internal("editor_draft_has_no_uri"))?;
            // Without a review there is nothing to overwrite yet: the conflict is shown first.
            let expected = draft
                .reviewed
                .as_ref()
                .filter(|(shown, _)| args.force_overwrite && *shown == uri)
                .map_or_else(
                    || Expected::from_baseline(draft.baseline),
                    |(_, version)| *version,
                );
            (uri, draft.title.clone(), expected, draft.layout.clone())
        };

        let normalize_eol = args.normalize_line_endings.unwrap_or(false);
        let bytes = layout.encode_with_options(
            &args.content,
            args.encoding,
            args.line_ending,
            normalize_eol,
        );
        if bytes.len() as u64 > MAX_LIGHTWEIGHT_EDIT_BYTES {
            return Err(AppError::new(
                ErrorCode::InternalError,
                serde_json::json!({
                    "reason": "file_too_large",
                    "size_bytes": bytes.len() as u64,
                    "limit_bytes": MAX_LIGHTWEIGHT_EDIT_BYTES,
                }),
                true,
            ));
        }

        match self.write_target(&uri, &bytes, expected) {
            Ok(new_stat) => {
                let linked_recovery = {
                    let mut sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
                    if let Some(draft) = sessions.get_mut(&args.draft_id) {
                        draft.baseline = Some(new_stat);
                        draft.reviewed = None;
                        draft
                            .layout
                            .saved(args.encoding, args.line_ending, normalize_eol);
                        draft.recovery_draft_id.take()
                    } else {
                        None
                    }
                };
                let _ = recovery::discard_recovery(
                    self.fs.as_ref(),
                    &self.app_data_dir_uri,
                    &args.draft_id,
                );
                if let Some(rec_id) = linked_recovery {
                    if rec_id != args.draft_id {
                        let _ = recovery::discard_recovery(
                            self.fs.as_ref(),
                            &self.app_data_dir_uri,
                            &rec_id,
                        );
                    }
                }
                Ok(EditorSaveResult {
                    status: EditorSaveStatus::Saved,
                    uri: uri.as_str().to_string(),
                    title,
                    size_bytes: bytes.len() as u64,
                    baseline: Some(EditorStatSnapshot::from(&new_stat)),
                    conflict_diff: Vec::new(),
                    conflict_truncated: false,
                })
            }
            Err(err) if Self::is_conflict_error(&err, expected) => {
                let (disk_text, disk_stat) =
                    self.review_disk(&args.draft_id, &uri, args.encoding)?;
                let local_lf = normalize_to_lf(&args.content);
                let (conflict_diff, conflict_truncated) =
                    compute_line_diff(&disk_text, &local_lf, MAX_CONFLICT_DIFF_ROWS);
                Ok(EditorSaveResult {
                    status: EditorSaveStatus::Conflict,
                    uri: uri.as_str().to_string(),
                    title,
                    size_bytes: bytes.len() as u64,
                    baseline: disk_stat,
                    conflict_diff,
                    conflict_truncated,
                })
            }
            Err(err) => Err(err),
        }
    }

    fn save_as(&self, args: EditorSaveAsArgs) -> Result<EditorSaveResult, AppError> {
        let target_uri = ResourceUri::parse(&args.target_uri)?;
        let title = target_uri
            .last_segment()
            .unwrap_or_else(|| "untitled.txt".to_string());
        let layout = self
            .sessions
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&args.draft_id)
            .map(|d| d.layout.clone())
            .unwrap_or_default();
        let normalize_eol = args.normalize_line_endings.unwrap_or(false);
        let bytes = layout.encode_with_options(
            &args.content,
            args.encoding,
            args.line_ending,
            normalize_eol,
        );
        if bytes.len() as u64 > MAX_LIGHTWEIGHT_EDIT_BYTES {
            return Err(AppError::new(
                ErrorCode::InternalError,
                serde_json::json!({
                    "reason": "file_too_large",
                    "size_bytes": bytes.len() as u64,
                    "limit_bytes": MAX_LIGHTWEIGHT_EDIT_BYTES,
                }),
                true,
            ));
        }

        let expected = {
            let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            let draft = sessions.get(&args.draft_id);
            let same_as_current = draft.and_then(|d| d.uri.as_ref()).is_some_and(|cur| {
                normalize_uri_for_compare(cur.as_str())
                    == normalize_uri_for_compare(target_uri.as_str())
            });
            let reviewed = draft
                .and_then(|d| d.reviewed.as_ref())
                .filter(|(shown, _)| args.force_overwrite && *shown == target_uri);
            match reviewed {
                Some((_, version)) => *version,
                None if same_as_current => Expected::from_baseline(draft.and_then(|d| d.baseline)),
                // Another file, whose replacement the system dialog has already confirmed.
                None if args.force_overwrite => Expected::Anything,
                None => Expected::Absent,
            }
        };
        let new_stat = match self.write_target(&target_uri, &bytes, expected) {
            Ok(stat) => stat,
            Err(err) if Self::is_conflict_error(&err, expected) => {
                let (disk_text, disk_stat) =
                    self.review_disk(&args.draft_id, &target_uri, args.encoding)?;
                let local_lf = normalize_to_lf(&args.content);
                let (conflict_diff, conflict_truncated) =
                    compute_line_diff(&disk_text, &local_lf, MAX_CONFLICT_DIFF_ROWS);
                return Ok(EditorSaveResult {
                    status: EditorSaveStatus::Conflict,
                    uri: target_uri.as_str().to_string(),
                    title,
                    size_bytes: bytes.len() as u64,
                    baseline: disk_stat,
                    conflict_diff,
                    conflict_truncated,
                });
            }
            Err(err) => return Err(err),
        };
        let linked_recovery = {
            let mut sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            let entry = sessions
                .entry(args.draft_id.clone())
                .or_insert_with(|| LiveEditorDraft {
                    layout,
                    uri: None,
                    title: title.clone(),
                    baseline: None,
                    reviewed: None,
                    recovery_draft_id: None,
                });
            entry.uri = Some(target_uri.clone());
            entry.title = title.clone();
            entry.baseline = Some(new_stat);
            entry.reviewed = None;
            entry
                .layout
                .saved(args.encoding, args.line_ending, normalize_eol);
            entry.recovery_draft_id.take()
        };
        let _ =
            recovery::discard_recovery(self.fs.as_ref(), &self.app_data_dir_uri, &args.draft_id);
        if let Some(rec_id) = linked_recovery {
            if rec_id != args.draft_id {
                let _ =
                    recovery::discard_recovery(self.fs.as_ref(), &self.app_data_dir_uri, &rec_id);
            }
        }
        Ok(EditorSaveResult {
            status: EditorSaveStatus::Saved,
            uri: target_uri.as_str().to_string(),
            title,
            size_bytes: bytes.len() as u64,
            baseline: Some(EditorStatSnapshot::from(&new_stat)),
            conflict_diff: Vec::new(),
            conflict_truncated: false,
        })
    }

    fn diff_with_disk(
        &self,
        args: EditorDiffWithDiskArgs,
    ) -> Result<EditorDiffWithDiskResult, AppError> {
        let (uri, layout) = {
            let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            let draft = sessions
                .get(&args.draft_id)
                .ok_or_else(|| AppError::internal("editor_draft_not_found"))?;
            (
                draft
                    .uri
                    .clone()
                    .ok_or_else(|| AppError::unsupported_operation("editor_diff_no_disk_file"))?,
                draft.layout.clone(),
            )
        };
        let local_lf = normalize_to_lf(&args.content);
        let local_bytes = layout.encode_with_options(
            &local_lf,
            args.encoding,
            args.line_ending,
            args.normalize_line_endings.unwrap_or(false),
        );
        match self.read_file_bytes_bounded(&uri) {
            Ok((disk_bytes, _)) => {
                let disk_enc = detect_encoding(&disk_bytes).unwrap_or(args.encoding);
                let disk_text = normalize_to_lf(&decode_text(&disk_bytes, disk_enc));
                let has_changes = disk_bytes != local_bytes || disk_text != local_lf;
                if !has_changes {
                    return Ok(EditorDiffWithDiskResult {
                        has_changes: false,
                        disk_missing: false,
                        rows: Vec::new(),
                        truncated: false,
                    });
                }
                if disk_text == local_lf {
                    return Ok(EditorDiffWithDiskResult {
                        has_changes: true,
                        disk_missing: false,
                        rows: Vec::new(),
                        truncated: false,
                    });
                }
                let (rows, truncated) =
                    compute_line_diff(&disk_text, &local_lf, MAX_CONFLICT_DIFF_ROWS);
                Ok(EditorDiffWithDiskResult {
                    has_changes: true,
                    disk_missing: false,
                    rows,
                    truncated,
                })
            }
            Err(err) if err.code == ErrorCode::FileNotFound => {
                let (rows, truncated) = compute_line_diff("", &local_lf, MAX_CONFLICT_DIFF_ROWS);
                Ok(EditorDiffWithDiskResult {
                    has_changes: true,
                    disk_missing: true,
                    rows,
                    truncated,
                })
            }
            Err(err) => Err(err),
        }
    }

    fn write_recovery(&self, mut args: EditorRecoveryWriteArgs) -> Result<(), AppError> {
        let baseline = {
            let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            sessions.get(&args.draft_id).and_then(|draft| {
                args.uri = draft.uri.as_ref().map(|uri| uri.as_str().to_owned());
                args.title.clone_from(&draft.title);
                draft.baseline.as_ref().map(EditorStatSnapshot::from)
            })
        };
        recovery::write_recovery(self.fs.as_ref(), &self.app_data_dir_uri, args, baseline)
    }

    fn list_recoveries(&self) -> Result<Vec<EditorRecoveryItem>, AppError> {
        let exclude: std::collections::BTreeSet<String> = {
            let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            let mut ids = std::collections::BTreeSet::new();
            for (draft_id, draft) in sessions.iter() {
                ids.insert(draft_id.clone());
                if let Some(ref rec_id) = draft.recovery_draft_id {
                    ids.insert(rec_id.clone());
                }
            }
            ids
        };
        recovery::list_recoveries(self.fs.as_ref(), &self.app_data_dir_uri, &exclude)
    }

    fn discard_recovery(&self, draft_id: &str) -> Result<(), AppError> {
        recovery::discard_recovery(self.fs.as_ref(), &self.app_data_dir_uri, draft_id)
    }

    fn close_draft(&self, draft_id: &str) -> Result<(), AppError> {
        self.sessions
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(draft_id);
        Ok(())
    }

    fn on_resource_mutated(
        &self,
        kind: ResourceMutationKind,
        old_uri: &ResourceUri,
        target_uri: Option<&ResourceUri>,
        is_dir: bool,
    ) {
        let mut relocated_wals: Vec<(String, Option<String>, String)> = Vec::new();
        {
            let mut sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            match kind {
                ResourceMutationKind::Renamed | ResourceMutationKind::Moved => {
                    let Some(dest) = target_uri else { return };
                    for (draft_id, draft) in sessions.iter_mut() {
                        let Some(cur) = draft.uri.as_ref() else {
                            continue;
                        };
                        if let Some(relocated) = relocate_uri(cur, old_uri, dest, is_dir) {
                            let next_title = relocated
                                .last_segment()
                                .unwrap_or_else(|| draft.title.clone());
                            draft.title = next_title.clone();
                            draft.uri = Some(relocated.clone());
                            relocated_wals.push((
                                draft_id.clone(),
                                Some(relocated.as_str().to_string()),
                                next_title,
                            ));
                        }
                    }
                }
                ResourceMutationKind::Deleted => {
                    for (id, draft) in sessions.iter_mut() {
                        let Some(cur) = draft.uri.as_ref() else {
                            continue;
                        };
                        let affected = uri_matches_target(cur.as_str(), old_uri.as_str(), is_dir);
                        if affected {
                            // A later rename at this address may belong to a different file.
                            draft.uri = None;
                            draft.baseline = None;
                            relocated_wals.push((id.clone(), None, draft.title.clone()));
                        }
                    }
                }
                ResourceMutationKind::Created | ResourceMutationKind::Copied => {}
            }
        }
        for (draft_id, next_uri, next_title) in relocated_wals {
            recovery::update_recovery_uri(
                self.fs.as_ref(),
                &self.app_data_dir_uri,
                &draft_id,
                next_uri.as_deref(),
                &next_title,
            );
        }
    }

    fn validate_config(
        &self,
        args: EditorValidateConfigArgs,
    ) -> Result<EditorValidateConfigResult, AppError> {
        Ok(diagnostics::validate_config(args.kind, &args.content))
    }

    fn format_json(&self, args: EditorFormatJsonArgs) -> Result<EditorFormatJsonResult, AppError> {
        diagnostics::format_json(&args.content, args.minify)
    }

    fn render_markdown_preview(
        &self,
        args: EditorRenderMarkdownArgs,
    ) -> Result<EditorRenderMarkdownResult, AppError> {
        Ok(markdown::render_markdown_preview(&args.content))
    }

    fn save_pasted_image(
        &self,
        doc_uri: &str,
        bytes: &[u8],
    ) -> Result<EditorSavePastedImageResult, AppError> {
        pasted_image::save_pasted_image(self.fs.as_ref(), doc_uri, bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_core::{
        DirChildAttrs, EditorDiffRowKind, ReadSeek, ResourceHandle, ResourceKind, VfsEntry,
    };
    use std::io::Cursor;

    struct MemFile {
        bytes: Vec<u8>,
        version: u64,
    }

    struct MemHandle {
        uri: ResourceUri,
        bytes: Vec<u8>,
        version: u64,
    }

    impl ResourceHandle for MemHandle {
        fn uri(&self) -> &ResourceUri {
            &self.uri
        }
        fn try_local_path(&self) -> Option<&std::path::Path> {
            None
        }
        fn size_bytes(&self) -> Option<u64> {
            Some(self.bytes.len() as u64)
        }
        fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
            Ok(Box::new(Cursor::new(self.bytes.clone())))
        }
        fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
            Ok(Box::new(Cursor::new(self.bytes.clone())))
        }
        fn live_stat(&self) -> Result<Option<LiveResourceStat>, AppError> {
            Ok(Some(LiveResourceStat {
                size_bytes: self.bytes.len() as u64,
                modified_unix_nanos: Some(self.version as u128),
                created_unix_nanos: Some(1),
            }))
        }
    }

    #[derive(Default)]
    struct MockEditorFs {
        files: Mutex<HashMap<String, MemFile>>,
    }

    impl MockEditorFs {
        fn put(&self, uri: &str, bytes: Vec<u8>) {
            let mut map = self.files.lock().unwrap();
            let next_ver = map.get(uri).map(|f| f.version + 1).unwrap_or(1);
            map.insert(
                uri.to_string(),
                MemFile {
                    bytes,
                    version: next_ver,
                },
            );
        }
        fn get(&self, uri: &str) -> Option<Vec<u8>> {
            self.files.lock().unwrap().get(uri).map(|f| f.bytes.clone())
        }
    }

    impl EditorFsPort for MockEditorFs {
        fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError> {
            let map = self.files.lock().unwrap();
            let file = map
                .get(uri.as_str())
                .ok_or_else(|| AppError::file_not_found(uri.as_str()))?;
            Ok(VfsEntry {
                uri: uri.clone(),
                parent_uri: uri.parent_directory(),
                name: uri.last_segment().unwrap_or_default(),
                kind: ResourceKind::File,
                size_bytes: Some(file.bytes.len() as u64),
                modified_at: Some(file.version as i64),
                attrs: DirChildAttrs::default(),
                is_link: false,
            })
        }

        fn open_read(&self, uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError> {
            let map = self.files.lock().unwrap();
            let file = map
                .get(uri.as_str())
                .ok_or_else(|| AppError::file_not_found(uri.as_str()))?;
            Ok(Box::new(MemHandle {
                uri: uri.clone(),
                bytes: file.bytes.clone(),
                version: file.version,
            }))
        }

        fn create_atomic(
            &self,
            uri: &ResourceUri,
            bytes: &[u8],
        ) -> Result<LiveResourceStat, AppError> {
            let mut files = self.files.lock().unwrap();
            if files.contains_key(uri.as_str()) {
                return Err(AppError::write_conflict(uri.as_str()));
            }
            files.insert(
                uri.as_str().into(),
                MemFile {
                    bytes: bytes.to_vec(),
                    version: 1,
                },
            );
            Ok(LiveResourceStat {
                size_bytes: bytes.len() as u64,
                modified_unix_nanos: Some(1),
                created_unix_nanos: Some(1),
            })
        }

        fn write_atomic(
            &self,
            uri: &ResourceUri,
            bytes: &[u8],
            expected_stat: Option<&LiveResourceStat>,
        ) -> Result<LiveResourceStat, AppError> {
            let mut map = self.files.lock().unwrap();
            if let Some(exp) = expected_stat {
                let current = map
                    .get(uri.as_str())
                    .ok_or_else(|| AppError::file_not_found(uri.as_str()))?;
                if current.bytes.len() as u64 != exp.size_bytes
                    || Some(current.version as u128) != exp.modified_unix_nanos
                {
                    return Err(AppError::write_conflict(uri.as_str()));
                }
            }
            let next_ver = map.get(uri.as_str()).map(|f| f.version + 1).unwrap_or(1);
            map.insert(
                uri.as_str().to_string(),
                MemFile {
                    bytes: bytes.to_vec(),
                    version: next_ver,
                },
            );
            Ok(LiveResourceStat {
                size_bytes: bytes.len() as u64,
                modified_unix_nanos: Some(next_ver as u128),
                created_unix_nanos: Some(1),
            })
        }

        fn list_dir(&self, dir_uri: &ResourceUri) -> Result<Vec<VfsEntry>, AppError> {
            let prefix = dir_uri.canonical_directory()?.as_str().to_string();
            let map = self.files.lock().unwrap();
            Ok(map
                .iter()
                .filter_map(|(k, f)| {
                    let rest = k.strip_prefix(&prefix)?;
                    if rest.contains('/') {
                        return None;
                    }
                    let uri = ResourceUri::parse(k).ok()?;
                    Some(VfsEntry {
                        uri,
                        parent_uri: Some(dir_uri.clone()),
                        name: rest.to_string(),
                        kind: ResourceKind::File,
                        size_bytes: Some(f.bytes.len() as u64),
                        modified_at: Some(f.version as i64),
                        attrs: DirChildAttrs::default(),
                        is_link: false,
                    })
                })
                .collect())
        }

        fn ensure_dir(
            &self,
            parent_uri: &ResourceUri,
            name: &str,
        ) -> Result<ResourceUri, AppError> {
            let base = parent_uri.canonical_directory()?;
            ResourceUri::parse(&format!("{}{name}/", base.as_str()))
        }

        fn delete_file(&self, uri: &ResourceUri) -> Result<(), AppError> {
            self.files
                .lock()
                .unwrap()
                .remove(uri.as_str())
                .map(|_| ())
                .ok_or_else(|| AppError::file_not_found(uri.as_str()))
        }
    }

    #[test]
    fn editable_layout_preserves_mixed_endings_and_bomless_utf16() {
        let text = "ab\r\ncd\nef\rgh\r\n";
        for enc in [EditorEncoding::Utf16Le, EditorEncoding::Utf16Be] {
            let bytes = if enc == EditorEncoding::Utf16Le {
                text.encode_utf16()
                    .flat_map(u16::to_le_bytes)
                    .collect::<Vec<_>>()
            } else {
                text.encode_utf16()
                    .flat_map(u16::to_be_bytes)
                    .collect::<Vec<_>>()
            };
            let decoded = encoding::decode_checked(&bytes, enc).unwrap();
            let eol = detect_line_ending(&decoded);
            let layout = encoding::FileLayout::capture(&bytes, &decoded, enc, eol);
            let normalized = normalize_to_lf(&decoded);
            assert_eq!(layout.encode(&normalized, enc, eol), bytes);
            assert_eq!(
                layout.encode(&normalized, EditorEncoding::Utf8, EditorLineEnding::Lf),
                normalized.as_bytes()
            );
        }
        assert!(encoding::decode_checked(b"\xef\xbb\xbfA\xfe", EditorEncoding::Utf8Bom).is_err());
        assert!(encoding::decode_checked(b"\xff\xfe\x01", EditorEncoding::Utf16Le).is_err());
        assert!(encoding::decode_checked("�".as_bytes(), EditorEncoding::Utf8).is_ok());
    }

    #[test]
    fn encoding_and_line_ending_round_trips() {
        let sample = "你好，欢迎使用 OmniView 轻量编辑器，支持简体中文编码保真。\nline2\nline3";
        for enc in [
            EditorEncoding::Utf8,
            EditorEncoding::Utf8Bom,
            EditorEncoding::Gb18030,
            EditorEncoding::Utf16Le,
            EditorEncoding::Utf16Be,
        ] {
            for eol in [
                EditorLineEnding::Lf,
                EditorLineEnding::Crlf,
                EditorLineEnding::Cr,
            ] {
                let encoded = encode_text(sample, enc, eol);
                let detected_enc = detect_encoding(&encoded).expect("detect_encoding");
                assert_eq!(detected_enc, enc, "encoding detection failed for {enc:?}");
                let decoded = decode_text(&encoded, enc);
                assert_eq!(detect_line_ending(&decoded), eol);
                assert_eq!(normalize_to_lf(&decoded), sample);
            }
        }
    }

    #[test]
    fn detect_encoding_refuses_shift_jis_instead_of_corrupting_as_gb18030() {
        // Valid Shift_JIS bytes for Japanese katakana/hiragana phrase ("こんにちは世界")
        let (sjis, _, _) = encoding_rs::SHIFT_JIS.encode("こんにちは、世界！テストデータです。");
        let err = detect_encoding(&sjis).unwrap_err();
        assert_eq!(err.params["reason"], "unsupported_editor_encoding");
    }

    #[test]
    fn create_draft_with_uri_and_recovery_id_saves_and_clears_wal() {
        let fs = Arc::new(MockEditorFs::default());
        let uri = "file:///D:/work/recovered.md";
        fs.put(uri, b"original disk".to_vec());
        let app_data = ResourceUri::parse("file:///D:/appdata/").unwrap();
        let svc = TextEditorService::new(Arc::clone(&fs) as Arc<dyn EditorFsPort>, app_data);

        let original = svc
            .open_file(EditorOpenFileArgs {
                uri: uri.to_string(),
                preferred_encoding: None,
                initial_line: None,
            })
            .unwrap();
        svc.write_recovery(EditorRecoveryWriteArgs {
            draft_id: original.draft_id.clone(),
            uri: Some(uri.to_string()),
            title: "recovered.md".to_string(),
            content: "recovered content".to_string(),
            encoding: EditorEncoding::Utf8,
            line_ending: EditorLineEnding::Lf,
        })
        .unwrap();

        svc.close_draft(&original.draft_id).unwrap();
        let snap = svc.create_draft(restore_args(&original.draft_id)).unwrap();
        assert_eq!(snap.uri.as_deref(), Some(uri));
        assert_eq!(snap.draft_id, original.draft_id);
        assert_eq!(snap.content, "recovered content");
        assert_eq!(snap.baseline, original.baseline);
        assert!(svc.create_draft(restore_args(&original.draft_id)).is_err());
        // Live session in memory must NOT reappear in list_recoveries (prevents cross-window WAL collision).
        assert!(svc.list_recoveries().unwrap().is_empty());

        let saved = svc
            .save(EditorSaveArgs {
                draft_id: snap.draft_id,
                content: "recovered content updated".to_string(),
                encoding: EditorEncoding::Utf8,
                line_ending: EditorLineEnding::Lf,
                force_overwrite: false,
                normalize_line_endings: None,
            })
            .unwrap();
        assert_eq!(saved.status, EditorSaveStatus::Saved);
        assert_eq!(fs.get(uri).unwrap(), b"recovered content updated");
        svc.close_draft(&original.draft_id).unwrap();
        assert!(svc.list_recoveries().unwrap().is_empty());
    }

    fn restore_args(id: &str) -> EditorCreateDraftArgs {
        EditorCreateDraftArgs {
            title: None,
            initial_text: None,
            encoding: None,
            line_ending: None,
            uri: None,
            recovery_draft_id: Some(id.to_string()),
        }
    }

    #[test]
    fn legacy_recovery_without_baseline_cannot_adopt_an_external_file() {
        let fs = Arc::new(MockEditorFs::default());
        let svc = TextEditorService::new(
            fs.clone(),
            ResourceUri::parse("file:///D:/appdata/").unwrap(),
        );
        let uri = "file:///D:/work/legacy.md";
        let wal = "file:///D:/appdata/recovery/legacy.wal";
        let text = "未保存🙂";
        let mut original = serde_json::json!({
            "schema_version": 1, "draft_id": "legacy", "uri": uri, "title": "legacy.md",
            "content": text, "encoding": "utf8_bom", "line_ending": "crlf", "updated_at_ms": 42,
            "content_blake3": blake3::hash(text.as_bytes()).to_hex().to_string(),
        });
        fs.put(wal, serde_json::to_vec(&original).unwrap());
        fs.put(uri, b"external".to_vec());
        let list = svc.list_recoveries().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(
            serde_json::to_value(&list[0]).unwrap(),
            serde_json::json!({"draft_id":"legacy", "title":"legacy.md", "updated_at_ms":42, "preview":""})
        );
        let snap = svc.create_draft(restore_args("legacy")).unwrap();
        assert_eq!(snap.content, text);
        assert_eq!(snap.encoding, EditorEncoding::Utf8Bom);
        assert_eq!(snap.line_ending, EditorLineEnding::Crlf);
        let result = svc
            .save(EditorSaveArgs {
                draft_id: snap.draft_id,
                content: snap.content,
                encoding: snap.encoding,
                line_ending: snap.line_ending,
                force_overwrite: false,
                normalize_line_endings: None,
            })
            .unwrap();
        assert_eq!(result.status, EditorSaveStatus::Conflict);
        assert_eq!(fs.get(uri).unwrap(), b"external");
        svc.close_draft("legacy").unwrap();
        original["content"] = "changed".into();
        fs.put(wal, serde_json::to_vec(&original).unwrap());
        assert!(svc.create_draft(restore_args("legacy")).is_err());
        assert!(svc.create_draft(restore_args("missing")).is_err());
        assert!(svc.create_draft(restore_args("../legacy")).is_err());
        assert!(fs.get(wal).is_some());
    }

    #[test]
    fn named_draft_without_baseline_cannot_overwrite_a_later_file() {
        let fs = Arc::new(MockEditorFs::default());
        let uri = "file:///D:/work/created_later.md";
        let svc = TextEditorService::new(
            fs.clone(),
            ResourceUri::parse("file:///D:/appdata/").unwrap(),
        );
        let snap = svc
            .create_draft(EditorCreateDraftArgs {
                title: None,
                initial_text: None,
                encoding: None,
                line_ending: None,
                uri: Some(uri.into()),
                recovery_draft_id: None,
            })
            .unwrap();
        assert!(snap.baseline.is_none());
        fs.put(uri, b"external".to_vec());
        let res = svc
            .save(EditorSaveArgs {
                draft_id: snap.draft_id.clone(),
                content: "local".into(),
                encoding: EditorEncoding::Utf8,
                line_ending: EditorLineEnding::Lf,
                force_overwrite: false,
                normalize_line_endings: None,
            })
            .unwrap();
        assert_eq!(res.status, EditorSaveStatus::Conflict);
        let res = svc
            .save_as(EditorSaveAsArgs {
                draft_id: snap.draft_id.clone(),
                target_uri: uri.into(),
                content: "local".into(),
                encoding: EditorEncoding::Utf8,
                line_ending: EditorLineEnding::Lf,
                force_overwrite: false,
                normalize_line_endings: None,
            })
            .unwrap();
        assert_eq!(res.status, EditorSaveStatus::Conflict);
        assert_eq!(fs.get(uri).unwrap(), b"external");

        let alternate = "file:///D:/work/alternate.md";
        fs.put(alternate, b"other".to_vec());
        let mut save_as = EditorSaveAsArgs {
            draft_id: snap.draft_id,
            target_uri: alternate.into(),
            content: "new".into(),
            encoding: EditorEncoding::Utf8,
            line_ending: EditorLineEnding::Lf,
            force_overwrite: false,
            normalize_line_endings: None,
        };
        assert_eq!(
            svc.save_as(save_as.clone()).unwrap().status,
            EditorSaveStatus::Conflict
        );
        assert_eq!(fs.get(alternate).unwrap(), b"other");
        save_as.force_overwrite = true;
        assert_eq!(
            svc.save_as(save_as).unwrap().status,
            EditorSaveStatus::Saved
        );
        assert_eq!(fs.get(alternate).unwrap(), b"new");
        assert_eq!(fs.get(uri).unwrap(), b"external");
    }

    #[test]
    fn wal_restore_preserves_pre_crash_occ_baseline_and_save_as_checks_occ() {
        let fs = Arc::new(MockEditorFs::default());
        let uri = "file:///D:/work/post_crash.md";
        fs.put(uri, b"v1".to_vec());
        let app_data = ResourceUri::parse("file:///D:/appdata/").unwrap();
        let svc = TextEditorService::new(Arc::clone(&fs) as Arc<dyn EditorFsPort>, app_data);

        let opened = svc
            .open_file(EditorOpenFileArgs {
                uri: uri.to_string(),
                preferred_encoding: None,
                initial_line: None,
            })
            .unwrap();
        svc.write_recovery(EditorRecoveryWriteArgs {
            draft_id: opened.draft_id.clone(),
            uri: Some(uri.to_string()),
            title: "post_crash.md".to_string(),
            content: "unsaved local edit".to_string(),
            encoding: EditorEncoding::Utf8,
            line_ending: EditorLineEnding::Lf,
        })
        .unwrap();
        // Simulate process restart + external edit while app was closed.
        svc.close_draft(&opened.draft_id).unwrap();
        fs.put(uri, b"external v2 edit".to_vec());

        let recs = svc.list_recoveries().unwrap();
        assert_eq!(recs.len(), 1);
        let restored = svc.create_draft(restore_args(&recs[0].draft_id)).unwrap();
        assert!(restored.baseline.is_some());
        assert_eq!(restored.baseline, opened.baseline);
        assert_eq!(restored.content, "unsaved local edit");

        let save_res = svc
            .save(EditorSaveArgs {
                draft_id: restored.draft_id.clone(),
                content: "unsaved local edit".to_string(),
                encoding: EditorEncoding::Utf8,
                line_ending: EditorLineEnding::Lf,
                force_overwrite: false,
                normalize_line_endings: None,
            })
            .unwrap();
        assert_eq!(save_res.status, EditorSaveStatus::Conflict);
        assert_eq!(fs.get(uri).unwrap(), b"external v2 edit");

        // save_as onto the same URI without force_overwrite must also detect OCC conflict.
        let save_as_res = svc
            .save_as(EditorSaveAsArgs {
                draft_id: restored.draft_id,
                target_uri: uri.to_string(),
                content: "unsaved local edit".to_string(),
                encoding: EditorEncoding::Utf8,
                line_ending: EditorLineEnding::Lf,
                force_overwrite: false,
                normalize_line_endings: None,
            })
            .unwrap();
        assert_eq!(save_as_res.status, EditorSaveStatus::Conflict);
        assert_eq!(fs.get(uri).unwrap(), b"external v2 edit");
    }

    #[test]
    fn open_file_rejects_above_16_mib_limit() {
        let fs = Arc::new(MockEditorFs::default());
        let uri = "file:///D:/work/huge.log";
        fs.put(uri, vec![b'a'; (MAX_LIGHTWEIGHT_EDIT_BYTES + 1) as usize]);
        let app_data = ResourceUri::parse("file:///D:/appdata/").unwrap();
        let svc = TextEditorService::new(fs, app_data);

        let err = svc
            .open_file(EditorOpenFileArgs {
                uri: uri.to_string(),
                preferred_encoding: None,
                initial_line: None,
            })
            .unwrap_err();
        assert_eq!(err.params["reason"], "file_too_large");
    }

    #[test]
    fn occ_save_conflict_returns_diff_and_force_overwrite_succeeds() {
        let fs = Arc::new(MockEditorFs::default());
        let uri = "file:///D:/work/app.ini";
        fs.put(uri, b"line1\nline2\nline3".to_vec());
        let app_data = ResourceUri::parse("file:///D:/appdata/").unwrap();
        let svc = TextEditorService::new(Arc::clone(&fs) as Arc<dyn EditorFsPort>, app_data);

        let snap = svc
            .open_file(EditorOpenFileArgs {
                uri: uri.to_string(),
                preferred_encoding: None,
                initial_line: Some(2),
            })
            .unwrap();
        assert_eq!(snap.encoding, EditorEncoding::Utf8);
        assert_eq!(snap.line_ending, EditorLineEnding::Lf);

        // Simulate external modification after opening.
        fs.put(uri, b"line1\nexternal\nline3".to_vec());

        let conflict = svc
            .save(EditorSaveArgs {
                draft_id: snap.draft_id.clone(),
                content: "line1\nlocal\nline3".to_string(),
                encoding: snap.encoding,
                line_ending: snap.line_ending,
                force_overwrite: false,
                normalize_line_endings: None,
            })
            .unwrap();
        assert_eq!(conflict.status, EditorSaveStatus::Conflict);
        assert!(!conflict.conflict_diff.is_empty());
        assert_eq!(fs.get(uri).unwrap(), b"line1\nexternal\nline3");

        let saved = svc
            .save(EditorSaveArgs {
                draft_id: snap.draft_id,
                content: "line1\nlocal\nline3".to_string(),
                encoding: snap.encoding,
                line_ending: snap.line_ending,
                force_overwrite: true,
                normalize_line_endings: None,
            })
            .unwrap();
        assert_eq!(saved.status, EditorSaveStatus::Saved);
        assert_eq!(fs.get(uri).unwrap(), b"line1\nlocal\nline3");
    }

    #[test]
    fn force_overwrite_only_replaces_the_version_that_was_shown() {
        let fs = Arc::new(MockEditorFs::default());
        let uri = "file:///D:/work/app.ini";
        fs.put(uri, b"opened".to_vec());
        let svc = TextEditorService::new(
            Arc::clone(&fs) as Arc<dyn EditorFsPort>,
            ResourceUri::parse("file:///D:/appdata/").unwrap(),
        );
        let snap = svc
            .open_file(EditorOpenFileArgs {
                uri: uri.to_string(),
                preferred_encoding: None,
                initial_line: None,
            })
            .unwrap();
        let save = |force_overwrite| {
            svc.save(EditorSaveArgs {
                draft_id: snap.draft_id.clone(),
                content: "local".into(),
                encoding: snap.encoding,
                line_ending: snap.line_ending,
                force_overwrite,
                normalize_line_endings: None,
            })
        };
        let shown = |res: &EditorSaveResult| {
            res.conflict_diff
                .iter()
                .any(|row| row.text.contains("third"))
        };

        fs.put(uri, b"second version".to_vec());
        assert_eq!(save(false).unwrap().status, EditorSaveStatus::Conflict);
        // Changed again while the user was reading the difference.
        fs.put(uri, b"a third version".to_vec());
        let again = save(true).unwrap();
        assert_eq!(again.status, EditorSaveStatus::Conflict);
        assert!(shown(&again), "the newer text must be shown");
        assert_eq!(fs.get(uri).unwrap(), b"a third version");
        assert_eq!(save(true).unwrap().status, EditorSaveStatus::Saved);
        assert_eq!(fs.get(uri).unwrap(), b"local");

        // Save As goes through the same review.
        let other = "file:///D:/work/other.ini";
        fs.put(other, b"theirs".to_vec());
        let save_as = |force_overwrite| {
            svc.save_as(EditorSaveAsArgs {
                draft_id: snap.draft_id.clone(),
                target_uri: other.into(),
                content: "local".into(),
                encoding: snap.encoding,
                line_ending: snap.line_ending,
                force_overwrite,
                normalize_line_endings: None,
            })
        };
        assert_eq!(save_as(false).unwrap().status, EditorSaveStatus::Conflict);
        fs.put(other, b"a third version".to_vec());
        assert_eq!(save_as(true).unwrap().status, EditorSaveStatus::Conflict);
        assert_eq!(fs.get(other).unwrap(), b"a third version");
        assert_eq!(save_as(true).unwrap().status, EditorSaveStatus::Saved);
    }

    #[test]
    fn a_disk_file_that_cannot_be_read_is_an_error_not_an_empty_difference() {
        let fs = Arc::new(MockEditorFs::default());
        let uri = "file:///D:/work/app.ini";
        fs.put(uri, b"opened".to_vec());
        let svc = TextEditorService::new(
            Arc::clone(&fs) as Arc<dyn EditorFsPort>,
            ResourceUri::parse("file:///D:/appdata/").unwrap(),
        );
        let snap = svc
            .open_file(EditorOpenFileArgs {
                uri: uri.to_string(),
                preferred_encoding: None,
                initial_line: None,
            })
            .unwrap();
        let grown = vec![b'x'; MAX_LIGHTWEIGHT_EDIT_BYTES as usize + 1];
        fs.put(uri, grown.clone());
        for force_overwrite in [false, true] {
            let err = svc
                .save(EditorSaveArgs {
                    draft_id: snap.draft_id.clone(),
                    content: "local".into(),
                    encoding: snap.encoding,
                    line_ending: snap.line_ending,
                    force_overwrite,
                    normalize_line_endings: None,
                })
                .unwrap_err();
            assert_eq!(err.params["reason"], "conflict_disk_unreadable");
        }
        assert_eq!(fs.get(uri).unwrap().len(), grown.len());
    }

    #[test]
    fn escaped_recovery_round_trips_even_when_json_exceeds_the_edit_limit() {
        let fs = Arc::new(MockEditorFs::default());
        let svc = TextEditorService::new(fs, ResourceUri::parse("file:///D:/appdata/").unwrap());
        let content = "1\t2\n".repeat(3_000_000);
        svc.write_recovery(EditorRecoveryWriteArgs {
            draft_id: "escaped".into(),
            uri: None,
            title: "sample.tsv".into(),
            content: content.clone(),
            encoding: EditorEncoding::Utf8,
            line_ending: EditorLineEnding::Lf,
        })
        .unwrap();
        let entries = svc.list_recoveries().unwrap();
        assert_eq!(entries.len(), 1);
        assert!(serde_json::to_vec(&entries).unwrap().len() < 256);
        let restored = svc
            .create_draft(restore_args(&entries[0].draft_id))
            .unwrap();
        assert!(restored.content == content);
    }

    #[test]
    fn pretty_json_cannot_outgrow_the_edit_budget() {
        let deep = format!("{}0{}", "[".repeat(2900), "]".repeat(2900));
        let err = diagnostics::format_json(&deep, false).unwrap_err();
        assert_eq!(err.params["reason"], "file_too_large");
        assert_eq!(
            diagnostics::format_json(&deep, true).unwrap().formatted,
            deep
        );
    }

    #[test]
    fn recovery_wal_round_trip_ignores_corrupted_entries_and_clears_on_save_as() {
        let fs = Arc::new(MockEditorFs::default());
        let app_data = ResourceUri::parse("file:///D:/appdata/").unwrap();
        let svc = TextEditorService::new(Arc::clone(&fs) as Arc<dyn EditorFsPort>, app_data);

        let draft = svc
            .create_draft(EditorCreateDraftArgs {
                title: Some("scratch.md".to_string()),
                initial_text: Some("# draft".to_string()),
                encoding: None,
                line_ending: None,
                uri: None,
                recovery_draft_id: None,
            })
            .unwrap();

        svc.write_recovery(EditorRecoveryWriteArgs {
            draft_id: draft.draft_id.clone(),
            uri: None,
            title: "scratch.md".to_string(),
            content: "# updated".to_string(),
            encoding: EditorEncoding::Utf8,
            line_ending: EditorLineEnding::Crlf,
        })
        .unwrap();
        fs.put(
            "file:///D:/appdata/recovery/broken.wal",
            b"{not-json".to_vec(),
        );

        // Live draft in memory is excluded from list_recoveries; after restart (close_draft) it appears.
        assert!(svc.list_recoveries().unwrap().is_empty());
        svc.close_draft(&draft.draft_id).unwrap();

        let list = svc.list_recoveries().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].draft_id, draft.draft_id);
        let restored = svc.create_draft(restore_args(&list[0].draft_id)).unwrap();
        assert_eq!(restored.content, "# updated");

        let saved = svc
            .save_as(EditorSaveAsArgs {
                draft_id: draft.draft_id.clone(),
                target_uri: "file:///D:/work/saved.md".to_string(),
                content: "# updated".to_string(),
                encoding: EditorEncoding::Utf8,
                line_ending: EditorLineEnding::Crlf,
                force_overwrite: false,
                normalize_line_endings: None,
            })
            .unwrap();
        assert_eq!(saved.status, EditorSaveStatus::Saved);
        assert_eq!(fs.get("file:///D:/work/saved.md").unwrap(), b"# updated");
        svc.close_draft(&draft.draft_id).unwrap();
        assert!(svc.list_recoveries().unwrap().is_empty());
    }

    #[test]
    fn resource_mutated_relocates_draft_uri_and_clears_baseline_on_delete() {
        let fs = Arc::new(MockEditorFs::default());
        let uri = "file:///D:/work/sub/note.md";
        fs.put(uri, b"hello".to_vec());
        let app_data = ResourceUri::parse("file:///D:/appdata/").unwrap();
        let svc = TextEditorService::new(Arc::clone(&fs) as Arc<dyn EditorFsPort>, app_data);

        let snap = svc
            .open_file(EditorOpenFileArgs {
                uri: uri.to_string(),
                preferred_encoding: None,
                initial_line: None,
            })
            .unwrap();

        svc.on_resource_mutated(
            ResourceMutationKind::Moved,
            &ResourceUri::parse("file:///D:/work/sub/").unwrap(),
            Some(&ResourceUri::parse("file:///D:/archive/sub/").unwrap()),
            true,
        );
        {
            let sessions = svc.sessions.lock().unwrap();
            let d = sessions.get(&snap.draft_id).unwrap();
            assert_eq!(
                d.uri.as_ref().unwrap().as_str(),
                "file:///D:/archive/sub/note.md"
            );
            assert!(d.baseline.is_some());
        }

        svc.on_resource_mutated(
            ResourceMutationKind::Deleted,
            &ResourceUri::parse("file:///D:/archive/sub/note.md").unwrap(),
            None,
            false,
        );
        let sessions = svc.sessions.lock().unwrap();
        let d = sessions.get(&snap.draft_id).unwrap();
        assert!(d.baseline.is_none());
        drop(sessions);
        let replaced = ResourceUri::parse("file:///D:/archive/sub/note.md").unwrap();
        let other = ResourceUri::parse("file:///D:/archive/sub/other.md").unwrap();
        fs.put(other.as_str(), b"unrelated".to_vec());
        svc.on_resource_mutated(
            ResourceMutationKind::Renamed,
            &replaced,
            Some(&other),
            false,
        );
        assert!(svc
            .save(EditorSaveArgs {
                draft_id: snap.draft_id,
                content: "orphan".into(),
                encoding: EditorEncoding::Utf8,
                line_ending: EditorLineEnding::Lf,
                force_overwrite: false,
                normalize_line_endings: None,
            })
            .is_err());
        assert_eq!(fs.get(other.as_str()).unwrap(), b"unrelated");
    }

    #[test]
    fn config_diagnostics_and_json_format_cover_all_five_formats() {
        use omniview_core::{EditorConfigKind, EditorDiagnosticSeverity};
        assert!(diagnostics::validate_config(EditorConfigKind::Json, r#"{"a":1}"#).valid);
        let bad_json = diagnostics::validate_config(EditorConfigKind::Json, "{\n  \"a\": \n}");
        assert!(!bad_json.valid);
        assert_eq!(bad_json.diagnostics[0].line, 3);

        let pretty = diagnostics::format_json(r#"{"a":1,"b":[2,3]}"#, false).unwrap();
        assert!(pretty.formatted.contains("\n  \"a\": 1"));
        let mini = diagnostics::format_json("{\n  \"a\": 1\n}", true).unwrap();
        assert_eq!(mini.formatted, r#"{"a":1}"#);

        // Key order, repeated keys, long numbers and escapes are the user's own text.
        let source = r#" {"b":12345678901234567890123,"a":[ ],"a":{ },"s":"x\"\\ {,:}\u0041","n":[1.10,-0,1e999]} "#;
        let pretty = diagnostics::format_json(source, false).unwrap().formatted;
        assert_eq!(
            pretty,
            "{\n  \"b\": 12345678901234567890123,\n  \"a\": [],\n  \"a\": {},\n  \"s\": \"x\\\"\\\\ {,:}\\u0041\",\n  \"n\": [\n    1.10,\n    -0,\n    1e999\n  ]\n}"
        );
        assert_eq!(
            diagnostics::format_json(&pretty, true).unwrap().formatted,
            r#"{"b":12345678901234567890123,"a":[],"a":{},"s":"x\"\\ {,:}\u0041","n":[1.10,-0,1e999]}"#
        );
        assert_eq!(
            diagnostics::format_json("{bad", false).unwrap_err().params["reason"],
            "invalid_json"
        );

        assert!(diagnostics::validate_config(EditorConfigKind::Xml, "<root><a/></root>").valid);
        assert!(!diagnostics::validate_config(EditorConfigKind::Xml, "<root><a></root>").valid);

        assert!(diagnostics::validate_config(EditorConfigKind::Ini, "[sec]\nk = v").valid);
        let bad_ini = diagnostics::validate_config(EditorConfigKind::Ini, "[sec\nnoequals");
        assert!(!bad_ini.valid);
        assert!(bad_ini.diagnostics.len() >= 2);

        assert!(
            diagnostics::validate_config(EditorConfigKind::Toml, "[pkg]\narr = [\n  1,\n  2\n]")
                .valid
        );
        assert!(!diagnostics::validate_config(EditorConfigKind::Toml, "[pkg\narr = [1, 2").valid);

        assert!(diagnostics::validate_config(EditorConfigKind::Yaml, "a: 1\n  b: 2").valid);
        let tab_yaml = diagnostics::validate_config(EditorConfigKind::Yaml, "a:\n\tb: 1");
        assert!(!tab_yaml.valid);
        assert_eq!(
            tab_yaml.diagnostics[0].severity,
            EditorDiagnosticSeverity::Error
        );
        assert_eq!(tab_yaml.diagnostics[0].code, "yaml_tab_indent");
    }

    #[test]
    fn markdown_preview_renders_blocks_math_and_strips_xss() {
        let md = "# Title\n\n- [x] task\n\nInline $x^2$ math\n\n<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n[bad](javascript:alert(1))\n";
        let res = markdown::render_markdown_preview(md);
        assert!(res.block_count >= 4);
        assert!(res.html.contains("data-source-line=\"1\""));
        assert!(res.html.contains("data-source-line=\"3\""));
        assert!(res.html.contains("data-source-line=\"5\""));
        assert!(res.html.contains("<math"));
        assert!(
            !res.html.to_ascii_lowercase().contains("<script"),
            "html: {}",
            res.html
        );
        assert!(
            !res.html.to_ascii_lowercase().contains("onerror"),
            "html: {}",
            res.html
        );
        assert!(
            !res.html.to_ascii_lowercase().contains("javascript:"),
            "html: {}",
            res.html
        );
    }

    #[test]
    fn pasted_image_validates_magic_size_and_writes_relative_asset() {
        let fs = Arc::new(MockEditorFs::default());
        let png = b"\x89PNG\r\n\x1a\nfake-png-body";
        let res =
            pasted_image::save_pasted_image(fs.as_ref(), "file:///D:/notes/guide.md", png).unwrap();
        assert!(res.relative_path.starts_with("assets/guide-"));
        assert!(res.relative_path.ends_with(".png"));
        assert_eq!(fs.get(&res.uri).unwrap(), png);

        assert!(pasted_image::save_pasted_image(
            fs.as_ref(),
            "file:///D:/notes/guide.md",
            b"not-an-image",
        )
        .is_err());

        let too_big = vec![0u8; MAX_PASTED_IMAGE_BYTES + 1];
        assert_eq!(
            pasted_image::save_pasted_image(fs.as_ref(), "file:///D:/notes/guide.md", &too_big)
                .unwrap_err()
                .params["reason"],
            "image_too_large"
        );
    }

    #[test]
    fn diff_with_disk_reports_clean_modified_and_missing_states() {
        let fs = Arc::new(MockEditorFs::default());
        let app_data = ResourceUri::parse("file:///D:/app-data/").unwrap();
        let file_uri = "file:///D:/notes/sample.txt";
        fs.put(file_uri, b"alpha\nbeta\n".to_vec());
        let svc = TextEditorService::new(fs.clone(), app_data);
        let snap = svc
            .open_file(EditorOpenFileArgs {
                uri: file_uri.into(),
                preferred_encoding: None,
                initial_line: None,
            })
            .unwrap();

        let clean = svc
            .diff_with_disk(EditorDiffWithDiskArgs {
                draft_id: snap.draft_id.clone(),
                content: "alpha\nbeta\n".into(),
                encoding: EditorEncoding::Utf8,
                line_ending: EditorLineEnding::Lf,
                normalize_line_endings: None,
            })
            .unwrap();
        assert!(!clean.has_changes);
        assert!(!clean.disk_missing);
        assert!(clean.rows.is_empty());

        let modified = svc
            .diff_with_disk(EditorDiffWithDiskArgs {
                draft_id: snap.draft_id.clone(),
                content: "alpha\ngamma\n".into(),
                encoding: EditorEncoding::Utf8,
                line_ending: EditorLineEnding::Lf,
                normalize_line_endings: None,
            })
            .unwrap();
        assert!(modified.has_changes);
        assert!(!modified.disk_missing);
        assert!(modified
            .rows
            .iter()
            .any(|r| r.kind == EditorDiffRowKind::Delete));
        assert!(modified
            .rows
            .iter()
            .any(|r| r.kind == EditorDiffRowKind::Insert));

        fs.files.lock().unwrap().remove(file_uri);
        let missing = svc
            .diff_with_disk(EditorDiffWithDiskArgs {
                draft_id: snap.draft_id,
                content: "alpha\ngamma\n".into(),
                encoding: EditorEncoding::Utf8,
                line_ending: EditorLineEnding::Lf,
                normalize_line_endings: None,
            })
            .unwrap();
        assert!(missing.has_changes);
        assert!(missing.disk_missing);
        assert!(!missing.rows.is_empty());
    }

    #[test]
    fn diff_and_conflict_detect_actual_disk_encoding_and_format_only_changes() {
        let fs = Arc::new(MockEditorFs::default());
        let app_data = ResourceUri::parse("file:///D:/app-data/").unwrap();
        let file_uri = "file:///D:/notes/cn.txt";
        fs.put(file_uri, "你好世界\n第二行\n".as_bytes().to_vec());
        let svc = TextEditorService::new(fs.clone(), app_data);
        let snap = svc
            .open_file(EditorOpenFileArgs {
                uri: file_uri.into(),
                preferred_encoding: None,
                initial_line: None,
            })
            .unwrap();

        // Switching only encoding or EOL reports has_changes=true with empty line rows (no mojibake).
        let enc_only = svc
            .diff_with_disk(EditorDiffWithDiskArgs {
                draft_id: snap.draft_id.clone(),
                content: snap.content.clone(),
                encoding: EditorEncoding::Utf16Le,
                line_ending: EditorLineEnding::Lf,
                normalize_line_endings: None,
            })
            .unwrap();
        assert!(enc_only.has_changes);
        assert!(!enc_only.disk_missing);
        assert!(enc_only.rows.is_empty());

        let eol_only = svc
            .diff_with_disk(EditorDiffWithDiskArgs {
                draft_id: snap.draft_id.clone(),
                content: snap.content.clone(),
                encoding: EditorEncoding::Utf8,
                line_ending: EditorLineEnding::Crlf,
                normalize_line_endings: None,
            })
            .unwrap();
        assert!(eol_only.has_changes);
        assert!(eol_only.rows.is_empty());

        // Overwrite disk with UTF-16LE BOM Chinese text; conflict diff must decode disk cleanly.
        let disk_utf16 = encode_text(
            "磁盘新版\n第二行\n",
            EditorEncoding::Utf16Le,
            EditorLineEnding::Crlf,
        );
        fs.put(file_uri, disk_utf16);
        let conflict = svc
            .save(EditorSaveArgs {
                draft_id: snap.draft_id,
                content: "本地新版\n第二行\n".into(),
                encoding: EditorEncoding::Utf8,
                line_ending: EditorLineEnding::Lf,
                force_overwrite: false,
                normalize_line_endings: None,
            })
            .unwrap();
        assert_eq!(conflict.status, EditorSaveStatus::Conflict);
        assert!(conflict
            .conflict_diff
            .iter()
            .any(|r| r.kind == EditorDiffRowKind::Delete && r.text == "磁盘新版"));
    }

    #[test]
    fn yaml_and_ini_diagnostics_allow_unquoted_apostrophes_and_negative_numbers() {
        let yaml_ok = validate_config(
            omniview_core::EditorConfigKind::Yaml,
            "title: it's a valid yaml value\nlist:\n  - don't panic\n  -1\nflow: [it's, ok]\nquoted: 'it''s fine'\n",
        );
        assert!(
            yaml_ok.valid,
            "unexpected yaml diagnostics: {:?}",
            yaml_ok.diagnostics
        );
        assert!(yaml_ok.diagnostics.is_empty(), "{:?}", yaml_ok.diagnostics);

        let yaml_bad = validate_config(
            omniview_core::EditorConfigKind::Yaml,
            "title: \"unclosed string\n",
        );
        assert!(!yaml_bad.valid);
        assert!(yaml_bad.diagnostics.iter().any(|d| d.code == "yaml_quote"));

        let ini_ok = validate_config(
            omniview_core::EditorConfigKind::Ini,
            "[user]\nmessage = don't panic\nquoted = \"it's fine\"\n",
        );
        assert!(ini_ok.diagnostics.is_empty(), "{:?}", ini_ok.diagnostics);

        let ini_bad = validate_config(
            omniview_core::EditorConfigKind::Ini,
            "[user]\nmessage = \"unclosed\n",
        );
        assert!(ini_bad.diagnostics.iter().any(|d| d.code == "ini_quote"));
    }

    #[test]
    fn mixed_line_endings_detected_preserved_and_normalizable_to_dominant_eol() {
        let fs = Arc::new(MockEditorFs::default());
        let app_data = ResourceUri::parse("file:///D:/appdata/").unwrap();
        let mixed_uri = "file:///D:/work/mixed.txt";
        let pure_uri = "file:///D:/work/pure.txt";
        fs.put(mixed_uri, b"line1\r\nline2\nline3\r\n".to_vec());
        fs.put(pure_uri, b"line1\r\nline2\r\n".to_vec());

        let svc = TextEditorService::new(Arc::clone(&fs) as Arc<dyn EditorFsPort>, app_data);
        let pure = svc
            .open_file(EditorOpenFileArgs {
                uri: pure_uri.into(),
                preferred_encoding: None,
                initial_line: None,
            })
            .unwrap();
        assert!(!pure.mixed_line_endings);
        assert_eq!(pure.line_ending, EditorLineEnding::Crlf);

        let mixed = svc
            .open_file(EditorOpenFileArgs {
                uri: mixed_uri.into(),
                preferred_encoding: None,
                initial_line: None,
            })
            .unwrap();
        assert!(mixed.mixed_line_endings);
        assert_eq!(mixed.line_ending, EditorLineEnding::Crlf);

        // Diff without normalize_line_endings sees no change (preserves mixed endings).
        let unchanged = svc
            .diff_with_disk(EditorDiffWithDiskArgs {
                draft_id: mixed.draft_id.clone(),
                content: mixed.content.clone(),
                encoding: mixed.encoding,
                line_ending: EditorLineEnding::Crlf,
                normalize_line_endings: Some(false),
            })
            .unwrap();
        assert!(!unchanged.has_changes);

        // Diff WITH normalize_line_endings=true reports format-only change even for dominant CRLF.
        let normalized_diff = svc
            .diff_with_disk(EditorDiffWithDiskArgs {
                draft_id: mixed.draft_id.clone(),
                content: mixed.content.clone(),
                encoding: mixed.encoding,
                line_ending: EditorLineEnding::Crlf,
                normalize_line_endings: Some(true),
            })
            .unwrap();
        assert!(normalized_diff.has_changes);
        assert!(normalized_diff.rows.is_empty());

        // Saving with normalize_line_endings=true converts every newline to CRLF.
        let saved = svc
            .save(EditorSaveArgs {
                draft_id: mixed.draft_id,
                content: mixed.content,
                encoding: mixed.encoding,
                line_ending: EditorLineEnding::Crlf,
                force_overwrite: false,
                normalize_line_endings: Some(true),
            })
            .unwrap();
        assert_eq!(saved.status, EditorSaveStatus::Saved);
        assert_eq!(fs.get(mixed_uri).unwrap(), b"line1\r\nline2\r\nline3\r\n");

        // Reopening confirms mixed_line_endings is now false.
        let reopened = svc
            .open_file(EditorOpenFileArgs {
                uri: mixed_uri.into(),
                preferred_encoding: None,
                initial_line: None,
            })
            .unwrap();
        assert!(!reopened.mixed_line_endings);
    }

    #[test]
    fn recovery_list_includes_preview_snippet_without_reading_full_body() {
        let fs = Arc::new(MockEditorFs::default());
        let app_data = ResourceUri::parse("file:///D:/appdata/").unwrap();
        let svc = TextEditorService::new(Arc::clone(&fs) as Arc<dyn EditorFsPort>, app_data);

        svc.write_recovery(EditorRecoveryWriteArgs {
            draft_id: "draft-a".into(),
            uri: None,
            title: "untitled.txt".into(),
            content: "\n   \n  会议纪要\t2026   第一条\n第二行内容".into(),
            encoding: EditorEncoding::Utf8,
            line_ending: EditorLineEnding::Lf,
        })
        .unwrap();
        let long_line = "超长摘要".repeat(30);
        svc.write_recovery(EditorRecoveryWriteArgs {
            draft_id: "draft-b".into(),
            uri: None,
            title: "untitled.txt".into(),
            content: format!("{long_line}\n{}", "x".repeat(200_000)),
            encoding: EditorEncoding::Utf8,
            line_ending: EditorLineEnding::Lf,
        })
        .unwrap();

        let items = svc.list_recoveries().unwrap();
        assert_eq!(items.len(), 2);
        let a = items.iter().find(|i| i.draft_id == "draft-a").unwrap();
        assert_eq!(a.preview, "会议纪要 2026 第一条");
        let b = items.iter().find(|i| i.draft_id == "draft-b").unwrap();
        assert!(b.preview.ends_with('…'));
        assert!(b.preview.chars().count() <= 64);
    }
}
