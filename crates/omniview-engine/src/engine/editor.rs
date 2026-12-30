use super::OmniViewEngine;
use omniview_core::{
    AppError, DomainEvent, EditorCloseDraftArgs, EditorCreateDraftArgs, EditorDiffWithDiskArgs,
    EditorDiffWithDiskResult, EditorDiscardRecoveryArgs, EditorFormatJsonArgs,
    EditorFormatJsonResult, EditorFsPort, EditorOpenFileArgs, EditorRecoveryItem,
    EditorRecoveryWriteArgs, EditorRenderMarkdownArgs, EditorRenderMarkdownResult, EditorSaveArgs,
    EditorSaveAsArgs, EditorSavePastedImageResult, EditorSaveResult, EditorSaveStatus,
    EditorSessionSnapshot, EditorValidateConfigArgs, EditorValidateConfigResult, EngineEvent,
    LiveResourceStat, ResourceHandle, ResourceMutationKind, ResourceUri, VfsEntry,
};
use omniview_vfs::VfsRouter;
use std::sync::Arc;

/// Adapts [`VfsRouter`] to the headless [`EditorFsPort`] trait injected into
/// `omniview-editor-text` by the composition root.
pub struct VfsEditorFsAdapter {
    vfs: Arc<VfsRouter>,
}

impl VfsEditorFsAdapter {
    pub fn new(vfs: Arc<VfsRouter>) -> Self {
        Self { vfs }
    }
}

impl EditorFsPort for VfsEditorFsAdapter {
    fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError> {
        self.vfs.stat(uri)
    }

    fn open_read(&self, uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError> {
        self.vfs.open_read(uri)
    }

    fn create_atomic(&self, uri: &ResourceUri, bytes: &[u8]) -> Result<LiveResourceStat, AppError> {
        self.vfs.writer_for(uri)?.create_atomic(uri, bytes)
    }

    fn write_atomic(
        &self,
        uri: &ResourceUri,
        bytes: &[u8],
        expected_stat: Option<&LiveResourceStat>,
    ) -> Result<LiveResourceStat, AppError> {
        self.vfs
            .writer_for(uri)?
            .write_atomic(uri, expected_stat.cloned(), bytes)
    }

    fn list_dir(&self, dir_uri: &ResourceUri) -> Result<Vec<VfsEntry>, AppError> {
        self.vfs.list_dir(dir_uri)
    }

    fn ensure_dir(&self, parent_uri: &ResourceUri, name: &str) -> Result<ResourceUri, AppError> {
        let base = parent_uri.canonical_directory()?;
        let ops = self.vfs.file_ops_for(&base)?;
        match ops.create_dir(&base, name) {
            Ok(entry) => Ok(entry.uri),
            Err(err)
                if err.params.get("reason").and_then(|v| v.as_str()) == Some("already_exists") =>
            {
                let existing = base.resolve_relative(name)?.canonical_directory()?;
                let stat = self.vfs.stat(&existing)?;
                if stat.kind != omniview_core::ResourceKind::Directory {
                    return Err(AppError::already_exists(existing.as_str()));
                }
                Ok(existing)
            }
            Err(err) => Err(err),
        }
    }

    fn delete_file(&self, uri: &ResourceUri) -> Result<(), AppError> {
        let cancel = omniview_core::CancelToken::new();
        self.vfs.file_ops_for(uri)?.delete_permanent(uri, &cancel)
    }
}

impl OmniViewEngine {
    fn require_text_editor(&self) -> Result<&Arc<dyn omniview_core::TextEditorPort>, AppError> {
        self.text_editor
            .as_ref()
            .ok_or_else(|| AppError::unsupported_operation("text_editor"))
    }

    pub fn editor_open_file_args(
        &self,
        args: EditorOpenFileArgs,
    ) -> Result<EditorSessionSnapshot, AppError> {
        self.require_text_editor()?.open_file(args)
    }

    pub fn editor_create_draft_args(
        &self,
        args: EditorCreateDraftArgs,
    ) -> Result<EditorSessionSnapshot, AppError> {
        self.require_text_editor()?.create_draft(args)
    }

    pub fn editor_save_args(&self, args: EditorSaveArgs) -> Result<EditorSaveResult, AppError> {
        let draft_id = args.draft_id.clone();
        let result = self.require_text_editor()?.save(args)?;
        if result.status == EditorSaveStatus::Saved {
            if let Ok(saved_uri) = ResourceUri::parse(&result.uri) {
                self.event_bus.publish(&DomainEvent::DocumentContentSaved {
                    uri: saved_uri.clone(),
                    draft_id,
                    size_bytes: result.size_bytes,
                });
                self.sink.emit(EngineEvent::DocumentContentSaved {
                    uri: saved_uri,
                    size_bytes: result.size_bytes,
                });
            }
        }
        Ok(result)
    }

    pub fn editor_save_as_args(
        &self,
        args: EditorSaveAsArgs,
    ) -> Result<EditorSaveResult, AppError> {
        let draft_id = args.draft_id.clone();
        let target_uri = ResourceUri::parse(&args.target_uri)?;
        let existed = self.vfs.stat(&target_uri).is_ok();
        let result = self.require_text_editor()?.save_as(args)?;
        if result.status == EditorSaveStatus::Saved {
            if !existed {
                let _ = self.record_resource_mutation(
                    ResourceMutationKind::Created,
                    target_uri.clone(),
                    None,
                    false,
                    false,
                );
            }
            self.event_bus.publish(&DomainEvent::DocumentContentSaved {
                uri: target_uri.clone(),
                draft_id,
                size_bytes: result.size_bytes,
            });
            self.sink.emit(EngineEvent::DocumentContentSaved {
                uri: target_uri,
                size_bytes: result.size_bytes,
            });
        }
        Ok(result)
    }

    pub fn editor_diff_with_disk_args(
        &self,
        args: EditorDiffWithDiskArgs,
    ) -> Result<EditorDiffWithDiskResult, AppError> {
        self.require_text_editor()?.diff_with_disk(args)
    }

    pub fn editor_write_recovery_args(
        &self,
        args: EditorRecoveryWriteArgs,
    ) -> Result<(), AppError> {
        self.require_text_editor()?.write_recovery(args)
    }

    pub fn editor_list_recoveries(&self) -> Result<Vec<EditorRecoveryItem>, AppError> {
        self.require_text_editor()?.list_recoveries()
    }

    pub fn editor_discard_recovery_args(
        &self,
        args: EditorDiscardRecoveryArgs,
    ) -> Result<(), AppError> {
        self.require_text_editor()?.discard_recovery(&args.draft_id)
    }

    pub fn editor_close_draft_args(&self, args: EditorCloseDraftArgs) -> Result<(), AppError> {
        self.require_text_editor()?.close_draft(&args.draft_id)
    }

    pub fn editor_validate_config_args(
        &self,
        args: EditorValidateConfigArgs,
    ) -> Result<EditorValidateConfigResult, AppError> {
        self.require_text_editor()?.validate_config(args)
    }

    pub fn editor_format_json_args(
        &self,
        args: EditorFormatJsonArgs,
    ) -> Result<EditorFormatJsonResult, AppError> {
        self.require_text_editor()?.format_json(args)
    }

    pub fn editor_render_markdown_preview_args(
        &self,
        args: EditorRenderMarkdownArgs,
    ) -> Result<EditorRenderMarkdownResult, AppError> {
        self.require_text_editor()?.render_markdown_preview(args)
    }

    pub fn editor_save_pasted_image(
        &self,
        doc_uri: &str,
        bytes: &[u8],
    ) -> Result<EditorSavePastedImageResult, AppError> {
        let res = self
            .require_text_editor()?
            .save_pasted_image(doc_uri, bytes)?;
        if let Ok(saved_uri) = ResourceUri::parse(&res.uri) {
            let _ = self.record_resource_mutation(
                ResourceMutationKind::Created,
                saved_uri,
                None,
                false,
                false,
            );
        }
        Ok(res)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::kernel_tests_support::NullSink;
    use omniview_core::{
        EditorEncoding, EditorLineEnding, FormFactor, PlatformHost, PlatformKind, PluginPolicy,
        TextEditorPort, TrashOutcome, VfsProvider,
    };
    use std::sync::Mutex;

    struct TestHost(std::path::PathBuf);
    impl PlatformHost for TestHost {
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
            "dev-ed"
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
        fn register_platform_vfs_providers(&self) -> Vec<Box<dyn VfsProvider>> {
            Vec::new()
        }
        fn trash_delete(&self, _uris: &[ResourceUri]) -> Result<TrashOutcome, AppError> {
            Ok(TrashOutcome::Unsupported)
        }
    }

    #[derive(Default)]
    struct StubEditor {
        mutations: Mutex<Vec<(ResourceMutationKind, String, Option<String>)>>,
    }
    impl TextEditorPort for StubEditor {
        fn open_file(&self, args: EditorOpenFileArgs) -> Result<EditorSessionSnapshot, AppError> {
            Ok(EditorSessionSnapshot {
                draft_id: "d-1".to_string(),
                uri: Some(args.uri),
                title: "demo.txt".to_string(),
                content: "abc".to_string(),
                encoding: EditorEncoding::Utf8,
                line_ending: EditorLineEnding::Lf,
                mixed_line_endings: false,
                baseline: None,
                initial_line: args.initial_line,
                size_bytes: 3,
            })
        }
        fn create_draft(
            &self,
            _args: EditorCreateDraftArgs,
        ) -> Result<EditorSessionSnapshot, AppError> {
            Err(AppError::internal("unused"))
        }
        fn save(&self, args: EditorSaveArgs) -> Result<EditorSaveResult, AppError> {
            Ok(EditorSaveResult {
                status: EditorSaveStatus::Saved,
                uri: "file:///D:/work/demo.txt".to_string(),
                title: "demo.txt".to_string(),
                size_bytes: args.content.len() as u64,
                baseline: None,
                conflict_diff: Vec::new(),
                conflict_truncated: false,
            })
        }
        fn save_as(&self, args: EditorSaveAsArgs) -> Result<EditorSaveResult, AppError> {
            Ok(EditorSaveResult {
                status: EditorSaveStatus::Saved,
                uri: args.target_uri,
                title: "copy.txt".to_string(),
                size_bytes: args.content.len() as u64,
                baseline: None,
                conflict_diff: Vec::new(),
                conflict_truncated: false,
            })
        }
        fn write_recovery(&self, _args: EditorRecoveryWriteArgs) -> Result<(), AppError> {
            Ok(())
        }
        fn list_recoveries(&self) -> Result<Vec<EditorRecoveryItem>, AppError> {
            Ok(Vec::new())
        }
        fn discard_recovery(&self, _draft_id: &str) -> Result<(), AppError> {
            Ok(())
        }
        fn close_draft(&self, _draft_id: &str) -> Result<(), AppError> {
            Ok(())
        }
        fn on_resource_mutated(
            &self,
            kind: ResourceMutationKind,
            old_uri: &ResourceUri,
            target_uri: Option<&ResourceUri>,
            _is_dir: bool,
        ) {
            self.mutations.lock().unwrap().push((
                kind,
                old_uri.as_str().to_string(),
                target_uri.map(|u| u.as_str().to_string()),
            ));
        }
        fn validate_config(
            &self,
            _args: EditorValidateConfigArgs,
        ) -> Result<EditorValidateConfigResult, AppError> {
            Ok(EditorValidateConfigResult {
                valid: true,
                diagnostics: Vec::new(),
            })
        }
        fn format_json(
            &self,
            _args: EditorFormatJsonArgs,
        ) -> Result<EditorFormatJsonResult, AppError> {
            Err(AppError::internal("unused"))
        }
        fn render_markdown_preview(
            &self,
            _args: EditorRenderMarkdownArgs,
        ) -> Result<EditorRenderMarkdownResult, AppError> {
            Ok(EditorRenderMarkdownResult {
                html: String::new(),
                block_count: 0,
            })
        }
        fn save_pasted_image(
            &self,
            _doc_uri: &str,
            _bytes: &[u8],
        ) -> Result<EditorSavePastedImageResult, AppError> {
            Err(AppError::internal("unused"))
        }
    }

    #[test]
    fn engine_delegates_editor_commands_and_forwards_resource_mutations() {
        let dir =
            std::env::temp_dir().join(format!("omniview_engine_ed_port_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let stub = Arc::new(StubEditor::default());
        let engine = OmniViewEngine::builder(Arc::new(TestHost(dir.clone())), Arc::new(NullSink))
            .unwrap()
            .with_text_editor(Arc::clone(&stub) as Arc<dyn TextEditorPort>)
            .build();

        let snap = engine
            .editor_open_file_args(EditorOpenFileArgs {
                uri: "file:///D:/work/demo.txt".to_string(),
                preferred_encoding: None,
                initial_line: Some(12),
            })
            .unwrap();
        assert_eq!(snap.draft_id, "d-1");
        assert_eq!(snap.initial_line, Some(12));

        let old_uri = ResourceUri::parse("file:///D:/work/demo.txt").unwrap();
        let new_uri = ResourceUri::parse("file:///D:/work/renamed.txt").unwrap();
        engine
            .record_resource_mutation(
                ResourceMutationKind::Renamed,
                old_uri,
                Some(new_uri),
                false,
                false,
            )
            .unwrap();

        let muts = stub.mutations.lock().unwrap();
        assert_eq!(muts.len(), 1);
        assert_eq!(muts[0].0, ResourceMutationKind::Renamed);
        assert_eq!(muts[0].2.as_deref(), Some("file:///D:/work/renamed.txt"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn editor_save_and_save_as_publish_document_content_saved() {
        use omniview_core::{DomainEvent, DomainEventSubscriber, EventSink};
        struct RecordingSub(Arc<Mutex<Vec<DomainEvent>>>);
        impl DomainEventSubscriber for RecordingSub {
            fn on_event(&self, event: &DomainEvent) {
                self.0.lock().unwrap().push(event.clone());
            }
        }
        struct RecordingSink(Arc<Mutex<Vec<EngineEvent>>>);
        impl EventSink for RecordingSink {
            fn emit(&self, event: EngineEvent) {
                self.0.lock().unwrap().push(event);
            }
        }

        let dir = std::env::temp_dir().join(format!(
            "omniview_engine_ed_saved_evt_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let events = Arc::new(Mutex::new(Vec::new()));
        let ui_events = Arc::new(Mutex::new(Vec::new()));
        let stub = Arc::new(StubEditor::default());
        let engine = OmniViewEngine::builder(
            Arc::new(TestHost(dir.clone())),
            Arc::new(RecordingSink(Arc::clone(&ui_events))),
        )
        .unwrap()
        .with_text_editor(stub as Arc<dyn TextEditorPort>)
        .subscribe_domain_events(Arc::new(RecordingSub(Arc::clone(&events))))
        .build();

        engine
            .editor_save_args(EditorSaveArgs {
                draft_id: "d-save".to_string(),
                content: "hello".to_string(),
                encoding: EditorEncoding::Utf8,
                line_ending: EditorLineEnding::Lf,
                force_overwrite: false,
                normalize_line_endings: None,
            })
            .unwrap();
        engine
            .editor_save_as_args(EditorSaveAsArgs {
                draft_id: "d-save-as".to_string(),
                target_uri: "file:///D:/work/copy.txt".to_string(),
                content: "world!".to_string(),
                encoding: EditorEncoding::Utf8,
                line_ending: EditorLineEnding::Lf,
                force_overwrite: false,
                normalize_line_endings: None,
            })
            .unwrap();

        let recorded = events.lock().unwrap();
        let saved_events: Vec<_> = recorded
            .iter()
            .filter_map(|e| match e {
                DomainEvent::DocumentContentSaved {
                    uri,
                    draft_id,
                    size_bytes,
                } => Some((uri.as_str(), draft_id.as_str(), *size_bytes)),
                _ => None,
            })
            .collect();
        assert_eq!(
            saved_events,
            vec![
                ("file:///D:/work/demo.txt", "d-save", 5),
                ("file:///D:/work/copy.txt", "d-save-as", 6),
            ]
        );
        let emitted = ui_events.lock().unwrap();
        let engine_saved: Vec<_> = emitted
            .iter()
            .filter_map(|e| match e {
                EngineEvent::DocumentContentSaved { uri, size_bytes } => {
                    Some((uri.as_str(), *size_bytes))
                }
                _ => None,
            })
            .collect();
        assert_eq!(
            engine_saved,
            vec![
                ("file:///D:/work/demo.txt", 5),
                ("file:///D:/work/copy.txt", 6),
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
