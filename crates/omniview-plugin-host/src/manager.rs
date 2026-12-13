use crate::descriptor::{
    builtin_pdfium_descriptor, current_platform_tag, pdfium_entry_filename, PluginDescriptor,
};
use crate::manifest::{PluginManifest, PluginStatus, CURRENT_ABI_VERSION, PDFIUM_PLUGIN_ID};
use crate::verify::{extract_entry_from_tgz, sha256_file, verify_plugin_dir};
use omniview_core::{
    AppError, EngineEvent, EventSink, PlatformHost, PluginHostPort, PluginPolicy, PluginResolver,
};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::RwLock;
use std::time::{SystemTime, UNIX_EPOCH};

static INSTALL_SEQUENCE: AtomicU64 = AtomicU64::new(0);

/// A failed download/extraction/verification must never replace a working plugin.
/// Staging is a sibling of plugin directories, so discovery cannot see it.
struct StagedInstall(PathBuf);

impl Drop for StagedInstall {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn safe_component(value: &str) -> bool {
    !value.is_empty()
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_'))
}

fn trusted_hash(desc: &PluginDescriptor) -> Result<&str, AppError> {
    let hash = desc.expected_sha256.as_deref().unwrap_or_default();
    if hash.len() != 64
        || !hash.bytes().all(|c| c.is_ascii_hexdigit())
        || !safe_component(&desc.id)
        || !safe_component(&desc.default_version)
        || !safe_component(&desc.entry_filename)
    {
        return Err(AppError::plugin_verification_failed(&desc.id));
    }
    Ok(hash)
}

fn verify_registered_plugin(
    dir: &Path,
    desc: &PluginDescriptor,
) -> Result<(PluginManifest, PathBuf), AppError> {
    let hash = trusted_hash(desc)?;
    let found = verify_plugin_dir(dir, &desc.id)?;
    let manifest = &found.0;
    if !manifest.sha256.eq_ignore_ascii_case(hash)
        || manifest.platform != PluginManager::platform_tag()
        || manifest.entry != desc.entry_filename
        || manifest.isolation_mode != desc.isolation_mode
    {
        return Err(AppError::plugin_verification_failed(&desc.id));
    }
    Ok(found)
}

pub struct PluginManager {
    plugin_root: PathBuf,
    bundled_dirs: Vec<PathBuf>,
    policy: PluginPolicy,
    descriptors: RwLock<HashMap<String, PluginDescriptor>>,
}

impl PluginManager {
    pub fn new(plugin_root: PathBuf, policy: PluginPolicy) -> Self {
        Self::with_bundled_dirs(plugin_root, Vec::new(), policy)
    }

    pub fn with_bundled_dirs(
        plugin_root: PathBuf,
        bundled_dirs: Vec<PathBuf>,
        policy: PluginPolicy,
    ) -> Self {
        let _ = fs::create_dir_all(&plugin_root);
        let mut descriptors = HashMap::new();
        let pdfium = builtin_pdfium_descriptor();
        descriptors.insert(pdfium.id.clone(), pdfium);
        Self {
            plugin_root,
            bundled_dirs,
            policy,
            descriptors: RwLock::new(descriptors),
        }
    }

    /// Registers or overrides a data-driven plugin descriptor without changing host or engine code.
    pub fn register_descriptor(&self, descriptor: PluginDescriptor) {
        let mut guard = self
            .descriptors
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.insert(descriptor.id.clone(), descriptor);
    }

    pub fn descriptor(&self, plugin_id: &str) -> Option<PluginDescriptor> {
        let guard = self
            .descriptors
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.get(plugin_id).cloned()
    }

    pub fn platform_tag() -> &'static str {
        current_platform_tag()
    }

    pub fn pdfium_entry_filename() -> &'static str {
        pdfium_entry_filename()
    }

    fn find_bundled_plugin(&self, desc: &PluginDescriptor) -> Option<(PluginManifest, PathBuf)> {
        let expected = trusted_hash(desc).ok()?;
        if !desc.allow_bundled_discovery {
            return None;
        }
        let entry_name = &desc.entry_filename;
        for dir in &self.bundled_dirs {
            for candidate in [dir.join(entry_name), dir.join("resources").join(entry_name)] {
                if candidate.is_file() {
                    if let Ok(sha256) = sha256_file(&candidate) {
                        if !sha256.eq_ignore_ascii_case(expected) {
                            continue;
                        }
                        let manifest = PluginManifest {
                            id: desc.id.clone(),
                            version: "bundled".to_string(),
                            abi_version: CURRENT_ABI_VERSION,
                            platform: Self::platform_tag().to_string(),
                            entry: entry_name.clone(),
                            sha256,
                            min_app_version: desc.min_app_version.clone(),
                            isolation_mode: desc.isolation_mode,
                        };
                        return Some((manifest, candidate));
                    }
                }
            }
        }
        None
    }

    fn find_verified_plugin(&self, plugin_id: &str) -> Result<(PluginManifest, PathBuf), AppError> {
        let desc = self
            .descriptor(plugin_id)
            .ok_or_else(|| AppError::plugin_not_installed(plugin_id))?;
        trusted_hash(&desc)?;
        let base_dir = self.plugin_root.join(plugin_id);
        let mut last_err = AppError::plugin_not_installed(plugin_id);

        if let Ok(entries) = fs::read_dir(&base_dir) {
            let mut versions: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect();
            versions.sort();
            versions.reverse();

            for ver_dir in versions {
                match verify_registered_plugin(&ver_dir, &desc) {
                    Ok(found) => return Ok(found),
                    Err(err) => last_err = err,
                }
            }
        }

        if let Some(bundled) = self.find_bundled_plugin(&desc) {
            return Ok(bundled);
        }

        Err(last_err)
    }

    pub fn resolve_verified_entry(&self, plugin_id: &str) -> Result<PathBuf, AppError> {
        self.find_verified_plugin(plugin_id).map(|(_, p)| p)
    }

    pub fn status(&self, plugin_id: &str) -> PluginStatus {
        match self.find_verified_plugin(plugin_id) {
            Ok((manifest, entry_path)) => PluginStatus {
                plugin_id: plugin_id.to_string(),
                installed: true,
                version: Some(manifest.version),
                abi_version: Some(manifest.abi_version),
                policy: self.policy,
                entry_ready: entry_path.is_file(),
                sha256: Some(manifest.sha256),
            },
            Err(_) => PluginStatus {
                plugin_id: plugin_id.to_string(),
                installed: false,
                version: None,
                abi_version: None,
                policy: self.policy,
                entry_ready: false,
                sha256: None,
            },
        }
    }

    pub fn list_plugins(&self) -> Vec<PluginStatus> {
        let mut ids: Vec<String> = {
            let guard = self
                .descriptors
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.keys().cloned().collect()
        };
        ids.sort();
        ids.into_iter().map(|id| self.status(&id)).collect()
    }

    /// Installs any registered plugin from a local archive/binary or its configured download URL.
    pub fn install_plugin(
        &self,
        plugin_id: &str,
        host: &dyn PlatformHost,
        sink: &dyn EventSink,
        local_source: Option<&Path>,
        expected_sha256: Option<&str>,
    ) -> Result<PluginStatus, AppError> {
        let desc = self
            .descriptor(plugin_id)
            .ok_or_else(|| AppError::plugin_not_installed(plugin_id))?;

        let pinned_hash = trusted_hash(&desc)?;
        // Callers may constrain the pin further, but cannot override it or supply a missing pin.
        if expected_sha256.is_some_and(|h| !h.eq_ignore_ascii_case(pinned_hash)) {
            return Err(AppError::plugin_verification_failed(plugin_id));
        }

        if self.policy != PluginPolicy::DynamicDownload && local_source.is_none() {
            return Err(AppError::plugin_not_installed(plugin_id));
        }

        let nonce = format!(
            "{}-{}-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos(),
            std::process::id(),
            INSTALL_SEQUENCE.fetch_add(1, Ordering::Relaxed),
        );
        let staging_path = self.plugin_root.join(format!(".install-{nonce}"));
        fs::create_dir(&staging_path)
            .map_err(|e| AppError::internal(format!("create plugin staging: {e}")))?;
        let staging = StagedInstall(staging_path);

        let entry_name = &desc.entry_filename;
        let dest_entry = staging.0.join(entry_name);

        match local_source {
            Some(src) => {
                let lower = src.to_string_lossy().to_ascii_lowercase();
                if lower.ends_with(".tgz") || lower.ends_with(".tar.gz") {
                    extract_entry_from_tgz(src, entry_name, &dest_entry)?;
                } else if src.is_file() {
                    fs::copy(src, &dest_entry)
                        .map_err(|e| AppError::internal(format!("copy plugin binary: {e}")))?;
                } else {
                    return Err(AppError::file_not_found(&src.to_string_lossy()));
                }
            }
            None => {
                let url = desc
                    .download_url
                    .as_deref()
                    .ok_or_else(|| AppError::plugin_not_installed(plugin_id))?;
                let tmp_tgz = staging.0.join("plugin-download.tgz");
                let plugin_id_owned = desc.id.clone();
                host.download_file(url, &tmp_tgz, &|recv, total| {
                    sink.emit(EngineEvent::PluginDownloadProgress {
                        plugin_id: plugin_id_owned.clone(),
                        received_bytes: recv,
                        total_bytes: total,
                    });
                })?;
                let extract_res = extract_entry_from_tgz(&tmp_tgz, entry_name, &dest_entry);
                let _ = fs::remove_file(&tmp_tgz);
                extract_res?;
            }
        }

        let actual_sha = sha256_file(&dest_entry)?;
        if !actual_sha.eq_ignore_ascii_case(pinned_hash) {
            return Err(AppError::plugin_verification_failed(&desc.id));
        }

        let manifest = PluginManifest {
            id: desc.id.clone(),
            version: desc.default_version.clone(),
            abi_version: CURRENT_ABI_VERSION,
            platform: Self::platform_tag().to_string(),
            entry: entry_name.clone(),
            sha256: actual_sha,
            min_app_version: desc.min_app_version.clone(),
            isolation_mode: desc.isolation_mode,
        };
        let manifest_json = serde_json::to_string_pretty(&manifest)
            .map_err(|e| AppError::internal(format!("serialize manifest: {e}")))?;
        fs::write(staging.0.join("manifest.json"), manifest_json)
            .map_err(|e| AppError::internal(format!("write manifest: {e}")))?;

        let _ = verify_registered_plugin(&staging.0, &desc)?;
        let plugin_dir = self.plugin_root.join(&desc.id);
        fs::create_dir_all(&plugin_dir)
            .map_err(|e| AppError::internal(format!("mkdir plugin: {e}")))?;
        // Publish an immutable, complete directory on the same filesystem. Old installs,
        // including DLLs currently loaded by Windows, are never overwritten or removed.
        let target_dir = plugin_dir.join(format!("{}-{nonce}", desc.default_version));
        fs::rename(&staging.0, &target_dir)
            .map_err(|e| AppError::internal(format!("publish plugin: {e}")))?;
        Ok(PluginStatus {
            plugin_id: manifest.id,
            installed: true,
            version: Some(manifest.version),
            abi_version: Some(manifest.abi_version),
            policy: self.policy,
            entry_ready: true,
            sha256: Some(manifest.sha256),
        })
    }

    pub fn uninstall_plugin(&self, plugin_id: &str) -> Result<bool, AppError> {
        if !safe_component(plugin_id) {
            return Err(AppError::plugin_verification_failed(plugin_id));
        }
        let base_dir = self.plugin_root.join(plugin_id);
        if !base_dir.exists() {
            return Ok(false);
        }
        let canon_root = fs::canonicalize(&self.plugin_root)
            .map_err(|e| AppError::internal(format!("canonicalize plugin root: {e}")))?;
        let canon_base = fs::canonicalize(&base_dir)
            .map_err(|e| AppError::internal(format!("canonicalize plugin dir: {e}")))?;
        if !canon_base.starts_with(&canon_root) || canon_base == canon_root {
            return Err(AppError::plugin_verification_failed(plugin_id));
        }
        fs::remove_dir_all(&canon_base)
            .map_err(|e| AppError::internal(format!("remove plugin dir: {e}")))?;
        Ok(true)
    }

    /// Backwards-compatible helper delegating to the generic [`PluginManager::install_plugin`] path.
    pub fn install_pdfium(
        &self,
        host: &dyn PlatformHost,
        sink: &dyn EventSink,
        local_source: Option<&Path>,
        expected_sha256: Option<&str>,
    ) -> Result<PluginStatus, AppError> {
        self.install_plugin(PDFIUM_PLUGIN_ID, host, sink, local_source, expected_sha256)
    }
}

impl PluginResolver for PluginManager {
    fn resolve_verified_entry(&self, plugin_id: &str) -> Result<PathBuf, AppError> {
        PluginManager::resolve_verified_entry(self, plugin_id)
    }
}

impl PluginHostPort for PluginManager {
    fn status(&self, plugin_id: &str) -> PluginStatus {
        PluginManager::status(self, plugin_id)
    }

    fn list_plugins(&self) -> Vec<PluginStatus> {
        PluginManager::list_plugins(self)
    }

    fn install_plugin(
        &self,
        plugin_id: &str,
        host: &dyn PlatformHost,
        sink: &dyn EventSink,
        local_source: Option<&Path>,
        expected_sha256: Option<&str>,
    ) -> Result<PluginStatus, AppError> {
        PluginManager::install_plugin(self, plugin_id, host, sink, local_source, expected_sha256)
    }

    fn uninstall_plugin(&self, plugin_id: &str) -> Result<bool, AppError> {
        PluginManager::uninstall_plugin(self, plugin_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::IsolationMode;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use omniview_core::{ErrorCode, FormFactor, PlatformKind, ResourceUri, VfsProvider};
    use sha2::{Digest, Sha256};
    use std::fs::File;
    use std::io::Write;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[derive(Default)]
    struct DummyHost {
        download: Vec<u8>,
        fail_download: bool,
        download_calls: AtomicU64,
    }
    impl PlatformHost for DummyHost {
        fn platform_kind(&self) -> PlatformKind {
            PlatformKind::Windows
        }
        fn form_factor(&self) -> FormFactor {
            FormFactor::Desktop
        }
        fn plugin_policy(&self) -> PluginPolicy {
            PluginPolicy::DynamicDownload
        }
        fn device_id(&self) -> &str {
            "dummy"
        }
        fn app_data_dir_uri(&self) -> Result<ResourceUri, AppError> {
            Err(AppError::unsupported_scheme("file"))
        }
        fn cache_dir_uri(&self) -> Result<ResourceUri, AppError> {
            Err(AppError::unsupported_scheme("file"))
        }
        fn plugin_dir_uri(&self) -> Result<ResourceUri, AppError> {
            Err(AppError::unsupported_scheme("file"))
        }
        fn log_dir_uri(&self) -> Result<ResourceUri, AppError> {
            Err(AppError::unsupported_scheme("file"))
        }
        fn system_locale(&self) -> Option<String> {
            None
        }
        fn secure_store_get(&self, _key: &str) -> Result<Option<String>, AppError> {
            Ok(None)
        }
        fn secure_store_set(&self, _key: &str, _value: &str) -> Result<(), AppError> {
            Ok(())
        }
        fn register_platform_vfs_providers(&self) -> Vec<Box<dyn VfsProvider>> {
            Vec::new()
        }

        fn download_file(
            &self,
            _url: &str,
            dest: &Path,
            on_progress: &dyn Fn(u64, Option<u64>),
        ) -> Result<(), AppError> {
            self.download_calls.fetch_add(1, Ordering::Relaxed);
            fs::write(dest, &self.download).expect("fake download");
            on_progress(self.download.len() as u64, None);
            if self.fail_download {
                return Err(AppError::internal("test_download_failed"));
            }
            Ok(())
        }
    }

    struct NoopSink;
    impl EventSink for NoopSink {
        fn emit(&self, _event: EngineEvent) {}
    }

    fn build_tar_header(name: &str, size: u64) -> [u8; 512] {
        let mut h = [0u8; 512];
        let nb = name.as_bytes();
        h[..nb.len()].copy_from_slice(nb);
        h[100..107].copy_from_slice(b"000755\0");
        h[108..115].copy_from_slice(b"000000\0");
        h[116..123].copy_from_slice(b"000000\0");
        let sz_str = format!("{size:011o}\0");
        h[124..136].copy_from_slice(sz_str.as_bytes());
        h[136..148].copy_from_slice(b"00000000000\0");
        h[148..156].copy_from_slice(b"        ");
        h[156] = b'0';
        h[257..263].copy_from_slice(b"ustar\0");
        h[263..265].copy_from_slice(b"00");
        let sum: u32 = h.iter().map(|&b| u32::from(b)).sum();
        let sum_str = format!("{sum:06o}\0 ");
        h[148..156].copy_from_slice(sum_str.as_bytes());
        h
    }

    fn pin_test_payload(mgr: &PluginManager, plugin_id: &str, bytes: &[u8]) {
        let mut desc = mgr.descriptor(plugin_id).expect("descriptor");
        desc.expected_sha256 = Some(format!("{:x}", Sha256::digest(bytes)));
        mgr.register_descriptor(desc);
    }

    fn test_archive(entry: &str, payload: &[u8]) -> Vec<u8> {
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        gz.write_all(&build_tar_header(entry, payload.len() as u64))
            .unwrap();
        gz.write_all(payload).unwrap();
        let padding = (512 - payload.len() % 512) % 512;
        gz.write_all(&vec![0; padding]).unwrap();
        gz.write_all(&[0; 1024]).unwrap();
        gz.finish().unwrap()
    }

    fn test_root(label: &str) -> PathBuf {
        let seq = INSTALL_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("omniview_{label}_{nanos}_{seq}"));
        fs::create_dir_all(&root).unwrap();
        root
    }

    fn assert_no_staging(root: &Path) {
        assert!(fs::read_dir(root).unwrap().all(|e| !e
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".install-")));
    }

    #[test]
    fn verifies_sha256_abi_and_installs_from_tgz_or_rejects_tampering() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let root = std::env::temp_dir().join(format!("omniview_plugin_test_{nanos}"));
        fs::create_dir_all(&root).expect("mkdir");
        let mgr = PluginManager::new(root.clone(), PluginPolicy::DynamicDownload);
        assert!(!mgr.status(PDFIUM_PLUGIN_ID).installed);

        let tgz_path = root.join("sample_pdfium.tgz");
        let payload = b"MZ-synthetic-pdfium-binary-for-sha256-test";
        // Tests use a host-registered synthetic pin, never bypass production verification.
        pin_test_payload(&mgr, PDFIUM_PLUGIN_ID, payload);
        {
            let f = File::create(&tgz_path).expect("create tgz");
            let mut gz = GzEncoder::new(f, Compression::default());
            let entry_path = format!("bin/{}", PluginManager::pdfium_entry_filename());
            gz.write_all(&build_tar_header(&entry_path, payload.len() as u64))
                .expect("write hdr");
            gz.write_all(payload).expect("write payload");
            let pad = 512 - (payload.len() % 512);
            if pad < 512 {
                gz.write_all(&vec![0u8; pad]).expect("pad");
            }
            gz.write_all(&[0u8; 1024]).expect("eof");
            gz.finish().expect("finish gz");
        }

        let status = mgr
            .install_pdfium(&DummyHost::default(), &NoopSink, Some(&tgz_path), None)
            .expect("install from tgz");
        assert!(status.installed);
        assert!(status.entry_ready);
        let entry = mgr
            .resolve_verified_entry(PDFIUM_PLUGIN_ID)
            .expect("resolve verified entry");
        assert_eq!(fs::read(&entry).expect("read entry"), payload);

        // Tamper binary and verify failure
        fs::write(&entry, b"tampered-binary").expect("tamper");
        assert!(!mgr.status(PDFIUM_PLUGIN_ID).installed);
        let err = mgr
            .resolve_verified_entry(PDFIUM_PLUGIN_ID)
            .expect_err("tampered binary must fail verification");
        assert_eq!(err.code, ErrorCode::PluginVerificationFailed);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn discovers_bundled_pdfium_without_download() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let root = std::env::temp_dir().join(format!("omniview_bundled_pdfium_{nanos}"));
        let plugin_root = root.join("plugins");
        let res_dir = root.join("resources");
        fs::create_dir_all(&res_dir).expect("mkdir res");
        let dll_path = res_dir.join(PluginManager::pdfium_entry_filename());
        fs::write(&dll_path, b"MZ-bundled-pdfium").expect("write bundled");

        let mgr = PluginManager::with_bundled_dirs(
            plugin_root,
            vec![res_dir],
            PluginPolicy::DynamicDownload,
        );
        pin_test_payload(&mgr, PDFIUM_PLUGIN_ID, b"MZ-bundled-pdfium");
        let status = mgr.status(PDFIUM_PLUGIN_ID);
        assert!(status.installed);
        assert!(status.entry_ready);
        assert_eq!(status.version.as_deref(), Some("bundled"));
        assert_eq!(
            mgr.resolve_verified_entry(PDFIUM_PLUGIN_ID)
                .expect("resolve bundled"),
            dll_path
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn registers_installs_lists_and_uninstalls_custom_worker_plugin() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let root = std::env::temp_dir().join(format!("omniview_custom_plugin_{nanos}"));
        fs::create_dir_all(&root).expect("mkdir");
        let mgr = PluginManager::new(root.join("plugins"), PluginPolicy::DynamicDownload);

        let custom_id = "omniview.worker.ofd";
        mgr.register_descriptor(PluginDescriptor {
            id: custom_id.to_string(),
            default_version: "0.2.0".to_string(),
            entry_filename: "ofd-worker.bin".to_string(),
            download_url: None,
            expected_sha256: Some(format!(
                "{:x}",
                Sha256::digest(b"synthetic-ofd-worker-binary")
            )),
            min_app_version: "0.1.0".to_string(),
            isolation_mode: IsolationMode::WorkerProcess,
            allow_bundled_discovery: false,
        });

        let src_bin = root.join("ofd-worker.bin");
        fs::write(&src_bin, b"synthetic-ofd-worker-binary").expect("write bin");

        let installed = mgr
            .install_plugin(
                custom_id,
                &DummyHost::default(),
                &NoopSink,
                Some(&src_bin),
                None,
            )
            .expect("install custom worker plugin");
        assert!(installed.installed);
        assert_eq!(installed.version.as_deref(), Some("0.2.0"));

        let listed = mgr.list_plugins();
        assert!(listed
            .iter()
            .any(|p| p.plugin_id == custom_id && p.installed));
        assert!(listed.iter().any(|p| p.plugin_id == PDFIUM_PLUGIN_ID));

        assert!(mgr.uninstall_plugin(custom_id).expect("uninstall"));
        assert!(!mgr.status(custom_id).installed);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn refuses_missing_malformed_or_overridden_pins_before_installation() {
        let root = test_root("missing_pin");
        let mgr = PluginManager::new(root.clone(), PluginPolicy::DynamicDownload);
        let host = DummyHost::default();
        let source = root.join("local.dll");
        fs::write(&source, b"untrusted").unwrap();
        for hash in [
            None,
            Some("".into()),
            Some("not-a-hash".into()),
            Some("z".repeat(64)),
        ] {
            let mut desc = mgr.descriptor(PDFIUM_PLUGIN_ID).unwrap();
            desc.expected_sha256 = hash;
            mgr.register_descriptor(desc);
            for local in [None, Some(source.as_path())] {
                let err = mgr
                    .install_pdfium(&host, &NoopSink, local, Some(&"0".repeat(64)))
                    .unwrap_err();
                assert_eq!(err.code, ErrorCode::PluginVerificationFailed);
            }
        }
        pin_test_payload(&mgr, PDFIUM_PLUGIN_ID, b"trusted");
        let untrusted_hash = format!("{:x}", Sha256::digest(b"untrusted"));
        let err = mgr
            .install_pdfium(&host, &NoopSink, Some(&source), Some(&untrusted_hash))
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::PluginVerificationFailed);
        assert_eq!(host.download_calls.load(Ordering::Relaxed), 0);
        assert!(!root.join(PDFIUM_PLUGIN_ID).exists());
        assert_no_staging(&root);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn verifies_online_and_local_installs_without_destroying_previous_version_on_failure() {
        let root = test_root("install_failures");
        let mgr = PluginManager::new(root.join("plugins"), PluginPolicy::DynamicDownload);
        let bytes = b"MZ-trusted-test-library";
        pin_test_payload(&mgr, PDFIUM_PLUGIN_ID, bytes);
        let mut desc = mgr.descriptor(PDFIUM_PLUGIN_ID).unwrap();
        desc.download_url = Some("https://example.invalid/pinned.tgz".into());
        mgr.register_descriptor(desc);
        let entry_name = PluginManager::pdfium_entry_filename();
        let host = DummyHost {
            download: test_archive(&format!("bin/{entry_name}"), bytes),
            ..Default::default()
        };
        let status = mgr.install_pdfium(&host, &NoopSink, None, None).unwrap();
        assert!(status.installed);
        assert_eq!(host.download_calls.load(Ordering::Relaxed), 1);
        let old = mgr.resolve_verified_entry(PDFIUM_PLUGIN_ID).unwrap();
        let old_manifest = fs::read(old.with_file_name("manifest.json")).unwrap();

        let local = root.join("wrong.dll");
        fs::write(&local, b"wrong-library").unwrap();
        let err = mgr
            .install_pdfium(&host, &NoopSink, Some(&local), None)
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::PluginVerificationFailed);
        for (download, fail_download) in [
            (test_archive(entry_name, b"wrong-library"), false),
            (b"truncated archive".to_vec(), false),
            (host.download.clone(), true),
        ] {
            let broken = DummyHost {
                download,
                fail_download,
                ..Default::default()
            };
            assert!(mgr.install_pdfium(&broken, &NoopSink, None, None).is_err());
            assert_eq!(mgr.resolve_verified_entry(PDFIUM_PLUGIN_ID).unwrap(), old);
            assert_eq!(fs::read(&old).unwrap(), bytes);
            assert_eq!(
                fs::read(old.with_file_name("manifest.json")).unwrap(),
                old_manifest
            );
            assert_no_staging(&mgr.plugin_root);
        }

        fs::write(&local, bytes).unwrap();
        let imported = mgr
            .install_pdfium(&host, &NoopSink, Some(&local), None)
            .unwrap();
        assert!(imported.installed);
        assert_eq!(imported.sha256, status.sha256);
        assert_eq!(fs::read(&old).unwrap(), bytes);
        assert_eq!(
            fs::read_dir(mgr.plugin_root.join(PDFIUM_PLUGIN_ID))
                .unwrap()
                .count(),
            2
        );
        assert_no_staging(&mgr.plugin_root);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_self_signed_manifests_and_wrong_metadata_and_falls_back_to_bundled_pin() {
        let root = test_root("resolve_pin");
        let resources = root.join("resources");
        fs::create_dir(&resources).unwrap();
        let bytes = b"MZ-approved-build";
        let bundled = resources.join(PluginManager::pdfium_entry_filename());
        fs::write(&bundled, bytes).unwrap();
        let mgr = PluginManager::with_bundled_dirs(
            root.join("plugins"),
            vec![resources],
            PluginPolicy::DynamicDownload,
        );
        pin_test_payload(&mgr, PDFIUM_PLUGIN_ID, bytes);
        mgr.install_pdfium(&DummyHost::default(), &NoopSink, Some(&bundled), None)
            .unwrap();
        let installed = mgr.resolve_verified_entry(PDFIUM_PLUGIN_ID).unwrap();
        assert_ne!(installed, bundled);
        let manifest_path = installed.with_file_name("manifest.json");
        let original: PluginManifest =
            serde_json::from_slice(&fs::read(&manifest_path).unwrap()).unwrap();

        let mut forged = original.clone();
        fs::write(&installed, b"changed-binary").unwrap();
        forged.sha256 = sha256_file(&installed).unwrap();
        fs::write(&manifest_path, serde_json::to_vec(&forged).unwrap()).unwrap();
        // The self-consistent local manifest is insufficient: the host pin must also match.
        assert!(verify_plugin_dir(installed.parent().unwrap(), PDFIUM_PLUGIN_ID).is_ok());
        assert_eq!(
            mgr.resolve_verified_entry(PDFIUM_PLUGIN_ID).unwrap(),
            bundled
        );

        fs::write(&installed, bytes).unwrap();
        for change in 0..4 {
            let mut bad = original.clone();
            match change {
                0 => bad.abi_version += 1,
                1 => bad.platform = "other-platform".into(),
                2 => {
                    bad.entry = "other.dll".into();
                    fs::write(installed.with_file_name(&bad.entry), bytes).unwrap();
                }
                _ => bad.isolation_mode = IsolationMode::WorkerProcess,
            }
            fs::write(&manifest_path, serde_json::to_vec(&bad).unwrap()).unwrap();
            assert_eq!(
                mgr.resolve_verified_entry(PDFIUM_PLUGIN_ID).unwrap(),
                bundled
            );
        }
        fs::write(&bundled, b"broken-bundle").unwrap();
        assert!(!mgr.status(PDFIUM_PLUGIN_ID).installed);
        assert_eq!(
            mgr.resolve_verified_entry(PDFIUM_PLUGIN_ID)
                .unwrap_err()
                .code,
            ErrorCode::PluginVerificationFailed
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn uninstall_rejects_path_traversal_and_unsafe_plugin_ids() {
        let root = test_root("uninstall_traversal");
        let plugins_dir = root.join("plugins");
        let sibling_dir = root.join("sibling_secret");
        fs::create_dir_all(&plugins_dir).unwrap();
        fs::create_dir_all(&sibling_dir).unwrap();
        let canary = sibling_dir.join("keep.txt");
        fs::write(&canary, b"must-survive").unwrap();

        let mgr = PluginManager::new(plugins_dir.clone(), PluginPolicy::DynamicDownload);
        let abs_target = sibling_dir.to_string_lossy().into_owned();
        for bad_id in [
            "",
            ".",
            "..",
            "../sibling_secret",
            "..\\sibling_secret",
            "foo/bar",
            "foo\\bar",
            &abs_target,
        ] {
            let err = mgr.uninstall_plugin(bad_id).unwrap_err();
            assert_eq!(
                err.code,
                ErrorCode::PluginVerificationFailed,
                "expected PluginVerificationFailed for {bad_id:?}"
            );
        }
        assert!(canary.is_file());
        fs::remove_dir_all(root).unwrap();
    }
}
