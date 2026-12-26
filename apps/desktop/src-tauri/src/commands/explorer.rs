//! Resource explorer commands (EXP-01): thin adapters over the engine
//! snapshot contract. Request IDs are window-segmented like document
//! commands; a window may only cancel its own segment (see `doc.rs`).

use crate::commands::doc::request_id_belongs_to_window;
use crate::state::{spawn_engine, AppState};
use crate::window_registry::ExplorerResource::{self, Search, Snapshot};
use omniview_core::AppError;
use omniview_engine::OmniViewEngine;
use omniview_engine::{
    ExplorerFilterKind, ExplorerLocateResult, ExplorerLocations, ExplorerLookupArgs,
    ExplorerLookupResult, ExplorerRevalidateResult, ExplorerSearchCancelArgs,
    ExplorerSearchStartArgs, ExplorerSearchStartResult, ExplorerSearchStepArgs,
    ExplorerSearchStepResult, ExplorerSnapshotCloseArgs, ExplorerSnapshotContinueArgs,
    ExplorerSnapshotLocateArgs, ExplorerSnapshotMeta, ExplorerSnapshotOpenArgs,
    ExplorerSnapshotResolveArgs, ExplorerSnapshotRevalidateArgs, ExplorerSnapshotWindow,
    ExplorerSnapshotWindowArgs, ExplorerSortKey, FsCompressZipArgs, FsCompressZipResult,
    FsCreateDirArgs, FsCreateFileArgs, FsDeleteArgs, FsDeleteResult, FsEntryResult,
    FsExtractZipArgs, FsExtractZipResult, FsRenameArgs, FsTransferArgs, FsTransferConflictPolicy,
    FsTransferMode, FsTransferResult,
};
use tauri::State;

pub(crate) fn release(engine: &OmniViewEngine, resource: ExplorerResource) -> Result<(), AppError> {
    match resource {
        Snapshot(snapshot_id) => {
            engine.explorer_snapshot_close_args(ExplorerSnapshotCloseArgs { snapshot_id })
        }
        Search(search_id) => {
            engine.explorer_search_cancel_args(ExplorerSearchCancelArgs { search_id })
        }
    }
}

fn check_owner(state: &AppState, label: &str, resource: ExplorerResource) -> Result<(), AppError> {
    if state
        .window_registry
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .owns_explorer(label, resource)
    {
        Ok(())
    } else {
        Err(AppError::resource_status_error("access_denied", false))
    }
}

async fn bind(
    state: &State<'_, AppState>,
    label: &str,
    previous: Option<ExplorerResource>,
    resource: ExplorerResource,
) -> Result<(), AppError> {
    if state
        .window_registry
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .track_explorer(label, previous, resource)
    {
        return Ok(());
    }
    spawn_engine(state, move |engine| release(engine, resource)).await?;
    Err(AppError::internal("window_closed"))
}

async fn close(
    state: &State<'_, AppState>,
    label: &str,
    resource: ExplorerResource,
) -> Result<(), AppError> {
    if !state
        .window_registry
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .release_explorer(label, resource)
    {
        // Duplicate and foreign closes have no effect.
        return Ok(());
    }
    spawn_engine(state, move |engine| release(engine, resource)).await
}

fn validate_request_id(label: &str, request_id: u64) -> Result<(), AppError> {
    if request_id != 0 && !request_id_belongs_to_window(label, request_id) {
        return Err(AppError::resource_status_error("invalid_request_id", false));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn explorer_locations(
    state: State<'_, AppState>,
) -> Result<ExplorerLocations, AppError> {
    spawn_engine(&state, |engine| engine.explorer_locations()).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn explorer_snapshot_open(
    window: tauri::Window,
    state: State<'_, AppState>,
    uri: String,
    view_id: String,
    generation: u64,
    request_id: u64,
    max_examined: Option<usize>,
    locale: Option<String>,
    folders_only: Option<bool>,
    sort_key: Option<ExplorerSortKey>,
    sort_desc: Option<bool>,
    filter_query: Option<String>,
    filter_kind: Option<ExplorerFilterKind>,
    show_hidden: Option<bool>,
) -> Result<ExplorerSnapshotMeta, AppError> {
    validate_request_id(window.label(), request_id)?;
    let result = spawn_engine(&state, move |engine| {
        engine.explorer_snapshot_open_args(ExplorerSnapshotOpenArgs {
            uri,
            view_id,
            generation,
            request_id,
            max_examined,
            locale,
            folders_only,
            sort_key,
            sort_desc,
            filter_query,
            filter_kind,
            show_hidden,
        })
    })
    .await?;
    bind(&state, window.label(), None, Snapshot(result.snapshot_id)).await?;
    Ok(result)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn explorer_snapshot_window(
    window: tauri::Window,
    state: State<'_, AppState>,
    snapshot_id: u64,
    offset: usize,
    limit: usize,
    sort_key: Option<ExplorerSortKey>,
    sort_desc: Option<bool>,
    apply_sort: Option<bool>,
    filter_query: Option<String>,
    filter_kind: Option<ExplorerFilterKind>,
    show_hidden: Option<bool>,
) -> Result<ExplorerSnapshotWindow, AppError> {
    check_owner(&state, window.label(), Snapshot(snapshot_id))?;
    let result = spawn_engine(&state, move |engine| {
        engine.explorer_snapshot_window_args(ExplorerSnapshotWindowArgs {
            snapshot_id,
            offset,
            limit,
            sort_key,
            sort_desc,
            apply_sort,
            filter_query,
            filter_kind,
            show_hidden,
        })
    })
    .await?;
    check_owner(&state, window.label(), Snapshot(snapshot_id))?;
    Ok(result)
}

#[tauri::command]
pub(crate) async fn explorer_snapshot_resolve(
    window: tauri::Window,
    state: State<'_, AppState>,
    snapshot_id: u64,
    name: String,
) -> Result<ExplorerLookupResult, AppError> {
    check_owner(&state, window.label(), Snapshot(snapshot_id))?;
    let result = spawn_engine(&state, move |engine| {
        engine.explorer_snapshot_resolve_args(ExplorerSnapshotResolveArgs { snapshot_id, name })
    })
    .await?;
    check_owner(&state, window.label(), Snapshot(snapshot_id))?;
    Ok(result)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn explorer_snapshot_locate(
    window: tauri::Window,
    state: State<'_, AppState>,
    snapshot_id: u64,
    name: String,
    prefix: Option<String>,
    sort_key: Option<ExplorerSortKey>,
    sort_desc: Option<bool>,
    filter_query: Option<String>,
    filter_kind: Option<ExplorerFilterKind>,
    show_hidden: Option<bool>,
) -> Result<ExplorerLocateResult, AppError> {
    check_owner(&state, window.label(), Snapshot(snapshot_id))?;
    let result = spawn_engine(&state, move |engine| {
        engine.explorer_snapshot_locate_args(ExplorerSnapshotLocateArgs {
            snapshot_id,
            name,
            prefix,
            sort_key,
            sort_desc,
            filter_query,
            filter_kind,
            show_hidden,
        })
    })
    .await?;
    check_owner(&state, window.label(), Snapshot(snapshot_id))?;
    Ok(result)
}

#[tauri::command]
pub(crate) async fn explorer_snapshot_revalidate(
    window: tauri::Window,
    state: State<'_, AppState>,
    snapshot_id: u64,
) -> Result<ExplorerRevalidateResult, AppError> {
    check_owner(&state, window.label(), Snapshot(snapshot_id))?;
    let result = spawn_engine(&state, move |engine| {
        engine.explorer_snapshot_revalidate_args(ExplorerSnapshotRevalidateArgs { snapshot_id })
    })
    .await?;
    check_owner(&state, window.label(), Snapshot(snapshot_id))?;
    Ok(result)
}

#[tauri::command]
pub(crate) async fn explorer_snapshot_close(
    window: tauri::Window,
    state: State<'_, AppState>,
    snapshot_id: u64,
) -> Result<(), AppError> {
    close(&state, window.label(), Snapshot(snapshot_id)).await
}

#[tauri::command]
pub(crate) async fn explorer_snapshot_continue(
    window: tauri::Window,
    state: State<'_, AppState>,
    snapshot_id: u64,
    request_id: u64,
    max_examined: Option<usize>,
) -> Result<ExplorerSnapshotMeta, AppError> {
    validate_request_id(window.label(), request_id)?;
    check_owner(&state, window.label(), Snapshot(snapshot_id))?;
    let result = spawn_engine(&state, move |engine| {
        engine.explorer_snapshot_continue_args(ExplorerSnapshotContinueArgs {
            snapshot_id,
            request_id,
            max_examined,
        })
    })
    .await?;
    bind(
        &state,
        window.label(),
        Some(Snapshot(snapshot_id)),
        Snapshot(result.snapshot_id),
    )
    .await?;
    Ok(result)
}

#[tauri::command]
pub(crate) async fn explorer_lookup(
    state: State<'_, AppState>,
    uri: String,
    name: String,
) -> Result<ExplorerLookupResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.explorer_lookup_args(ExplorerLookupArgs { uri, name })
    })
    .await
}

#[tauri::command]
pub(crate) async fn explorer_search_start(
    window: tauri::Window,
    state: State<'_, AppState>,
    root_uri: String,
    query: String,
    filter_kind: Option<ExplorerFilterKind>,
    show_hidden: Option<bool>,
) -> Result<ExplorerSearchStartResult, AppError> {
    let result = spawn_engine(&state, move |engine| {
        engine.explorer_search_start_args(ExplorerSearchStartArgs {
            root_uri,
            query,
            filter_kind,
            show_hidden,
        })
    })
    .await?;
    bind(&state, window.label(), None, Search(result.search_id)).await?;
    Ok(result)
}

#[tauri::command]
pub(crate) async fn explorer_search_step(
    window: tauri::Window,
    state: State<'_, AppState>,
    search_id: u64,
) -> Result<ExplorerSearchStepResult, AppError> {
    check_owner(&state, window.label(), Search(search_id))?;
    let result = spawn_engine(&state, move |engine| {
        engine.explorer_search_step_args(ExplorerSearchStepArgs { search_id })
    })
    .await?;
    check_owner(&state, window.label(), Search(search_id))?;
    if result.done {
        state
            .window_registry
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .release_explorer(window.label(), Search(search_id));
    }
    Ok(result)
}

#[tauri::command]
pub(crate) async fn explorer_search_cancel(
    window: tauri::Window,
    state: State<'_, AppState>,
    search_id: u64,
) -> Result<(), AppError> {
    close(&state, window.label(), Search(search_id)).await
}

#[tauri::command]
pub(crate) async fn fs_create_file(
    state: State<'_, AppState>,
    parent_uri: String,
    name: String,
    initial_text: Option<String>,
) -> Result<FsEntryResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.fs_create_file_args(FsCreateFileArgs {
            parent_uri,
            name,
            initial_text,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn fs_create_dir(
    state: State<'_, AppState>,
    parent_uri: String,
    name: String,
) -> Result<FsEntryResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.fs_create_dir_args(FsCreateDirArgs { parent_uri, name })
    })
    .await
}

#[tauri::command]
pub(crate) async fn fs_rename(
    state: State<'_, AppState>,
    uri: String,
    new_name: String,
) -> Result<FsEntryResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.fs_rename_args(FsRenameArgs { uri, new_name })
    })
    .await
}

#[tauri::command]
pub(crate) async fn fs_delete(
    window: tauri::Window,
    state: State<'_, AppState>,
    uris: Vec<String>,
    permanent: bool,
    request_id: Option<u64>,
) -> Result<FsDeleteResult, AppError> {
    validate_request_id(window.label(), request_id.unwrap_or(0))?;
    spawn_engine(&state, move |engine| {
        engine.fs_delete_args(FsDeleteArgs {
            uris,
            permanent,
            request_id,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn fs_transfer(
    window: tauri::Window,
    state: State<'_, AppState>,
    uris: Vec<String>,
    dest_dir_uri: String,
    mode: FsTransferMode,
    policy: FsTransferConflictPolicy,
    request_id: Option<u64>,
) -> Result<FsTransferResult, AppError> {
    validate_request_id(window.label(), request_id.unwrap_or(0))?;
    spawn_engine(&state, move |engine| {
        engine.fs_transfer_args(FsTransferArgs {
            uris,
            dest_dir_uri,
            mode,
            policy,
            request_id,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn fs_compress_zip(
    window: tauri::Window,
    state: State<'_, AppState>,
    uris: Vec<String>,
    dest_zip_uri: String,
    request_id: Option<u64>,
) -> Result<FsCompressZipResult, AppError> {
    validate_request_id(window.label(), request_id.unwrap_or(0))?;
    spawn_engine(&state, move |engine| {
        engine.fs_compress_zip_args(FsCompressZipArgs {
            uris,
            dest_zip_uri,
            request_id,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn fs_extract_zip(
    window: tauri::Window,
    state: State<'_, AppState>,
    zip_uri: String,
    dest_dir_uri: String,
    request_id: Option<u64>,
) -> Result<FsExtractZipResult, AppError> {
    validate_request_id(window.label(), request_id.unwrap_or(0))?;
    spawn_engine(&state, move |engine| {
        engine.fs_extract_zip_args(FsExtractZipArgs {
            zip_uri,
            dest_dir_uri,
            request_id,
        })
    })
    .await
}
