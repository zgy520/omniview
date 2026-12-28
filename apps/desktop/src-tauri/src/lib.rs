mod boot_trace;
mod collation;
mod commands;
mod dir_watch;
mod dpapi;
mod explorer_preview;
mod host;
mod hotkey;
#[cfg(feature = "ipc-contract")]
pub mod ipc_contract;
mod locations;
mod main_window;
mod picker_trace;
mod print;
mod protocols;
mod remote_image;
mod shell;
mod snapshot;
mod state;
mod trash;
mod tray;
mod update_check;
mod window_registry;

use explorer_preview::{ExplorerPreviewManager, EXPLORER_PREVIEW_PREF_KEY};
use host::{TauriEventSink, WindowsDesktopHost};
use hotkey::{GlobalHotkeyManager, DEFAULT_SNAPSHOT_HOTKEY};
use omniview_wiring::{create_desktop_engine_with_pdf_worker, PdfWorkerConfig};
use remote_image::RemoteImageAllowlist;
use shell::{
    existing_path_to_uri, frontend_ready, is_allowed_webview_url, launch_external_url,
    normalize_arg_to_uri, queue_external_uri, resolve_launch_uris,
};
use state::{
    AppState, OsFileDropPayload, EVENT_CLOSE_REQUESTED, EVENT_DRAG_STATE,
    EVENT_EXPLORER_PREVIEW_URI, EVENT_OPEN_EXTERNAL_URI, EVENT_OS_FILE_DROP, MAIN_WINDOW_LABEL,
    SNAPSHOT_HOTKEY_PREF_KEY, SNAPSHOT_OVERLAY_LABEL,
};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};
use window_registry::WindowRegistry;

/// Starts the env-gated startup trace at process entry. No effect otherwise.
pub fn boot_trace_process_entry() {
    boot_trace::process_entry();
}

/// Called from window procedures: resolving a path can block on an unreachable
/// drive, so it runs on a worker and only the delivery returns to the UI thread.
fn open_external_args(app: &tauri::AppHandle, args: Vec<String>, cwd: PathBuf) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let uris: Vec<String> = args
            .iter()
            .filter_map(|arg| normalize_arg_to_uri(arg, &cwd))
            .collect();
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || deliver_external_uris(&handle, uris));
    });
}

fn deliver_external_uris(app: &tauri::AppHandle, uris: Vec<String>) {
    let mut queued_for_home = false;
    let mut delivered = false;
    let target_label = {
        let state = app.state::<AppState>();
        let reg = state
            .window_registry
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        reg.last_active_window()
    };
    for uri in uris {
        // During startup the frontend may not be listening yet;
        // the URI queues in the shell and is handed over with
        // the launch files instead of being lost.
        if queue_external_uri(uri.clone()) {
            if let Some(label) = target_label.as_deref() {
                if let Some(win) = app.get_webview_window(label) {
                    let _ = win.emit_to(label, EVENT_OPEN_EXTERNAL_URI, uri);
                    let _ = win.show();
                    let _ = win.unminimize();
                    let _ = win.set_focus();
                    delivered = true;
                    continue;
                }
            }
            let _ = app.emit_to(MAIN_WINDOW_LABEL, EVENT_OPEN_EXTERNAL_URI, uri);
        } else {
            queued_for_home = true;
        }
    }
    if queued_for_home {
        main_window::schedule_main_window(app);
    } else if !delivered {
        tray::show_main_window(app);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    boot_trace::process_entry();
    boot_trace::mark("run");
    let mut builder = tauri::Builder::default().plugin(
        tauri::plugin::Builder::<tauri::Wry, ()>::new("nav-guard")
            .on_navigation(|_webview, url| {
                if is_allowed_webview_url(url) {
                    return true;
                }
                if matches!(url.scheme(), "http" | "https" | "mailto") {
                    let _ = launch_external_url(url.as_str());
                }
                false
            })
            .build(),
    );
    boot_trace::mark("plugin_nav_guard");
    builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
        open_external_args(app, argv.into_iter().skip(1).collect(), cwd.into());
    }));
    boot_trace::mark("plugin_single_instance");
    builder = builder.plugin(tauri_plugin_dialog::init());
    boot_trace::mark("plugin_dialog");
    builder = builder.on_window_event(|window, event| match event {
            tauri::WindowEvent::Focused(true) => {
                if window.label() != SNAPSHOT_OVERLAY_LABEL {
                    let state = window.state::<AppState>();
                    let mut reg = state
                        .window_registry
                        .lock()
                        .unwrap_or_else(|p| p.into_inner());
                    reg.mark_active(window.label());
                    let demand = reg.aggregated_demand();
                    drop(reg);
                    state.engine.apply_session_demand(omniview_engine::SessionDemand {
                        focused_doc_id: demand.focused_doc_id,
                        visible_doc_ids: demand.visible_doc_ids,
                        preview_doc_ids: None,
                    });
                }
            }
            tauri::WindowEvent::Destroyed => {
                if window.label() == SNAPSHOT_OVERLAY_LABEL {
                    let state = window.state::<AppState>();
                    commands::snapshot::release_snapshot(&state);
                } else {
                    let state = window.state::<AppState>();
                    tray::remove_pending_quit_window(window.app_handle(), window.label());
                    state.directory_watches.release_window(window.label());
                    let (demand, docs, drafts, explorer, workspace) = {
                        let mut reg = state
                            .window_registry
                            .lock()
                            .unwrap_or_else(|p| p.into_inner());
                        let docs = reg.docs_for_window(window.label());
                        let drafts = reg.take_drafts_for_window(window.label());
                        let explorer = reg.take_explorer(window.label());
                        let demand = reg.unregister_window(window.label());
                        state.handoff_payloads.lock().unwrap_or_else(|p| p.into_inner())
                            .retain(|token, _| reg.pending(token).is_some());
                        let workspace = if state.allow_close.load(Ordering::SeqCst) { None } else { reg.merged_workspace().ok().flatten() };
                        (demand, docs, drafts, explorer, workspace)
                    };
                    let app = window.app_handle().clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        let state = app.state::<AppState>();
                        for resource in explorer {
                            let _ = commands::explorer::release(&state.engine, resource);
                        }
                        for draft_id in drafts {
                            let _ = state.engine.editor_close_draft_args(
                                omniview_engine::EditorCloseDraftArgs { draft_id },
                            );
                        }
                        for id in docs {
                            state::cleanup_attachment_temp_dirs(&state, Some(id));
                            state.remote_image_allowlist.revoke_doc(id);
                            let _ = state.engine.doc_close(id);
                        }
                        if let Some(snapshot) = workspace {
                            let _ = state.engine.workspace_save(snapshot);
                        }
                    });
                    state
                        .engine
                        .apply_session_demand(omniview_engine::SessionDemand {
                            focused_doc_id: demand.focused_doc_id,
                            visible_doc_ids: demand.visible_doc_ids,
                            preview_doc_ids: None,
                        });
                }
            }
            tauri::WindowEvent::CloseRequested { api, .. } => {
                let state = window.state::<AppState>();
                if window.label() == SNAPSHOT_OVERLAY_LABEL {
                    api.prevent_close();
                    commands::snapshot::release_snapshot(&state);
                    let _ = window.set_always_on_top(false);
                    let _ = window.hide();
                    return;
                }
                if !state.allow_close.load(Ordering::SeqCst) {
                    api.prevent_close();
                    let _ = window.emit_to(window.label(), EVENT_CLOSE_REQUESTED, ());
                }
            }
            tauri::WindowEvent::DragDrop(dd_event) => match dd_event {
                tauri::DragDropEvent::Enter { .. } | tauri::DragDropEvent::Over { .. } => {
                    let _ = window.emit_to(window.label(), EVENT_DRAG_STATE, true);
                }
                tauri::DragDropEvent::Leave => {
                    let _ = window.emit_to(window.label(), EVENT_DRAG_STATE, false);
                }
                tauri::DragDropEvent::Drop { paths, position } => {
                    let _ = window.emit_to(window.label(), EVENT_DRAG_STATE, false);
                    let scale = window.scale_factor().unwrap_or(1.0);
                    let logical_x = position.x / scale;
                    let logical_y = position.y / scale;
                    let (window, paths) = (window.clone(), paths.clone());
                    tauri::async_runtime::spawn_blocking(move || {
                        let uris: Vec<String> = paths
                            .iter()
                            .filter_map(|path| existing_path_to_uri(path))
                            .collect();
                        if !uris.is_empty() {
                            let _ = window.emit_to(
                                window.label(),
                                EVENT_OS_FILE_DROP,
                                OsFileDropPayload {
                                    uris,
                                    x: logical_x,
                                    y: logical_y,
                                },
                            );
                        }
                    });
                }
                _ => {}
            },
            _ => {}
        })
        .register_asynchronous_uri_scheme_protocol(
            "omniview-asset",
            protocols::handle_asset_protocol,
        )
        .register_asynchronous_uri_scheme_protocol("omniview-epub", protocols::handle_epub_protocol)
        .setup(|app| {
            // `tauri.conf.json` leaves `app.windows` empty so setup can initialize `AppState` and
            // read saved locale/theme before building the single unified React main window.
            boot_trace::mark("setup_enter");
            commands::pdf::sweep_stale_attachment_dirs(
                &std::env::temp_dir().join("omniview-attachments"),
                std::process::id(),
            );
            boot_trace::mark("attachment_sweep");
            let handle = app.handle().clone();
            let host = Arc::new(
                WindowsDesktopHost::from_app(&handle)
                    .map_err(|e| std::io::Error::other(e.to_string()))?,
            );
            boot_trace::mark("host");
            let device_id_kept = host.device_id_kept();
            let sink = Arc::new(TauriEventSink::new(handle.clone()));
            // PDF parsing must run out-of-process. If the executable path
            // cannot be resolved we degrade to in-process parsing, but never
            // silently: log it so the loss of crash isolation is diagnosable.
            let pdf_worker = match std::env::current_exe() {
                Ok(exe) => Some(PdfWorkerConfig::for_executable(exe)),
                Err(err) => {
                    eprintln!(
                        "omniview: current_exe failed ({err}); PDF worker disabled, falling back to in-process PDF parsing without crash isolation"
                    );
                    None
                }
            };
            let engine = Arc::new(
                create_desktop_engine_with_pdf_worker(host, sink, pdf_worker)
                    .map_err(|e| std::io::Error::other(e.to_string()))?,
            );
            boot_trace::mark("engine");
            if !device_id_kept {
                eprintln!("omniview: device_id_unavailable; history is off for this run");
                engine
                    .history_stop()
                    .map_err(|e| std::io::Error::other(e.to_string()))?;
            }
            let initial_hotkey = engine
                .prefs_get(SNAPSHOT_HOTKEY_PREF_KEY)
                .ok()
                .flatten()
                .and_then(|v| v.as_str().map(ToString::to_string))
                .unwrap_or_else(|| DEFAULT_SNAPSHOT_HOTKEY.to_string());
            let hotkey_app = handle.clone();
            let hotkey_manager = Arc::new(GlobalHotkeyManager::start(&initial_hotkey, move || {
                let _ = commands::snapshot::launch_system_snapshot_overlay(&hotkey_app);
            }));
            boot_trace::mark("hotkey");
            let explorer_preview_enabled = engine
                .prefs_get(EXPLORER_PREVIEW_PREF_KEY)
                .ok()
                .flatten()
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let explorer_preview = Arc::new(ExplorerPreviewManager::new());
            let preview_app = handle.clone();
            let preview_manager = Arc::clone(&explorer_preview);
            explorer_preview.set_callback(Arc::new(move |uri: String, explorer_hwnd: isize| {
                preview_manager.note_explorer_hwnd(explorer_hwnd);
                // A preview is never queued as a formal open: if the frontend
                // is not listening yet, drop it instead of replaying later.
                if frontend_ready() {
                    let target_label = preview_app
                        .try_state::<AppState>()
                        .and_then(|st| {
                            st.window_registry
                                .lock()
                                .unwrap_or_else(|p| p.into_inner())
                                .last_active_window()
                        });
                    if let Some(label) = target_label.as_deref() {
                        if let Some(win) = preview_app.get_webview_window(label) {
                            let _ = win.emit_to(label, EVENT_EXPLORER_PREVIEW_URI, uri);
                            let _ = win.show();
                            let _ = win.unminimize();
                            let _ = win.set_focus();
                            return;
                        }
                    }
                    let _ = preview_app.emit_to(MAIN_WINDOW_LABEL, EVENT_EXPLORER_PREVIEW_URI, uri);
                    tray::show_main_window(&preview_app);
                }
            }));
            explorer_preview.set_enabled(explorer_preview_enabled);
            let launch_uris = resolve_launch_uris();
            app.manage(AppState {
                engine,
                launch_uris: Mutex::new(launch_uris),
                allow_close: AtomicBool::new(false),
                attachment_temp_dirs: Mutex::new(HashMap::new()),
                remote_image_allowlist: Arc::new(RemoteImageAllowlist::new()),
                pending_screen_snapshot: Mutex::new(None),
                snapshot_overlay_bounds: Mutex::new(None),
                snapshot_overlay_active: AtomicBool::new(false),
                snapshot_launching: AtomicBool::new(false),
                snapshot_seq: AtomicU64::new(0),
                snapshot_scroll: Mutex::new(None),
                hotkey_manager,
                window_registry: Mutex::new(WindowRegistry::new()),
                handoff_payloads: Mutex::new(HashMap::new()),
                explorer_preview,
                directory_watches: Arc::default(),
            });
            boot_trace::mark("state");
            main_window::present_main_window(&handle);
            boot_trace::mark("setup_complete");
            boot_trace::finish();
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::doc::history_get,
            commands::doc::history_apply,
            commands::doc::workspace_save,
            commands::doc::doc_open,
            commands::doc::doc_open_ephemeral,
            commands::doc::doc_get_identity,
            commands::doc::doc_get_resource_status,
            commands::doc::doc_set_active,
            commands::doc::doc_close,
            commands::doc::doc_invoke,
            commands::doc::provider_invoke,
            commands::doc::doc_begin_reading_epoch,
            commands::doc::doc_save_reading_state,
            commands::doc::doc_list_recent,
            commands::doc::doc_remove_recent,
            commands::doc::doc_clear_recent,
            commands::doc::doc_list_bookmarks,
            commands::doc::doc_upsert_bookmark,
            commands::doc::doc_apply_bookmark_intent,
            commands::doc::doc_delete_bookmark,
            commands::doc::doc_clear_bookmarks,
            commands::doc::request_cancel,
            commands::doc::domain_invoke,
            commands::explorer::explorer_locations,
            commands::explorer::explorer_snapshot_open,
            commands::explorer::explorer_snapshot_window,
            commands::explorer::explorer_snapshot_close,
            commands::explorer::explorer_snapshot_continue,
            commands::explorer::explorer_snapshot_resolve,
            commands::explorer::explorer_snapshot_locate,
            commands::explorer::explorer_snapshot_revalidate,
            commands::explorer::explorer_lookup,
            commands::explorer::explorer_search_start,
            commands::explorer::explorer_search_step,
            commands::explorer::explorer_search_cancel,
            commands::explorer::fs_create_file,
            commands::explorer::fs_create_dir,
            commands::explorer::fs_rename,
            commands::explorer::fs_delete,
            commands::explorer::fs_transfer,
            commands::explorer::fs_compress_zip,
            commands::explorer::fs_extract_zip,
            commands::editor::editor_open_file,
            commands::editor::editor_create_draft,
            commands::editor::editor_save,
            commands::editor::editor_save_as,
            commands::editor::editor_diff_with_disk,
            commands::editor::editor_write_recovery,
            commands::editor::editor_list_recoveries,
            commands::editor::editor_discard_recovery,
            commands::editor::editor_close_draft,
            commands::editor::editor_pick_save_uri,
            commands::editor::editor_validate_config,
            commands::editor::editor_format_json,
            commands::editor::editor_render_markdown_preview,
            commands::editor::editor_save_pasted_image,
            commands::notes::notes_list_tree,
            commands::notes::notes_ensure_default_page,
            commands::notes::notes_create_notebook,
            commands::notes::notes_rename_notebook,
            commands::notes::notes_delete_notebook,
            commands::notes::notes_create_section,
            commands::notes::notes_rename_section,
            commands::notes::notes_delete_section,
            commands::notes::notes_create_page,
            commands::notes::notes_rename_page,
            commands::notes::notes_delete_page,
            commands::notes::notes_reorder_sections,
            commands::notes::notes_move_section,
            commands::notes::notes_reorder_pages,
            commands::notes::notes_move_page,
            commands::notes::notes_duplicate_page,
            commands::notes::notes_list_trash,
            commands::notes::notes_empty_trash,
            commands::notes::notes_restore_notebook,
            commands::notes::notes_restore_section,
            commands::notes::notes_restore_page,
            commands::notes::notes_search_notebook,
            commands::notes::notes_list_references,
            commands::notes::notes_check_sources,
            commands::notes::notes_relink_source,
            commands::notes::notes_load_page,
            commands::notes::notes_save_page_patch,
            commands::notes::notes_append_doc_ref,
            commands::notes::notes_append_image_block,
            commands::notes::notes_register_linked_attachment,
            commands::notes::notes_probe_file_uri,
            commands::notes::notes_ingest_file_uri,
            commands::notes::notes_ingest_attachment,
            commands::notes::notes_pick_export_ovnote_uri,
            commands::notes::notes_export_ovnote,
            commands::notes::notes_import_ovnote,
            commands::notes::notes_export_markdown_dir,
            commands::text::text_save_excerpt_file,
            commands::pdf::pdf_save_attachment,
            commands::pdf::pdf_open_attachment,
            commands::pdf::pdf_print_document,
            commands::system::plugin_status,
            commands::system::plugin_install,
            commands::system::entitlement_status,
            commands::system::entitlement_apply_token,
            commands::system::entitlement_clear_token,
            commands::system::prefs_get,
            commands::system::prefs_set,
            commands::system::ad_slot_config,
            commands::system::pick_file_uri,
            commands::system::pick_file_uris,
            commands::system::pick_directory_uri,
            commands::system::take_launch_file_uri,
            commands::system::take_launch_file_uris,
            commands::system::open_external_url,
            commands::system::reveal_in_file_manager,
            commands::system::explorer_copy_system_path,
            commands::system::explorer_watch_directory,
            commands::system::explorer_unwatch_directory,
            commands::system::explorer_pasted_location,
            commands::system::explorer_write_os_file_clipboard,
            commands::system::explorer_read_os_file_clipboard,
            commands::system::open_with_default_app,
            commands::system::window_minimize,
            commands::system::window_toggle_maximize,
            commands::system::window_set_always_on_top,
            commands::system::window_close,
            commands::system::window_hide_to_tray,
            commands::system::window_claim_tab,
            commands::system::window_detach_tab,
            commands::system::window_accept_handoff,
            commands::system::window_take_handoff_payload,
            commands::system::window_rollback_handoff,
            commands::system::window_check_write_guard,
            commands::system::window_update_demand,
            commands::system::tray_set_labels,
            commands::system::tray_destroy,
            commands::system::tray_defer_quit,
            commands::system::window_request_quit,
            commands::system::window_report_quit_ready,
            commands::system::remote_image_allow_host,
            commands::system::remote_image_revoke_doc,
            commands::system::explorer_preview_restore_focus,
            commands::system::app_check_update,
            commands::snapshot::trigger_system_snapshot,
            commands::snapshot::take_pending_screen_snapshot,
            commands::snapshot::show_snapshot_overlay,
            commands::snapshot::close_snapshot_overlay,
            commands::snapshot::snapshot_nudge_cursor,
            commands::snapshot::snapshot_hotkey_status,
            commands::snapshot::snapshot_set_hotkey,
            commands::snapshot::copy_snapshot_to_clipboard,
            commands::snapshot::save_snapshot_png,
            commands::snapshot::snapshot_save_to_dir_uri,
            commands::snapshot::pin_snapshot,
            commands::snapshot::snapshot_scroll_start,
            commands::snapshot::snapshot_scroll_notice,
            commands::snapshot::snapshot_scroll_run,
            commands::snapshot::snapshot_scroll_preview,
            commands::snapshot::snapshot_scroll_finish
        ]);
    if boot_trace::enabled() {
        // Registered only for a traced launch. The callback records the event name, never the URL.
        builder = builder.on_page_load(|_webview, payload| {
            let name = match payload.event() {
                tauri::webview::PageLoadEvent::Started => "page_load_started",
                tauri::webview::PageLoadEvent::Finished => "page_load_finished",
            };
            boot_trace::page(name);
        });
    }
    boot_trace::mark("builder_ready");
    // `Builder::run` is `build` followed by `run`. Splitting it records plugin and runtime
    // initialization separately from the event loop and WebView creation that follow.
    let app = builder
        .build(tauri::generate_context!())
        .expect("error while running OmniView desktop shell");
    boot_trace::mark("tauri_build");
    app.run(|app_handle, event| {
        // QA-05: Finder double-click / "Open With" on macOS delivers files via
        // Apple Events (RunEvent::Opened), not argv; without this they were
        // silently dropped and only the home window opened.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = &event {
            let args: Vec<String> = urls.iter().map(|u| u.as_str().to_string()).collect();
            open_external_args(app_handle, args, PathBuf::new());
        }
        let _ = (&app_handle, &event);
    });
}
