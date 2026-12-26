//! Open, lock-in-free exporters for OmniView free-form notes & infinite canvas (ADR-025 / P2-09).
//!
//! Zero direct `std::fs` or OS path usage: all reads/writes flow through [`NotesCasPort`].
//! Reuses the workspace `zip` crate (`deflate`) for `.ovnote` archives.

use crate::cas;
use omniview_core::{
    AppError, CanvasAttachmentDto, CanvasBlockDto, NotePageSnapshot, NotePageSummary,
    NoteSectionSummary, NotebookSummary, NotesAttachmentMode, NotesCasPort,
    NotesExportMarkdownArgs, NotesExportOvnoteArgs, NotesExportResult, NotesExportScope,
    NotesStoragePort, NotesTreeSnapshot, ResourceUri, MAX_CANVAS_MANAGED_ATTACHMENT_BYTES,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::io::{Cursor, Write};
use std::time::{SystemTime, UNIX_EPOCH};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

pub const OVNOTE_FORMAT: &str = "omniview.ovnote";
pub const OVNOTE_FORMAT_VERSION: u32 = 1;
const MAX_OVNOTE_TOTAL_BYTES: u64 = 256 * 1024 * 1024;
const MAX_EXPORT_NAME_CHARS: usize = 64;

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
        return format!("{final_stem}_");
    }
    final_stem.to_string()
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
            Ok((root_name, subset, vec![snap]))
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
                snapshots.push(storage.load_page(&pm.id, device_id)?);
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

fn attachment_export_filename(att: &CanvasAttachmentDto) -> String {
    let ext = cas::safe_ext_for_mime(&att.mime);
    format!("{}.{}", sanitize_export_name(&att.id), ext)
}

fn join_dir_child_uri(base_dir: &ResourceUri, child: &str) -> Result<ResourceUri, AppError> {
    base_dir.canonical_directory()?.resolve_relative(child)
}

pub fn export_ovnote(
    ctx: &ExportContext<'_>,
    args: &NotesExportOvnoteArgs,
) -> Result<NotesExportResult, AppError> {
    let output_uri = ResourceUri::parse(&args.output_uri)?;
    let (_root_name, tree_subset, snapshots) =
        resolve_scope(ctx.storage, ctx.device_id, args.scope, &args.target_id)?;
    let attachments_map = collect_attachments(ctx.storage, &snapshots)?;

    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let mut writer = ZipWriter::new(Cursor::new(Vec::<u8>::new()));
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
                    local_uri: att.local_uri.clone(),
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

    let cursor = writer
        .finish()
        .map_err(|e| AppError::internal(format!("zip finish: {e}")))?;
    let zip_bytes = cursor.into_inner();
    ctx.cas.write_atomic(&output_uri, &zip_bytes)?;

    Ok(NotesExportResult {
        output_uri: output_uri.as_str().to_string(),
        pages_exported: snapshots.len() as u32,
        blocks_exported,
        managed_assets_exported,
        linked_assets_referenced,
        bytes_written: zip_bytes.len() as u64,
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

fn render_block_markdown(
    block: &CanvasBlockDto,
    att_paths: &BTreeMap<String, String>,
    attachments: &BTreeMap<String, CanvasAttachmentDto>,
) -> String {
    let payload: Value = serde_json::from_str(&block.payload_json).unwrap_or(Value::Null);
    let resolve_att_ref = |val: &Value| -> String {
        if let Some(att_id) = block
            .attachment_ids
            .first()
            .map(String::as_str)
            .or_else(|| val.get("attachmentId").and_then(Value::as_str))
        {
            if let Some(rel) = att_paths.get(att_id) {
                return rel.clone();
            }
            if let Some(att) = attachments.get(att_id) {
                if let Some(ref uri) = att.local_uri {
                    return uri.clone();
                }
            }
        }
        block
            .source_uri
            .as_deref()
            .or_else(|| {
                val.get("uri")
                    .or_else(|| val.get("localUri"))
                    .and_then(Value::as_str)
            })
            .unwrap_or("")
            .to_string()
    };

    match block.block_type.as_str() {
        "text" => payload
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        "image" => {
            let caption = payload
                .get("caption")
                .or_else(|| payload.get("alt"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let src = resolve_att_ref(&payload);
            format!("![{caption}]({src})")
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
                format!("- [{title}]({url})")
            } else {
                format!("- [{title}]({url})\n  {note}")
            }
        }
        "doc_ref" => {
            let title = payload
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("Reference");
            let excerpt = payload.get("excerpt").and_then(Value::as_str).unwrap_or("");
            let src = block
                .source_uri
                .as_deref()
                .or_else(|| payload.get("sourceUri").and_then(Value::as_str))
                .unwrap_or("");
            let mut out = String::new();
            if !excerpt.is_empty() {
                for line in excerpt.lines() {
                    out.push_str("> ");
                    out.push_str(line);
                    out.push('\n');
                }
            }
            out.push_str(&format!("- Source: [{title}]({src})"));
            if let Some(ref anchor) = block.anchor_json {
                out.push_str(&format!(" (`{anchor}`)"));
            }
            out
        }
        "audio" | "video" => {
            let title = payload
                .get("title")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(if block.block_type == "audio" {
                    "Audio"
                } else {
                    "Video"
                });
            let src = resolve_att_ref(&payload);
            let mut out = format!("- [{title}]({src})");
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
            let uri = block
                .source_uri
                .as_deref()
                .or_else(|| payload.get("uri").and_then(Value::as_str))
                .unwrap_or("");
            let title = block
                .source_uri
                .as_deref()
                .and_then(|u| ResourceUri::parse(u).ok())
                .and_then(|u| u.last_segment())
                .or_else(|| {
                    payload
                        .get("title")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                })
                .unwrap_or_else(|| "File".to_string());
            format!("- [{title}]({uri})")
        }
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
    let mut sorted_blocks: Vec<&CanvasBlockDto> = snap.blocks.iter().collect();
    sorted_blocks.sort_by(|a, b| {
        (a.y.round() as i64)
            .cmp(&(b.y.round() as i64))
            .then_with(|| (a.x.round() as i64).cmp(&(b.x.round() as i64)))
            .then_with(|| a.z_index.cmp(&b.z_index))
            .then_with(|| a.id.cmp(&b.id))
    });

    for block in sorted_blocks {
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
                let single_line: String = raw_label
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

pub fn export_markdown_dir(
    ctx: &ExportContext<'_>,
    args: &NotesExportMarkdownArgs,
) -> Result<NotesExportResult, AppError> {
    let parent_uri = ResourceUri::parse(&args.output_dir_uri)?.canonical_directory()?;
    let (root_name, _tree_subset, snapshots) =
        resolve_scope(ctx.storage, ctx.device_id, args.scope, &args.target_id)?;
    let attachments_map = collect_attachments(ctx.storage, &snapshots)?;

    let export_root_uri = join_dir_child_uri(&parent_uri, &root_name)?.canonical_directory()?;
    ctx.cas.ensure_dir(&export_root_uri)?;

    let mut att_rel_paths = BTreeMap::new();
    let mut managed_assets_exported: u32 = 0;
    let mut linked_assets_referenced: u32 = 0;
    let mut bytes_written: u64 = 0;
    let mut assets_dir_created = false;

    for att in attachments_map.values() {
        match att.storage_mode {
            NotesAttachmentMode::Managed => {
                if !assets_dir_created {
                    let assets_dir_uri =
                        join_dir_child_uri(&export_root_uri, "assets")?.canonical_directory()?;
                    ctx.cas.ensure_dir(&assets_dir_uri)?;
                    assets_dir_created = true;
                }
                let cas_uri = cas::cas_object_uri(ctx.app_data_uri, &att.blake3_hash, &att.mime)?;
                let bytes = ctx
                    .cas
                    .read_full(&cas_uri, MAX_CANVAS_MANAGED_ATTACHMENT_BYTES)?;
                let fname = attachment_export_filename(att);
                let rel = format!("assets/{fname}");
                let dest_uri = join_dir_child_uri(&export_root_uri, &rel)?;
                ctx.cas.write_atomic(&dest_uri, &bytes)?;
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
        let mut stem = base_stem.clone();
        let mut counter = 2usize;
        while used_stems.contains(&stem) {
            stem = format!("{base_stem}-{counter}");
            counter += 1;
        }
        used_stems.insert(stem.clone());

        let md = render_page_markdown(snap, &att_rel_paths, &attachments_map);
        let md_bytes = md.as_bytes();
        let file_uri = join_dir_child_uri(&export_root_uri, &format!("{stem}.md"))?;
        ctx.cas.write_atomic(&file_uri, md_bytes)?;
        bytes_written = bytes_written.saturating_add(md_bytes.len() as u64);
        blocks_exported = blocks_exported.saturating_add(snap.blocks.len() as u32);
    }

    Ok(NotesExportResult {
        output_uri: export_root_uri.as_str().to_string(),
        pages_exported: snapshots.len() as u32,
        blocks_exported,
        managed_assets_exported,
        linked_assets_referenced,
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
