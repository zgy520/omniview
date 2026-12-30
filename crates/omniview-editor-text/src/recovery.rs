use omniview_core::{
    AppError, EditorEncoding, EditorFsPort, EditorLineEnding, EditorRecoveryItem,
    EditorRecoveryWriteArgs, EditorStatSnapshot, LiveResourceStat, ResourceUri,
    MAX_LIGHTWEIGHT_EDIT_BYTES,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::time::{SystemTime, UNIX_EPOCH};

const RECOVERY_DIR_NAME: &str = "recovery";
const RECOVERY_SCHEMA_VERSION: u32 = 1;
const RECOVERY_EXT: &str = ".wal";
// A control byte can become six bytes (\u0000) in the existing JSON envelope.
const MAX_WAL_FILE_BYTES: u64 = 6 * MAX_LIGHTWEIGHT_EDIT_BYTES + 256 * 1024;
const MAX_RECOVERY_ITEMS: usize = 32;
const MAX_TITLE_BYTES: usize = 4096;
const MAX_PREVIEW_CHARS: usize = 64;

fn build_preview_snippet(content: &str) -> String {
    let Some(first_line) = content.lines().map(str::trim).find(|l| !l.is_empty()) else {
        return String::new();
    };
    let mut out = String::new();
    let mut pending_space = false;
    let mut remaining = MAX_PREVIEW_CHARS;
    for ch in first_line.chars() {
        if ch.is_control() && !ch.is_whitespace() {
            continue;
        }
        if ch.is_whitespace() {
            pending_space = !out.is_empty();
            continue;
        }
        let needed = 1 + usize::from(pending_space);
        if needed > remaining {
            if remaining == 0 {
                out.pop();
            }
            return format!("{}…", out.trim_end());
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        remaining -= needed;
        out.push(ch);
    }
    out
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RecoveryEnvelope {
    schema_version: u32,
    draft_id: String,
    uri: Option<String>,
    title: String,
    #[serde(default)]
    preview: String,
    content: String,
    encoding: EditorEncoding,
    line_ending: EditorLineEnding,
    updated_at_ms: u64,
    content_blake3: String,
    #[serde(default)]
    baseline: Option<EditorStatSnapshot>,
}

// V1 stores metadata on both sides of `content`. IgnoredAny skips the JSON
// string in place, including escapes, without materialising the editor buffer.
#[derive(Deserialize)]
struct RecoverySummary {
    schema_version: u32,
    draft_id: String,
    title: String,
    #[serde(default)]
    preview: String,
    updated_at_ms: u64,
    #[serde(rename = "content")]
    _content: serde::de::IgnoredAny,
    content_blake3: String,
}

// The writer has always emitted compact V1 JSON in declaration order. Keep
// that format. Splice out the middle of a long string using unescaped keys;
// other field orders/whitespace still use the streaming compatibility path.
fn summary_from_edges(reader: &mut (impl Read + Seek), size: u64) -> Option<RecoverySummary> {
    const EDGE: usize = 4096;
    const START: &[u8] = b",\"content\":\"";
    const END: &[u8] = b"\",\"encoding\":\"";
    if size <= (2 * EDGE) as u64 {
        return None;
    }
    let mut buf = [0; 2 * EDGE];
    reader.read_exact(&mut buf[..EDGE]).ok()?;
    let start = buf[..EDGE].windows(START.len()).position(|s| s == START)? + START.len();
    reader.seek(SeekFrom::End(-(EDGE as i64))).ok()?;
    reader.read_exact(&mut buf[EDGE..]).ok()?;
    let end = EDGE + buf[EDGE..].windows(END.len()).rposition(|s| s == END)?;
    buf.copy_within(end.., start);
    serde_json::from_slice(&buf[..start + 2 * EDGE - end]).ok()
}

fn read_summary(handle: &dyn omniview_core::ResourceHandle) -> Option<RecoverySummary> {
    if let Some(size) = handle.size_bytes() {
        if size > MAX_WAL_FILE_BYTES {
            return None;
        }
        if size > 8192 {
            if let Ok(mut reader) = handle.open_seekable_reader() {
                if let Some(summary) = summary_from_edges(&mut reader, size) {
                    return Some(summary);
                }
            }
        }
    }
    let mut stream = BufReader::new(handle.open_reader().ok()?.take(MAX_WAL_FILE_BYTES + 1));
    let summary = serde_json::from_reader(&mut stream).ok()?;
    (stream.get_ref().limit() > 0).then_some(summary)
}

fn validate_draft_id(draft_id: &str) -> Result<(), AppError> {
    if draft_id.is_empty()
        || draft_id.len() > 128
        || !draft_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(AppError::invalid_name(draft_id));
    }
    Ok(())
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

fn recovery_dir_uri(app_data_dir_uri: &ResourceUri) -> Result<ResourceUri, AppError> {
    let base = app_data_dir_uri.canonical_directory()?;
    ResourceUri::parse(&format!("{}{RECOVERY_DIR_NAME}/", base.as_str()))
}

fn wal_uri_for(dir_uri: &ResourceUri, draft_id: &str) -> Result<ResourceUri, AppError> {
    validate_draft_id(draft_id)?;
    ResourceUri::parse(&format!("{}{draft_id}{RECOVERY_EXT}", dir_uri.as_str()))
}

fn read_envelope_bounded(fs: &dyn EditorFsPort, wal_uri: &ResourceUri) -> Option<RecoveryEnvelope> {
    let handle = fs.open_read(wal_uri).ok()?;
    if let Some(size) = handle.size_bytes() {
        if size > MAX_WAL_FILE_BYTES {
            return None;
        }
    }
    let reader = handle.open_reader().ok()?;
    let mut buf = Vec::new();
    if reader
        .take(MAX_WAL_FILE_BYTES + 1)
        .read_to_end(&mut buf)
        .is_err()
        || buf.len() as u64 > MAX_WAL_FILE_BYTES
    {
        return None;
    }
    let env = serde_json::from_slice::<RecoveryEnvelope>(&buf).ok()?;
    if env.schema_version != RECOVERY_SCHEMA_VERSION
        || env.content.len() as u64 > MAX_LIGHTWEIGHT_EDIT_BYTES
    {
        return None;
    }
    let actual_hash = blake3::hash(env.content.as_bytes()).to_hex().to_string();
    if actual_hash != env.content_blake3 {
        return None;
    }
    Some(env)
}

pub fn write_recovery(
    fs: &dyn EditorFsPort,
    app_data_dir_uri: &ResourceUri,
    args: EditorRecoveryWriteArgs,
    baseline: Option<EditorStatSnapshot>,
) -> Result<(), AppError> {
    if args.content.len() as u64 > MAX_LIGHTWEIGHT_EDIT_BYTES {
        return Err(AppError::new(
            omniview_core::ErrorCode::InternalError,
            serde_json::json!({
                "reason": "file_too_large",
                "size_bytes": args.content.len() as u64,
                "limit_bytes": MAX_LIGHTWEIGHT_EDIT_BYTES,
            }),
            true,
        ));
    }
    let dir_uri = fs.ensure_dir(app_data_dir_uri, RECOVERY_DIR_NAME)?;
    let wal_uri = wal_uri_for(&dir_uri, &args.draft_id)?;
    let content_blake3 = blake3::hash(args.content.as_bytes()).to_hex().to_string();
    let preview = build_preview_snippet(&args.content);
    let envelope = RecoveryEnvelope {
        schema_version: RECOVERY_SCHEMA_VERSION,
        draft_id: args.draft_id,
        uri: args.uri,
        title: args.title,
        preview,
        content: args.content,
        encoding: args.encoding,
        line_ending: args.line_ending,
        updated_at_ms: now_unix_ms(),
        content_blake3,
        baseline,
    };
    let bytes = serde_json::to_vec(&envelope)
        .map_err(|e| AppError::internal(format!("recovery serialize: {e}")))?;
    if bytes.len() as u64 > MAX_WAL_FILE_BYTES {
        return Err(AppError::internal("recovery_envelope_too_large"));
    }
    fs.write_atomic(&wal_uri, &bytes, None)?;
    Ok(())
}

pub fn restore(
    fs: &dyn EditorFsPort,
    app_data_dir_uri: &ResourceUri,
    draft_id: &str,
) -> Result<(EditorRecoveryWriteArgs, Option<LiveResourceStat>), AppError> {
    let dir_uri = recovery_dir_uri(app_data_dir_uri)?;
    let wal_uri = wal_uri_for(&dir_uri, draft_id)?;
    let env = read_envelope_bounded(fs, &wal_uri)
        .filter(|env| env.draft_id == draft_id)
        .ok_or_else(|| AppError::corrupted_document("invalid_editor_recovery"))?;
    Ok((
        EditorRecoveryWriteArgs {
            draft_id: env.draft_id,
            uri: env.uri,
            title: env.title,
            content: env.content,
            encoding: env.encoding,
            line_ending: env.line_ending,
        },
        env.baseline.map(|b| b.to_live_stat()),
    ))
}

pub fn update_recovery_uri(
    fs: &dyn EditorFsPort,
    app_data_dir_uri: &ResourceUri,
    draft_id: &str,
    next_uri: Option<&str>,
    next_title: &str,
) {
    let Ok(dir_uri) = recovery_dir_uri(app_data_dir_uri) else {
        return;
    };
    let Ok(wal_uri) = wal_uri_for(&dir_uri, draft_id) else {
        return;
    };
    let Some(mut env) = read_envelope_bounded(fs, &wal_uri) else {
        return;
    };
    env.uri = next_uri.map(str::to_owned);
    env.title = next_title.to_string();
    if let Ok(bytes) = serde_json::to_vec(&env) {
        if bytes.len() as u64 <= MAX_WAL_FILE_BYTES {
            let _ = fs.write_atomic(&wal_uri, &bytes, None);
        }
    }
}

pub fn list_recoveries(
    fs: &dyn EditorFsPort,
    app_data_dir_uri: &ResourceUri,
    exclude_draft_ids: &BTreeSet<String>,
) -> Result<Vec<EditorRecoveryItem>, AppError> {
    let dir_uri = recovery_dir_uri(app_data_dir_uri)?;
    let entries = match fs.list_dir(&dir_uri) {
        Ok(entries) => entries,
        Err(_) => return Ok(Vec::new()),
    };
    let mut items = Vec::new();
    for entry in entries {
        let Some(stem) = entry.name.strip_suffix(RECOVERY_EXT) else {
            continue;
        };
        if exclude_draft_ids.contains(stem)
            || validate_draft_id(stem).is_err()
            || entry.is_link
            || entry.size_bytes.is_some_and(|n| n > MAX_WAL_FILE_BYTES)
        {
            continue;
        }
        let Ok(handle) = fs.open_read(&entry.uri) else {
            continue;
        };
        let Some(env) = read_summary(handle.as_ref()) else {
            continue;
        };
        if env.schema_version != RECOVERY_SCHEMA_VERSION
            || env.draft_id != stem
            || env.content_blake3.len() != 64
        {
            continue;
        }
        let mut title = env.title;
        title.truncate(title.floor_char_boundary(MAX_TITLE_BYTES));
        let preview: String = env.preview.chars().take(MAX_PREVIEW_CHARS).collect();
        items.push(EditorRecoveryItem {
            draft_id: env.draft_id,
            title,
            updated_at_ms: env.updated_at_ms,
            preview,
        });
        items.sort_by_key(|a| std::cmp::Reverse(a.updated_at_ms));
        items.truncate(MAX_RECOVERY_ITEMS);
    }
    Ok(items)
}

pub fn discard_recovery(
    fs: &dyn EditorFsPort,
    app_data_dir_uri: &ResourceUri,
    draft_id: &str,
) -> Result<(), AppError> {
    let dir_uri = recovery_dir_uri(app_data_dir_uri)?;
    let wal_uri = wal_uri_for(&dir_uri, draft_id)?;
    match fs.delete_file(&wal_uri) {
        Ok(()) => Ok(()),
        Err(err) if err.code == omniview_core::ErrorCode::FileNotFound => Ok(()),
        Err(err) => Err(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn preview_only_ellipsizes_when_the_first_nonempty_line_overflows() {
        let exact = "🙂".repeat(64);
        assert_eq!(build_preview_snippet(&format!("\n{exact}\nextra")), exact);
        assert_eq!(
            build_preview_snippet(&format!("{exact}文")),
            format!("{}…", "🙂".repeat(63))
        );
        assert_eq!(build_preview_snippet("\n\t中文\t   🙂\nsecond"), "中文 🙂");
    }

    #[test]
    fn summary_skips_large_payload_and_escaped_fake_fields() {
        let env = RecoveryEnvelope {
            schema_version: 1,
            draft_id: "test".into(),
            uri: None,
            title: ",\"content\":\"".into(),
            preview: "first line preview".into(),
            content: "文字\t\n\",\"encoding\":\"".repeat(100_000),
            encoding: EditorEncoding::Utf8,
            line_ending: EditorLineEnding::Crlf,
            updated_at_ms: 123,
            content_blake3: "0".repeat(64),
            baseline: None,
        };
        let bytes = serde_json::to_vec(&env).unwrap();
        let mut reader = Cursor::new(&bytes);
        let summary = summary_from_edges(&mut reader, bytes.len() as u64).unwrap();
        assert_eq!(summary.title, env.title);
        assert_eq!(summary.preview, "first line preview");
        assert_eq!(summary.updated_at_ms, 123);
    }
}
