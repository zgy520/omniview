//! Open, lock-in-free exporters for OmniView free-form notes & infinite canvas (ADR-025 / P2-09).
//!
//! Zero direct `std::fs` or OS path usage: all reads/writes flow through [`NotesCasPort`].
//! Reuses the workspace `zip` crate (`deflate`) for `.ovnote` archives.

use crate::{cas, doc_ref, reading_order::reading_order};
use omniview_core::{
    AppError, CanvasAttachmentDto, CanvasBlockDto, CanvasEdgeDto, NotePageSnapshot,
    NotePageSummary, NoteSectionSummary, NotebookSummary, NotesAttachmentMode, NotesCasPort,
    NotesExportMarkdownArgs, NotesExportOvnoteArgs, NotesExportResult, NotesExportScope,
    NotesImportOvnoteArgs, NotesImportResult, NotesSavePagePatchArgs, NotesStoragePort,
    NotesTreeSnapshot, ResourceUri, MAX_CANVAS_MANAGED_ATTACHMENT_BYTES,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::{Cursor, Read, Write};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

pub const OVNOTE_FORMAT: &str = "omniview.ovnote";
pub const OVNOTE_FORMAT_VERSION: u32 = 1;
const MAX_OVNOTE_TOTAL_BYTES: u64 = 256 * 1024 * 1024;
const MAX_OVNOTE_ENTRIES: usize = 4096;
const MAX_EXPORT_NAME_CHARS: usize = 64;

struct TempFileGuard(std::path::PathBuf);
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn is_safe_archive_path(path: &str) -> bool {
    if path.is_empty() || path.starts_with('/') || path.starts_with('\\') || path.contains('\\') {
        return false;
    }
    if path.contains(':') || path.contains('\0') {
        return false;
    }
    !path
        .split('/')
        .any(|seg| seg.is_empty() || seg == "." || seg == "..")
}

fn escape_md_label(raw: &str) -> String {
    raw.replace('\\', "\\\\")
        .replace(']', "\\]")
        .replace('\n', " ")
}

fn escape_md_url(raw: &str) -> String {
    raw.replace(' ', "%20")
        .replace('(', "%28")
        .replace(')', "%29")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OvnoteAttachmentEntry {
    pub id: String,
    pub blake3_hash: String,
    pub mime: String,
    pub size_bytes: i64,
    pub storage_mode: NotesAttachmentMode,
    pub archive_path: Option<String>,
    pub local_uri: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OvnoteTreeSubset {
    pub notebooks: Vec<NotebookSummary>,
    pub sections: Vec<NoteSectionSummary>,
    pub pages: Vec<NotePageSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OvnotePageIndexEntry {
    pub id: String,
    pub section_id: String,
    pub title: String,
    pub path: String,
    pub block_count: usize,
    pub edge_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OvnoteManifest {
    pub format: String,
    pub format_version: u32,
    pub exported_at_ms: i64,
    pub scope: NotesExportScope,
    pub target_id: String,
    pub tree: OvnoteTreeSubset,
    pub pages: Vec<OvnotePageIndexEntry>,
    pub attachments: Vec<OvnoteAttachmentEntry>,
}

pub struct ExportContext<'a> {
    pub storage: &'a dyn NotesStoragePort,
    pub cas: &'a dyn NotesCasPort,
    pub app_data_uri: &'a ResourceUri,
    pub device_id: &'a str,
}

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn is_windows_reserved_stem(stem: &str) -> bool {
    let upper = stem.to_ascii_uppercase();
    matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (upper.len() == 4
            && (upper.starts_with("COM") || upper.starts_with("LPT"))
            && matches!(upper.as_bytes()[3], b'1'..=b'9'))
}

/// Sanitizes an arbitrary note/notebook title into a single cross-platform safe path segment.
pub fn sanitize_export_name(raw: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len().min(MAX_EXPORT_NAME_CHARS));
    let mut last_was_space = false;
    let mut last_was_underscore = false;
    for ch in raw.chars() {
        let forbidden =
            matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || ch.is_control();
        if forbidden {
            if !last_was_underscore && !last_was_space && !cleaned.is_empty() {
                cleaned.push('_');
                last_was_underscore = true;
                last_was_space = false;
            }
            continue;
        }
        if ch.is_whitespace() {
            if !last_was_space && !cleaned.is_empty() {
                cleaned.push(' ');
                last_was_space = true;
                last_was_underscore = false;
            }
            continue;
        }
        cleaned.push(ch);
        last_was_space = false;
        last_was_underscore = false;
    }

    let trimmed = cleaned.trim().trim_end_matches(['.', ' ']);
    let truncated: String = trimmed.chars().take(MAX_EXPORT_NAME_CHARS).collect();
    let final_stem = truncated.trim().trim_end_matches(['.', ' ']);
    if final_stem.is_empty() || final_stem == "." || final_stem == ".." {
        return "note".to_string();
    }
    let prefix = final_stem.split('.').next().unwrap_or(final_stem);
    if is_windows_reserved_stem(prefix) {
        return match final_stem.find('.') {
            Some(dot) => format!("{}_{}", &final_stem[..dot], &final_stem[dot..]),
            None => format!("{final_stem}_"),
        };
    }
    final_stem.to_string()
}

fn upgraded(mut snap: NotePageSnapshot) -> NotePageSnapshot {
    snap.blocks.iter_mut().for_each(doc_ref::upgrade_doc_ref);
    snap
}

fn resolve_scope(
    storage: &dyn NotesStoragePort,
    device_id: &str,
    scope: NotesExportScope,
    target_id: &str,
) -> Result<(String, OvnoteTreeSubset, Vec<NotePageSnapshot>), AppError> {
    let tree: NotesTreeSnapshot = storage.list_tree()?;
    match scope {
        NotesExportScope::Page => {
            let snap = storage.load_page(target_id, device_id)?;
            let sec = tree
                .sections
                .iter()
                .find(|s| s.id == snap.page.section_id)
                .cloned();
            let nb = sec
                .as_ref()
                .and_then(|s| tree.notebooks.iter().find(|n| n.id == s.notebook_id))
                .cloned();
            let subset = OvnoteTreeSubset {
                notebooks: nb.into_iter().collect(),
                sections: sec.into_iter().collect(),
                pages: vec![snap.page.clone()],
            };
            let root_name = sanitize_export_name(&snap.page.title);
            Ok((root_name, subset, vec![upgraded(snap)]))
        }
        NotesExportScope::Notebook => {
            let nb = tree
                .notebooks
                .iter()
                .find(|n| n.id == target_id)
                .cloned()
                .ok_or_else(|| AppError::internal("notebook_not_found"))?;
            let sections: Vec<NoteSectionSummary> = tree
                .sections
                .iter()
                .filter(|s| s.notebook_id == nb.id)
                .cloned()
                .collect();
            let sec_ids: BTreeSet<&str> = sections.iter().map(|s| s.id.as_str()).collect();
            let pages_meta: Vec<NotePageSummary> = tree
                .pages
                .iter()
                .filter(|p| sec_ids.contains(p.section_id.as_str()))
                .cloned()
                .collect();
            let mut snapshots = Vec::with_capacity(pages_meta.len());
            for pm in &pages_meta {
                snapshots.push(upgraded(storage.load_page(&pm.id, device_id)?));
            }
            let root_name = sanitize_export_name(&nb.title);
            let subset = OvnoteTreeSubset {
                notebooks: vec![nb],
                sections,
                pages: pages_meta,
            };
            Ok((root_name, subset, snapshots))
        }
    }
}

fn collect_attachments(
    storage: &dyn NotesStoragePort,
    snapshots: &[NotePageSnapshot],
) -> Result<BTreeMap<String, CanvasAttachmentDto>, AppError> {
    let mut map = BTreeMap::new();
    for snap in snapshots {
        for block in &snap.blocks {
            for att_id in &block.attachment_ids {
                if !att_id.is_empty() && !map.contains_key(att_id) {
                    if let Some(att) = storage.get_attachment(att_id)? {
                        map.insert(att_id.to_string(), att);
                    }
                }
            }
        }
    }
    Ok(map)
}

/// How many attachments the notes refer to that are neither in the export nor linked files.
fn count_missing(
    snapshots: &[NotePageSnapshot],
    attachments: &BTreeMap<String, CanvasAttachmentDto>,
    exported: &BTreeSet<&str>,
) -> u32 {
    let mut missing = BTreeSet::new();
    for block in snapshots.iter().flat_map(|snap| &snap.blocks) {
        let payload: Value = serde_json::from_str(&block.payload_json).unwrap_or(Value::Null);
        let field = |key: &str| payload.get(key).and_then(Value::as_str);
        let inline = field("text")
            .filter(|_| block.block_type == "text")
            .unwrap_or("")
            .split("](ov-att://")
            .skip(1)
            .filter_map(|rest| rest.split_once(')').map(|(id, _)| id));
        let ids = block.attachment_ids.iter().map(String::as_str);
        for id in ids.chain(field("attachmentId")).chain(inline) {
            let linked = attachments
                .get(id)
                .is_some_and(|att| att.storage_mode == NotesAttachmentMode::Linked);
            if !id.is_empty() && !linked && !exported.contains(id) {
                missing.insert(id.to_string());
            }
        }
    }
    missing.len() as u32
}

fn attachment_export_filename(att: &CanvasAttachmentDto) -> String {
    let ext = cas::safe_ext_for_mime(&att.mime);
    format!("{}.{}", sanitize_export_name(&att.id), ext)
}

/// Where a picture would be had its file not been lost. Readers show such a link as a missing
/// picture, so the gap is noticed, and putting the file there closes it.
fn missing_asset_path(att_id: &str, attachments: &BTreeMap<String, CanvasAttachmentDto>) -> String {
    let name = attachments
        .get(att_id)
        .map_or_else(|| sanitize_export_name(att_id), attachment_export_filename);
    format!("assets/{name}")
}

fn join_dir_child_uri(base_dir: &ResourceUri, child: &str) -> Result<ResourceUri, AppError> {
    // Export names are literal path segments, never URL references.
    let escaped = child
        .replace('%', "%25")
        .replace('#', "%23")
        .replace('?', "%3F");
    base_dir.canonical_directory()?.resolve_relative(&escaped)
}

pub fn export_ovnote(
    ctx: &ExportContext<'_>,
    args: &NotesExportOvnoteArgs,
) -> Result<NotesExportResult, AppError> {
    let output_uri = ResourceUri::parse(&args.output_uri)?;
    let (_root_name, tree_subset, mut snapshots) =
        resolve_scope(ctx.storage, ctx.device_id, args.scope, &args.target_id)?;
    let attachments_map = collect_attachments(ctx.storage, &snapshots)?;
    // An archive is made to be handed on, so it must not name folders on this computer.
    for snap in &mut snapshots {
        snap.blocks
            .iter_mut()
            .for_each(doc_ref::strip_local_addresses);
    }

    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    // Stream ZIP output directly to a scoped temp file so large exports avoid
    // repeated heap reallocation and buffer doubling in memory.
    let tmp_path =
        std::env::temp_dir().join(format!("omniview-export-{}.ovnote.tmp", Uuid::now_v7()));
    let _tmp_guard = TempFileGuard(tmp_path.clone());
    let tmp_file = std::fs::File::create(&tmp_path)
        .map_err(|e| AppError::internal(format!("export temp file: {e}")))?;
    let mut writer = ZipWriter::new(std::io::BufWriter::new(tmp_file));
    let mut total_uncompressed: u64 = 0;

    let mut page_index = Vec::with_capacity(snapshots.len());
    let mut blocks_exported: u32 = 0;
    for snap in &snapshots {
        let safe_id = sanitize_export_name(&snap.page.id);
        let entry_path = format!("pages/{safe_id}.json");
        let json_bytes = serde_json::to_vec_pretty(snap)
            .map_err(|e| AppError::internal(format!("export page json: {e}")))?;
        total_uncompressed = total_uncompressed.saturating_add(json_bytes.len() as u64);
        if total_uncompressed > MAX_OVNOTE_TOTAL_BYTES {
            return Err(AppError::internal("export_exceeds_size_limit"));
        }
        writer
            .start_file(&entry_path, options)
            .map_err(|e| AppError::internal(format!("zip start page: {e}")))?;
        writer
            .write_all(&json_bytes)
            .map_err(|e| AppError::internal(format!("zip write page: {e}")))?;
        blocks_exported = blocks_exported.saturating_add(snap.blocks.len() as u32);
        page_index.push(OvnotePageIndexEntry {
            id: snap.page.id.clone(),
            section_id: snap.page.section_id.clone(),
            title: snap.page.title.clone(),
            path: entry_path,
            block_count: snap.blocks.len(),
            edge_count: snap.edges.len(),
        });
    }

    let mut manifest_attachments = Vec::with_capacity(attachments_map.len());
    let mut managed_assets_exported: u32 = 0;
    let mut linked_assets_referenced: u32 = 0;
    for att in attachments_map.values() {
        match att.storage_mode {
            NotesAttachmentMode::Managed => {
                let cas_uri = cas::cas_object_uri(ctx.app_data_uri, &att.blake3_hash, &att.mime)?;
                if !ctx.cas.exists(&cas_uri)? {
                    continue;
                }
                let bytes = ctx
                    .cas
                    .read_full(&cas_uri, MAX_CANVAS_MANAGED_ATTACHMENT_BYTES)?;
                total_uncompressed = total_uncompressed.saturating_add(bytes.len() as u64);
                if total_uncompressed > MAX_OVNOTE_TOTAL_BYTES {
                    return Err(AppError::internal("export_exceeds_size_limit"));
                }
                let archive_path = format!("assets/{}", attachment_export_filename(att));
                writer
                    .start_file(&archive_path, options)
                    .map_err(|e| AppError::internal(format!("zip start asset: {e}")))?;
                writer
                    .write_all(&bytes)
                    .map_err(|e| AppError::internal(format!("zip write asset: {e}")))?;
                managed_assets_exported = managed_assets_exported.saturating_add(1);
                manifest_attachments.push(OvnoteAttachmentEntry {
                    id: att.id.clone(),
                    blake3_hash: att.blake3_hash.clone(),
                    mime: att.mime.clone(),
                    size_bytes: att.size_bytes,
                    storage_mode: att.storage_mode,
                    archive_path: Some(archive_path),
                    local_uri: None,
                });
            }
            NotesAttachmentMode::Linked => {
                linked_assets_referenced = linked_assets_referenced.saturating_add(1);
                manifest_attachments.push(OvnoteAttachmentEntry {
                    id: att.id.clone(),
                    blake3_hash: att.blake3_hash.clone(),
                    mime: att.mime.clone(),
                    size_bytes: att.size_bytes,
                    storage_mode: att.storage_mode,
                    archive_path: None,
                    local_uri: None,
                });
            }
        }
    }

    let manifest = OvnoteManifest {
        format: OVNOTE_FORMAT.to_string(),
        format_version: OVNOTE_FORMAT_VERSION,
        exported_at_ms: now_unix_ms(),
        scope: args.scope,
        target_id: args.target_id.clone(),
        tree: tree_subset,
        pages: page_index,
        attachments: manifest_attachments,
    };
    let manifest_bytes = serde_json::to_vec_pretty(&manifest)
        .map_err(|e| AppError::internal(format!("export manifest json: {e}")))?;
    writer
        .start_file("manifest.json", options)
        .map_err(|e| AppError::internal(format!("zip start manifest: {e}")))?;
    writer
        .write_all(&manifest_bytes)
        .map_err(|e| AppError::internal(format!("zip write manifest: {e}")))?;

    let mut buf_writer = writer
        .finish()
        .map_err(|e| AppError::internal(format!("zip finish: {e}")))?;
    buf_writer
        .flush()
        .map_err(|e| AppError::internal(format!("zip flush: {e}")))?;
    drop(buf_writer);

    let file_len = std::fs::metadata(&tmp_path)
        .map_err(|e| AppError::internal(format!("export temp stat: {e}")))?
        .len();
    let mut zip_bytes = Vec::with_capacity(file_len as usize);
    std::fs::File::open(&tmp_path)
        .and_then(|mut f| f.read_to_end(&mut zip_bytes))
        .map_err(|e| AppError::internal(format!("export temp read: {e}")))?;
    ctx.cas.write_atomic(&output_uri, &zip_bytes)?;

    Ok(NotesExportResult {
        output_uri: output_uri.as_str().to_string(),
        pages_exported: snapshots.len() as u32,
        blocks_exported,
        managed_assets_exported,
        linked_assets_referenced,
        missing_assets: count_missing(
            &snapshots,
            &attachments_map,
            &manifest
                .attachments
                .iter()
                .map(|att| att.id.as_str())
                .collect(),
        ),
        bytes_written: file_len,
    })
}

fn format_timestamp_mm_ss(sec: f64) -> String {
    let clamped = if sec.is_finite() && sec >= 0.0 {
        sec.round() as u64
    } else {
        0
    };
    let mins = clamped / 60;
    let rem = clamped % 60;
    format!("{mins:02}:{rem:02}")
}

/// The file name an address ends in. Exports write this instead of the address, which would
/// name the user's folders and lead nowhere on another computer.
fn address_name(uri: &str) -> Option<String> {
    ResourceUri::parse(uri).ok()?.last_segment()
}

fn is_web_address(uri: &str) -> bool {
    uri.starts_with("https://") || uri.starts_with("http://")
}

/// A Markdown link, or only its label when there is nothing to link to.
fn md_link(label: &str, target: Option<&str>) -> String {
    match target {
        Some(target) => format!("[{}]({})", escape_md_label(label), escape_md_url(target)),
        None => escape_md_label(label),
    }
}

fn rewrite_inline_att_links(
    raw: &str,
    att_paths: &BTreeMap<String, String>,
    attachments: &BTreeMap<String, CanvasAttachmentDto>,
) -> String {
    let marker = "](ov-att://";
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(pos) = rest.find(marker) {
        out.push_str(&rest[..pos]);
        let after = &rest[pos + marker.len()..];
        if let Some(end) = after.find(')') {
            let att_id = &after[..end];
            let linked = attachments.get(att_id).and_then(|a| a.local_uri.as_deref());
            if let Some(rel) = att_paths.get(att_id) {
                out.push_str("](");
                out.push_str(&escape_md_url(rel));
                out.push(')');
            } else if let (Some(uri), Some(open)) = (linked, out.rfind('[')) {
                // Not copied into the export: leave the label, or else the file name, as text.
                let label = out.split_off(open)[1..].to_string();
                if out.ends_with('!') {
                    out.pop();
                }
                if label.trim().is_empty() {
                    out.push_str(&escape_md_label(&address_name(uri).unwrap_or_default()));
                } else {
                    out.push_str(&label);
                }
            } else {
                out.push_str("](");
                out.push_str(&escape_md_url(&missing_asset_path(att_id, attachments)));
                out.push(')');
            }
            rest = &after[end + 1..];
        } else {
            out.push_str(marker);
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

fn rewrite_inline_att_ids(raw: &str, att_map: &HashMap<String, String>) -> String {
    let marker = "](ov-att://";
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(pos) = rest.find(marker) {
        out.push_str(&rest[..pos + marker.len()]);
        let after = &rest[pos + marker.len()..];
        if let Some(end) = after.find(')') {
            let old_id = &after[..end];
            if let Some(new_id) = att_map.get(old_id) {
                out.push_str(new_id);
            } else {
                out.push_str(old_id);
            }
            out.push(')');
            rest = &after[end + 1..];
        } else {
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

fn is_valid_ov_color_attr(val: &str) -> bool {
    matches!(
        val,
        "red" | "orange" | "amber" | "green" | "blue" | "purple" | "gray"
    ) || (val.len() == 7 && val.starts_with('#') && val[1..].bytes().all(|b| b.is_ascii_hexdigit()))
}

fn strip_ov_color_spans_in_line(line: &str) -> String {
    const OPEN_PREFIX: &str = "<span data-ov-color=\"";
    const CLOSE_TAG: &str = "</span>";
    if !line.contains(OPEN_PREFIX) {
        return line.to_string();
    }
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(pos) = rest.find(OPEN_PREFIX) {
        out.push_str(&rest[..pos]);
        let after_prefix = &rest[pos + OPEN_PREFIX.len()..];
        if let Some(quote_end) = after_prefix.find("\">") {
            let color_val = &after_prefix[..quote_end];
            let after_open = &after_prefix[quote_end + 2..];
            if is_valid_ov_color_attr(color_val) {
                if let Some(close_pos) = after_open.find(CLOSE_TAG) {
                    out.push_str(&after_open[..close_pos]);
                    rest = &after_open[close_pos + CLOSE_TAG.len()..];
                    continue;
                }
            }
        }
        out.push_str(OPEN_PREFIX);
        rest = after_prefix;
    }
    out.push_str(rest);
    out
}

fn strip_ov_wysiwyg_wrappers(raw: &str) -> String {
    if !raw.contains("data-ov-align=\"") && !raw.contains("data-ov-color=\"") {
        return raw.to_string();
    }
    let normalized = raw.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut out: Vec<String> = Vec::with_capacity(lines.len());
    let mut in_fence = false;
    for line in lines {
        if line.trim_start().starts_with("```") {
            in_fence = !in_fence;
            out.push(line.to_string());
            continue;
        }
        if in_fence {
            out.push(line.to_string());
            continue;
        }
        let mut inner = line;
        for align_prefix in [
            "<div data-ov-align=\"left\">",
            "<div data-ov-align=\"center\">",
            "<div data-ov-align=\"right\">",
            "<div data-ov-align=\"justify\">",
        ] {
            if let Some(stripped) = inner
                .strip_prefix(align_prefix)
                .and_then(|s| s.strip_suffix("</div>"))
            {
                inner = stripped;
                break;
            }
        }
        out.push(strip_ov_color_spans_in_line(inner));
    }
    out.join("\n")
}

fn render_table_markdown(payload: &Value) -> String {
    let rows: Vec<Vec<String>> = payload
        .get("rows")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_array)
        .map(|cells| {
            cells
                .iter()
                .map(|cell| {
                    cell.as_str()
                        .unwrap_or("")
                        .replace('\\', "\\\\")
                        .replace('|', "\\|")
                        .replace("\r\n", "\n")
                        .replace('\n', "<br>")
                })
                .collect()
        })
        .collect();
    let columns = rows.iter().map(Vec::len).max().unwrap_or(0);
    if columns == 0 {
        return String::new();
    }
    let line = |cells: &[String]| {
        let padded = (0..columns).map(|i| cells.get(i).map_or("", String::as_str));
        format!("| {} |", padded.collect::<Vec<_>>().join(" | "))
    };
    let mut out = vec![line(&rows[0]), format!("|{}", " --- |".repeat(columns))];
    out.extend(rows[1..].iter().map(|row| line(row)));
    out.join("\n")
}

fn render_block_markdown(
    block: &CanvasBlockDto,
    att_paths: &BTreeMap<String, String>,
    attachments: &BTreeMap<String, CanvasAttachmentDto>,
) -> String {
    let payload: Value = serde_json::from_str(&block.payload_json).unwrap_or(Value::Null);
    let att_id = block
        .attachment_ids
        .first()
        .map(String::as_str)
        .or_else(|| payload.get("attachmentId").and_then(Value::as_str));
    let address = block
        .source_uri
        .as_deref()
        .or_else(|| {
            ["uri", "sourceUri", "localUri"]
                .iter()
                .find_map(|key| payload.get(*key).and_then(Value::as_str))
        })
        .or_else(|| attachments.get(att_id?)?.local_uri.as_deref());
    let file_name = address.and_then(address_name);
    // Copied into the export, or on the web. Files on this computer are named, not linked.
    let target = att_id
        .and_then(|id| att_paths.get(id))
        .map(String::as_str)
        .or_else(|| address.filter(|uri| is_web_address(uri)));
    let text = |key: &str| {
        payload
            .get(key)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    };

    match block.block_type.as_str() {
        "text" => {
            let raw = text("text").unwrap_or("");
            let cleaned = strip_ov_wysiwyg_wrappers(raw);
            rewrite_inline_att_links(&cleaned, att_paths, attachments)
        }
        "image" => {
            let caption = text("caption").or_else(|| text("alt"));
            if let Some(path) = target {
                return format!("!{}", md_link(caption.unwrap_or(""), Some(path)));
            }
            // Managed copies can retain the address they were imported from.
            if let Some(id) = att_id.filter(|id| {
                address.is_none()
                    || attachments
                        .get(*id)
                        .is_some_and(|att| att.storage_mode == NotesAttachmentMode::Managed)
            }) {
                let path = missing_asset_path(id, attachments);
                // Empty alt text can collapse a broken image to a single pixel.
                let label = caption
                    .filter(|s| !s.trim().is_empty())
                    .or(file_name.as_deref())
                    .unwrap_or_else(|| path.rsplit('/').next().unwrap_or(&path));
                return format!("!{}", md_link(label, Some(&path)));
            }
            escape_md_label(caption.or(file_name.as_deref()).unwrap_or(""))
        }
        "link" => {
            let url = payload.get("url").and_then(Value::as_str).unwrap_or("");
            let title = payload
                .get("title")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(url);
            let note = payload.get("note").and_then(Value::as_str).unwrap_or("");
            if note.is_empty() {
                format!("- [{}]({})", escape_md_label(title), escape_md_url(url))
            } else {
                format!(
                    "- [{}]({})\n  {note}",
                    escape_md_label(title),
                    escape_md_url(url)
                )
            }
        }
        "doc_ref" => {
            let title = file_name
                .as_deref()
                .or_else(|| text("title"))
                .unwrap_or("Reference");
            let excerpt = text("excerpt").unwrap_or("");
            let mut out = String::new();
            // The attachment is a preview of the source. It is shown, not linked as the source.
            let picture = att_id.and_then(|id| att_paths.get(id)).map(String::as_str);
            if picture.is_some() {
                out.push_str(&format!("!{}\n\n", md_link("", picture)));
            }
            if !excerpt.is_empty() {
                for line in excerpt.lines() {
                    out.push_str("> ");
                    out.push_str(line);
                    out.push('\n');
                }
            }
            let source = address.filter(|uri| is_web_address(uri));
            out.push_str(&format!("- Source: {}", md_link(title, source)));
            if let Some(ref anchor) = block.anchor_json {
                out.push_str(&format!(" (`{anchor}`)"));
            }
            out
        }
        "audio" | "video" => {
            let title =
                text("title")
                    .or(file_name.as_deref())
                    .unwrap_or(if block.block_type == "audio" {
                        "Audio"
                    } else {
                        "Video"
                    });
            let mut out = format!("- {}", md_link(title, target));
            if let Some(items) = payload.get("timestamps").and_then(Value::as_array) {
                for item in items {
                    let sec = item
                        .get("timeMs")
                        .and_then(Value::as_f64)
                        .map(|ms| ms / 1000.0)
                        .or_else(|| {
                            item.get("timeSec")
                                .or_else(|| item.get("seconds"))
                                .and_then(Value::as_f64)
                        })
                        .unwrap_or(0.0);
                    let label = item
                        .get("text")
                        .or_else(|| item.get("label"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    out.push_str(&format!("\n  - [{}] {label}", format_timestamp_mm_ss(sec)));
                }
            }
            out
        }
        "file" => {
            let title = file_name
                .as_deref()
                .or_else(|| text("title"))
                .unwrap_or("File");
            format!("- {}", md_link(title, target))
        }
        // A frame is a heading in reading order. A shape is worth its words, not its outline.
        "frame" => text("title")
            .map(|title| format!("## {}", escape_md_label(title)))
            .unwrap_or_default(),
        "shape" => text("text").unwrap_or("").to_string(),
        "table" => render_table_markdown(&payload),
        other => {
            let mut out = String::new();
            if let Some(ref fb) = block.fallback_text {
                if !fb.is_empty() {
                    out.push_str(fb);
                    out.push_str("\n\n");
                }
            }
            let envelope = serde_json::json!({
                "block_type": other,
                "schema_version": block.schema_version,
                "payload": payload,
            });
            let pretty = serde_json::to_string_pretty(&envelope).unwrap_or_default();
            out.push_str("```json\n");
            out.push_str(&pretty);
            out.push_str("\n```");
            out
        }
    }
}

fn render_page_markdown(
    snap: &NotePageSnapshot,
    att_paths: &BTreeMap<String, String>,
    attachments: &BTreeMap<String, CanvasAttachmentDto>,
) -> String {
    let mut out = format!("# {}\n\n", snap.page.title);
    for block in reading_order(&snap.blocks) {
        let section = render_block_markdown(block, att_paths, attachments);
        if !section.is_empty() {
            out.push_str(&section);
            out.push_str("\n\n");
        }
    }

    if !snap.edges.is_empty() {
        let block_labels: BTreeMap<&str, String> = snap
            .blocks
            .iter()
            .map(|b| {
                let parsed: Value = serde_json::from_str(&b.payload_json).unwrap_or(Value::Null);
                let raw_label = parsed
                    .get("title")
                    .or_else(|| parsed.get("text"))
                    .or_else(|| parsed.get("caption"))
                    .or_else(|| parsed.get("url"))
                    .and_then(Value::as_str)
                    .or(b.fallback_text.as_deref())
                    .unwrap_or(&b.block_type);
                let cleaned_label = strip_ov_wysiwyg_wrappers(raw_label);
                let single_line: String = cleaned_label
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
                    .chars()
                    .take(40)
                    .collect();
                let label = if single_line.is_empty() {
                    b.id.clone()
                } else {
                    single_line
                };
                (b.id.as_str(), label)
            })
            .collect();
        out.push_str("## Connections\n\n");
        for edge in &snap.edges {
            let from_label = block_labels
                .get(edge.from_block_id.as_str())
                .map(String::as_str)
                .unwrap_or(&edge.from_block_id);
            let to_label = block_labels
                .get(edge.to_block_id.as_str())
                .map(String::as_str)
                .unwrap_or(&edge.to_block_id);
            if let Some(ref label) = edge.label {
                if !label.is_empty() {
                    out.push_str(&format!("- `{from_label}` --({label})--> `{to_label}`\n"));
                    continue;
                }
            }
            out.push_str(&format!("- `{from_label}` --> `{to_label}`\n"));
        }
    }
    out
}

/// First free folder `name`, `name (2)`, ... An earlier export may hold the user's own edits,
/// so every export gets a folder of its own.
fn unused_export_root(
    cas: &dyn NotesCasPort,
    parent: &ResourceUri,
    name: &str,
) -> Result<ResourceUri, AppError> {
    for n in 1..=9999u32 {
        let candidate = if n == 1 {
            name.to_string()
        } else {
            format!("{name} ({n})")
        };
        let uri = join_dir_child_uri(parent, &candidate)?;
        if !cas.exists(&uri)? {
            return uri.canonical_directory();
        }
    }
    Err(AppError::already_exists(name))
}

pub fn export_markdown_dir(
    ctx: &ExportContext<'_>,
    args: &NotesExportMarkdownArgs,
) -> Result<NotesExportResult, AppError> {
    let parent_uri = ResourceUri::parse(&args.output_dir_uri)?.canonical_directory()?;
    let (root_name, _tree_subset, snapshots) =
        resolve_scope(ctx.storage, ctx.device_id, args.scope, &args.target_id)?;
    let attachments_map = collect_attachments(ctx.storage, &snapshots)?;

    let export_root_uri = unused_export_root(ctx.cas, &parent_uri, &root_name)?;
    ctx.cas.ensure_dir(&export_root_uri)?;

    let mut att_rel_paths = BTreeMap::new();
    let mut managed_assets_exported: u32 = 0;
    let mut linked_assets_referenced: u32 = 0;
    let mut bytes_written: u64 = 0;
    let mut assets_dir_created = false;

    for att in attachments_map.values() {
        match att.storage_mode {
            NotesAttachmentMode::Managed => {
                let cas_uri = cas::cas_object_uri(ctx.app_data_uri, &att.blake3_hash, &att.mime)?;
                if !ctx.cas.exists(&cas_uri)? {
                    continue;
                }
                if !assets_dir_created {
                    let assets_dir_uri =
                        join_dir_child_uri(&export_root_uri, "assets")?.canonical_directory()?;
                    ctx.cas.ensure_dir(&assets_dir_uri)?;
                    assets_dir_created = true;
                }
                let bytes = ctx
                    .cas
                    .read_full(&cas_uri, MAX_CANVAS_MANAGED_ATTACHMENT_BYTES)?;
                let fname = attachment_export_filename(att);
                let rel = format!("assets/{fname}");
                let dest_uri = join_dir_child_uri(&export_root_uri, &rel)?;
                ctx.cas.create_atomic(&dest_uri, &bytes)?;
                bytes_written = bytes_written.saturating_add(bytes.len() as u64);
                managed_assets_exported = managed_assets_exported.saturating_add(1);
                att_rel_paths.insert(att.id.clone(), rel);
            }
            NotesAttachmentMode::Linked => {
                linked_assets_referenced = linked_assets_referenced.saturating_add(1);
            }
        }
    }

    let mut used_stems = BTreeSet::new();
    let mut blocks_exported: u32 = 0;
    for snap in &snapshots {
        let base_stem = sanitize_export_name(&snap.page.title);
        let md = render_page_markdown(snap, &att_rel_paths, &attachments_map);
        let md_bytes = md.as_bytes();
        let mut counter = 1usize;
        loop {
            if counter > 9999 {
                return Err(AppError::already_exists(&base_stem));
            }
            let stem = if counter == 1 {
                base_stem.clone()
            } else {
                format!("{base_stem}-{counter}")
            };
            counter += 1;
            if !used_stems.insert(stem.to_lowercase()) {
                continue;
            }
            let file_uri = join_dir_child_uri(&export_root_uri, &format!("{stem}.md"))?;
            match ctx.cas.create_atomic(&file_uri, md_bytes) {
                Ok(()) => break,
                Err(err) if err.params["reason"] == "write_conflict" => continue,
                Err(err) => return Err(err),
            }
        }
        bytes_written = bytes_written.saturating_add(md_bytes.len() as u64);
        blocks_exported = blocks_exported.saturating_add(snap.blocks.len() as u32);
    }

    Ok(NotesExportResult {
        output_uri: export_root_uri.as_str().to_string(),
        pages_exported: snapshots.len() as u32,
        blocks_exported,
        managed_assets_exported,
        linked_assets_referenced,
        missing_assets: count_missing(
            &snapshots,
            &attachments_map,
            &att_rel_paths.keys().map(String::as_str).collect(),
        ),
        bytes_written,
    })
}

/// Verifies the structural, schema, and BLAKE3 integrity of an `.ovnote` archive buffer.
pub fn verify_ovnote_bytes(bytes: &[u8]) -> Result<OvnoteManifest, AppError> {
    use std::io::Read;
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| AppError::internal(format!("ovnote open zip: {e}")))?;

    let mut manifest_raw = String::new();
    archive
        .by_name("manifest.json")
        .map_err(|e| AppError::internal(format!("ovnote missing manifest: {e}")))?
        .read_to_string(&mut manifest_raw)
        .map_err(|e| AppError::internal(format!("ovnote read manifest: {e}")))?;

    let manifest: OvnoteManifest = serde_json::from_str(&manifest_raw)
        .map_err(|e| AppError::internal(format!("ovnote parse manifest: {e}")))?;
    if manifest.format != OVNOTE_FORMAT {
        return Err(AppError::internal("ovnote_invalid_format"));
    }
    if manifest.format_version != OVNOTE_FORMAT_VERSION {
        return Err(AppError::internal("ovnote_unsupported_version"));
    }

    for page in &manifest.pages {
        let mut page_raw = String::new();
        archive
            .by_name(&page.path)
            .map_err(|e| AppError::internal(format!("ovnote missing page {}: {e}", page.path)))?
            .read_to_string(&mut page_raw)
            .map_err(|e| AppError::internal(format!("ovnote read page {}: {e}", page.path)))?;
        let snap: NotePageSnapshot = serde_json::from_str(&page_raw)
            .map_err(|e| AppError::internal(format!("ovnote parse page {}: {e}", page.path)))?;
        if snap.page.id != page.id {
            return Err(AppError::internal("ovnote_page_id_mismatch"));
        }
    }

    for att in &manifest.attachments {
        match att.storage_mode {
            NotesAttachmentMode::Managed => {
                let archive_path = att
                    .archive_path
                    .as_deref()
                    .ok_or_else(|| AppError::internal("ovnote_managed_missing_path"))?;
                let mut data = Vec::new();
                archive
                    .by_name(archive_path)
                    .map_err(|e| {
                        AppError::internal(format!("ovnote missing asset {archive_path}: {e}"))
                    })?
                    .read_to_end(&mut data)
                    .map_err(|e| {
                        AppError::internal(format!("ovnote read asset {archive_path}: {e}"))
                    })?;
                let actual_hash = blake3::hash(&data).to_hex().to_string();
                if actual_hash != att.blake3_hash {
                    return Err(AppError::internal("ovnote_asset_hash_mismatch"));
                }
            }
            NotesAttachmentMode::Linked => {
                if att.archive_path.is_some() {
                    return Err(AppError::internal("ovnote_linked_must_not_be_embedded"));
                }
            }
        }
    }

    Ok(manifest)
}

fn read_zip_entry_bounded(
    archive: &mut zip::ZipArchive<Cursor<&[u8]>>,
    name: &str,
    max_bytes: u64,
    total_read: &mut u64,
) -> Result<Vec<u8>, AppError> {
    if !is_safe_archive_path(name) {
        return Err(AppError::internal("ovnote_unsafe_archive_path"));
    }
    let entry = archive
        .by_name(name)
        .map_err(|e| AppError::internal(format!("ovnote missing entry {name}: {e}")))?;
    let mut buf = Vec::new();
    let mut limited = entry.take(max_bytes.saturating_add(1));
    limited
        .read_to_end(&mut buf)
        .map_err(|e| AppError::internal(format!("ovnote read entry {name}: {e}")))?;
    if buf.len() as u64 > max_bytes {
        return Err(AppError::internal("ovnote_entry_too_large"));
    }
    *total_read = total_read.saturating_add(buf.len() as u64);
    if *total_read > MAX_OVNOTE_TOTAL_BYTES {
        return Err(AppError::internal("ovnote_exceeds_size_limit"));
    }
    Ok(buf)
}

/// Imports an `.ovnote` archive into a brand-new Notebook with fresh UUID v7 keys,
/// remapping sections, pages, blocks, edges, and managed/linked attachments while
/// preserving unknown block types losslessly.
pub fn import_ovnote(
    ctx: &ExportContext<'_>,
    hlc_fn: &dyn Fn() -> String,
    args: &NotesImportOvnoteArgs,
) -> Result<NotesImportResult, AppError> {
    let input_uri = ResourceUri::parse(&args.input_uri)?;
    let archive_bytes = ctx
        .cas
        .read_full(&input_uri, MAX_OVNOTE_TOTAL_BYTES as usize)?;
    let mut archive = zip::ZipArchive::new(Cursor::new(archive_bytes.as_slice()))
        .map_err(|e| AppError::internal(format!("ovnote open zip: {e}")))?;
    if archive.len() > MAX_OVNOTE_ENTRIES {
        return Err(AppError::internal("ovnote_too_many_entries"));
    }
    for idx in 0..archive.len() {
        let entry = archive
            .by_index(idx)
            .map_err(|e| AppError::internal(format!("ovnote index {idx}: {e}")))?;
        let name = entry.name();
        let check_path = if entry.is_dir() {
            name.trim_end_matches('/')
        } else {
            name
        };
        if !is_safe_archive_path(check_path) {
            return Err(AppError::internal("ovnote_unsafe_archive_path"));
        }
    }

    let mut total_read = 0u64;
    let manifest_bytes = read_zip_entry_bounded(
        &mut archive,
        "manifest.json",
        4 * 1024 * 1024,
        &mut total_read,
    )?;
    let manifest: OvnoteManifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|e| AppError::internal(format!("ovnote parse manifest: {e}")))?;
    if manifest.format != OVNOTE_FORMAT {
        return Err(AppError::internal("ovnote_invalid_format"));
    }
    if manifest.format_version != OVNOTE_FORMAT_VERSION {
        return Err(AppError::internal("ovnote_unsupported_version"));
    }

    // Phase 1 (Pre-flight validation): decode & verify every title, page snapshot, geometry,
    // and managed attachment's BLAKE3 hash + MIME magic BEFORE writing any rows to SQLite,
    // so corrupt or tampered `.ovnote` archives leave zero partial data.
    let nb_title = match manifest.tree.notebooks.first() {
        Some(n) if !n.title.trim().is_empty() => crate::validate_title(&n.title)?,
        _ => "Imported".to_string(),
    };
    for sec in &manifest.tree.sections {
        crate::validate_title(&sec.title)?;
    }

    let mut validated_pages: Vec<(String, NotePageSnapshot)> =
        Vec::with_capacity(manifest.pages.len());
    let mut referenced_att_ids: BTreeSet<String> = BTreeSet::new();
    for page_entry in &manifest.pages {
        let page_bytes = read_zip_entry_bounded(
            &mut archive,
            &page_entry.path,
            32 * 1024 * 1024,
            &mut total_read,
        )?;
        let mut snap: NotePageSnapshot = serde_json::from_slice(&page_bytes)
            .map(upgraded)
            .map_err(|e| AppError::internal(format!("ovnote parse page: {e}")))?;
        if snap.page.id != page_entry.id {
            return Err(AppError::internal("ovnote_page_id_mismatch"));
        }
        snap.page.title = crate::validate_title(&snap.page.title)?;
        crate::validate_viewport(&snap.viewport)?;
        // Opening a page looks its sources up, and an archive must not choose what is visited.
        // Ours name no addresses since ADR-026; older or hand-made ones may.
        snap.blocks
            .iter_mut()
            .for_each(doc_ref::strip_local_addresses);
        for block in &snap.blocks {
            crate::validate_block(block, &snap.page.id)?;
            for id in &block.attachment_ids {
                if !id.is_empty() {
                    referenced_att_ids.insert(id.clone());
                }
            }
            if let Ok(val) = serde_json::from_str::<Value>(&block.payload_json) {
                if let Some(id) = val.get("attachmentId").and_then(Value::as_str) {
                    if !id.is_empty() {
                        referenced_att_ids.insert(id.to_string());
                    }
                }
                if block.block_type == "text" {
                    if let Some(txt) = val.get("text").and_then(Value::as_str) {
                        for rest in txt.split("](ov-att://").skip(1) {
                            if let Some((id, _)) = rest.split_once(')') {
                                if !id.is_empty() {
                                    referenced_att_ids.insert(id.to_string());
                                }
                            }
                        }
                    }
                }
            }
        }
        for edge in &snap.edges {
            crate::validate_edge(edge, &snap.page.id)?;
        }
        validated_pages.push((page_entry.section_id.clone(), snap));
    }

    struct ValidatedAtt<'a> {
        old_id: &'a str,
        mime: &'a str,
        data: Vec<u8>,
    }
    let mut validated_atts: Vec<ValidatedAtt<'_>> = Vec::with_capacity(manifest.attachments.len());
    for att in &manifest.attachments {
        match att.storage_mode {
            NotesAttachmentMode::Managed => {
                if !referenced_att_ids.contains(&att.id) {
                    continue;
                }
                let archive_path = att
                    .archive_path
                    .as_deref()
                    .ok_or_else(|| AppError::internal("ovnote_managed_missing_path"))?;
                let data = read_zip_entry_bounded(
                    &mut archive,
                    archive_path,
                    MAX_CANVAS_MANAGED_ATTACHMENT_BYTES as u64,
                    &mut total_read,
                )?;
                let actual_hash = blake3::hash(&data).to_hex().to_string();
                if actual_hash != att.blake3_hash {
                    return Err(AppError::internal("ovnote_asset_hash_mismatch"));
                }
                cas::verify_attachment_payload(&att.mime, &data)?;
                validated_atts.push(ValidatedAtt {
                    old_id: &att.id,
                    mime: &att.mime,
                    data,
                });
            }
            // A linked file stayed on the other computer. Its card asks to be linked again.
            NotesAttachmentMode::Linked => {
                if att.archive_path.is_some() {
                    return Err(AppError::internal("ovnote_linked_must_not_be_embedded"));
                }
            }
        }
    }

    // Phase 2 (Commit): all entries are verified valid — materialize notebook, sections, pages & CAS.
    let now = now_unix_ms();
    let new_nb_id = Uuid::now_v7().to_string();
    ctx.storage
        .create_notebook(&new_nb_id, &nb_title, ctx.device_id, &hlc_fn(), now)?;

    let mut sec_map: HashMap<String, String> = HashMap::new();
    for sec in &manifest.tree.sections {
        let new_sec_id = Uuid::now_v7().to_string();
        ctx.storage.create_section(
            &new_sec_id,
            &new_nb_id,
            &sec.title,
            ctx.device_id,
            &hlc_fn(),
            now,
        )?;
        sec_map.insert(sec.id.clone(), new_sec_id);
    }

    let mut default_sec_id: Option<String> = None;
    let mut first_page_id: Option<String> = None;
    let mut loaded_pages: Vec<(String, NotePageSnapshot)> =
        Vec::with_capacity(validated_pages.len());
    for (orig_sec_id, snap) in validated_pages {
        let target_sec = match sec_map.get(&orig_sec_id) {
            Some(id) => id.clone(),
            None => match default_sec_id {
                Some(ref id) => id.clone(),
                None => {
                    let sid = Uuid::now_v7().to_string();
                    ctx.storage.create_section(
                        &sid,
                        &new_nb_id,
                        &nb_title,
                        ctx.device_id,
                        &hlc_fn(),
                        now,
                    )?;
                    default_sec_id = Some(sid.clone());
                    sid
                }
            },
        };
        let new_page_id = Uuid::now_v7().to_string();
        ctx.storage.create_page(
            &new_page_id,
            &target_sec,
            &snap.page.title,
            ctx.device_id,
            &hlc_fn(),
            now,
        )?;
        if first_page_id.is_none() {
            first_page_id = Some(new_page_id.clone());
        }
        loaded_pages.push((new_page_id, snap));
    }

    // Ingest pre-validated managed attachments using the first imported page as anchor.
    let mut att_map: HashMap<String, String> = HashMap::new();
    let mut managed_assets_imported: u32 = 0;
    let anchor_page = first_page_id.clone();
    for ValidatedAtt { old_id, mime, data } in validated_atts {
        let Some(ref page_id) = anchor_page else {
            break;
        };
        let hlc_ts = hlc_fn();
        let cas_ctx = cas::CasContext {
            storage: ctx.storage,
            cas: ctx.cas,
            app_data_uri: ctx.app_data_uri,
            device_id: ctx.device_id,
            hlc_ts: &hlc_ts,
        };
        let ingested = cas::ingest_managed(&cas_ctx, page_id, mime, &data)?;
        att_map.insert(old_id.to_string(), ingested.attachment.id);
        managed_assets_imported = managed_assets_imported.saturating_add(1);
    }

    let mut pages_imported: u32 = 0;
    let mut blocks_imported: u32 = 0;
    for (new_page_id, snap) in loaded_pages {
        let mut block_id_map: HashMap<String, String> = HashMap::new();
        let mut upsert_blocks: Vec<CanvasBlockDto> = Vec::with_capacity(snap.blocks.len());
        for blk in &snap.blocks {
            let new_blk_id = Uuid::now_v7().to_string();
            block_id_map.insert(blk.id.clone(), new_blk_id.clone());
            let new_atts: Vec<String> = blk
                .attachment_ids
                .iter()
                .filter_map(|old| att_map.get(old).cloned())
                .collect();
            let payload_json = match serde_json::from_str::<Value>(&blk.payload_json) {
                Ok(mut val) => {
                    if let Some(obj) = val.as_object_mut() {
                        if let Some(old_att) = obj
                            .get("attachmentId")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                        {
                            if let Some(new_att) = att_map.get(&old_att) {
                                obj.insert(
                                    "attachmentId".to_string(),
                                    Value::String(new_att.clone()),
                                );
                            }
                        }
                        if blk.block_type == "text" {
                            if let Some(txt) = obj.get("text").and_then(Value::as_str) {
                                if txt.contains("](ov-att://") {
                                    let rewritten = rewrite_inline_att_ids(txt, &att_map);
                                    obj.insert("text".to_string(), Value::String(rewritten));
                                }
                            }
                        }
                    }
                    serde_json::to_string(&val).unwrap_or_else(|_| blk.payload_json.clone())
                }
                Err(_) => blk.payload_json.clone(),
            };
            // Cards arrive without an address: they keep their text but lead nowhere.
            let no_source = matches!(blk.block_type.as_str(), "doc_ref" | "file");
            let missing_att = no_source
                || (!blk.attachment_ids.is_empty() && new_atts.is_empty())
                || (blk.source_missing && new_atts.is_empty());
            upsert_blocks.push(CanvasBlockDto {
                id: new_blk_id,
                page_id: new_page_id.clone(),
                block_type: blk.block_type.clone(),
                x: blk.x,
                y: blk.y,
                w: blk.w,
                h: blk.h,
                z_index: blk.z_index,
                payload_json,
                attachment_ids: new_atts,
                file_id: blk.file_id.clone(),
                canonical_key: blk.canonical_key.clone(),
                source_uri: None,
                anchor_json: blk.anchor_json.clone(),
                source_missing: missing_att,
                fallback_text: blk.fallback_text.clone(),
                schema_version: blk.schema_version,
                updated_at: now,
            });
        }
        let mut upsert_edges: Vec<CanvasEdgeDto> = Vec::with_capacity(snap.edges.len());
        for edge in &snap.edges {
            let Some(new_from) = block_id_map.get(&edge.from_block_id) else {
                continue;
            };
            let Some(new_to) = block_id_map.get(&edge.to_block_id) else {
                continue;
            };
            if new_from == new_to {
                continue;
            }
            upsert_edges.push(CanvasEdgeDto {
                id: Uuid::now_v7().to_string(),
                page_id: new_page_id.clone(),
                from_block_id: new_from.clone(),
                to_block_id: new_to.clone(),
                from_port: edge.from_port.clone(),
                to_port: edge.to_port.clone(),
                style_json: edge.style_json.clone(),
                label: edge.label.clone(),
                updated_at: now,
            });
        }
        blocks_imported = blocks_imported.saturating_add(upsert_blocks.len() as u32);
        ctx.storage.apply_page_patch(
            &NotesSavePagePatchArgs {
                page_id: new_page_id,
                viewport: Some(snap.viewport),
                upsert_blocks,
                delete_block_ids: Vec::new(),
                upsert_edges,
                delete_edge_ids: Vec::new(),
                expected_deletes: None,
                source_view_id: None,
            },
            ctx.device_id,
            &hlc_fn(),
            now,
        )?;
        pages_imported = pages_imported.saturating_add(1);
    }

    Ok(NotesImportResult {
        notebook_id: new_nb_id,
        first_page_id,
        pages_imported,
        blocks_imported,
        managed_assets_imported,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_shapes_and_tables_become_plain_markdown() {
        let render = |block_type: &str, payload: Value| {
            let block = CanvasBlockDto {
                id: "b".into(),
                page_id: "p".into(),
                block_type: block_type.into(),
                x: 0.0,
                y: 0.0,
                w: 10.0,
                h: 10.0,
                z_index: 0,
                payload_json: payload.to_string(),
                attachment_ids: vec![],
                file_id: None,
                canonical_key: None,
                source_uri: None,
                anchor_json: None,
                source_missing: false,
                fallback_text: None,
                schema_version: 1,
                updated_at: 0,
            };
            render_block_markdown(&block, &BTreeMap::new(), &BTreeMap::new())
        };
        assert_eq!(
            render("frame", serde_json::json!({"title": "Plan"})),
            "## Plan"
        );
        assert_eq!(render("frame", serde_json::json!({"title": ""})), "");
        assert_eq!(
            render(
                "shape",
                serde_json::json!({"kind": "rect", "text": "Start"})
            ),
            "Start"
        );
        assert_eq!(render("shape", serde_json::json!({"kind": "arrow"})), "");
        assert_eq!(
            render(
                "table",
                serde_json::json!({"rows": [["Name", "A|B"], ["two\nlines"]]})
            ),
            "| Name | A\\|B |\n| --- | --- |\n| two<br>lines |  |"
        );
        assert_eq!(render("table", serde_json::json!({"rows": []})), "");
    }

    #[test]
    fn what_a_frame_holds_is_written_under_its_own_heading() {
        let block = |id: &str, block_type: &str, x: f64, y: f64, h: f64| CanvasBlockDto {
            id: id.into(),
            page_id: "p".into(),
            block_type: block_type.into(),
            x,
            y,
            w: if block_type == "frame" { 460.0 } else { 360.0 },
            h,
            z_index: 0,
            payload_json: serde_json::json!({"title": id, "text": id}).to_string(),
            attachment_ids: vec![],
            file_id: None,
            canonical_key: None,
            source_uri: None,
            anchor_json: None,
            source_missing: false,
            fallback_text: None,
            schema_version: 1,
            updated_at: 0,
        };
        let snap = NotePageSnapshot {
            page: NotePageSummary {
                id: "p".into(),
                section_id: "s".into(),
                title: "Page".into(),
                sort_order: 0,
                updated_at: 0,
            },
            viewport: Default::default(),
            blocks: vec![
                block("Left", "frame", 0.0, 0.0, 700.0),
                block("Right", "frame", 500.0, 0.0, 700.0),
                block("a1", "text", 20.0, 60.0, 200.0),
                block("b1", "text", 520.0, 60.0, 200.0),
                block("a2", "text", 20.0, 300.0, 200.0),
            ],
            edges: vec![],
        };
        assert_eq!(
            render_page_markdown(&snap, &BTreeMap::new(), &BTreeMap::new()),
            "# Page\n\n## Left\n\na1\n\na2\n\n## Right\n\nb1\n\n"
        );
    }

    #[test]
    fn excerpt_picture_is_shown_but_not_taken_for_the_source() {
        let mut block = CanvasBlockDto {
            id: "b".into(),
            page_id: "p".into(),
            block_type: "doc_ref".into(),
            x: 0.0,
            y: 0.0,
            w: 10.0,
            h: 10.0,
            z_index: 0,
            payload_json: r#"{"title":"cat.png","excerpt":"cat","attachmentId":"a"}"#.into(),
            attachment_ids: vec!["a".into()],
            file_id: None,
            canonical_key: None,
            source_uri: Some("file:///C:/Users/me/cat.png".into()),
            anchor_json: None,
            source_missing: false,
            fallback_text: None,
            schema_version: 2,
            updated_at: 0,
        };
        let paths = BTreeMap::from([("a".to_string(), "assets/a.webp".to_string())]);
        assert_eq!(
            render_block_markdown(&block, &paths, &BTreeMap::new()),
            "![](assets/a.webp)\n\n> cat\n- Source: cat.png"
        );
        block.attachment_ids.clear();
        block.payload_json = r#"{"title":"cat.png","excerpt":"cat"}"#.into();
        assert_eq!(
            render_block_markdown(&block, &BTreeMap::new(), &BTreeMap::new()),
            "> cat\n- Source: cat.png"
        );
    }

    #[test]
    fn missing_pictures_stay_visible_and_never_leak_internal_addresses() {
        let lost = CanvasAttachmentDto {
            id: "lost".into(),
            blake3_hash: "h".into(),
            mime: "image/png".into(),
            size_bytes: 1,
            storage_mode: NotesAttachmentMode::Managed,
            local_uri: None,
            ref_count: 1,
        };
        let attachments = BTreeMap::from([("lost".to_string(), lost)]);
        assert_eq!(
            rewrite_inline_att_links(
                "a ![](ov-att://lost) b ![cap](ov-att://unknown) c",
                &BTreeMap::new(),
                &attachments,
            ),
            "a ![](assets/lost.png) b ![cap](assets/unknown) c"
        );

        let mut block = CanvasBlockDto {
            id: "b".into(),
            page_id: "p".into(),
            block_type: "image".into(),
            x: 0.0,
            y: 0.0,
            w: 10.0,
            h: 10.0,
            z_index: 0,
            payload_json: r#"{"attachmentId":"lost"}"#.into(),
            attachment_ids: vec!["lost".into()],
            file_id: None,
            canonical_key: None,
            source_uri: None,
            anchor_json: None,
            source_missing: false,
            fallback_text: None,
            schema_version: 1,
            updated_at: 0,
        };
        let render =
            |block: &CanvasBlockDto| render_block_markdown(block, &BTreeMap::new(), &attachments);
        assert_eq!(render(&block), "![lost.png](assets/lost.png)");
        block.source_uri = Some("file:///C:/private/original.png".into());
        assert_eq!(render(&block), "![original.png](assets/lost.png)");
        let mut linked = attachments.clone();
        linked.get_mut("lost").unwrap().storage_mode = NotesAttachmentMode::Linked;
        assert_eq!(
            render_block_markdown(&block, &BTreeMap::new(), &linked),
            "original.png"
        );
        block.payload_json = r#"{"attachmentId":"lost","caption":"Plan"}"#.into();
        assert_eq!(render(&block), "![Plan](assets/lost.png)");
        // Nothing was ever attached.
        block.attachment_ids.clear();
        block.payload_json = r#"{"caption":"Plan"}"#.into();
        assert_eq!(render(&block), "Plan");
    }

    #[test]
    fn inline_media_left_in_place_is_named_without_its_folder() {
        let linked = |id: &str| CanvasAttachmentDto {
            id: id.into(),
            blake3_hash: "h".into(),
            mime: "image/png".into(),
            size_bytes: 1,
            storage_mode: NotesAttachmentMode::Linked,
            local_uri: Some("file:///C:/Users/me/big%20shot.png".into()),
            ref_count: 1,
        };
        let attachments = BTreeMap::from([("far".to_string(), linked("far"))]);
        let paths = BTreeMap::from([("near".to_string(), "assets/near.png".to_string())]);
        assert_eq!(
            rewrite_inline_att_links(
                "a [x] ![](ov-att://far) b ![cap](ov-att://far) c ![n](ov-att://near) d",
                &paths,
                &attachments,
            ),
            "a [x] big shot.png b cap c ![n](assets/near.png) d"
        );
    }

    #[test]
    fn sanitize_export_name_handles_reserved_stems_with_dots() {
        assert_eq!(sanitize_export_name("CON"), "CON_");
        assert_eq!(sanitize_export_name("CON.txt"), "CON_.txt");
        assert_eq!(sanitize_export_name("NUL.md"), "NUL_.md");
    }
}
