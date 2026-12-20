//! First screen of a new process, before any document is chosen.
//!
//! Tauri's public window builder always creates a WebView, and the window-only builder is not
//! part of the stable API. This screen is therefore a shell-local Win32 window. It shows an
//! Open button, Ctrl+O, and recent file names. WebView2 is created only after a file is chosen.
//! Copy comes from the locale dictionaries. No natural-language literal is used as UI text.

use crate::boot_trace;
use crate::commands::system::picked_paths_to_uris;
use crate::state::{AppState, EVENT_OPEN_EXTERNAL_URI, MAIN_WINDOW_LABEL};
use crate::tray::{self, TrayLabels};
use omniview_core::RecentFileSummary;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter, Manager};

const RECENT_LIMIT: usize = 12;
const KEY_TITLE: &str = "app.name";
const KEY_OPEN: &str = "toolbar.open_file";
const KEY_RECENT: &str = "menu.recent_files";
const KEY_RECENT_EMPTY: &str = "menu.recent_empty";
const KEY_TRAY_OPEN: &str = "tray.open";
const KEY_TRAY_SNAPSHOT: &str = "tray.snapshot";
const KEY_TRAY_QUIT: &str = "tray.quit";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ShellCopy {
    pub(crate) title: String,
    pub(crate) open_file: String,
    pub(crate) recent_files: String,
    pub(crate) recent_empty: String,
    pub(crate) tray_open: String,
    pub(crate) tray_snapshot: String,
    pub(crate) tray_quit: String,
    pub(crate) font_family: Option<String>,
    pub(crate) direction: String,
}

impl ShellCopy {
    fn unresolved() -> Self {
        Self {
            title: KEY_TITLE.to_string(),
            open_file: KEY_OPEN.to_string(),
            recent_files: KEY_RECENT.to_string(),
            recent_empty: KEY_RECENT_EMPTY.to_string(),
            tray_open: KEY_TRAY_OPEN.to_string(),
            tray_snapshot: KEY_TRAY_SNAPSHOT.to_string(),
            tray_quit: KEY_TRAY_QUIT.to_string(),
            font_family: None,
            direction: "ltr".to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RecentRow {
    pub(crate) display_name: String,
    pub(crate) local_uri: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CloseAction {
    Hide,
    Quit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HomeKey {
    Accept,
    OpenFile,
    OpenRecent,
    Paste,
    ToggleFocus,
    Ignore,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PxRect {
    pub(crate) x: i32,
    pub(crate) y: i32,
    pub(crate) w: i32,
    pub(crate) h: i32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct HomeLayout {
    pub(crate) button: PxRect,
    pub(crate) heading: PxRect,
    pub(crate) list: PxRect,
}

struct LocaleEntry {
    code: String,
    fallback_chain: Vec<String>,
    font_stack: Vec<String>,
    direction: String,
}

struct LocaleManifest {
    default_locale: String,
    locales: Vec<LocaleEntry>,
}

pub(crate) fn scale_px(logical: i32, dpi: u32) -> i32 {
    let dpi = if dpi == 0 { 96 } else { dpi };
    logical.saturating_mul(dpi as i32) / 96
}

pub(crate) fn button_label(text: &str) -> String {
    text.replace('&', "&&")
}

/// A repeated key is not a new acceptance. Tab toggles focus between the Open button and the
/// recent list. Ctrl+O (or Enter on the button) opens the dialog. Enter on the list opens the
/// selected name. Any other first keydown means the window accepted input.
pub(crate) fn home_key_for_source(
    vk: u32,
    repeat: bool,
    ctrl: bool,
    from_list: bool,
    from_button: bool,
) -> HomeKey {
    if repeat {
        return HomeKey::Ignore;
    }
    if !ctrl && vk == 0x09 {
        return HomeKey::ToggleFocus;
    }
    if ctrl && vk == 0x56 {
        return HomeKey::Paste;
    }
    if ctrl && vk == 0x4F {
        return HomeKey::OpenFile;
    }
    if !ctrl && vk == 0x0D && from_button {
        return HomeKey::OpenFile;
    }
    if from_list && vk == 0x0D {
        return HomeKey::OpenRecent;
    }
    HomeKey::Accept
}

pub(crate) fn accepts_key(vk: u32, repeat: bool) -> bool {
    !repeat && vk != 0
}

/// Hiding is only safe when a tray icon can bring the window back. A missing preference keeps
/// the product default, which is to stay in the tray.
/// Missing preference stays on. A boolean is used as stored. Only the string `true` counts;
/// every other stored value turns the preference off.
pub(crate) fn pref_enabled(value: Option<&serde_json::Value>) -> bool {
    match value {
        None => true,
        Some(serde_json::Value::Bool(enabled)) => *enabled,
        Some(serde_json::Value::String(text)) => text == "true",
        Some(_) => false,
    }
}

pub(crate) fn close_action(close_to_tray: Option<bool>, tray_active: bool) -> CloseAction {
    if close_to_tray.unwrap_or(true) && tray_active {
        CloseAction::Hide
    } else {
        CloseAction::Quit
    }
}

pub(crate) fn recent_rows(record: bool, files: &[RecentFileSummary]) -> Vec<RecentRow> {
    if !record {
        return Vec::new();
    }
    files
        .iter()
        .filter_map(|file| {
            let name = file.display_name.trim();
            if name.is_empty() || file.local_uri.is_empty() {
                return None;
            }
            Some(RecentRow {
                display_name: name.to_string(),
                local_uri: file.local_uri.clone(),
            })
        })
        .take(RECENT_LIMIT)
        .collect()
}

pub(crate) fn home_layout(client_w: i32, client_h: i32, text_w: i32, dpi: u32) -> HomeLayout {
    let margin = scale_px(24, dpi);
    let gap = scale_px(12, dpi);
    let button_h = scale_px(36, dpi);
    let heading_h = scale_px(22, dpi);
    let pad = scale_px(32, dpi);
    let min_button = scale_px(120, dpi);
    let inner = (client_w - margin.saturating_mul(2)).max(0);
    let button_w = if inner == 0 {
        0
    } else {
        (text_w.saturating_add(pad)).clamp(min_button.min(inner), inner)
    };
    let list_y = margin + button_h + gap + heading_h + gap;
    let list_h = (client_h - list_y - margin).max(0);
    HomeLayout {
        button: PxRect {
            x: margin,
            y: margin,
            w: button_w,
            h: button_h,
        },
        heading: PxRect {
            x: margin,
            y: margin + button_h + gap,
            w: inner,
            h: heading_h,
        },
        list: PxRect {
            x: margin,
            y: list_y,
            w: inner,
            h: list_h,
        },
    }
}

pub(crate) fn find_locales_dir(
    resource_dir: Option<&Path>,
    exe_dir: Option<&Path>,
) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(dir) = resource_dir {
        candidates.push(dir.join("locales"));
        candidates.push(dir.to_path_buf());
    }
    if let Some(dir) = exe_dir {
        candidates.push(dir.join("locales"));
        candidates.push(dir.join("resources").join("locales"));
    }
    #[cfg(any(debug_assertions, test))]
    candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../locales"));
    candidates
        .into_iter()
        .find(|dir| dir.join("manifest.json").is_file())
}

fn parse_manifest(value: &serde_json::Value) -> Option<LocaleManifest> {
    let default_locale = value.get("default_locale")?.as_str()?.to_string();
    let items = value.get("locales")?.as_array()?;
    let mut locales = Vec::new();
    for item in items {
        let code = item.get("code")?.as_str()?.to_string();
        let fallback_chain = string_list(item.get("fallback_chain"));
        let font_stack = string_list(item.get("font_stack"));
        let direction = item
            .get("direction")
            .and_then(|v| v.as_str())
            .unwrap_or("ltr")
            .to_string();
        locales.push(LocaleEntry {
            code,
            fallback_chain,
            font_stack,
            direction,
        });
    }
    Some(LocaleManifest {
        default_locale,
        locales,
    })
}

fn string_list(value: Option<&serde_json::Value>) -> Vec<String> {
    value
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn exact_code(codes: &[&str], candidate: &str) -> Option<String> {
    codes
        .iter()
        .copied()
        .find(|code| code.eq_ignore_ascii_case(candidate))
        .map(str::to_string)
}

fn match_candidate(codes: &[&str], candidate: &str) -> Option<String> {
    if let Some(code) = exact_code(codes, candidate) {
        return Some(code);
    }
    let base = candidate.split(['-', '_']).next().unwrap_or(candidate);
    if base.is_empty() {
        return None;
    }
    let prefix = format!("{}-", base.to_ascii_lowercase());
    codes
        .iter()
        .copied()
        .find(|code| {
            code.eq_ignore_ascii_case(base) || code.to_ascii_lowercase().starts_with(&prefix)
        })
        .map(str::to_string)
}

fn choose_locale(manifest: &LocaleManifest, saved: Option<&str>, system: &[String]) -> String {
    let codes: Vec<&str> = manifest
        .locales
        .iter()
        .map(|entry| entry.code.as_str())
        .collect();
    if let Some(saved) = saved.and_then(|saved| exact_code(&codes, saved)) {
        return saved;
    }
    for candidate in system {
        if let Some(code) = match_candidate(&codes, candidate) {
            return code;
        }
    }
    if codes.iter().any(|code| *code == manifest.default_locale) {
        manifest.default_locale.clone()
    } else {
        codes
            .first()
            .map(|code| (*code).to_string())
            .unwrap_or_else(|| manifest.default_locale.clone())
    }
}

fn chain_for(manifest: &LocaleManifest, code: &str) -> Vec<String> {
    let mut chain = vec![code.to_string()];
    let mut index = 0;
    while index < chain.len() && chain.len() < 8 {
        let current = chain[index].clone();
        if let Some(entry) = manifest.locales.iter().find(|entry| entry.code == current) {
            for next in &entry.fallback_chain {
                if !chain.iter().any(|code| code == next) {
                    chain.push(next.clone());
                }
            }
        }
        index += 1;
    }
    if !chain.iter().any(|code| code == &manifest.default_locale) {
        chain.push(manifest.default_locale.clone());
    }
    chain
}

fn lookup_key(value: &serde_json::Value, key: &str) -> Option<String> {
    let mut current = value;
    for part in key.split('.') {
        current = current.get(part)?;
    }
    current
        .as_str()
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

fn load_dict(dir: &Path, code: &str) -> Option<serde_json::Value> {
    let text = std::fs::read_to_string(dir.join(code).join("common.json")).ok()?;
    serde_json::from_str(&text).ok()
}

fn resolve_key(chain: &[String], dicts: &HashMap<String, serde_json::Value>, key: &str) -> String {
    for candidate in chain {
        if let Some(dict) = dicts.get(candidate) {
            if let Some(text) = lookup_key(dict, key) {
                return text;
            }
        }
    }
    key.to_string()
}

struct LocaleBundle {
    manifest: LocaleManifest,
    code: String,
    chain: Vec<String>,
    dicts: HashMap<String, serde_json::Value>,
}

fn load_locale_bundle(dir: &Path, saved: Option<&str>, system: &[String]) -> Option<LocaleBundle> {
    let text = std::fs::read_to_string(dir.join("manifest.json")).ok()?;
    let value = serde_json::from_str::<serde_json::Value>(&text).ok()?;
    let manifest = parse_manifest(&value)?;
    let code = choose_locale(&manifest, saved, system);
    let chain = chain_for(&manifest, &code);
    let mut dicts = HashMap::new();
    for candidate in &chain {
        if let Some(dict) = load_dict(dir, candidate) {
            dicts.insert(candidate.clone(), dict);
        }
    }
    Some(LocaleBundle {
        manifest,
        code,
        chain,
        dicts,
    })
}

pub(crate) fn load_shell_title(
    dir: Option<&Path>,
    saved: Option<&str>,
    system: &[String],
) -> String {
    let Some(dir) = dir else {
        return KEY_TITLE.to_string();
    };
    let Some(bundle) = load_locale_bundle(dir, saved, system) else {
        return KEY_TITLE.to_string();
    };
    resolve_key(&bundle.chain, &bundle.dicts, KEY_TITLE)
}

pub(crate) fn load_shell_copy(
    dir: Option<&Path>,
    saved: Option<&str>,
    system: &[String],
) -> ShellCopy {
    let Some(dir) = dir else {
        return ShellCopy::unresolved();
    };
    let Some(bundle) = load_locale_bundle(dir, saved, system) else {
        return ShellCopy::unresolved();
    };
    let entry = bundle
        .manifest
        .locales
        .iter()
        .find(|item| item.code == bundle.code)
        .or_else(|| {
            bundle
                .manifest
                .locales
                .iter()
                .find(|item| item.code == bundle.manifest.default_locale)
        });
    ShellCopy {
        title: resolve_key(&bundle.chain, &bundle.dicts, KEY_TITLE),
        open_file: resolve_key(&bundle.chain, &bundle.dicts, KEY_OPEN),
        recent_files: resolve_key(&bundle.chain, &bundle.dicts, KEY_RECENT),
        recent_empty: resolve_key(&bundle.chain, &bundle.dicts, KEY_RECENT_EMPTY),
        tray_open: resolve_key(&bundle.chain, &bundle.dicts, KEY_TRAY_OPEN),
        tray_snapshot: resolve_key(&bundle.chain, &bundle.dicts, KEY_TRAY_SNAPSHOT),
        tray_quit: resolve_key(&bundle.chain, &bundle.dicts, KEY_TRAY_QUIT),
        font_family: entry.and_then(|item| pick_native_font_family(&item.font_stack)),
        direction: entry
            .map(|item| item.direction.clone())
            .filter(|direction| !direction.is_empty())
            .unwrap_or_else(|| "ltr".to_string()),
    }
}

fn is_css_generic_font(name: &str) -> bool {
    matches!(
        name.trim().to_ascii_lowercase().as_str(),
        "system-ui"
            | "-apple-system"
            | "blinkmacsystemfont"
            | "ui-sans-serif"
            | "sans-serif"
            | "serif"
            | "monospace"
    )
}

fn pick_native_font_family(font_stack: &[String]) -> Option<String> {
    font_stack
        .iter()
        .map(|name| name.trim())
        .find(|name| !name.is_empty() && !is_css_generic_font(name))
        .map(ToString::to_string)
}

fn locales_dir_for(app: &AppHandle) -> Option<PathBuf> {
    let resource = app.path().resource_dir().ok();
    let exe = std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(Path::to_path_buf));
    find_locales_dir(resource.as_deref(), exe.as_deref())
}

#[cfg(windows)]
fn system_locale_candidates() -> Vec<String> {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetUserDefaultLocaleName(buffer: *mut u16, size: i32) -> i32;
    }
    unsafe {
        let mut buffer = [0u16; 85];
        let written = GetUserDefaultLocaleName(buffer.as_mut_ptr(), buffer.len() as i32);
        if written <= 1 {
            return Vec::new();
        }
        let text = String::from_utf16_lossy(&buffer[..(written as usize - 1)]);
        if text.is_empty() {
            Vec::new()
        } else {
            vec![text]
        }
    }
}

#[cfg(not(windows))]
fn system_locale_candidates() -> Vec<String> {
    Vec::new()
}

struct HomeModel {
    rows: Vec<RecentRow>,
    close_to_tray: bool,
    saved_locale: Option<String>,
}

fn read_saved_locale(app: &AppHandle) -> Option<String> {
    let state = app.try_state::<AppState>()?;
    state
        .engine
        .prefs_get("locale")
        .ok()
        .flatten()
        .and_then(|value| {
            value
                .as_str()
                .filter(|text| !text.is_empty())
                .map(str::to_string)
        })
}

fn read_home_model(app: &AppHandle) -> HomeModel {
    let Some(state) = app.try_state::<AppState>() else {
        return HomeModel {
            rows: Vec::new(),
            close_to_tray: true,
            saved_locale: None,
        };
    };
    let engine = &state.engine;
    let saved_locale = read_saved_locale(app);
    let close_to_tray = pref_enabled(engine.prefs_get("close_to_tray").ok().flatten().as_ref());
    let record = engine
        .history_get()
        .map(|history| history.record_recent_files)
        .unwrap_or(true);
    let files = if record {
        engine.doc_list_recent(RECENT_LIMIT).unwrap_or_default()
    } else {
        Vec::new()
    };
    HomeModel {
        rows: recent_rows(record, &files),
        close_to_tray,
        saved_locale,
    }
}

/// Routes URIs through the shared external-URI queue so a viewer that finished initializing
/// during an async picker dialog receives them immediately instead of leaving them unconsumed.
fn deliver_uris(app: &AppHandle, uris: Vec<String>) {
    for uri in uris {
        if crate::shell::queue_external_uri(uri.clone()) {
            let _ = app.emit_to(MAIN_WINDOW_LABEL, EVENT_OPEN_EXTERNAL_URI, uri);
        }
    }
}

/// Creates the existing React window. Call on the UI thread. Launch URIs must already be delivered;
/// the page reads queued URIs via `take_launch_file_uris` or receives events if already ready.
pub(crate) fn present_viewer(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        #[cfg(windows)]
        win32::dismiss_home();
        return;
    }
    let saved_locale = read_saved_locale(app);
    let title = load_shell_title(
        locales_dir_for(app).as_deref(),
        saved_locale.as_deref(),
        &system_locale_candidates(),
    );
    let builder = tauri::WebviewWindowBuilder::new(
        app,
        MAIN_WINDOW_LABEL,
        tauri::WebviewUrl::App("index.html".into()),
    )
    .title(title)
    .inner_size(1180.0, 780.0)
    .min_inner_size(760.0, 520.0)
    .resizable(true)
    .decorations(false)
    .shadow(true)
    .visible(true)
    .focused(true)
    .center();
    // WRY sets AdditionalBrowserArguments explicitly, which makes WebView2 ignore the
    // standard WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS variable. Honor it by appending the
    // extra arguments to the defaults so QA benchmarks can enable local CDP as documented.
    #[cfg(windows)]
    let builder = match std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") {
        Ok(extra) if !extra.trim().is_empty() => builder.additional_browser_args(&format!(
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection {}",
            extra.trim()
        )),
        _ => builder,
    };
    #[cfg(windows)]
    let builder = if crate::home_paste::pending() {
        builder.initialization_script("window.__OV_HOME_PASTE__ = true;")
    } else {
        builder
    };
    let built = builder.build();
    match built {
        Ok(_) => {
            #[cfg(windows)]
            win32::dismiss_home();
        }
        Err(_) => {
            eprintln!("omniview: main_window_unavailable");
            #[cfg(windows)]
            {
                crate::home_paste::clear();
                win32::set_opening(false);
            }
        }
    }
}

pub(crate) fn schedule_viewer(app: &AppHandle) {
    let app = app.clone();
    let posted = app.clone();
    if posted
        .run_on_main_thread(move || present_viewer(&app))
        .is_err()
    {
        eprintln!("omniview: main_window_unavailable");
    }
}

/// Shows the native home. A file argument never reaches this function.
#[cfg(windows)]
pub(crate) fn present_home(app: &AppHandle) {
    boot_trace::mark("native_home");
    let model = read_home_model(app);
    let copy = load_shell_copy(
        locales_dir_for(app).as_deref(),
        model.saved_locale.as_deref(),
        &system_locale_candidates(),
    );
    if model.close_to_tray {
        let labels = TrayLabels {
            tooltip: copy.title.clone(),
            open: copy.tray_open.clone(),
            snapshot: copy.tray_snapshot.clone(),
            quit: copy.tray_quit.clone(),
        };
        if tray::apply_labels(app, &labels).is_err() {
            eprintln!("omniview: tray_unavailable");
        }
    }
    if !win32::open_window(app.clone(), copy, model.rows, model.close_to_tray) {
        eprintln!("omniview: native_home_unavailable");
        present_viewer(app);
        return;
    }
    boot_trace::page("native_home_shown");
}

#[cfg(not(windows))]
pub(crate) fn present_home(app: &AppHandle) {
    present_viewer(app);
}

#[cfg(windows)]
pub(crate) fn show_home() {
    win32::show_home();
}

#[cfg(not(windows))]
pub(crate) fn show_home() {}

#[cfg(windows)]
pub(crate) fn home_is_open() -> bool {
    win32::home_is_open()
}

#[cfg(not(windows))]
pub(crate) fn home_is_open() -> bool {
    false
}

#[cfg(windows)]
fn pick_uris(app: &AppHandle) -> Vec<String> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app.dialog().file().blocking_pick_files().map(|files| {
        files
            .into_iter()
            .filter_map(|file| file.into_path().ok())
            .collect::<Vec<_>>()
    });
    picked_paths_to_uris(picked)
}

/// The system dialog pumps window messages. It stays off the home window's procedure.
#[cfg(windows)]
fn start_pick(app: AppHandle) {
    let spawned = std::thread::Builder::new()
        .name("omniview-home-pick".to_string())
        .spawn(move || {
            let uris = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| pick_uris(&app)))
                .unwrap_or_default();
            let posted = app.clone();
            let _ = app.run_on_main_thread(move || {
                if uris.is_empty() {
                    win32::set_opening(false);
                    return;
                }
                deliver_uris(&posted, uris);
                present_viewer(&posted);
            });
        });
    if spawned.is_err() {
        win32::set_opening(false);
    }
}

#[cfg(windows)]
fn schedule_open(app: AppHandle, uris: Vec<String>) {
    let queued = app.clone().run_on_main_thread(move || {
        deliver_uris(&app, uris);
        present_viewer(&app);
    });
    if queued.is_err() {
        win32::set_opening(false);
    }
}

#[cfg(windows)]
mod win32 {
    use super::{
        accepts_key, button_label, close_action, home_key_for_source, home_layout,
        picked_paths_to_uris, schedule_open, start_pick, HomeKey, RecentRow, ShellCopy,
    };
    use crate::state::release_shell_resources;
    use crate::tray;
    use std::cell::RefCell;
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicPtr, Ordering};
    use std::sync::{Mutex, OnceLock};
    use tauri::AppHandle;

    type Hwnd = *mut std::ffi::c_void;
    type WndProc = unsafe extern "system" fn(Hwnd, u32, usize, isize) -> isize;

    #[repr(C)]
    struct Size {
        cx: i32,
        cy: i32,
    }

    #[repr(C)]
    struct Point {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    struct MinMaxInfo {
        reserved: Point,
        max_size: Point,
        max_position: Point,
        min_track: Point,
        max_track: Point,
    }

    #[repr(C)]
    struct WndClassExW {
        size: u32,
        style: u32,
        wnd_proc: Option<WndProc>,
        cls_extra: i32,
        wnd_extra: i32,
        instance: Hwnd,
        icon: Hwnd,
        cursor: Hwnd,
        background: Hwnd,
        menu_name: *const u16,
        class_name: *const u16,
        icon_small: Hwnd,
    }

    const CLASS_NAME: &[u16] = &[
        b'O' as u16,
        b'm' as u16,
        b'n' as u16,
        b'i' as u16,
        b'V' as u16,
        b'i' as u16,
        b'e' as u16,
        b'w' as u16,
        b'H' as u16,
        b'o' as u16,
        b'm' as u16,
        b'e' as u16,
        0,
    ];
    const GWLP_WNDPROC: i32 = -4;
    const GWLP_USERDATA: i32 = -21;
    const COLOR_WINDOW: usize = 5;
    const IDC_ARROW: usize = 32512;
    const WS_OVERLAPPEDWINDOW: u32 = 0x00CF_0000;
    const WS_CLIPCHILDREN: u32 = 0x0200_0000;
    const WS_CHILD: u32 = 0x4000_0000;
    const WS_VISIBLE: u32 = 0x1000_0000;
    const WS_TABSTOP: u32 = 0x0001_0000;
    const WS_VSCROLL: u32 = 0x0020_0000;
    const WS_HSCROLL: u32 = 0x0010_0000;
    const WS_BORDER: u32 = 0x0080_0000;
    const WS_EX_LAYOUTRTL: u32 = 0x0040_0000;
    const LBS_NOTIFY: u32 = 0x0001;
    const LBS_NOINTEGRALHEIGHT: u32 = 0x0100;
    const SS_NOPREFIX: u32 = 0x0080;
    const CS_HREDRAW: u32 = 0x0002;
    const CS_VREDRAW: u32 = 0x0001;
    const CS_DBLCLKS: u32 = 0x0008;
    const SW_SHOWNORMAL: i32 = 1;
    const SW_HIDE: i32 = 0;
    const SW_SHOW: i32 = 5;
    const WM_SIZE: u32 = 0x0005;
    const WM_CLOSE: u32 = 0x0010;
    const WM_SETFONT: u32 = 0x0030;
    const WM_GETMINMAXINFO: u32 = 0x0024;
    const WM_SETICON: u32 = 0x0080;
    const WM_NCDESTROY: u32 = 0x0082;
    const WM_NCCREATE: u32 = 0x0081;
    const WM_KEYDOWN: u32 = 0x0100;
    const WM_COMMAND: u32 = 0x0111;
    const WM_DROPFILES: u32 = 0x0233;
    const WM_DPICHANGED: u32 = 0x02E0;
    const MAX_DROPPED_FILES: u32 = 64;
    const LB_ADDSTRING: u32 = 0x0180;
    const LB_SETCURSEL: u32 = 0x0186;
    const LB_GETCURSEL: u32 = 0x0188;
    const LBN_DBLCLK: u16 = 2;
    const IDC_OPEN: u16 = 101;
    const IDC_LIST: u16 = 102;
    const IDC_OPEN_RECENT: u16 = 103;
    const ICON_SMALL: usize = 0;
    const ICON_BIG: usize = 1;
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const DEFAULT_GUI_FONT: i32 = 17;
    const ERROR_CLASS_ALREADY_EXISTS: u32 = 1410;
    const VK_CONTROL: i32 = 0x11;

    struct HomeState {
        app: AppHandle,
        hwnd: Hwnd,
        button: Hwnd,
        heading: Hwnd,
        list: Hwnd,
        orig_button: isize,
        orig_list: isize,
        rows: Vec<RecentRow>,
        copy: ShellCopy,
        close_to_tray: bool,
        opening: bool,
        building: bool,
        key_noted: bool,
        font: Hwnd,
        owns_font: bool,
        icon: Hwnd,
        dpi: u32,
        text_px: i32,
    }

    fn home_slot() -> &'static Mutex<Option<isize>> {
        static SLOT: OnceLock<Mutex<Option<isize>>> = OnceLock::new();
        SLOT.get_or_init(|| Mutex::new(None))
    }

    fn slot_hwnd() -> Option<Hwnd> {
        let bits = *home_slot()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        bits.map(|bits| bits as Hwnd)
    }

    pub(super) fn home_is_open() -> bool {
        let Some(hwnd) = slot_hwnd() else {
            return false;
        };
        unsafe { IsWindow(hwnd) != 0 }
    }

    pub(super) fn show_home() {
        let Some(hwnd) = slot_hwnd() else {
            return;
        };
        unsafe {
            if IsWindow(hwnd) != 0 {
                ShowWindow(hwnd, SW_SHOW);
                let _ = SetForegroundWindow(hwnd);
            }
        }
    }

    pub(super) fn dismiss_home() {
        let hwnd = {
            let mut slot = home_slot()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            slot.take().map(|bits| bits as Hwnd)
        };
        let Some(hwnd) = hwnd else {
            return;
        };
        unsafe {
            if IsWindow(hwnd) != 0 {
                DestroyWindow(hwnd);
            }
        }
    }

    type StateCell = RefCell<HomeState>;

    pub(super) fn set_opening(opening: bool) {
        let Some(hwnd) = slot_hwnd() else {
            return;
        };
        unsafe {
            if let Some(cell) = state_cell(hwnd) {
                if let Ok(mut state) = cell.try_borrow_mut() {
                    state.opening = opening;
                }
            }
        }
    }

    pub(super) fn open_window(
        app: AppHandle,
        copy: ShellCopy,
        rows: Vec<RecentRow>,
        close_to_tray: bool,
    ) -> bool {
        if home_is_open() {
            show_home();
            return true;
        }
        unsafe {
            let instance = GetModuleHandleW(std::ptr::null());
            if !register_class(instance) {
                return false;
            }
            let dpi = {
                let system = GetDpiForSystem();
                if system == 0 {
                    96
                } else {
                    system
                }
            };
            let width = super::scale_px(1180, dpi);
            let height = super::scale_px(780, dpi);
            let screen_w = GetSystemMetrics(0);
            let screen_h = GetSystemMetrics(1);
            let x = (screen_w - width) / 2;
            let y = (screen_h - height) / 2;
            let title = wide(&copy.title);
            let ex_style = if copy.direction.eq_ignore_ascii_case("rtl") {
                WS_EX_LAYOUTRTL
            } else {
                0
            };
            let state = Box::into_raw(Box::new(RefCell::new(HomeState {
                app,
                hwnd: std::ptr::null_mut(),
                button: std::ptr::null_mut(),
                heading: std::ptr::null_mut(),
                list: std::ptr::null_mut(),
                orig_button: 0,
                orig_list: 0,
                rows,
                copy,
                close_to_tray,
                opening: false,
                building: false,
                key_noted: false,
                font: std::ptr::null_mut(),
                owns_font: false,
                icon: std::ptr::null_mut(),
                dpi,
                text_px: 0,
            })));
            CREATING.store(state, Ordering::Release);
            let hwnd = CreateWindowExW(
                ex_style,
                CLASS_NAME.as_ptr(),
                title.as_ptr(),
                WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN,
                x,
                y,
                width,
                height,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                instance,
                state.cast(),
            );
            if hwnd.is_null() {
                // `WM_NCDESTROY` already freed the box when creation got that far.
                let leftover = CREATING.swap(std::ptr::null_mut(), Ordering::AcqRel);
                if !leftover.is_null() {
                    drop(Box::from_raw(leftover));
                }
                return false;
            }
            CREATING.store(std::ptr::null_mut(), Ordering::Release);
            *home_slot()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(hwnd as isize);
            ShowWindow(hwnd, SW_SHOWNORMAL);
            UpdateWindow(hwnd);
            let _ = SetForegroundWindow(hwnd);
            let focus = state_cell(hwnd).and_then(|cell| {
                cell.try_borrow().ok().map(|state| {
                    if state.rows.is_empty() {
                        state.button
                    } else {
                        state.list
                    }
                })
            });
            if let Some(focus) = focus {
                if !focus.is_null() {
                    let _ = SetFocus(focus);
                }
            }
            true
        }
    }

    unsafe fn register_class(instance: Hwnd) -> bool {
        let class = WndClassExW {
            size: std::mem::size_of::<WndClassExW>() as u32,
            style: CS_HREDRAW | CS_VREDRAW | CS_DBLCLKS,
            wnd_proc: Some(wnd_proc),
            cls_extra: 0,
            wnd_extra: 0,
            instance,
            icon: std::ptr::null_mut(),
            cursor: LoadCursorW(std::ptr::null_mut(), IDC_ARROW as *const u16),
            background: (COLOR_WINDOW + 1) as Hwnd,
            menu_name: std::ptr::null(),
            class_name: CLASS_NAME.as_ptr(),
            icon_small: std::ptr::null_mut(),
        };
        if RegisterClassExW(&class) != 0 {
            return true;
        }
        GetLastError() == ERROR_CLASS_ALREADY_EXISTS
    }

    static CREATING: AtomicPtr<StateCell> = AtomicPtr::new(std::ptr::null_mut());

    unsafe extern "system" fn wnd_proc(
        hwnd: Hwnd,
        msg: u32,
        wparam: usize,
        lparam: isize,
    ) -> isize {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            if msg == WM_NCCREATE {
                let cell = *(lparam as *const *mut StateCell);
                if !cell.is_null() {
                    let dpi = GetDpiForWindow(hwnd);
                    if let Ok(mut state) = (*cell).try_borrow_mut() {
                        state.hwnd = hwnd;
                        if dpi != 0 {
                            state.dpi = dpi;
                        }
                    }
                    SetWindowLongPtrW(hwnd, GWLP_USERDATA, cell as isize);
                }
                return DefWindowProcW(hwnd, msg, wparam, lparam);
            }
            wnd_dispatch(hwnd, msg, wparam, lparam)
        }))
        .unwrap_or_else(|_| {
            if msg == WM_NCDESTROY {
                0
            } else {
                DefWindowProcW(hwnd, msg, wparam, lparam)
            }
        })
    }

    unsafe fn wnd_dispatch(hwnd: Hwnd, msg: u32, wparam: usize, lparam: isize) -> isize {
        if msg == WM_NCDESTROY {
            return on_nc_destroy(hwnd);
        }
        let Some(cell) = state_cell(hwnd) else {
            return DefWindowProcW(hwnd, msg, wparam, lparam);
        };
        match msg {
            WM_COMMAND => {
                on_command(cell, wparam);
                0
            }
            WM_KEYDOWN => match handle_key(cell, wparam, lparam, false, false) {
                Some(result) => result,
                None => DefWindowProcW(hwnd, msg, wparam, lparam),
            },
            WM_DROPFILES => {
                on_drop_files(cell, wparam as Hwnd);
                0
            }
            WM_CREATE => {
                build_children(cell);
                0
            }
            WM_SIZE => {
                layout(cell, lo_word(lparam), hi_word(lparam));
                0
            }
            WM_GETMINMAXINFO => {
                let dpi = cell.try_borrow().map(|state| state.dpi).unwrap_or(96);
                let info = &mut *(lparam as *mut MinMaxInfo);
                info.min_track.x = super::scale_px(760, dpi);
                info.min_track.y = super::scale_px(520, dpi);
                0
            }
            WM_DPICHANGED => {
                let dpi = hi_word(wparam as isize) as u32;
                if dpi != 0 {
                    if let Ok(mut state) = cell.try_borrow_mut() {
                        state.dpi = dpi;
                    }
                    apply_font(cell);
                }
                let rect = &*(lparam as *const Rect);
                SetWindowPos(
                    hwnd,
                    std::ptr::null_mut(),
                    rect.left,
                    rect.top,
                    rect.right - rect.left,
                    rect.bottom - rect.top,
                    SWP_NOZORDER | SWP_NOACTIVATE,
                );
                0
            }
            WM_CLOSE => on_close(cell),
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    unsafe fn on_nc_destroy(hwnd: Hwnd) -> isize {
        let ptr = SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0) as *mut StateCell;
        if ptr.is_null() {
            return 0;
        }
        {
            let mut slot = home_slot()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if slot.map(|bits| bits as Hwnd) == Some(hwnd) {
                *slot = None;
            }
        }
        let mut teardown = None;
        if let Ok(mut state) = (*ptr).try_borrow_mut() {
            teardown = Some((
                state.button,
                state.orig_button,
                state.list,
                state.orig_list,
                if state.owns_font {
                    state.font
                } else {
                    std::ptr::null_mut()
                },
                state.icon,
            ));
            state.button = std::ptr::null_mut();
            state.list = std::ptr::null_mut();
            state.font = std::ptr::null_mut();
            state.owns_font = false;
            state.icon = std::ptr::null_mut();
        }
        if let Some((button, orig_button, list, orig_list, font, icon)) = teardown {
            // Detach child subclass pointers before freeing the shared state cell.
            for (child, original) in [(button, orig_button), (list, orig_list)] {
                if !child.is_null() && IsWindow(child) != 0 {
                    SetWindowLongPtrW(child, GWLP_USERDATA, 0);
                    if original != 0 {
                        SetWindowLongPtrW(child, GWLP_WNDPROC, original);
                    }
                }
            }
            if !font.is_null() {
                DeleteObject(font);
            }
            if !icon.is_null() {
                DestroyIcon(icon);
            }
        }
        CREATING
            .compare_exchange(
                ptr,
                std::ptr::null_mut(),
                Ordering::AcqRel,
                Ordering::Relaxed,
            )
            .ok();
        drop(Box::from_raw(ptr));
        0
    }

    const WM_CREATE: u32 = 0x0001;

    unsafe fn build_children(cell: &StateCell) {
        let (hwnd, open_file, recent_files) = {
            let Ok(mut state) = cell.try_borrow_mut() else {
                return;
            };
            if state.building || !state.button.is_null() {
                return;
            }
            state.building = true;
            (
                state.hwnd,
                state.copy.open_file.clone(),
                state.copy.recent_files.clone(),
            )
        };
        let instance = GetModuleHandleW(std::ptr::null());
        apply_font(cell);
        let button_text = button_label(&open_file);
        let heading_text = wide(&recent_files);
        let button_wide = wide(&button_text);
        let button = CreateWindowExW(
            0,
            ascii(b"BUTTON").as_ptr(),
            button_wide.as_ptr(),
            WS_CHILD | WS_VISIBLE | WS_TABSTOP,
            0,
            0,
            0,
            0,
            hwnd,
            IDC_OPEN as usize as Hwnd,
            instance,
            std::ptr::null_mut(),
        );
        let heading = CreateWindowExW(
            0,
            ascii(b"STATIC").as_ptr(),
            heading_text.as_ptr(),
            WS_CHILD | WS_VISIBLE | SS_NOPREFIX,
            0,
            0,
            0,
            0,
            hwnd,
            std::ptr::null_mut(),
            instance,
            std::ptr::null_mut(),
        );
        let list = CreateWindowExW(
            0,
            ascii(b"LISTBOX").as_ptr(),
            std::ptr::null(),
            WS_CHILD
                | WS_VISIBLE
                | WS_TABSTOP
                | WS_VSCROLL
                | WS_HSCROLL
                | WS_BORDER
                | LBS_NOTIFY
                | LBS_NOINTEGRALHEIGHT,
            0,
            0,
            0,
            0,
            hwnd,
            IDC_LIST as usize as Hwnd,
            instance,
            std::ptr::null_mut(),
        );
        if let Ok(mut state) = cell.try_borrow_mut() {
            state.button = button;
            state.heading = heading;
            state.list = list;
        }
        subclass(button, cell, true);
        subclass(list, cell, false);
        set_child_font(cell);
        fill_list(cell);
        attach_icon(cell);
        DragAcceptFiles(hwnd, 1);
        let mut rect = Rect {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        if GetClientRect(hwnd, &mut rect) != 0 {
            layout(cell, rect.right - rect.left, rect.bottom - rect.top);
        }
        if let Ok(mut state) = cell.try_borrow_mut() {
            state.building = false;
        }
    }

    unsafe fn subclass(child: Hwnd, cell: &StateCell, button: bool) {
        if child.is_null() {
            return;
        }
        SetWindowLongPtrW(child, GWLP_USERDATA, (cell as *const StateCell) as isize);
        let previous = SetWindowLongPtrW(
            child,
            GWLP_WNDPROC,
            child_proc as *const () as usize as isize,
        );
        if let Ok(mut state) = cell.try_borrow_mut() {
            if button {
                state.orig_button = previous;
            } else {
                state.orig_list = previous;
            }
        }
    }

    unsafe extern "system" fn child_proc(
        hwnd: Hwnd,
        msg: u32,
        wparam: usize,
        lparam: isize,
    ) -> isize {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let Some(cell) = state_cell(hwnd) else {
                return DefWindowProcW(hwnd, msg, wparam, lparam);
            };
            let (is_list, is_button, previous) = {
                let Ok(state) = cell.try_borrow() else {
                    return DefWindowProcW(hwnd, msg, wparam, lparam);
                };
                let is_list = hwnd == state.list;
                let is_button = hwnd == state.button;
                let previous = if is_list {
                    state.orig_list
                } else {
                    state.orig_button
                };
                (is_list, is_button, previous)
            };
            if msg == WM_KEYDOWN {
                if let Some(result) = handle_key(cell, wparam, lparam, is_list, is_button) {
                    return result;
                }
            }
            call_previous(previous, hwnd, msg, wparam, lparam)
        }))
        .unwrap_or_else(|_| DefWindowProcW(hwnd, msg, wparam, lparam))
    }

    unsafe fn handle_key(
        cell: &StateCell,
        wparam: usize,
        lparam: isize,
        from_list: bool,
        from_button: bool,
    ) -> Option<isize> {
        let repeat = (lparam & (1 << 30)) != 0;
        let ctrl = GetKeyState(VK_CONTROL) < 0;
        if accepts_key(wparam as u32, repeat) {
            note_key(cell);
        }
        match home_key_for_source(wparam as u32, repeat, ctrl, from_list, from_button) {
            HomeKey::Paste => {
                let app = {
                    let Ok(mut state) = cell.try_borrow_mut() else {
                        return Some(0);
                    };
                    if state.opening {
                        return Some(0);
                    }
                    state.opening = true;
                    state.app.clone()
                };
                crate::home_paste::remember_gesture();
                super::schedule_viewer(&app);
                Some(0)
            }
            HomeKey::OpenFile => {
                begin_open(cell);
                Some(0)
            }
            HomeKey::OpenRecent => {
                begin_recent(cell);
                Some(0)
            }
            HomeKey::ToggleFocus => {
                toggle_focus(cell, from_button);
                Some(0)
            }
            HomeKey::Ignore => Some(0),
            HomeKey::Accept => None,
        }
    }

    unsafe fn toggle_focus(cell: &StateCell, from_button: bool) {
        let target = cell.try_borrow().ok().map(|state| {
            if from_button {
                state.list
            } else {
                state.button
            }
        });
        if let Some(target) = target {
            if !target.is_null() {
                let _ = SetFocus(target);
            }
        }
    }

    unsafe fn on_drop_files(cell: &StateCell, drop_handle: Hwnd) {
        if drop_handle.is_null() {
            return;
        }
        let count =
            DragQueryFileW(drop_handle, u32::MAX, std::ptr::null_mut(), 0).min(MAX_DROPPED_FILES);
        let mut paths = Vec::new();
        for index in 0..count {
            let len = DragQueryFileW(drop_handle, index, std::ptr::null_mut(), 0);
            if len == 0 {
                continue;
            }
            let mut buffer = vec![0u16; len as usize + 1];
            let copied =
                DragQueryFileW(drop_handle, index, buffer.as_mut_ptr(), buffer.len() as u32);
            if copied == 0 {
                continue;
            }
            let path = PathBuf::from(OsString::from_wide(&buffer[..copied as usize]));
            if path.is_file() {
                paths.push(path);
            }
        }
        DragFinish(drop_handle);
        let uris = picked_paths_to_uris(Some(paths));
        if uris.is_empty() {
            return;
        }
        let app = {
            let Ok(mut state) = cell.try_borrow_mut() else {
                return;
            };
            if state.opening {
                return;
            }
            state.opening = true;
            state.app.clone()
        };
        schedule_open(app, uris);
    }

    unsafe fn on_command(cell: &StateCell, wparam: usize) {
        let packed = wparam as u32;
        let id = (packed & 0xFFFF) as u16;
        let code = (packed >> 16) as u16;
        match (id, code) {
            (IDC_OPEN, 0) => begin_open(cell),
            (IDC_OPEN_RECENT, _) | (IDC_LIST, LBN_DBLCLK) => begin_recent(cell),
            _ => {}
        }
    }

    unsafe fn begin_open(cell: &StateCell) {
        let app = {
            let Ok(mut state) = cell.try_borrow_mut() else {
                return;
            };
            if state.opening {
                return;
            }
            state.opening = true;
            state.app.clone()
        };
        start_pick(app);
    }

    unsafe fn begin_recent(cell: &StateCell) {
        let (list, opening) = {
            let Ok(state) = cell.try_borrow() else {
                return;
            };
            (state.list, state.opening)
        };
        if opening || list.is_null() {
            return;
        }
        let index = SendMessageW(list, LB_GETCURSEL, 0, 0);
        if index < 0 {
            return;
        }
        let (app, uri) = {
            let Ok(mut state) = cell.try_borrow_mut() else {
                return;
            };
            if state.opening {
                return;
            }
            let Some(uri) = state
                .rows
                .get(index as usize)
                .map(|row| row.local_uri.clone())
            else {
                return;
            };
            state.opening = true;
            (state.app.clone(), uri)
        };
        schedule_open(app, vec![uri]);
    }

    unsafe fn on_close(cell: &StateCell) -> isize {
        let (app, hwnd, close_to_tray) = {
            let Ok(state) = cell.try_borrow() else {
                return 0;
            };
            (state.app.clone(), state.hwnd, state.close_to_tray)
        };
        let tray_active = tray::is_active(&app);
        match close_action(Some(close_to_tray), tray_active) {
            super::CloseAction::Hide => {
                ShowWindow(hwnd, SW_HIDE);
            }
            super::CloseAction::Quit => {
                release_shell_resources(&app);
                app.exit(0);
            }
        }
        0
    }

    fn note_key(cell: &StateCell) {
        static NOTED: AtomicBool = AtomicBool::new(false);
        let already = cell
            .try_borrow()
            .map(|state| state.key_noted)
            .unwrap_or(true);
        if already || NOTED.swap(true, Ordering::SeqCst) {
            if let Ok(mut state) = cell.try_borrow_mut() {
                state.key_noted = true;
            }
            return;
        }
        if let Ok(mut state) = cell.try_borrow_mut() {
            state.key_noted = true;
        }
        crate::boot_trace::page("native_home_key");
    }

    unsafe fn layout(cell: &StateCell, width: i32, height: i32) {
        let needs_build = cell
            .try_borrow()
            .map(|state| state.button.is_null())
            .unwrap_or(false);
        if needs_build {
            build_children(cell);
        }
        let (button, heading, list, text_px, dpi) = {
            let Ok(state) = cell.try_borrow() else {
                return;
            };
            (
                state.button,
                state.heading,
                state.list,
                state.text_px,
                state.dpi,
            )
        };
        let placed = home_layout(width, height, text_px, dpi);
        move_child(button, placed.button);
        move_child(heading, placed.heading);
        move_child(list, placed.list);
    }

    unsafe fn move_child(hwnd: Hwnd, rect: super::PxRect) {
        if hwnd.is_null() {
            return;
        }
        MoveWindow(hwnd, rect.x, rect.y, rect.w, rect.h, 1);
    }

    unsafe fn apply_font(cell: &StateCell) {
        let (hwnd, face, dpi, open_file, old_owned_font) = {
            let Ok(mut state) = cell.try_borrow_mut() else {
                return;
            };
            let old = if state.owns_font && !state.font.is_null() {
                state.owns_font = false;
                let prev = state.font;
                state.font = std::ptr::null_mut();
                prev
            } else {
                std::ptr::null_mut()
            };
            (
                state.hwnd,
                state.copy.font_family.clone(),
                state.dpi,
                state.copy.open_file.clone(),
                old,
            )
        };
        if !old_owned_font.is_null() {
            DeleteObject(old_owned_font);
        }
        let mut owns_font = false;
        let mut font = std::ptr::null_mut();
        if let Some(face) = face {
            let name = wide(&face);
            let height = -super::scale_px(16, dpi);
            let created = CreateFontW(height, 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 5, 0, name.as_ptr());
            if !created.is_null() {
                font = created;
                owns_font = true;
            }
        }
        if font.is_null() {
            font = GetStockObject(DEFAULT_GUI_FONT);
        }
        let text_px = measure_text(hwnd, font, &button_label(&open_file));
        if let Ok(mut state) = cell.try_borrow_mut() {
            state.font = font;
            state.owns_font = owns_font;
            state.text_px = text_px;
        }
        set_child_font(cell);
    }

    unsafe fn set_child_font(cell: &StateCell) {
        let (font, children) = {
            let Ok(state) = cell.try_borrow() else {
                return;
            };
            (state.font, [state.button, state.heading, state.list])
        };
        if font.is_null() {
            return;
        }
        for child in children {
            if !child.is_null() {
                SendMessageW(child, WM_SETFONT, font as usize, 1);
            }
        }
    }

    unsafe fn fill_list(cell: &StateCell) {
        let (list, empty_text, names) = {
            let Ok(state) = cell.try_borrow() else {
                return;
            };
            let names: Vec<String> = state
                .rows
                .iter()
                .map(|row| row.display_name.clone())
                .collect();
            (state.list, state.copy.recent_empty.clone(), names)
        };
        if list.is_null() {
            return;
        }
        if names.is_empty() {
            add_list_string(list, &empty_text);
            return;
        }
        for name in &names {
            add_list_string(list, name);
        }
        SendMessageW(list, LB_SETCURSEL, 0, 0);
    }

    unsafe fn add_list_string(list: Hwnd, text: &str) {
        let wide_text = wide(text);
        SendMessageW(list, LB_ADDSTRING, 0, wide_text.as_ptr() as isize);
    }

    unsafe fn attach_icon(cell: &StateCell) {
        let Ok(exe) = std::env::current_exe() else {
            return;
        };
        let path = wide_os(&exe);
        let icon = ExtractIconW(GetModuleHandleW(std::ptr::null()), path.as_ptr(), 0);
        if icon.is_null() || icon as usize == 1 {
            return;
        }
        let hwnd = {
            let Ok(mut state) = cell.try_borrow_mut() else {
                DestroyIcon(icon);
                return;
            };
            state.icon = icon;
            state.hwnd
        };
        SendMessageW(hwnd, WM_SETICON, ICON_BIG, icon as isize);
        SendMessageW(hwnd, WM_SETICON, ICON_SMALL, icon as isize);
    }

    unsafe fn measure_text(hwnd: Hwnd, font: Hwnd, text: &str) -> i32 {
        let dc = GetDC(hwnd);
        if dc.is_null() {
            return 0;
        }
        let previous = if font.is_null() {
            std::ptr::null_mut()
        } else {
            SelectObject(dc, font)
        };
        let encoded = wide(text);
        let mut size = Size { cx: 0, cy: 0 };
        let length = encoded.len().saturating_sub(1) as i32;
        let ok = GetTextExtentPoint32W(dc, encoded.as_ptr(), length, &mut size);
        if !previous.is_null() {
            SelectObject(dc, previous);
        }
        ReleaseDC(hwnd, dc);
        if ok == 0 {
            0
        } else {
            size.cx
        }
    }

    unsafe fn state_cell<'a>(hwnd: Hwnd) -> Option<&'a StateCell> {
        let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const StateCell;
        if ptr.is_null() {
            None
        } else {
            Some(&*ptr)
        }
    }

    unsafe fn call_previous(
        previous: isize,
        hwnd: Hwnd,
        msg: u32,
        wparam: usize,
        lparam: isize,
    ) -> isize {
        if previous == 0 {
            return DefWindowProcW(hwnd, msg, wparam, lparam);
        }
        CallWindowProcW(
            previous as *const std::ffi::c_void,
            hwnd,
            msg,
            wparam,
            lparam,
        )
    }

    fn lo_word(value: isize) -> i32 {
        (value as u32 & 0xFFFF) as i32
    }

    fn hi_word(value: isize) -> i32 {
        ((value as u32) >> 16) as i32
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn wide_os(path: &std::path::Path) -> Vec<u16> {
        use std::os::windows::ffi::OsStrExt;
        path.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn ascii(bytes: &[u8]) -> Vec<u16> {
        bytes
            .iter()
            .copied()
            .map(u16::from)
            .chain(std::iter::once(0))
            .collect()
    }

    #[link(name = "user32")]
    extern "system" {
        fn RegisterClassExW(class: *const WndClassExW) -> u16;
        fn CreateWindowExW(
            ex_style: u32,
            class_name: *const u16,
            window_name: *const u16,
            style: u32,
            x: i32,
            y: i32,
            width: i32,
            height: i32,
            parent: Hwnd,
            menu: Hwnd,
            instance: Hwnd,
            param: *mut std::ffi::c_void,
        ) -> Hwnd;
        fn DefWindowProcW(hwnd: Hwnd, msg: u32, wparam: usize, lparam: isize) -> isize;
        fn DestroyWindow(hwnd: Hwnd) -> i32;
        fn ShowWindow(hwnd: Hwnd, cmd: i32) -> i32;
        fn UpdateWindow(hwnd: Hwnd) -> i32;
        fn IsWindow(hwnd: Hwnd) -> i32;
        fn SetForegroundWindow(hwnd: Hwnd) -> i32;
        fn SetFocus(hwnd: Hwnd) -> Hwnd;
        fn MoveWindow(hwnd: Hwnd, x: i32, y: i32, width: i32, height: i32, repaint: i32) -> i32;
        fn GetClientRect(hwnd: Hwnd, rect: *mut Rect) -> i32;
        fn SetWindowPos(
            hwnd: Hwnd,
            insert_after: Hwnd,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            flags: u32,
        ) -> i32;
        fn SendMessageW(hwnd: Hwnd, msg: u32, wparam: usize, lparam: isize) -> isize;
        fn CallWindowProcW(
            previous: *const std::ffi::c_void,
            hwnd: Hwnd,
            msg: u32,
            wparam: usize,
            lparam: isize,
        ) -> isize;
        fn LoadCursorW(instance: Hwnd, name: *const u16) -> Hwnd;
        fn GetDC(hwnd: Hwnd) -> Hwnd;
        fn ReleaseDC(hwnd: Hwnd, dc: Hwnd) -> i32;
        fn DestroyIcon(icon: Hwnd) -> i32;
        fn GetSystemMetrics(index: i32) -> i32;
        fn GetDpiForWindow(hwnd: Hwnd) -> u32;
        fn GetDpiForSystem() -> u32;
        fn GetKeyState(vk: i32) -> i16;
        #[cfg(target_pointer_width = "64")]
        fn SetWindowLongPtrW(hwnd: Hwnd, index: i32, value: isize) -> isize;
        #[cfg(target_pointer_width = "64")]
        fn GetWindowLongPtrW(hwnd: Hwnd, index: i32) -> isize;
        #[cfg(target_pointer_width = "32")]
        #[link_name = "SetWindowLongW"]
        fn SetWindowLongPtrW(hwnd: Hwnd, index: i32, value: isize) -> isize;
        #[cfg(target_pointer_width = "32")]
        #[link_name = "GetWindowLongW"]
        fn GetWindowLongPtrW(hwnd: Hwnd, index: i32) -> isize;
    }

    #[link(name = "gdi32")]
    extern "system" {
        fn CreateFontW(
            height: i32,
            width: i32,
            escapement: i32,
            orientation: i32,
            weight: i32,
            italic: u32,
            underline: u32,
            strike: u32,
            charset: u32,
            out_precision: u32,
            clip_precision: u32,
            quality: u32,
            pitch: u32,
            face: *const u16,
        ) -> Hwnd;
        fn GetStockObject(which: i32) -> Hwnd;
        fn DeleteObject(object: Hwnd) -> i32;
        fn SelectObject(dc: Hwnd, object: Hwnd) -> Hwnd;
        fn GetTextExtentPoint32W(dc: Hwnd, text: *const u16, length: i32, size: *mut Size) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetModuleHandleW(name: *const u16) -> Hwnd;
        fn GetLastError() -> u32;
    }

    #[link(name = "shell32")]
    extern "system" {
        fn ExtractIconW(instance: Hwnd, file: *const u16, index: u32) -> Hwnd;
        fn DragAcceptFiles(hwnd: Hwnd, accept: i32);
        fn DragQueryFileW(drop: Hwnd, index: u32, file: *mut u16, size: u32) -> u32;
        fn DragFinish(drop: Hwnd);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest() -> LocaleManifest {
        parse_manifest(&serde_json::json!({
            "default_locale": "en",
            "locales": [
                {"code": "zh-CN", "direction": "ltr", "fallback_chain": ["en"], "font_stack": ["YaHei"]},
                {"code": "zh-TW", "direction": "ltr", "fallback_chain": ["zh-CN", "en"], "font_stack": ["JhengHei"]},
                {"code": "en", "direction": "ltr", "fallback_chain": [], "font_stack": ["Segoe"]},
                {"code": "de", "direction": "ltr", "fallback_chain": ["en"], "font_stack": ["Segoe"]},
            ]
        }))
        .expect("manifest")
    }

    fn sample(name: &str, uri: &str) -> RecentFileSummary {
        RecentFileSummary {
            file_id: "id".to_string(),
            display_name: name.to_string(),
            local_uri: uri.to_string(),
            mime_or_ext: "txt".to_string(),
            file_size: None,
            last_opened_at: 0,
        }
    }

    #[test]
    fn saved_locale_wins_and_unknown_codes_fall_through_without_a_language_switch() {
        let manifest = manifest();
        assert_eq!(
            choose_locale(&manifest, Some("de"), &["zh-CN".into()]),
            "de"
        );
        assert_eq!(
            choose_locale(&manifest, Some("nope"), &["de-AT".into()]),
            "de"
        );
        assert_eq!(choose_locale(&manifest, None, &["zh".into()]), "zh-CN");
        assert_eq!(choose_locale(&manifest, None, &["zz".into()]), "en");
    }

    #[test]
    fn native_font_family_skips_css_generics() {
        let stack = vec![
            "system-ui".to_string(),
            "-apple-system".to_string(),
            "BlinkMacSystemFont".to_string(),
            "Microsoft YaHei UI".to_string(),
            "sans-serif".to_string(),
        ];
        assert_eq!(
            pick_native_font_family(&stack).as_deref(),
            Some("Microsoft YaHei UI")
        );
        assert_eq!(pick_native_font_family(&["sans-serif".to_string()]), None);
    }

    #[test]
    fn missing_dictionary_text_returns_the_key() {
        let copy = load_shell_copy(None, None, &[]);
        assert_eq!(copy.open_file, KEY_OPEN);
        assert_eq!(copy.title, KEY_TITLE);
    }

    #[test]
    fn repo_dictionaries_resolve_the_home_keys() {
        let dir = find_locales_dir(None, None).expect("repo locales");
        let english = load_shell_copy(Some(&dir), Some("en"), &[]);
        let chinese = load_shell_copy(Some(&dir), Some("zh-CN"), &["en".to_string()]);
        let german = load_shell_copy(Some(&dir), Some("not-a-locale"), &["de-AT".to_string()]);
        let german_saved = load_shell_copy(Some(&dir), Some("de"), &[]);
        for copy in [&english, &chinese, &german] {
            assert_ne!(copy.open_file, KEY_OPEN);
            assert_ne!(copy.recent_files, KEY_RECENT);
            assert_ne!(copy.recent_empty, KEY_RECENT_EMPTY);
            assert_ne!(copy.title, KEY_TITLE);
            assert_ne!(copy.tray_open, KEY_TRAY_OPEN);
            assert!(!copy.open_file.is_empty());
        }
        assert_ne!(english.open_file, chinese.open_file);
        assert_eq!(german.open_file, german_saved.open_file);
    }

    #[test]
    fn recent_rows_show_the_file_name_only() {
        let uri = "file:///C:/secret/notes.txt";
        let rows = recent_rows(
            true,
            &[
                sample("notes.txt", uri),
                sample("  ", uri),
                sample("ok", ""),
            ],
        );
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].display_name, "notes.txt");
        assert_ne!(rows[0].display_name, rows[0].local_uri);
        assert!(recent_rows(false, &[sample("notes.txt", uri)]).is_empty());
    }

    #[test]
    fn close_to_tray_pref_accepts_only_a_boolean_or_the_string_true() {
        assert!(pref_enabled(None));
        assert!(pref_enabled(Some(&serde_json::Value::Bool(true))));
        assert!(!pref_enabled(Some(&serde_json::Value::Bool(false))));
        assert!(pref_enabled(Some(&serde_json::json!("true"))));
        assert!(!pref_enabled(Some(&serde_json::json!("false"))));
        assert!(!pref_enabled(Some(&serde_json::json!(1))));
    }

    #[test]
    fn close_without_a_tray_quits_so_the_window_cannot_be_lost() {
        assert_eq!(close_action(None, true), CloseAction::Hide);
        assert_eq!(close_action(Some(true), true), CloseAction::Hide);
        assert_eq!(close_action(Some(false), true), CloseAction::Quit);
        assert_eq!(close_action(Some(true), false), CloseAction::Quit);
    }

    #[test]
    fn ctrl_o_and_enter_are_distinct_from_a_probe_key() {
        assert_eq!(
            home_key_for_source(0x56, false, true, false, true),
            HomeKey::Paste
        );
        assert_eq!(
            home_key_for_source(0x56, true, true, true, false),
            HomeKey::Ignore
        );
        assert_eq!(
            home_key_for_source(0x56, false, false, true, false),
            HomeKey::Accept
        );
        assert_eq!(
            home_key_for_source(0x41, false, false, false, false),
            HomeKey::Accept
        );
        assert!(accepts_key(0x41, false));
        assert_eq!(
            home_key_for_source(0x4F, false, true, false, false),
            HomeKey::OpenFile
        );
        assert_eq!(
            home_key_for_source(0x4F, true, true, true, false),
            HomeKey::Ignore
        );
        assert!(!accepts_key(0x4F, true));
        assert_eq!(
            home_key_for_source(0x0D, false, false, true, false),
            HomeKey::OpenRecent
        );
        assert_eq!(
            home_key_for_source(0x0D, false, false, false, false),
            HomeKey::Accept
        );
        assert_eq!(
            home_key_for_source(0x0D, false, false, false, true),
            HomeKey::OpenFile
        );
        assert_eq!(
            home_key_for_source(0x09, false, false, true, false),
            HomeKey::ToggleFocus
        );
        assert_eq!(
            home_key_for_source(0x09, false, false, false, true),
            HomeKey::ToggleFocus
        );
    }

    #[test]
    fn shell_title_resolves_without_loading_other_keys() {
        let dir = find_locales_dir(None, None).expect("repo locales");
        assert_ne!(load_shell_title(Some(&dir), Some("zh-CN"), &[]), KEY_TITLE);
        assert_eq!(load_shell_title(None, None, &[]), KEY_TITLE);
    }

    #[test]
    fn home_layout_stays_inside_the_client() {
        let layout = home_layout(400, 300, 10_000, 96);
        assert!(layout.button.x + layout.button.w <= 400);
        assert!(layout.heading.x + layout.heading.w <= 400);
        assert!(layout.list.x + layout.list.w <= 400);
        assert!(layout.list.y + layout.list.h <= 300);
        assert!(layout.list.w > 0 && layout.list.h > 0);
        assert_eq!(scale_px(1180, 144), 1770);
        assert_eq!(button_label("A & B"), "A && B");
    }
}
