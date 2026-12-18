mod boot_trace;
mod collation;
mod commands;
mod dpapi;
mod host;
mod hotkey;
#[cfg(feature = "ipc-contract")]
pub mod ipc_contract;
mod print;
mod protocols;
mod remote_image;
mod shell;
mod snapshot;
mod state;
mod tray;

use host::{TauriEventSink, WindowsDesktopHost};
use hotkey::{GlobalHotkeyManager, DEFAULT_SNAPSHOT_HOTKEY};
use omniview_vfs::uri_from_local_path;
use omniview_wiring::{create_desktop_engine_with_pdf_worker, PdfWorkerConfig};
use remote_image::RemoteImageAllowlist;
use shell::{
    is_allowed_webview_url, launch_external_url, normalize_arg_to_uri, queue_external_uri,
    resolve_launch_uris,
};
use state::{
    AppState, EVENT_CLOSE_REQUESTED, EVENT_DRAG_STATE, EVENT_OPEN_EXTERNAL_URI,
    SNAPSHOT_HOTKEY_PREF_KEY, SNAPSHOT_OVERLAY_LABEL,
};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut boot = boot_trace::BootTrace::start_if_requested();
    tauri::Builder::default()
        .plugin(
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
        )
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            tray::show_main_window(app);
            for arg in argv.iter().skip(1) {
                if let Some(uri) = normalize_arg_to_uri(arg) {
                    // During startup the frontend may not be listening yet;
                    // the URI queues in the shell and is handed over with
                    // the launch files instead of being lost.
                    if queue_external_uri(uri.clone()) {
                        let _ = app.emit(EVENT_OPEN_EXTERNAL_URI, uri);
                    }
                }
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .on_window_event(|window, event| match event {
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
                    let _ = window.emit(EVENT_CLOSE_REQUESTED, ());
                }
            }
            tauri::WindowEvent::DragDrop(dd_event) => match dd_event {
                tauri::DragDropEvent::Enter { .. } | tauri::DragDropEvent::Over { .. } => {
                    let _ = window.emit(EVENT_DRAG_STATE, true);
                }
                tauri::DragDropEvent::Leave => {
                    let _ = window.emit(EVENT_DRAG_STATE, false);
                }
                tauri::DragDropEvent::Drop { paths, .. } => {
                    let _ = window.emit(EVENT_DRAG_STATE, false);
                    for path in paths {
                        if path.is_file() {
                            if let Ok(uri) = uri_from_local_path(path) {
                                if queue_external_uri(uri.as_str().to_string()) {
                                    let _ = window.emit(EVENT_OPEN_EXTERNAL_URI, uri.as_str());
                                }
                            }
                        }
                    }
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
        .setup(move |app| {
            // Tauri creates the configured window and its WebView before it calls this hook.
            boot_trace::stage(&mut boot, "window_and_webview");
            commands::pdf::sweep_stale_attachment_dirs(
                &std::env::temp_dir().join("omniview-attachments"),
                std::process::id(),
            );
            boot_trace::stage(&mut boot, "attachment_sweep");
            let handle = app.handle().clone();
            let host = Arc::new(
                WindowsDesktopHost::from_app(&handle)
                    .map_err(|e| std::io::Error::other(e.to_string()))?,
            );
            boot_trace::stage(&mut boot, "host");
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
            boot_trace::stage(&mut boot, "engine");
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
            boot_trace::stage(&mut boot, "hotkey");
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
                snapshot_seq: AtomicU64::new(0),
                snapshot_scroll: Mutex::new(None),
                hotkey_manager,
            });
            boot_trace::stage(&mut boot, "state");
            if let Some(trace) = boot.take() {
                trace.finish();
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::doc::history_get,
            commands::doc::history_apply,
            commands::doc::workspace_save,
            commands::doc::doc_open,
            commands::doc::doc_get_identity,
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
            commands::doc::doc_delete_bookmark,
            commands::doc::doc_clear_bookmarks,
            commands::doc::request_cancel,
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
            commands::picker::picker_list,
            commands::system::take_launch_file_uri,
            commands::system::take_launch_file_uris,
            commands::system::open_external_url,
            commands::system::reveal_in_file_manager,
            commands::system::open_with_default_app,
            commands::system::window_minimize,
            commands::system::window_toggle_maximize,
            commands::system::window_set_always_on_top,
            commands::system::window_close,
            commands::system::window_hide_to_tray,
            commands::system::tray_set_labels,
            commands::system::tray_destroy,
            commands::system::remote_image_allow_host,
            commands::system::remote_image_revoke_doc,
            commands::snapshot::trigger_system_snapshot,
            commands::snapshot::take_pending_screen_snapshot,
            commands::snapshot::show_snapshot_overlay,
            commands::snapshot::close_snapshot_overlay,
            commands::snapshot::snapshot_nudge_cursor,
            commands::snapshot::snapshot_hotkey_status,
            commands::snapshot::snapshot_set_hotkey,
            commands::snapshot::copy_snapshot_to_clipboard,
            commands::snapshot::save_snapshot_png,
            commands::snapshot::pin_snapshot,
            commands::snapshot::snapshot_scroll_start,
            commands::snapshot::snapshot_scroll_notice,
            commands::snapshot::snapshot_scroll_run,
            commands::snapshot::snapshot_scroll_preview,
            commands::snapshot::snapshot_scroll_finish
        ])
        .run(tauri::generate_context!())
        .expect("error while running OmniView desktop shell");
}
