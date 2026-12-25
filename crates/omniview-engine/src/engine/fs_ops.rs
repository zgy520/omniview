use super::OmniViewEngine;
use omniview_core::{
    AppError, DomainEvent, EngineEvent, ResourceMutationKind, ResourceUri, TrashOutcome,
    VfsFileOps, VfsWriter,
};
use std::sync::atomic::Ordering;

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

    struct TestHost(std::path::PathBuf);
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
            omniview_vfs::uri_from_local_path(&self.0)
        }
        fn cache_dir_uri(&self) -> Result<ResourceUri, AppError> {
            omniview_vfs::uri_from_local_path(&self.0)
        }
        fn plugin_dir_uri(&self) -> Result<ResourceUri, AppError> {
            omniview_vfs::uri_from_local_path(&self.0)
        }
        fn log_dir_uri(&self) -> Result<ResourceUri, AppError> {
            omniview_vfs::uri_from_local_path(&self.0)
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
    }

    #[test]
    fn record_resource_mutation_assigns_monotonic_ids_relocates_and_broadcasts() {
        let dir =
            std::env::temp_dir().join(format!("omniview_engine_fs_ops_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let ui_events = Arc::new(Mutex::new(Vec::new()));
        let domain_events = Arc::new(Mutex::new(Vec::new()));
        let sink: Arc<dyn EventSink> = Arc::new(CapturingSink(Arc::clone(&ui_events)));
        let host: Arc<dyn omniview_core::PlatformHost> = Arc::new(TestHost(dir.clone()));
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
        let _ = NullSink;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ephemeral_memory_uri_rejects_write_ports() {
        let dir =
            std::env::temp_dir().join(format!("omniview_engine_mem_ro_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let engine = OmniViewEngine::builder(Arc::new(TestHost(dir.clone())), Arc::new(NullSink))
            .unwrap()
            .build();
        let mem = ResourceUri::parse("memory://ephemeral/x.txt").unwrap();
        assert!(engine.vfs_writer(&mem).is_err());
        assert!(engine.vfs_file_ops(&mem).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
