use omniview_core::{AppError, EditorFsPort, EditorSavePastedImageResult, ErrorCode, ResourceUri};
use std::time::{SystemTime, UNIX_EPOCH};

pub const MAX_PASTED_IMAGE_BYTES: usize = 10 * 1024 * 1024;
const ASSETS_DIR_NAME: &str = "assets";

fn sniff_image_ext(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("png");
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("jpg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("gif");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("webp");
    }
    None
}

fn sanitize_stem(name: &str) -> String {
    let raw_stem = name.rsplit_once('.').map(|(stem, _)| stem).unwrap_or(name);
    let cleaned: String = raw_stem
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(40)
        .collect();
    if cleaned.is_empty() {
        "image".to_string()
    } else {
        cleaned
    }
}

pub fn save_pasted_image(
    fs: &dyn EditorFsPort,
    doc_uri_raw: &str,
    bytes: &[u8],
) -> Result<EditorSavePastedImageResult, AppError> {
    if bytes.is_empty() {
        return Err(AppError::unsupported_format());
    }
    if bytes.len() > MAX_PASTED_IMAGE_BYTES {
        return Err(AppError::new(
            ErrorCode::InternalError,
            serde_json::json!({
                "reason": "image_too_large",
                "size_bytes": bytes.len() as u64,
                "limit_bytes": MAX_PASTED_IMAGE_BYTES as u64,
            }),
            true,
        ));
    }
    let ext = sniff_image_ext(bytes).ok_or_else(AppError::unsupported_format)?;
    let doc_uri = ResourceUri::parse(doc_uri_raw)?;
    let parent = doc_uri
        .parent_directory()
        .ok_or_else(|| AppError::invalid_uri(doc_uri_raw))?;
    let stem = doc_uri
        .last_segment()
        .map(|s| sanitize_stem(&s))
        .unwrap_or_else(|| "image".to_string());
    let assets_dir = fs.ensure_dir(&parent, ASSETS_DIR_NAME)?;
    let ts_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let short_id = &uuid::Uuid::now_v7().simple().to_string()[28..];
    let file_name = format!("{stem}-{ts_ms}-{short_id}.{ext}");
    let target_uri = ResourceUri::parse(&format!("{}{file_name}", assets_dir.as_str()))?;
    fs.write_atomic(&target_uri, bytes, None)?;
    Ok(EditorSavePastedImageResult {
        uri: target_uri.as_str().to_string(),
        relative_path: format!("{ASSETS_DIR_NAME}/{file_name}"),
        size_bytes: bytes.len() as u64,
    })
}
