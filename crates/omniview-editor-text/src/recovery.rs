use omniview_core::{
    AppError, EditorEncoding, EditorFsPort, EditorLineEnding, EditorRecoveryItem,
    EditorRecoveryWriteArgs, EditorStatSnapshot, LiveResourceStat, ResourceUri,
    MAX_LIGHTWEIGHT_EDIT_BYTES,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::io::Read;
use std::time::{SystemTime, UNIX_EPOCH};

const RECOVERY_DIR_NAME: &str = "recovery";
const RECOVERY_SCHEMA_VERSION: u32 = 1;
const RECOVERY_EXT: &str = ".wal";
// A control byte can become six bytes (\u0000) in the existing JSON envelope.
const MAX_WAL_FILE_BYTES: u64 = 6 * MAX_LIGHTWEIGHT_EDIT_BYTES + 256 * 1024;
const MAX_RECOVERY_ITEMS: usize = 32;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RecoveryEnvelope {
    schema_version: u32,
    draft_id: String,
    uri: Option<String>,
    title: String,
    content: String,
    encoding: EditorEncoding,
    line_ending: EditorLineEnding,
    updated_at_ms: u64,
    content_blake3: String,
    #[serde(default)]
    baseline: Option<EditorStatSnapshot>,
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
    args: &EditorRecoveryWriteArgs,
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
    let envelope = RecoveryEnvelope {
        schema_version: RECOVERY_SCHEMA_VERSION,
        draft_id: args.draft_id.clone(),
        uri: args.uri.clone(),
        title: args.title.clone(),
        content: args.content.clone(),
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

pub fn read_recovery_baseline(
    fs: &dyn EditorFsPort,
    app_data_dir_uri: &ResourceUri,
    draft_id: &str,
) -> Option<LiveResourceStat> {
    let dir_uri = recovery_dir_uri(app_data_dir_uri).ok()?;
    let wal_uri = wal_uri_for(&dir_uri, draft_id).ok()?;
    read_envelope_bounded(fs, &wal_uri)?
        .baseline
        .map(|b| b.to_live_stat())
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
        if !entry.name.ends_with(RECOVERY_EXT) {
            continue;
        }
        let stem = entry.name.trim_end_matches(RECOVERY_EXT);
        if exclude_draft_ids.contains(stem) {
            continue;
        }
        let Some(env) = read_envelope_bounded(fs, &entry.uri) else {
            continue;
        };
        if exclude_draft_ids.contains(&env.draft_id) {
            continue;
        }
        let size_bytes = env.content.len() as u64;
        items.push(EditorRecoveryItem {
            draft_id: env.draft_id,
            uri: env.uri,
            title: env.title,
            content: env.content,
            encoding: env.encoding,
            line_ending: env.line_ending,
            updated_at_ms: env.updated_at_ms,
            size_bytes,
            baseline: env.baseline,
        });
    }
    items.sort_by_key(|a| std::cmp::Reverse(a.updated_at_ms));
    items.truncate(MAX_RECOVERY_ITEMS);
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
