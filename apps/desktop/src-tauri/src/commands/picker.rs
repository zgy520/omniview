use crate::state::{spawn_engine, AppState, MAIN_WINDOW_LABEL};
use omniview_core::{AppError, CancelToken, DirChild, ResourceKind, ResourceUri, VfsProvider};
use omniview_vfs::{uri_from_local_path, uri_to_local_path, LocalFsProvider};
use tauri::{Manager, State};

#[derive(serde::Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub(crate) enum PickerRoot {
    Desktop,
    Documents,
    Downloads,
    Current(u64),
}

#[cfg(feature = "ipc-contract")]
#[derive(serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PickerListArgs {
    pub root: PickerRoot,
    pub directory: Option<String>,
    pub request_id: u64,
}

#[cfg(feature = "ipc-contract")]
impl PickerListArgs {
    pub const COMMAND: &'static str = "picker_list";
}

#[derive(serde::Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub(crate) struct PickerEntry {
    name: String,
    uri: String,
    directory: bool,
}

#[derive(serde::Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub(crate) struct PickerListing {
    entries: Vec<PickerEntry>,
    truncated: bool,
}

fn denied() -> AppError {
    AppError::permission_denied("picker")
}

fn local(uri: &ResourceUri) -> bool {
    uri.as_str().starts_with("file:///") && !uri.as_str().starts_with("file:////")
}

pub(crate) fn list_directory(
    root: ResourceUri,
    directory: Option<String>,
    token: &CancelToken,
) -> Result<PickerListing, AppError> {
    let vfs = LocalFsProvider;
    if !local(&root) || !root.as_str().ends_with('/') || token.is_cancelled() {
        return Err(denied());
    }
    let mut dir = root.clone();
    if let Some(raw) = directory {
        let requested = ResourceUri::parse(&raw)?;
        if !requested.as_str().starts_with(root.as_str()) {
            return Err(denied());
        }
        let entry = vfs.stat(&requested)?;
        if entry.kind != ResourceKind::Directory || !entry.uri.as_str().starts_with(root.as_str()) {
            return Err(denied());
        }
        dir = entry.uri;
    }
    let mut names = Vec::new();
    let mut skipped = false;
    let scan = vfs.scan_dir(&dir, 512, token, &mut |child| {
        if child.is_link {
            skipped = true;
        } else {
            names.push((child.name.to_owned(), child.kind));
        }
    })?;
    if token.is_cancelled() {
        return Err(AppError::internal("picker_cancelled"));
    }
    let children: Vec<_> = names
        .iter()
        .map(|(name, kind)| DirChild {
            name,
            kind: *kind,
            is_link: false,
            size_bytes: None,
            modified_at: None,
        })
        .collect();
    let uris = vfs.child_uris(&dir, &children)?;
    let mut entries = Vec::new();
    let mut remaining = 256 * 1024;
    for ((name, kind), uri) in names.into_iter().zip(uris) {
        let Some(uri) = uri else {
            skipped = true;
            continue;
        };
        if !uri.as_str().starts_with(dir.as_str()) || token.is_cancelled() {
            return Err(denied());
        }
        let bytes = name.len() + uri.as_str().len();
        if bytes > remaining {
            skipped = true;
            break;
        }
        remaining -= bytes;
        entries.push(PickerEntry {
            name,
            uri: uri.as_str().to_owned(),
            directory: kind == ResourceKind::Directory,
        });
    }
    Ok(PickerListing {
        entries,
        truncated: scan.truncated || skipped,
    })
}

#[tauri::command]
pub(crate) async fn picker_list(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    root: PickerRoot,
    directory: Option<String>,
    request_id: u64,
) -> Result<PickerListing, AppError> {
    if window.label() != MAIN_WINDOW_LABEL || request_id == 0 {
        return Err(denied());
    }
    let token = state.engine.register_cancellable_task(request_id);
    spawn_engine(&state, move |engine| {
        let path = match root {
            PickerRoot::Current(id) => {
                let uri = engine.doc_uri(id)?;
                if !local(&uri) {
                    return Err(denied());
                }
                uri_to_local_path(&uri)?
                    .parent()
                    .ok_or_else(denied)?
                    .to_path_buf()
            }
            PickerRoot::Downloads => window.path().download_dir().map_err(|_| denied())?,
            PickerRoot::Documents => window.path().document_dir().map_err(|_| denied())?,
            PickerRoot::Desktop => window.path().desktop_dir().map_err(|_| denied())?,
        };
        #[cfg(windows)]
        if path.to_string_lossy().starts_with(r"\\") {
            return Err(denied());
        }
        let root = uri_from_local_path(&path)?;
        list_directory(root, directory, &token)
    })
    .await
}
