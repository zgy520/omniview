use omniview_core::{
    AppError, AssetHeadPayload, AssetPayload, AssetRangeOutcome, ByteRangeSpec,
    CanvasAttachmentDto, NotesAttachmentMode, NotesCasPort, NotesIngestAttachmentResult,
    NotesStoragePort, ResourceUri, MAX_CANVAS_MANAGED_ATTACHMENT_BYTES,
};
use std::collections::BTreeSet;
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

pub fn safe_ext_for_mime(mime: &str) -> &'static str {
    let base = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match base.as_str() {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/svg+xml" => "svg",
        "image/bmp" => "bmp",
        "image/avif" => "avif",
        "audio/mpeg" | "audio/mp3" => "mp3",
        "audio/wav" | "audio/x-wav" => "wav",
        "audio/ogg" => "ogg",
        "audio/mp4" | "audio/x-m4a" | "audio/m4a" => "m4a",
        "audio/flac" => "flac",
        "audio/webm" => "webm",
        "audio/aac" => "aac",
        "audio/opus" => "opus",
        "video/webm" => "webm",
        "video/mp4" => "mp4",
        "video/quicktime" => "mov",
        "video/x-matroska" => "mkv",
        "video/x-msvideo" => "avi",
        _ => "bin",
    }
}

pub fn infer_mime_from_name(name: &str) -> &'static str {
    let ext = name
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "avif" => "image/avif",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        "aac" => "audio/aac",
        "opus" => "audio/opus",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        "pdf" => "application/pdf",
        "md" | "markdown" => "text/markdown",
        "txt" | "log" => "text/plain",
        "json" => "application/json",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        _ => "application/octet-stream",
    }
}

pub fn uri_basename(uri: &ResourceUri) -> String {
    let raw = uri.as_str();
    let without_query = raw.split(['?', '#']).next().unwrap_or(raw);
    let seg = without_query.rsplit(['/', '\\']).next().unwrap_or("file");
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
    let decoded = String::from_utf8_lossy(&out).into_owned();
    if decoded.is_empty() {
        "file".to_string()
    } else {
        decoded
    }
}

pub fn normalize_mime(mime: &str) -> String {
    let base = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if base.is_empty() || base.len() > 128 || !base.contains('/') {
        "application/octet-stream".to_string()
    } else {
        base
    }
}

pub fn cas_object_uri(
    app_data_uri: &ResourceUri,
    blake3_hash: &str,
    mime: &str,
) -> Result<ResourceUri, AppError> {
    if blake3_hash.len() < 4 || !blake3_hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AppError::internal("invalid_blake3_hash"));
    }
    let shard = &blake3_hash[..2];
    let ext = safe_ext_for_mime(mime);
    let base = app_data_uri.as_str().trim_end_matches('/');
    ResourceUri::parse(&format!("{base}/notes_assets/{shard}/{blake3_hash}.{ext}"))
}

pub fn format_notes_asset_url(page_id: &str, att_id: &str) -> String {
    format!("omniview-asset://notes/{page_id}/att/{att_id}")
}

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub struct CasContext<'a> {
    pub storage: &'a dyn NotesStoragePort,
    pub cas: &'a dyn NotesCasPort,
    pub app_data_uri: &'a ResourceUri,
    pub device_id: &'a str,
    pub hlc_ts: &'a str,
}

pub fn ingest_managed(
    ctx: &CasContext<'_>,
    page_id: &str,
    mime_raw: &str,
    bytes: &[u8],
) -> Result<NotesIngestAttachmentResult, AppError> {
    if !ctx.storage.page_exists(page_id)? {
        return Err(AppError::internal("note_page_not_found"));
    }
    if bytes.is_empty() {
        return Err(AppError::internal("empty_attachment_payload"));
    }
    if bytes.len() > MAX_CANVAS_MANAGED_ATTACHMENT_BYTES {
        return Err(AppError::internal("attachment_exceeds_managed_limit"));
    }

    let mime = normalize_mime(mime_raw);
    let hash = blake3::hash(bytes).to_hex().to_string();
    let target_uri = cas_object_uri(ctx.app_data_uri, &hash, &mime)?;
    let shard_dir = target_uri
        .parent_directory()
        .ok_or_else(|| AppError::invalid_uri(target_uri.as_str()))?;

    if let Some(mut existing) = ctx
        .storage
        .find_attachment_by_hash(&hash, NotesAttachmentMode::Managed)?
    {
        let existing_uri = cas_object_uri(ctx.app_data_uri, &existing.blake3_hash, &existing.mime)?;
        if !ctx.cas.exists(&existing_uri)? {
            let existing_shard = existing_uri
                .parent_directory()
                .ok_or_else(|| AppError::invalid_uri(existing_uri.as_str()))?;
            ctx.cas.ensure_dir(&existing_shard)?;
            ctx.cas.write_atomic(&existing_uri, bytes)?;
        }
        existing.ref_count = ctx
            .storage
            .increment_attachment_ref(&existing.id, ctx.hlc_ts)?;
        let asset_url = format_notes_asset_url(page_id, &existing.id);
        return Ok(NotesIngestAttachmentResult {
            attachment: existing,
            asset_url,
        });
    }

    ctx.cas.ensure_dir(&shard_dir)?;
    ctx.cas.write_atomic(&target_uri, bytes)?;
    let att = CanvasAttachmentDto {
        id: Uuid::now_v7().to_string(),
        blake3_hash: hash,
        mime,
        size_bytes: bytes.len() as i64,
        storage_mode: NotesAttachmentMode::Managed,
        local_uri: None,
        ref_count: 1,
    };
    ctx.storage
        .insert_attachment(&att, ctx.device_id, ctx.hlc_ts, now_unix_ms())?;
    let asset_url = format_notes_asset_url(page_id, &att.id);
    Ok(NotesIngestAttachmentResult {
        attachment: att,
        asset_url,
    })
}

pub fn register_linked(
    storage: &dyn NotesStoragePort,
    device_id: &str,
    hlc_ts: &str,
    page_id: &str,
    uri_raw: &str,
    mime_raw: &str,
    size_bytes: i64,
) -> Result<NotesIngestAttachmentResult, AppError> {
    if !storage.page_exists(page_id)? {
        return Err(AppError::internal("note_page_not_found"));
    }
    let parsed_uri = ResourceUri::parse(uri_raw)?;
    let mime = normalize_mime(mime_raw);
    let safe_size = size_bytes.max(0);
    // Linked references use a deterministic URI-based hash placeholder until full hashing runs.
    let hash = blake3::hash(format!("linked:{}:{safe_size}", parsed_uri.as_str()).as_bytes())
        .to_hex()
        .to_string();
    let att = CanvasAttachmentDto {
        id: Uuid::now_v7().to_string(),
        blake3_hash: hash,
        mime,
        size_bytes: safe_size,
        storage_mode: NotesAttachmentMode::Linked,
        local_uri: Some(parsed_uri.as_str().to_string()),
        ref_count: 1,
    };
    storage.insert_attachment(&att, device_id, hlc_ts, now_unix_ms())?;
    let asset_url = format_notes_asset_url(page_id, &att.id);
    Ok(NotesIngestAttachmentResult {
        attachment: att,
        asset_url,
    })
}

fn resolve_attachment_uri(
    storage: &dyn NotesStoragePort,
    app_data_uri: &ResourceUri,
    page_id: &str,
    att_id: &str,
) -> Result<(CanvasAttachmentDto, ResourceUri), AppError> {
    if !storage.page_exists(page_id)? {
        return Err(AppError::internal("note_page_not_found"));
    }
    let att = storage
        .get_attachment(att_id)?
        .ok_or_else(|| AppError::internal("note_attachment_not_found"))?;
    let uri = match att.storage_mode {
        NotesAttachmentMode::Managed => cas_object_uri(app_data_uri, &att.blake3_hash, &att.mime)?,
        NotesAttachmentMode::Linked => {
            let raw = att
                .local_uri
                .as_deref()
                .ok_or_else(|| AppError::internal("linked_attachment_missing_uri"))?;
            ResourceUri::parse(raw)?
        }
    };
    Ok((att, uri))
}

fn static_mime(mime: &str) -> &'static str {
    let base = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match base.as_str() {
        "image/png" => "image/png",
        "image/jpeg" | "image/jpg" => "image/jpeg",
        "image/webp" => "image/webp",
        "image/gif" => "image/gif",
        "image/svg+xml" => "image/svg+xml",
        "image/bmp" => "image/bmp",
        "image/avif" => "image/avif",
        "audio/mpeg" | "audio/mp3" => "audio/mpeg",
        "audio/wav" | "audio/x-wav" => "audio/wav",
        "audio/ogg" => "audio/ogg",
        "audio/mp4" | "audio/x-m4a" | "audio/m4a" => "audio/mp4",
        "audio/flac" => "audio/flac",
        "audio/webm" => "audio/webm",
        "audio/aac" => "audio/aac",
        "audio/opus" => "audio/opus",
        "video/webm" => "video/webm",
        "video/mp4" => "video/mp4",
        "video/quicktime" => "video/quicktime",
        "video/x-matroska" => "video/x-matroska",
        "video/x-msvideo" => "video/x-msvideo",
        _ => "application/octet-stream",
    }
}

pub fn stat_asset(
    storage: &dyn NotesStoragePort,
    cas: &dyn NotesCasPort,
    app_data_uri: &ResourceUri,
    page_id: &str,
    att_id: &str,
) -> Result<AssetHeadPayload, AppError> {
    let (att, uri) = resolve_attachment_uri(storage, app_data_uri, page_id, att_id)?;
    let total_bytes = cas.stat_size(&uri)?;
    Ok(AssetHeadPayload {
        mime: static_mime(&att.mime),
        total_bytes,
    })
}

pub fn gc_unreferenced_managed(
    storage: &dyn NotesStoragePort,
    cas: &dyn NotesCasPort,
    app_data_uri: &ResourceUri,
) -> Result<u64, AppError> {
    gc_unreferenced_managed_filtered(storage, cas, app_data_uri, None)
}

/// Removes unreferenced managed CAS files, protecting any physical CAS URI still
/// referenced by ANY live managed attachment row (even under a MIME alias that
/// maps to the same file extension, e.g. `audio/webm` vs `video/webm`).
/// When `only_att_ids` is provided, only orphaned rows in that set are eligible
/// so deleting one page never wipes blobs belonging to recently deleted blocks
/// on unrelated active pages that may still be undone.
pub fn gc_unreferenced_managed_filtered(
    storage: &dyn NotesStoragePort,
    cas: &dyn NotesCasPort,
    app_data_uri: &ResourceUri,
    only_att_ids: Option<&BTreeSet<String>>,
) -> Result<u64, AppError> {
    let mut protected_uris = BTreeSet::new();
    for live in storage.list_live_managed_attachments()? {
        if live.storage_mode != NotesAttachmentMode::Managed || live.ref_count <= 0 {
            continue;
        }
        if let Ok(uri) = cas_object_uri(app_data_uri, &live.blake3_hash, &live.mime) {
            protected_uris.insert(uri.as_str().to_string());
        }
    }
    let orphans = storage.list_orphan_managed_attachments()?;
    let mut candidate_uris = BTreeSet::new();
    for att in orphans {
        if att.storage_mode != NotesAttachmentMode::Managed {
            continue;
        }
        if let Some(filter) = only_att_ids {
            if !filter.contains(&att.id) {
                continue;
            }
        }
        if let Ok(uri) = cas_object_uri(app_data_uri, &att.blake3_hash, &att.mime) {
            let key = uri.as_str().to_string();
            if !protected_uris.contains(&key) {
                candidate_uris.insert(key);
            }
        }
    }
    let mut removed = 0u64;
    for raw in candidate_uris {
        let Ok(uri) = ResourceUri::parse(&raw) else {
            continue;
        };
        if cas.exists(&uri)? {
            cas.delete_file(&uri)?;
            removed += 1;
        }
    }
    Ok(removed)
}

pub fn read_asset(
    storage: &dyn NotesStoragePort,
    cas: &dyn NotesCasPort,
    app_data_uri: &ResourceUri,
    page_id: &str,
    att_id: &str,
) -> Result<AssetPayload, AppError> {
    let (att, uri) = resolve_attachment_uri(storage, app_data_uri, page_id, att_id)?;
    let bytes = cas.read_full(&uri, MAX_CANVAS_MANAGED_ATTACHMENT_BYTES)?;
    Ok(AssetPayload {
        mime: static_mime(&att.mime),
        bytes: bytes.into(),
    })
}

pub fn read_asset_range(
    storage: &dyn NotesStoragePort,
    cas: &dyn NotesCasPort,
    app_data_uri: &ResourceUri,
    page_id: &str,
    att_id: &str,
    spec: ByteRangeSpec,
) -> Result<AssetRangeOutcome, AppError> {
    let (att, uri) = resolve_attachment_uri(storage, app_data_uri, page_id, att_id)?;
    match cas.read_range(&uri, spec)? {
        AssetRangeOutcome::Satisfied(mut payload) => {
            payload.mime = static_mime(&att.mime);
            Ok(AssetRangeOutcome::Satisfied(payload))
        }
        AssetRangeOutcome::Unsatisfiable { total } => {
            Ok(AssetRangeOutcome::Unsatisfiable { total })
        }
    }
}
