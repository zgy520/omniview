//! Unified main window creation with data-driven localized title and zero-flash initial theme.
//!
//! `tauri.conf.json` leaves `app.windows` empty so `setup` can initialize `AppState` and read the
//! saved `locale` and `theme` preferences before constructing the single frameless React WebView
//! window.

use crate::state::{AppState, MAIN_WINDOW_LABEL};
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

const KEY_TITLE: &str = "app.name";

#[derive(Clone, Copy, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WindowKind {
    Main,
    Detached,
    SnapshotOverlay,
}

#[cfg(windows)]
fn browser_args(extra: Option<&str>) -> Option<String> {
    // A custom argument string replaces WRY's defaults. Leave WRY entirely in
    // control when there is no override, including on ordinary Release launches.
    let extra = extra?.trim();
    (!extra.is_empty())
        .then(|| format!("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection {extra}"))
}

/// WebViews sharing a WebView2 profile must agree on their environment options.
/// Keep this independent of document appearance: the overlay must stay transparent.
pub(crate) fn build_window(
    builder: tauri::WebviewWindowBuilder<'_, tauri::Wry, AppHandle>,
    kind: WindowKind,
) -> tauri::Result<tauri::WebviewWindow> {
    #[cfg(windows)]
    let builder = {
        static ARGS: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
        let args = ARGS.get_or_init(|| {
            let extra = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").ok();
            browser_args(extra.as_deref())
        });
        match args {
            Some(args) => builder.additional_browser_args(args),
            None => builder,
        }
    };
    builder.build().inspect_err(|error| {
        let _ = writeln!(std::io::stderr(), "{}", build_failure(kind, error));
    })
}

// Tauri wraps WRY in an opaque runtime error. The current Windows wrapper prints
// `code: HRESULT(0x........)`; never forward the surrounding native error text.
fn webview_hresult(message: &str) -> Option<u32> {
    let (_, value) = message.split_once("code: HRESULT(0x")?;
    let (hex, _) = value.split_once(')')?;
    if hex.len() != 8 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    u32::from_str_radix(hex, 16).ok()
}

fn build_failure(kind: WindowKind, error: &tauri::Error) -> serde_json::Value {
    let (code, hresult) = match error {
        tauri::Error::Runtime(runtime) => ("runtime", webview_hresult(&runtime.to_string())),
        tauri::Error::WindowLabelAlreadyExists(_) | tauri::Error::WebviewLabelAlreadyExists(_) => {
            ("duplicate_label", None)
        }
        tauri::Error::InvalidWebviewUrl(_) | tauri::Error::InvalidUrl(_) => ("invalid_url", None),
        tauri::Error::Io(_) => ("io", None),
        _ => ("other", None),
    };
    serde_json::json!({"omniview_window_build_failed": {
        "kind": kind, "code": code, "hresult": hresult.map(|n| format!("0x{n:08X}")),
    }})
}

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

fn appearance_script(resolved: InitialTheme, pref: Option<&str>, locale: Option<&str>) -> String {
    let theme = resolved.as_str();
    let pref = serde_json::json!(pref);
    let locale = serde_json::json!(locale);
    format!(
        "window.__OV_INITIAL_LOCALE__={locale};window.__OV_INITIAL_THEME__={theme:?};window.__OV_INITIAL_THEME_PREF__={pref};(function(){{var t={theme:?};var apply=function(){{if(document.documentElement)document.documentElement.setAttribute('data-theme',t);}};if(document.documentElement)apply();else document.addEventListener('DOMContentLoaded',apply,{{once:true}});}})();"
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

/// Both window kinds take one snapshot. A failed read leaves the frontend free to retry via IPC.
pub(crate) fn apply_initial_appearance<'a>(
    app: &AppHandle,
    builder: tauri::WebviewWindowBuilder<'a, tauri::Wry, AppHandle>,
) -> tauri::WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    let state = app.try_state::<AppState>();
    // A missing preference (JSON null) is distinct from a failed query (None).
    let read = |key| {
        let value = state.as_ref()?.engine.prefs_get(key).ok()?;
        Some(value.unwrap_or_default())
    };
    let theme = read("theme");
    let saved = theme.as_ref().and_then(|v| v.as_str());
    let system_dark = saved.map(str::trim) == Some("system") && system_prefers_dark();
    let (resolved, pref) = resolve_initial_theme(saved, system_dark);
    let locale = read("locale");
    let saved_locale = locale.as_ref().and_then(|v| v.as_str());
    let system = system_locale_candidates();
    let (title, code) = shell_labels(locales_dir_for(app).as_deref(), saved_locale, &system);
    // Platforms without a native language probe still use navigator.languages if unset.
    let initial_locale = code
        .as_deref()
        .filter(|_| locale.is_some() && (saved_locale.is_some() || !system.is_empty()));
    #[cfg(windows)]
    let builder = {
        #[link(name = "user32")]
        extern "system" {
            fn GetDoubleClickTime() -> u32;
        }
        // SAFETY: this read-only system setting takes no arguments or pointers.
        let interval = unsafe { GetDoubleClickTime() };
        builder.initialization_script(format!("window.__OV_DOUBLE_CLICK_MS__={interval};"))
    };
    builder
        .title(title)
        .background_color(resolved.tauri_color())
        .initialization_script(appearance_script(
            resolved,
            theme.map(|_| pref),
            initial_locale,
        ))
}

struct LocaleEntry {
    code: String,
    fallback_chain: Vec<String>,
}

struct LocaleManifest {
    default_locale: String,
    locales: Vec<LocaleEntry>,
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

fn load_manifest(dir: &Path) -> Option<LocaleManifest> {
    let text = std::fs::read_to_string(dir.join("manifest.json")).ok()?;
    let value = serde_json::from_str::<serde_json::Value>(&text).ok()?;
    parse_manifest(&value)
}

fn load_title(dir: &Path, code: &str) -> Option<String> {
    #[derive(serde::Deserialize)]
    struct Dictionary {
        app: AppLabels,
    }
    #[derive(serde::Deserialize)]
    struct AppLabels {
        name: String,
    }
    let raw = std::fs::read(dir.join(code).join("common.json")).ok()?;
    let title = serde_json::from_slice::<Dictionary>(&raw).ok()?.app.name;
    (!title.is_empty()).then_some(title)
}

fn shell_labels(
    dir: Option<&Path>,
    saved: Option<&str>,
    system: &[String],
) -> (String, Option<String>) {
    let Some((dir, manifest)) = dir.and_then(|dir| Some((dir, load_manifest(dir)?))) else {
        return (KEY_TITLE.to_string(), None);
    };
    let code = choose_locale(&manifest, saved, system);
    let title = chain_for(&manifest, &code)
        .iter()
        .find_map(|candidate| load_title(dir, candidate))
        .unwrap_or_else(|| KEY_TITLE.to_string());
    (title, Some(code))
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
    .inner_size(1180.0, 780.0)
    .min_inner_size(760.0, 520.0)
    .resizable(true)
    .decorations(false)
    .shadow(true)
    .visible(true)
    .focused(true)
    .center();
    let builder = apply_initial_appearance(app, builder);
    crate::boot_trace::mark("window_prepare");
    let Ok(window) = build_window(builder, WindowKind::Main) else {
        return;
    };
    crate::boot_trace::mark("window_and_webview");
    // EXP-06a: volume removal signal (WM_DEVICECHANGE on Windows).
    #[cfg(windows)]
    if let Ok(hwnd) = window.hwnd() {
        crate::locations::install_volume_change_hook(hwnd.0 as isize);
    }
    #[cfg(not(windows))]
    let _ = window;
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

    #[cfg(windows)]
    #[test]
    fn browser_override_preserves_defaults_and_quoted_values() {
        assert_eq!(browser_args(None), None);
        assert_eq!(browser_args(Some(" \t\n")), None);
        let extra = r#"--remote-debugging-port=19456 --lang="en US""#;
        let args = browser_args(Some(&format!("  {extra}  "))).unwrap();
        assert!(args.starts_with("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection "));
        assert_eq!(args.split_once(' ').unwrap().1, extra);
    }

    #[test]
    fn diagnostics_keep_only_fixed_categories_and_well_formed_codes() {
        let message = "WindowsError(Error { code: HRESULT(0x8007139F), message: private })";
        assert_eq!(webview_hresult(message), Some(0x8007139f));
        assert_eq!(webview_hresult("code: HRESULT(0x8007139Fsecret)"), None);
        assert_eq!(webview_hresult("code: HRESULT(0x1234)"), None);
        assert_eq!(webview_hresult("file:///private/0x8007139F"), None);
        let error = tauri::Error::WindowLabelAlreadyExists("private".into());
        let report = build_failure(WindowKind::Detached, &error);
        assert_eq!(
            report,
            serde_json::json!({"omniview_window_build_failed": {
                "kind": "detached", "code": "duplicate_label", "hresult": null
            }})
        );
    }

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
        let (title, locale) = shell_labels(Some(&dir), Some("zh-CN"), &["de".into()]);
        assert_ne!(title, KEY_TITLE);
        assert_eq!(locale.as_deref(), Some("zh-CN"));
        assert_eq!(shell_labels(None, None, &[]), (KEY_TITLE.into(), None));
    }

    #[test]
    fn fallback_title_does_not_change_the_preferred_language() {
        let dir = std::env::temp_dir().join(format!("ov-title-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        std::fs::create_dir(dir.join("base")).unwrap();
        std::fs::write(
            dir.join("manifest.json"),
            r#"{"default_locale":"base","locales":[{"code":"other"},{"code":"base"}]}"#,
        )
        .unwrap();
        std::fs::write(
            dir.join("base/common.json"),
            r#"{"app":{"name":"Fallback"}}"#,
        )
        .unwrap();
        let labels = shell_labels(Some(&dir), Some("other"), &[]);
        std::fs::remove_dir_all(dir).unwrap();
        assert_eq!(labels, ("Fallback".into(), Some("other".into())));
        let script = appearance_script(InitialTheme::Light, None, None);
        assert!(script.contains("__OV_INITIAL_THEME_PREF__=null"));
        assert!(script.contains("__OV_INITIAL_LOCALE__=null"));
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

        let script = appearance_script(InitialTheme::Dark, Some("system"), Some("de"));
        assert!(script.contains("window.__OV_INITIAL_LOCALE__=\"de\""));
        assert!(script.contains("window.__OV_INITIAL_THEME__=\"dark\""));
        assert!(script.contains("window.__OV_INITIAL_THEME_PREF__=\"system\""));
        assert!(script.contains("setAttribute('data-theme',t)"));
    }
}
