use super::*;
use omniview_core::HistoryChange;
use std::sync::mpsc::{channel, Receiver, Sender};

struct PausedProvider {
    entered: Sender<()>,
    resume: Mutex<Receiver<()>>,
}

impl DocumentProvider for PausedProvider {
    fn id(&self) -> &'static str {
        "history-test"
    }
    fn viewer_kind(&self) -> &'static str {
        "mock"
    }
    fn match_extension(&self, ext: &str) -> Option<String> {
        MockProvider.match_extension(ext)
    }
    fn open(&self, req: &OpenRequest<'_>) -> Result<Arc<dyn DocumentSession>, AppError> {
        self.entered.send(()).unwrap();
        self.resume
            .lock()
            .unwrap()
            .recv_timeout(Duration::from_secs(10))
            .unwrap();
        MockProvider.open(req)
    }
}

fn sandbox(
    provider: Arc<dyn DocumentProvider>,
    run: impl FnOnce(&OmniViewEngine, &std::path::Path, &str),
) {
    let root = std::env::temp_dir().join(format!("omniview-history-{}", Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    let sample = root.join("sample.mock");
    fs::write(&sample, b"abc").unwrap();
    let uri = uri_from_local_path(&sample).unwrap();
    let host = Arc::new(MockHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let mut builder = OmniViewEngine::builder(host, sink)
        .unwrap()
        .register_provider(provider);
    builder.scheduler = Arc::new(WorkScheduler::new(1));
    let engine = builder.build();
    run(&engine, &sample, uri.as_str());
    drop(engine);
    fs::remove_dir_all(root).unwrap();
}

fn change(engine: &OmniViewEngine, change: HistoryChange) {
    let before = engine.history_get().unwrap();
    engine
        .history_apply(ipc::HistoryApplyArgs {
            expected_recent_epoch: before.recent_epoch,
            expected_restore_epoch: before.restore_epoch,
            change,
        })
        .unwrap();
}

// FIFO barriers on the single background worker make each hash commit observable.
fn pause(engine: &OmniViewEngine) -> (Receiver<()>, Sender<()>) {
    let (started, ready) = channel();
    let (release, resume) = channel();
    engine
        .scheduler
        .submit(WorkPriority::Background, move || {
            started.send(()).unwrap();
            resume.recv_timeout(Duration::from_secs(10)).unwrap();
        })
        .unwrap();
    (ready, release)
}

fn drain(engine: &OmniViewEngine) {
    let (ready, release) = pause(engine);
    ready.recv_timeout(Duration::from_secs(10)).unwrap();
    release.send(()).unwrap();
}

#[test]
fn concurrent_bookmark_adds_and_toggles_across_sessions_are_atomic() {
    use omniview_core::{BookmarkIntent, BookmarkOutcome};
    sandbox(Arc::new(MockProvider), |engine, _, uri| {
        let a = engine.doc_open(uri).unwrap();
        let b = engine.doc_open(uri).unwrap();
        let race = |toggle: bool| {
            let start = std::sync::Barrier::new(2);
            let write = |doc_id| {
                let anchor = AnchorCoordinate::TextByteRange {
                    start_byte: 0,
                    end_byte: 2,
                    line_hint: Some(0),
                };
                let args = ipc::DocApplyBookmarkIntentArgs {
                    doc_id,
                    expected_file_id: a.file_id.clone(),
                    content_generation: 1,
                    intent: if toggle {
                        BookmarkIntent::Toggle {
                            anchor,
                            title: String::new(),
                        }
                    } else {
                        BookmarkIntent::Add {
                            anchor,
                            title: "kept".into(),
                        }
                    },
                };
                start.wait();
                engine.doc_apply_bookmark_intent_args(args).unwrap()
            };
            std::thread::scope(|s| {
                let first = s.spawn(|| write(a.doc_id));
                let second = write(b.doc_id);
                [first.join().unwrap(), second]
            })
        };
        let results = race(false);
        assert!(results
            .iter()
            .any(|r| matches!(r, BookmarkOutcome::Exists { .. })));
        assert!(results
            .iter()
            .any(|r| matches!(r, BookmarkOutcome::Added { .. })));
        let old = engine.doc_list_bookmarks(a.doc_id).unwrap();
        assert_eq!(old.len(), 1);
        let results = race(true);
        assert!(results.contains(&BookmarkOutcome::Removed {
            id: old[0].id.clone()
        }));
        let new = engine.doc_list_bookmarks(b.doc_id).unwrap();
        assert_eq!(new.len(), 1);
        assert_ne!(old[0].id, new[0].id);
    });
}

#[test]
fn clearing_during_open_invalidates_restore_but_manual_document_remains_readable() {
    for restore in [false, true] {
        let (entered, ready) = channel();
        let (release, resume) = channel();
        sandbox(
            Arc::new(PausedProvider {
                entered,
                resume: Mutex::new(resume),
            }),
            |engine, _, uri| {
                std::thread::scope(|s| {
                    let candidate = s.spawn(|| {
                        if restore {
                            engine.doc_open_args(DocOpenArgs {
                                uri: uri.into(),
                                history: ipc::OpenHistory {
                                    recent_epoch: 1,
                                    restore_epoch: Some(1),
                                    preview: None,
                                },
                            })
                        } else {
                            engine.doc_open(uri)
                        }
                    });
                    ready.recv_timeout(Duration::from_secs(10)).unwrap();
                    change(engine, HistoryChange::ClearAll);
                    release.send(()).unwrap();
                    let result = candidate.join().unwrap();
                    if restore {
                        assert!(result.is_err());
                    } else {
                        let manual = result.unwrap();
                        assert_eq!(engine.doc_uri(manual.doc_id).unwrap().as_str(), uri);
                        engine.doc_close(manual.doc_id).unwrap();
                    }
                    assert!(engine.doc_list_recent(10).unwrap().is_empty());
                    assert!(engine.sessions.lock().unwrap().is_empty());
                });
            },
        );
    }
}

#[test]
fn only_live_sessions_expose_the_identity_verified_for_this_open() {
    sandbox(Arc::new(MockProvider), |engine, path, uri| {
        let small = engine.doc_open(uri).unwrap();
        assert!(small.identity_verified);
        let confirmed = engine.doc_get_identity(small.doc_id).unwrap().unwrap();
        assert_eq!(confirmed.doc_id, small.doc_id);
        assert_eq!(confirmed.file_id, small.file_id);
        assert_eq!(Some(confirmed.canonical_key), small.canonical_key);
        engine.doc_close(small.doc_id).unwrap();
        assert!(engine.doc_get_identity(small.doc_id).is_err());

        let mut bytes = vec![b'x'; 2 * 1024 * 1024];
        fs::write(path, &bytes).unwrap();
        let first = engine.doc_open(uri).unwrap();
        assert!(!first.identity_verified);
        drain(engine);
        let original = engine.doc_get_identity(first.doc_id).unwrap().unwrap();
        assert_eq!(original.file_id, first.file_id);
        engine.doc_close(first.doc_id).unwrap();

        // Clearing only the address forces a provisional id, then a content merge.
        engine.doc_clear_recent().unwrap();
        let merged = engine.doc_open(uri).unwrap();
        assert_ne!(merged.file_id, original.file_id);
        drain(engine);
        let effective = engine.doc_get_identity(merged.doc_id).unwrap().unwrap();
        assert_eq!(effective.file_id, original.file_id);
        assert_eq!(effective.canonical_key, original.canonical_key);
        engine.doc_close(merged.doc_id).unwrap();

        // A matching size and prefix/suffix can return a non-null *old* hash.
        bytes[1024 * 1024] = b'y';
        fs::write(path, bytes).unwrap();
        let (ready, release) = pause(engine);
        ready.recv_timeout(Duration::from_secs(10)).unwrap();
        let split = engine.doc_open(uri).unwrap();
        assert_eq!(split.canonical_key.as_ref(), Some(&original.canonical_key));
        assert!(!split.identity_verified);
        assert!(engine.doc_get_identity(split.doc_id).unwrap().is_none());
        release.send(()).unwrap();
        drain(engine);
        let corrected = engine.doc_get_identity(split.doc_id).unwrap().unwrap();
        assert_ne!(corrected.file_id, original.file_id);
        assert_ne!(corrected.canonical_key, original.canonical_key);
        engine.doc_close(split.doc_id).unwrap();
        assert!(engine.doc_get_identity(split.doc_id).is_err());
    });
}

#[test]
fn hash_split_after_clear_cannot_restore_or_duplicate_a_binding() {
    for reopen in [false, true] {
        for opt_out in [false, true] {
            sandbox(Arc::new(MockProvider), |engine, path, uri| {
                let mut bytes = vec![b'a'; 2 * 1024 * 1024];
                fs::write(path, &bytes).unwrap();
                let v1 = engine.doc_open(uri).unwrap();
                drain(engine);
                engine.doc_close(v1.doc_id).unwrap();
                bytes[1024 * 1024] = b'b';
                fs::write(path, &bytes).unwrap();
                let (ready, release) = pause(engine);
                ready.recv_timeout(Duration::from_secs(10)).unwrap();
                let stale = engine.doc_open(uri).unwrap();
                assert_eq!(stale.file_id, v1.file_id);
                assert!(stale.canonical_key.is_some());
                if opt_out {
                    change(engine, HistoryChange::SetRecording { enabled: false });
                } else {
                    change(engine, HistoryChange::ClearAll);
                }
                assert!(engine.doc_list_recent(10).unwrap().is_empty());
                let (between, finish) = pause(engine);
                let manual = reopen.then(|| {
                    if opt_out {
                        change(engine, HistoryChange::SetRecording { enabled: true });
                    }
                    engine.doc_open(uri).unwrap()
                });
                release.send(()).unwrap();
                between.recv_timeout(Duration::from_secs(10)).unwrap();
                let rows = engine.doc_list_recent(10).unwrap();
                assert_eq!(rows.len(), usize::from(reopen));
                if let Some(new) = &manual {
                    assert_eq!(rows[0].file_id, new.file_id);
                }
                let corrected = engine.sessions.lock().unwrap()[&stale.doc_id]
                    .file_id
                    .clone();
                assert_ne!(corrected, v1.file_id, "identity correction must still run");
                finish.send(()).unwrap();
                drain(engine);
                let after = engine.doc_list_recent(10).unwrap();
                assert_eq!(after.len(), usize::from(reopen));
                if let Some(new) = manual {
                    assert_eq!(after[0].file_id, corrected);
                    engine.doc_close(new.doc_id).unwrap();
                }
                engine.doc_close(stale.doc_id).unwrap();
                assert!(engine.history.lock().unwrap().pending.is_empty());
            });
        }
    }
}

#[test]
fn opted_out_hash_cannot_delete_later_manual_open() {
    sandbox(Arc::new(MockProvider), |engine, path, uri| {
        fs::write(path, vec![b'x'; 2 * 1024 * 1024]).unwrap();
        change(engine, HistoryChange::SetRecording { enabled: false });
        let (ready, release) = pause(engine);
        ready.recv_timeout(Duration::from_secs(10)).unwrap();
        let old = engine.doc_open(uri).unwrap();
        assert!(engine.doc_list_recent(10).unwrap().is_empty());
        let (between, finish) = pause(engine);
        change(engine, HistoryChange::SetRecording { enabled: true });
        let new = engine.doc_open(uri).unwrap();
        release.send(()).unwrap();
        between.recv_timeout(Duration::from_secs(10)).unwrap();
        assert_eq!(engine.doc_list_recent(10).unwrap()[0].file_id, new.file_id);
        finish.send(()).unwrap();
        drain(engine);
        let rows = engine.doc_list_recent(10).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].local_uri, uri);
        // The row that survives was created while recording was off, without a name.
        assert_eq!(rows[0].display_name, "sample.mock");
        engine.doc_close(old.doc_id).unwrap();
        engine.doc_close(new.doc_id).unwrap();
    });
}

#[test]
fn history_stop_records_nothing_until_the_user_opts_in() {
    sandbox(Arc::new(MockProvider), |engine, _, uri| {
        engine.history_stop().unwrap();
        let state = engine.history_get().unwrap();
        assert!(!state.record_recent_files && !state.restore_session);
        let doc = engine.doc_open(uri).unwrap();
        assert!(engine.doc_list_recent(10).unwrap().is_empty());
        engine.doc_close(doc.doc_id).unwrap();
        change(engine, HistoryChange::SetRecording { enabled: true });
        engine.doc_open(uri).unwrap();
        assert_eq!(engine.doc_list_recent(10).unwrap().len(), 1);
    });
}

#[test]
fn preview_open_is_isolated_from_history_and_reading_state() {
    sandbox(Arc::new(MockProvider), |engine, path, uri| {
        fs::write(path, vec![b'x'; 2 * 1024 * 1024]).unwrap();
        let preview = engine
            .doc_open_args(DocOpenArgs {
                uri: uri.into(),
                history: ipc::OpenHistory {
                    recent_epoch: 1,
                    restore_epoch: None,
                    preview: Some(true),
                },
            })
            .unwrap();
        assert!(preview.file_id.starts_with("mem-"));
        assert!(preview.canonical_key.is_none());
        assert!(!preview.identity_verified);
        assert!(preview.last_anchor.is_none());
        assert!(engine.doc_list_recent(10).unwrap().is_empty());
        assert!(engine
            .doc_list_bookmarks(preview.doc_id)
            .unwrap()
            .is_empty());
        // Reading-state save is a no-op for the synthetic preview identity.
        engine
            .doc_save_reading_state(
                preview.doc_id,
                omniview_core::ReadingOrder {
                    write_epoch: 1,
                    action_seq: 1,
                },
                None,
                2.0,
                None,
            )
            .unwrap();
        drain(engine);
        assert!(engine.doc_list_recent(10).unwrap().is_empty());
        engine.doc_close(preview.doc_id).unwrap();
        assert!(engine.recent_closed_files.lock().unwrap().is_empty());
        // A later formal open still records normally (promotion path).
        let formal = engine.doc_open(uri).unwrap();
        assert!(!formal.file_id.starts_with("mem-"));
        assert_eq!(engine.doc_list_recent(10).unwrap().len(), 1);
        engine.doc_close(formal.doc_id).unwrap();
    });
}
