use crate::collation::TextCollator;
use crate::document::VfsProvider;
use crate::error::AppError;
use crate::resource_status::ObjectIdentity;
use crate::uri::ResourceUri;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlatformKind {
    Windows,
    MacOs,
    Linux,
    Android,
    Ios,
    IpadOs,
    Other(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FormFactor {
    Desktop,
    Tablet,
    Phone,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum PluginPolicy {
    DynamicDownload,
    StaticBundled,
    HostNativeBridge,
}

/// OS capabilities injected into the headless engine by each native/desktop shell.
pub trait PlatformHost: Send + Sync {
    fn platform_kind(&self) -> PlatformKind;
    fn form_factor(&self) -> FormFactor;
    fn plugin_policy(&self) -> PluginPolicy;
    fn device_id(&self) -> &str;
    fn app_data_dir_uri(&self) -> Result<ResourceUri, AppError>;
    fn cache_dir_uri(&self) -> Result<ResourceUri, AppError>;
    fn plugin_dir_uri(&self) -> Result<ResourceUri, AppError>;
    fn log_dir_uri(&self) -> Result<ResourceUri, AppError>;
    fn system_locale(&self) -> Option<String>;
    fn secure_store_get(&self, key: &str) -> Result<Option<String>, AppError>;
    fn secure_store_set(&self, key: &str, value: &str) -> Result<(), AppError>;
    fn register_platform_vfs_providers(&self) -> Vec<Box<dyn VfsProvider>>;

    /// Optional read-only directory where OS-bundled binary assets (e.g. `pdfium.dll`) reside.
    fn bundled_resource_dir_uri(&self) -> Result<Option<ResourceUri>, AppError> {
        Ok(None)
    }

    /// Optional OS-level HTTPS/file download hook for on-demand plugins (desktop dynamic download).
    fn download_file(
        &self,
        _url: &str,
        _dest_path: &std::path::Path,
        _on_progress: &dyn Fn(u64, Option<u64>),
    ) -> Result<(), AppError> {
        Err(AppError::unsupported_scheme("https"))
    }

    /// Collation of the platform for `locale` (a BCP 47 tag such as `zh-CN`): the order a reader
    /// of that language expects, with letter case and character width ignored and digit runs
    /// compared by value. `None` when the platform has no collation for that locale; callers
    /// then use the built-in fallback through [`CollationService`](crate::CollationService).
    fn text_collator(&self, _locale: &str) -> Option<Arc<dyn TextCollator>> {
        None
    }

    /// Optional platform probe returning a comparable [`ObjectIdentity`] for an already-opened
    /// local file object (for example Windows volume serial + file index via handle).
    fn file_object_identity(&self, _file: &std::fs::File) -> Option<ObjectIdentity> {
        None
    }

    /// Optional known locations (home, desktop, downloads, ...) as canonical
    /// directory URIs (EXP-01). Only locations that exist are returned; the
    /// shell resolves them at the native boundary so no bare path crosses.
    fn known_locations(&self) -> Vec<KnownLocation> {
        Vec::new()
    }

    /// Optional mounted volumes as canonical directory URIs (EXP-01).
    fn volumes(&self) -> Vec<VolumeInfo> {
        Vec::new()
    }

    /// Whether `uri` is served over a network, where a lost connection can stall
    /// a read for a long time (EXP-65). Must answer without touching the location.
    fn is_remote_location(&self, _uri: &ResourceUri) -> bool {
        false
    }

    /// Monotonic generation bumped when volumes are added/removed
    /// (EXP-06a authorization signal; Windows `WM_DEVICECHANGE`).
    /// Hosts without a signal return 0 and callers revalidate on
    /// focus/refresh instead.
    fn volume_change_generation(&self) -> u64 {
        0
    }

    /// Optional platform Recycle Bin / Trash move for local resources (ADR-023).
    /// Hosts without native trash support return `Ok(TrashOutcome::Unsupported)`.
    fn trash_delete(&self, _uris: &[ResourceUri]) -> Result<TrashOutcome, AppError> {
        Ok(TrashOutcome::Unsupported)
    }
}

/// Result of asking the platform host to move items into the OS Recycle Bin / Trash.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TrashOutcome {
    Trashed,
    Unsupported,
    PartiallyTrashed { trashed: usize, failed: usize },
}

/// Kind of a known location; the label is rendered from the locale
/// dictionary by kind, never from a host-supplied natural-language string.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum KnownLocationKind {
    Home,
    Desktop,
    Documents,
    Downloads,
    Pictures,
    Music,
    Videos,
    ThisPc,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct KnownLocation {
    pub kind: KnownLocationKind,
    pub uri: String,
}

/// One mounted volume. `label` is the volume's own name (user data, like a
/// file name), not UI copy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct VolumeInfo {
    pub uri: String,
    pub label: Option<String>,
    pub total_bytes: Option<u64>,
    pub free_bytes: Option<u64>,
}

/// Platform-neutral pixel buffer rendered by headless viewers for native/web shells.
#[derive(Debug, Clone)]
pub struct RenderPixelBuffer {
    pub width: u32,
    pub height: u32,
    pub bytes_rgba8: Vec<u8>,
}

/// Generates a random UUID v4 identifier for first-run device registration.
pub fn new_device_id() -> String {
    uuid::Uuid::new_v4().to_string()
}
