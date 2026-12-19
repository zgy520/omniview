//! Explorer spacebar quick-preview guard and opt-in lifecycle controller (ADR-017).
//!
//! Default is strictly OFF. When disabled, zero hooks or background threads stay resident.
//! Core guard predicates are pure Rust so every safety invariant is unit-testable on any host.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

pub const EXPLORER_PREVIEW_PREF_KEY: &str = "explorer_space_preview_enabled";

// Pure guard constants/helpers tested in unit tests; awaiting Win32 Shell COM hook wiring (ADR-017).
#[cfg_attr(not(test), allow(dead_code))]
const EXPLORER_WINDOW_CLASSES: &[&str] = &["CabinetWClass", "ExploreWClass", "Progman", "WorkerW"];

#[cfg_attr(not(test), allow(dead_code))]
const BLOCKED_FOCUS_CLASSES: &[&str] = &[
    "Edit",
    "ComboBox",
    "ComboBoxEx32",
    "RichEdit",
    "RichEdit20W",
    "RichEdit50W",
    "SearchEditBox",
    "Address Band Root",
    "Breadcrumb Parent",
    "ToolbarWindow32",
];

#[cfg_attr(not(test), allow(dead_code))]
const SUPPORTED_EXTENSIONS: &[&str] = &[
    "txt", "md", "markdown", "log", "json", "jsonl", "jsonc", "csv", "tsv", "xml", "yaml", "yml",
    "toml", "ini", "cfg", "rs", "ts", "tsx", "js", "jsx", "py", "go", "java", "c", "cpp", "h",
    "css", "html", "sql", "sh", "ps1", "png", "jpg", "jpeg", "webp", "bmp", "gif", "ico", "svg",
    "tif", "tiff", "pdf", "epub", "docx", "xlsx", "xls", "ods", "pptx",
];

#[cfg_attr(not(test), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExplorerKeyContext<'a> {
    pub enabled: bool,
    pub is_space_key: bool,
    pub is_repeat: bool,
    pub ctrl: bool,
    pub alt: bool,
    pub win: bool,
    pub foreground_class: &'a str,
    pub focus_class: &'a str,
    pub selected_extensions: &'a [&'a str],
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn is_explorer_class(class_name: &str) -> bool {
    let trimmed = class_name.trim();
    EXPLORER_WINDOW_CLASSES
        .iter()
        .any(|cls| cls.eq_ignore_ascii_case(trimmed))
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn is_editable_focus_class(class_name: &str) -> bool {
    let trimmed = class_name.trim();
    if trimmed.is_empty() {
        return false;
    }
    BLOCKED_FOCUS_CLASSES
        .iter()
        .any(|cls| cls.eq_ignore_ascii_case(trimmed))
        || trimmed.to_ascii_lowercase().contains("edit")
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn is_supported_preview_extension(ext: &str) -> bool {
    let clean = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    SUPPORTED_EXTENSIONS.contains(&clean.as_str())
}

/// Evaluates all ADR-017 trigger guards before ever intercepting `Space`.
#[cfg_attr(not(test), allow(dead_code))]
pub fn should_trigger_explorer_space(ctx: &ExplorerKeyContext<'_>) -> bool {
    if !ctx.enabled || !ctx.is_space_key || ctx.is_repeat || ctx.ctrl || ctx.alt || ctx.win {
        return false;
    }
    if !is_explorer_class(ctx.foreground_class) {
        return false;
    }
    if is_editable_focus_class(ctx.focus_class) {
        return false;
    }
    if ctx.selected_extensions.len() != 1 {
        return false;
    }
    is_supported_preview_extension(ctx.selected_extensions[0])
}

/// Opt-in lifecycle holder for Explorer spacebar quick preview.
/// Defaults to disabled (`false`) so cold start and idle RSS incur zero overhead.
#[derive(Debug, Clone)]
pub struct ExplorerPreviewManager {
    enabled: Arc<AtomicBool>,
}

impl Default for ExplorerPreviewManager {
    fn default() -> Self {
        Self::new()
    }
}

impl ExplorerPreviewManager {
    pub fn new() -> Self {
        Self {
            enabled: Arc::new(AtomicBool::new(false)),
        }
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::SeqCst)
    }

    pub fn set_enabled(&self, enabled: bool) {
        self.enabled.store(enabled, Ordering::SeqCst);
    }

    pub fn shutdown(&self) {
        self.enabled.store(false, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_ctx<'a>(exts: &'a [&'a str]) -> ExplorerKeyContext<'a> {
        ExplorerKeyContext {
            enabled: true,
            is_space_key: true,
            is_repeat: false,
            ctrl: false,
            alt: false,
            win: false,
            foreground_class: "CabinetWClass",
            focus_class: "DirectUIHWND",
            selected_extensions: exts,
        }
    }

    #[test]
    fn allows_only_clean_single_supported_explorer_selection() {
        assert!(should_trigger_explorer_space(&valid_ctx(&["pdf"])));
        assert!(should_trigger_explorer_space(&valid_ctx(&[".JPG"])));
        assert!(should_trigger_explorer_space(&valid_ctx(&["md"])));

        // Disabled by default blocks trigger.
        let mut disabled = valid_ctx(&["pdf"]);
        disabled.enabled = false;
        assert!(!should_trigger_explorer_space(&disabled));

        // Rename / address bar / search input boxes never trigger.
        for focus in [
            "Edit",
            "ComboBox",
            "SearchEditBox",
            "RichEdit20W",
            "ToolbarWindow32",
        ] {
            let mut c = valid_ctx(&["pdf"]);
            c.focus_class = focus;
            assert!(
                !should_trigger_explorer_space(&c),
                "must block focus {focus}"
            );
        }

        // Non-Explorer windows never trigger.
        let mut chrome = valid_ctx(&["pdf"]);
        chrome.foreground_class = "Chrome_WidgetWin_1";
        assert!(!should_trigger_explorer_space(&chrome));

        // Modifiers, repeats, multi-select, and unsupported formats never trigger.
        let mut ctrl = valid_ctx(&["pdf"]);
        ctrl.ctrl = true;
        assert!(!should_trigger_explorer_space(&ctrl));

        let mut rep = valid_ctx(&["pdf"]);
        rep.is_repeat = true;
        assert!(!should_trigger_explorer_space(&rep));

        assert!(!should_trigger_explorer_space(&valid_ctx(&[])));
        assert!(!should_trigger_explorer_space(&valid_ctx(&["pdf", "txt"])));
        assert!(!should_trigger_explorer_space(&valid_ctx(&["exe"])));
    }

    #[test]
    fn manager_defaults_off_and_shuts_down_cleanly() {
        let mgr = ExplorerPreviewManager::new();
        assert!(!mgr.is_enabled());
        mgr.set_enabled(true);
        assert!(mgr.is_enabled());
        mgr.shutdown();
        assert!(!mgr.is_enabled());
    }
}
