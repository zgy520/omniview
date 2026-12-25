use omniview_core::{
    new_device_id, AppError, EngineEvent, EventSink, FormFactor, ObjectIdentity, PlatformHost,
    PlatformKind, PluginPolicy, ResourceUri, TextCollator, TrashOutcome, VfsProvider,
};
use omniview_vfs::{local_fs::win_file_object_identity, uri_from_local_path, uri_to_local_path};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};

pub struct WindowsDesktopHost {
    data_dir: PathBuf,
    cache_dir: PathBuf,
    plugin_dir: PathBuf,
    log_dir: PathBuf,
    bundled_resource_dir: Option<PathBuf>,
    device_id: String,
    device_id_kept: bool,
    secure_store_path: PathBuf,
    secure_mem: Mutex<HashMap<String, String>>,
}

impl WindowsDesktopHost {
    pub fn from_app(app: &AppHandle) -> Result<Self, AppError> {
        let base_local = app
            .path()
            .app_local_data_dir()
            .map_err(|e| AppError::internal(format!("resolve local data dir: {e}")))?;
        let data_dir = base_local.join("data");
        let cache_dir = base_local.join("cache");
        let plugin_dir = base_local.join("plugins");
        let log_dir = base_local.join("logs");

        for dir in [&data_dir, &cache_dir, &plugin_dir, &log_dir] {
            fs::create_dir_all(dir)
                .map_err(|e| AppError::internal(format!("create app dir: {e}")))?;
        }

        // One-time non-destructive migration from pre-release `com.omniview.app` identifier
        // so existing SQLite bookmarks, recent files, preferences, and device.id are preserved.
        migrate_legacy_data_dir(&base_local, &data_dir);

        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Ok(res_dir) = app.path().resource_dir() {
            candidates.push(res_dir);
        }
        if let Ok(exe_path) = std::env::current_exe() {
            if let Some(exe_dir) = exe_path.parent() {
                candidates.push(exe_dir.to_path_buf());
            }
        }
        candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources"));

        let dll_name = if cfg!(target_os = "windows") {
            "pdfium.dll"
        } else if cfg!(target_os = "macos") {
            "libpdfium.dylib"
        } else {
            "libpdfium.so"
        };
        let bundled_resource_dir = candidates
            .iter()
            .find(|dir| {
                dir.join(dll_name).is_file() || dir.join("resources").join(dll_name).is_file()
            })
            .cloned()
            .or_else(|| candidates.into_iter().next());

        let (device_id, device_id_kept) = load_device_id(&data_dir.join("device.id"));

        let secure_store_path = data_dir.join("secure_store.dpapi");
        let legacy_plaintext_path = data_dir.join("secure_store.json");
        let initial_store =
            crate::dpapi::load_or_migrate_secure_store(&secure_store_path, &legacy_plaintext_path);

        Ok(Self {
            data_dir,
            cache_dir,
            plugin_dir,
            log_dir,
            bundled_resource_dir,
            device_id,
            device_id_kept,
            secure_store_path,
            secure_mem: Mutex::new(initial_store),
        })
    }

    /// False when this run uses a stand-in identity: the user's own settings,
    /// including "do not record", are stored under an id that could not be read.
    pub fn device_id_kept(&self) -> bool {
        self.device_id_kept
    }
}

/// The saved id, or a new one that was saved. An existing file that cannot be
/// read is left alone; replacing it would orphan this device's settings for good.
fn load_device_id(path: &std::path::Path) -> (String, bool) {
    for attempt in 0..4 {
        match fs::read_to_string(path) {
            Ok(id) if !id.trim().is_empty() => return (id.trim().to_string(), true),
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                // Backup and antivirus tools hold small files for a moment.
                if attempt < 3 {
                    std::thread::sleep(std::time::Duration::from_millis(40));
                }
            }
            _ => {
                let id = new_device_id();
                let kept = fs::write(path, &id).is_ok();
                return (id, kept);
            }
        }
    }
    (new_device_id(), false)
}

impl PlatformHost for WindowsDesktopHost {
    fn platform_kind(&self) -> PlatformKind {
        #[cfg(target_os = "windows")]
        {
            PlatformKind::Windows
        }
        #[cfg(target_os = "macos")]
        {
            PlatformKind::MacOs
        }
        #[cfg(target_os = "linux")]
        {
            PlatformKind::Linux
        }
    }

    fn form_factor(&self) -> FormFactor {
        FormFactor::Desktop
    }

    fn plugin_policy(&self) -> PluginPolicy {
        PluginPolicy::DynamicDownload
    }

    fn device_id(&self) -> &str {
        &self.device_id
    }

    fn app_data_dir_uri(&self) -> Result<ResourceUri, AppError> {
        uri_from_local_path(&self.data_dir)
    }

    fn cache_dir_uri(&self) -> Result<ResourceUri, AppError> {
        uri_from_local_path(&self.cache_dir)
    }

    fn plugin_dir_uri(&self) -> Result<ResourceUri, AppError> {
        uri_from_local_path(&self.plugin_dir)
    }

    fn log_dir_uri(&self) -> Result<ResourceUri, AppError> {
        uri_from_local_path(&self.log_dir)
    }

    fn system_locale(&self) -> Option<String> {
        None
    }

    fn text_collator(&self, locale: &str) -> Option<std::sync::Arc<dyn TextCollator>> {
        crate::collation::platform_collator(locale)
    }

    fn file_object_identity(&self, file: &std::fs::File) -> Option<ObjectIdentity> {
        win_file_object_identity(file)
    }

    fn known_locations(&self) -> Vec<omniview_core::KnownLocation> {
        crate::locations::known_locations()
    }

    fn volumes(&self) -> Vec<omniview_core::VolumeInfo> {
        crate::locations::volumes()
    }

    fn is_remote_location(&self, uri: &ResourceUri) -> bool {
        uri_to_local_path(uri).is_ok_and(|path| crate::locations::is_on_network(&path))
    }

    fn volume_change_generation(&self) -> u64 {
        crate::locations::volume_change_generation()
    }

    fn trash_delete(&self, uris: &[ResourceUri]) -> Result<TrashOutcome, AppError> {
        let mut paths = Vec::with_capacity(uris.len());
        for uri in uris {
            match uri_to_local_path(uri) {
                Ok(path) => paths.push(path),
                Err(_) => return Ok(TrashOutcome::Unsupported),
            }
        }
        crate::trash::trash_local_paths(&paths)
    }

    fn secure_store_get(&self, key: &str) -> Result<Option<String>, AppError> {
        let guard = self.secure_mem.lock().unwrap_or_else(|p| p.into_inner());
        Ok(guard.get(key).cloned())
    }

    fn secure_store_set(&self, key: &str, value: &str) -> Result<(), AppError> {
        let mut guard = self.secure_mem.lock().unwrap_or_else(|p| p.into_inner());
        let mut staged = guard.clone();
        if value.is_empty() {
            staged.remove(key);
        } else {
            staged.insert(key.to_string(), value.to_string());
        }
        crate::dpapi::save_secure_store(&self.secure_store_path, &staged)?;
        *guard = staged;
        Ok(())
    }

    fn register_platform_vfs_providers(&self) -> Vec<Box<dyn VfsProvider>> {
        Vec::new()
    }

    fn bundled_resource_dir_uri(&self) -> Result<Option<ResourceUri>, AppError> {
        match &self.bundled_resource_dir {
            Some(dir) => Ok(Some(uri_from_local_path(dir)?)),
            None => Ok(None),
        }
    }

    fn download_file(
        &self,
        url: &str,
        dest_path: &std::path::Path,
        on_progress: &dyn Fn(u64, Option<u64>),
    ) -> Result<(), AppError> {
        if let Some(parent) = dest_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        // Windows ships curl.exe in System32; macOS/Linux provide `curl`.
        #[cfg(target_os = "windows")]
        let mut cmd = std::process::Command::new("curl.exe");
        #[cfg(not(target_os = "windows"))]
        let mut cmd = std::process::Command::new("curl");
        cmd.args(["-fL", "--silent", "--show-error", "--output"])
            .arg(dest_path)
            .arg(url);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| AppError::internal(format!("spawn download: {e}")))?;

        loop {
            if let Ok(meta) = fs::metadata(dest_path) {
                on_progress(meta.len(), None);
            }
            match child.try_wait() {
                Ok(Some(status)) => {
                    if status.success() {
                        let final_len = fs::metadata(dest_path).map(|m| m.len()).unwrap_or(0);
                        on_progress(final_len, Some(final_len));
                        return Ok(());
                    }
                    return Err(AppError::internal(format!(
                        "plugin download failed with status {status}"
                    )));
                }
                Ok(None) => std::thread::sleep(std::time::Duration::from_millis(120)),
                Err(e) => return Err(AppError::internal(format!("wait download: {e}"))),
            }
        }
    }
}

pub struct TauriEventSink {
    app: AppHandle,
}

impl TauriEventSink {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl EventSink for TauriEventSink {
    fn emit(&self, event: EngineEvent) {
        let _ = self.app.emit(crate::state::EVENT_ENGINE_EVENT, event);
    }
}

/// Non-destructively copies existing data files from the legacy `com.omniview.app` directory
/// into the new `com.omniview.desktop` data directory on first launch when the new data folder
/// is still empty.
fn migrate_legacy_data_dir(base_local: &std::path::Path, new_data_dir: &std::path::Path) {
    let has_existing_data = fs::read_dir(new_data_dir)
        .ok()
        .and_then(|mut it| it.next())
        .is_some();
    if has_existing_data {
        return;
    }
    let Some(parent) = base_local.parent() else {
        return;
    };
    let legacy_data = parent.join("com.omniview.app").join("data");
    if legacy_data == new_data_dir || !legacy_data.is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(&legacy_data) else {
        return;
    };
    for entry in entries.flatten() {
        let src = entry.path();
        if src.is_file() {
            let dst = new_data_dir.join(entry.file_name());
            if !dst.exists() {
                let _ = fs::copy(&src, &dst);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrates_legacy_data_files_only_when_new_data_dir_is_empty() {
        let root = std::env::temp_dir().join(format!("omniview_legacy_mig_{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let legacy_data = root.join("com.omniview.app").join("data");
        let new_base = root.join("com.omniview.desktop");
        let new_data = new_base.join("data");
        fs::create_dir_all(&legacy_data).unwrap();
        fs::create_dir_all(&new_data).unwrap();
        fs::write(legacy_data.join("device.id"), "dev-legacy-1").unwrap();
        fs::write(legacy_data.join("omniview.sqlite"), "sqlite-bytes").unwrap();

        migrate_legacy_data_dir(&new_base, &new_data);
        assert_eq!(
            fs::read_to_string(new_data.join("device.id")).unwrap(),
            "dev-legacy-1"
        );
        assert_eq!(
            fs::read_to_string(new_data.join("omniview.sqlite")).unwrap(),
            "sqlite-bytes"
        );

        // Second run must not overwrite newer data
        fs::write(new_data.join("device.id"), "dev-new-2").unwrap();
        migrate_legacy_data_dir(&new_base, &new_data);
        assert_eq!(
            fs::read_to_string(new_data.join("device.id")).unwrap(),
            "dev-new-2"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn device_id_is_created_once_and_never_replaces_an_unreadable_one() {
        let root = std::env::temp_dir().join(format!("omniview_device_id_{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let path = root.join("device.id");

        let (first, kept) = load_device_id(&path);
        assert!(kept);
        assert_eq!(load_device_id(&path), (first.clone(), true));
        fs::write(&path, " \n").unwrap();
        let (renewed, kept) = load_device_id(&path);
        assert!(kept && renewed != first);

        // Unreadable content stands in for a locked or denied file.
        fs::write(&path, [0xff, 0xfe, 0x00]).unwrap();
        let (stand_in, kept) = load_device_id(&path);
        assert!(!kept && !stand_in.is_empty());
        assert_eq!(fs::read(&path).unwrap(), [0xff, 0xfe, 0x00]);

        // A new id that cannot be saved would differ on every start.
        assert!(!load_device_id(&root.join("missing").join("device.id")).1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn secure_store_set_does_not_mutate_memory_when_save_fails() {
        let root = std::env::temp_dir().join(format!(
            "omniview_secure_store_atomic_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        // A directory at the store file path forces save_secure_store to fail.
        let bad_store_path = root.join("store_is_a_dir");
        fs::create_dir_all(&bad_store_path).unwrap();
        let mut initial = HashMap::new();
        initial.insert("k".to_string(), "old".to_string());
        let host = WindowsDesktopHost {
            data_dir: root.clone(),
            cache_dir: root.clone(),
            plugin_dir: root.clone(),
            log_dir: root.clone(),
            bundled_resource_dir: None,
            device_id: "dev-test".to_string(),
            device_id_kept: true,
            secure_store_path: bad_store_path,
            secure_mem: Mutex::new(initial),
        };
        assert!(host.secure_store_set("k", "new").is_err());
        assert_eq!(host.secure_store_get("k").unwrap().as_deref(), Some("old"));
        assert!(host.secure_store_set("k", "").is_err());
        assert_eq!(host.secure_store_get("k").unwrap().as_deref(), Some("old"));
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(windows)]
    #[test]
    fn win_file_object_identity_detects_rename_replacement() {
        let root = std::env::temp_dir().join(format!("omniview_file_id_{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let path_a = root.join("target.txt");
        let path_b = root.join("replacement.txt");
        fs::write(&path_a, b"same-bytes").unwrap();
        let id_before = {
            let file = fs::File::open(&path_a).unwrap();
            win_file_object_identity(&file).expect("win32 object identity")
        };
        let id_same = {
            let file = fs::File::open(&path_a).unwrap();
            win_file_object_identity(&file).expect("win32 object identity")
        };
        assert_eq!(id_before.same_object(&id_same), Some(true));

        fs::write(&path_b, b"same-bytes").unwrap();
        fs::rename(&path_b, &path_a).unwrap();
        let id_after = {
            let file = fs::File::open(&path_a).unwrap();
            win_file_object_identity(&file).expect("win32 object identity")
        };
        assert_eq!(id_before.same_object(&id_after), Some(false));
        let _ = fs::remove_dir_all(&root);
    }
}
