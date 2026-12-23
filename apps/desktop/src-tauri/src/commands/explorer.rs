//! Resource explorer commands (EXP-01): thin adapters over the engine
//! snapshot contract. Request IDs are window-segmented like document
//! commands; a window may only cancel its own segment (see `doc.rs`).

use crate::commands::doc::request_id_belongs_to_window;
use crate::state::{spawn_engine, AppState};
use omniview_core::AppError;
use omniview_engine::{
    ExplorerFilterKind, ExplorerLocateResult, ExplorerLocations, ExplorerLookupArgs,
    ExplorerLookupResult, ExplorerRevalidateResult, ExplorerSearchCancelArgs,
    ExplorerSearchStartArgs, ExplorerSearchStartResult, ExplorerSearchStepArgs,
    ExplorerSearchStepResult, ExplorerSnapshotCloseArgs, ExplorerSnapshotContinueArgs,
    ExplorerSnapshotLocateArgs, ExplorerSnapshotMeta, ExplorerSnapshotOpenArgs,
    ExplorerSnapshotResolveArgs, ExplorerSnapshotRevalidateArgs, ExplorerSnapshotWindow,
    ExplorerSnapshotWindowArgs, ExplorerSortKey,
};
use tauri::State;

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
    spawn_engine(&state, move |engine| {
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
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn explorer_snapshot_window(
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
    spawn_engine(&state, move |engine| {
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
    .await
}

#[tauri::command]
pub(crate) async fn explorer_snapshot_resolve(
    state: State<'_, AppState>,
    snapshot_id: u64,
    name: String,
) -> Result<ExplorerLookupResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.explorer_snapshot_resolve_args(ExplorerSnapshotResolveArgs { snapshot_id, name })
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn explorer_snapshot_locate(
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
    spawn_engine(&state, move |engine| {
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
    .await
}

#[tauri::command]
pub(crate) async fn explorer_snapshot_revalidate(
    state: State<'_, AppState>,
    snapshot_id: u64,
) -> Result<ExplorerRevalidateResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.explorer_snapshot_revalidate_args(ExplorerSnapshotRevalidateArgs { snapshot_id })
    })
    .await
}

#[tauri::command]
pub(crate) async fn explorer_snapshot_close(
    state: State<'_, AppState>,
    snapshot_id: u64,
) -> Result<(), AppError> {
    spawn_engine(&state, move |engine| {
        engine.explorer_snapshot_close_args(ExplorerSnapshotCloseArgs { snapshot_id })
    })
    .await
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
    spawn_engine(&state, move |engine| {
        engine.explorer_snapshot_continue_args(ExplorerSnapshotContinueArgs {
            snapshot_id,
            request_id,
            max_examined,
        })
    })
    .await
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
    state: State<'_, AppState>,
    root_uri: String,
    query: String,
    filter_kind: Option<ExplorerFilterKind>,
    show_hidden: Option<bool>,
) -> Result<ExplorerSearchStartResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.explorer_search_start_args(ExplorerSearchStartArgs {
            root_uri,
            query,
            filter_kind,
            show_hidden,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn explorer_search_step(
    state: State<'_, AppState>,
    search_id: u64,
) -> Result<ExplorerSearchStepResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.explorer_search_step_args(ExplorerSearchStepArgs { search_id })
    })
    .await
}

#[tauri::command]
pub(crate) async fn explorer_search_cancel(
    state: State<'_, AppState>,
    search_id: u64,
) -> Result<(), AppError> {
    spawn_engine(&state, move |engine| {
        engine.explorer_search_cancel_args(ExplorerSearchCancelArgs { search_id })
    })
    .await
}
