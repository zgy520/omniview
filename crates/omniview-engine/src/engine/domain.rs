use super::OmniViewEngine;
use omniview_core::{
    AppError, CancelToken, DomainInvokeContext, EditorCloseDraftArgs, EditorCreateDraftArgs,
    EditorDiffWithDiskArgs, EditorDiscardRecoveryArgs, EditorFormatJsonArgs, EditorOpenFileArgs,
    EditorRecoveryWriteArgs, EditorRenderMarkdownArgs, EditorSaveArgs, EditorSaveAsArgs,
    EditorValidateConfigArgs, NotesAppendDocRefArgs, NotesCheckSourcesArgs,
    NotesCreateNotebookArgs, NotesCreatePageArgs, NotesCreateSectionArgs, NotesDeleteNotebookArgs,
    NotesDeletePageArgs, NotesDeleteSectionArgs, NotesDuplicatePageArgs,
    NotesEnsureDefaultPageArgs, NotesExportMarkdownArgs, NotesExportOvnoteArgs,
    NotesImportOvnoteArgs, NotesIngestFileUriArgs, NotesListReferencesArgs, NotesLoadPageArgs,
    NotesMovePageArgs, NotesMoveSectionArgs, NotesProbeFileUriArgs,
    NotesRegisterLinkedAttachmentArgs, NotesRelinkSourceArgs, NotesRenameNotebookArgs,
    NotesRenamePageArgs, NotesRenameSectionArgs, NotesReorderPagesArgs, NotesReorderSectionsArgs,
    NotesRestoreNotebookArgs, NotesRestorePageArgs, NotesRestoreSectionArgs,
    NotesSavePagePatchArgs, NotesSearchNotebookArgs,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// JSON arguments at the unified `domain_invoke` microkernel boundary.
#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DomainInvokeArgs {
    pub domain: String,
    pub action: String,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub payload: Option<Value>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub request_id: Option<u64>,
}

impl DomainInvokeArgs {
    pub const COMMAND: &'static str = "domain_invoke";
}

fn decode_args<T: for<'de> Deserialize<'de>>(
    domain: &str,
    action: &str,
    payload: Value,
) -> Result<T, AppError> {
    serde_json::from_value(payload)
        .map_err(|err| AppError::internal(format!("invalid payload for {domain}.{action}: {err}")))
}

fn encode_result<T: Serialize>(domain: &str, action: &str, value: T) -> Result<Value, AppError> {
    serde_json::to_value(value)
        .map_err(|err| AppError::internal(format!("failed to serialize {domain}.{action}: {err}")))
}

impl OmniViewEngine {
    /// Lists all active domain IDs (built-in pillars + dynamically registered services).
    pub fn list_domains(&self) -> Vec<String> {
        let mut domains = vec!["fs".to_string()];
        if self.text_editor.is_some() {
            domains.push("editor".to_string());
        }
        if self.notes.is_some() {
            domains.push("notes".to_string());
        }
        for id in self.domain_services.keys() {
            if !domains.iter().any(|existing| existing == id) {
                domains.push(id.clone());
            }
        }
        domains.sort();
        domains
    }

    pub fn domain_invoke_args(&self, args: DomainInvokeArgs) -> Result<Value, AppError> {
        self.domain_invoke(
            &args.domain,
            &args.action,
            args.payload.unwrap_or(Value::Null),
            args.request_id.unwrap_or(0),
        )
    }

    /// Unified polymorphic dispatch outlet for non-document domain commands (`fs`, `editor`,
    /// `notes`, and any extension registered via [`EngineBuilder::register_domain_service`]).
    pub fn domain_invoke(
        &self,
        domain: &str,
        action: &str,
        payload: Value,
        request_id: u64,
    ) -> Result<Value, AppError> {
        let cancel = if request_id > 0 {
            self.register_cancellable_task(request_id)
        } else {
            CancelToken::new()
        };
        let ctx = DomainInvokeContext {
            request_id,
            cancel: &cancel,
        };

        if let Some(service) = self.domain_services.get(domain) {
            return service.invoke(action, payload, &ctx);
        }

        match domain {
            "fs" => self.dispatch_fs_domain(action, payload, &ctx),
            "editor" => self.dispatch_editor_domain(action, payload),
            "notes" => self.dispatch_notes_domain(action, payload),
            _ => Err(AppError::unsupported_operation(&format!(
                "{domain}.{action}"
            ))),
        }
    }

    /// Zero-Base64 unified binary dispatch outlet for domain commands carrying raw bytes.
    pub fn domain_invoke_binary(
        &self,
        domain: &str,
        action: &str,
        header: Value,
        bytes: &[u8],
        request_id: u64,
    ) -> Result<Value, AppError> {
        let cancel = if request_id > 0 {
            self.register_cancellable_task(request_id)
        } else {
            CancelToken::new()
        };
        let ctx = DomainInvokeContext {
            request_id,
            cancel: &cancel,
        };

        if let Some(service) = self.domain_services.get(domain) {
            return service.invoke_binary(action, header, bytes, &ctx);
        }

        let header_str = |camel: &str, snake: &str| -> Option<String> {
            header
                .get(camel)
                .or_else(|| header.get(snake))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        };

        match (domain, action) {
            ("editor", "save_pasted_image") => {
                let doc_uri = header_str("docUri", "doc_uri")
                    .ok_or_else(|| AppError::internal("missing doc_uri in header"))?;
                encode_result(
                    domain,
                    action,
                    self.editor_save_pasted_image(&doc_uri, bytes)?,
                )
            }
            ("notes", "ingest_attachment") => {
                let page_id = header_str("pageId", "page_id")
                    .ok_or_else(|| AppError::internal("missing page_id in header"))?;
                let mime = header_str("mime", "mime")
                    .ok_or_else(|| AppError::internal("missing mime in header"))?;
                encode_result(
                    domain,
                    action,
                    self.notes_ingest_managed_attachment(&page_id, &mime, bytes)?,
                )
            }
            ("notes", "append_image_block") => {
                let page_id = header_str("pageId", "page_id");
                let mime = header_str("mime", "mime")
                    .ok_or_else(|| AppError::internal("missing mime in header"))?;
                let caption = header_str("caption", "caption");
                let defaults = NotesEnsureDefaultPageArgs {
                    default_notebook_title: header_str(
                        "defaultNotebookTitle",
                        "default_notebook_title",
                    )
                    .unwrap_or_default(),
                    default_section_title: header_str(
                        "defaultSectionTitle",
                        "default_section_title",
                    )
                    .unwrap_or_default(),
                    default_page_title: header_str("defaultPageTitle", "default_page_title")
                        .unwrap_or_default(),
                };
                encode_result(
                    domain,
                    action,
                    self.notes_append_image_bytes(
                        page_id.as_deref(),
                        defaults,
                        &mime,
                        bytes,
                        caption.as_deref(),
                    )?,
                )
            }
            _ => Err(AppError::unsupported_operation(&format!(
                "{domain}.{action}"
            ))),
        }
    }

    fn dispatch_fs_domain(
        &self,
        action: &str,
        payload: Value,
        ctx: &DomainInvokeContext<'_>,
    ) -> Result<Value, AppError> {
        match action {
            "create_file" => encode_result(
                "fs",
                action,
                self.fs_create_file_args(decode_args("fs", action, payload)?)?,
            ),
            "create_dir" => encode_result(
                "fs",
                action,
                self.fs_create_dir_args(decode_args("fs", action, payload)?)?,
            ),
            "rename" => encode_result(
                "fs",
                action,
                self.fs_rename_args(decode_args("fs", action, payload)?)?,
            ),
            "delete" => encode_result(
                "fs",
                action,
                self.fs_delete_with_cancel(decode_args("fs", action, payload)?, ctx.cancel)?,
            ),
            "transfer" => encode_result(
                "fs",
                action,
                self.fs_transfer_with_cancel(decode_args("fs", action, payload)?, ctx.cancel)?,
            ),
            "compress_zip" => encode_result(
                "fs",
                action,
                self.fs_compress_zip_with_cancel(decode_args("fs", action, payload)?, ctx.cancel)?,
            ),
            "extract_zip" => encode_result(
                "fs",
                action,
                self.fs_extract_zip_with_cancel(decode_args("fs", action, payload)?, ctx.cancel)?,
            ),
            _ => Err(AppError::unsupported_operation(&format!("fs.{action}"))),
        }
    }

    fn dispatch_editor_domain(&self, action: &str, payload: Value) -> Result<Value, AppError> {
        match action {
            "open_file" => encode_result(
                "editor",
                action,
                self.editor_open_file_args(decode_args::<EditorOpenFileArgs>(
                    "editor", action, payload,
                )?)?,
            ),
            "create_draft" => encode_result(
                "editor",
                action,
                self.editor_create_draft_args(decode_args::<EditorCreateDraftArgs>(
                    "editor", action, payload,
                )?)?,
            ),
            "save" => encode_result(
                "editor",
                action,
                self.editor_save_args(decode_args::<EditorSaveArgs>("editor", action, payload)?)?,
            ),
            "save_as" => encode_result(
                "editor",
                action,
                self.editor_save_as_args(decode_args::<EditorSaveAsArgs>(
                    "editor", action, payload,
                )?)?,
            ),
            "diff_with_disk" => encode_result(
                "editor",
                action,
                self.editor_diff_with_disk_args(decode_args::<EditorDiffWithDiskArgs>(
                    "editor", action, payload,
                )?)?,
            ),
            "write_recovery" => {
                self.editor_write_recovery_args(decode_args::<EditorRecoveryWriteArgs>(
                    "editor", action, payload,
                )?)?;
                Ok(Value::Null)
            }
            "list_recoveries" => encode_result("editor", action, self.editor_list_recoveries()?),
            "discard_recovery" => {
                self.editor_discard_recovery_args(decode_args::<EditorDiscardRecoveryArgs>(
                    "editor", action, payload,
                )?)?;
                Ok(Value::Null)
            }
            "close_draft" => {
                self.editor_close_draft_args(decode_args::<EditorCloseDraftArgs>(
                    "editor", action, payload,
                )?)?;
                Ok(Value::Null)
            }
            "validate_config" => encode_result(
                "editor",
                action,
                self.editor_validate_config_args(decode_args::<EditorValidateConfigArgs>(
                    "editor", action, payload,
                )?)?,
            ),
            "format_json" => encode_result(
                "editor",
                action,
                self.editor_format_json_args(decode_args::<EditorFormatJsonArgs>(
                    "editor", action, payload,
                )?)?,
            ),
            "render_markdown_preview" => encode_result(
                "editor",
                action,
                self.editor_render_markdown_preview_args(decode_args::<EditorRenderMarkdownArgs>(
                    "editor", action, payload,
                )?)?,
            ),
            _ => Err(AppError::unsupported_operation(&format!("editor.{action}"))),
        }
    }

    fn dispatch_notes_domain(&self, action: &str, payload: Value) -> Result<Value, AppError> {
        match action {
            "list_tree" => encode_result("notes", action, self.notes_list_tree()?),
            "ensure_default_page" => encode_result(
                "notes",
                action,
                self.notes_ensure_default_page_args(decode_args::<NotesEnsureDefaultPageArgs>(
                    "notes", action, payload,
                )?)?,
            ),
            "create_notebook" => encode_result(
                "notes",
                action,
                self.notes_create_notebook_args(decode_args::<NotesCreateNotebookArgs>(
                    "notes", action, payload,
                )?)?,
            ),
            "rename_notebook" => encode_result(
                "notes",
                action,
                self.notes_rename_notebook_args(decode_args::<NotesRenameNotebookArgs>(
                    "notes", action, payload,
                )?)?,
            ),
            "delete_notebook" => {
                self.notes_delete_notebook_args(decode_args::<NotesDeleteNotebookArgs>(
                    "notes", action, payload,
                )?)?;
                Ok(Value::Null)
            }
            "create_section" => encode_result(
                "notes",
                action,
                self.notes_create_section_args(decode_args::<NotesCreateSectionArgs>(
                    "notes", action, payload,
                )?)?,
            ),
            "rename_section" => encode_result(
                "notes",
                action,
                self.notes_rename_section_args(decode_args::<NotesRenameSectionArgs>(
                    "notes", action, payload,
                )?)?,
            ),
            "delete_section" => {
                self.notes_delete_section_args(decode_args::<NotesDeleteSectionArgs>(
                    "notes", action, payload,
                )?)?;
                Ok(Value::Null)
            }
            "create_page" => encode_result(
                "notes",
                action,
                self.notes_create_page_args(decode_args::<NotesCreatePageArgs>(
                    "notes", action, payload,
                )?)?,
            ),
            "rename_page" => encode_result(
                "notes",
                action,
                self.notes_rename_page_args(decode_args::<NotesRenamePageArgs>(
                    "notes", action, payload,
                )?)?,
            ),
            "delete_page" => {
                self.notes_delete_page_args(decode_args::<NotesDeletePageArgs>(
                    "notes", action, payload,
                )?)?;
                Ok(Value::Null)
            }
            "reorder_sections" => {
                self.notes_reorder_sections_args(decode_args::<NotesReorderSectionsArgs>(
                    "notes", action, payload,
                )?)?;
                Ok(Value::Null)
            }
            "move_section" => encode_result(
                "notes",
                action,
                self.notes_move_section_args(decode_args::<NotesMoveSectionArgs>(
                    "notes", action, payload,
                )?)?,
            ),
            "reorder_pages" => {
                self.notes_reorder_pages_args(decode_args::<NotesReorderPagesArgs>(
                    "notes", action, payload,
                )?)?;
                Ok(Value::Null)
            }
            "move_page" => encode_result(
                "notes",
                action,
                self.notes_move_page_args(decode_args::<NotesMovePageArgs>(
                    "notes", action, payload,
                )?)?,
            ),
            "duplicate_page" => encode_result(
                "notes",
                action,
                self.notes_duplicate_page_args(decode_args::<NotesDuplicatePageArgs>(
                    "notes", action, payload,
                )?)?,
            ),
            "list_trash" => encode_result("notes", action, self.notes_list_trash()?),
            "empty_trash" => encode_result("notes", action, self.notes_empty_trash()?),
            "restore_notebook" => {
                self.notes_restore_notebook_args(decode_args::<NotesRestoreNotebookArgs>(
                    "notes", action, payload,
                )?)?;
                Ok(Value::Null)
            }
            "restore_section" => {
                self.notes_restore_section_args(decode_args::<NotesRestoreSectionArgs>(
                    "notes", action, payload,
                )?)?;
                Ok(Value::Null)
            }
            "restore_page" => {
                self.notes_restore_page_args(decode_args::<NotesRestorePageArgs>(
                    "notes", action, payload,
                )?)?;
                Ok(Value::Null)
            }
            "search_notebook" => encode_result(
                "notes",
                action,
                self.notes_search_notebook_args(decode_args::<NotesSearchNotebookArgs>(
                    "notes", action, payload,
                )?)?,
            ),
            "list_references" => encode_result(
                "notes",
                action,
                self.notes_list_references_args(decode_args::<NotesListReferencesArgs>(
                    "notes", action, payload,
                )?)?,
            ),
            "check_sources" => {
                self.notes_check_sources_args(decode_args::<NotesCheckSourcesArgs>(
                    "notes", action, payload,
                )?)?;
                Ok(Value::Null)
            }
            "relink_source" => encode_result(
                "notes",
                action,
                self.notes_relink_source_args(decode_args::<NotesRelinkSourceArgs>(
                    "notes", action, payload,
                )?)?,
            ),
            "load_page" => encode_result(
                "notes",
                action,
                self.notes_load_page_args(decode_args::<NotesLoadPageArgs>(
                    "notes", action, payload,
                )?)?,
            ),
            "save_page_patch" => {
                self.notes_save_page_patch_args(decode_args::<NotesSavePagePatchArgs>(
                    "notes", action, payload,
                )?)?;
                Ok(Value::Null)
            }
            "register_linked_attachment" => encode_result(
                "notes",
                action,
                self.notes_register_linked_attachment_args(decode_args::<
                    NotesRegisterLinkedAttachmentArgs,
                >(
                    "notes", action, payload
                )?)?,
            ),
            "probe_file_uri" => encode_result(
                "notes",
                action,
                self.notes_probe_file_uri_args(decode_args::<NotesProbeFileUriArgs>(
                    "notes", action, payload,
                )?)?,
            ),
            "ingest_file_uri" => encode_result(
                "notes",
                action,
                self.notes_ingest_file_uri_args(decode_args::<NotesIngestFileUriArgs>(
                    "notes", action, payload,
                )?)?,
            ),
            "append_doc_ref" => encode_result(
                "notes",
                action,
                self.notes_append_doc_ref_args(decode_args::<NotesAppendDocRefArgs>(
                    "notes", action, payload,
                )?)?,
            ),
            "export_ovnote" => encode_result(
                "notes",
                action,
                self.notes_export_ovnote_args(decode_args::<NotesExportOvnoteArgs>(
                    "notes", action, payload,
                )?)?,
            ),
            "import_ovnote" => encode_result(
                "notes",
                action,
                self.notes_import_ovnote_args(decode_args::<NotesImportOvnoteArgs>(
                    "notes", action, payload,
                )?)?,
            ),
            "export_markdown_dir" => encode_result(
                "notes",
                action,
                self.notes_export_markdown_dir_args(decode_args::<NotesExportMarkdownArgs>(
                    "notes", action, payload,
                )?)?,
            ),
            "gc_unreferenced_attachments" => {
                encode_result("notes", action, self.notes_gc_unreferenced_attachments()?)
            }
            _ => Err(AppError::unsupported_operation(&format!("notes.{action}"))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::kernel_tests_support::NullSink;
    use omniview_core::{
        DomainService, ErrorCode, FormFactor, PlatformHost, PlatformKind, PluginPolicy,
        ResourceUri, TrashOutcome, VfsProvider,
    };
    use serde_json::json;
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TestHost(PathBuf);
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
            "dev-domain"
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

    struct EchoKnowledgeService;
    impl DomainService for EchoKnowledgeService {
        fn domain_id(&self) -> &'static str {
            "knowledge"
        }

        fn supported_actions(&self) -> &'static [&'static str] {
            &["ping", "upload_chunk"]
        }

        fn invoke(
            &self,
            action: &str,
            payload: Value,
            ctx: &DomainInvokeContext<'_>,
        ) -> Result<Value, AppError> {
            match action {
                "ping" => Ok(json!({
                    "domain": "knowledge",
                    "request_id": ctx.request_id,
                    "echo": payload,
                })),
                _ => Err(AppError::unsupported_operation(&format!(
                    "knowledge.{action}"
                ))),
            }
        }

        fn invoke_binary(
            &self,
            action: &str,
            header: Value,
            bytes: &[u8],
            ctx: &DomainInvokeContext<'_>,
        ) -> Result<Value, AppError> {
            match action {
                "upload_chunk" => Ok(json!({
                    "request_id": ctx.request_id,
                    "header": header,
                    "len": bytes.len(),
                })),
                _ => Err(AppError::unsupported_operation(&format!(
                    "knowledge.{action}"
                ))),
            }
        }
    }

    fn temp_root(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("omniview_domain_{tag}_{nanos}"));
        std::fs::create_dir_all(&dir).expect("mkdir");
        dir
    }

    #[test]
    fn dispatches_custom_domain_service_and_lists_domains() {
        let root = temp_root("custom");
        let engine = OmniViewEngine::builder(Arc::new(TestHost(root.clone())), Arc::new(NullSink))
            .expect("builder")
            .register_domain_service(Arc::new(EchoKnowledgeService))
            .build();

        let domains = engine.list_domains();
        assert!(domains.contains(&"fs".to_string()));
        assert!(domains.contains(&"knowledge".to_string()));

        let res = engine
            .domain_invoke("knowledge", "ping", json!({"q": "arch"}), 7)
            .expect("knowledge.ping");
        assert_eq!(res["domain"], "knowledge");
        assert_eq!(res["request_id"], 7);
        assert_eq!(res["echo"]["q"], "arch");

        let bin = engine
            .domain_invoke_binary(
                "knowledge",
                "upload_chunk",
                json!({"name": "a.bin"}),
                b"abcde",
                8,
            )
            .expect("knowledge.upload_chunk");
        assert_eq!(bin["len"], 5);
        assert_eq!(bin["request_id"], 8);
        assert_eq!(bin["header"]["name"], "a.bin");

        let err = engine
            .domain_invoke("unknown_domain", "noop", Value::Null, 0)
            .expect_err("unknown domain must fail");
        assert_eq!(err.code, ErrorCode::UnsupportedFormat);
        assert_eq!(err.params["reason"], "unsupported_operation");

        let err2 = engine
            .domain_invoke("fs", "does_not_exist", Value::Null, 0)
            .expect_err("unknown action must fail");
        assert_eq!(err2.code, ErrorCode::UnsupportedFormat);
        assert_eq!(err2.params["reason"], "unsupported_operation");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn dispatches_builtin_fs_domain_create_and_rename() {
        let root = temp_root("fs");
        let engine = OmniViewEngine::builder(Arc::new(TestHost(root.clone())), Arc::new(NullSink))
            .expect("builder")
            .build();

        let parent_uri = omniview_vfs::uri_from_local_path(&root)
            .expect("uri")
            .as_str()
            .to_string();
        let created = engine
            .domain_invoke(
                "fs",
                "create_file",
                json!({
                    "parentUri": parent_uri,
                    "name": "note.txt",
                    "initialText": "hello domain",
                    "opId": 1,
                }),
                0,
            )
            .expect("fs.create_file");
        let created_uri = created["uri"].as_str().expect("created uri");
        assert!(created_uri.ends_with("note.txt"));

        let renamed = engine
            .domain_invoke(
                "fs",
                "rename",
                json!({
                    "uri": created_uri,
                    "newName": "note-renamed.txt",
                    "opId": 2,
                }),
                0,
            )
            .expect("fs.rename");
        assert!(renamed["uri"]
            .as_str()
            .expect("renamed uri")
            .ends_with("note-renamed.txt"));

        let _ = std::fs::remove_dir_all(&root);
    }
}
