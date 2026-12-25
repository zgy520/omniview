use omniview_core::{
    AppError, EditorEncoding, EditorFsPort, EditorLineEnding, EditorRecoveryItem,
    EditorRecoveryWriteArgs, ResourceUri,
};
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::time::{SystemTime, UNIX_EPOCH};

const RECOVERY_DIR_NAME: &str = "recovery";
const RECOVERY_SCHEMA_VERSION: u32 = 1;
const RECOVERY_EXT: &str = ".wal";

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

pub fn write_recovery(
    fs: &dyn EditorFsPort,
    app_data_dir_uri: &ResourceUri,
    args: &EditorRecoveryWriteArgs,
) -> Result<(), AppError> {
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
    };
    let bytes = serde_json::to_vec(&envelope)
        .map_err(|e| AppError::internal(format!("recovery serialize: {e}")))?;
    fs.write_atomic(&wal_uri, &bytes, None)?;
    Ok(())
}

pub fn list_recoveries(
    fs: &dyn EditorFsPort,
    app_data_dir_uri: &ResourceUri,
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
        let Ok(handle) = fs.open_read(&entry.uri) else {
            continue;
        };
        let Ok(mut reader) = handle.open_reader() else {
            continue;
        };
        let mut buf = Vec::new();
        if reader.read_to_end(&mut buf).is_err() {
            continue;
        }
        let Ok(env) = serde_json::from_slice::<RecoveryEnvelope>(&buf) else {
            continue;
        };
        if env.schema_version != RECOVERY_SCHEMA_VERSION {
            continue;
        }
        let actual_hash = blake3::hash(env.content.as_bytes()).to_hex().to_string();
        if actual_hash != env.content_blake3 {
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
        });
    }
    items.sort_by_key(|a| std::cmp::Reverse(a.updated_at_ms));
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
