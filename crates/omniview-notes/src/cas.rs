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

/// Verifies binary magic bytes match the claimed media MIME type and rejects
/// active-content SVG payloads (`<script>`, `<foreignObject>`, `on*=`, `javascript:`).
pub fn verify_attachment_payload(mime: &str, bytes: &[u8]) -> Result<(), AppError> {
    let base = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let ok = match base.as_str() {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" | "image/jpg" => bytes.starts_with(&[0xFF, 0xD8, 0xFF]),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        "image/bmp" => bytes.starts_with(b"BM"),
        "image/avif" => bytes.len() >= 12 && &bytes[4..8] == b"ftyp",
        "image/svg+xml" => return validate_safe_svg(bytes),
        "audio/mpeg" | "audio/mp3" => {
            bytes.starts_with(b"ID3")
                || (bytes.len() >= 2 && bytes[0] == 0xFF && (bytes[1] & 0xE0) == 0xE0)
        }
        "audio/wav" | "audio/x-wav" => {
            bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WAVE"
        }
        "audio/ogg" | "audio/opus" => bytes.starts_with(b"OggS"),
        "audio/flac" => bytes.starts_with(b"fLaC"),
        "audio/aac" => bytes.len() >= 2 && bytes[0] == 0xFF && (bytes[1] & 0xF0) == 0xF0,
        "audio/webm" | "video/webm" | "video/x-matroska" => {
            bytes.starts_with(&[0x1A, 0x45, 0xDF, 0xA3])
        }
        "video/mp4" | "video/quicktime" | "audio/mp4" | "audio/x-m4a" | "audio/m4a" => {
            bytes.len() >= 12 && &bytes[4..8] == b"ftyp"
        }
        "video/x-msvideo" => {
            bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"AVI "
        }
        "application/pdf" => bytes.starts_with(b"%PDF-"),
        _ => true,
    };
    if !ok {
        return Err(AppError::internal("attachment_mime_mismatch"));
    }
    Ok(())
}

/// Fail-closed SVG validator blocking active script/HTML embedding vectors
/// while leaving benign vector drawings intact.
fn validate_safe_svg(bytes: &[u8]) -> Result<(), AppError> {
    let text =
        std::str::from_utf8(bytes).map_err(|_| AppError::internal("invalid_svg_encoding"))?;
    let trimmed = text.trim_start_matches('\u{feff}').trim_start();
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("<svg") || lower.starts_with("<?xml")) || !lower.contains("<svg") {
        return Err(AppError::internal("attachment_mime_mismatch"));
    }
    // Reject HTML entity smuggling in script/URI attributes and dangerous elements/schemes.
    for forbidden in [
        "<script",
        "</script",
        "<foreignobject",
        "<iframe",
        "<object",
        "<embed",
        "<applet",
        "javascript:",
        "vbscript:",
        "data:text/html",
        "data:image/svg+xml",
    ] {
        if lower.contains(forbidden) {
            return Err(AppError::internal("unsafe_svg_content"));
        }
    }
    // Scan for inline `on*=` event handler attributes inside tags (e.g. `onload=`, `onclick=`).
    let bytes_lc = lower.as_bytes();
    let mut in_tag = false;
    let mut i = 0;
    while i < bytes_lc.len() {
        match bytes_lc[i] {
            b'<' => in_tag = true,
            b'>' => in_tag = false,
            b'o' if in_tag
                && bytes_lc.get(i + 1) == Some(&b'n')
                && i > 0
                && matches!(
                    bytes_lc[i - 1],
                    b' ' | b'\t' | b'\r' | b'\n' | b'/' | b'"' | b'\''
                ) =>
            {
                let mut j = i + 2;
                while j < bytes_lc.len() && bytes_lc[j].is_ascii_alphabetic() {
                    j += 1;
                }
                let has_name = j > i + 2;
                while j < bytes_lc.len() && matches!(bytes_lc[j], b' ' | b'\t' | b'\r' | b'\n') {
                    j += 1;
                }
                if has_name && bytes_lc.get(j) == Some(&b'=') {
                    return Err(AppError::internal("unsafe_svg_content"));
                }
            }
            _ => {}
        }
        i += 1;
    }
    Ok(())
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
    verify_attachment_payload(&mime, bytes)?;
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
    origin_allowed: bool,
) -> Result<(CanvasAttachmentDto, ResourceUri), AppError> {
    if !storage.page_exists(page_id)? {
        return Err(AppError::internal("note_page_not_found"));
    }
    let allowed = origin_allowed || storage.page_references_attachment(page_id, att_id)?;
    if !allowed {
        return Err(AppError::internal("note_attachment_not_found"));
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
    stat_asset_with_origin(storage, cas, app_data_uri, page_id, att_id, false)
}

pub fn stat_asset_with_origin(
    storage: &dyn NotesStoragePort,
    cas: &dyn NotesCasPort,
    app_data_uri: &ResourceUri,
    page_id: &str,
    att_id: &str,
    origin_allowed: bool,
) -> Result<AssetHeadPayload, AppError> {
    let (att, uri) =
        resolve_attachment_uri(storage, app_data_uri, page_id, att_id, origin_allowed)?;
    let total_bytes = cas.stat_size(&uri)?;
    Ok(AssetHeadPayload {
        mime: static_mime(&att.mime),
        total_bytes,
    })
}

/// Removes unreferenced managed CAS files, protecting any physical CAS URI still
/// referenced by ANY managed attachment in use, including by a page in the trash (even
/// under a MIME alias that maps to the same file extension, e.g. `audio/webm` vs `video/webm`).
/// `only` limits the sweep: a block just deleted from an open page can still be undone, so
/// emptying the trash must not touch its attachment.
/// `protected_ids` protects newly ingested pre-save attachments whose originating pages have
/// not committed their block references yet.
pub fn gc_unreferenced_managed(
    storage: &dyn NotesStoragePort,
    cas: &dyn NotesCasPort,
    app_data_uri: &ResourceUri,
    only: Option<&BTreeSet<String>>,
    protected_ids: Option<&BTreeSet<String>>,
) -> Result<u64, AppError> {
    let mut protected_uris = BTreeSet::new();
    for live in storage.list_live_managed_attachments()? {
        if live.storage_mode != NotesAttachmentMode::Managed {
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
        if protected_ids.is_some_and(|ids| ids.contains(&att.id)) {
            if let Ok(uri) = cas_object_uri(app_data_uri, &att.blake3_hash, &att.mime) {
                protected_uris.insert(uri.as_str().to_string());
            }
            continue;
        }
        if only.is_some_and(|ids| !ids.contains(&att.id)) {
            continue;
        }
        if let Ok(uri) = cas_object_uri(app_data_uri, &att.blake3_hash, &att.mime) {
            let key = uri.as_str().to_string();
            candidate_uris.insert(key);
        }
    }
    let mut removed = 0u64;
    for raw in candidate_uris {
        if protected_uris.contains(&raw) {
            continue;
        }
        let Ok(uri) = ResourceUri::parse(&raw) else {
            continue;
        };
        // One file in use must not keep the others.
        if cas.exists(&uri).unwrap_or(false) && cas.delete_file(&uri).is_ok() {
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
    read_asset_with_origin(storage, cas, app_data_uri, page_id, att_id, false)
}

pub fn read_asset_with_origin(
    storage: &dyn NotesStoragePort,
    cas: &dyn NotesCasPort,
    app_data_uri: &ResourceUri,
    page_id: &str,
    att_id: &str,
    origin_allowed: bool,
) -> Result<AssetPayload, AppError> {
    let (att, uri) =
        resolve_attachment_uri(storage, app_data_uri, page_id, att_id, origin_allowed)?;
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
    read_asset_range_with_origin(storage, cas, app_data_uri, page_id, att_id, spec, false)
}

pub fn read_asset_range_with_origin(
    storage: &dyn NotesStoragePort,
    cas: &dyn NotesCasPort,
    app_data_uri: &ResourceUri,
    page_id: &str,
    att_id: &str,
    spec: ByteRangeSpec,
    origin_allowed: bool,
) -> Result<AssetRangeOutcome, AppError> {
    let (att, uri) =
        resolve_attachment_uri(storage, app_data_uri, page_id, att_id, origin_allowed)?;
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
