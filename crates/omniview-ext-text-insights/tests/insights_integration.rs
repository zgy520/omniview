use omniview_core::{
    AppError, CancelToken, DocumentSession, EngineEvent, ErrorCode, EventSink, InvokeContext,
    LiveResourceStat, ReadSeek, ResourceHandle, ResourceUri,
};
use omniview_ext_text_insights::{
    ExcerptBookmarkMeta, FilterCombineMode, ProgressiveFilterJob, TextExcerptFormat,
    TextExcerptOptions, TextExcerptSource, TextExportExcerptResponse, TextFilterQuery,
    TextFilterSummary, TextFilteredViewportResponse, TextInsightsSession, TextMinimapResponse,
    TextTimeHistogramResponse, TextTimestampJumpResponse,
};
use omniview_viewer_text::{TailPollKind, TextInsightsPort, TextViewerSession};
use std::fs;
use std::io::{Cursor, Read, Seek, SeekFrom, Write};
use std::ops::Deref;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

struct InsightsTestSession {
    session: Arc<TextViewerSession>,
    insights: Arc<TextInsightsSession>,
}

impl Deref for InsightsTestSession {
    type Target = TextViewerSession;
    fn deref(&self) -> &Self::Target {
        &self.session
    }
}

impl InsightsTestSession {
    fn open(handle: Arc<dyn ResourceHandle>, mime_or_ext: &str) -> Result<Self, AppError> {
        let insights = Arc::new(TextInsightsSession::new(None));
        let mut session = TextViewerSession::open(handle, mime_or_ext)?;
        session.set_insights(Arc::clone(&insights) as Arc<dyn TextInsightsPort>);
        Ok(Self {
            session: Arc::new(session),
            insights,
        })
    }

    fn apply_filter(
        &self,
        query: TextFilterQuery,
        cancel: &CancelToken,
    ) -> Result<TextFilterSummary, AppError> {
        self.insights
            .apply_filter(self.session.as_ref(), query, cancel)
    }

    fn start_filter_progressive(
        &self,
        query: TextFilterQuery,
        cancel: &CancelToken,
    ) -> Result<(TextFilterSummary, Option<ProgressiveFilterJob>), AppError> {
        self.insights
            .start_filter_progressive(self.session.as_ref(), query, cancel)
    }

    fn run_progressive_filter_job(
        &self,
        job: ProgressiveFilterJob,
        cancel: &CancelToken,
    ) -> Result<(), AppError> {
        self.insights
            .run_progressive_filter_job(self.session.as_ref(), job, cancel)
    }

    fn filter_status(&self) -> TextFilterSummary {
        self.insights.filter_status(self.session.as_ref())
    }

    fn read_filtered_viewport(
        &self,
        start_index: u64,
        line_count: usize,
        col_start: usize,
        max_cols: usize,
    ) -> Result<TextFilteredViewportResponse, AppError> {
        self.insights.read_filtered_viewport(
            self.session.as_ref(),
            start_index,
            line_count,
            col_start,
            max_cols,
        )
    }

    fn jump_to_timestamp(&self, query: &str) -> Result<TextTimestampJumpResponse, AppError> {
        self.insights
            .jump_to_timestamp(self.session.as_ref(), query)
    }

    fn compute_minimap(
        &self,
        bucket_count: usize,
        cancel: &CancelToken,
    ) -> Result<TextMinimapResponse, AppError> {
        self.insights
            .compute_minimap(self.session.as_ref(), bucket_count, cancel)
    }

    fn compute_time_histogram(
        &self,
        bucket_count: usize,
        cancel: &CancelToken,
    ) -> Result<TextTimeHistogramResponse, AppError> {
        self.insights.compute_time_histogram_with_options(
            self.session.as_ref(),
            bucket_count,
            None,
            None,
            false,
            cancel,
        )
    }

    fn compute_time_histogram_with_options(
        &self,
        bucket_count: usize,
        start_ts_ms: Option<i64>,
        end_ts_ms: Option<i64>,
        use_active_filter: bool,
        cancel: &CancelToken,
    ) -> Result<TextTimeHistogramResponse, AppError> {
        self.insights.compute_time_histogram_with_options(
            self.session.as_ref(),
            bucket_count,
            start_ts_ms,
            end_ts_ms,
            use_active_filter,
            cancel,
        )
    }

    fn build_excerpt(
        &self,
        source: TextExcerptSource,
        bookmark_lines: &[u64],
        sanitize: bool,
        max_lines: usize,
    ) -> Result<TextExportExcerptResponse, AppError> {
        self.insights.build_excerpt_with_options(
            self.session.as_ref(),
            source,
            bookmark_lines,
            sanitize,
            max_lines,
            &TextExcerptOptions::default(),
        )
    }

    fn build_excerpt_with_options(
        &self,
        source: TextExcerptSource,
        bookmark_lines: &[u64],
        sanitize: bool,
        max_lines: usize,
        opts: &TextExcerptOptions,
    ) -> Result<TextExportExcerptResponse, AppError> {
        self.insights.build_excerpt_with_options(
            self.session.as_ref(),
            source,
            bookmark_lines,
            sanitize,
            max_lines,
            opts,
        )
    }
}

#[test]
fn base_text_viewer_works_without_insights_and_rejects_insights_actions() {
    let uri = ResourceUri::parse("file:///D:/standalone.log").unwrap();
    let base = Arc::new(
        TextViewerSession::open(
            Arc::new(MemHandle {
                uri: uri.clone(),
                data: Arc::new(b"INFO boot\nERROR fail\n".to_vec()),
            }),
            "log",
        )
        .unwrap(),
    );
    assert_eq!(base.read_viewport(0, 10, 0, 120).unwrap().lines.len(), 2);

    let ctx = InvokeContext {
        doc_id: 1,
        doc_uri: &uri,
        request_id: 1,
        cancel: CancelToken::new(),
        sink: Arc::new(SinkCollector(Mutex::new(Vec::new()))),
    };
    let err = base
        .invoke("text.filter_status", serde_json::Value::Null, &ctx)
        .expect_err("unmounted insights must fail cleanly");
    assert_eq!(err.code, ErrorCode::UnsupportedFormat);
}

#[test]
fn invoking_insights_does_not_retain_closed_viewer() {
    let uri = ResourceUri::parse("file:///release.log").unwrap();
    let test = InsightsTestSession::open(
        Arc::new(MemHandle {
            uri: uri.clone(),
            data: Arc::new(b"INFO boot\n".to_vec()),
        }),
        "log",
    )
    .unwrap();
    let viewer = Arc::downgrade(&test.session);
    let extension = Arc::downgrade(&test.insights);
    let ctx = InvokeContext {
        doc_id: 1,
        doc_uri: &uri,
        request_id: 1,
        cancel: CancelToken::new(),
        sink: Arc::new(SinkCollector(Mutex::new(Vec::new()))),
    };
    Arc::clone(&test.session)
        .invoke("text.filter_status", serde_json::Value::Null, &ctx)
        .unwrap();
    drop(test);
    assert!(viewer.upgrade().is_none());
    assert!(extension.upgrade().is_none());
}

struct MemHandle {
    uri: ResourceUri,
    data: Arc<Vec<u8>>,
}

impl ResourceHandle for MemHandle {
    fn uri(&self) -> &ResourceUri {
        &self.uri
    }
    fn try_local_path(&self) -> Option<&Path> {
        None
    }
    fn size_bytes(&self) -> Option<u64> {
        Some(self.data.len() as u64)
    }
    fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
        Ok(Box::new(Cursor::new(Arc::clone(&self.data).to_vec())))
    }
    fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
        Ok(Box::new(Cursor::new(Arc::clone(&self.data).to_vec())))
    }
}

// Pause exactly one reader after it snapshots the old bytes. Other readers
// (including the Tail poll) observe the updated file without timing sleeps.
struct SnapshotLog {
    uri: ResourceUri,
    data: Mutex<(Vec<u8>, u128)>,
    after_open: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl ResourceHandle for SnapshotLog {
    fn uri(&self) -> &ResourceUri {
        &self.uri
    }
    fn try_local_path(&self) -> Option<&Path> {
        None
    }
    fn size_bytes(&self) -> Option<u64> {
        Some(self.data.lock().unwrap().0.len() as u64)
    }
    fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
        Ok(Box::new(Cursor::new(self.data.lock().unwrap().0.clone())))
    }
    fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
        let snapshot = self.data.lock().unwrap().0.clone();
        let hook = self.after_open.lock().unwrap().take();
        if let Some(hook) = hook {
            hook();
        }
        Ok(Box::new(Cursor::new(snapshot)))
    }
    fn live_stat(&self) -> Result<Option<LiveResourceStat>, AppError> {
        let data = self.data.lock().unwrap();
        Ok(Some(LiveResourceStat {
            size_bytes: data.0.len() as u64,
            modified_unix_nanos: Some(data.1),
            created_unix_nanos: None,
        }))
    }
}

#[test]
fn append_between_filter_read_and_eof_commit_replays_split_last_line() {
    let mut data = b"ERROR test\n".repeat(120);
    data.extend(b"INFO 0123456789012345678901234\n".repeat(135300));
    assert!(data.len() >= 4 * 1024 * 1024 && data.len() - 120 * 11 < 4 * 1024 * 1024);
    data.extend_from_slice(b"ERR");
    let log = Arc::new(SnapshotLog {
        uri: ResourceUri::parse("file:///race.log").unwrap(),
        data: Mutex::new((data, 1)),
        after_open: Mutex::new(None),
    });
    let session = InsightsTestSession::open(log.clone(), "log").unwrap();
    let cancel = CancelToken::new();
    session.complete_background_index(&cancel).unwrap();
    let (_, job) = session
        .start_filter_progressive(
            TextFilterQuery {
                include: "ERROR".into(),
                ..Default::default()
            },
            &cancel,
        )
        .unwrap();
    let viewer = session.session.clone();
    let writer = log.clone();
    *log.after_open.lock().unwrap() = Some(Box::new(move || {
        writer
            .data
            .lock()
            .unwrap()
            .0
            .extend_from_slice(b"OR joined\nERROR new\n");
        assert_eq!(viewer.poll_tail().unwrap().kind, TailPollKind::Appended);
    }));
    session
        .run_progressive_filter_job(job.unwrap(), &cancel)
        .unwrap();
    let status = session.filter_status();
    assert!(!status.scanning);
    assert_eq!(status.matched_lines, 122);
    assert_eq!(status.scanned_lines, 135422);
    assert_eq!(
        session.read_filtered_viewport(120, 2, 0, 80).unwrap().lines[0].text,
        "ERROR joined"
    );
}

#[test]
fn histogram_waiter_cancels_and_old_scan_cannot_cache_across_rotation() {
    use std::sync::mpsc;
    use std::time::Duration;
    let row = |level: &str| format!("2026-12-13T10:00:00Z {level} {}\n", "x".repeat(1024));
    let data = row("ERROR").repeat(4100).into_bytes();
    let log = Arc::new(SnapshotLog {
        uri: ResourceUri::parse("file:///histogram.log").unwrap(),
        data: Mutex::new((data, 1)),
        after_open: Mutex::new(None),
    });
    let session = InsightsTestSession::open(log.clone(), "log").unwrap();
    session
        .complete_background_index(&CancelToken::new())
        .unwrap();
    let (opened, ready) = mpsc::channel();
    let (resume, blocked) = mpsc::channel();
    *log.after_open.lock().unwrap() = Some(Box::new(move || {
        opened.send(()).unwrap();
        blocked.recv_timeout(Duration::from_secs(10)).unwrap();
    }));
    std::thread::scope(|scope| {
        let leader = scope.spawn(|| {
            session
                .compute_time_histogram(10, &CancelToken::new())
                .unwrap()
        });
        ready.recv_timeout(Duration::from_secs(5)).unwrap();
        let (send, receive) = mpsc::channel();
        let cancel = CancelToken::new();
        let token = cancel.clone();
        let viewer = &session;
        scope.spawn(move || {
            send.send(viewer.compute_time_histogram(10, &token).unwrap())
                .unwrap()
        });
        assert!(receive.recv_timeout(Duration::from_millis(50)).is_err());
        cancel.cancel();
        let waiting = receive.recv_timeout(Duration::from_secs(2));
        *log.data.lock().unwrap() = (row("INFO ").repeat(4100).into_bytes(), 2);
        assert_eq!(session.poll_tail().unwrap().kind, TailPollKind::Rotated);
        session
            .complete_background_index(&CancelToken::new())
            .unwrap();
        let current = session
            .compute_time_histogram(10, &CancelToken::new())
            .unwrap();
        resume.send(()).unwrap();
        assert!(waiting.unwrap().partial);
        assert!(leader.join().unwrap().partial);
        assert_eq!(current.total_matched, 4100);
        assert_eq!(current.total_errors, 0);
        assert_eq!(
            session
                .compute_time_histogram(10, &CancelToken::new())
                .unwrap(),
            current
        );
    });
}

struct DynamicFileHandle {
    uri: ResourceUri,
    path: std::path::PathBuf,
}

impl ResourceHandle for DynamicFileHandle {
    fn uri(&self) -> &ResourceUri {
        &self.uri
    }
    fn try_local_path(&self) -> Option<&Path> {
        Some(&self.path)
    }
    fn size_bytes(&self) -> Option<u64> {
        fs::metadata(&self.path).ok().map(|m| m.len())
    }
    fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
        let f = fs::File::open(&self.path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                AppError::file_not_found(self.uri.as_str())
            } else {
                AppError::internal(e.to_string())
            }
        })?;
        Ok(Box::new(f))
    }
    fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
        let f = fs::File::open(&self.path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                AppError::file_not_found(self.uri.as_str())
            } else {
                AppError::internal(e.to_string())
            }
        })?;
        Ok(Box::new(f))
    }
    fn live_stat(&self) -> Result<Option<LiveResourceStat>, AppError> {
        let meta = fs::metadata(&self.path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                AppError::file_not_found(self.uri.as_str())
            } else {
                AppError::internal(e.to_string())
            }
        })?;
        Ok(Some(LiveResourceStat {
            size_bytes: meta.len(),
            modified_unix_nanos: meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos()),
            created_unix_nanos: meta
                .created()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos()),
        }))
    }
}

struct SinkCollector(Mutex<Vec<EngineEvent>>);
impl EventSink for SinkCollector {
    fn emit(&self, event: EngineEvent) {
        self.0.lock().unwrap().push(event);
    }
}

#[test]
fn finds_matches_across_256kb_chunk_boundary_and_filters_with_context() {
    let uri = ResourceUri::parse("file:///D:/logs/large_boundary.log").unwrap();
    // Construct > 4.2 MB log file (LargeTextStorage path) with a token straddling 256 KB
    let mut payload = Vec::with_capacity(4_300_000);
    let pad_line = b"2026-12-04T10:00:00Z INFO  [health] heartbeat ok\n";
    while payload.len() + 40 < 256 * 1024 {
        payload.extend_from_slice(pad_line);
    }
    // Pad to 256*1024 - 5 so "CROSS_BOUNDARY_ERR" straddles 256 KB
    while payload.len() < 256 * 1024 - 12 {
        payload.push(b' ');
    }
    payload.extend_from_slice(
        b"\n2026-12-04T10:01:00Z ERROR [checkout] CROSS_BOUNDARY_ERR trace=t-99\n",
    );
    while payload.len() < 4_250_000 {
        payload.extend_from_slice(b"2026-12-04T10:02:00Z WARN  [cache] slow lookup key=k1\n");
    }

    let session = InsightsTestSession::open(
        Arc::new(MemHandle {
            uri,
            data: Arc::new(payload),
        }),
        "log",
    )
    .unwrap();
    session
        .complete_background_index(&CancelToken::new())
        .unwrap();

    let sink = SinkCollector(Mutex::new(Vec::new()));
    let hits = session
        .search(
            "CROSS_BOUNDARY_ERR",
            "",
            true,
            false,
            1,
            1,
            &CancelToken::new(),
            &sink,
        )
        .unwrap();
    assert_eq!(hits.total_hits, 1);

    // Regex + exclude + level filter
    let summary = session
        .apply_filter(
            TextFilterQuery {
                include: r"CROSS_[A-Z]+_ERR".to_string(),
                exclude: "health".to_string(),
                case_sensitive: true,
                use_regex: true,
                levels: vec!["error".to_string()],
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert!(summary.active);
    assert_eq!(summary.matched_lines, 1);

    let vp = session.read_filtered_viewport(0, 10, 0, 240).unwrap();
    assert_eq!(vp.total_matched, 1);
    assert!(vp.lines[0].text.contains("CROSS_BOUNDARY_ERR"));

    let ctx = session
        .read_context_lines(vp.lines[0].line_number, 2, 2, 0, 240)
        .unwrap();
    assert_eq!(ctx.len(), 5);
    assert_eq!(ctx[2].line_number, vp.lines[0].line_number);
}

#[test]
#[ignore = "manual Release benchmark using the local 1C commerce log"]
fn bench_commerce_timeline() {
    use omniview_ext_text_insights::analysis::{
        compute_time_histogram_large, extract_line_timestamp_ms,
    };
    use omniview_ext_text_insights::filter::detect_log_level;
    use omniview_viewer_text::encoding::stream_byte_lines;
    use std::hint::black_box;
    use std::ops::ControlFlow;
    use std::time::Instant;

    let handle = DynamicFileHandle {
        uri: ResourceUri::parse("file:///benchmark.log").unwrap(),
        path: Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests/.generated/commerce-1111/all-services.log"),
    };
    let size = fs::metadata(&handle.path).unwrap().len();
    let cancel = CancelToken::new();
    for pass in ["decode", "timestamp", "level"] {
        let start = Instant::now();
        let mut reader = handle.open_seekable_reader().unwrap();
        let mut rows = 0;
        stream_byte_lines(
            reader.as_mut(),
            "UTF-8",
            0,
            Some(size),
            true,
            65536,
            32768,
            &cancel,
            |seg| {
                let line = black_box(seg.text.as_ref());
                match pass {
                    "timestamp" => {
                        black_box(extract_line_timestamp_ms(line));
                    }
                    "level" => {
                        black_box(detect_log_level(line));
                    }
                    _ => {}
                }
                rows += u64::from(seg.is_last);
                Ok(ControlFlow::Continue(()))
            },
        )
        .unwrap();
        assert_eq!(rows, 6_478_737);
        eprintln!("{pass} (including read/decode): {:?}", start.elapsed());
    }
    for _ in 0..3 {
        let start = Instant::now();
        let hist =
            compute_time_histogram_large(&handle, "UTF-8", size, 6_478_737, 48, &cancel).unwrap();
        eprintln!("uncached histogram: {:?}", start.elapsed());
        assert!(!hist.partial && !hist.sampled);
        assert_eq!(hist.total_matched, 6_478_737);
        assert_eq!((hist.total_errors, hist.total_warns), (2991, 27501));
        let peak = &hist.buckets[hist.peak_error_bucket_idx.unwrap()];
        assert_eq!((peak.total_count, peak.error_count), (1_830_745, 1994));
        assert_eq!(peak.first_error_line, Some(2_863_365));
    }
}

#[test]
#[ignore = "manual Release benchmark using the generated 1 GB log"]
fn bench_latest_and_trace() {
    use std::time::Instant;
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/.generated/text/production_service_1gb.log");
    let size = fs::metadata(&path).unwrap().len();
    let start = Instant::now();
    let session = InsightsTestSession::open(
        Arc::new(DynamicFileHandle {
            uri: ResourceUri::parse("file:///benchmark.log").unwrap(),
            path,
        }),
        "log",
    )
    .unwrap();
    let (total, complete) = session
        .complete_background_index(&CancelToken::new())
        .unwrap();
    assert!(complete);
    let last = session
        .read_viewport(total.saturating_sub(60), 60, 0, 512)
        .unwrap();
    let tail = start.elapsed();
    let id = last
        .lines
        .iter()
        .rev()
        .flat_map(|l| l.text.split_whitespace())
        .find_map(|field| field.strip_prefix("trace="))
        .unwrap();
    let start = Instant::now();
    let latest = session
        .apply_filter(
            TextFilterQuery {
                recent_lines: Some(10_000),
                levels: vec!["error".into()],
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    let recent = start.elapsed();
    assert_eq!(latest.scanned_lines, 10_000);
    assert!(latest.matched_lines > 0);
    let start = Instant::now();
    let summary = session
        .apply_filter(
            TextFilterQuery {
                correlation: Some(["traceId".into(), id.into()]),
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    let trace = start.elapsed();
    assert!(summary.matched_lines > 0);
    eprintln!("bytes={size} rows={total} open_index_tail={tail:?} recent_10k_errors={recent:?} trace={trace:?}");
}

#[test]
fn traces_match_typed_ids_across_formats_and_progressive_batches() {
    for padding in [0, 100_000] {
        let mut data = String::from("2026-12-04T10:00:01.200Z INFO traceId=Ab1 msg=start\n");
        data.push_str(&"2026-12-04T10:00:00Z WARN traceId=Ab10 msg=ignored\n".repeat(padding));
        data.push_str(concat!(
            "2026-12-04T10:00:03Z INFO requestId=Ab1 msg=ignore\n",
            "2026-12-04T10:00:03Z INFO trace_id=ab1 msg=ignore\n",
            "2026-12-04T10:00:03Z INFO msg=\"payload traceId=Ab1\"\n",
            "2026-12-04T10:00:00Z {\"context\":{\"TRACE_ID\":\"Ab1\"},\"level\":\"error\"}\n",
            "  at unrelated\n",
            "2026-12-04T10:00:00.500Z INFO trace.id=\"Ab1\"\n",
        ));
        let session = InsightsTestSession::open(
            Arc::new(MemHandle {
                uri: ResourceUri::parse("file:///trace.log").unwrap(),
                data: Arc::new(data.into_bytes()),
            }),
            "log",
        )
        .unwrap();
        let c = CancelToken::new();
        let (first, job) = session
            .start_filter_progressive(
                TextFilterQuery {
                    correlation: Some(["traceId".into(), "Ab1".into()]),
                    ..Default::default()
                },
                &c,
            )
            .unwrap();
        if padding > 0 {
            assert!(first.scanning);
            assert_eq!(first.trace_elapsed_ms, None);
            session
                .run_progressive_filter_job(job.unwrap(), &c)
                .unwrap();
        }
        let summary = session.filter_status();
        assert_eq!(summary.matched_lines, 3);
        assert_eq!(summary.trace_elapsed_ms, Some(1200));
        let rows = session.read_filtered_viewport(0, 3, 0, 240).unwrap().lines;
        assert_eq!(
            rows.iter().map(|l| l.line_number).collect::<Vec<_>>(),
            [0, padding as u64 + 4, padding as u64 + 6]
        );
    }
}

#[test]
fn newest_first_waits_for_index_and_reads_only_the_requested_suffix() {
    let mut bytes = "INFO normal log event padding to exceed small storage\n"
        .repeat(100_000)
        .into_bytes();
    bytes.extend_from_slice(b"ERROR new\nWARN latest\n");
    let session = InsightsTestSession::open(
        Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///newest.log").unwrap(),
            data: Arc::new(bytes),
        }),
        "log",
    )
    .unwrap();
    let c = CancelToken::new();
    let (first, job) = session
        .start_filter_progressive(
            TextFilterQuery {
                recent_lines: Some(10_000),
                exclude: "padding".into(),
                ..Default::default()
            },
            &c,
        )
        .unwrap();
    assert!(first.scanning);
    session
        .run_progressive_filter_job(job.unwrap(), &c)
        .unwrap();
    let summary = session.filter_status();
    assert_eq!((summary.matched_lines, summary.scanned_lines), (2, 10_000));
    let rows = session.read_filtered_viewport(0, 2, 0, 240).unwrap().lines;
    assert_eq!(
        (rows[0].line_number, rows[1].line_number),
        (100_001, 100_000)
    );
    assert_eq!(rows[0].text, "WARN latest");
    assert_eq!(rows[1].text, "ERROR new");
}

#[test]
fn reverse_windows_preserve_lines_and_stop_at_latest_match() {
    let mut data = "2026-12-04T09:00:00Z INFO old\n".repeat(5_000);
    data.push_str("2026-12-04T10:00:00Z ERROR one\n2026-12-04T10:05:00Z ERROR two\n  at caller");
    for bytes in [
        data.as_bytes().to_vec(),
        std::iter::once(0xfeff)
            .chain(data.encode_utf16())
            .flat_map(u16::to_le_bytes)
            .collect(),
    ] {
        let session = InsightsTestSession::open(
            Arc::new(MemHandle {
                uri: ResourceUri::parse("file:///reverse.log").unwrap(),
                data: Arc::new(bytes),
            }),
            "log",
        )
        .unwrap();
        let summary = session
            .apply_filter(
                TextFilterQuery {
                    recent_lines: Some(4500),
                    ..Default::default()
                },
                &CancelToken::new(),
            )
            .unwrap();
        assert_eq!((summary.matched_lines, summary.scanned_lines), (4500, 4500));
        let rows = session
            .read_filtered_viewport(4095, 2, 0, 240)
            .unwrap()
            .lines;
        assert_eq!((rows[0].line_number, rows[1].line_number), (907, 906));
        let summary = session
            .apply_filter(
                TextFilterQuery {
                    recent_ms: Some(300_000),
                    ..Default::default()
                },
                &CancelToken::new(),
            )
            .unwrap();
        assert_eq!(summary.matched_lines, 2);
        let summary = session
            .apply_filter(
                TextFilterQuery {
                    last_only: true,
                    levels: vec!["error".into()],
                    ..Default::default()
                },
                &CancelToken::new(),
            )
            .unwrap();
        assert_eq!(summary.matched_lines, 1);
        let row = &session.read_filtered_viewport(0, 1, 0, 240).unwrap().lines[0];
        assert_eq!(row.line_number, 5001);
        assert!(row.text.ends_with("two"));
    }
}

#[test]
fn recent_ms_streams_bounded_chunks_and_checks_even_an_isolated_prefix_spike() {
    // LOG-19: 200k lines, 1s apart. Recent 60s = last 61 lines.
    let build = |spike_interval: Option<u64>| {
        let mut data = String::new();
        let mut expected = 0u64;
        for i in 0..200_000u64 {
            // The 200k interval gives just one spike at line zero, beyond
            // multiple perfectly ordered chunks older than the cutoff.
            let sec = if spike_interval.is_some_and(|step| i.is_multiple_of(step)) {
                199_999
            } else {
                i
            };
            if sec >= 199_999 - 60 {
                expected += 1;
            }
            data.push_str(&format!(
                "2026-12-{:02}T{:02}:{:02}:{:02}Z INFO line {i}\n",
                1 + sec / 86_400,
                (sec / 3_600) % 24,
                (sec / 60) % 60,
                sec % 60,
            ));
        }
        (data.into_bytes(), expected)
    };
    for interval in [Some(200_000), Some(5_000), None] {
        let (bytes, expected) = build(interval);
        let session = InsightsTestSession::open(
            Arc::new(MemHandle {
                uri: ResourceUri::parse("file:///recent-early-stop.log").unwrap(),
                data: Arc::new(bytes),
            }),
            "log",
        )
        .unwrap();
        let cancel = CancelToken::new();
        session.complete_background_index(&cancel).unwrap();
        let (first, job) = session
            .start_filter_progressive(
                TextFilterQuery {
                    recent_ms: Some(60_000),
                    ..Default::default()
                },
                &cancel,
            )
            .unwrap();
        assert!(first.scanning && first.scanned_lines <= 65_536);
        assert!(first.matched_lines >= 61);
        session
            .run_progressive_filter_job(job.unwrap(), &cancel)
            .unwrap();
        let summary = session.filter_status();
        assert_eq!(summary.matched_lines, expected, "interval={interval:?}");
        assert_eq!(summary.scanned_lines, 200_000);
        assert!(!summary.partial && !summary.scanning);
    }
}

#[test]
fn recent_window_anchors_on_last_parseable_line_not_a_future_spike() {
    let session = InsightsTestSession::open(
        Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///recent-tail.log").unwrap(),
            data: Arc::new(
                b"2026-12-01T00:01:00Z INFO first\n2026-12-01T11:00:00Z INFO spike\n2026-12-01T00:02:00Z INFO last\nno timestamp\n".to_vec(),
            ),
        }),
        "log",
    )
    .unwrap();
    let summary = session
        .apply_filter(
            TextFilterQuery {
                recent_ms: Some(60_000),
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(summary.matched_lines, 2);
    let rows = session.read_filtered_viewport(0, 2, 0, 128).unwrap();
    assert_eq!(
        (rows.lines[0].line_number, rows.lines[1].line_number),
        (2, 0)
    );
}

struct CountingHandle {
    uri: ResourceUri,
    data: Arc<Vec<u8>>,
    opens: Arc<AtomicUsize>,
    bytes_read: Arc<AtomicUsize>,
}

struct MeteredReader {
    cursor: Cursor<Vec<u8>>,
    bytes_read: Arc<AtomicUsize>,
}

impl Read for MeteredReader {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        let n = self.cursor.read(buffer)?;
        self.bytes_read.fetch_add(n, Ordering::SeqCst);
        Ok(n)
    }
}

impl Seek for MeteredReader {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        self.cursor.seek(pos)
    }
}

impl ResourceHandle for CountingHandle {
    fn uri(&self) -> &ResourceUri {
        &self.uri
    }
    fn try_local_path(&self) -> Option<&Path> {
        None
    }
    fn size_bytes(&self) -> Option<u64> {
        Some(self.data.len() as u64)
    }
    fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
        Ok(Box::new(Cursor::new(Arc::clone(&self.data).to_vec())))
    }
    fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
        self.opens.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(MeteredReader {
            cursor: Cursor::new(Arc::clone(&self.data).to_vec()),
            bytes_read: Arc::clone(&self.bytes_read),
        }))
    }
}

#[test]
fn histogram_cache_keeps_full_and_filtered_entries() {
    // LOG-19: toggling full <-> filtered must hit the cache on the
    // second round instead of evicting each other (single-entry cache
    // rescanned ~4s per toggle on the 700k-line sample).
    let mut data = String::new();
    for i in 0..200_000u64 {
        data.push_str(&format!(
            "2026-12-{:02}T{:02}:{:02}:{:02}Z {} line {i}\n",
            1 + i / 86_400,
            (i / 3_600) % 24,
            (i / 60) % 60,
            i % 60,
            if i % 1_000 == 0 { "ERROR" } else { "INFO" },
        ));
    }
    let opens = Arc::new(AtomicUsize::new(0));
    let session = InsightsTestSession::open(
        Arc::new(CountingHandle {
            uri: ResourceUri::parse("file:///hist-cache.log").unwrap(),
            data: Arc::new(data.into_bytes()),
            opens: Arc::clone(&opens),
            bytes_read: Arc::new(AtomicUsize::new(0)),
        }),
        "log",
    )
    .unwrap();
    let cancel = CancelToken::new();
    // Force indexing to completion: partial histograms are never cached.
    session.read_viewport(199_999, 1, 0, 240).unwrap();
    session
        .apply_filter(
            TextFilterQuery {
                levels: vec!["error".into()],
                ..Default::default()
            },
            &cancel,
        )
        .unwrap();
    let hist = |use_filter: bool| {
        session
            .compute_time_histogram_with_options(48, None, None, use_filter, &cancel)
            .unwrap()
    };
    let full1 = hist(false);
    let filtered1 = hist(true);
    assert_eq!(full1.total_matched, 200_000);
    assert_eq!(filtered1.total_matched, 200);
    opens.store(0, Ordering::SeqCst);
    let full2 = hist(false);
    let filtered2 = hist(true);
    assert_eq!(full2.total_matched, 200_000);
    assert_eq!(filtered2.total_matched, 200);
    assert_eq!(
        opens.load(Ordering::SeqCst),
        0,
        "second toggle round must be served from cache, no rescan"
    );
}

#[test]
fn progressive_filter_reports_a_million_row_limit() {
    let session = InsightsTestSession::open(
        Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///cap.log").unwrap(),
            data: Arc::new(b"INFO\n".repeat(1_200_000)),
        }),
        "log",
    )
    .unwrap();
    let cancel = CancelToken::new();
    let (_, job) = session
        .start_filter_progressive(
            TextFilterQuery {
                include: "INFO".into(),
                ..Default::default()
            },
            &cancel,
        )
        .unwrap();
    session
        .run_progressive_filter_job(job.unwrap(), &cancel)
        .unwrap();
    let summary = session.filter_status();
    assert_eq!(summary.matched_lines, 1_000_000);
    assert!(summary.truncated && !summary.scanning);
}

#[test]
fn poll_tail_handles_append_truncate_and_rotation_without_locking() {
    let dir = std::env::temp_dir().join(format!("omniview_tail_test_{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let log_path = dir.join("service.log");
    fs::write(
        &log_path,
        b"2026-12-04T10:00:00Z INFO startup\n2026-12-04T10:00:01Z ERROR first fail\n",
    )
    .unwrap();

    let uri = omniview_core::ResourceUri::parse(&format!(
        "file:///{}",
        log_path
            .to_string_lossy()
            .replace('\\', "/")
            .trim_start_matches('/')
    ))
    .unwrap();
    let handle = Arc::new(DynamicFileHandle {
        uri,
        path: log_path.clone(),
    });
    let session = InsightsTestSession::open(handle, "log").unwrap();

    let summary = session
        .apply_filter(
            TextFilterQuery {
                include: String::new(),
                exclude: String::new(),
                case_sensitive: false,
                use_regex: false,
                levels: vec!["error".to_string()],
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(summary.matched_lines, 1);

    // 1. Append new lines
    {
        let mut f = fs::OpenOptions::new().append(true).open(&log_path).unwrap();
        f.write_all(
            b"2026-12-04T10:00:02Z WARN retrying\n2026-12-04T10:00:03Z ERROR second fail\n",
        )
        .unwrap();
    }
    let poll1 = session.poll_tail().unwrap();
    assert_eq!(poll1.kind, TailPollKind::Appended);
    assert_eq!(poll1.total_lines, 4);
    assert_eq!(poll1.added_lines, 2);
    assert_eq!(poll1.filtered_total_lines, Some(2));

    // 2. Truncate file to smaller size
    fs::write(&log_path, b"2026-12-04T10:05:00Z INFO truncated\n").unwrap();
    let poll2 = session.poll_tail().unwrap();
    assert_eq!(poll2.kind, TailPollKind::Truncated);
    assert_eq!(poll2.total_lines, 1);
    assert_eq!(poll2.filtered_total_lines, Some(0));

    // 3. Rotate file (rename old and create fresh file)
    let rotated = dir.join("service.log.1");
    fs::rename(&log_path, &rotated).unwrap();
    // While file is briefly absent, poll_tail stays graceful
    let transient = session.poll_tail().unwrap();
    assert_eq!(transient.kind, TailPollKind::Unchanged);

    std::thread::sleep(std::time::Duration::from_millis(30));
    fs::write(
        &log_path,
        b"2026-12-04T10:06:00Z ERROR new rotated line\n2026-12-04T10:06:01Z INFO ok\n",
    )
    .unwrap();
    let poll3 = session.poll_tail().unwrap();
    assert_eq!(poll3.kind, TailPollKind::Rotated);
    assert_eq!(poll3.total_lines, 2);
    assert_eq!(poll3.filtered_total_lines, Some(1));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn jumps_to_timestamp_and_computes_minimap_in_session() {
    let content = concat!(
        "2026-12-04T09:59:58Z INFO init service\n",
        "2026-12-04T10:00:10Z ERROR unhandled exception\n",
        "    at app.main(App.java:12)\n",
        "    Caused by: java.io.IOException: reset\n",
        "2026-12-04T10:02:00Z WARN cache miss\n",
        "2026-12-04T10:05:00Z INFO steady\n",
    );
    let handle = Arc::new(MemHandle {
        uri: ResourceUri::parse("file:///D:/logs/p1.log").unwrap(),
        data: Arc::new(content.as_bytes().to_vec()),
    });
    let session = InsightsTestSession::open(handle, "log").unwrap();
    session
        .apply_filter(
            TextFilterQuery {
                include: String::new(),
                exclude: String::new(),
                case_sensitive: false,
                use_regex: false,
                levels: vec!["error".to_string()],
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();

    let jump = session.jump_to_timestamp("10:01:30").unwrap();
    assert!(jump.found);
    assert_eq!(jump.line_number, 4);

    let minimap = session.compute_minimap(24, &CancelToken::new()).unwrap();
    assert_eq!(minimap.total_lines, 6);
    assert_eq!(minimap.buckets.len(), 24);
    assert_eq!(
        minimap.buckets.iter().map(|b| b.error_count).sum::<u32>(),
        1
    );
    assert_eq!(
        minimap.buckets.iter().map(|b| b.match_count).sum::<u32>(),
        3
    );
}

#[test]
fn builds_time_histogram_filters_time_range_and_exports_sanitized_excerpts() {
    let content = concat!(
        "2026-12-04T10:00:00Z INFO login user=alice@example.com\n",
        "2026-12-04T10:01:00Z ERROR Authorization: Bearer tok_12345678 from 10.1.2.3\n",
        "2026-12-04T10:05:00Z INFO health ok\n",
    );
    let handle = Arc::new(MemHandle {
        uri: ResourceUri::parse("file:///D:/logs/p2.log").unwrap(),
        data: Arc::new(content.as_bytes().to_vec()),
    });
    let session = InsightsTestSession::open(handle, "log").unwrap();

    let hist = session
        .compute_time_histogram(12, &CancelToken::new())
        .unwrap();
    assert!(hist.has_timestamps);
    assert_eq!(hist.buckets.iter().map(|b| b.error_count).sum::<u32>(), 1);

    let b0 = &hist.buckets[0];
    let b2 = &hist.buckets[2];
    let summary = session
        .apply_filter(
            TextFilterQuery {
                include: String::new(),
                exclude: String::new(),
                case_sensitive: false,
                use_regex: false,
                levels: vec![],
                start_ts_ms: Some(b0.start_ms),
                end_ts_ms: Some(b2.end_ms),
                include_stack_traces: true,
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(summary.matched_lines, 2);

    let filtered_excerpt = session
        .build_excerpt(TextExcerptSource::Filtered, &[], true, 100)
        .unwrap();
    assert_eq!(filtered_excerpt.line_count, 2);
    assert!(filtered_excerpt.content.contains("[REDACTED_EMAIL]"));
    assert!(filtered_excerpt.content.contains("[REDACTED_TOKEN]"));
    assert!(filtered_excerpt.content.contains("[REDACTED_IP]"));
    assert!(filtered_excerpt.redacted_count >= 3);

    let bm_excerpt = session
        .build_excerpt(TextExcerptSource::Bookmarks, &[1], false, 100)
        .unwrap();
    assert_eq!(bm_excerpt.line_count, 1);
    assert_eq!(bm_excerpt.redacted_count, 0);
    assert!(bm_excerpt.content.contains("10.1.2.3"));
}

#[test]
fn preserves_multiline_stack_traces_when_filtering_and_respects_toggle_exclude_and_cap() {
    let content = concat!(
        "2026-12-04T10:00:00Z INFO boot complete\n",
        "2026-12-04T10:00:01Z ERROR java.lang.RuntimeException: boom\n",
        "    at com.acme.Service.run(Service.java:42)\n",
        "    at com.acme.Main.main(Main.java:10)\n",
        "Caused by: java.io.IOException: pipe broken\n",
        "    ... 14 more\n",
        "2026-12-04T10:00:02Z ERROR Traceback (most recent call last):\n",
        "  File \"/srv/app.py\", line 88, in handle\n",
        "    raise ValueError('bad input')\n",
        "ValueError: bad input\n",
        "2026-12-04T10:00:03Z INFO heartbeat\n",
        "2026-12-04T10:00:04Z ERROR goroutine 7 [running]:\n",
        "main.worker(0x1)\n",
        "\t/app/worker.go:19 +0x3c\n",
        "2026-12-04T10:00:05Z ERROR panic: index out of bounds\n",
        "   0: std::panicking::rust_panic\n",
        "             at /rustc/lib.rs:55\n",
        "2026-12-04T10:00:06Z INFO recovered\n",
    );
    let handle = Arc::new(MemHandle {
        uri: ResourceUri::parse("file:///D:/logs/stacks.log").unwrap(),
        data: Arc::new(content.as_bytes().to_vec()),
    });
    let session = InsightsTestSession::open(handle, "log").unwrap();

    // 1. Default include_stack_traces = true keeps Java, Python, Go, Rust stacks
    let summary = session
        .apply_filter(
            TextFilterQuery {
                levels: vec!["error".to_string()],
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(summary.level_counts.error, 4);
    assert_eq!(summary.attached_stack_lines, 11);
    assert_eq!(summary.matched_lines, 15);
    let vp = session.read_filtered_viewport(0, 30, 0, 512).unwrap();
    let texts: Vec<&str> = vp.lines.iter().map(|l| l.text.as_str()).collect();
    assert!(texts.iter().any(|t| t.contains("Service.java:42")));
    assert!(texts
        .iter()
        .any(|t| t.contains("raise ValueError('bad input')")));
    assert!(texts.iter().any(|t| t.contains("ValueError: bad input")));
    assert!(texts.iter().any(|t| t.contains("/app/worker.go:19")));
    assert!(texts.iter().any(|t| t.contains("/rustc/lib.rs:55")));
    assert!(!texts.iter().any(|t| t.contains("heartbeat")));

    // 2. Disable include_stack_traces -> keeps only header lines
    let single_only = session
        .apply_filter(
            TextFilterQuery {
                levels: vec!["error".to_string()],
                include_stack_traces: false,
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(single_only.attached_stack_lines, 0);
    assert_eq!(single_only.matched_lines, 4);

    // 3. Exclude still overrides attached stack lines
    let excluded = session
        .apply_filter(
            TextFilterQuery {
                levels: vec!["error".to_string()],
                exclude: "Main.java".to_string(),
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(excluded.matched_lines, 14);
    let ex_vp = session.read_filtered_viewport(0, 30, 0, 512).unwrap();
    assert!(!ex_vp.lines.iter().any(|l| l.text.contains("Main.java")));

    // 4. Cap at MAX_STACK_FOLLOW_LINES (200)
    let mut huge_stack = String::from("2026-12-04T10:00:00Z ERROR giant\n");
    for idx in 0..250 {
        huge_stack.push_str(&format!("    at com.acme.F.m{idx}(F.java:{idx})\n"));
    }
    let cap_handle = Arc::new(MemHandle {
        uri: ResourceUri::parse("file:///D:/logs/giant-stack.log").unwrap(),
        data: Arc::new(huge_stack.into_bytes()),
    });
    let cap_session = InsightsTestSession::open(cap_handle, "log").unwrap();
    let cap_summary = cap_session
        .apply_filter(
            TextFilterQuery {
                levels: vec!["error".to_string()],
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(
        cap_summary.attached_stack_lines,
        omniview_ext_text_insights::filter::MAX_STACK_FOLLOW_LINES as u64
    );
    assert_eq!(
        cap_summary.matched_lines,
        1 + omniview_ext_text_insights::filter::MAX_STACK_FOLLOW_LINES as u64
    );
}

#[test]
fn tail_preview_uses_new_index_and_merges_without_duplicates() {
    let path = std::env::temp_dir().join(format!(
        "ov-tail-preview-{}-{}.log",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .unwrap();
    let row = b"INFO heartbeat 01234567890123456789012345678901234567890123456789\n";
    file.write_all(&row.repeat(300_000)).unwrap();
    let session = InsightsTestSession::open(
        Arc::new(DynamicFileHandle {
            uri: ResourceUri::parse("file:///tail-preview.log").unwrap(),
            path: path.clone(),
        }),
        "log",
    )
    .unwrap();
    let c = CancelToken::new();
    session.complete_background_index(&c).unwrap();
    session
        .apply_filter(
            TextFilterQuery {
                include: "ERROR".into(),
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    for n in 1..=3 {
        writeln!(file, "ERROR {n}").unwrap();
        session.poll_tail().unwrap();
        assert!(session.complete_background_index(&c).unwrap().1);
        let vp = session.read_filtered_viewport(0, 10, 0, 256).unwrap();
        assert_eq!(vp.total_matched, n);
        // LOG-09: appends extend the filter incrementally and catch up in
        // the same poll instead of restarting a full rescan.
        assert!(!vp.scanning);
        assert_eq!(vp.lines.last().unwrap().line_number, 299_999 + n);
        assert_eq!(vp.lines.last().unwrap().text, format!("ERROR {n}"));
    }
    let excerpt = session
        .build_excerpt(TextExcerptSource::Filtered, &[], false, 10)
        .unwrap();
    assert!(!excerpt.truncated);
    assert_eq!(excerpt.line_count, 3);
    assert!(excerpt.content.contains("ERROR 3"));
    for _ in 0..10 {
        let status = session.filter_status();
        assert_eq!(status.matched_lines, 3);
        if !status.scanning {
            break;
        }
    }
    let done = session.filter_status();
    assert!(!done.scanning && !done.partial);
    assert_eq!(done.scanned_lines, 300_003);
    assert_eq!(done.level_counts.error, 3);
    drop(file);
    drop(session);
    fs::remove_file(path).unwrap();
}

#[test]
fn rotation_preview_retires_without_hole_or_count_regression() {
    // LOG-13: preview retirement must keep uncovered suffix matches
    // visible (no hole, no total/level-count regression) while the
    // forward scan catches up after rotation.
    let dir = std::env::temp_dir().join(format!(
        "ov-preview-retire-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join("service.log");
    let row = b"INFO heartbeat 01234567890123456789012345678901234567890123456789\n";
    fs::write(&path, row.repeat(300_000)).unwrap();
    let session = InsightsTestSession::open(
        Arc::new(DynamicFileHandle {
            uri: ResourceUri::parse("file:///preview-retire.log").unwrap(),
            path: path.clone(),
        }),
        "log",
    )
    .unwrap();
    let c = CancelToken::new();
    session.complete_background_index(&c).unwrap();
    session
        .apply_filter(
            TextFilterQuery {
                include: "ERROR".into(),
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    // Rotate to a new large file with errors spread through it, including
    // one inside the preview suffix.
    fs::rename(&path, dir.join("service.log.1")).unwrap();
    {
        let mut file = fs::File::create(&path).unwrap();
        for i in 0..300_000u64 {
            if i % 100_000 == 0 || i == 299_999 {
                writeln!(file, "ERROR rotated-{i} padding 01234567890123456789").unwrap();
            } else {
                file.write_all(row).unwrap();
            }
        }
    }
    session.poll_tail().unwrap();
    session.complete_background_index(&c).unwrap();
    let mut last_matched = 0u64;
    let mut last_errors = 0u64;
    for _ in 0..200 {
        let status = session.filter_status();
        assert!(
            status.matched_lines >= last_matched,
            "matched regressed {} -> {}",
            last_matched,
            status.matched_lines
        );
        assert!(
            status.level_counts.error >= last_errors,
            "error count regressed {} -> {}",
            last_errors,
            status.level_counts.error
        );
        last_matched = status.matched_lines;
        last_errors = status.level_counts.error;
        if !status.scanning {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let done = session.filter_status();
    assert!(!done.scanning);
    assert_eq!(done.matched_lines, 4);
    assert_eq!(done.level_counts.error, 4);
    let vp = session.read_filtered_viewport(0, 10, 0, 256).unwrap();
    let lines: Vec<u64> = vp.lines.iter().map(|l| l.line_number).collect();
    assert_eq!(lines, vec![0, 100_000, 200_000, 299_999]);
    drop(session);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn large_tail_filter_appends_catch_up_without_duplicates() {
    let path = std::env::temp_dir().join(format!(
        "ov-tail-incremental-{}-{}.log",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .unwrap();
    for i in 0..300_000u64 {
        if i % 50_000 == 0 {
            writeln!(
                file,
                "ERROR seed-{i} padding 012345678901234567890123456789"
            )
            .unwrap();
        } else {
            writeln!(
                file,
                "INFO heartbeat {i} padding 01234567890123456789012345"
            )
            .unwrap();
        }
    }
    file.flush().unwrap();
    let session = InsightsTestSession::open(
        Arc::new(DynamicFileHandle {
            uri: ResourceUri::parse("file:///tail-incremental.log").unwrap(),
            path: path.clone(),
        }),
        "log",
    )
    .unwrap();
    let c = CancelToken::new();
    session.complete_background_index(&c).unwrap();
    let summary = session
        .apply_filter(
            TextFilterQuery {
                include: "ERROR".into(),
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(summary.matched_lines, 6);
    assert!(!summary.scanning);

    // Continuous appends: total monotonic, added exact, filter catches up
    // in the same poll, no duplicates.
    let mut prev_total = 300_000u64;
    for n in 1..=5u64 {
        writeln!(file, "ERROR appended-{n}").unwrap();
        file.flush().unwrap();
        let poll = session.poll_tail().unwrap();
        assert_eq!(poll.kind, TailPollKind::Appended);
        assert_eq!(poll.added_lines, 1);
        assert!(poll.total_lines > prev_total);
        prev_total = poll.total_lines;
        assert_eq!(poll.filtered_total_lines, Some(6 + n));
        let status = session.filter_status();
        assert!(!status.scanning, "filter must catch up, not restart");
        assert_eq!(status.matched_lines, 6 + n);
        assert_eq!(status.scanned_lines, 300_000 + n);
        assert_eq!(status.level_counts.error, 6 + n);
    }

    // A partial last line extended by the next append is replaced, not
    // duplicated.
    write!(file, "ERROR partial").unwrap();
    file.flush().unwrap();
    let poll = session.poll_tail().unwrap();
    assert_eq!(poll.filtered_total_lines, Some(12));
    writeln!(file, " completed").unwrap();
    writeln!(file, "ERROR next").unwrap();
    file.flush().unwrap();
    let poll = session.poll_tail().unwrap();
    assert_eq!(poll.filtered_total_lines, Some(13));
    let vp = session.read_filtered_viewport(0, 20, 0, 256).unwrap();
    assert_eq!(vp.total_matched, 13);
    let numbers: Vec<u64> = vp.lines.iter().map(|l| l.line_number).collect();
    let mut sorted = numbers.clone();
    sorted.sort_unstable();
    sorted.dedup();
    assert_eq!(numbers, sorted, "matched lines unique and ordered");
    assert!(vp.lines.iter().any(|l| l.text == "ERROR partial completed"));
    let status = session.filter_status();
    assert!(!status.scanning && !status.partial);
    assert_eq!(status.scanned_lines, 300_007);

    drop(file);
    drop(session);
    fs::remove_file(path).unwrap();
}

#[test]
fn appends_during_progressive_filter_scan_are_not_lost() {
    let path = std::env::temp_dir().join(format!(
        "ov-tail-scanning-{}-{}.log",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .unwrap();
    let row = b"INFO heartbeat 01234567890123456789012345678901234567890123456789\n";
    file.write_all(&row.repeat(300_000)).unwrap();
    file.flush().unwrap();
    let session = InsightsTestSession::open(
        Arc::new(DynamicFileHandle {
            uri: ResourceUri::parse("file:///tail-scanning.log").unwrap(),
            path: path.clone(),
        }),
        "log",
    )
    .unwrap();
    session
        .complete_background_index(&CancelToken::new())
        .unwrap();
    let cancel = CancelToken::new();
    let (summary, job) = session
        .start_filter_progressive(
            TextFilterQuery {
                include: "ERROR".into(),
                ..Default::default()
            },
            &cancel,
        )
        .unwrap();
    assert!(summary.scanning);
    let job = job.expect("progressive job");

    // Appends while scanning extend the job's target EOF; the generation
    // is not restarted and the new matches are picked up by the same job.
    for n in 1..=3 {
        writeln!(file, "ERROR during-{n}").unwrap();
        file.flush().unwrap();
        let poll = session.poll_tail().unwrap();
        assert_eq!(poll.kind, TailPollKind::Appended);
    }
    session.run_progressive_filter_job(job, &cancel).unwrap();
    let status = session.filter_status();
    assert!(!status.scanning && !status.partial);
    assert_eq!(status.matched_lines, 3);
    assert_eq!(status.scanned_lines, 300_003);
    assert_eq!(status.level_counts.error, 3);
    let vp = session.read_filtered_viewport(0, 10, 0, 256).unwrap();
    assert_eq!(vp.total_matched, 3);
    assert_eq!(vp.lines.last().unwrap().text, "ERROR during-3");

    drop(file);
    drop(session);
    fs::remove_file(path).unwrap();
}

#[test]
fn tail_append_attaches_split_stack_frames_and_batch_read_lines_works() {
    let dir = std::env::temp_dir().join(format!(
        "omniview_p3_tail_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&dir).unwrap();
    let log_path = dir.join("tail_stack.log");
    fs::write(&log_path, b"2026-12-04T10:00:00Z ERROR initial fail\n").unwrap();

    let uri = ResourceUri::parse(&format!(
        "file:///{}",
        log_path
            .to_string_lossy()
            .replace('\\', "/")
            .trim_start_matches('/')
    ))
    .unwrap();
    let handle = Arc::new(DynamicFileHandle {
        uri,
        path: log_path.clone(),
    });
    let session = InsightsTestSession::open(handle, "log").unwrap();
    let init_summary = session
        .apply_filter(
            TextFilterQuery {
                levels: vec!["error".to_string()],
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(init_summary.matched_lines, 1);

    {
        let mut f = fs::OpenOptions::new().append(true).open(&log_path).unwrap();
        f.write_all(b"    at com.acme.Worker.call(Worker.java:21)\n2026-12-04T10:00:02Z INFO ok\n")
            .unwrap();
    }
    let poll = session.poll_tail().unwrap();
    assert_eq!(poll.kind, TailPollKind::Appended);
    assert_eq!(poll.filtered_total_lines, Some(2));

    let picked = session.read_lines_by_numbers(&[2, 0, 1], 0, 256).unwrap();
    assert_eq!(picked.len(), 3);
    assert_eq!(picked[0].line_number, 2);
    assert!(picked[0].text.contains("INFO ok"));
    assert_eq!(picked[2].line_number, 1);
    assert!(picked[2].text.contains("Worker.java:21"));

    let mut f = fs::OpenOptions::new().append(true).open(&log_path).unwrap();
    writeln!(f, "ERROR {}needle", "x".repeat(2000)).unwrap();
    session
        .apply_filter(
            TextFilterQuery {
                include: "needle".into(),
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(session.poll_tail().unwrap().filtered_total_lines, Some(1));
    assert!(!session.filter_status().partial);
    drop(f);

    // Large-file (> 4 MB) read_lines_by_numbers check
    let mut big = Vec::with_capacity(4 * 1024 * 1024 + 4096);
    let mut line_idx = 0u64;
    while big.len() < 4 * 1024 * 1024 + 512 {
        let entry = format!("line-{line_idx:06} payload=ok\n");
        big.extend_from_slice(entry.as_bytes());
        line_idx += 1;
    }
    let big_handle = Arc::new(MemHandle {
        uri: ResourceUri::parse("file:///D:/logs/big_batch.log").unwrap(),
        data: Arc::new(big),
    });
    let big_session = InsightsTestSession::open(big_handle, "log").unwrap();
    big_session
        .complete_background_index(&CancelToken::new())
        .unwrap();
    let big_picked = big_session
        .read_lines_by_numbers(&[0, 500, line_idx - 1], 0, 128)
        .unwrap();
    assert_eq!(big_picked.len(), 3);
    assert!(big_picked[0].text.starts_with("line-000000"));
    assert!(big_picked[1].text.starts_with("line-000500"));
    assert!(big_picked[2]
        .text
        .starts_with(&format!("line-{:06}", line_idx - 1)));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn computes_disjunctive_facet_counts_and_reads_large_filtered_lines_before_bg_index_completes() {
    // 1. Disjunctive facet counts: include/exclude constrain level_counts
    let facet_log = concat!(
        "2026-12-04T10:00:00Z ERROR auth failed\n",
        "2026-12-04T10:00:01Z INFO checkout ok\n",
        "2026-12-04T10:00:02Z WARN checkout slow\n",
    );
    let small_handle = Arc::new(MemHandle {
        uri: ResourceUri::parse("file:///D:/logs/facet.log").unwrap(),
        data: Arc::new(facet_log.as_bytes().to_vec()),
    });
    let small_session = InsightsTestSession::open(small_handle, "log").unwrap();
    let summary = small_session
        .apply_filter(
            TextFilterQuery {
                include: "checkout".to_string(),
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(summary.level_counts.error, 0);
    assert_eq!(summary.level_counts.warn, 1);
    assert_eq!(summary.level_counts.info, 1);

    // 2. Large-file (> 4 MB) filter BEFORE complete_background_index: ERROR appears past line 2000
    let mut big = Vec::with_capacity(4 * 1024 * 1024 + 8192);
    let mut idx = 0u64;
    while big.len() < 4 * 1024 * 1024 + 2048 {
        if idx == 3500 {
            big.extend_from_slice(
                b"2026-12-04T10:35:00Z ERROR late crash past initial 2000 scan\n",
            );
        } else {
            big.extend_from_slice(
                format!("2026-12-04T10:00:00Z INFO padding line {idx:06}\n").as_bytes(),
            );
        }
        idx += 1;
    }
    let big_handle = Arc::new(MemHandle {
        uri: ResourceUri::parse("file:///D:/logs/late_error.log").unwrap(),
        data: Arc::new(big),
    });
    // Open without calling complete_background_index first!
    let big_session = InsightsTestSession::open(big_handle, "log").unwrap();
    assert!(!big_session.info().indexing_complete);

    let err_summary = big_session
        .apply_filter(
            TextFilterQuery {
                levels: vec!["error".to_string()],
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(err_summary.matched_lines, 1);
    assert_eq!(err_summary.level_counts.error, 1);

    let vp = big_session.read_filtered_viewport(0, 20, 0, 512).unwrap();
    assert_eq!(vp.total_matched, 1);
    assert_eq!(vp.lines.len(), 1);
    assert_eq!(vp.lines[0].line_number, 3500);
    assert!(vp.lines[0]
        .text
        .contains("late crash past initial 2000 scan"));
}

#[test]
fn e2e_user_journey_large_log_all_features_before_and_after_bg_index() {
    let dir = std::env::temp_dir().join(format!(
        "omniview_e2e_journey_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&dir).unwrap();
    let log_path = dir.join("prod_large.log");

    let mut payload = Vec::with_capacity(4 * 1024 * 1024 + 65536);
    let mut idx = 0u64;
    let mut error_line_num = 0u64;
    let mut warn_line_num = 0u64;
    while payload.len() < 4 * 1024 * 1024 + 32768 {
        if idx == 3200 {
            error_line_num = idx;
            payload.extend_from_slice(
                    b"2026-12-04T10:40:00Z ERROR auth Authorization: Bearer secret_abc99 user=alice@acme.io ip=10.2.3.4 crash\n",
                );
            idx += 1;
            payload.extend_from_slice(b"    at com.acme.AuthService.verify(AuthService.java:77)\n");
            idx += 1;
            payload.extend_from_slice(b"    at com.acme.Router.handle(Router.java:19)\n");
            idx += 1;
        } else if idx == 4500 {
            warn_line_num = idx;
            payload.extend_from_slice(
                    b"2026-12-04T10:50:00Z WARN {\"service\":\"billing\",\"latency_ms\":980,\"trace\":\"tr-4500\"}\n",
                );
            idx += 1;
        } else {
            let ts_total_secs = (idx * 2400) / 3200; // monotonic 10:00:00 -> 10:39:59 before 3200, then >= 10:40:00
            let clamped_secs = if idx < 3200 {
                ts_total_secs.min(2399)
            } else if idx < 4500 {
                (2401 + ((idx - 3200) * 590) / 1300).min(2999)
            } else {
                3001 + ((idx - 4500) / 200).min(590)
            };
            let min = clamped_secs / 60;
            let sec = clamped_secs % 60;
            payload.extend_from_slice(
                    format!(
                        "2026-12-04T10:{min:02}:{sec:02}Z INFO [health] heartbeat worker=0 row={idx:06}\n"
                    )
                    .as_bytes(),
                );
            idx += 1;
        }
    }
    let initial_total_lines = idx;
    fs::write(&log_path, &payload).unwrap();

    let uri = ResourceUri::parse(&format!(
        "file:///{}",
        log_path
            .to_string_lossy()
            .replace('\\', "/")
            .trim_start_matches('/')
    ))
    .unwrap();
    let handle = Arc::new(DynamicFileHandle {
        uri,
        path: log_path.clone(),
    });

    // Open large file WITHOUT pre-running complete_background_index (exact real user open path!)
    let session = InsightsTestSession::open(handle, "log").unwrap();
    assert!(!session.info().indexing_complete);

    // 1. Disjunctive facet counts under include filter
    let checkout_filter = session
        .apply_filter(
            TextFilterQuery {
                include: "billing".to_string(),
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(checkout_filter.level_counts.error, 0);
    assert_eq!(checkout_filter.level_counts.warn, 1);

    // 2. Filter ERROR immediately on unopened background index -> keeps error + 2 Java stack frames past line 3200
    let err_filter = session
        .apply_filter(
            TextFilterQuery {
                levels: vec!["error".to_string()],
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(err_filter.level_counts.error, 1);
    assert_eq!(err_filter.attached_stack_lines, 2);
    assert_eq!(err_filter.matched_lines, 3);

    let filtered_vp = session.read_filtered_viewport(0, 10, 0, 512).unwrap();
    assert_eq!(filtered_vp.lines.len(), 3);
    assert_eq!(filtered_vp.lines[0].line_number, error_line_num);
    assert!(filtered_vp.lines[1].text.contains("AuthService.java:77"));

    // 3. Context lines around filtered line past 3200
    let ctx = session
        .read_context_lines(error_line_num, 2, 3, 0, 256)
        .unwrap();
    assert_eq!(ctx.len(), 6);
    assert_eq!(ctx[2].line_number, error_line_num);

    // 4. Read viewport directly at warn_line_num (4500): the viewport advances
    // one bounded index segment and reports scanning state instead of blocking
    // on a full index build.
    let warn_vp = session.read_viewport(warn_line_num, 5, 0, 512).unwrap();
    assert!(warn_vp.total_lines > warn_line_num);
    assert!(warn_vp.lines[0].text.contains("tr-4500"));
    session
        .complete_background_index(&CancelToken::new())
        .unwrap();
    let warn_vp = session.read_viewport(warn_line_num, 5, 0, 512).unwrap();
    assert!(warn_vp.indexing_complete);
    assert_eq!(warn_vp.total_lines, initial_total_lines);
    assert!(warn_vp.lines[0].text.contains("tr-4500"));

    // 5. Jump by timestamp past line 3200 & verify minimap + histogram + time range filter
    let fresh_handle = Arc::new(DynamicFileHandle {
        uri: ResourceUri::parse(&format!(
            "file:///{}",
            log_path
                .to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches('/')
        ))
        .unwrap(),
        path: log_path.clone(),
    });
    let fresh_session = InsightsTestSession::open(fresh_handle, "log").unwrap();
    assert!(!fresh_session.info().indexing_complete);

    let ts_jump = fresh_session.jump_to_timestamp("10:40:00").unwrap();
    assert!(ts_jump.found);
    assert_eq!(ts_jump.line_number, error_line_num);

    let minimap = fresh_session
        .compute_minimap(32, &CancelToken::new())
        .unwrap();
    assert_eq!(minimap.total_lines, initial_total_lines);
    assert_eq!(
        minimap.buckets.iter().map(|b| b.error_count).sum::<u32>(),
        1
    );

    let hist = fresh_session
        .compute_time_histogram(12, &CancelToken::new())
        .unwrap();
    assert!(hist.has_timestamps);

    // 6. Streaming search + read_lines_by_numbers + find_next_occurrence
    let sink = SinkCollector(Mutex::new(Vec::new()));
    let hits = fresh_session
        .search(
            "tr-4500",
            "",
            false,
            false,
            99,
            1,
            &CancelToken::new(),
            &sink,
        )
        .unwrap();
    assert_eq!(hits.total_hits, 1);
    let picked = fresh_session
        .read_lines_by_numbers(&[error_line_num, warn_line_num], 0, 256)
        .unwrap();
    assert_eq!(picked.len(), 2);
    assert!(picked[0].text.contains("secret_abc99"));
    assert!(picked[1].text.contains("tr-4500"));
    assert_eq!(
        fresh_session
            .find_next_occurrence("tr-4500", 0, false, false)
            .unwrap(),
        Some(warn_line_num)
    );

    // 7. Export sanitized excerpt (filtered + bookmarks past 2000)
    fresh_session
        .apply_filter(
            TextFilterQuery {
                levels: vec!["error".to_string()],
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    let ex_filtered = fresh_session
        .build_excerpt(TextExcerptSource::Filtered, &[], true, 100)
        .unwrap();
    assert_eq!(ex_filtered.line_count, 3);
    assert!(ex_filtered.content.contains("[REDACTED_TOKEN]"));
    assert!(ex_filtered.content.contains("[REDACTED_EMAIL]"));
    assert!(ex_filtered.content.contains("[REDACTED_IP]"));

    // Clear filter restores active: false
    let cleared = fresh_session
        .apply_filter(TextFilterQuery::default(), &CancelToken::new())
        .unwrap();
    assert!(!cleared.active);

    let ex_bm = fresh_session
        .build_excerpt(TextExcerptSource::Bookmarks, &[warn_line_num], true, 100)
        .unwrap();
    assert_eq!(ex_bm.line_count, 1);
    assert!(ex_bm.content.contains("tr-4500"));

    // 8. Live Tail append + encoding switch round-trip
    {
        let mut f = fs::OpenOptions::new().append(true).open(&log_path).unwrap();
        f.write_all(b"2026-12-04T10:55:00Z ERROR final tail crash\n")
            .unwrap();
    }
    let poll = fresh_session.poll_tail().unwrap();
    assert_eq!(poll.kind, TailPollKind::Appended);
    assert_eq!(poll.added_lines, 1);

    let enc_gb = fresh_session.set_encoding("GB18030").unwrap();
    assert_eq!(enc_gb.encoding, "GB18030");
    let enc_utf = fresh_session.set_encoding("UTF-8").unwrap();
    assert_eq!(enc_utf.encoding, "UTF-8");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn progressive_filter_streams_first_screen_and_cancels_superseded_jobs() {
    let dir = std::env::temp_dir().join(format!(
        "omniview_progressive_filter_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&dir).unwrap();
    let log_path = dir.join("big_progressive.log");

    // Build > 6 MiB log so LargeTextStorage activates without complete_background_index()
    {
        let mut f = fs::File::create(&log_path).unwrap();
        for i in 0..30 {
            writeln!(f, "2026-12-05T01:00:00Z ERROR stage1-hit-{i}").unwrap();
        }
        writeln!(f, "2026-12-05T01:00:01Z WARN 支付TOKEN retry-mixed").unwrap();
        let filler =
            "2026-12-05T01:00:02Z INFO normal traffic filler payload 0123456789abcdef0123456789\n";
        for _ in 0..75_000 {
            f.write_all(filler.as_bytes()).unwrap();
        }
        for i in 0..50 {
            writeln!(
                f,
                "2026-12-05T01:05:00Z ERROR tail-hit-{i} tail_marker_only"
            )
            .unwrap();
        }
    }

    let uri = ResourceUri::parse(&format!(
        "file:///{}",
        log_path
            .to_string_lossy()
            .replace('\\', "/")
            .trim_start_matches('/')
    ))
    .unwrap();
    let handle = Arc::new(DynamicFileHandle {
        uri,
        path: log_path.clone(),
    });
    let session = InsightsTestSession::open(handle, "log").unwrap();
    assert!(!session.info().indexing_complete);

    // Stage 1 returns immediately at 4 MiB cap with scanning: true and first 30 ERRORs
    let cancel_1 = CancelToken::new();
    let (stage1, maybe_job1) = session
        .start_filter_progressive(
            TextFilterQuery {
                levels: vec!["error".to_string()],
                ..Default::default()
            },
            &cancel_1,
        )
        .unwrap();
    assert!(stage1.active);
    assert!(stage1.scanning);
    assert_eq!(stage1.matched_lines, 30);

    // O(1) offset viewport read works while sparse line index is incomplete
    let vp1 = session.read_filtered_viewport(0, 20, 0, 256).unwrap();
    assert_eq!(vp1.lines.len(), 20);
    assert!(vp1.lines[0].text.contains("stage1-hit-0"));

    // Run background Stage 2 job to completion
    let job1 = maybe_job1.expect("expected background job for > 4 MiB file");
    session.run_progressive_filter_job(job1, &cancel_1).unwrap();
    let done_status = session.filter_status();
    assert!(!done_status.scanning);
    assert_eq!(done_status.matched_lines, 80);
    assert_eq!(done_status.level_counts.error, 80);

    let vp_tail = session.read_filtered_viewport(75, 10, 0, 256).unwrap();
    assert_eq!(vp_tail.lines.len(), 5);
    assert!(vp_tail.lines[0].text.contains("tail-hit-45"));

    // Generation cancellation + mixed CJK/ASCII case-insensitive matching
    let cancel_2 = CancelToken::new();
    let (cjk_s1, maybe_job2) = session
        .start_filter_progressive(
            TextFilterQuery {
                include: "支付token".to_string(),
                case_sensitive: false,
                ..Default::default()
            },
            &cancel_2,
        )
        .unwrap();
    assert_eq!(cjk_s1.matched_lines, 1);

    // Supersede job2 with job3 before running job2
    let cancel_3 = CancelToken::new();
    let (s3, maybe_job3) = session
        .start_filter_progressive(
            TextFilterQuery {
                include: "tail_marker_only".to_string(),
                case_sensitive: false,
                ..Default::default()
            },
            &cancel_3,
        )
        .unwrap();
    assert_eq!(s3.matched_lines, 0);
    assert!(s3.scanning);

    if let Some(job2) = maybe_job2 {
        session.run_progressive_filter_job(job2, &cancel_2).unwrap();
    }
    // Stale job2 must not overwrite job3's state
    assert_eq!(session.filter_status().matched_lines, 0);

    let job3 = maybe_job3.expect("expected job3");
    session.run_progressive_filter_job(job3, &cancel_3).unwrap();
    let final_s3 = session.filter_status();
    assert!(!final_s3.scanning);
    assert_eq!(final_s3.matched_lines, 50);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn multi_term_include_and_or_and_multi_exclude_filters_accurately() {
    let sample = concat!(
        "2026-12-05T01:00:00Z INFO [search-engine] [worker-01] client=10.0.0.1 ok\n",
        "2026-12-05T01:00:01Z INFO [search-engine] [worker-02] client=10.21.15.100 noise\n",
        "2026-12-05T01:00:02Z ERROR [search-engine] [worker-01] client=10.21.15.100 timeout\n",
        "2026-12-05T01:00:03Z ERROR [payment-svc] [worker-03] 支付Timeout healthcheck\n",
        "2026-12-05T01:00:04Z ERROR [payment-svc] [worker-04] 支付timeout real_issue\n",
    );
    let handle = Arc::new(MemHandle {
        uri: ResourceUri::parse("file:///D:/logs/multi_filter.log").unwrap(),
        data: Arc::new(sample.as_bytes().to_vec()),
    });
    let session = InsightsTestSession::open(handle, "log").unwrap();

    // 1. Multi-include ALL (AND) + multi-exclude (NOR)
    let and_summary = session
        .apply_filter(
            TextFilterQuery {
                include_terms: vec!["search-engine".to_string(), "worker-01".to_string()],
                exclude_terms: vec!["10.21.15.100".to_string(), "healthcheck".to_string()],
                include_mode: FilterCombineMode::All,
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(and_summary.matched_lines, 1);
    let vp_and = session.read_filtered_viewport(0, 10, 0, 256).unwrap();
    assert_eq!(vp_and.lines[0].line_number, 0);

    // 2. Multi-include ANY (OR) + CJK/ASCII mixed case-insensitive + multi-exclude
    let or_summary = session
        .apply_filter(
            TextFilterQuery {
                include_terms: vec!["search-engine".to_string(), "支付TIMEOUT".to_string()],
                exclude_terms: vec!["10.21.15.100".to_string(), "healthcheck".to_string()],
                include_mode: FilterCombineMode::Any,
                case_sensitive: false,
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(or_summary.matched_lines, 2);
    let vp_or = session.read_filtered_viewport(0, 10, 0, 256).unwrap();
    assert_eq!(vp_or.lines[0].line_number, 0);
    assert_eq!(vp_or.lines[1].line_number, 4);

    // 3. Multi-term Find (search_multi) mirrors Filter AND/OR + multi-exclude behavior
    let sink_and = SinkCollector(Mutex::new(Vec::new()));
    let hits_and = session
        .search_multi(
            "",
            &["search-engine".to_string(), "worker-01".to_string()],
            "",
            &["10.21.15.100".to_string(), "healthcheck".to_string()],
            FilterCombineMode::All,
            false,
            false,
            10,
            1,
            &CancelToken::new(),
            &sink_and,
        )
        .unwrap();
    // Line 0 matches both include terms (2 hit anchors on line 0) and neither exclude term
    assert_eq!(hits_and.total_hits, 2);
    let collected_and = sink_and.0.lock().unwrap();
    // T1: the first confirmed hit is flushed on its own, later hits follow in another batch.
    let and_anchors: Vec<_> = collected_and
        .iter()
        .flat_map(|e| match e {
            EngineEvent::SearchHitBatch { anchors, .. } => anchors.clone(),
            _ => Vec::new(),
        })
        .collect();
    assert_eq!(and_anchors.len(), 2);
    if let EngineEvent::SearchHitBatch { anchors, .. } = &collected_and[0] {
        assert_eq!(anchors.len(), 1, "first hit must flush immediately");
    }
    for a in &and_anchors {
        if let omniview_core::AnchorCoordinate::TextByteRange { line_hint, .. } = a {
            assert_eq!(*line_hint, Some(0));
        }
    }

    let sink_or = SinkCollector(Mutex::new(Vec::new()));
    let hits_or = session
        .search_multi(
            "",
            &["search-engine".to_string(), "支付TIMEOUT".to_string()],
            "",
            &["10.21.15.100".to_string(), "healthcheck".to_string()],
            FilterCombineMode::Any,
            false,
            false,
            10,
            2,
            &CancelToken::new(),
            &sink_or,
        )
        .unwrap();
    // Matches line 0 (search-engine) and line 4 (支付timeout) = 2 hits
    assert_eq!(hits_or.total_hits, 2);
}

#[test]
fn histogram_includes_out_of_order_errors_and_maps_zoom_to_exact_source_lines() {
    let mut data = b"2026-12-20T01:00:00Z INFO warmup\n".repeat(50_000);
    data.extend_from_slice(b"2026-12-20T00:58:00Z ERROR delayed\n");
    let long = format!("2026-12-20T01:20:00Z INFO {}\n", "x".repeat(180));
    data.extend_from_slice(&long.as_bytes().repeat(20_000));
    for i in 0..=6000 {
        writeln!(
            data,
            "2026-12-20T02:{:02}:{:02}.{}Z INFO request",
            i / 600,
            i / 10 % 60,
            i % 10
        )
        .unwrap();
    }
    let session = InsightsTestSession::open(
        Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///variable.log").unwrap(),
            data: Arc::new(data),
        }),
        "log",
    )
    .unwrap();
    let c = CancelToken::new();
    session.complete_background_index(&c).unwrap();
    let full = session.compute_time_histogram(12, &c).unwrap();
    assert_eq!(full.total_matched, 76_002);
    assert_eq!(full.total_errors, 1);
    assert!(!full.partial);
    let start =
        omniview_ext_text_insights::analysis::extract_line_timestamp_ms("2026-12-20T02:00:00Z")
            .unwrap();
    let zoom = session
        .compute_time_histogram_with_options(12, Some(start), Some(start + 600_000), false, &c)
        .unwrap();
    assert_eq!(zoom.buckets[0].start_line, 70_001);
    assert_eq!(zoom.total_matched, 6001);
    for pair in zoom.buckets.windows(2) {
        assert_eq!(pair[0].end_ms + 1, pair[1].start_ms);
    }
    let bucket = &zoom.buckets[1];
    let filtered = session
        .apply_filter(
            TextFilterQuery {
                start_ts_ms: Some(bucket.start_ms),
                end_ts_ms: Some(bucket.end_ms),
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(filtered.matched_lines, 500);
    assert_eq!(filtered.matched_lines, u64::from(bucket.total_count));
}

#[test]
fn large_file_exact_filtered_and_zoomed_histogram_streams_without_sampling() {
    let dir = std::env::temp_dir().join(format!(
        "omniview_hist_large_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&dir).unwrap();
    let log_path = dir.join("large_hist.log");

    // > 5 MiB so LargeTextStorage is active cleanly
    {
        let mut f = fs::File::create(&log_path).unwrap();
        for i in 0..70_000u64 {
            let sec = i % 60;
            let min = (i / 60) % 60;
            let hr = i / 3600;
            if i == 100 || i == 69_900 {
                writeln!(
                        f,
                        "2026-12-05T{hr:02}:{min:02}:{sec:02}Z ERROR [payment-svc] critical_spike line={i} padding_0123456789abcdef0123456789"
                    )
                    .unwrap();
            } else {
                writeln!(
                        f,
                        "2026-12-05T{hr:02}:{min:02}:{sec:02}Z INFO  [api-gateway] healthy traffic line={i} padding_0123456789abcdef0123456789"
                    )
                    .unwrap();
            }
        }
    }

    let uri = ResourceUri::parse(&format!(
        "file:///{}",
        log_path
            .to_string_lossy()
            .replace('\\', "/")
            .trim_start_matches('/')
    ))
    .unwrap();
    let handle = Arc::new(DynamicFileHandle {
        uri,
        path: log_path.clone(),
    });
    let session = InsightsTestSession::open(handle, "log").unwrap();

    // Unfiltered large histogram -> sampled == false, exact 70,000 matched lines, 2 errors
    let full = session
        .compute_time_histogram_with_options(24, None, None, true, &CancelToken::new())
        .unwrap();
    assert!(full.has_timestamps);
    assert!(!full.sampled);
    assert!(!full.filtered);
    assert_eq!(full.total_matched, 70_000);
    assert_eq!(full.total_errors, 2);

    // Apply payment-svc filter, then verify timeline reflects only the 2 filtered ERROR lines
    session
        .apply_filter(
            TextFilterQuery {
                include: "payment-svc".to_string(),
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    let filtered_hist = session
        .compute_time_histogram_with_options(24, None, None, true, &CancelToken::new())
        .unwrap();
    assert!(!filtered_hist.sampled);
    assert!(filtered_hist.filtered);
    assert_eq!(filtered_hist.total_matched, 2);
    assert_eq!(filtered_hist.total_errors, 2);
    assert!(filtered_hist.peak_error_bucket_idx.is_some());

    // Zoom into the first bucket (narrow slice) -> finds only the early error
    let b0 = &filtered_hist.buckets[0];
    let zoomed = session
        .compute_time_histogram_with_options(
            12,
            Some(b0.start_ms),
            Some(b0.end_ms),
            true,
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(zoomed.total_matched, 1);
    assert_eq!(zoomed.total_errors, 1);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn excerpt_supports_bookmark_context_span_line_numbers_and_markdown_report() {
    let raw = concat!(
        "2026-12-05T10:00:00Z INFO line-1 boot\n",
        "2026-12-05T10:00:01Z INFO line-2 Bearer tok_abc123456\n",
        "2026-12-05T10:00:02Z WARN line-3 slow\n",
        "2026-12-05T10:00:03Z INFO line-4 middle\n",
        "2026-12-05T10:00:04Z INFO line-5 middle\n",
        "2026-12-05T10:00:05Z INFO line-6 pre-error\n",
        "2026-12-05T10:00:06Z ERROR line-7 fatal\n",
        "2026-12-05T10:00:07Z INFO line-8 post-error\n",
    );
    let handle = Arc::new(MemHandle {
        uri: ResourceUri::parse("file:///D:/logs/clip.log").unwrap(),
        data: Arc::new(raw.as_bytes().to_vec()),
    });
    let session = InsightsTestSession::open(handle, "log").unwrap();

    // 1. Bookmarks + context_radius=1 + line numbers (bookmarks 1 and 6 -> lines 0..=2 and 5..=7, gap between 2 and 5)
    let ctx_res = session
        .build_excerpt_with_options(
            TextExcerptSource::Bookmarks,
            &[1, 6],
            true,
            100,
            &TextExcerptOptions {
                context_radius: 1,
                include_line_numbers: true,
                format: TextExcerptFormat::Plain,
                title: None,
                bookmark_meta: Vec::new(),
            },
        )
        .unwrap();
    assert_eq!(ctx_res.line_count, 6);
    assert!(ctx_res.content.contains("L2 ★ |"));
    assert!(ctx_res.content.contains("L7 ★ |"));
    assert!(ctx_res.content.contains("[REDACTED_TOKEN]"));
    assert!(ctx_res.content.contains("--- ... omitted 2 lines ... ---"));

    // 2. BookmarkSpan (#2..=#7 => lines 1..=6 = 6 lines) formatted as Markdown incident report
    let md_res = session
        .build_excerpt_with_options(
            TextExcerptSource::BookmarkSpan,
            &[1, 6],
            true,
            100,
            &TextExcerptOptions {
                context_radius: 0,
                include_line_numbers: true,
                format: TextExcerptFormat::Markdown,
                title: Some("clip.log".to_string()),
                bookmark_meta: vec![
                    ExcerptBookmarkMeta {
                        line_number: 1,
                        note: Some("Entry request".to_string()),
                        delta_label: Some("Start".to_string()),
                    },
                    ExcerptBookmarkMeta {
                        line_number: 6,
                        note: Some("Fatal failure".to_string()),
                        delta_label: Some("+5.00 s".to_string()),
                    },
                ],
            },
        )
        .unwrap();
    assert_eq!(md_res.line_count, 6);
    assert!(md_res.content.contains("# Log Excerpt: clip.log"));
    assert!(md_res.content.contains("| #2 | Start | Entry request |"));
    assert!(md_res.content.contains("| #7 | +5.00 s | Fatal failure |"));
    assert!(md_res.content.contains("```log"));
    assert!(md_res.content.contains("[REDACTED_TOKEN]"));
    assert!(!md_res.content.contains("tok_abc123456"));
}

/// The `text.json_inspect_children` action as the frontend calls it: `preview_chars` is an
/// optional request field. Covers both storage paths (in-memory below 4 MB, streaming above).
#[test]
fn json_inspect_children_action_treats_preview_chars_as_optional_on_small_and_large_docs() {
    let long_text = "t".repeat(3000);
    let first = format!(
        "{{\"type\":\"response_item\",\"payload\":{{\"output\":\"line1\\nline2 \\u4e2d {long_text}\",\"ok\":true}}}}"
    );
    let second = "{\"type\":\"event_msg\"}";

    let small_doc = format!("{first}\n{second}\n");
    let mut large_doc = small_doc.clone();
    while large_doc.len() <= 4 * 1024 * 1024 + 4096 {
        large_doc.push_str(second);
        large_doc.push('\n');
    }

    for (label, doc) in [("small", small_doc), ("large", large_doc)] {
        let uri = ResourceUri::parse("file:///D:/samples/rollout.jsonl").unwrap();
        let session = InsightsTestSession::open(
            Arc::new(MemHandle {
                uri: uri.clone(),
                data: Arc::new(doc.into_bytes()),
            }),
            "jsonl",
        )
        .unwrap();
        let ctx = InvokeContext {
            doc_id: 7,
            doc_uri: &uri,
            request_id: 1,
            cancel: CancelToken::new(),
            sink: Arc::new(SinkCollector(Mutex::new(Vec::new()))),
        };
        let call = |payload: serde_json::Value| {
            Arc::clone(&session.session)
                .invoke("text.json_inspect_children", payload, &ctx)
                .unwrap_or_else(|e| panic!("{label}: {e:?}"))
        };

        // Omitted (and explicit null): the original fixed previews, no truncation flag at all.
        for legacy_payload in [
            serde_json::json!({ "start_byte": 0, "end_byte": 0, "limit": 2 }),
            serde_json::json!({ "start_byte": 0, "end_byte": 0, "limit": 2, "preview_chars": null }),
        ] {
            let legacy = call(legacy_payload);
            assert_eq!(legacy["is_jsonl"], true, "{label}");
            let rows = legacy["children"].as_array().unwrap();
            assert_eq!(rows.len(), 2, "{label}");
            assert_eq!(rows[0]["preview"], "{…}", "{label}");
            assert_eq!(rows[1]["preview"], "{…}", "{label}");
            assert!(rows[0].get("preview_truncated").is_none(), "{label}");
            assert!(rows[1].get("preview_truncated").is_none(), "{label}");
        }

        // Opt-in: record rows carry their compact content, cut at exactly N characters.
        let page = call(
            serde_json::json!({ "start_byte": 0, "end_byte": 0, "limit": 2, "preview_chars": 40 }),
        );
        let rows = page["children"].as_array().unwrap();
        // The record has no whitespace outside strings, so its compact preview is a prefix of
        // the raw line.
        let first_40: String = first.chars().take(40).collect();
        assert_eq!(first_40, "{\"type\":\"response_item\",\"payload\":{\"outp");
        assert_eq!(rows[0]["preview"].as_str().unwrap(), first_40, "{label}");
        assert_eq!(rows[0]["preview_truncated"], true, "{label}");
        assert_eq!(rows[1]["preview"], second, "{label}");
        assert_eq!(rows[1]["preview_truncated"], false, "{label}");
        assert_eq!(page["has_more"], label == "large", "{label}");

        // Drill into the record and its payload with the byte ranges the response returned.
        let record = call(serde_json::json!({
            "start_byte": rows[0]["start_byte"],
            "end_byte": rows[0]["end_byte"],
            "preview_chars": 2000,
        }));
        let payload_row = &record["children"][1];
        assert_eq!(payload_row["key"], "payload", "{label}");
        assert_eq!(payload_row["preview_truncated"], true, "{label}");
        let payload = call(serde_json::json!({
            "start_byte": payload_row["start_byte"],
            "end_byte": payload_row["end_byte"],
            "preview_chars": 2000,
        }));
        let output = &payload["children"][0];
        assert_eq!(output["key"], "output", "{label}");
        // Strings are unescaped (real newline, decoded \u escape) and cut on a character.
        let expected: String = format!("line1\nline2 中 {long_text}")
            .chars()
            .take(2000)
            .collect();
        assert_eq!(output["preview"].as_str().unwrap(), expected, "{label}");
        assert_eq!(output["preview_truncated"], true, "{label}");
        assert_eq!(payload["children"][1]["preview"], "true", "{label}");
        assert_eq!(
            payload["children"][1]["preview_truncated"], false,
            "{label}"
        );

        // A malformed budget is rejected instead of being silently ignored.
        let err = Arc::clone(&session.session)
            .invoke(
                "text.json_inspect_children",
                serde_json::json!({ "start_byte": 0, "end_byte": 0, "preview_chars": "2000" }),
                &ctx,
            )
            .expect_err("string budget must not deserialize");
        assert_eq!(err.code, ErrorCode::InternalError, "{label}");
    }
}

#[test]
fn excerpt_export_is_byte_capped_and_reports_partial_lines() {
    // 600 lines x 16 KiB: uncapped this would export ~9.6 MiB.
    let mut raw = Vec::new();
    for i in 0..600 {
        raw.extend_from_slice(format!("line-{i:04} ").as_bytes());
        raw.extend(std::iter::repeat_n(b'y', 16 * 1024));
        raw.push(b'\n');
    }
    let session = InsightsTestSession::open(
        Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/excerpt_cap.log").unwrap(),
            data: Arc::new(raw),
        }),
        "log",
    )
    .unwrap();
    session
        .complete_background_index(&CancelToken::new())
        .unwrap();
    let bookmarks: Vec<u64> = (0..600).collect();
    for format in [TextExcerptFormat::Plain, TextExcerptFormat::Markdown] {
        let resp = session
            .build_excerpt_with_options(
                TextExcerptSource::Bookmarks,
                &bookmarks,
                false,
                50_000,
                &TextExcerptOptions {
                    format,
                    include_line_numbers: true,
                    ..Default::default()
                },
            )
            .unwrap();
        assert!(
            resp.content.len() <= 4 * 1024 * 1024,
            "{format:?} content {} bytes exceeds cap",
            resp.content.len()
        );
        assert!(resp.truncated, "{format:?} must report truncation");
        assert!(
            resp.partial_lines > 0,
            "{format:?} must report partial lines"
        );
        assert!(resp.line_count < 600);
    }
}

#[test]
fn markdown_bookmark_excerpt_without_bookmark_meta_still_populates_previews() {
    let session = InsightsTestSession::open(
        Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/md_bm_prev.log").unwrap(),
            data: Arc::new(b"2026-12-13 INFO first\n2026-12-13 ERROR boom\n".to_vec()),
        }),
        "log",
    )
    .unwrap();
    session
        .complete_background_index(&CancelToken::new())
        .unwrap();
    let resp = session
        .build_excerpt_with_options(
            TextExcerptSource::Bookmarks,
            &[1],
            false,
            100,
            &TextExcerptOptions {
                format: TextExcerptFormat::Markdown,
                include_line_numbers: true,
                ..Default::default()
            },
        )
        .unwrap();
    assert!(
        resp.content.contains("## Bookmarks Timeline"),
        "{}",
        resp.content
    );
    assert!(resp.content.contains("ERROR boom"), "{}", resp.content);
}

// LOG-21: forward / trace / reverse must agree on matched + attached
// stack counts for the same ERROR set (previously trace and reverse
// silently dropped the stacks).
#[test]
fn log21_forward_trace_reverse_stack_counts_agree() {
    // >4 MiB so the large streaming path (and reverse chunking) is used.
    let mut data = String::new();
    for i in 0..700u64 {
        data.push_str(&format!(
            "2026-12-22T10:{:02}:{:02}Z ERROR traceId=Ab1 boom {i} {}\n",
            (i / 60) % 60,
            i % 60,
            "padding ".repeat(900)
        ));
        data.push_str("  at com.example.Service.run(Service.java:42)\n");
        data.push_str("  at com.example.Main.main(Main.java:10)\n");
        data.push_str("2026-12-22T10:00:00Z INFO heartbeat\n");
    }
    assert!(data.len() > 4 * 1024 * 1024);
    let session = InsightsTestSession::open(
        Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///log21-stacks.log").unwrap(),
            data: Arc::new(data.into_bytes()),
        }),
        "log",
    )
    .unwrap();
    let c = CancelToken::new();
    session.complete_background_index(&c).unwrap();

    let forward = session
        .apply_filter(
            TextFilterQuery {
                levels: vec!["error".into()],
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(
        (forward.matched_lines, forward.attached_stack_lines),
        (2100, 1400),
        "forward"
    );

    let trace = session
        .apply_filter(
            TextFilterQuery {
                correlation: Some(["traceId".into(), "Ab1".into()]),
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(
        (trace.matched_lines, trace.attached_stack_lines),
        (2100, 1400),
        "trace"
    );

    let reverse = session
        .apply_filter(
            TextFilterQuery {
                levels: vec!["error".into()],
                newest_first: true,
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(
        (reverse.matched_lines, reverse.attached_stack_lines),
        (2100, 1400),
        "reverse"
    );
    // Newest first: the last stack line of the last ERROR leads.
    let rows = session.read_filtered_viewport(0, 3, 0, 240).unwrap().lines;
    assert_eq!(
        rows.iter().map(|l| l.line_number).collect::<Vec<_>>(),
        [2798, 2797, 2796]
    );

    // include_stack_traces=false is honoured in every mode.
    let no_stacks = session
        .apply_filter(
            TextFilterQuery {
                correlation: Some(["traceId".into(), "Ab1".into()]),
                include_stack_traces: false,
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(
        (no_stacks.matched_lines, no_stacks.attached_stack_lines),
        (700, 0)
    );
    let no_stacks_rev = session
        .apply_filter(
            TextFilterQuery {
                levels: vec!["error".into()],
                newest_first: true,
                include_stack_traces: false,
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(
        (
            no_stacks_rev.matched_lines,
            no_stacks_rev.attached_stack_lines
        ),
        (700, 0)
    );

    // last_only keeps the latest ERROR together with its stack.
    let last = session
        .apply_filter(
            TextFilterQuery {
                levels: vec!["error".into()],
                last_only: true,
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!((last.matched_lines, last.attached_stack_lines), (3, 2));
}

#[test]
fn log21_cancelled_filter_retries_directly_and_after_clearing() {
    let data = Arc::new(b"2026-12-01T00:01:00Z INFO reading\n".repeat(200_000));
    for clear in [false, true] {
        let session = InsightsTestSession::open(
            Arc::new(MemHandle {
                uri: ResourceUri::parse("file:///cancel-retry.log").unwrap(),
                data: Arc::clone(&data),
            }),
            "log",
        )
        .unwrap();
        let query = TextFilterQuery {
            include: "INFO".into(),
            ..Default::default()
        };
        let token = CancelToken::new();
        session.complete_background_index(&token).unwrap();
        let (first, job) = session
            .start_filter_progressive(query.clone(), &token)
            .unwrap();
        assert!(first.scanning && first.matched_lines < 200_000);
        token.cancel();
        session
            .run_progressive_filter_job(job.unwrap(), &token)
            .unwrap();
        assert!(session.filter_status().partial);
        if clear {
            session
                .apply_filter(TextFilterQuery::default(), &CancelToken::new())
                .unwrap();
        }
        let retry = CancelToken::new();
        let (summary, job) = session.start_filter_progressive(query, &retry).unwrap();
        assert!(summary.scanning && !summary.partial, "clear={clear}");
        session
            .run_progressive_filter_job(job.unwrap(), &retry)
            .unwrap();
        let done = session.filter_status();
        assert_eq!(done.matched_lines, 200_000);
        assert!(!done.partial && !done.scanning);
    }
}

// LOG-21: re-applying the same filter, or toggling away and back, must
// not rescan; an append must invalidate the cached round.
#[test]
fn log21_filter_result_cache_round_trip_and_append_invalidation() {
    let path = std::env::temp_dir().join(format!(
        "ov-log21-cache-{}-{}.log",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let mut file = fs::File::create(&path).unwrap();
    for i in 0..200_000u64 {
        if i % 1000 == 0 {
            writeln!(file, "2026-12-22T10:00:00Z ERROR boom {i}").unwrap();
        } else {
            writeln!(
                file,
                "2026-12-22T10:00:00Z INFO heartbeat {i} padding 0123456789"
            )
            .unwrap();
        }
    }
    file.flush().unwrap();
    let session = InsightsTestSession::open(
        Arc::new(DynamicFileHandle {
            uri: ResourceUri::parse("file:///log21-cache.log").unwrap(),
            path: path.clone(),
        }),
        "log",
    )
    .unwrap();
    let c = CancelToken::new();
    session.complete_background_index(&c).unwrap();
    let errors = TextFilterQuery {
        levels: vec!["error".into()],
        ..Default::default()
    };
    let first = session
        .apply_filter(errors.clone(), &CancelToken::new())
        .unwrap();
    assert_eq!(first.matched_lines, 200);
    assert!(!first.scanning);

    // Same conditions again: served from the active result, no rescan.
    // (Timing is asserted in the bench example; here the observable
    // contract is an identical, complete summary.)
    let again = session
        .apply_filter(errors.clone(), &CancelToken::new())
        .unwrap();
    assert_eq!(again.matched_lines, 200);
    assert_eq!(again.scanned_lines, first.scanned_lines);
    assert!(!again.scanning);

    // Toggle away (trace) and back: the previous round is restored.
    let trace = session
        .apply_filter(
            TextFilterQuery {
                include: "heartbeat".into(),
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(trace.matched_lines, 199_800);
    let back = session
        .apply_filter(errors.clone(), &CancelToken::new())
        .unwrap();
    assert_eq!(back.matched_lines, 200);
    assert!(!back.scanning);
    let rows = session.read_filtered_viewport(0, 2, 0, 240).unwrap().lines;
    assert_eq!(rows[0].line_number, 0);
    assert_eq!(rows[1].line_number, 1000);

    // Append: cached round must not serve stale results.
    writeln!(file, "2026-12-22T10:01:00Z ERROR appended").unwrap();
    file.flush().unwrap();
    let poll = session.poll_tail().unwrap();
    assert_eq!(poll.kind, TailPollKind::Appended);
    // The active filter catches up incrementally...
    assert_eq!(session.filter_status().matched_lines, 201);
    // ...and toggling away and back after the append still sees it.
    session
        .apply_filter(
            TextFilterQuery {
                include: "heartbeat".into(),
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    let back = session.apply_filter(errors, &CancelToken::new()).unwrap();
    assert_eq!(back.matched_lines, 201);

    drop(file);
    drop(session);
    fs::remove_file(path).unwrap();
}

#[test]
fn log31_last_n_matches_crosses_chunks_and_keeps_stacks_without_spending_quota() {
    let mut data = String::from("2026-12-01T00:00:00Z ERROR order=A\n    at test.first()\n");
    data.push_str(&"2026-12-01T00:01:00Z INFO no-order\n".repeat(70_000));
    data.push_str(
        "2026-12-01T00:02:00Z ERROR order=B\n    at test.last()\n2026-12-01T00:03:00Z INFO after\n",
    );
    let session = InsightsTestSession::open(
        Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///recent-cross-chunk.log").unwrap(),
            data: Arc::new(data.into_bytes()),
        }),
        "log",
    )
    .unwrap();
    let c = CancelToken::new();
    let physical = session
        .apply_filter(
            TextFilterQuery {
                include: "order=".into(),
                recent_lines: Some(1),
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert!(physical.active);
    assert_eq!(physical.matched_lines, 0);
    let result = session
        .apply_filter(
            TextFilterQuery {
                include: "order=".into(),
                last_matches: Some(2),
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert!(result.active && !result.partial);
    assert_eq!((result.matched_lines, result.attached_stack_lines), (4, 2));
    let rows = session.read_filtered_viewport(0, 4, 0, 512).unwrap().lines;
    assert_eq!(
        rows.iter().map(|r| r.line_number).collect::<Vec<_>>(),
        [70_003, 70_002, 1, 0]
    );
    let hist = session
        .compute_time_histogram_with_options(12, None, None, true, &c)
        .unwrap();
    assert!(hist.filtered && !hist.partial);
    assert_eq!((hist.total_matched, hist.total_errors), (2, 2));
    assert_eq!(
        hist.buckets.iter().find_map(|b| b.first_error_line),
        Some(0)
    );
}

#[test]
fn log31_explicit_interval_is_inclusive_and_intersects_existing_time_condition() {
    let session = InsightsTestSession::open(Arc::new(MemHandle {
        uri: ResourceUri::parse("file:///recent-interval.log").unwrap(),
        data: Arc::new(b"2026-12-01T00:00:00.001Z ERROR order=A\n2026-12-01T00:00:00.003Z INFO order=B\n2026-12-01T00:00:00.002Z WARN order=C\n2026-12-01T00:00:00.004Z INFO other\n".to_vec()),
    }), "log").unwrap();
    let c = CancelToken::new();
    let base = 1_796_083_200_000_i64; // 2026-12-01 00:00 UTC
    let query = TextFilterQuery {
        include: "order=".into(),
        window_start_ts_ms: Some(base + 2),
        window_end_ts_ms: Some(base + 3),
        ..Default::default()
    };
    assert_eq!(
        session
            .apply_filter(query.clone(), &CancelToken::new())
            .unwrap()
            .matched_lines,
        2
    );
    let rows = session.read_filtered_viewport(0, 2, 0, 256).unwrap().lines;
    assert_eq!(
        rows.iter().map(|r| r.line_number).collect::<Vec<_>>(),
        [2, 1]
    );
    let hist = session
        .compute_time_histogram_with_options(12, None, None, true, &c)
        .unwrap();
    assert_eq!(hist.total_matched, 2);
    assert_eq!(hist.buckets.iter().find_map(|b| b.first_warn_line), Some(2));
    let disjoint = session
        .apply_filter(
            TextFilterQuery {
                start_ts_ms: Some(base),
                end_ts_ms: Some(base + 1),
                ..query
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert!(disjoint.active && !disjoint.partial);
    assert_eq!(disjoint.matched_lines, 0);
    let empty = session
        .compute_time_histogram_with_options(12, None, None, true, &c)
        .unwrap();
    assert!(empty.filtered);
    assert_eq!(empty.total_matched, 0);
}

#[test]
fn log31_relative_interval_reports_actual_last_timestamp_and_cached_restore() {
    let session = InsightsTestSession::open(Arc::new(MemHandle {
        uri: ResourceUri::parse("file:///recent-relative.log").unwrap(),
        data: Arc::new(b"2026-12-01T00:00:10Z INFO early\n2026-12-01T00:00:50Z WARN future\n2026-12-01T00:00:30Z ERROR end\ncontinuation\n".to_vec()),
    }), "log").unwrap();
    let c = CancelToken::new();
    let base = 1_796_083_200_000_i64;
    let query = TextFilterQuery {
        recent_ms: Some(20_000),
        ..Default::default()
    };
    let summary = session
        .apply_filter(query.clone(), &CancelToken::new())
        .unwrap();
    assert_eq!(
        summary.resolved_recent_range,
        Some([base + 10_000, base + 30_000])
    );
    assert_eq!(summary.matched_lines, 2);
    let chart = session
        .compute_time_histogram_with_options(12, None, None, true, &c)
        .unwrap();
    assert_eq!(
        (chart.total_matched, chart.total_warns, chart.total_errors),
        (2, 0, 1)
    );
    let switched = session
        .apply_filter(
            TextFilterQuery {
                include: "future".into(),
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert!(switched.active);
    assert_eq!(switched.matched_lines, 1);
    let restored = session.apply_filter(query, &CancelToken::new()).unwrap();
    assert!(restored.active);
    assert_eq!(restored.matched_lines, 2);
    assert_eq!(
        restored.resolved_recent_range,
        summary.resolved_recent_range
    );
}

#[test]
fn recent_clock_window_crosses_midnight_without_claiming_a_date() {
    let raw = concat!(
        "23:58:59.999 INFO outside\n",
        "23:59:00.000 ERROR inclusive boundary\n",
        "23:59:59.999 WARN before midnight\n",
        "00:00:00.000 INFO after midnight\n",
        "00:01:00.000 ERROR latest\n",
        "    at Example.method(Example.java:1)\n",
    );
    let session = InsightsTestSession::open(
        Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///midnight.log").unwrap(),
            data: Arc::new(raw.as_bytes().to_vec()),
        }),
        "log",
    )
    .unwrap();
    let c = CancelToken::new();
    let summary = session
        .apply_filter(
            TextFilterQuery {
                recent_ms: Some(120_000),
                ..Default::default()
            },
            &c,
        )
        .unwrap();
    assert!(!summary.scanning && summary.partial);
    assert_eq!(summary.resolved_recent_range, Some([-60_000, 60_000]));
    assert_eq!(summary.matched_lines, 5);
    assert_eq!(summary.attached_stack_lines, 1);
    let lines = session.read_filtered_viewport(0, 5, 0, 512).unwrap().lines;
    assert_eq!(
        lines
            .iter()
            .map(|line| line.line_number)
            .collect::<Vec<_>>(),
        [5, 4, 3, 2, 1]
    );
    let hist = session
        .compute_time_histogram_with_options(12, None, None, true, &c)
        .unwrap();
    assert!(hist.partial && hist.filtered);
    assert_eq!(
        (hist.total_matched, hist.total_errors, hist.total_warns),
        (4, 2, 1)
    );
    assert_eq!(hist.min_ms, Some(0));
    assert_eq!(hist.max_ms, Some(86_399_999));
    // Clock-only partial results must not be restored as an absolute date
    // after switching queries or re-applying the same query.
    session
        .apply_filter(
            TextFilterQuery {
                include: "outside".into(),
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    for _ in 0..2 {
        let repeated = session
            .apply_filter(
                TextFilterQuery {
                    recent_ms: Some(120_000),
                    ..Default::default()
                },
                &CancelToken::new(),
            )
            .unwrap();
        assert!(repeated.partial);
        assert_eq!(repeated.resolved_recent_range, Some([-60_000, 60_000]));
        assert_eq!(repeated.matched_lines, 5);
    }
}

#[test]
fn recent_date_window_reports_unplaceable_clock_rows() {
    let raw = concat!(
        "2026-12-01T00:00:10Z INFO dated\n",
        "00:00:20 ERROR uncertain day\n",
        "2026-12-01T00:00:30Z INFO anchor\n",
    );
    let session = InsightsTestSession::open(
        Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///mixed-clock.log").unwrap(),
            data: Arc::new(raw.as_bytes().to_vec()),
        }),
        "log",
    )
    .unwrap();
    let summary = session
        .apply_filter(
            TextFilterQuery {
                recent_ms: Some(60_000),
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert!(summary.partial);
    assert_eq!(summary.matched_lines, 2);
    let full = session
        .compute_time_histogram(12, &CancelToken::new())
        .unwrap();
    assert!(full.partial && !full.has_timestamps);
    assert!(
        full.buckets.is_empty(),
        "incompatible clock/date coordinate spaces must not be merged"
    );
    let explicit = session
        .apply_filter(
            TextFilterQuery {
                window_start_ts_ms: Some(1_796_083_200_000),
                window_end_ts_ms: Some(1_796_083_260_000),
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert!(explicit.partial);
    assert_eq!(explicit.matched_lines, 2);
}

#[test]
fn large_histogram_checks_timestamp_kinds_only_on_filtered_rows() {
    let dated = "2026-12-01T00:00:10Z ERROR selected\n";
    let clock = "00:00:20 INFO clock\n";
    let data = format!("{clock}{}{}", dated.repeat(150_000), clock.repeat(30_000));
    let session = InsightsTestSession::open(
        Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///filtered-mixed-clock.log").unwrap(),
            data: Arc::new(data.into_bytes()),
        }),
        "log",
    )
    .unwrap();
    // Complete indexing first: an unfinished index independently marks the chart partial.
    session.read_viewport(180_000, 1, 0, 512).unwrap();
    assert!(session.info().indexing_complete);
    let base = 1_796_083_210_000;
    let cancel = CancelToken::new();
    let summary = session
        .apply_filter(
            TextFilterQuery {
                levels: vec!["error".into()],
                ..Default::default()
            },
            &cancel,
        )
        .unwrap();
    assert_eq!(summary.matched_lines, 150_000);
    for bound in [None, Some(base)] {
        let histogram = session
            .compute_time_histogram_with_options(12, bound, bound, true, &cancel)
            .unwrap();
        assert!(histogram.filtered && histogram.has_timestamps && !histogram.partial);
        assert_eq!(
            (histogram.min_ms, histogram.max_ms),
            (Some(base), Some(base))
        );
        assert_eq!(histogram.total_errors, 150_000);
        assert_eq!(histogram.buckets[0].first_error_line, Some(1));
    }

    // The probes saw dates, but a dense clock-only filter needs a day-relative axis.
    let clock_only = CancelToken::new();
    session
        .apply_filter(
            TextFilterQuery {
                levels: vec!["info".into()],
                ..Default::default()
            },
            &clock_only,
        )
        .unwrap();
    let histogram = session
        .compute_time_histogram_with_options(12, None, None, true, &clock_only)
        .unwrap();
    assert!(!histogram.partial);
    assert_eq!(histogram.total_matched, 30_001);
    assert_eq!(histogram.min_ms, Some(20_000));
    assert_eq!(histogram.max_ms, Some(20_000));

    let mixed = CancelToken::new();
    session
        .apply_filter(
            TextFilterQuery {
                levels: vec!["error".into(), "info".into()],
                ..Default::default()
            },
            &mixed,
        )
        .unwrap();
    let histogram = session
        .compute_time_histogram_with_options(12, None, None, true, &mixed)
        .unwrap();
    assert!(histogram.partial && !histogram.has_timestamps);
}

#[test]
fn completed_sparse_filter_histogram_reuses_offsets_but_brush_recomputes_context() {
    let mut data = Vec::new();
    for i in 0..100_000 {
        writeln!(
            data,
            "2026-12-01T00:{:02}:{:02}Z {} line {i} padding_0123456789abcdef0123456789",
            (i / 60) % 60,
            i % 60,
            if i == 11 || i == 99_999 {
                "ERROR"
            } else {
                "INFO"
            }
        )
        .unwrap();
    }
    let file_size = data.len();
    let opens = Arc::new(AtomicUsize::new(0));
    let bytes_read = Arc::new(AtomicUsize::new(0));
    let session = InsightsTestSession::open(
        Arc::new(CountingHandle {
            uri: ResourceUri::parse("file:///hist-offsets.log").unwrap(),
            data: Arc::new(data),
            opens: Arc::clone(&opens),
            bytes_read: Arc::clone(&bytes_read),
        }),
        "log",
    )
    .unwrap();
    session.read_viewport(99_999, 1, 0, 512).unwrap();
    let c = CancelToken::new();
    let query = TextFilterQuery {
        levels: vec!["error".into()],
        ..Default::default()
    };
    let summary = session.apply_filter(query.clone(), &c).unwrap();
    assert!(!summary.partial && !summary.truncated);
    assert_eq!(summary.matched_lines, 2);
    bytes_read.store(0, Ordering::SeqCst);
    let hist = session
        .compute_time_histogram_with_options(12, None, None, true, &c)
        .unwrap();
    assert!(hist.filtered && !hist.partial);
    assert_eq!(hist.total_errors, 2);
    assert!(hist.buckets.iter().any(|b| b.first_error_line == Some(11)));
    assert!(hist
        .buckets
        .iter()
        .any(|b| b.first_error_line == Some(99_999)));
    // Cache misses may open readers, but only the few indexed chunks should
    // be fetched, not another whole-file stream.
    assert!(bytes_read.load(Ordering::SeqCst) < file_size / 4);
    let base = 1_796_083_200_000;
    let filtered = session
        .apply_filter(
            TextFilterQuery {
                start_ts_ms: Some(base + 11_000),
                end_ts_ms: Some(base + 11_000),
                ..query
            },
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(filtered.matched_lines, 1);
    bytes_read.store(0, Ordering::SeqCst);
    // Switching the active filter cancels its request token. The chart is
    // a distinct IPC request, as in the UI, so it needs a fresh token.
    let context = session
        .compute_time_histogram_with_options(12, None, None, true, &CancelToken::new())
        .unwrap();
    assert!(context.filtered && !context.partial);
    assert_eq!(context.total_errors, 2);
    assert!(
        bytes_read.load(Ordering::SeqCst) >= file_size,
        "time-filter context requires full scan"
    );
}

#[test]
fn reverse_tail_sparse_matches_complete_despite_appends_and_keep_quota() {
    let path = std::env::temp_dir().join(format!(
        "ov-reverse-tail-{}-{}.log",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .unwrap();
    writeln!(file, "ERROR order=first").unwrap();
    writeln!(file, "    at example.first()").unwrap();
    file.write_all(&b"INFO heartbeat 012345678901234567890123456789\n".repeat(250_000))
        .unwrap();
    writeln!(file, "ERROR order=second").unwrap();
    writeln!(file, "    at example.second()").unwrap();
    file.flush().unwrap();
    let session = InsightsTestSession::open(
        Arc::new(DynamicFileHandle {
            uri: ResourceUri::parse("file:///reverse-tail.log").unwrap(),
            path: path.clone(),
        }),
        "log",
    )
    .unwrap();
    session
        .complete_background_index(&CancelToken::new())
        .unwrap();
    let cancel = CancelToken::new();
    let query = TextFilterQuery {
        include: "order=".into(),
        last_matches: Some(2),
        ..Default::default()
    };
    let (summary, job) = session
        .start_filter_progressive(query.clone(), &cancel)
        .unwrap();
    assert!(summary.scanning);
    let job = job.expect("first sparse scan needs more chunks");
    for _ in 0..4 {
        writeln!(file, "INFO while-scanning").unwrap();
        file.flush().unwrap();
        assert_eq!(session.poll_tail().unwrap().kind, TailPollKind::Appended);
        assert!(
            !cancel.is_cancelled(),
            "append must not supersede the reverse job"
        );
    }
    session.run_progressive_filter_job(job, &cancel).unwrap();
    let status = session.filter_status();
    assert!(!status.scanning && !status.partial);
    assert_eq!((status.matched_lines, status.attached_stack_lines), (4, 2));
    assert_eq!(status.level_counts.error, 2);
    let before = status.scanned_lines;
    for i in 1..=5 {
        writeln!(file, "INFO heartbeat-{i}").unwrap();
        file.flush().unwrap();
        assert_eq!(session.poll_tail().unwrap().kind, TailPollKind::Appended);
        let status = session.filter_status();
        assert!(!status.scanning && !status.partial);
        assert_eq!(status.scanned_lines, before + i);
        assert_eq!((status.matched_lines, status.attached_stack_lines), (4, 2));
        assert!(!cancel.is_cancelled());
    }
    // New primary match replaces the oldest; appended stack continuations
    // add display rows without consuming the match quota.
    write!(file, "ERROR order=third").unwrap();
    file.flush().unwrap();
    session.poll_tail().unwrap();
    writeln!(file, " completed").unwrap();
    writeln!(file, "    at example.third()").unwrap();
    file.flush().unwrap();
    session.poll_tail().unwrap();
    let status = session.filter_status();
    assert!(!status.scanning && !status.partial);
    assert_eq!((status.matched_lines, status.attached_stack_lines), (4, 2));
    assert_eq!(status.level_counts.error, 2);
    let rows = session.read_filtered_viewport(0, 4, 0, 256).unwrap().lines;
    assert_eq!(
        rows.iter().map(|l| l.text.as_str()).collect::<Vec<_>>(),
        [
            "    at example.third()",
            "ERROR order=third completed",
            "    at example.second()",
            "ERROR order=second"
        ]
    );
    assert!(
        !cancel.is_cancelled(),
        "eligible append work retains the query generation"
    );
    // Compare against an entirely new session/filter, including facet counts.
    let fresh = InsightsTestSession::open(
        Arc::new(DynamicFileHandle {
            uri: ResourceUri::parse("file:///reverse-tail-fresh.log").unwrap(),
            path: path.clone(),
        }),
        "log",
    )
    .unwrap();
    let exact = fresh.apply_filter(query, &CancelToken::new()).unwrap();
    assert_eq!(status.matched_lines, exact.matched_lines);
    assert_eq!(status.level_counts, exact.level_counts);
    assert_eq!(status.attached_stack_lines, exact.attached_stack_lines);
    drop(fresh);
    drop(file);
    drop(session);
    fs::remove_file(path).unwrap();
}

#[test]
fn reverse_tail_fixed_interval_replays_eof_and_relative_anchor_change_rebuilds() {
    let path = std::env::temp_dir().join(format!(
        "ov-reverse-interval-tail-{}-{}.log",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .unwrap();
    writeln!(file, "2026-12-01T00:00:10Z ERROR first").unwrap();
    writeln!(file, "2026-12-01T00:00:50Z WARN future").unwrap();
    write!(file, "2026-12-01T00:00:30Z INFO partial").unwrap();
    file.flush().unwrap();
    let session = InsightsTestSession::open(
        Arc::new(DynamicFileHandle {
            uri: ResourceUri::parse("file:///reverse-interval-tail.log").unwrap(),
            path: path.clone(),
        }),
        "log",
    )
    .unwrap();
    let base = 1_796_083_200_000_i64;
    let token = CancelToken::new();
    let query = TextFilterQuery {
        window_start_ts_ms: Some(base + 10_000),
        window_end_ts_ms: Some(base + 30_000),
        ..Default::default()
    };
    let status = session.apply_filter(query, &token).unwrap();
    assert_eq!(status.matched_lines, 2);
    writeln!(file, " completed").unwrap();
    writeln!(file, "2026-12-01T00:00:20Z ERROR extra").unwrap();
    file.flush().unwrap();
    session.poll_tail().unwrap();
    let status = session.filter_status();
    assert!(!status.scanning && !status.partial);
    assert!(!token.is_cancelled());
    assert_eq!(status.matched_lines, 3);
    assert_eq!(status.level_counts.error, 2);
    assert_eq!(status.level_counts.info, 1);
    let recent = CancelToken::new();
    let status = session
        .apply_filter(
            TextFilterQuery {
                recent_ms: Some(20_000),
                ..Default::default()
            },
            &recent,
        )
        .unwrap();
    assert_eq!(status.resolved_recent_range, Some([base, base + 20_000]));
    assert_eq!(status.matched_lines, 2);
    writeln!(file, "2026-12-01T00:01:00Z INFO new anchor").unwrap();
    file.flush().unwrap();
    session.poll_tail().unwrap();
    let status = session.filter_status();
    assert!(!status.scanning && !status.partial);
    assert!(
        recent.is_cancelled(),
        "changed anchor invalidates an uncertain older prefix"
    );
    assert_eq!(
        status.resolved_recent_range,
        Some([base + 40_000, base + 60_000])
    );
    assert_eq!(status.matched_lines, 2);
    assert_eq!(
        status.level_counts.warn, 1,
        "new time bound brings the previously excluded future row into scope"
    );
    let fixed = CancelToken::new();
    let query = TextFilterQuery {
        window_start_ts_ms: Some(base + 10_000),
        window_end_ts_ms: Some(base + 30_000),
        ..Default::default()
    };
    let before = session.apply_filter(query.clone(), &fixed).unwrap();
    assert!(!before.partial);
    writeln!(file, "00:00:15 ERROR unknown date").unwrap();
    writeln!(file, "2026-12-01T00:00:25Z ERROR dated").unwrap();
    file.flush().unwrap();
    session.poll_tail().unwrap();
    let after = session.filter_status();
    assert!(after.partial && !after.scanning);
    assert_eq!(after.matched_lines, before.matched_lines + 1);
    let hist = session
        .compute_time_histogram_with_options(12, None, None, true, &fixed)
        .unwrap();
    assert!(hist.partial);
    let rebuilt = session.apply_filter(query, &CancelToken::new()).unwrap();
    assert_eq!(after.partial, rebuilt.partial);
    assert_eq!(after.matched_lines, rebuilt.matched_lines);
    assert_eq!(after.level_counts, rebuilt.level_counts);
    drop(file);
    drop(session);
    fs::remove_file(path).unwrap();
}
