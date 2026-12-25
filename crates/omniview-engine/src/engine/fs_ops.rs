use super::{OmniViewEngine, TaskCancelRegistry};
use omniview_core::{
    AppError, DomainEvent, EngineEvent, ResourceKind, ResourceMutationKind, ResourceUri,
    TrashOutcome, VfsFileOps, VfsWriter,
};
use serde::{Deserialize, Serialize};
use std::sync::atomic::Ordering;

/// Maximum initial template payload accepted by `fs_create_file`.
pub const MAX_INITIAL_FILE_BYTES: usize = 256 * 1024;
/// Maximum items accepted in a single `fs_delete` batch (mirrors Explorer selection cap).
pub const MAX_DELETE_BATCH: usize = 10_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FsCreateFileArgs {
    pub parent_uri: String,
    pub name: String,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub initial_text: Option<String>,
}

impl FsCreateFileArgs {
    pub const COMMAND: &'static str = "fs_create_file";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FsCreateDirArgs {
    pub parent_uri: String,
    pub name: String,
}

impl FsCreateDirArgs {
    pub const COMMAND: &'static str = "fs_create_dir";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FsRenameArgs {
    pub uri: String,
    pub new_name: String,
}

impl FsRenameArgs {
    pub const COMMAND: &'static str = "fs_rename";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FsDeleteArgs {
    pub uris: Vec<String>,
    pub permanent: bool,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub request_id: Option<u64>,
}

impl FsDeleteArgs {
    pub const COMMAND: &'static str = "fs_delete";
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct FsEntryResult {
    pub uri: String,
    pub name: String,
    pub kind: ResourceKind,
    pub op_id: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct FsDeleteFailure {
    pub uri: String,
    pub error: AppError,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum FsDeleteStatus {
    Completed,
    TrashUnsupported,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct FsDeleteResult {
    pub status: FsDeleteStatus,
    pub deleted: Vec<String>,
    pub failed: Vec<FsDeleteFailure>,
    pub trashed: bool,
    pub op_ids: Vec<u64>,
}

impl OmniViewEngine {
    /// Returns the atomic content writer for `uri`, or `unsupported_operation`
    /// when the backing VFS provider is read-only.
    pub fn vfs_writer(&self, uri: &ResourceUri) -> Result<&dyn VfsWriter, AppError> {
        self.vfs.writer_for(uri)
    }

    /// Returns the structural file-management port for `uri`, or
    /// `unsupported_operation` when the backing VFS provider is read-only.
    pub fn vfs_file_ops(&self, uri: &ResourceUri) -> Result<&dyn VfsFileOps, AppError> {
        self.vfs.file_ops_for(uri)
    }

    /// Moves local resources into the OS Recycle Bin / Trash through the shell
    /// host. Hosts without native trash support return `TrashOutcome::Unsupported`.
    pub fn trash_delete(&self, uris: &[ResourceUri]) -> Result<TrashOutcome, AppError> {
        self.host.trash_delete(uris)
    }

    /// Records a completed in-app resource mutation (ADR-023):
    /// 1. Allocates a monotonic `op_id`.
    /// 2. For `Renamed`/`Moved`, relocates device-local bindings inside storage.
    /// 3. Publishes `DomainEvent::ResourceMutated` to `DomainEventBus`.
    /// 4. Emits `EngineEvent::ResourceMutated` to `EventSink`.
    pub fn record_resource_mutation(
        &self,
        kind: ResourceMutationKind,
        uri: ResourceUri,
        target_uri: Option<ResourceUri>,
        is_dir: bool,
        trashed: bool,
    ) -> Result<u64, AppError> {
        let op_id = self.next_mutation_op_id.fetch_add(1, Ordering::Relaxed);
        if matches!(
            kind,
            ResourceMutationKind::Renamed | ResourceMutationKind::Moved
        ) {
            if let Some(dest) = target_uri.as_ref() {
                let hlc_ts = self.clock.now().to_canonical();
                self.storage.relocate_device_bindings(
                    self.host.device_id(),
                    &uri,
                    dest,
                    is_dir,
                    &hlc_ts,
                )?;
            }
        }
        self.event_bus.publish(&DomainEvent::ResourceMutated {
            op_id,
            mutation: kind,
            uri: uri.clone(),
            target_uri: target_uri.clone(),
            is_dir,
            trashed,
        });
        self.sink.emit(EngineEvent::ResourceMutated {
            op_id,
            kind,
            uri,
            target_uri,
            is_dir,
            trashed,
        });
        Ok(op_id)
    }

    /// Creates a new file inside `parent_uri` without overwriting existing entries (P2-02).
    pub fn fs_create_file_args(&self, args: FsCreateFileArgs) -> Result<FsEntryResult, AppError> {
        let parent = ResourceUri::parse(&args.parent_uri)?;
        let bytes = args.initial_text.as_deref().unwrap_or("").as_bytes();
        if bytes.len() > MAX_INITIAL_FILE_BYTES {
            return Err(AppError::internal("initial_text_too_large"));
        }
        let entry = self
            .vfs_file_ops(&parent)?
            .create_file(&parent, &args.name, bytes)?;
        let op_id = self.record_resource_mutation(
            ResourceMutationKind::Created,
            entry.uri.clone(),
            None,
            false,
            false,
        )?;
        Ok(FsEntryResult {
            uri: entry.uri.as_str().to_string(),
            name: entry.name,
            kind: entry.kind,
            op_id,
        })
    }

    /// Creates a new directory inside `parent_uri` (P2-02).
    pub fn fs_create_dir_args(&self, args: FsCreateDirArgs) -> Result<FsEntryResult, AppError> {
        let parent = ResourceUri::parse(&args.parent_uri)?;
        let entry = self
            .vfs_file_ops(&parent)?
            .create_dir(&parent, &args.name)?;
        let op_id = self.record_resource_mutation(
            ResourceMutationKind::Created,
            entry.uri.clone(),
            None,
            true,
            false,
        )?;
        Ok(FsEntryResult {
            uri: entry.uri.as_str().to_string(),
            name: entry.name,
            kind: entry.kind,
            op_id,
        })
    }

    /// Renames a file or directory within its parent folder and relocates bindings (P2-02).
    pub fn fs_rename_args(&self, args: FsRenameArgs) -> Result<FsEntryResult, AppError> {
        let src = ResourceUri::parse(&args.uri)?;
        let is_dir = self
            .vfs
            .stat(&src)
            .map(|e| e.kind == ResourceKind::Directory)
            .unwrap_or(false);
        let entry = self.vfs_file_ops(&src)?.rename(&src, &args.new_name)?;
        let op_id = self.record_resource_mutation(
            ResourceMutationKind::Renamed,
            src,
            Some(entry.uri.clone()),
            is_dir,
            false,
        )?;
        Ok(FsEntryResult {
            uri: entry.uri.as_str().to_string(),
            name: entry.name,
            kind: entry.kind,
            op_id,
        })
    }

    /// Deletes files or directories via OS Recycle Bin (`permanent = false`) or
    /// permanently (`permanent = true`). Never silently downgrades unsupported
    /// Recycle Bin requests into permanent deletion (P2-02 / ADR-023).
    pub fn fs_delete_args(&self, args: FsDeleteArgs) -> Result<FsDeleteResult, AppError> {
        if args.uris.is_empty() {
            return Err(AppError::internal("empty_delete_batch"));
        }
        if args.uris.len() > MAX_DELETE_BATCH {
            return Err(AppError::internal("delete_batch_too_large"));
        }
        let mut parsed = Vec::with_capacity(args.uris.len());
        let mut dir_flags = Vec::with_capacity(args.uris.len());
        for raw in &args.uris {
            let uri = ResourceUri::parse(raw)?;
            let is_dir = self
                .vfs
                .stat(&uri)
                .map(|e| e.kind == ResourceKind::Directory)
                .unwrap_or(false);
            parsed.push(uri);
            dir_flags.push(is_dir);
        }

        let cancel = TaskCancelRegistry::register(&self.tasks, args.request_id.unwrap_or(0));
        if !args.permanent {
            if cancel.is_cancelled() {
                return Ok(FsDeleteResult {
                    status: FsDeleteStatus::Cancelled,
                    deleted: Vec::new(),
                    failed: Vec::new(),
                    trashed: false,
                    op_ids: Vec::new(),
                });
            }
            match self.trash_delete(&parsed)? {
                TrashOutcome::Unsupported => {
                    return Ok(FsDeleteResult {
                        status: FsDeleteStatus::TrashUnsupported,
                        deleted: Vec::new(),
                        failed: Vec::new(),
                        trashed: false,
                        op_ids: Vec::new(),
                    });
                }
                TrashOutcome::Trashed => {
                    let mut deleted = Vec::with_capacity(parsed.len());
                    let mut op_ids = Vec::with_capacity(parsed.len());
                    for (uri, is_dir) in parsed.into_iter().zip(dir_flags) {
                        let op_id = self.record_resource_mutation(
                            ResourceMutationKind::Deleted,
                            uri.clone(),
                            None,
                            is_dir,
                            true,
                        )?;
                        deleted.push(uri.as_str().to_string());
                        op_ids.push(op_id);
                    }
                    return Ok(FsDeleteResult {
                        status: FsDeleteStatus::Completed,
                        deleted,
                        failed: Vec::new(),
                        trashed: true,
                        op_ids,
                    });
                }
                TrashOutcome::PartiallyTrashed { .. } => {
                    let mut deleted = Vec::new();
                    let mut failed = Vec::new();
                    let mut op_ids = Vec::new();
                    for (uri, is_dir) in parsed.into_iter().zip(dir_flags) {
                        if self.vfs.stat(&uri).is_err() {
                            let op_id = self.record_resource_mutation(
                                ResourceMutationKind::Deleted,
                                uri.clone(),
                                None,
                                is_dir,
                                true,
                            )?;
                            deleted.push(uri.as_str().to_string());
                            op_ids.push(op_id);
                        } else {
                            failed.push(FsDeleteFailure {
                                uri: uri.as_str().to_string(),
                                error: AppError::permission_denied(uri.as_str()),
                            });
                        }
                    }
                    return Ok(FsDeleteResult {
                        status: FsDeleteStatus::Completed,
                        deleted,
                        failed,
                        trashed: true,
                        op_ids,
                    });
                }
            }
        }

        let mut deleted = Vec::new();
        let mut failed = Vec::new();
        let mut op_ids = Vec::new();
        let mut status = FsDeleteStatus::Completed;
        for (uri, is_dir) in parsed.into_iter().zip(dir_flags) {
            if cancel.is_cancelled() {
                status = FsDeleteStatus::Cancelled;
                break;
            }
            let ops = match self.vfs_file_ops(&uri) {
                Ok(ops) => ops,
                Err(error) => {
                    failed.push(FsDeleteFailure {
                        uri: uri.as_str().to_string(),
                        error,
                    });
                    continue;
                }
            };
            match ops.delete_permanent(&uri, &cancel) {
                Ok(()) => {
                    let op_id = self.record_resource_mutation(
                        ResourceMutationKind::Deleted,
                        uri.clone(),
                        None,
                        is_dir,
                        false,
                    )?;
                    deleted.push(uri.as_str().to_string());
                    op_ids.push(op_id);
                }
                Err(error) => {
                    if error.params.get("reason").and_then(|v| v.as_str()) == Some("cancelled") {
                        status = FsDeleteStatus::Cancelled;
                        break;
                    }
                    failed.push(FsDeleteFailure {
                        uri: uri.as_str().to_string(),
                        error,
                    });
                }
            }
        }
        Ok(FsDeleteResult {
            status,
            deleted,
            failed,
            trashed: false,
            op_ids,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::kernel_tests_support::{MockProvider, NullSink};
    use crate::engine::OmniViewEngine;
    use omniview_core::{DomainEventSubscriber, EventSink};
    use std::sync::{Arc, Mutex};

    struct CapturingSink(Arc<Mutex<Vec<EngineEvent>>>);
    impl EventSink for CapturingSink {
        fn emit(&self, event: EngineEvent) {
            self.0.lock().unwrap().push(event);
        }
    }

    struct CapturingSubscriber(Arc<Mutex<Vec<DomainEvent>>>);
    impl DomainEventSubscriber for CapturingSubscriber {
        fn on_event(&self, event: &DomainEvent) {
            self.0.lock().unwrap().push(event.clone());
        }
    }

    struct TestHost {
        dir: std::path::PathBuf,
        trash_outcome: TrashOutcome,
    }
    impl TestHost {
        fn new(dir: std::path::PathBuf) -> Self {
            Self {
                dir,
                trash_outcome: TrashOutcome::Unsupported,
            }
        }
        fn with_trash(dir: std::path::PathBuf, trash_outcome: TrashOutcome) -> Self {
            Self { dir, trash_outcome }
        }
    }
    impl omniview_core::PlatformHost for TestHost {
        fn platform_kind(&self) -> omniview_core::PlatformKind {
            omniview_core::PlatformKind::Windows
        }
        fn form_factor(&self) -> omniview_core::FormFactor {
            omniview_core::FormFactor::Desktop
        }
        fn plugin_policy(&self) -> omniview_core::PluginPolicy {
            omniview_core::PluginPolicy::DynamicDownload
        }
        fn device_id(&self) -> &str {
            "dev-fs-ops"
        }
        fn app_data_dir_uri(&self) -> Result<ResourceUri, AppError> {
            omniview_vfs::uri_from_local_path(&self.dir)
        }
        fn cache_dir_uri(&self) -> Result<ResourceUri, AppError> {
            omniview_vfs::uri_from_local_path(&self.dir)
        }
        fn plugin_dir_uri(&self) -> Result<ResourceUri, AppError> {
            omniview_vfs::uri_from_local_path(&self.dir)
        }
        fn log_dir_uri(&self) -> Result<ResourceUri, AppError> {
            omniview_vfs::uri_from_local_path(&self.dir)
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
        fn register_platform_vfs_providers(&self) -> Vec<Box<dyn omniview_core::VfsProvider>> {
            Vec::new()
        }
        fn trash_delete(&self, _uris: &[ResourceUri]) -> Result<TrashOutcome, AppError> {
            Ok(self.trash_outcome)
        }
    }

    #[test]
    fn record_resource_mutation_assigns_monotonic_ids_relocates_and_broadcasts() {
        let dir =
            std::env::temp_dir().join(format!("omniview_engine_fs_ops_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let ui_events = Arc::new(Mutex::new(Vec::new()));
        let domain_events = Arc::new(Mutex::new(Vec::new()));
        let sink: Arc<dyn EventSink> = Arc::new(CapturingSink(Arc::clone(&ui_events)));
        let host: Arc<dyn omniview_core::PlatformHost> = Arc::new(TestHost::new(dir.clone()));
        let storage = Arc::new(crate::engine::kernel_tests_support::InMemoryStorage::new());

        let old_uri = ResourceUri::parse("file:///D:/work/old.txt").unwrap();
        let new_uri = ResourceUri::parse("file:///D:/work/new.txt").unwrap();
        storage.seed_recent("dev-fs-ops", &old_uri, "old.txt");

        let engine = OmniViewEngine::builder(host, sink)
            .unwrap()
            .with_storage(storage.clone())
            .subscribe_domain_events(Arc::new(CapturingSubscriber(Arc::clone(&domain_events))))
            .register_provider(Arc::new(MockProvider))
            .build();

        let op1 = engine
            .record_resource_mutation(
                ResourceMutationKind::Renamed,
                old_uri.clone(),
                Some(new_uri.clone()),
                false,
                false,
            )
            .unwrap();
        let op2 = engine
            .record_resource_mutation(
                ResourceMutationKind::Deleted,
                new_uri.clone(),
                None,
                false,
                true,
            )
            .unwrap();
        assert_eq!(op1, 1);
        assert_eq!(op2, 2);

        // Storage binding relocated before notification.
        assert_eq!(storage.recent_uris(), vec![new_uri.as_str().to_string()]);

        let dom = domain_events.lock().unwrap();
        assert_eq!(dom.len(), 2);
        assert!(matches!(
            &dom[0],
            DomainEvent::ResourceMutated {
                op_id: 1,
                mutation: ResourceMutationKind::Renamed,
                target_uri: Some(t),
                trashed: false,
                ..
            } if t == &new_uri
        ));
        assert!(matches!(
            &dom[1],
            DomainEvent::ResourceMutated {
                op_id: 2,
                mutation: ResourceMutationKind::Deleted,
                target_uri: None,
                trashed: true,
                ..
            }
        ));

        let ui = ui_events.lock().unwrap();
        assert_eq!(ui.len(), 2);
        assert!(matches!(
            &ui[0],
            EngineEvent::ResourceMutated {
                op_id: 1,
                kind: ResourceMutationKind::Renamed,
                ..
            }
        ));
        assert!(matches!(
            &ui[1],
            EngineEvent::ResourceMutated {
                op_id: 2,
                kind: ResourceMutationKind::Deleted,
                trashed: true,
                ..
            }
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fs_create_rename_and_delete_commands_emit_mutations_and_protect_unsupported_trash() {
        let dir =
            std::env::temp_dir().join(format!("omniview_engine_p202_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let ui_events = Arc::new(Mutex::new(Vec::new()));
        let storage = Arc::new(crate::engine::kernel_tests_support::InMemoryStorage::new());
        let engine = OmniViewEngine::builder(
            Arc::new(TestHost::new(dir.clone())),
            Arc::new(CapturingSink(Arc::clone(&ui_events))),
        )
        .unwrap()
        .with_storage(storage.clone())
        .build();

        let parent_uri = omniview_vfs::uri_from_local_path(&dir).unwrap();
        let created_dir = engine
            .fs_create_dir_args(FsCreateDirArgs {
                parent_uri: parent_uri.as_str().to_string(),
                name: "docs".to_string(),
            })
            .unwrap();
        assert_eq!(created_dir.kind, ResourceKind::Directory);

        let created_file = engine
            .fs_create_file_args(FsCreateFileArgs {
                parent_uri: created_dir.uri.clone(),
                name: "note.md".to_string(),
                initial_text: Some("# Title\n".to_string()),
            })
            .unwrap();
        assert_eq!(created_file.name, "note.md");
        // Duplicate and reserved names must fail cleanly.
        assert_eq!(
            engine
                .fs_create_file_args(FsCreateFileArgs {
                    parent_uri: created_dir.uri.clone(),
                    name: "note.md".to_string(),
                    initial_text: None,
                })
                .unwrap_err()
                .params["reason"],
            "already_exists"
        );
        assert_eq!(
            engine
                .fs_create_file_args(FsCreateFileArgs {
                    parent_uri: created_dir.uri.clone(),
                    name: "CON.txt".to_string(),
                    initial_text: None,
                })
                .unwrap_err()
                .params["reason"],
            "invalid_name"
        );

        let old_uri = ResourceUri::parse(&created_file.uri).unwrap();
        storage.seed_recent("dev-fs-ops", &old_uri, "note.md");
        let renamed = engine
            .fs_rename_args(FsRenameArgs {
                uri: created_file.uri.clone(),
                new_name: "guide.md".to_string(),
            })
            .unwrap();
        assert_eq!(renamed.name, "guide.md");
        assert_eq!(storage.recent_uris(), vec![renamed.uri.clone()]);

        // Unsupported Recycle Bin must NEVER delete permanently.
        let trash_res = engine
            .fs_delete_args(FsDeleteArgs {
                uris: vec![renamed.uri.clone()],
                permanent: false,
                request_id: None,
            })
            .unwrap();
        assert_eq!(trash_res.status, FsDeleteStatus::TrashUnsupported);
        assert!(dir.join("docs").join("guide.md").exists());

        // Permanent delete reports partial failures cleanly.
        let missing_uri = format!("{}missing.txt", created_dir.uri);
        let perm_res = engine
            .fs_delete_args(FsDeleteArgs {
                uris: vec![renamed.uri.clone(), missing_uri],
                permanent: true,
                request_id: None,
            })
            .unwrap();
        assert_eq!(perm_res.status, FsDeleteStatus::Completed);
        assert!(!perm_res.trashed);
        assert_eq!(perm_res.deleted, vec![renamed.uri]);
        assert_eq!(perm_res.failed.len(), 1);
        assert!(!dir.join("docs").join("guide.md").exists());

        // Pre-cancelled delete performs zero removals.
        let keep_file = engine
            .fs_create_file_args(FsCreateFileArgs {
                parent_uri: created_dir.uri,
                name: "keep.txt".to_string(),
                initial_text: None,
            })
            .unwrap();
        engine.request_cancel(77);
        let cancelled = engine
            .fs_delete_args(FsDeleteArgs {
                uris: vec![keep_file.uri],
                permanent: true,
                request_id: Some(77),
            })
            .unwrap();
        assert_eq!(cancelled.status, FsDeleteStatus::Cancelled);
        assert!(dir.join("docs").join("keep.txt").exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fs_delete_trashed_emits_deleted_with_trashed_flag() {
        let dir =
            std::env::temp_dir().join(format!("omniview_engine_trash_ok_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("sample.txt");
        std::fs::write(&file, b"abc").unwrap();
        let uri = omniview_vfs::uri_from_local_path(&file).unwrap();
        let ui_events = Arc::new(Mutex::new(Vec::new()));
        let engine = OmniViewEngine::builder(
            Arc::new(TestHost::with_trash(dir.clone(), TrashOutcome::Trashed)),
            Arc::new(CapturingSink(Arc::clone(&ui_events))),
        )
        .unwrap()
        .build();

        let res = engine
            .fs_delete_args(FsDeleteArgs {
                uris: vec![uri.as_str().to_string()],
                permanent: false,
                request_id: None,
            })
            .unwrap();
        assert_eq!(res.status, FsDeleteStatus::Completed);
        assert!(res.trashed);
        assert_eq!(res.deleted.len(), 1);
        assert_eq!(res.op_ids.len(), 1);
        let ui = ui_events.lock().unwrap();
        assert!(matches!(
            ui.last(),
            Some(EngineEvent::ResourceMutated {
                kind: ResourceMutationKind::Deleted,
                trashed: true,
                ..
            })
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ephemeral_memory_uri_rejects_write_ports() {
        let dir =
            std::env::temp_dir().join(format!("omniview_engine_mem_ro_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let engine =
            OmniViewEngine::builder(Arc::new(TestHost::new(dir.clone())), Arc::new(NullSink))
                .unwrap()
                .build();
        let mem = ResourceUri::parse("memory://ephemeral/x.txt").unwrap();
        assert!(engine.vfs_writer(&mem).is_err());
        assert!(engine.vfs_file_ops(&mem).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
