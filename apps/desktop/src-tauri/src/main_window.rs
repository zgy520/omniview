//! Unified main window creation with data-driven localized title and zero-flash initial theme.
//!
//! `tauri.conf.json` leaves `app.windows` empty so `setup` can initialize `AppState` and read the
//! saved `locale` and `theme` preferences before constructing the single frameless React WebView
//! window.

use crate::state::{AppState, MAIN_WINDOW_LABEL};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

const KEY_TITLE: &str = "app.name";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum InitialTheme {
    Light,
    Paper,
    Sepia,
    Dark,
}

impl InitialTheme {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Light => "light",
            Self::Paper => "paper",
            Self::Sepia => "sepia",
            Self::Dark => "dark",
        }
    }

    /// Native window background matching `apps/desktop/src/styles/theme.css`.
    pub(crate) fn tauri_color(self) -> tauri::window::Color {
        match self {
            Self::Light => tauri::window::Color(0xff, 0xff, 0xff, 0xff),
            Self::Paper => tauri::window::Color(0xfa, 0xf7, 0xf0, 0xff),
            Self::Sepia => tauri::window::Color(0xf3, 0xe8, 0xd2, 0xff),
            Self::Dark => tauri::window::Color(0x11, 0x12, 0x15, 0xff),
        }
    }
}

pub(crate) fn resolve_initial_theme(
    saved: Option<&str>,
    system_dark: bool,
) -> (InitialTheme, &'static str) {
    match saved.map(str::trim) {
        Some("light") => (InitialTheme::Light, "light"),
        Some("paper") => (InitialTheme::Paper, "paper"),
        Some("sepia") => (InitialTheme::Sepia, "sepia"),
        Some("dark") => (InitialTheme::Dark, "dark"),
        Some("system") => {
            let resolved = if system_dark {
                InitialTheme::Dark
            } else {
                InitialTheme::Light
            };
            (resolved, "system")
        }
        _ => (InitialTheme::Light, "light"),
    }
}

pub(crate) fn theme_init_script(resolved: InitialTheme, pref: &'static str) -> String {
    let theme = resolved.as_str();
    format!(
        "window.__OV_INITIAL_THEME__={theme:?};window.__OV_INITIAL_THEME_PREF__={pref:?};(function(){{var t={theme:?};var apply=function(){{if(document.documentElement)document.documentElement.setAttribute('data-theme',t);}};if(document.documentElement)apply();else document.addEventListener('DOMContentLoaded',apply,{{once:true}});}})();"
    )
}

#[cfg(windows)]
fn system_prefers_dark() -> bool {
    const HKEY_CURRENT_USER: *mut std::ffi::c_void = 0x8000_0001usize as *mut std::ffi::c_void;
    const RRF_RT_REG_DWORD: u32 = 0x0000_0010;

    #[link(name = "advapi32")]
    extern "system" {
        fn RegGetValueW(
            hkey: *mut std::ffi::c_void,
            sub_key: *const u16,
            value: *const u16,
            flags: u32,
            value_type: *mut u32,
            data: *mut u8,
            data_len: *mut u32,
        ) -> i32;
    }

    let sub_key: Vec<u16> = "Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize\0"
        .encode_utf16()
        .collect();
    let value_name: Vec<u16> = "AppsUseLightTheme\0".encode_utf16().collect();
    let mut data: u32 = 1;
    let mut data_len: u32 = std::mem::size_of::<u32>() as u32;
    // SAFETY: `sub_key` and `value_name` are NUL-terminated UTF-16 buffers, and `data`/`data_len`
    // match a valid `REG_DWORD` out-buffer.
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            sub_key.as_ptr(),
            value_name.as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            (&mut data as *mut u32).cast::<u8>(),
            &mut data_len,
        )
    };
    status == 0 && data == 0
}

#[cfg(not(windows))]
fn system_prefers_dark() -> bool {
    false
}

fn read_saved_theme(app: &AppHandle) -> Option<String> {
    let state = app.try_state::<AppState>()?;
    state
        .engine
        .prefs_get("theme")
        .ok()
        .flatten()
        .and_then(|value| {
            value
                .as_str()
                .filter(|text| !text.is_empty())
                .map(str::to_string)
        })
}

pub(crate) fn apply_initial_theme<'a>(
    app: &AppHandle,
    builder: tauri::WebviewWindowBuilder<'a, tauri::Wry, AppHandle>,
) -> tauri::WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    let saved = read_saved_theme(app);
    let system_dark = if saved.as_deref().map(str::trim) == Some("system") {
        system_prefers_dark()
    } else {
        false
    };
    let (resolved, pref) = resolve_initial_theme(saved.as_deref(), system_dark);
    builder
        .background_color(resolved.tauri_color())
        .initialization_script(theme_init_script(resolved, pref))
}

struct LocaleEntry {
    code: String,
    fallback_chain: Vec<String>,
}

struct LocaleManifest {
    default_locale: String,
    locales: Vec<LocaleEntry>,
}

struct LocaleBundle {
    chain: Vec<String>,
    dicts: HashMap<String, serde_json::Value>,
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
        locales.push(LocaleEntry {
            code,
            fallback_chain,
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
    Some(LocaleBundle { chain, dicts })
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

pub(crate) fn resolved_shell_title(app: &AppHandle) -> String {
    let saved_locale = read_saved_locale(app);
    load_shell_title(
        locales_dir_for(app).as_deref(),
        saved_locale.as_deref(),
        &system_locale_candidates(),
    )
}

/// Shows the existing React main window, or creates it with localized title and saved theme.
/// Call on the UI thread.
pub(crate) fn present_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        return;
    }
    let builder = tauri::WebviewWindowBuilder::new(
        app,
        MAIN_WINDOW_LABEL,
        tauri::WebviewUrl::App("index.html".into()),
    )
    .title(resolved_shell_title(app))
    .inner_size(1180.0, 780.0)
    .min_inner_size(760.0, 520.0)
    .resizable(true)
    .decorations(false)
    .shadow(true)
    .visible(true)
    .focused(true)
    .center();
    let builder = apply_initial_theme(app, builder);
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
    match builder.build() {
        Ok(window) => {
            // EXP-06a: volume removal signal (WM_DEVICECHANGE on Windows).
            #[cfg(windows)]
            if let Ok(hwnd) = window.hwnd() {
                crate::locations::install_volume_change_hook(hwnd.0 as isize);
            }
            #[cfg(not(windows))]
            let _ = window;
        }
        Err(_) => {
            eprintln!("omniview: main_window_unavailable");
        }
    }
}

pub(crate) fn schedule_main_window(app: &AppHandle) {
    let app = app.clone();
    let posted = app.clone();
    if posted
        .run_on_main_thread(move || present_main_window(&app))
        .is_err()
    {
        eprintln!("omniview: main_window_unavailable");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest() -> LocaleManifest {
        parse_manifest(&serde_json::json!({
            "default_locale": "en",
            "locales": [
                {"code": "zh-CN", "fallback_chain": ["en"]},
                {"code": "zh-TW", "fallback_chain": ["zh-CN", "en"]},
                {"code": "en", "fallback_chain": []},
                {"code": "de", "fallback_chain": ["en"]},
            ]
        }))
        .expect("manifest")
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
    fn shell_title_resolves_without_loading_other_keys() {
        let dir = find_locales_dir(None, None).expect("repo locales");
        assert_ne!(load_shell_title(Some(&dir), Some("zh-CN"), &[]), KEY_TITLE);
        assert_eq!(load_shell_title(None, None, &[]), KEY_TITLE);
    }

    #[test]
    fn initial_theme_resolves_saved_and_system_preferences() {
        assert_eq!(
            resolve_initial_theme(Some("light"), true),
            (InitialTheme::Light, "light")
        );
        assert_eq!(
            resolve_initial_theme(Some("paper"), false),
            (InitialTheme::Paper, "paper")
        );
        assert_eq!(
            resolve_initial_theme(Some("sepia"), false),
            (InitialTheme::Sepia, "sepia")
        );
        assert_eq!(
            resolve_initial_theme(Some("dark"), false),
            (InitialTheme::Dark, "dark")
        );
        assert_eq!(
            resolve_initial_theme(Some("system"), true),
            (InitialTheme::Dark, "system")
        );
        assert_eq!(
            resolve_initial_theme(Some("system"), false),
            (InitialTheme::Light, "system")
        );
        assert_eq!(
            resolve_initial_theme(Some("unknown"), true),
            (InitialTheme::Light, "light")
        );
        assert_eq!(
            resolve_initial_theme(None, true),
            (InitialTheme::Light, "light")
        );

        assert_eq!(
            InitialTheme::Light.tauri_color(),
            tauri::window::Color(0xff, 0xff, 0xff, 0xff)
        );
        assert_eq!(
            InitialTheme::Paper.tauri_color(),
            tauri::window::Color(0xfa, 0xf7, 0xf0, 0xff)
        );
        assert_eq!(
            InitialTheme::Sepia.tauri_color(),
            tauri::window::Color(0xf3, 0xe8, 0xd2, 0xff)
        );
        assert_eq!(
            InitialTheme::Dark.tauri_color(),
            tauri::window::Color(0x11, 0x12, 0x15, 0xff)
        );

        let script = theme_init_script(InitialTheme::Dark, "system");
        assert!(script.contains("window.__OV_INITIAL_THEME__=\"dark\""));
        assert!(script.contains("window.__OV_INITIAL_THEME_PREF__=\"system\""));
        assert!(script.contains("setAttribute('data-theme',t)"));
    }
}
