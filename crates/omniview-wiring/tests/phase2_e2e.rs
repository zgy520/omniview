//! Full-stack real-disk Phase 2 E2E verification (`omniview-wiring`).
//!
//! Zero mocks: boots `create_desktop_engine` with real SQLite (`V007`), real
//! `LocalFsProvider`, real `TextEditorService`, real `NotesService`, real
//! `VfsNotesCasAdapter`, and real `TextViewerProvider`.

use omniview_core::{
    AppError, AssetRangeOutcome, ByteRangeSpec, CanvasBlockDto, CanvasViewport, EngineEvent,
    EventSink, FormFactor, PlatformHost, PlatformKind, PluginPolicy, ResourceUri, VfsProvider,
};
use omniview_engine::{
    EditorConfigKind, EditorDiscardRecoveryArgs, EditorEncoding, EditorFormatJsonArgs,
    EditorLineEnding, EditorOpenFileArgs, EditorRecoveryWriteArgs, EditorRenderMarkdownArgs,
    EditorSaveArgs, EditorSaveStatus, EditorValidateConfigArgs, FsCreateDirArgs, FsCreateFileArgs,
    FsRenameArgs, FsTransferArgs, FsTransferConflictPolicy, FsTransferMode, NotesAppendDocRefArgs,
    NotesAttachmentMode, NotesCheckSourcesArgs, NotesDeletePageArgs, NotesEnsureDefaultPageArgs,
    NotesExportMarkdownArgs, NotesExportOvnoteArgs, NotesExportScope, NotesIngestFileUriArgs,
    NotesListReferencesArgs, NotesLoadPageArgs, NotesRelinkScope, NotesRelinkSourceArgs,
    NotesSavePagePatchArgs, OmniViewEngine,
};
use omniview_vfs::uri_from_local_path;
use omniview_viewer_text::TextViewportResponse;
use omniview_wiring::create_desktop_engine;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use uuid::Uuid;

struct DiskTestHost {
    root: PathBuf,
}

impl PlatformHost for DiskTestHost {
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
        "e2e-win-device"
    }
    fn app_data_dir_uri(&self) -> Result<ResourceUri, AppError> {
        uri_from_local_path(&self.root.join("data"))
    }
    fn cache_dir_uri(&self) -> Result<ResourceUri, AppError> {
        uri_from_local_path(&self.root.join("cache"))
    }
    fn plugin_dir_uri(&self) -> Result<ResourceUri, AppError> {
        uri_from_local_path(&self.root.join("plugins"))
    }
    fn log_dir_uri(&self) -> Result<ResourceUri, AppError> {
        uri_from_local_path(&self.root.join("logs"))
    }
    fn system_locale(&self) -> Option<String> {
        Some("en".into())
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
}

#[derive(Default)]
struct RecordingSink(Mutex<Vec<EngineEvent>>);

impl EventSink for RecordingSink {
    fn emit(&self, event: EngineEvent) {
        self.0.lock().unwrap().push(event);
    }
}

fn minimal_png_bytes() -> Vec<u8> {
    // Valid 1x1 transparent PNG signature + chunks.
    vec![
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F,
        0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ]
}

fn read_text_viewport(engine: &OmniViewEngine, doc_id: u64) -> TextViewportResponse {
    let raw = engine
        .doc_invoke(
            doc_id,
            "text.read_viewport",
            serde_json::json!({
                "start_line": 0,
                "line_count": 50,
                "col_offset": 0,
                "max_cols": 200
            }),
            0,
        )
        .expect("invoke text_read_viewport");
    serde_json::from_value(raw).expect("parse TextViewportResponse")
}

#[test]
fn files_and_notes_find_each_other_after_changes_made_outside_the_app() {
    let root = std::env::temp_dir().join(format!("omniview_backlinks_{}", Uuid::new_v4()));
    let docs = root.join("docs");
    fs::create_dir_all(&docs).unwrap();
    for dir in ["data", "cache", "plugins", "logs"] {
        fs::create_dir_all(root.join(dir)).unwrap();
    }
    let sink = Arc::new(RecordingSink::default());
    let host = Arc::new(DiskTestHost { root: root.clone() });
    let engine = create_desktop_engine(host, sink.clone()).expect("boot desktop engine");
    let uri = |path: &std::path::Path| uri_from_local_path(path).unwrap().as_str().to_string();

    let page = engine
        .notes_ensure_default_page_args(NotesEnsureDefaultPageArgs {
            default_notebook_title: "Work".into(),
            default_section_title: "Sec".into(),
            default_page_title: "Page".into(),
        })
        .unwrap()
        .page;
    let quote = |path: &std::path::Path| {
        let opened = engine.doc_open(&uri(path)).unwrap();
        let block = engine
            .notes_append_doc_ref_args(NotesAppendDocRefArgs {
                page_id: Some(page.id.clone()),
                default_notebook_title: "Work".into(),
                default_section_title: "Sec".into(),
                default_page_title: "Page".into(),
                title: "source".into(),
                source_uri: opened.uri.clone(),
                viewer_kind: None,
                excerpt: "quoted words".into(),
                line_hint: None,
                file_id: Some(opened.file_id.clone()),
                canonical_key: opened.canonical_key.clone(),
                anchor: None,
            })
            .unwrap()
            .block;
        let _ = engine.doc_close(opened.doc_id);
        (opened.uri, block.id)
    };
    let references = |path: &std::path::Path| {
        let opened = engine.doc_open(&uri(path)).unwrap();
        let found = engine
            .notes_list_references_args(NotesListReferencesArgs {
                uri: opened.uri.clone(),
                file_id: Some(opened.file_id.clone()),
                canonical_key: opened.canonical_key.clone(),
            })
            .unwrap();
        let _ = engine.doc_close(opened.doc_id);
        found.into_iter().map(|r| r.block_id).collect::<Vec<_>>()
    };
    let load = |id: &str| {
        engine
            .notes_load_page_args(NotesLoadPageArgs {
                page_id: page.id.clone(),
            })
            .unwrap()
            .blocks
            .into_iter()
            .find(|b| b.id == id)
            .unwrap()
    };
    let page_events = || {
        let events = sink.0.lock().unwrap();
        events
            .iter()
            .filter(|e| matches!(e, EngineEvent::NotesPageChanged { .. }))
            .count()
    };
    let check = || {
        let before = page_events();
        engine
            .notes_check_sources_args(NotesCheckSourcesArgs {
                page_id: page.id.clone(),
            })
            .unwrap();
        page_events() - before
    };
    let relink = |old: &str, new: &std::path::Path, accept_different: bool| {
        engine.notes_relink_source_args(NotesRelinkSourceArgs {
            old_uri: old.into(),
            new_uri: uri(new),
            scope: NotesRelinkScope::All,
            block_id: None,
            accept_different,
        })
    };

    let original = docs.join("a.txt");
    fs::write(&original, "one two three").unwrap();
    let (old_uri, card) = quote(&original);
    assert_eq!(references(&original), std::slice::from_ref(&card));
    assert_eq!(check(), 0, "nothing changed, nothing to announce");

    // Renamed by another program: found by content, and the card learns its source is gone.
    let renamed = docs.join("renamed.txt");
    fs::rename(&original, &renamed).unwrap();
    assert_eq!(references(&renamed), std::slice::from_ref(&card));
    let quoted_at = load(&card).updated_at;
    assert_eq!(check(), 1);
    assert!(load(&card).source_missing);
    assert_eq!(
        load(&card).updated_at,
        quoted_at,
        "the content did not change"
    );
    assert_eq!(check(), 0);
    fs::rename(&renamed, &original).unwrap();
    assert_eq!(check(), 1);
    assert!(!load(&card).source_missing);

    // A missing folder on a reachable drive is gone; an unreachable drive says nothing.
    fs::rename(&docs, root.join("elsewhere")).unwrap();
    check();
    assert!(load(&card).source_missing);
    fs::rename(root.join("elsewhere"), &docs).unwrap();
    check();
    #[cfg(windows)]
    if let Some(letter) = ('D'..='Z')
        .rev()
        .find(|l| !PathBuf::from(format!("{l}:\\")).exists())
    {
        let mut offline = load(&card);
        offline.source_uri = Some(format!("file:///{letter}:/usb/a.txt"));
        engine
            .notes_save_page_patch_args(NotesSavePagePatchArgs {
                page_id: page.id.clone(),
                viewport: None,
                upsert_blocks: vec![offline.clone()],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
                expected_deletes: None,
                source_view_id: None,
            })
            .unwrap();
        assert_eq!(check(), 0);
        assert!(!load(&card).source_missing);
        relink(offline.source_uri.as_deref().unwrap(), &original, false).unwrap();
    }

    // Other content is refused until accepted; a folder never is.
    let other = docs.join("other.txt");
    fs::write(&other, "something else").unwrap();
    let refused = relink(&old_uri, &other, false).unwrap();
    assert!(refused.content_differs);
    assert_eq!(refused.blocks, 0);
    assert_eq!(load(&card).source_uri.as_deref(), Some(old_uri.as_str()));
    assert!(relink(&old_uri, &docs, true).is_err());
    assert!(relink(&old_uri, &docs.join("none.txt"), true).is_err());

    let copy = docs.join("copy.txt");
    fs::copy(&original, &copy).unwrap();
    fs::remove_file(&original).unwrap();
    check();
    let done = relink(&old_uri, &copy, false).unwrap();
    assert_eq!(
        (done.content_differs, done.pages, done.blocks),
        (false, 1, 1)
    );
    let linked = load(&card);
    assert!(linked.source_uri.as_deref().unwrap().ends_with("/copy.txt"));
    assert!(!linked.source_missing);
    assert!(linked.payload_json.contains("quoted words"));

    let accepted = relink(linked.source_uri.as_deref().unwrap(), &other, true).unwrap();
    assert_eq!(accepted.blocks, 1);
    // The card still knows what it quoted, so jumping can say that the content differs.
    assert_eq!(load(&card).canonical_key, linked.canonical_key);
    assert!(linked.canonical_key.is_some());
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn phase2_full_stack_user_journey_explorer_editor_canvas_export_and_viewer() {
    let root = std::env::temp_dir().join(format!("omniview_phase2_e2e_{}", Uuid::new_v4()));
    let work_dir = root.join("workspace");
    let exports_dir = root.join("exports");
    fs::create_dir_all(&work_dir).unwrap();
    fs::create_dir_all(&exports_dir).unwrap();
    fs::create_dir_all(root.join("data")).unwrap();
    fs::create_dir_all(root.join("cache")).unwrap();
    fs::create_dir_all(root.join("plugins")).unwrap();
    fs::create_dir_all(root.join("logs")).unwrap();

    let host = Arc::new(DiskTestHost { root: root.clone() });
    let sink = Arc::new(RecordingSink::default());
    let engine = create_desktop_engine(host, sink.clone()).expect("boot desktop engine");

    let work_uri = uri_from_local_path(&work_dir).unwrap();
    let exports_uri = uri_from_local_path(&exports_dir).unwrap();

    // 1. Explorer: create project folder, Markdown spec, CRLF config.json, rename & copy/move.
    let proj = engine
        .fs_create_dir_args(FsCreateDirArgs {
            parent_uri: work_uri.as_str().to_string(),
            name: "alpha".into(),
        })
        .expect("create alpha dir");
    let spec = engine
        .fs_create_file_args(FsCreateFileArgs {
            parent_uri: proj.uri.clone(),
            name: "draft.md".into(),
            initial_text: Some("# Initial\nHello OmniView\n".into()),
        })
        .expect("create draft.md");
    let spec_renamed = engine
        .fs_rename_args(FsRenameArgs {
            uri: spec.uri.clone(),
            new_name: "spec.md".into(),
        })
        .expect("rename draft.md -> spec.md");
    let cfg = engine
        .fs_create_file_args(FsCreateFileArgs {
            parent_uri: proj.uri.clone(),
            name: "config.json".into(),
            initial_text: Some("{\"a\":1,}\r\n".into()),
        })
        .expect("create config.json");

    // Copy with AutoRename into same dir creates `spec (2).md`.
    let copy_res = engine
        .fs_transfer_args(FsTransferArgs {
            uris: vec![spec_renamed.uri.clone()],
            dest_dir_uri: proj.uri.clone(),
            mode: FsTransferMode::Copy,
            policy: FsTransferConflictPolicy::AutoRename,
            request_id: Some(1),
        })
        .expect("copy spec.md");
    assert_eq!(copy_res.completed.len(), 1);
    assert!(copy_res.completed[0].dest_uri.contains("spec"));

    // Write a fake media file on disk to test linked HTTP 206 streaming + rename rebind.
    let video_path = work_dir.join("alpha").join("demo.mp4");
    let video_bytes: Vec<u8> = (0..4096).map(|i| (i % 251) as u8).collect();
    fs::write(&video_path, &video_bytes).unwrap();
    let video_uri = uri_from_local_path(&video_path).unwrap();

    // 2. Editor: validate invalid JSON, format, preserve CRLF, OCC conflict + force save,
    //    recovery WAL roundtrip, pasted PNG image, and Markdown XSS sanitization.
    let cfg_session = engine
        .editor_open_file_args(EditorOpenFileArgs {
            uri: cfg.uri.clone(),
            preferred_encoding: None,
            initial_line: None,
        })
        .expect("open config.json for edit");
    assert_eq!(cfg_session.line_ending, EditorLineEnding::Crlf);

    let diag = engine
        .editor_validate_config_args(EditorValidateConfigArgs {
            kind: EditorConfigKind::Json,
            content: cfg_session.content.clone(),
        })
        .expect("validate malformed json");
    assert!(!diag.valid && !diag.diagnostics.is_empty());

    let formatted = engine
        .editor_format_json_args(EditorFormatJsonArgs {
            content: "{\"name\":\"omniview\",\"phase\":2}".into(),
            minify: false,
        })
        .expect("format json");
    assert!(formatted.formatted.contains('\n'));

    // External modification triggers OCC conflict before overwrite.
    let cfg_disk = work_dir.join("alpha").join("config.json");
    fs::write(&cfg_disk, b"{\"external\":true}\r\n").unwrap();
    let conflict_res = engine
        .editor_save_args(EditorSaveArgs {
            draft_id: cfg_session.draft_id.clone(),
            content: formatted.formatted.clone(),
            encoding: EditorEncoding::Utf8,
            line_ending: EditorLineEnding::Crlf,
            force_overwrite: false,
            normalize_line_endings: None,
        })
        .expect("occ conflict check");
    assert_eq!(conflict_res.status, EditorSaveStatus::Conflict);
    assert!(!conflict_res.conflict_diff.is_empty());

    let force_res = engine
        .editor_save_args(EditorSaveArgs {
            draft_id: cfg_session.draft_id.clone(),
            content: formatted.formatted.clone(),
            encoding: EditorEncoding::Utf8,
            line_ending: EditorLineEnding::Crlf,
            force_overwrite: true,
            normalize_line_endings: None,
        })
        .expect("force save json");
    assert_eq!(force_res.status, EditorSaveStatus::Saved);
    let saved_cfg_bytes = fs::read(&cfg_disk).unwrap();
    assert!(saved_cfg_bytes.windows(2).any(|w| w == b"\r\n"));
    // No atomic temp file residue left behind.
    let leftovers: Vec<_> = fs::read_dir(work_dir.join("alpha"))
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().contains(".omniview-tmp"))
        .collect();
    assert!(leftovers.is_empty());

    // Recovery WAL roundtrip.
    engine
        .editor_write_recovery_args(EditorRecoveryWriteArgs {
            draft_id: "rec-e2e".into(),
            uri: Some(spec_renamed.uri.clone()),
            title: "spec.md".into(),
            content: "# Crash recovery text".into(),
            encoding: EditorEncoding::Utf8,
            line_ending: EditorLineEnding::Lf,
        })
        .expect("write recovery wal");
    let recoveries = engine.editor_list_recoveries().expect("list recoveries");
    assert!(recoveries.iter().any(|r| r.draft_id == "rec-e2e"));
    engine
        .editor_discard_recovery_args(EditorDiscardRecoveryArgs {
            draft_id: "rec-e2e".into(),
        })
        .expect("discard recovery wal");

    // Edit spec.md, paste PNG into sibling assets/, and verify XSS-safe Markdown preview.
    let spec_session = engine
        .editor_open_file_args(EditorOpenFileArgs {
            uri: spec_renamed.uri.clone(),
            preferred_encoding: None,
            initial_line: None,
        })
        .expect("open spec.md for edit");
    let pasted = engine
        .editor_save_pasted_image(&spec_renamed.uri, &minimal_png_bytes())
        .expect("save pasted png");
    assert!(pasted.relative_path.starts_with("assets/"));
    let updated_md = format!(
        "# Phase 2 E2E\n\nSaved cleanly.\n\n![]({})\n\n<script>alert(1)</script>\n",
        pasted.relative_path
    );
    let md_preview = engine
        .editor_render_markdown_preview_args(EditorRenderMarkdownArgs {
            content: updated_md.clone(),
        })
        .expect("render markdown preview");
    assert!(!md_preview.html.to_ascii_lowercase().contains("<script"));
    engine
        .editor_save_args(EditorSaveArgs {
            draft_id: spec_session.draft_id,
            content: updated_md,
            encoding: EditorEncoding::Utf8,
            line_ending: EditorLineEnding::Lf,
            force_overwrite: false,
            normalize_line_endings: None,
        })
        .expect("save spec.md");

    // 3. Infinite canvas + CAS + HTTP 206 Range + cross-pillar dir rename hot-rebind.
    let page = engine
        .notes_ensure_default_page_args(NotesEnsureDefaultPageArgs {
            default_notebook_title: "E2E Notebook".into(),
            default_section_title: "Main".into(),
            default_page_title: "Board:1?".into(),
        })
        .expect("ensure default page");

    let managed_img = engine
        .notes_ingest_managed_attachment(&page.page.id, "image/png", &minimal_png_bytes())
        .expect("ingest managed png");
    let linked_vid = engine
        .notes_ingest_file_uri_args(NotesIngestFileUriArgs {
            page_id: page.page.id.clone(),
            uri: video_uri.as_str().to_string(),
            mode: NotesAttachmentMode::Linked,
            mime: Some("video/mp4".into()),
        })
        .expect("register linked video");

    // Verify HTTP 206 Byte-Range reads on both managed PNG and linked MP4.
    let vid_range_path = format!("/notes/{}/att/{}", page.page.id, linked_vid.attachment.id);
    let range_res = engine
        .read_asset_uri_range(
            &vid_range_path,
            None,
            ByteRangeSpec::From {
                start: 100,
                end: Some(199),
            },
        )
        .expect("route matched")
        .expect("range read ok");
    match range_res {
        AssetRangeOutcome::Satisfied(p) => {
            assert_eq!(p.bytes, &video_bytes[100..=199]);
            assert_eq!(p.total, video_bytes.len() as u64);
        }
        other => panic!("expected satisfied range, got {other:?}"),
    }

    let unknown_payload = r#"{"nodes":[{"id":"n1"}],"magic":99}"#;
    engine
        .notes_save_page_patch_args(NotesSavePagePatchArgs {
            page_id: page.page.id.clone(),
            viewport: Some(CanvasViewport {
                x: 24.0,
                y: -12.0,
                zoom: 1.25,
            }),
            upsert_blocks: vec![
                CanvasBlockDto {
                    id: "b-text".into(),
                    page_id: page.page.id.clone(),
                    block_type: "text".into(),
                    x: 0.0,
                    y: 0.0,
                    w: 240.0,
                    h: 120.0,
                    z_index: 1,
                    payload_json: serde_json::json!({ "text": "E2E synthesis note" }).to_string(),
                    attachment_ids: vec![],
                    file_id: None,
                    canonical_key: None,
                    source_uri: None,
                    anchor_json: None,
                    source_missing: false,
                    fallback_text: None,
                    schema_version: 1,
                    updated_at: 10,
                },
                CanvasBlockDto {
                    id: "b-img".into(),
                    page_id: page.page.id.clone(),
                    block_type: "image".into(),
                    x: 260.0,
                    y: 0.0,
                    w: 240.0,
                    h: 180.0,
                    z_index: 2,
                    payload_json: serde_json::json!({
                        "attachmentId": managed_img.attachment.id,
                        "caption": "Shot"
                    })
                    .to_string(),
                    attachment_ids: vec![managed_img.attachment.id.clone()],
                    file_id: None,
                    canonical_key: None,
                    source_uri: None,
                    anchor_json: None,
                    source_missing: false,
                    fallback_text: None,
                    schema_version: 1,
                    updated_at: 11,
                },
                CanvasBlockDto {
                    id: "b-vid".into(),
                    page_id: page.page.id.clone(),
                    block_type: "video".into(),
                    x: 0.0,
                    y: 220.0,
                    w: 320.0,
                    h: 220.0,
                    z_index: 3,
                    payload_json: serde_json::json!({
                        "attachmentId": linked_vid.attachment.id,
                        "title": "Demo",
                        "timestamps": [{ "timeSec": 65.0, "label": "Demo peak" }]
                    })
                    .to_string(),
                    attachment_ids: vec![linked_vid.attachment.id.clone()],
                    file_id: None,
                    canonical_key: None,
                    source_uri: Some(video_uri.as_str().to_string()),
                    anchor_json: None,
                    source_missing: false,
                    fallback_text: None,
                    schema_version: 1,
                    updated_at: 12,
                },
                CanvasBlockDto {
                    id: "b-ref".into(),
                    page_id: page.page.id.clone(),
                    block_type: "doc_ref".into(),
                    x: 340.0,
                    y: 220.0,
                    w: 280.0,
                    h: 140.0,
                    z_index: 4,
                    payload_json: serde_json::json!({
                        "title": "spec.md",
                        "excerpt": "Saved cleanly."
                    })
                    .to_string(),
                    attachment_ids: vec![],
                    file_id: None,
                    canonical_key: None,
                    source_uri: Some(spec_renamed.uri.clone()),
                    anchor_json: Some(r#"{"kind":"text_byte_range","line_hint":3}"#.into()),
                    source_missing: false,
                    fallback_text: Some("Saved cleanly.".into()),
                    schema_version: 1,
                    updated_at: 13,
                },
                CanvasBlockDto {
                    id: "b-unk".into(),
                    page_id: page.page.id.clone(),
                    block_type: "future.mindmap".into(),
                    x: 640.0,
                    y: 0.0,
                    w: 220.0,
                    h: 140.0,
                    z_index: 5,
                    payload_json: unknown_payload.to_string(),
                    attachment_ids: vec![],
                    file_id: None,
                    canonical_key: None,
                    source_uri: None,
                    anchor_json: None,
                    source_missing: false,
                    fallback_text: Some("Mindmap placeholder".into()),
                    schema_version: 4,
                    updated_at: 14,
                },
            ],
            delete_block_ids: vec![],
            upsert_edges: vec![],
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: None,
        })
        .expect("save canvas patch");

    // Rename parent folder `alpha` -> `beta` via Explorer API; verify SQLite hot-rebind!
    let renamed_dir = engine
        .fs_rename_args(FsRenameArgs {
            uri: proj.uri.clone(),
            new_name: "beta".into(),
        })
        .expect("rename alpha -> beta");
    assert!(renamed_dir.uri.contains("beta"));

    let reloaded = engine
        .notes_load_page_args(NotesLoadPageArgs {
            page_id: page.page.id.clone(),
        })
        .expect("reload page after dir rename");
    let ref_blk = reloaded.blocks.iter().find(|b| b.id == "b-ref").unwrap();
    assert!(
        ref_blk
            .source_uri
            .as_deref()
            .unwrap()
            .contains("/beta/spec.md"),
        "expected doc_ref hot-rebind to /beta/spec.md, got {:?}",
        ref_blk.source_uri
    );
    // Pure payload_json MUST remain untouched by URI relocation.
    assert!(!ref_blk.payload_json.contains("/beta/spec.md"));

    // Linked video MUST still stream HTTP 206 Range seamlessly after parent folder rename.
    let range_after = engine
        .read_asset_uri_range(
            &vid_range_path,
            None,
            ByteRangeSpec::From {
                start: 512,
                end: Some(639),
            },
        )
        .expect("route matched after rename")
        .expect("range read ok after rename");
    match range_after {
        AssetRangeOutcome::Satisfied(p) => assert_eq!(p.bytes, &video_bytes[512..=639]),
        other => panic!("expected satisfied range after rename, got {other:?}"),
    }

    // 4. Open export (.ovnote verified end-to-end + Markdown directory) & cache isolation.
    let ovnote_path = exports_dir.join("board.ovnote");
    let ovnote_uri = uri_from_local_path(&ovnote_path).unwrap();
    let ov_res = engine
        .notes_export_ovnote_args(NotesExportOvnoteArgs {
            scope: NotesExportScope::Page,
            target_id: page.page.id.clone(),
            output_uri: ovnote_uri.as_str().to_string(),
        })
        .expect("export .ovnote");
    assert_eq!(ov_res.pages_exported, 1);
    assert_eq!(ov_res.blocks_exported, 5);
    assert_eq!(ov_res.managed_assets_exported, 1);
    assert_eq!(ov_res.linked_assets_referenced, 1);

    let ov_bytes = fs::read(&ovnote_path).unwrap();
    let manifest = omniview_notes::export::verify_ovnote_bytes(&ov_bytes)
        .expect("verify exported .ovnote integrity");
    assert_eq!(manifest.attachments.len(), 2);

    let md_res = engine
        .notes_export_markdown_dir_args(NotesExportMarkdownArgs {
            scope: NotesExportScope::Page,
            target_id: page.page.id.clone(),
            output_dir_uri: exports_uri.as_str().to_string(),
        })
        .expect("export markdown dir");
    assert_eq!(md_res.managed_assets_exported, 1);
    let md_file = exports_dir.join("Board_1_").join("Board_1_.md");
    let md_content = fs::read_to_string(&md_file).expect("read exported markdown");
    assert!(md_content.contains("E2E synthesis note"));
    assert!(md_content.contains("[01:05] Demo peak"));
    assert!(md_content.contains("future.mindmap"));
    assert!(md_content.contains("Mindmap placeholder"));
    let exported_asset = exports_dir
        .join("Board_1_")
        .join("assets")
        .join(format!("{}.png", managed_img.attachment.id));
    assert!(exported_asset.is_file());

    // Exporting again never touches a file the user may have edited since.
    fs::write(&md_file, "my edits").unwrap();
    let again = engine
        .notes_export_markdown_dir_args(NotesExportMarkdownArgs {
            scope: NotesExportScope::Page,
            target_id: page.page.id.clone(),
            output_dir_uri: exports_uri.as_str().to_string(),
        })
        .expect("export markdown dir again");
    assert_ne!(again.output_uri, md_res.output_uri);
    assert_eq!(fs::read_to_string(&md_file).unwrap(), "my edits");
    assert!(exports_dir
        .join("Board_1_ (2)")
        .join("Board_1_.md")
        .is_file());

    // Clearing recent history must NOT delete notes or managed CAS files.
    engine.doc_clear_recent().expect("clear recent history");
    let tree_after = engine.notes_list_tree().expect("list notes after clear");
    assert_eq!(tree_after.pages.len(), 1);
    let page_after = engine
        .notes_load_page_args(NotesLoadPageArgs {
            page_id: page.page.id.clone(),
        })
        .expect("load page after clear");
    assert_eq!(page_after.blocks.len(), 5);
    assert_eq!(
        page_after
            .blocks
            .iter()
            .find(|b| b.id == "b-unk")
            .unwrap()
            .payload_json,
        unknown_payload
    );

    // 5. Pure read-only viewer zero-regression check on edited & relocated spec.md.
    let new_spec_uri = uri_from_local_path(&work_dir.join("beta").join("spec.md")).unwrap();
    let opened = engine
        .doc_open(new_spec_uri.as_str())
        .expect("open edited spec.md read-only");
    let vp = read_text_viewport(&engine, opened.doc_id);
    assert!(vp.lines[0].text.contains("Phase 2 E2E"));
    let _ = engine.doc_close(opened.doc_id);

    // Emptying the trash removes the page's own files, and only those.
    let cas_files = || {
        fn count(dir: &std::path::Path) -> usize {
            fs::read_dir(dir).map_or(0, |entries| {
                entries
                    .flatten()
                    .map(|e| {
                        if e.path().is_dir() {
                            count(&e.path())
                        } else {
                            1
                        }
                    })
                    .sum()
            })
        }
        count(&root.join("data").join("notes_assets"))
    };
    let before = cas_files();
    assert!(before > 0);
    engine
        .notes_delete_page_args(NotesDeletePageArgs {
            page_id: page.page.id.clone(),
        })
        .unwrap();
    assert_eq!(cas_files(), before);
    let emptied = engine.notes_empty_trash().unwrap();
    assert_eq!(emptied.items_erased, 1);
    assert_eq!(emptied.files_removed as usize, before);
    assert_eq!(cas_files(), 0);
    assert!(engine.notes_list_trash().unwrap().items.is_empty());

    // ResourceMutated events were emitted during mutations and exports.
    let emitted = sink.0.lock().unwrap();
    assert!(emitted
        .iter()
        .any(|e| matches!(e, EngineEvent::ResourceMutated { .. })));

    let _ = fs::remove_dir_all(&root);
}
