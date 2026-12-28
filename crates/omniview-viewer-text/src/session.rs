use crate::csv::{CsvIndex, CsvWindowArgs, CsvWindowMeta, Finished, Heavy, Work};
use crate::diff::{prepare_side, CachedDiffIndex, DiffWindowArgs, DiffWindowMeta, MAX_DIFF_BYTES};
use crate::encoding::{
    canonical_selected_name, detect_encoding_from_handle, normalize_encoding_name,
    SUPPORTED_ENCODINGS,
};
use crate::index::{
    LargeTextStorage, SmallTextStorage, TextLineEnding, TextLineSlice, SMALL_FILE_THRESHOLD,
};
use crate::insights_port::{TextInsightsPort, TextSessionBridge};
use crate::markdown::chunk::{self, MdDocumentIndex};
use crate::markdown::{render_markdown_cancellable, MAX_IMAGE_PARENT_LEVELS};
use crate::matcher::{FilterCombineMode, SearchMatcher};
use crate::search::{
    emit_search_outcome, find_next_large_indexed, find_next_small, search_large_handle,
    search_small_buffer, SearchOutcome, SearchParams,
};
use crate::source::{self, CrSource, GzipStatus, BLOCK};
use omniview_core::{
    AnchorCoordinate, AppError, AssetPayload, AssetProvider, BookmarkPreview, CancelToken,
    CollationService, DocumentCapabilities, DocumentMetadata, DocumentSession, EngineEvent,
    ErrorCode, EventSink, InvokeContext, LiveResourceStat, ObjectIdentity, OutlineNode,
    ResourceHandle, ResourceObservation, ResourceUri, TextChunk, VfsAccessor, WorkPriority,
    WorkScheduler,
};
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct TextDocumentInfo {
    pub encoding: String,
    pub detected_encoding: String,
    pub supported_encodings: Vec<String>,
    pub total_lines: u64,
    pub indexing_complete: bool,
    pub is_markdown: bool,
    pub is_csv: bool,
    pub file_size: u64,
    /// Bytes covered by the sparse line index so far (== file_size when complete).
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub indexed_bytes: u64,
    /// Detected line ending style sampled from the head of the document.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub line_ending: TextLineEnding,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub gzip: Option<GzipStatus>,
    /// LOG-22: sampled estimate of the final line count while indexing is
    /// incomplete, so the scrollbar range does not drift with the known
    /// lower bound. Absent once indexing completes (exact total rules).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub estimated_total_lines: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct TextViewportResponse {
    pub start_line: u64,
    pub total_lines: u64,
    pub indexing_complete: bool,
    pub lines: Vec<TextLineSlice>,
    /// LOG-22: the requested start is beyond the indexed prefix and the
    /// exact rows are still being located. The frontend shows a locating
    /// placeholder (or approximate rows) instead of a blank viewport.
    #[serde(default, skip_serializing_if = "is_false")]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub locating: bool,
    /// LOG-22: `lines` are density-estimated rows near the target, not
    /// exact line numbers; replaced by an exact read once indexed.
    #[serde(default, skip_serializing_if = "is_false")]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub approximate: bool,
    /// LOG-22: sampled estimate of the final line count (scrollbar range
    /// while indexing); absent when complete or not estimable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub estimated_total_lines: Option<u64>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum TailPollKind {
    Unchanged,
    Appended,
    Truncated,
    Rotated,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct TextTailPollResponse {
    pub kind: TailPollKind,
    pub total_lines: u64,
    pub added_lines: u64,
    pub file_size: u64,
    pub filtered_total_lines: Option<u64>,
    /// False while the sparse index is still catching up (rotation/append of a
    /// large file); `total_lines` is then a lower bound, not the final count.
    #[serde(default = "default_true")]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub indexing_complete: bool,
}

fn default_true() -> bool {
    true
}

pub const GET_INFO_ACTION: &str = "text.get_info";
pub const POLL_TAIL_ACTION: &str = "text.poll_tail";

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct TextIndexCompleted {
    pub total_lines: u64,
}

impl TextIndexCompleted {
    pub const TOPIC: &'static str = "index_completed";
}

enum TextStorage {
    Small(SmallTextStorage),
    /// Behind an `Arc` so long scans (search, indexing) run without holding the
    /// storage lock; the storage itself commits index progress per chunk.
    Large(Arc<LargeTextStorage>),
}

/// Bounded index segment a viewport-style read may advance synchronously.
const VIEWPORT_ADVANCE_BYTES: u64 = 8 * 1024 * 1024;
/// Bounded index segment for bridge callers (excerpt/filter span resolution).
const ENSURE_ADVANCE_BYTES: u64 = 32 * 1024 * 1024;
/// Bounded index segment one tail poll may advance synchronously.
const TAIL_ADVANCE_BYTES: u64 = 16 * 1024 * 1024;

/// Upper bound of lines returned by one viewport read; callers needing more must page.
pub const MAX_VIEWPORT_LINES: usize = 500;
/// Leading lines rendered for Markdown files that exceed the small-file threshold.
pub const LARGE_MD_PREVIEW_LINES: usize = 2_000;
/// Maximum total UTF-8 bytes accumulated for a large-file Markdown preview (caps memory/render time).
pub const LARGE_MD_PREVIEW_MAX_BYTES: usize = 6 * 1024 * 1024;
const LARGE_MD_PREVIEW_COLS: usize = 4096;
const LARGE_MD_PREVIEW_LINE_BYTES: usize = 256 * 1024;

struct MarkdownPreview {
    text: String,
    rendered_lines: usize,
    has_more: bool,
}

// The parser needs a contiguous input, but only on explicit entry into segmented mode.
// UTF-8 blocks are subsequently fetched from the existing random-access reader.
const MAX_MD_SOURCE_BYTES: usize = 16 * 1024 * 1024;
const MAX_MD_SOURCE_LINES: usize = 250_000;

/// Byte end retaining at most `MAX_MD_SOURCE_LINES` lines: the newline ending the last
/// retained line is included, a further line clips the source.
fn md_source_line_limit_end(source: &str, limit: usize) -> usize {
    match memchr::memchr_iter(b'\n', &source.as_bytes()[..limit]).nth(MAX_MD_SOURCE_LINES - 1) {
        Some(pos) if pos + 1 < limit => pos + 1,
        _ => limit,
    }
}

struct IndexedMarkdown {
    index: MdDocumentIndex,
    target: usize,
    source: MarkdownSource,
}

enum MarkdownSource {
    Original(Arc<LargeTextStorage>, u64),
    Decoded(String),
}

/// Rendered Markdown HTML for one content revision, served as raw bytes via `md-html`.
struct CachedMarkdownHtml {
    content_rev: u64,
    html: Arc<[u8]>,
}

/// Asset sub-path serving the rendered Markdown of the document (`text/{doc_id}/md-html`).
pub const MARKDOWN_HTML_ASSET: &str = "md-html";

pub struct TextViewerSession {
    handle: Arc<dyn ResourceHandle>,
    gzip: Option<GzipStatus>,
    cr_only: bool,
    /// Before CR normalization; used only to disambiguate original LF vs CR when copying.
    cr_original: Option<Arc<dyn ResourceHandle>>,
    mime_or_ext: String,
    storage: RwLock<TextStorage>,
    /// Bumped (under the storage write lock) on every change of the decoded content.
    content_rev: AtomicU64,
    markdown_html: Mutex<Option<CachedMarkdownHtml>>,
    md_chunk_index: Mutex<Option<Arc<IndexedMarkdown>>>,
    csv: Mutex<Option<Box<CsvIndex>>>,
    /// At most one read-only diff index (TXT-04); released on exit/close/change.
    diff: Mutex<Option<Box<CachedDiffIndex>>>,
    detected_encoding: String,
    is_markdown: bool,
    is_csv: bool,
    last_stat: Mutex<Option<LiveResourceStat>>,
    vfs: Option<Arc<dyn VfsAccessor>>,
    insights: Option<Arc<dyn TextInsightsPort>>,
    scheduler: Option<Arc<WorkScheduler>>,
    /// Orders text by the rules of a language; the built-in order until the shell provides one.
    collation: Arc<CollationService>,
    /// Current background index job: (token, storage identity, index
    /// generation). A job for the same storage/generation is not restarted
    /// by repeated polls; encoding switch/rotation cancels the previous.
    index_cancel: Mutex<Option<(CancelToken, usize, u64)>>,
    /// Serializes poll_tail so concurrent polls cannot double-append.
    poll_lock: Mutex<()>,
    /// Object identity at last adoption, for rename-over detection in Tail.
    last_identity: Mutex<Option<ObjectIdentity>>,
    /// Observation of the latest in-place adopted source version, taken once
    /// by the engine to advance its resource baseline/generation.
    adopted_observation: Mutex<Option<ResourceObservation>>,
}

impl Drop for TextViewerSession {
    fn drop(&mut self) {
        // Closing the document cancels the background index job.
        if let Some((token, _, _)) = self
            .index_cancel
            .get_mut()
            .unwrap_or_else(|p| p.into_inner())
            .take()
        {
            token.cancel();
        }
    }
}

impl TextViewerSession {
    /// Starts the existing background search; matches arrive in batches, the ack has no payload.
    pub fn search_args(
        self: Arc<Self>,
        args: TextSearchArgs,
        ctx: &InvokeContext<'_>,
    ) -> Result<(), AppError> {
        Self::validate_search_multi(
            &args.query,
            &args.include_terms,
            &args.exclude,
            &args.exclude_terms,
            args.include_mode,
            args.case_sensitive,
            args.use_regex,
        )?;
        let doc_id = ctx.doc_id;
        let request_id = ctx.request_id;
        let cancel = ctx.cancel.clone();
        struct SearchCompletionGuard {
            sink: Arc<dyn EventSink>,
            doc_id: u64,
            request_id: u64,
            cancel: CancelToken,
            emitted: bool,
        }
        impl SearchCompletionGuard {
            fn finish(&mut self, outcome: &SearchOutcome, failed: bool) {
                if !self.emitted {
                    self.emitted = true;
                    emit_search_outcome(
                        self.sink.as_ref(),
                        self.doc_id,
                        self.request_id,
                        outcome,
                        failed,
                    );
                }
            }
        }
        impl Drop for SearchCompletionGuard {
            fn drop(&mut self) {
                if !self.emitted {
                    let cancelled = self.cancel.is_cancelled();
                    emit_search_outcome(
                        self.sink.as_ref(),
                        self.doc_id,
                        self.request_id,
                        &SearchOutcome {
                            partial: !cancelled,
                            cancelled,
                            ..SearchOutcome::default()
                        },
                        !cancelled,
                    );
                }
            }
        }

        let sink = Arc::clone(&ctx.sink);
        let cancel_for_sched = cancel.clone();
        let sched = self.scheduler.clone();
        let mut guard = SearchCompletionGuard {
            sink: Arc::clone(&sink),
            doc_id,
            request_id,
            cancel: cancel.clone(),
            emitted: false,
        };
        let job = move || {
            if cancel.is_cancelled() {
                guard.finish(
                    &SearchOutcome {
                        cancelled: true,
                        ..SearchOutcome::default()
                    },
                    false,
                );
                return;
            }
            let result = self.search_multi(
                &args.query,
                &args.include_terms,
                &args.exclude,
                &args.exclude_terms,
                args.include_mode,
                args.case_sensitive,
                args.use_regex,
                doc_id,
                request_id,
                &cancel,
                sink.as_ref(),
            );
            match result {
                Ok(outcome) => guard.finish(&outcome, false),
                Err(_) => guard.finish(
                    &SearchOutcome {
                        partial: true,
                        cancelled: cancel.is_cancelled(),
                        ..SearchOutcome::default()
                    },
                    true,
                ),
            }
        };
        if let Some(s) = sched {
            let _ = s.submit_for_doc(
                Some(doc_id),
                WorkPriority::Viewport,
                Some(cancel_for_sched),
                job,
            );
        } else {
            std::thread::spawn(job);
        }
        Ok(())
    }

    pub fn set_encoding_args(&self, args: SetEncodingArgs) -> Result<TextDocumentInfo, AppError> {
        self.set_encoding(&args.encoding_name)
    }

    pub fn read_context_lines_args(
        &self,
        args: ReadContextLinesArgs,
    ) -> Result<Vec<TextLineSlice>, AppError> {
        self.read_context_lines(
            args.center_line,
            args.before,
            args.after,
            args.col_start,
            args.max_cols,
        )
    }

    pub fn read_lines_args(&self, args: ReadLinesArgs) -> Result<Vec<TextLineSlice>, AppError> {
        self.read_lines_by_numbers(&args.line_numbers, args.col_start, args.max_cols)
    }

    pub fn read_full_line_args(
        &self,
        args: ReadFullLineArgs,
    ) -> Result<Option<TextLineSlice>, AppError> {
        self.read_full_line_args_cancellable(args, &CancelToken::new())
    }

    fn read_full_line_args_cancellable(
        &self,
        args: ReadFullLineArgs,
        cancel: &CancelToken,
    ) -> Result<Option<TextLineSlice>, AppError> {
        if let Some(around_byte) = args.around_byte {
            self.reveal_cancellable(
                args.line_number,
                args.max_bytes,
                around_byte,
                args.around_end_byte,
                cancel,
            )
        } else {
            self.read_full_line(args.line_number, args.max_bytes)
        }
    }

    pub fn find_next_args(&self, args: FindNextArgs) -> Result<Option<u64>, AppError> {
        self.find_next_occurrence(
            &args.query,
            args.from_line,
            args.backward,
            args.case_sensitive,
        )
    }

    pub fn find_next_args_cancellable(
        &self,
        args: FindNextArgs,
        cancel: &CancelToken,
    ) -> Result<Option<u64>, AppError> {
        self.find_next_occurrence_cancellable(
            &args.query,
            args.from_line,
            args.backward,
            args.case_sensitive,
            cancel,
        )
    }

    /// Schedules background index completion for the current storage and
    /// index generation. Repeated calls for the same storage/generation
    /// (e.g. every tail poll while catching up) keep the running job, whose
    /// target EOF follows appends. `index_completed` is emitted only when
    /// the finishing job still matches the live storage/generation, so a
    /// stale job never reports a superseded total.
    pub fn schedule_background_index(
        self: Arc<Self>,
        doc_id: u64,
        sink: Arc<dyn EventSink>,
        cancel: Option<CancelToken>,
    ) {
        let Some(large) = self.large_storage() else {
            return;
        };
        if large.snapshot_stats().1 {
            return;
        }
        let storage_id = Arc::as_ptr(&large) as usize;
        let generation = large.index_generation();
        let content_rev = self.content_rev.load(Ordering::Acquire);
        let token = CancelToken::new();
        {
            let mut slot = self.index_cancel.lock().unwrap_or_else(|p| p.into_inner());
            if let Some((existing, existing_storage, existing_generation)) = slot.as_ref() {
                if *existing_storage == storage_id
                    && *existing_generation == generation
                    && !existing.is_cancelled()
                {
                    return;
                }
            }
            if let Some((previous, _, _)) = slot.replace((token.clone(), storage_id, generation)) {
                previous.cancel();
            }
        }
        let sched = self.scheduler.clone();
        let cancel_for_sched = token.clone();
        // Weak session: closing the document drops the session, which
        // cancels this job instead of the job keeping the session alive.
        let weak = Arc::downgrade(&self);
        let job = move || {
            // Scan without holding the storage lock; check the document
            // cancel between bounded segments.
            let result = loop {
                if token.is_cancelled() || cancel.as_ref().is_some_and(CancelToken::is_cancelled) {
                    break Ok((large.snapshot_stats().0, false));
                }
                match large.advance_index(&token, Some(VIEWPORT_ADVANCE_BYTES), None) {
                    Ok((total, true)) => break Ok((total, true)),
                    Ok(_) => continue,
                    Err(err) => break Err(err),
                }
            };
            let session = weak.upgrade();
            // Clear our slot so a later poll can reschedule after failure.
            if let Some(session) = &session {
                let mut slot = session
                    .index_cancel
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                if slot.as_ref().is_some_and(|(t, id, gen)| {
                    *id == storage_id && *gen == generation && !t.is_cancelled()
                }) {
                    *slot = None;
                }
            }
            if let Ok((total_lines, true)) = result {
                let still_current = session.as_ref().is_some_and(|session| {
                    session.large_storage().is_some_and(|current| {
                        Arc::ptr_eq(&current, &large)
                            && current.index_generation() == generation
                            && current.snapshot_stats().1
                            && current.snapshot_stats().0 == total_lines
                    })
                });
                // content_rev may legitimately advance on appends the job
                // itself indexed; storage+generation identity is the guard.
                let _ = content_rev;
                if still_current && !token.is_cancelled() {
                    sink.emit(EngineEvent::viewer_event(
                        doc_id,
                        "text",
                        TextIndexCompleted::TOPIC,
                        None,
                        serde_json::to_value(TextIndexCompleted { total_lines })
                            .expect("index event serialization"),
                    ));
                }
            }
        };
        if let Some(s) = sched {
            let _ = s.submit_for_doc(
                Some(doc_id),
                WorkPriority::Background,
                Some(cancel_for_sched),
                job,
            );
        } else {
            std::thread::spawn(job);
        }
    }

    pub fn read_viewport_args(
        &self,
        args: ReadViewportArgs,
    ) -> Result<TextViewportResponse, AppError> {
        self.read_viewport(
            args.start_line,
            args.line_count,
            args.col_start,
            args.max_cols,
        )
    }

    pub(crate) fn set_vfs(&mut self, vfs: Arc<dyn VfsAccessor>) {
        self.vfs = Some(vfs);
    }

    pub fn set_insights(&mut self, insights: Arc<dyn TextInsightsPort>) {
        self.insights = Some(insights);
    }

    pub(crate) fn set_scheduler(&mut self, scheduler: Arc<WorkScheduler>) {
        self.scheduler = Some(scheduler);
    }

    pub(crate) fn set_collation(&mut self, collation: Arc<CollationService>) {
        self.collation = collation;
    }
    pub fn open(handle: Arc<dyn ResourceHandle>, mime_or_ext: &str) -> Result<Self, AppError> {
        let mut ext_lower = mime_or_ext.to_ascii_lowercase();
        let (handle, gzip) = if ext_lower == "gz" {
            let title = handle
                .uri()
                .as_str()
                .split(['?', '#'])
                .next()
                .unwrap_or_default()
                .rsplit('/')
                .next()
                .unwrap_or_default();
            let inner = title.rsplit_once('.').map_or(title, |(stem, _)| stem);
            ext_lower = inner
                .rsplit_once('.')
                .map_or("txt", |(_, ext)| ext)
                .to_ascii_lowercase();
            if ext_lower == "tar" {
                return Err(AppError::unsupported_format());
            }
            let (expanded, status) = source::expand(handle.as_ref())?;
            (expanded, Some(status))
        } else {
            (handle, None)
        };
        let is_markdown = matches!(ext_lower.as_str(), "md" | "markdown");
        let is_csv = matches!(ext_lower.as_str(), "csv" | "tsv");

        let (sample, opened) = read_sample(handle.as_ref(), BLOCK)?;
        let live_stat = if omniview_core::observation_is_live(&opened) {
            opened.size_bytes.map(|size_bytes| LiveResourceStat {
                size_bytes,
                modified_unix_nanos: opened.modified_unix_nanos,
                created_unix_nanos: opened.created_unix_nanos,
            })
        } else {
            handle.live_stat().ok().flatten()
        };
        let size_hint = live_stat
            .map(|s| s.size_bytes)
            .or_else(|| handle.size_bytes());
        let detected_encoding =
            detect_encoding_from_handle(handle.as_ref(), &sample, size_hint).to_string();
        let mode = crate::index::NewlineMode::from_encoding(&detected_encoding);
        let cr_only =
            crate::index::detect_line_ending(&sample, &detected_encoding) == TextLineEnding::Cr;
        let cr_original = cr_only.then(|| Arc::clone(&handle));
        let handle: Arc<dyn ResourceHandle> = if cr_only {
            Arc::new(CrSource(handle, mode))
        } else {
            handle
        };

        let initial_identity = opened.object_identity;
        let is_small = size_hint
            .map(|sz| sz < SMALL_FILE_THRESHOLD)
            .unwrap_or_else(|| sample.len() < 64 * 1024);

        if is_small {
            let already_complete = size_hint
                .map(|sz| sz <= (64 * 1024) && sz as usize == sample.len())
                .unwrap_or_else(|| sample.len() < 64 * 1024);
            let all_bytes = if already_complete && !cr_only {
                sample
            } else {
                let mut reader = handle.open_reader()?;
                let mut buf = Vec::with_capacity(size_hint.unwrap_or(4096) as usize);
                // Cap at the small threshold: a file that grew past it
                // between stat and read must not be pulled in whole.
                reader
                    .by_ref()
                    .take(SMALL_FILE_THRESHOLD)
                    .read_to_end(&mut buf)
                    .map_err(|e| AppError::internal(format!("read small text: {e}")))?;
                buf
            };
            // File handle is dropped immediately -> zero Windows file lock!
            let actual_size = all_bytes.len() as u64;
            let initial_stat = live_stat.unwrap_or(LiveResourceStat {
                size_bytes: actual_size,
                modified_unix_nanos: None,
                created_unix_nanos: None,
            });
            let small = SmallTextStorage::from_bytes(all_bytes, detected_encoding.clone());
            return Ok(Self {
                handle,
                gzip,
                cr_only,
                cr_original,
                mime_or_ext: ext_lower,
                storage: RwLock::new(TextStorage::Small(small)),
                content_rev: AtomicU64::new(0),
                markdown_html: Mutex::new(None),
                md_chunk_index: Mutex::new(None),
                csv: Mutex::new(None),
                diff: Mutex::new(None),
                detected_encoding,
                is_markdown,
                is_csv,
                last_stat: Mutex::new(Some(initial_stat)),
                vfs: None,
                insights: None,
                scheduler: None,
                collation: Arc::new(CollationService::fallback_only()),
                index_cancel: Mutex::new(None),
                poll_lock: Mutex::new(()),
                last_identity: Mutex::new(initial_identity.clone()),
                adopted_observation: Mutex::new(None),
            });
        }

        let file_size = size_hint.unwrap_or(0);
        let initial_stat = live_stat.unwrap_or(LiveResourceStat {
            size_bytes: file_size,
            modified_unix_nanos: None,
            created_unix_nanos: None,
        });
        let large =
            LargeTextStorage::open(Arc::clone(&handle), file_size, detected_encoding.clone())?;
        Ok(Self {
            handle,
            gzip,
            cr_only,
            cr_original,
            mime_or_ext: ext_lower,
            storage: RwLock::new(TextStorage::Large(Arc::new(large))),
            content_rev: AtomicU64::new(0),
            markdown_html: Mutex::new(None),
            md_chunk_index: Mutex::new(None),
            csv: Mutex::new(None),
            diff: Mutex::new(None),
            detected_encoding,
            is_markdown,
            is_csv,
            last_stat: Mutex::new(Some(initial_stat)),
            vfs: None,
            insights: None,
            scheduler: None,
            collation: Arc::new(CollationService::fallback_only()),
            index_cancel: Mutex::new(None),
            poll_lock: Mutex::new(()),
            last_identity: Mutex::new(initial_identity.clone()),
            adopted_observation: Mutex::new(None),
        })
    }

    /// A window of CSV records, with the sort and the column statistics the request asks for.
    ///
    /// For a file read from disk in chunks those two are computed on a worker, not in this
    /// call: the answer says `pending` until a later request finds them ready, and scrolling
    /// keeps working meanwhile. Asking for another column or format, a change of the content,
    /// or closing the document cancels the work.
    pub fn csv_window(
        self: &Arc<Self>,
        args: CsvWindowArgs,
        ctx: &InvokeContext<'_>,
    ) -> Result<CsvWindowMeta, AppError> {
        let locale_ok = args.collation_locale.as_deref().is_none_or(|locale| {
            locale.len() <= 64
                && locale
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        });
        if !self.is_csv
            || !matches!(args.delimiter, ',' | ';' | '\t')
            || args.filter.len() > 8192
            || !locale_ok
        {
            return Err(AppError::unsupported_format());
        }
        let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
        let mut csv = self.csv.lock().unwrap_or_else(|p| p.into_inner());
        let rev = self.content_rev.load(Ordering::Acquire);
        let (enc, size) = match &*storage {
            TextStorage::Small(s) => (s.encoding().to_owned(), s.byte_len()),
            TextStorage::Large(s) => (s.snapshot_stats().2, s.file_size()),
        };
        let needle = args.filter.trim().to_string();
        let index = match &mut *csv {
            Some(index) if index.same(rev, args.delimiter, &needle) => index,
            slot => slot.insert(Box::new(CsvIndex::new(rev, &enc, args.delimiter, needle))),
        };
        // A small file is in memory and quick to go through; a large one is read from disk.
        let (heavy, large) = match &*storage {
            TextStorage::Small(_) => (Heavy::Inline(&self.collation), None),
            TextStorage::Large(large) => (Heavy::Deferred, Some(Arc::clone(large))),
        };
        let outcome = index.window(size, &args, &ctx.cancel, heavy, |off, n| match &*storage {
            TextStorage::Small(s) => Ok(s.raw_bytes()[off as usize..off as usize + n].to_vec()),
            TextStorage::Large(s) => s.read_range(off, n),
        })?;
        drop(csv);
        drop(storage);
        if let Some(large) = large {
            for work in outcome.work {
                self.spawn_csv_work(ctx.doc_id, &large, work);
            }
        }
        Ok(outcome.meta)
    }

    /// Runs CSV work on a worker and delivers its result to the index that asked for it.
    fn spawn_csv_work(self: &Arc<Self>, doc_id: u64, large: &Arc<LargeTextStorage>, work: Work) {
        // The worker must not keep a closed document alive: it holds the bytes, not the session.
        let session = Arc::downgrade(self);
        let large = Arc::clone(large);
        let collation = Arc::clone(&self.collation);
        let cancel = work.cancel_token();
        let job = move || {
            let finished = work.run(&collation, &mut |off, n| large.read_range(off, n));
            if let Some(session) = session.upgrade() {
                session.finish_csv_work(finished);
            }
        };
        // The scheduler takes the job by value and drops it when its queue is full. The job
        // waits in a shared slot so that it can still run on a thread of its own then.
        let slot = Arc::new(Mutex::new(Some(job)));
        let queued = self.scheduler.as_ref().is_some_and(|scheduler| {
            let slot = Arc::clone(&slot);
            scheduler
                .submit_for_doc(
                    Some(doc_id),
                    WorkPriority::Viewport,
                    Some(cancel),
                    move || {
                        let job = slot.lock().unwrap_or_else(|p| p.into_inner()).take();
                        if let Some(job) = job {
                            job();
                        }
                    },
                )
                .is_ok()
        });
        if !queued {
            let job = slot.lock().unwrap_or_else(|p| p.into_inner()).take();
            if let Some(job) = job {
                std::thread::spawn(job);
            }
        }
    }

    fn finish_csv_work(&self, finished: Finished) {
        if let Some(index) = self.csv.lock().unwrap_or_else(|p| p.into_inner()).as_mut() {
            index.finish(finished);
        }
    }

    /// One window of the read-only diff against `right_uri` (TXT-04).
    ///
    /// Left is this session (its selected encoding); right is opened through
    /// the injected VFS, so an open tab's URI, a disk file and a
    /// `memory://ephemeral/` clipboard text all work the same way. Only
    /// metadata returns here; row text travels via the `diff-window/` asset.
    /// `close: true` releases the single cached index.
    pub fn diff_window(
        &self,
        args: DiffWindowArgs,
        ctx: &InvokeContext<'_>,
    ) -> Result<DiffWindowMeta, AppError> {
        if args.close {
            *self.diff.lock().unwrap_or_else(|p| p.into_inner()) = None;
            return Ok(CachedDiffIndex::closed_meta());
        }
        let right_uri = args
            .right_uri
            .as_deref()
            .filter(|uri| !uri.is_empty() && uri.len() <= 8192)
            .ok_or_else(|| AppError::invalid_uri(""))?;
        let parsed = ResourceUri::parse(right_uri)?;
        let rev = self.content_rev.load(Ordering::Acquire);
        // Reuse the cached index only while both sides are unchanged: left
        // via content_rev (external change / encoding switch clear it), right
        // via a fresh stat fingerprint.
        let right_stat = self
            .vfs
            .as_ref()
            .and_then(|vfs| vfs.stat(&parsed).ok())
            .map(|entry| (entry.size_bytes, entry.modified_at));
        {
            let mut slot = self.diff.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(index) = slot.as_mut() {
                // Never serve stale cached diff rows when the right-hand file
                // was deleted or became unreadable (stat returned None).
                let stat_matches = right_stat.is_some_and(|stat| stat == index.right_stat);
                if index.right_uri == right_uri && index.content_rev == rev && stat_matches {
                    return Ok(index.window(args.start, args.count));
                }
            }
        }
        if ctx.cancel.is_cancelled() {
            return Err(AppError::internal("diff_cancelled"));
        }
        let vfs = self
            .vfs
            .as_ref()
            .ok_or_else(|| AppError::file_not_found(right_uri))?;
        let right_handle = vfs.open_read(&parsed)?;
        let right_total = right_handle
            .live_stat()
            .ok()
            .flatten()
            .map(|stat| stat.size_bytes)
            .or_else(|| right_handle.size_bytes());
        let right_bytes = read_bounded_prefix(right_handle.as_ref())?;
        let sample_len = right_bytes.len().min(64 * 1024);
        let right_encoding = detect_encoding_from_handle(
            right_handle.as_ref(),
            &right_bytes[..sample_len],
            right_total,
        );
        let right = prepare_side(&right_bytes, right_total, right_encoding);

        // FILE-04: read left side from the immutable small-file snapshot or
        // the baseline-verified large-file handle, never the unverified raw handle.
        let (left_bytes, left_total, left_encoding) = {
            let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
            match &*storage {
                TextStorage::Small(small) => {
                    let raw = small.raw_bytes();
                    let take = raw.len().min(crate::diff::MAX_DIFF_BYTES + 1);
                    (
                        raw[..take].to_vec(),
                        small.byte_len(),
                        small.encoding().to_string(),
                    )
                }
                TextStorage::Large(large) => {
                    let handle = large.verified_handle();
                    let enc = large.snapshot_stats().2;
                    drop(storage);
                    let size = self.info().file_size;
                    let bytes = read_bounded_prefix(handle.as_ref())?;
                    (bytes, size, enc)
                }
            }
        };
        let left = prepare_side(&left_bytes, Some(left_total), &left_encoding);

        let stat = right_stat.unwrap_or((right_total, None));
        let mut index =
            CachedDiffIndex::compute(right_uri.to_string(), rev, stat, left, right, &ctx.cancel)?;
        // A concurrent content change during compute must not cache stale rows
        // or mint an uncached asset_id that immediately fails with diff_window_expired.
        if self.content_rev.load(Ordering::Acquire) != rev {
            return Err(AppError::resource_status_error("source_changed", true));
        }
        let meta = index.window(args.start, args.count);
        *self.diff.lock().unwrap_or_else(|p| p.into_inner()) = Some(Box::new(index));
        Ok(meta)
    }

    pub fn info(&self) -> TextDocumentInfo {
        let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
        let (
            total_lines,
            indexing_complete,
            encoding,
            file_size,
            indexed_bytes,
            line_ending,
            estimated_total_lines,
        ) = match &*storage {
            TextStorage::Small(small) => (
                small.total_lines(),
                true,
                small.encoding().to_string(),
                small.byte_len(),
                small.byte_len(),
                small.line_ending(),
                None,
            ),
            TextStorage::Large(large) => {
                let (lines, complete, enc) = large.snapshot_stats();
                let (_, _, scanned) = large.snapshot_progress();
                let estimated = if complete {
                    large.discard_estimate_state();
                    None
                } else {
                    large
                        .estimated_total_lines()
                        .filter(|e| e.confident)
                        .map(|e| e.estimated_total_lines)
                };
                (
                    lines,
                    complete,
                    enc,
                    large.file_size(),
                    scanned,
                    large.line_ending(),
                    estimated,
                )
            }
        };

        let mut supported_encodings: Vec<String> = SUPPORTED_ENCODINGS
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        if !supported_encodings
            .iter()
            .any(|item| item.eq_ignore_ascii_case(&encoding))
        {
            supported_encodings.insert(0, encoding.clone());
        }

        TextDocumentInfo {
            encoding,
            detected_encoding: self.detected_encoding.clone(),
            supported_encodings,
            total_lines,
            indexing_complete,
            is_markdown: self.is_markdown,
            is_csv: self.is_csv,
            file_size,
            indexed_bytes,
            line_ending: if self.cr_only {
                TextLineEnding::Cr
            } else {
                line_ending
            },
            gzip: self.gzip,
            estimated_total_lines,
        }
    }

    fn large_storage(&self) -> Option<Arc<LargeTextStorage>> {
        let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
        match &*storage {
            TextStorage::Large(large) => Some(Arc::clone(large)),
            TextStorage::Small(_) => None,
        }
    }

    pub fn read_viewport(
        &self,
        start_line: u64,
        line_count: usize,
        col_start: usize,
        max_cols: usize,
    ) -> Result<TextViewportResponse, AppError> {
        self.read_viewport_inner(start_line, line_count, col_start, max_cols, true)
    }

    // Only the display viewport preserves the locating/approximate flags.
    // Context, filtering, Markdown and text extraction require physical rows.
    fn read_viewport_inner(
        &self,
        start_line: u64,
        line_count: usize,
        col_start: usize,
        max_cols: usize,
        allow_preview: bool,
    ) -> Result<TextViewportResponse, AppError> {
        let clamped_count = line_count.clamp(1, MAX_VIEWPORT_LINES);
        let max_cols = crate::index::viewport_max_cols(clamped_count, max_cols);
        let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
        match &*storage {
            TextStorage::Small(small) => {
                let lines = small.read_viewport(start_line, clamped_count, col_start, max_cols);
                Ok(TextViewportResponse {
                    start_line,
                    total_lines: small.total_lines(),
                    indexing_complete: true,
                    lines,
                    locating: false,
                    approximate: false,
                    estimated_total_lines: None,
                })
            }
            TextStorage::Large(large) => {
                let large = Arc::clone(large);
                drop(storage);
                let (mut total_lines, mut indexing_complete, _) = large.snapshot_stats();
                let wanted_end = start_line.saturating_add(clamped_count as u64);
                if !indexing_complete && wanted_end > total_lines {
                    // Advance one bounded segment instead of blocking the viewport
                    // on a full index build; the response reports scanning state.
                    let (total, complete) =
                        large.advance_index_bounded(VIEWPORT_ADVANCE_BYTES, Some(wanted_end))?;
                    total_lines = total;
                    indexing_complete = complete;
                }
                let mut lines =
                    large.read_viewport(start_line, clamped_count, col_start, max_cols)?;
                // LOG-22: a deep jump past the indexed prefix used to
                // return 0 lines with no locating semantics. Report
                // locating explicitly and serve density-estimated rows
                // when the estimate is confident.
                let mut locating = false;
                let mut approximate = false;
                let mut estimated_total_lines = None;
                if allow_preview && !indexing_complete {
                    if lines.is_empty() && start_line >= total_lines {
                        locating = true;
                        if let Some((estimated_lines, estimated_total)) = large
                            .read_viewport_estimated(
                                start_line,
                                clamped_count,
                                col_start,
                                max_cols,
                            )?
                        {
                            lines = estimated_lines;
                            approximate = true;
                            estimated_total_lines = Some(estimated_total);
                        }
                    }
                    if estimated_total_lines.is_none() {
                        estimated_total_lines = large
                            .estimated_total_lines()
                            .filter(|e| e.confident)
                            .map(|e| e.estimated_total_lines);
                    }
                } else if indexing_complete {
                    large.discard_estimate_state();
                }
                Ok(TextViewportResponse {
                    start_line,
                    total_lines,
                    indexing_complete,
                    lines,
                    locating,
                    approximate,
                    estimated_total_lines,
                })
            }
        }
    }

    pub fn set_encoding(&self, encoding_name: &str) -> Result<TextDocumentInfo, AppError> {
        let Some(enc) = normalize_encoding_name(encoding_name) else {
            return Err(AppError::new(
                ErrorCode::EncodingDetectionFailed,
                serde_json::json!({ "encoding": encoding_name }),
                true,
            ));
        };
        let canonical = canonical_selected_name(encoding_name, enc);

        if let Some(large) = self.large_storage() {
            // Bounded initial rescan only; the rest is background indexing, and
            // no storage lock is held while scanning.
            large.set_encoding(canonical)?;
            let _storage = self.storage.write().unwrap_or_else(|p| p.into_inner());
            self.content_changed();
        } else {
            let mut storage = self.storage.write().unwrap_or_else(|p| p.into_inner());
            self.content_changed();
            if let TextStorage::Small(small) = &mut *storage {
                small.set_encoding(canonical);
            }
        }

        if let Some(ext) = &self.insights {
            ext.on_encoding_changed(self)?;
        }

        Ok(self.info())
    }

    /// Reads line previews at `(line_number, byte_offset)` anchors in O(1) for large files without blocking.
    /// Returns `None` for any anchor whose line/offset is out of bounds (e.g. file truncated externally).
    pub fn read_lines_at_anchors(
        &self,
        anchors: &[(u64, u64)],
        max_cols: usize,
    ) -> Result<Vec<Option<TextLineSlice>>, AppError> {
        if anchors.is_empty() {
            return Ok(Vec::new());
        }
        let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
        match &*storage {
            TextStorage::Small(small) => {
                let total = small.total_lines();
                let mut out = Vec::with_capacity(anchors.len());
                for &(line_number, _) in anchors {
                    if line_number < total {
                        out.push(
                            small
                                .read_viewport(line_number, 1, 0, max_cols)
                                .into_iter()
                                .next(),
                        );
                    } else {
                        out.push(None);
                    }
                }
                Ok(out)
            }
            TextStorage::Large(large) => {
                let file_size = large.file_size();
                let (total_lines, _, _) = large.snapshot_stats();
                let mut out = Vec::with_capacity(anchors.len());
                for &(line_number, byte_offset) in anchors {
                    if byte_offset >= file_size {
                        out.push(None);
                    } else if line_number > 0 && byte_offset == 0 {
                        if line_number < total_lines {
                            out.push(
                                large
                                    .read_lines_by_numbers(&[line_number], 0, max_cols)?
                                    .into_iter()
                                    .next(),
                            );
                        } else {
                            out.push(None);
                        }
                    } else {
                        out.push(
                            large
                                .read_lines_at_offsets(&[(line_number, byte_offset)], 0, max_cols)?
                                .into_iter()
                                .next(),
                        );
                    }
                }
                Ok(out)
            }
        }
    }

    pub fn complete_background_index(&self, cancel: &CancelToken) -> Result<(u64, bool), AppError> {
        // Clone the storage Arc and release the read lock before scanning,
        // so polls/encoding switches are not blocked behind a long index.
        let large = {
            let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
            match &*storage {
                TextStorage::Small(small) => return Ok((small.total_lines(), true)),
                TextStorage::Large(large) => Arc::clone(large),
            }
        };
        let total = large.complete_background_index(cancel)?;
        let (_, complete, _) = large.snapshot_stats();
        Ok((total, complete))
    }

    fn cancel_background_index(&self) {
        if let Some((token, _, _)) = self
            .index_cancel
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take()
        {
            token.cancel();
        }
    }

    /// Marks the decoded content as changed. Call while holding the storage write lock, so a
    /// render that read the old content can never be cached under the new revision.
    fn content_changed(&self) {
        self.cancel_background_index();
        self.content_rev.fetch_add(1, Ordering::AcqRel);
        *self.csv.lock().unwrap_or_else(|p| p.into_inner()) = None;
        *self.diff.lock().unwrap_or_else(|p| p.into_inner()) = None;
        *self.markdown_html.lock().unwrap_or_else(|p| p.into_inner()) = None;
        *self
            .md_chunk_index
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = None;
    }

    fn content_appended(&self, old_size: u64) {
        let rev = self.content_rev.fetch_add(1, Ordering::AcqRel) + 1;
        if let Some(index) = self.csv.lock().unwrap_or_else(|p| p.into_inner()).as_mut() {
            index.appended(rev, old_size);
        }
        *self.diff.lock().unwrap_or_else(|p| p.into_inner()) = None;
        *self.markdown_html.lock().unwrap_or_else(|p| p.into_inner()) = None;
        *self
            .md_chunk_index
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = None;
    }

    /// Rendered Markdown HTML of the current content, rendered once per content revision.
    /// Returns an error when `cancel` fires mid-render; a cancelled render is never cached.
    pub fn markdown_html(&self, cancel: &CancelToken) -> Result<Arc<[u8]>, AppError> {
        let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
        // Writers bump the revision under the write lock, so it matches the content read here.
        let rev = self.content_rev.load(Ordering::Acquire);
        if let Some(cached) = self
            .markdown_html
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .filter(|cached| cached.content_rev == rev)
        {
            return Ok(Arc::clone(&cached.html));
        }

        let html = match &*storage {
            TextStorage::Small(small) => {
                // Render without the lock: tail polls and re-decodes must not wait for it. The
                // revision check below keeps a render of replaced content out of the cache.
                let text = small.full_decoded_text();
                drop(storage);
                render_markdown_cancellable(&text, cancel)
            }
            TextStorage::Large(_) => {
                drop(storage);
                let preview = self.read_markdown_preview_lines(LARGE_MD_PREVIEW_LINES)?;
                render_markdown_cancellable(&preview.text, cancel).map(|mut html| {
                    if preview.has_more {
                        // Appended after sanitization; it carries the real rendered line count so
                        // the UI never claims more coverage than was actually rendered.
                        html.push_str(&format!(
                            r#"<div data-testid="md-large-truncated-marker" data-md-truncated="true" data-md-preview-lines="{}"></div>"#,
                            preview.rendered_lines
                        ));
                    }
                    html
                })
            }
        }
        .ok_or_else(|| AppError::internal("markdown render cancelled"))?;

        let html: Arc<[u8]> = Arc::from(html.into_bytes().into_boxed_slice());
        let mut cache = self.markdown_html.lock().unwrap_or_else(|p| p.into_inner());
        // A large preview is read without the lock; only cache when nothing changed meanwhile.
        if self.content_rev.load(Ordering::Acquire) == rev {
            *cache = Some(CachedMarkdownHtml {
                content_rev: rev,
                html: Arc::clone(&html),
            });
        }
        Ok(html)
    }

    fn indexed_markdown(
        &self,
        requested: Option<usize>,
        cancel: &CancelToken,
    ) -> Result<Arc<IndexedMarkdown>, AppError> {
        if !self.is_markdown {
            return Err(AppError::unsupported_format());
        }
        let cancelled = || {
            AppError::new(
                ErrorCode::InternalError,
                serde_json::json!({"detail": "markdown_index_cancelled", "reason": "cancelled"}),
                true,
            )
        };
        if cancel.is_cancelled() {
            return Err(cancelled());
        }
        let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
        let rev = self.content_rev.load(Ordering::Acquire);
        let target = requested
            .unwrap_or(chunk::DEFAULT_MD_CHUNK_TARGET_BYTES)
            .clamp(1, chunk::MAX_CHUNK_SOURCE_BYTES);
        if let Some(cached) = self
            .md_chunk_index
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .filter(|c| c.index.render_epoch == rev && (requested.is_none() || c.target == target))
        {
            return Ok(Arc::clone(cached));
        }
        let mut clipped = false;
        let mut original = None;
        let mut source = match &*storage {
            TextStorage::Small(small) => {
                let text = small.full_decoded_text();
                drop(storage);
                text
            }
            TextStorage::Large(large) => {
                let large = Arc::clone(large);
                let encoding = large.snapshot_stats().2;
                let size = large.file_size();
                drop(storage);
                let limit = size.min(MAX_MD_SOURCE_BYTES as u64) as usize;
                clipped = size > limit as u64;
                let mut raw = Vec::with_capacity(limit);
                while raw.len() < limit {
                    if cancel.is_cancelled() {
                        return Err(cancelled());
                    }
                    let n = (limit - raw.len()).min(64 * 1024);
                    let page = large.read_range(raw.len() as u64, n)?;
                    if page.len() != n {
                        return Err(AppError::internal("markdown_short_read"));
                    }
                    raw.extend_from_slice(&page);
                }
                if encoding == "UTF-8" && std::str::from_utf8(&raw).is_ok() {
                    let bom = if raw.starts_with(&[0xef, 0xbb, 0xbf]) {
                        3
                    } else {
                        0
                    };
                    original = Some(MarkdownSource::Original(large, bom));
                    let mut text = String::from_utf8(raw).map_err(|_| cancelled())?;
                    text.drain(..bom as usize);
                    text
                } else {
                    crate::encoding::decode_bytes(&raw, &encoding, true)
                }
            }
        };
        let limit = source.floor_char_boundary(MAX_MD_SOURCE_BYTES.min(source.len()));
        let end = md_source_line_limit_end(&source, limit);
        clipped |= end < source.len();
        source.truncate(end);
        let mut index =
            chunk::build_markdown_index(&source, target, rev, cancel).ok_or_else(cancelled)?;
        if clipped {
            // The last group might end inside an open fence, list or table only when it
            // touches the clip point; a group ending at a clean boundary stays readable.
            if !index.truncated
                && index
                    .blocks
                    .last()
                    .is_some_and(|b| b.byte_end >= source.len())
            {
                index.blocks.pop();
            }
            index.truncated = true;
            index
                .headings
                .retain(|h| (h.block_id as usize) < index.blocks.len());
        }
        let entry = Arc::new(IndexedMarkdown {
            index,
            target,
            source: original.unwrap_or(MarkdownSource::Decoded(source)),
        });
        let mut slot = self
            .md_chunk_index
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if cancel.is_cancelled() || self.content_rev.load(Ordering::Acquire) != rev {
            return Err(cancelled());
        }
        *slot = Some(Arc::clone(&entry));
        Ok(entry)
    }

    pub fn md_index_args(
        &self,
        args: MdIndexArgs,
        ctx: &InvokeContext<'_>,
    ) -> Result<chunk::MdDocumentIndexResponse, AppError> {
        Ok(self
            .indexed_markdown(
                Some(
                    args.target_chunk_bytes
                        .unwrap_or(chunk::DEFAULT_MD_CHUNK_TARGET_BYTES),
                ),
                &ctx.cancel,
            )?
            .index
            .to_response())
    }

    pub fn md_render_chunk_args(
        &self,
        args: MdRenderChunkArgs,
        ctx: &InvokeContext<'_>,
    ) -> Result<chunk::MdChunkRenderResult, AppError> {
        let stale = || {
            AppError::new(
                ErrorCode::InternalError,
                serde_json::json!({"detail": "markdown_stale_epoch", "reason": "stale_epoch"}),
                true,
            )
        };
        if args.render_epoch != self.content_rev.load(Ordering::Acquire) {
            return Err(stale());
        }
        let entry = self.indexed_markdown(None, &ctx.cancel)?;
        if entry.index.render_epoch != args.render_epoch {
            return Err(stale());
        }
        let mut error = None;
        let result = chunk::render_range(
            &entry.index,
            args.block_start,
            args.block_count,
            &ctx.cancel,
            |a, b| match &entry.source {
                MarkdownSource::Decoded(source) => source.get(a..b).map(str::to_owned),
                MarkdownSource::Original(reader, bom) => {
                    match reader.read_range(*bom + a as u64, b - a) {
                        Ok(bytes) if bytes.len() == b - a => String::from_utf8(bytes).ok(),
                        Err(e) => {
                            error = Some(e);
                            None
                        }
                        _ => None,
                    }
                }
            },
        );
        if args.render_epoch != self.content_rev.load(Ordering::Acquire) {
            return Err(stale());
        }
        result.ok_or_else(|| {
            error.unwrap_or_else(|| AppError::internal("markdown_chunk_unavailable"))
        })
    }

    pub fn md_search_args(
        &self,
        args: MdSearchArgs,
        ctx: &InvokeContext<'_>,
    ) -> Result<chunk::MdSearchResponse, AppError> {
        let stale = || {
            AppError::new(
                ErrorCode::InternalError,
                serde_json::json!({"detail": "markdown_stale_epoch", "reason": "stale_epoch"}),
                true,
            )
        };
        let cancelled = || {
            AppError::new(
                ErrorCode::InternalError,
                serde_json::json!({"detail": "markdown_search_cancelled", "reason": "cancelled"}),
                true,
            )
        };
        if ctx.cancel.is_cancelled() {
            return Err(cancelled());
        }
        if args.render_epoch != self.content_rev.load(Ordering::Acquire) {
            return Err(stale());
        }
        let trimmed = args.query.trim();
        if trimmed.is_empty() {
            return Ok(chunk::MdSearchResponse {
                hits: Vec::new(),
                total_hits: 0,
                truncated: false,
                render_epoch: args.render_epoch,
            });
        }
        let pattern = if args.use_regex {
            trimmed.to_string()
        } else {
            regex::escape(trimmed)
        };
        // An invalid pattern is an error the caller presents, never a silent
        // zero-hit result (same contract as text search and log filtering).
        let re = regex::RegexBuilder::new(&pattern)
            .case_insensitive(!args.case_sensitive)
            .size_limit(1 << 20)
            .dfa_size_limit(1 << 20)
            .build()
            .map_err(|e| {
                AppError::new(
                    ErrorCode::InternalError,
                    serde_json::json!({ "detail": format!("INVALID_REGEX:{e}") }),
                    true,
                )
            })?;
        let entry = self.indexed_markdown(None, &ctx.cancel)?;
        if entry.index.render_epoch != args.render_epoch {
            return Err(stale());
        }
        let mut error = None;
        let result =
            chunk::search_chunks(&entry.index, &re, &ctx.cancel, |a, b| match &entry.source {
                MarkdownSource::Decoded(source) => source.get(a..b).map(str::to_owned),
                MarkdownSource::Original(reader, bom) => {
                    match reader.read_range(*bom + a as u64, b - a) {
                        Ok(bytes) if bytes.len() == b - a => String::from_utf8(bytes).ok(),
                        Err(e) => {
                            error = Some(e);
                            None
                        }
                        _ => None,
                    }
                }
            });
        if ctx.cancel.is_cancelled() {
            return Err(cancelled());
        }
        if args.render_epoch != self.content_rev.load(Ordering::Acquire) {
            return Err(stale());
        }
        match result {
            Some(resp) => Ok(resp),
            None => Err(error.unwrap_or_else(cancelled)),
        }
    }

    fn read_markdown_preview_lines(&self, limit: usize) -> Result<MarkdownPreview, AppError> {
        let mut parts: Vec<String> = Vec::with_capacity(limit.min(4096));
        let mut next: u64 = 0;
        let mut total_bytes: usize = 0;
        let mut has_more = false;
        loop {
            let remaining = limit - parts.len();
            if remaining == 0 || total_bytes >= LARGE_MD_PREVIEW_MAX_BYTES {
                let vp = self.read_viewport_inner(next, 1, 0, 1, false)?;
                has_more = has_more || !vp.lines.is_empty();
                break;
            }
            let vp = self.read_viewport_inner(
                next,
                remaining.min(MAX_VIEWPORT_LINES),
                0,
                LARGE_MD_PREVIEW_COLS,
                false,
            )?;
            if vp.lines.is_empty() {
                if !vp.indexing_complete {
                    has_more = true;
                }
                break;
            }
            for line in vp.lines {
                next = line.line_number + 1;
                let line_text = if line.truncated {
                    let full =
                        self.read_full_line(line.line_number, LARGE_MD_PREVIEW_LINE_BYTES)?;
                    match full {
                        Some(full) if !full.truncated => full.text,
                        _ => {
                            // A single line beyond the byte budget cannot be rendered faithfully.
                            has_more = true;
                            line.text
                        }
                    }
                } else {
                    line.text
                };
                if !parts.is_empty()
                    && total_bytes.saturating_add(line_text.len() + 1) > LARGE_MD_PREVIEW_MAX_BYTES
                {
                    has_more = true;
                    break;
                }
                total_bytes = total_bytes.saturating_add(line_text.len() + 1);
                parts.push(line_text);
                if total_bytes >= LARGE_MD_PREVIEW_MAX_BYTES {
                    let probe = self.read_viewport_inner(next, 1, 0, 1, false)?;
                    if !probe.lines.is_empty() {
                        has_more = true;
                    }
                    break;
                }
            }
            if has_more || (vp.indexing_complete && next >= vp.total_lines) {
                break;
            }
        }
        let rendered_lines = parts.len();
        Ok(MarkdownPreview {
            text: parts.join("\n"),
            rendered_lines,
            has_more,
        })
    }

    pub fn validate_search(
        query: &str,
        exclude: &str,
        case_sensitive: bool,
        use_regex: bool,
    ) -> Result<(), AppError> {
        Self::validate_search_multi(
            query,
            &[],
            exclude,
            &[],
            FilterCombineMode::All,
            case_sensitive,
            use_regex,
        )
    }

    pub fn validate_search_multi(
        query: &str,
        include_terms: &[String],
        exclude: &str,
        exclude_terms: &[String],
        include_mode: FilterCombineMode,
        case_sensitive: bool,
        use_regex: bool,
    ) -> Result<(), AppError> {
        let _ = SearchMatcher::compile_search_multi(
            query,
            include_terms,
            exclude,
            exclude_terms,
            include_mode,
            case_sensitive,
            use_regex,
        )?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn search(
        &self,
        query: &str,
        exclude: &str,
        case_sensitive: bool,
        use_regex: bool,
        doc_id: u64,
        request_id: u64,
        cancel: &CancelToken,
        sink: &dyn EventSink,
    ) -> Result<SearchOutcome, AppError> {
        self.search_multi(
            query,
            &[],
            exclude,
            &[],
            FilterCombineMode::All,
            case_sensitive,
            use_regex,
            doc_id,
            request_id,
            cancel,
            sink,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn search_multi(
        &self,
        query: &str,
        include_terms: &[String],
        exclude: &str,
        exclude_terms: &[String],
        include_mode: FilterCombineMode,
        case_sensitive: bool,
        use_regex: bool,
        doc_id: u64,
        request_id: u64,
        cancel: &CancelToken,
        sink: &dyn EventSink,
    ) -> Result<SearchOutcome, AppError> {
        let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
        let mut result = match &*storage {
            TextStorage::Small(small) => {
                let params = SearchParams {
                    encoding: small.encoding(),
                    query,
                    include_terms,
                    exclude,
                    exclude_terms,
                    include_mode,
                    case_sensitive,
                    use_regex,
                    doc_id,
                    request_id,
                };
                search_small_buffer(small.raw_bytes(), &params, cancel, sink)
            }
            TextStorage::Large(large) => {
                let large = Arc::clone(large);
                drop(storage);
                let (_, _, encoding) = large.snapshot_stats();
                let params = SearchParams {
                    encoding: &encoding,
                    query,
                    include_terms,
                    exclude,
                    exclude_terms,
                    include_mode,
                    case_sensitive,
                    use_regex,
                    doc_id,
                    request_id,
                };
                {
                    let verified = large.verified_handle();
                    let outcome = search_large_handle(verified.as_ref(), &params, cancel, sink)?;
                    large.verify_current_baseline()?;
                    Ok(outcome)
                }
            }
        }?;
        result.partial |= self
            .gzip
            .is_some_and(|status| status != GzipStatus::Complete);
        Ok(result)
    }

    pub fn read_context_lines(
        &self,
        center_line: u64,
        before: usize,
        after: usize,
        col_start: usize,
        max_cols: usize,
    ) -> Result<Vec<TextLineSlice>, AppError> {
        let before_clamped = before.min(100) as u64;
        let after_clamped = after.min(100) as u64;
        let start = center_line.saturating_sub(before_clamped);
        let count = (before_clamped + 1 + after_clamped).min(201) as usize;
        let vp = self.read_viewport_inner(start, count, col_start, max_cols, false)?;
        Ok(vp.lines)
    }

    pub fn read_lines_by_numbers(
        &self,
        line_numbers: &[u64],
        col_start: usize,
        max_cols: usize,
    ) -> Result<Vec<TextLineSlice>, AppError> {
        if line_numbers.is_empty() {
            return Ok(Vec::new());
        }
        let capped_len = line_numbers.len().min(200);
        let target_nums = &line_numbers[..capped_len];
        let clamped_cols = max_cols.clamp(16, 4096);
        let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
        match &*storage {
            TextStorage::Small(small) => {
                Ok(small.read_lines_by_numbers(target_nums, col_start, clamped_cols))
            }
            TextStorage::Large(large) => {
                let large = Arc::clone(large);
                drop(storage);
                let (total, complete, _) = large.snapshot_stats();
                if !complete && target_nums.iter().any(|&n| n >= total) {
                    let stop = target_nums.iter().max().map(|m| m + 1);
                    let _ = large.advance_index_bounded(VIEWPORT_ADVANCE_BYTES, stop)?;
                }
                large.read_lines_by_numbers(target_nums, col_start, clamped_cols)
            }
        }
    }

    pub fn read_full_line(
        &self,
        line_number: u64,
        max_bytes: usize,
    ) -> Result<Option<TextLineSlice>, AppError> {
        let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
        match &*storage {
            TextStorage::Small(small) => Ok(small.read_full_line(line_number, max_bytes)),
            TextStorage::Large(large) => {
                let large = Arc::clone(large);
                drop(storage);
                let (total, complete, _) = large.snapshot_stats();
                if !complete && line_number >= total {
                    let _ = large
                        .advance_index_bounded(VIEWPORT_ADVANCE_BYTES, Some(line_number + 1))?;
                }
                large.read_full_line(line_number, max_bytes)
            }
        }
    }

    pub fn read_line_around_byte(
        &self,
        line_number: u64,
        max_bytes: usize,
        around_byte: u64,
        around_end_byte: Option<u64>,
    ) -> Result<Option<TextLineSlice>, AppError> {
        self.reveal_cancellable(
            line_number,
            max_bytes,
            around_byte,
            around_end_byte,
            &CancelToken::new(),
        )
    }

    fn reveal_cancellable(
        &self,
        line_number: u64,
        max_bytes: usize,
        around_byte: u64,
        around_end_byte: Option<u64>,
        cancel: &CancelToken,
    ) -> Result<Option<TextLineSlice>, AppError> {
        let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
        match &*storage {
            TextStorage::Small(small) => small.reveal_cancellable(
                line_number,
                max_bytes,
                around_byte,
                around_end_byte,
                cancel,
            ),
            TextStorage::Large(large) => {
                let large = Arc::clone(large);
                drop(storage);
                let (total, complete, _) = large.snapshot_stats();
                if !complete && line_number >= total {
                    large.advance_index(
                        cancel,
                        Some(VIEWPORT_ADVANCE_BYTES),
                        Some(line_number.saturating_add(1)),
                    )?;
                }
                large.reveal_cancellable(
                    line_number,
                    max_bytes,
                    around_byte,
                    around_end_byte,
                    cancel,
                )
            }
        }
    }

    fn verified_tail_observation(
        &self,
        stat: LiveResourceStat,
        identity: &Option<ObjectIdentity>,
    ) -> Result<Option<ResourceObservation>, AppError> {
        let obs = self.handle.observe_status(&CancelToken::new())?;
        if omniview_core::observation_is_unsupported_snapshot(&obs) {
            return Ok(None);
        }
        // Pure growth during the poll is not a replacement: same object and
        // creation time with a size at or past the stat we adopted. A
        // same-size observation must still match mtime exactly.
        let pure_growth = obs.size_bytes.is_some_and(|size| size > stat.size_bytes);
        if !omniview_core::observation_is_live(&obs)
            || obs.size_bytes.is_none_or(|size| size < stat.size_bytes)
            || (!pure_growth && obs.modified_unix_nanos != stat.modified_unix_nanos)
            || obs.created_unix_nanos != stat.created_unix_nanos
            || &obs.object_identity != identity
        {
            return Err(AppError::resource_status_error("source_changed", true));
        }
        Ok(Some(obs))
    }

    pub fn poll_tail(&self) -> Result<TextTailPollResponse, AppError> {
        let _poll_guard = self.poll_lock.lock().unwrap_or_else(|p| p.into_inner());
        if self.gzip.is_some() {
            return Ok(self.unchanged_tail_response());
        }
        let stat_res = self.handle.live_stat();
        let new_stat = match stat_res {
            Ok(Some(st)) => st,
            Ok(None) => return Ok(self.unchanged_tail_response()),
            Err(err) if err.code == ErrorCode::FileNotFound => {
                // Transient gap during log rotation
                return Ok(self.unchanged_tail_response());
            }
            Err(err) => return Err(err),
        };

        // LOG-54: a writer may have advanced between the address stat and
        // opening the object. Classify using a single set of live facts.
        let current = self.handle.observe_status(&CancelToken::new()).ok();
        let new_stat = current
            .as_ref()
            .filter(|obs| omniview_core::observation_is_live(obs))
            .and_then(|obs| {
                Some(LiveResourceStat {
                    size_bytes: obs.size_bytes?,
                    modified_unix_nanos: obs.modified_unix_nanos,
                    created_unix_nanos: obs.created_unix_nanos,
                })
            })
            .unwrap_or(new_stat);
        let prev_stat = *self.last_stat.lock().unwrap_or_else(|p| p.into_inner());
        let prev_size = prev_stat.map(|s| s.size_bytes).unwrap_or(0);
        let created_changed = matches!(
            (prev_stat.and_then(|s| s.created_unix_nanos), new_stat.created_unix_nanos),
            (Some(a), Some(b)) if a != b
        );
        let modified_changed = matches!(
            (prev_stat.and_then(|s| s.modified_unix_nanos), new_stat.modified_unix_nanos),
            (Some(a), Some(b)) if a != b
        );

        let current_identity = current.and_then(|obs| obs.object_identity);
        let identity_changed = match (
            self.last_identity
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .as_ref(),
            current_identity.as_ref(),
        ) {
            (Some(a), Some(b)) => a.same_object(b) != Some(true),
            (Some(_), None) => true,
            _ => false,
        };
        let mut kind = if identity_changed || created_changed {
            TailPollKind::Rotated
        } else if new_stat.size_bytes < prev_size {
            TailPollKind::Truncated
        } else if new_stat.size_bytes > prev_size || (modified_changed && prev_size > 0) {
            TailPollKind::Appended
        } else {
            TailPollKind::Unchanged
        };

        if kind == TailPollKind::Unchanged {
            // Index catch-up is background work (rescheduled by the invoke
            // layer when indexing is incomplete); a poll never synchronously
            // scans a bounded segment just to report progress.
            return Ok(self.unchanged_tail_response());
        }

        let previous = self.info();

        // Pure append to a large file: adopt in place, keeping checkpoints,
        // cached chunks and filter state. Advance the index only by the
        // appended segment (capped), never by a fixed 16 MiB window; the
        // background job covers any remainder. Any verification doubt falls
        // through to the full-reset candidate path below as a rotation.
        if kind == TailPollKind::Appended
            && new_stat.size_bytes > prev_size
            && new_stat.size_bytes >= SMALL_FILE_THRESHOLD
        {
            if let Some(large) = self.large_storage() {
                let scanned_before = large.snapshot_progress().2;
                if let Ok(adopted) = large.adopt_append(new_stat.size_bytes) {
                    let (new_stat, current_identity) = match adopted {
                        Some(obs) => (
                            LiveResourceStat {
                                size_bytes: large.file_size(),
                                modified_unix_nanos: obs.modified_unix_nanos,
                                created_unix_nanos: obs.created_unix_nanos,
                            },
                            obs.object_identity,
                        ),
                        None => (new_stat, current_identity),
                    };
                    let budget = new_stat
                        .size_bytes
                        .saturating_sub(scanned_before)
                        .min(TAIL_ADVANCE_BYTES);
                    // A further append during advancement leaves the index
                    // incomplete for the background job; it is not a poll
                    // failure and must not discard the adopted prefix.
                    let _ = large.advance_index_bounded(budget, None);
                    let observation = self
                        .verified_tail_observation(new_stat, &current_identity)
                        .ok()
                        .flatten();
                    {
                        let _storage = self.storage.write().unwrap_or_else(|p| p.into_inner());
                        self.content_appended(prev_size);
                        *self.last_stat.lock().unwrap_or_else(|p| p.into_inner()) = Some(new_stat);
                        *self.last_identity.lock().unwrap_or_else(|p| p.into_inner()) =
                            current_identity;
                        *self
                            .adopted_observation
                            .lock()
                            .unwrap_or_else(|p| p.into_inner()) = observation;
                    }
                    if let Some(ext) = &self.insights {
                        ext.on_tail_appended(self, previous.total_lines)?;
                    }
                    let info = self.info();
                    return Ok(TextTailPollResponse {
                        kind,
                        total_lines: info.total_lines,
                        added_lines: info.total_lines.saturating_sub(previous.total_lines),
                        file_size: info.file_size,
                        filtered_total_lines: self.current_filtered_total(),
                        indexing_complete: info.indexing_complete,
                    });
                }
                kind = TailPollKind::Rotated;
            }
        }

        // Prepare the entire candidate before touching the active view. Equal
        // tail bytes do not prove that the preceding lines still match.
        let candidate = if new_stat.size_bytes < SMALL_FILE_THRESHOLD {
            let (reader, opened) = self
                .handle
                .open_seekable_reader_observed(&CancelToken::new())?;
            let mut bytes = Vec::with_capacity(new_stat.size_bytes as usize);
            reader
                .take(new_stat.size_bytes)
                .read_to_end(&mut bytes)
                .map_err(|e| AppError::internal(format!("tail read: {e}")))?;
            if bytes.len() as u64 != new_stat.size_bytes
                || (omniview_core::observation_is_live(&opened)
                    && opened.object_identity != current_identity)
            {
                return Err(AppError::resource_status_error("source_changed", true));
            }
            TextStorage::Small(SmallTextStorage::from_bytes(bytes, previous.encoding))
        } else {
            // Live large files have no append-only guarantee. Rebuild a bounded
            // initial index off to the side. Never scan the whole prefix here.
            let large = LargeTextStorage::open(
                Arc::clone(&self.handle),
                new_stat.size_bytes,
                previous.encoding,
            )?;
            if kind == TailPollKind::Appended {
                // These samples only classify the UI notification. All derived
                // data is rebuilt, including on a matching head and tail.
                let same_edges = if let Some(old) = self.large_storage() {
                    let start = prev_size.saturating_sub(64);
                    let tail = old.read_cached_tail(start, 64)?;
                    let head = old.read_cached_tail(0, 64)?;
                    head.as_deref() == Some(large.read_range(0, 64)?.as_slice())
                        && tail.as_deref() == Some(large.read_range(start, 64)?.as_slice())
                } else {
                    false
                };
                if same_edges && new_stat.size_bytes > prev_size {
                    large.advance_index_bounded(TAIL_ADVANCE_BYTES, None)?;
                } else {
                    kind = TailPollKind::Rotated;
                }
            }
            TextStorage::Large(Arc::new(large))
        };
        let observation = self.verified_tail_observation(new_stat, &current_identity)?;
        let incremental;
        let retained_lines = {
            let mut storage = self.storage.write().unwrap_or_else(|p| p.into_inner());
            incremental = match (&*storage, &candidate) {
                (TextStorage::Small(old), TextStorage::Small(new)) => {
                    kind == TailPollKind::Appended
                        && new_stat.size_bytes > prev_size
                        && new.raw_bytes().starts_with(old.raw_bytes())
                }
                _ => false,
            };
            if incremental {
                self.content_appended(prev_size);
            } else {
                if kind == TailPollKind::Appended && matches!(candidate, TextStorage::Small(_)) {
                    kind = TailPollKind::Rotated;
                }
                self.content_changed();
            }
            *storage = candidate;
            *self.last_stat.lock().unwrap_or_else(|p| p.into_inner()) = Some(new_stat);
            *self.last_identity.lock().unwrap_or_else(|p| p.into_inner()) = current_identity;
            *self
                .adopted_observation
                .lock()
                .unwrap_or_else(|p| p.into_inner()) = observation;
            if kind == TailPollKind::Appended {
                previous.total_lines
            } else {
                0
            }
        };
        if let Some(ext) = &self.insights {
            if incremental {
                ext.on_tail_appended(self, previous.total_lines)?;
            } else {
                ext.on_tail_reset(self)?;
            }
        }
        let info = self.info();
        Ok(TextTailPollResponse {
            kind,
            total_lines: info.total_lines,
            added_lines: info.total_lines.saturating_sub(retained_lines),
            file_size: info.file_size,
            filtered_total_lines: self.current_filtered_total(),
            indexing_complete: info.indexing_complete,
        })
    }

    fn unchanged_tail_response(&self) -> TextTailPollResponse {
        let info = self.info();
        TextTailPollResponse {
            kind: TailPollKind::Unchanged,
            total_lines: info.total_lines,
            added_lines: 0,
            file_size: info.file_size,
            filtered_total_lines: self.current_filtered_total(),
            indexing_complete: info.indexing_complete,
        }
    }

    fn current_filtered_total(&self) -> Option<u64> {
        self.insights
            .as_ref()
            .and_then(|ext| ext.current_filtered_total())
    }

    pub fn find_next_occurrence(
        &self,
        query: &str,
        from_line: u64,
        backward: bool,
        case_sensitive: bool,
    ) -> Result<Option<u64>, AppError> {
        self.find_next_occurrence_cancellable(
            query,
            from_line,
            backward,
            case_sensitive,
            &CancelToken::new(),
        )
    }

    pub fn find_next_occurrence_cancellable(
        &self,
        query: &str,
        from_line: u64,
        backward: bool,
        case_sensitive: bool,
        cancel: &CancelToken,
    ) -> Result<Option<u64>, AppError> {
        if let Some(large) = self.large_storage() {
            let (total_lines, complete, _) = large.snapshot_stats();
            let found = find_next_large_indexed(
                &large,
                query,
                from_line,
                backward,
                case_sensitive,
                cancel,
            )?;
            if let Some(target_line) = found {
                if !complete && target_line >= total_lines {
                    let _ = large
                        .advance_index_bounded(VIEWPORT_ADVANCE_BYTES, Some(target_line + 1))?;
                }
            }
            return Ok(found);
        }
        let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
        match &*storage {
            TextStorage::Small(small) => find_next_small(
                small.raw_bytes(),
                small.encoding(),
                query,
                from_line,
                backward,
                case_sensitive,
                cancel,
            ),
            TextStorage::Large(_) => unreachable!("large handled above"),
        }
    }
}

fn read_sample(
    handle: &dyn ResourceHandle,
    max_bytes: usize,
) -> Result<(Vec<u8>, ResourceObservation), AppError> {
    let (mut reader, observation) = handle.open_seekable_reader_observed(&CancelToken::new())?;
    let mut buf = vec![0u8; max_bytes];
    let mut total = 0usize;
    while total < max_bytes {
        let n = reader
            .read(&mut buf[total..])
            .map_err(|e| AppError::internal(format!("sample read: {e}")))?;
        if n == 0 {
            break;
        }
        total += n;
    }
    buf.truncate(total);
    Ok((buf, observation))
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ReadViewportArgs {
    pub start_line: u64,
    pub line_count: usize,
    #[serde(default)]
    pub col_start: usize,
    #[serde(default = "default_max_cols")]
    pub max_cols: usize,
}

impl ReadViewportArgs {
    pub const ACTION: &'static str = "text.read_viewport";
}

fn default_max_cols() -> usize {
    4096
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct SetEncodingArgs {
    pub encoding_name: String,
}

impl SetEncodingArgs {
    pub const ACTION: &'static str = "text.set_encoding";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct TextSearchArgs {
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub query: String,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub include_terms: Vec<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub exclude: String,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub exclude_terms: Vec<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub include_mode: FilterCombineMode,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub case_sensitive: bool,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub use_regex: bool,
}

impl TextSearchArgs {
    pub const ACTION: &'static str = "text.search";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ReadContextLinesArgs {
    pub center_line: u64,
    pub before: usize,
    pub after: usize,
    #[serde(default)]
    pub col_start: usize,
    #[serde(default = "default_max_cols")]
    pub max_cols: usize,
}

impl ReadContextLinesArgs {
    pub const ACTION: &'static str = "text.read_context_lines";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ReadLinesArgs {
    pub line_numbers: Vec<u64>,
    #[serde(default)]
    pub col_start: usize,
    #[serde(default = "default_max_cols")]
    pub max_cols: usize,
}

impl ReadLinesArgs {
    pub const ACTION: &'static str = "text.read_lines";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ReadFullLineArgs {
    pub line_number: u64,
    #[serde(default = "default_max_bytes")]
    pub max_bytes: usize,
    /// Optional raw file byte offset inside the line: when set, reads a bounded
    /// window centered around this byte so hits deep in multi-MB single lines
    /// can be revealed without loading the preceding megabytes.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub around_byte: Option<u64>,
    /// Optional exclusive raw file end byte of the target match for computing `highlight_range`.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub around_end_byte: Option<u64>,
}

impl ReadFullLineArgs {
    pub const ACTION: &'static str = "text.read_full_line";
}

fn default_max_bytes() -> usize {
    512 * 1024
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct FindNextArgs {
    pub query: String,
    pub from_line: u64,
    #[serde(default)]
    pub backward: bool,
    #[serde(default)]
    pub case_sensitive: bool,
}

impl FindNextArgs {
    pub const ACTION: &'static str = "text.find_next";
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct MdIndexArgs {
    #[serde(default)]
    pub target_chunk_bytes: Option<usize>,
}

impl MdIndexArgs {
    pub const ACTION: &'static str = "text.md_index";
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct MdRenderChunkArgs {
    pub block_start: usize,
    pub block_count: usize,
    pub render_epoch: u64,
}

impl MdRenderChunkArgs {
    pub const ACTION: &'static str = "text.md_render_chunk";
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct MdSearchArgs {
    pub query: String,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub use_regex: bool,
    pub render_epoch: u64,
}

impl MdSearchArgs {
    pub const ACTION: &'static str = "text.md_search";
}

struct SnapshotTextHandle {
    uri: omniview_core::ResourceUri,
    bytes: Arc<[u8]>,
}

impl ResourceHandle for SnapshotTextHandle {
    fn uri(&self) -> &omniview_core::ResourceUri {
        &self.uri
    }
    fn try_local_path(&self) -> Option<&std::path::Path> {
        None
    }
    fn size_bytes(&self) -> Option<u64> {
        Some(self.bytes.len() as u64)
    }
    fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
        Ok(Box::new(std::io::Cursor::new(Arc::clone(&self.bytes))))
    }
    fn open_seekable_reader(&self) -> Result<Box<dyn omniview_core::ReadSeek + Send>, AppError> {
        Ok(Box::new(std::io::Cursor::new(Arc::clone(&self.bytes))))
    }
}

impl TextSessionBridge for TextViewerSession {
    fn handle(&self) -> Arc<dyn ResourceHandle> {
        // Insights must not read the raw handle: after a replacement that
        // would mix new bytes into the old document's indexes. Large storage
        // reopens are baseline-verified; small storage serves its snapshot.
        let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
        match &*storage {
            TextStorage::Large(large) => large.verified_handle(),
            TextStorage::Small(small) => Arc::new(SnapshotTextHandle {
                uri: self.handle.uri().clone(),
                bytes: Arc::from(small.raw_bytes()),
            }),
        }
    }

    fn info(&self) -> TextDocumentInfo {
        TextViewerSession::info(self)
    }

    fn mime_or_ext(&self) -> &str {
        &self.mime_or_ext
    }

    fn with_small_bytes(&self, f: &mut dyn FnMut(&[u8], &str, u64)) -> bool {
        let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
        match &*storage {
            TextStorage::Small(small) => {
                f(small.raw_bytes(), small.encoding(), small.total_lines());
                true
            }
            TextStorage::Large(_) => false,
        }
    }

    fn ensure_total_lines(&self, max_needed: Option<u64>) -> Result<u64, AppError> {
        let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
        match &*storage {
            TextStorage::Small(small) => Ok(small.total_lines()),
            TextStorage::Large(large) => {
                let large = Arc::clone(large);
                drop(storage);
                let (total, complete, _) = large.snapshot_stats();
                if !complete && max_needed.is_none_or(|m| m >= total) {
                    // Bounded segment: callers must check `info().indexing_complete`
                    // instead of assuming the returned total is final.
                    let stop = max_needed.map(|m| m + 1);
                    Ok(large.advance_index_bounded(ENSURE_ADVANCE_BYTES, stop)?.0)
                } else {
                    Ok(total)
                }
            }
        }
    }

    fn ensure_total_lines_cancellable(
        &self,
        cancel: &CancelToken,
        budget_bytes: u64,
    ) -> Result<u64, AppError> {
        let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
        match &*storage {
            TextStorage::Small(small) => Ok(small.total_lines()),
            TextStorage::Large(large) => {
                let large = Arc::clone(large);
                drop(storage);
                Ok(large.advance_index(cancel, Some(budget_bytes), None)?.0)
            }
        }
    }

    fn line_start_offset(&self, line_number: u64) -> Result<u64, AppError> {
        let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
        match &*storage {
            TextStorage::Small(small) => {
                let slices = small.read_lines_by_numbers(&[line_number], 0, 16);
                Ok(slices.first().map(|s| s.byte_offset).unwrap_or(0))
            }
            TextStorage::Large(large) => large.line_start_offset(line_number),
        }
    }

    fn read_lines_by_numbers(
        &self,
        line_numbers: &[u64],
        col_start: usize,
        max_cols: usize,
    ) -> Result<Vec<TextLineSlice>, AppError> {
        if line_numbers.is_empty() {
            return Ok(Vec::new());
        }
        let clamped_cols = max_cols.clamp(16, 16_384);
        let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
        match &*storage {
            TextStorage::Small(small) => {
                Ok(small.read_lines_by_numbers(line_numbers, col_start, clamped_cols))
            }
            TextStorage::Large(large) => {
                let large = Arc::clone(large);
                drop(storage);
                let (total, complete, _) = large.snapshot_stats();
                if !complete && line_numbers.iter().any(|&n| n >= total) {
                    let stop = line_numbers.iter().max().map(|m| m + 1);
                    let _ = large.advance_index_bounded(ENSURE_ADVANCE_BYTES, stop)?;
                }
                large.read_lines_by_numbers(line_numbers, col_start, clamped_cols)
            }
        }
    }

    fn read_lines_at_offsets(
        &self,
        specs: &[(u64, u64)],
        col_start: usize,
        max_cols: usize,
    ) -> Result<Vec<TextLineSlice>, AppError> {
        if specs.is_empty() {
            return Ok(Vec::new());
        }
        let clamped_cols = max_cols.clamp(16, 16_384);
        let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
        match &*storage {
            TextStorage::Small(small) => {
                let nums: Vec<u64> = specs.iter().map(|&(ln, _)| ln).collect();
                Ok(small.read_lines_by_numbers(&nums, col_start, clamped_cols))
            }
            TextStorage::Large(large) => {
                large.read_lines_at_offsets(specs, col_start, clamped_cols)
            }
        }
    }

    fn read_viewport(
        &self,
        start_line: u64,
        line_count: usize,
        col_start: usize,
        max_cols: usize,
    ) -> Result<TextViewportResponse, AppError> {
        self.read_viewport_inner(start_line, line_count, col_start, max_cols, false)
    }
}

/// Reads at most `MAX_DIFF_BYTES + 1` bytes so truncation stays detectable
/// without pulling a large file into memory.
fn read_bounded_prefix(handle: &dyn ResourceHandle) -> Result<Vec<u8>, AppError> {
    let mut reader = handle.open_reader()?;
    let mut buf = Vec::new();
    reader
        .by_ref()
        .take((MAX_DIFF_BYTES + 1) as u64)
        .read_to_end(&mut buf)
        .map_err(|e| AppError::internal(format!("read diff source: {e}")))?;
    Ok(buf)
}

impl TextViewerSession {
    fn source_window_bytes(
        &self,
        window: &str,
        cancel: &CancelToken,
    ) -> Result<AssetPayload, AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::resource_status_error("cancelled", true));
        }
        let invalid = || AppError::invalid_uri("md-source");
        let mut parts = window.split('/');
        let size: u64 = parts
            .next()
            .and_then(|v| v.parse().ok())
            .ok_or_else(invalid)?;
        let start: u64 = parts
            .next()
            .and_then(|v| v.parse().ok())
            .ok_or_else(invalid)?;
        let len: usize = parts
            .next()
            .and_then(|v| v.parse().ok())
            .ok_or_else(invalid)?;
        if parts.next().is_some()
            || !(1..=256 * 1024).contains(&len)
            || start.checked_add(len as u64).is_none_or(|end| end > size)
        {
            return Err(invalid());
        }
        let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
        let rev = self.content_rev.load(Ordering::Acquire);
        let mut frame = Vec::with_capacity(8 + len);
        frame.extend_from_slice(&rev.to_le_bytes());
        match &*storage {
            TextStorage::Small(s) if s.byte_len() == size => {
                frame.extend_from_slice(&s.raw_bytes()[start as usize..start as usize + len]);
            }
            TextStorage::Large(s) if s.file_size() == size => {
                frame.extend_from_slice(&s.read_range(start, len)?);
            }
            _ => return Err(invalid()),
        }
        if frame.len() != 8 + len || self.content_rev.load(Ordering::Acquire) != rev {
            return Err(AppError::resource_status_error("source_changed", true));
        }
        if let Some(original) = &self.cr_original {
            // A sample classified as classic CR may contain LF or CRLF later.
            // Never guess which LF bytes the indexing adapter actually converted.
            use std::io::{Seek, SeekFrom};
            let (mut reader, observation) = original.open_seekable_reader_observed(cancel)?;
            let changed = || AppError::resource_status_error("source_changed", true);
            let same_identity = observation
                .object_identity
                .as_ref()
                .zip(
                    self.last_identity
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .as_ref(),
                )
                .is_none_or(|(a, b)| a == b);
            let mtime = self
                .last_stat
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .as_ref()
                .and_then(|s| s.modified_unix_nanos);
            if observation.size_bytes.is_some_and(|n| n != size)
                || !same_identity
                || observation
                    .modified_unix_nanos
                    .zip(mtime)
                    .is_some_and(|(a, b)| a != b)
            {
                return Err(changed());
            }
            let mut raw = vec![0; len];
            reader
                .seek(SeekFrom::Start(start))
                .and_then(|_| reader.read_exact(&mut raw))
                .map_err(|_| changed())?;
            if raw
                .iter()
                .zip(&frame[8..])
                .any(|(&a, &b)| a != b && (a, b) != (b'\r', b'\n'))
            {
                return Err(changed());
            }
            frame[8..].copy_from_slice(&raw);
        }
        Ok(AssetPayload::from_vec(frame, "application/octet-stream"))
    }
}

impl AssetProvider for TextViewerSession {
    fn read_asset(
        &self,
        sub_path: &str,
        query: Option<&str>,
        ctx: &InvokeContext<'_>,
    ) -> Result<AssetPayload, AppError> {
        let trimmed = sub_path.trim_start_matches('/');
        if let Some(window) = trimmed.strip_prefix("md-source/") {
            return self.source_window_bytes(window, &ctx.cancel);
        }
        if let Some(id) = trimmed.strip_prefix("diff-window/") {
            let diff = self.diff.lock().unwrap_or_else(|p| p.into_inner());
            return diff
                .as_ref()
                .and_then(|d| d.asset(id))
                .map(|v| AssetPayload::from_arc(v, "application/json"))
                .ok_or_else(|| AppError::internal("diff_window_expired"));
        }
        if let Some(id) = trimmed.strip_prefix("csv-window/") {
            let csv = self.csv.lock().unwrap_or_else(|p| p.into_inner());
            return csv
                .as_ref()
                .and_then(|c| c.asset(self.content_rev.load(Ordering::Acquire), id))
                .map(|v| AssetPayload::from_arc(v, "application/json"))
                .ok_or_else(|| AppError::internal("csv_window_expired"));
        }
        if trimmed == MARKDOWN_HTML_ASSET {
            if !self.is_markdown {
                return Err(AppError::unsupported_format());
            }
            // Large rendered HTML travels as raw bytes, never through JSON IPC.
            let html = self.markdown_html(&ctx.cancel)?;
            return Ok(AssetPayload::from_arc(html, "text/html; charset=utf-8"));
        }
        let rel_path = trimmed
            .strip_prefix("md-img/")
            .ok_or_else(|| AppError::invalid_uri(sub_path))?;
        let clean_rel = rel_path.split(['?', '#']).next().unwrap_or(rel_path).trim();
        let ext = clean_rel
            .rsplit('.')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        let mime: &'static str = match ext.as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "svg" => "image/svg+xml",
            "bmp" => "image/bmp",
            "ico" => "image/x-icon",
            "avif" => "image/avif",
            _ => return Err(AppError::invalid_uri(rel_path)),
        };

        let vfs = self
            .vfs
            .as_ref()
            .ok_or_else(|| AppError::file_not_found(clean_rel))?;
        // Parent folders travel as `?up=N`: URL parsers drop `..` segments from the path.
        let levels = markdown_image_parent_levels(query)?;
        let img_uri = ctx
            .doc_uri
            .resolve_relative_in_ancestor(levels, clean_rel)?;
        // Boundary: the canonical image path must stay inside the ancestor
        // directory the relative reference was resolved against, so a
        // symlink/junction inside the document folder cannot escape it.
        let base_dir_uri = ctx.doc_uri.resolve_relative_in_ancestor(levels, ".")?;
        let handle = vfs.open_read_within(&base_dir_uri, &img_uri)?;
        let mut reader = handle.open_reader()?;
        const MAX_MD_IMAGE_BYTES: usize = 16 * 1024 * 1024;
        let mut buf = Vec::new();
        let mut limited = std::io::Read::take(&mut reader, (MAX_MD_IMAGE_BYTES + 1) as u64);
        std::io::Read::read_to_end(&mut limited, &mut buf)
            .map_err(|e| AppError::internal(format!("read md image: {e}")))?;
        if buf.len() > MAX_MD_IMAGE_BYTES {
            return Err(AppError::internal("markdown image exceeds 16 MiB cap"));
        }
        Ok(AssetPayload::from_vec(buf, mime))
    }
}

/// Parent folders above the document folder for a Markdown image (`up=N`, decimal, at most
/// [`MAX_IMAGE_PARENT_LEVELS`]); 0 without the parameter.
fn markdown_image_parent_levels(query: Option<&str>) -> Result<usize, AppError> {
    let Some(query) = query else {
        return Ok(0);
    };
    let Some(value) = query.split('&').find_map(|pair| pair.strip_prefix("up=")) else {
        return Ok(0);
    };
    let digits_only =
        !value.is_empty() && value.len() <= 3 && value.bytes().all(|b| b.is_ascii_digit());
    match value.parse::<usize>() {
        Ok(levels) if digits_only && levels <= MAX_IMAGE_PARENT_LEVELS => Ok(levels),
        _ => Err(AppError::invalid_uri(query)),
    }
}

impl DocumentSession for TextViewerSession {
    fn viewer_kind(&self) -> &'static str {
        "text"
    }

    fn take_adopted_observation(&self) -> Option<ResourceObservation> {
        self.adopted_observation
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take()
    }

    fn capabilities(&self) -> DocumentCapabilities {
        DocumentCapabilities {
            read: true,
            search: true,
            outline: false,
            text_extract: true,
            edit: false,
            export: false,
        }
    }

    fn metadata(&self) -> Result<DocumentMetadata, AppError> {
        let title = self
            .handle
            .uri()
            .as_str()
            .rsplit('/')
            .next()
            .unwrap_or("text")
            .to_string();
        let info = self.info();
        Ok(DocumentMetadata {
            title,
            mime_or_ext: self.mime_or_ext.clone(),
            size_bytes: Some(info.file_size),
        })
    }

    fn outline(&self) -> Result<Vec<OutlineNode>, AppError> {
        Ok(Vec::new())
    }

    fn extract_text_stream(
        &self,
        sink: &mut dyn FnMut(TextChunk) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        let mut cursor = 0u64;
        loop {
            let page = self.read_viewport_inner(cursor, MAX_VIEWPORT_LINES, 0, 8192, false)?;
            if page.lines.is_empty() {
                if !page.indexing_complete {
                    // Extraction is inherently whole-file: keep advancing bounded
                    // index segments (progress commits per chunk) until EOF.
                    if let Some(large) = self.large_storage() {
                        let (_, complete) =
                            large.advance_index_bounded(ENSURE_ADVANCE_BYTES, None)?;
                        if !complete || cursor < self.info().total_lines {
                            continue;
                        }
                    }
                }
                break;
            }
            let first_offset = page.lines[0].byte_offset;
            let chunk_text = page
                .lines
                .iter()
                .map(|line| line.text.as_str())
                .collect::<Vec<_>>()
                .join("\n");
            let read_count = page.lines.len() as u64;
            sink(TextChunk {
                text: chunk_text,
                byte_offset: first_offset,
            })?;
            cursor = cursor.saturating_add(read_count);
            if page.indexing_complete && cursor >= page.total_lines {
                break;
            }
        }
        Ok(())
    }

    fn on_opened(self: Arc<Self>, doc_id: u64, cancel: CancelToken, sink: Arc<dyn EventSink>) {
        self.schedule_background_index(doc_id, sink, Some(cancel));
    }

    fn invoke(
        self: Arc<Self>,
        action: &str,
        payload: serde_json::Value,
        ctx: &InvokeContext<'_>,
    ) -> Result<serde_json::Value, AppError> {
        let to_json = |val: Result<serde_json::Value, serde_json::Error>| {
            val.map_err(|e| AppError::internal(format!("serialize text response: {e}")))
        };
        match action {
            GET_INFO_ACTION => to_json(serde_json::to_value(self.info())),
            CsvWindowArgs::ACTION => {
                let args = serde_json::from_value(payload)
                    .map_err(|_| AppError::internal("csv_window_args"))?;
                to_json(serde_json::to_value(self.csv_window(args, ctx)?))
            }
            DiffWindowArgs::ACTION => {
                let args = serde_json::from_value(payload)
                    .map_err(|_| AppError::internal("diff_window_args"))?;
                to_json(serde_json::to_value(self.diff_window(args, ctx)?))
            }
            ReadViewportArgs::ACTION => {
                let args: ReadViewportArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid text.read_viewport: {e}")))?;
                to_json(serde_json::to_value(self.read_viewport_args(args)?))
            }
            SetEncodingArgs::ACTION => {
                let args: SetEncodingArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid text.set_encoding: {e}")))?;
                let info = self.set_encoding_args(args)?;
                Arc::clone(&self).schedule_background_index(
                    ctx.doc_id,
                    Arc::clone(&ctx.sink),
                    None,
                );
                to_json(serde_json::to_value(info))
            }
            TextSearchArgs::ACTION => {
                let args: TextSearchArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid text.search: {e}")))?;
                self.search_args(args, ctx)?;
                Ok(serde_json::Value::Null)
            }
            ReadContextLinesArgs::ACTION => {
                let args: ReadContextLinesArgs = serde_json::from_value(payload).map_err(|e| {
                    AppError::internal(format!("invalid text.read_context_lines: {e}"))
                })?;
                to_json(serde_json::to_value(self.read_context_lines_args(args)?))
            }
            ReadLinesArgs::ACTION => {
                let args: ReadLinesArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid text.read_lines: {e}")))?;
                to_json(serde_json::to_value(self.read_lines_args(args)?))
            }
            ReadFullLineArgs::ACTION => {
                let args: ReadFullLineArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid text.read_full_line: {e}")))?;
                to_json(serde_json::to_value(
                    self.read_full_line_args_cancellable(args, &ctx.cancel)?,
                ))
            }
            POLL_TAIL_ACTION => {
                let resp = self.poll_tail()?;
                if !resp.indexing_complete {
                    Arc::clone(&self).schedule_background_index(
                        ctx.doc_id,
                        Arc::clone(&ctx.sink),
                        None,
                    );
                }
                to_json(serde_json::to_value(resp))
            }
            FindNextArgs::ACTION => {
                let args: FindNextArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid text.find_next: {e}")))?;
                to_json(serde_json::to_value(
                    self.find_next_args_cancellable(args, &ctx.cancel)?,
                ))
            }
            MdIndexArgs::ACTION => {
                let args: MdIndexArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid text.md_index: {e}")))?;
                to_json(serde_json::to_value(self.md_index_args(args, ctx)?))
            }
            MdRenderChunkArgs::ACTION => {
                let args: MdRenderChunkArgs = serde_json::from_value(payload).map_err(|e| {
                    AppError::internal(format!("invalid text.md_render_chunk: {e}"))
                })?;
                to_json(serde_json::to_value(self.md_render_chunk_args(args, ctx)?))
            }
            MdSearchArgs::ACTION => {
                let args: MdSearchArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid text.md_search: {e}")))?;
                to_json(serde_json::to_value(self.md_search_args(args, ctx)?))
            }
            _ => {
                if let Some(ext) = self.insights.as_ref().map(Arc::clone) {
                    return ext.invoke(self as Arc<dyn TextSessionBridge>, action, payload, ctx);
                }
                Err(AppError::unsupported_action("text", action))
            }
        }
    }

    fn as_asset_provider(&self) -> Option<&dyn AssetProvider> {
        Some(self)
    }

    fn hydrate_bookmark_previews(
        &self,
        anchors: &[AnchorCoordinate],
    ) -> Result<Vec<BookmarkPreview>, AppError> {
        let mut out = vec![BookmarkPreview::default(); anchors.len()];
        let mut text_indices = Vec::new();
        let mut pairs = Vec::new();
        for (idx, anchor) in anchors.iter().enumerate() {
            if let AnchorCoordinate::TextByteRange {
                start_byte,
                line_hint,
                ..
            } = anchor
            {
                text_indices.push(idx);
                pairs.push((line_hint.unwrap_or(0), *start_byte));
            }
        }
        if pairs.is_empty() {
            return Ok(out);
        }
        let hydrated = self.read_lines_at_anchors(&pairs, 120)?;
        for (slot, slice_opt) in hydrated.into_iter().enumerate() {
            let item = &mut out[text_indices[slot]];
            match slice_opt {
                Some(slice) => {
                    let clipped: String = slice.text.chars().take(120).collect();
                    item.preview = Some(clipped);
                    item.stale = false;
                }
                None => {
                    item.preview = None;
                    item.stale = true;
                }
            }
        }
        Ok(out)
    }

    fn trim_memory(&self) {
        *self.csv.lock().unwrap_or_else(|p| p.into_inner()) = None;
        *self.diff.lock().unwrap_or_else(|p| p.into_inner()) = None;
        *self.markdown_html.lock().unwrap_or_else(|p| p.into_inner()) = None;
        *self
            .md_chunk_index
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = None;
        let storage = self.storage.read().unwrap_or_else(|p| p.into_inner());
        if let TextStorage::Large(large) = &*storage {
            large.trim_caches();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_core::{EngineEvent, ReadSeek, ResourceUri};
    use std::fs;
    use std::io::{Cursor, Write};
    use std::path::Path;
    use std::sync::Mutex;

    #[test]
    fn snapshot_readers_share_bytes_and_keep_independent_positions() {
        let snapshot = SnapshotTextHandle {
            uri: ResourceUri::parse("file:///snapshot.log").unwrap(),
            bytes: Arc::from(&b"abc"[..]),
        };
        let mut reader = snapshot.open_reader().unwrap();
        let mut seekable = snapshot.open_seekable_reader().unwrap();
        assert_eq!(Arc::strong_count(&snapshot.bytes), 3);
        let mut byte = [0u8];
        seekable.seek(std::io::SeekFrom::Start(2)).unwrap();
        seekable.read_exact(&mut byte).unwrap();
        assert_eq!(byte, [b'c']);
        reader.read_exact(&mut byte).unwrap();
        assert_eq!(byte, [b'a']);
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

    /// Dynamic file handle with live guarded observations (identity from
    /// inode where available), mirroring the engine's observed local file.
    struct GuardedFileHandle {
        uri: ResourceUri,
        path: std::path::PathBuf,
    }

    impl GuardedFileHandle {
        fn observation(&self) -> Result<omniview_core::ResourceObservation, AppError> {
            let meta = fs::metadata(&self.path).map_err(|e| AppError::internal(e.to_string()))?;
            #[cfg(unix)]
            let key = {
                use std::os::unix::fs::MetadataExt;
                meta.ino().to_le_bytes().to_vec()
            };
            #[cfg(not(unix))]
            let key = meta
                .created()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos().to_le_bytes().to_vec())
                .unwrap_or_default();
            Ok(omniview_core::ResourceObservation {
                scope: omniview_core::ObservationScope::OpenedObject,
                availability: omniview_core::ResourceAvailability::Available,
                read_access: omniview_core::ResourceAvailability::Available,
                size_bytes: Some(meta.len()),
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
                object_identity: Some(omniview_core::ObjectIdentity {
                    scope: "test-inode".into(),
                    key,
                }),
                source_revision: None,
                capabilities: omniview_core::ResourceStatusCapabilities {
                    live_stat: true,
                    immutable_snapshot: false,
                    bounded_sampling: true,
                    object_identity: true,
                    source_revision: false,
                },
            })
        }
    }

    impl ResourceHandle for GuardedFileHandle {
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
            Ok(Box::new(
                fs::File::open(&self.path).map_err(|e| AppError::internal(e.to_string()))?,
            ))
        }
        fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
            Ok(Box::new(
                fs::File::open(&self.path).map_err(|e| AppError::internal(e.to_string()))?,
            ))
        }
        fn live_stat(&self) -> Result<Option<LiveResourceStat>, AppError> {
            let obs = self.observation()?;
            Ok(Some(LiveResourceStat {
                size_bytes: obs.size_bytes.unwrap_or_default(),
                modified_unix_nanos: obs.modified_unix_nanos,
                created_unix_nanos: obs.created_unix_nanos,
            }))
        }
        fn observe_status(
            &self,
            _cancel: &CancelToken,
        ) -> Result<omniview_core::ResourceObservation, AppError> {
            self.observation()
        }
    }

    struct SinkCollector(Mutex<Vec<EngineEvent>>);
    impl EventSink for SinkCollector {
        fn emit(&self, event: EngineEvent) {
            self.0.lock().unwrap().push(event);
        }
    }

    fn log_session(data: Vec<u8>, ext: &str) -> Result<TextViewerSession, AppError> {
        TextViewerSession::open(
            Arc::new(MemHandle {
                uri: ResourceUri::parse(&format!("file:///history.log.{ext}")).unwrap(),
                data: Arc::new(data),
            }),
            ext,
        )
    }

    fn gzip_bytes(bytes: &[u8]) -> Vec<u8> {
        use std::io::Write;
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(bytes).unwrap();
        encoder.finish().unwrap()
    }

    #[test]
    fn history_cr_and_gzip_match_plain_log_search_and_offsets() {
        for size in [
            BLOCK,
            SMALL_FILE_THRESHOLD as usize - 1,
            SMALL_FILE_THRESHOLD as usize,
            SMALL_FILE_THRESHOLD as usize + 1,
        ] {
            let mut raw = b"head\r".to_vec();
            let tail = "\r中文 needle\rfinal".as_bytes();
            raw.resize(size - tail.len(), b'x');
            raw.extend(tail);
            let mut gzip = gzip_bytes(&raw[..BLOCK - 1]);
            gzip.extend(gzip_bytes(&raw[BLOCK - 1..]));
            for session in [
                log_session(raw, "log").unwrap(),
                log_session(gzip, "gz").unwrap(),
            ] {
                let cancel = CancelToken::new();
                session.complete_background_index(&cancel).unwrap();
                let info = session.info();
                assert_eq!(
                    (info.total_lines, info.file_size, info.line_ending),
                    (4, size as u64, TextLineEnding::Cr)
                );
                let lines = session.read_context_lines(2, 1, 1, 0, 100).unwrap();
                assert_eq!(lines[1].byte_offset, (size - tail.len() + 1) as u64);
                assert_eq!(lines[1].text, "中文 needle");
                assert_eq!(lines[2].text, "final");
                assert_eq!(
                    session
                        .find_next_occurrence("final", 0, false, true)
                        .unwrap(),
                    Some(3)
                );
                let hits = session
                    .search(
                        "needle",
                        "",
                        true,
                        false,
                        1,
                        1,
                        &cancel,
                        &SinkCollector(Mutex::default()),
                    )
                    .unwrap();
                assert_eq!(hits.total_hits, 1);
            }
        }
    }

    #[test]
    fn history_utf16_cr_and_progress_carriage_returns() {
        for big in [false, true] {
            let raw = "\u{feff}甲\r乙\r末"
                .encode_utf16()
                .flat_map(|c| {
                    if big {
                        c.to_be_bytes()
                    } else {
                        c.to_le_bytes()
                    }
                })
                .collect::<Vec<_>>();
            let session = log_session(gzip_bytes(&raw), "gz").unwrap();
            assert_eq!(session.info().gzip, Some(GzipStatus::Complete));
            let lines = session.read_viewport(0, 5, 0, 80).unwrap().lines;
            assert_eq!(lines.len(), 3);
            assert_eq!((lines[1].text.as_str(), lines[1].byte_offset), ("乙", 6));
        }
        let session = log_session(b"1%\r2%\r\nend".to_vec(), "log").unwrap();
        assert_eq!(session.info().line_ending, TextLineEnding::Crlf);
        assert_eq!(session.info().total_lines, 2);
    }

    #[test]
    #[ignore = "manual benchmark; run tests/bench/history_log_bench.py"]
    fn bench_history_log() {
        use std::time::Instant;
        let path = std::path::PathBuf::from(std::env::var_os("OV_HISTORY_LOG").unwrap());
        let ext = path.extension().unwrap().to_str().unwrap().to_owned();
        let uri = ResourceUri::parse(&format!("file:///history.log.{ext}")).unwrap();
        let source: Arc<dyn ResourceHandle> = Arc::new(DynamicFileHandle { uri, path });
        let ms = |t: Instant| t.elapsed().as_secs_f64() * 1000.0;
        let start = Instant::now();
        let session = TextViewerSession::open(source.clone(), &ext).unwrap();
        let open = ms(start);
        assert_eq!(
            session.read_viewport(0, 60, 0, 300).unwrap().lines.len(),
            60
        );
        let first = ms(start);
        let jump = || {
            let start = Instant::now();
            let rows = session.read_context_lines(499_999, 1, 1, 0, 300).unwrap();
            assert!(rows
                .iter()
                .any(|line| line.line_number == 499_999 && line.text.contains("needle")));
            ms(start)
        };
        let start = Instant::now();
        session
            .complete_background_index(&CancelToken::new())
            .unwrap();
        jump();
        let deep = ms(start);
        let repeated = jump();
        assert_eq!(
            session
                .find_next_occurrence("needle", 0, false, true)
                .unwrap(),
            Some(499_999)
        );
        drop(session);
        let inflate = if ext == "gz" {
            let start = Instant::now();
            let (_data, status) = source::expand(source.as_ref()).unwrap();
            assert_eq!(status, GzipStatus::Complete);
            ms(start)
        } else {
            0.0
        };
        println!(
            "OV_HISTORY_JSON={}",
            serde_json::json!({"open_ms":open,"first_ms":first,"index_and_jump_ms":deep,"repeat_ms":repeated,"inflate_separate_ms":inflate})
        );
    }

    #[test]
    fn history_invalid_streams_never_claim_a_complete_search() {
        for invalid in [b"plain".to_vec(), gzip_bytes(b"\x00\x01"), gzip_bytes(b"")] {
            assert!(log_session(invalid, "gz").is_err());
        }
        for status in [GzipStatus::Truncated, GzipStatus::Invalid] {
            let mut bytes = gzip_bytes(b"one\ntwo");
            if status == GzipStatus::Truncated {
                bytes.pop();
            } else {
                *bytes.last_mut().unwrap() ^= 1;
            }
            let session = log_session(bytes, "gz").unwrap();
            assert_eq!(session.info().gzip, Some(status));
            assert_eq!(session.poll_tail().unwrap().kind, TailPollKind::Unchanged);
            let found = session
                .search(
                    "two",
                    "",
                    true,
                    false,
                    1,
                    2,
                    &CancelToken::new(),
                    &SinkCollector(Mutex::default()),
                )
                .unwrap();
            assert_eq!((found.total_hits, found.partial), (1, true));
        }
    }

    #[test]
    fn gb_reveal_is_identical_on_either_side_of_the_storage_threshold() {
        let enc = encoding_rs::GB18030;
        let before = format!("{}a{}", "中文𠮷".repeat(12000), "中文".repeat(100));
        let marker = "𠮷42";
        let text = format!("{before}{marker}{}", "尾部".repeat(20000));
        let source = enc.encode(&text).0.into_owned();
        let at = enc.encode(&before).0.len() as u64;
        let hit_end = at + enc.encode(marker).0.len() as u64;
        let mut expected = None;
        for size in [
            SMALL_FILE_THRESHOLD - 1,
            SMALL_FILE_THRESHOLD,
            SMALL_FILE_THRESHOLD + 1,
        ] {
            let mut bytes = source.clone();
            bytes.extend_from_slice(b"\r\n");
            bytes.resize(size as usize, b'X');
            let session = TextViewerSession::open(
                Arc::new(MemHandle {
                    uri: ResourceUri::parse("file:///threshold.txt").unwrap(),
                    data: Arc::new(bytes),
                }),
                "txt",
            )
            .unwrap();
            session.set_encoding("GB18030").unwrap();
            assert_eq!(
                session.large_storage().is_some(),
                size >= SMALL_FILE_THRESHOLD
            );
            let slice = session
                .read_line_around_byte(0, 4097, at, Some(hit_end))
                .unwrap()
                .unwrap();
            let prefix = enc
                .decode_without_bom_handling(&source[..slice.byte_offset as usize])
                .0;
            assert!(text[prefix.len()..].starts_with(&slice.text));
            let [s, e] = slice.highlight_range.unwrap();
            assert_eq!(
                String::from_utf16(&slice.text.encode_utf16().collect::<Vec<_>>()[s..e]).unwrap(),
                marker
            );
            let result = (slice.byte_offset, slice.text, slice.highlight_range);
            assert_eq!(&result, expected.get_or_insert_with(|| result.clone()));
        }
    }

    #[test]
    fn detects_and_decodes_cjk_and_utf16le_encodings() {
        let uri = ResourceUri::parse("file:///D:/sample.txt").unwrap();

        let (gb_bytes, _, _) = encoding_rs::GB18030.encode("简体中文编码探测测试\n第二行");
        let s_gb = TextViewerSession::open(
            Arc::new(MemHandle {
                uri: uri.clone(),
                data: Arc::new(gb_bytes.into_owned()),
            }),
            "txt",
        )
        .unwrap();
        assert_eq!(s_gb.info().encoding, "GB18030");
        let vp = s_gb.read_viewport(0, 10, 0, 120).unwrap();
        assert_eq!(vp.lines[0].text, "简体中文编码探测测试");
        assert_eq!(vp.lines[1].text, "第二行");

        let (sjis_bytes, _, _) = encoding_rs::SHIFT_JIS.encode("日本語テスト\n二行目");
        let s_sjis = TextViewerSession::open(
            Arc::new(MemHandle {
                uri: uri.clone(),
                data: Arc::new(sjis_bytes.into_owned()),
            }),
            "txt",
        )
        .unwrap();
        assert_eq!(s_sjis.info().encoding, "Shift_JIS");
        assert_eq!(
            s_sjis.read_viewport(0, 5, 0, 120).unwrap().lines[0].text,
            "日本語テスト"
        );

        let mut u16_bytes = vec![0xFFu8, 0xFE];
        for unit in "Hello\n中文".encode_utf16() {
            u16_bytes.extend_from_slice(&unit.to_le_bytes());
        }
        let s_u16 = TextViewerSession::open(
            Arc::new(MemHandle {
                uri,
                data: Arc::new(u16_bytes),
            }),
            "txt",
        )
        .unwrap();
        assert_eq!(s_u16.info().encoding, "UTF-16LE");
        let vp16 = s_u16.read_viewport(0, 5, 0, 120).unwrap();
        assert_eq!(vp16.lines[0].text, "Hello");
        assert_eq!(vp16.lines[1].text, "中文");
    }

    #[test]
    fn guards_against_huge_single_line_and_supports_streaming_search() {
        let uri = ResourceUri::parse("file:///D:/huge_single.json").unwrap();
        let mut big = vec![b'['];
        big.extend(std::iter::repeat_n(b'x', 5 * 1024 * 1024));
        big.push(b']');
        let session = TextViewerSession::open(
            Arc::new(MemHandle {
                uri,
                data: Arc::new(big),
            }),
            "json",
        )
        .unwrap();
        let vp = session.read_viewport(0, 5, 0, 128).unwrap();
        assert_eq!(vp.lines.len(), 1);
        assert!(vp.lines[0].truncated);
        assert_eq!(vp.lines[0].text.chars().count(), 128);

        let small_uri = ResourceUri::parse("file:///D:/notes.md").unwrap();
        let small = TextViewerSession::open(
            Arc::new(MemHandle {
                uri: small_uri,
                data: Arc::new(b"alpha\nbeta alpha\ngamma".to_vec()),
            }),
            "md",
        )
        .unwrap();
        let sink = SinkCollector(Mutex::new(Vec::new()));
        let cancel = CancelToken::new();
        let hits = small
            .search("alpha", "", false, false, 1, 99, &cancel, &sink)
            .unwrap();
        assert_eq!(hits.total_hits, 2);
        assert!(!hits.truncated && !hits.cancelled);

        let cancelled = CancelToken::new();
        cancelled.cancel();
        let zero_hits = small
            .search("alpha", "", false, false, 1, 100, &cancelled, &sink)
            .unwrap();
        assert_eq!(zero_hits.total_hits, 0);
        assert!(zero_hits.cancelled);
    }

    #[test]
    fn small_file_releases_handle_for_external_write() {
        let dir = std::env::temp_dir().join("omniview_text_zerolock_test");
        let _ = fs::create_dir_all(&dir);
        let p = dir.join("small.txt");
        fs::write(&p, b"initial line\n").unwrap();
        let bytes = fs::read(&p).unwrap();
        let uri = ResourceUri::parse("file:///D:/small.txt").unwrap();
        let _session = TextViewerSession::open(
            Arc::new(MemHandle {
                uri,
                data: Arc::new(bytes),
            }),
            "txt",
        )
        .unwrap();
        fs::write(&p, b"overwritten externally\n").unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn supports_all_31_global_encodings_and_preserves_explicit_selection() {
        assert_eq!(SUPPORTED_ENCODINGS.len(), 31);
        let mut unique = std::collections::HashSet::new();
        for &name in SUPPORTED_ENCODINGS {
            assert!(unique.insert(name), "duplicate encoding: {name}");
            assert!(
                normalize_encoding_name(name).is_some(),
                "encoding_rs rejected {name}"
            );
        }

        let uri = ResourceUri::parse("file:///D:/global.txt").unwrap();
        let cases: &[(&str, &'static encoding_rs::Encoding, &str)] = &[
            ("Big5", encoding_rs::BIG5, "繁體中文測試"),
            ("EUC-JP", encoding_rs::EUC_JP, "日本語EUCテスト"),
            ("windows-1251", encoding_rs::WINDOWS_1251, "Привет мир"),
            ("windows-1256", encoding_rs::WINDOWS_1256, "مرحبا بالعالم"),
            ("windows-874", encoding_rs::WINDOWS_874, "สวัสดีชาวโลก"),
            (
                "windows-1258",
                encoding_rs::WINDOWS_1258,
                "Xin chào Vi\u{00ea}\u{0323}t Nam",
            ),
            (
                "windows-1252",
                encoding_rs::WINDOWS_1252,
                "Café naïve résumé",
            ),
        ];

        for &(label, enc, text) in cases {
            let (raw, _, _) = enc.encode(text);
            let session = TextViewerSession::open(
                Arc::new(MemHandle {
                    uri: uri.clone(),
                    data: Arc::new(raw.into_owned()),
                }),
                "txt",
            )
            .unwrap();
            let updated = session.set_encoding(label).unwrap();
            assert_eq!(updated.encoding, label);
            assert!(updated.supported_encodings.contains(&label.to_string()));
            let vp = session.read_viewport(0, 5, 0, 120).unwrap();
            assert_eq!(vp.lines[0].text, text, "failed decoding {label}");
        }

        let (gbk_bytes, _, _) = encoding_rs::GBK.encode("简体中文");
        let gbk_session = TextViewerSession::open(
            Arc::new(MemHandle {
                uri,
                data: Arc::new(gbk_bytes.into_owned()),
            }),
            "txt",
        )
        .unwrap();
        let initial_detected = gbk_session.info().detected_encoding;
        let updated = gbk_session.set_encoding("GBK").unwrap();
        assert_eq!(updated.encoding, "GBK");
        assert_eq!(updated.detected_encoding, initial_detected);
        assert_eq!(
            gbk_session.read_viewport(0, 5, 0, 120).unwrap().lines[0].text,
            "简体中文"
        );
        let restored = gbk_session
            .set_encoding(&updated.detected_encoding)
            .unwrap();
        assert_eq!(restored.encoding, initial_detected);
    }

    #[test]
    fn finds_next_and_previous_occurrences_with_wrap_around() {
        let content = concat!(
            "2026-12-04T10:00:00Z INFO trace=alpha\n",
            "2026-12-04T10:00:01Z INFO idle\n",
            "2026-12-04T10:00:02Z ERROR trace=alpha\n",
            "2026-12-04T10:00:03Z INFO trace=alpha\n",
        );
        let handle = Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/logs/jump.log").unwrap(),
            data: Arc::new(content.as_bytes().to_vec()),
        });
        let session = TextViewerSession::open(handle, "log").unwrap();

        assert_eq!(
            session
                .find_next_occurrence("alpha", 0, false, false)
                .unwrap(),
            Some(2)
        );
        assert_eq!(
            session
                .find_next_occurrence("alpha", 3, false, false)
                .unwrap(),
            Some(0)
        );
        assert_eq!(
            session
                .find_next_occurrence("alpha", 2, true, false)
                .unwrap(),
            Some(0)
        );
        assert_eq!(
            session
                .find_next_occurrence("alpha", 0, true, false)
                .unwrap(),
            Some(3)
        );
        assert_eq!(
            session
                .find_next_occurrence("missing", 0, false, false)
                .unwrap(),
            None
        );
    }

    #[test]
    fn reads_lines_at_anchors_and_detects_out_of_range_lines() {
        let dir = std::env::temp_dir().join(format!(
            "omniview_anchor_read_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("sample.log");
        let content = b"2026-12-05T01:00:00Z INFO startup ok\n2026-12-05T01:00:05Z ERROR timeout\n";
        fs::write(&path, content).unwrap();

        let uri = ResourceUri::parse(&format!(
            "file:///{}",
            path.to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches('/')
        ))
        .unwrap();
        let handle = Arc::new(DynamicFileHandle { uri, path });
        let session = TextViewerSession::open(handle, "log").expect("session");

        let line1_offset = "2026-12-05T01:00:00Z INFO startup ok\n".len() as u64;
        let slices = session
            .read_lines_at_anchors(&[(0, 0), (1, line1_offset), (99, 9999)], 120)
            .expect("read anchors");
        assert_eq!(slices.len(), 3);
        assert_eq!(
            slices[0].as_ref().map(|s| s.text.as_str()),
            Some("2026-12-05T01:00:00Z INFO startup ok")
        );
        assert_eq!(
            slices[1].as_ref().map(|s| s.text.as_str()),
            Some("2026-12-05T01:00:05Z ERROR timeout")
        );
        assert!(slices[2].is_none());

        drop(session);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn poll_detects_same_size_rewrites_in_the_middle() {
        let dir = std::env::temp_dir().join(format!(
            "omniview_same_size_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("notes.md");
        let tail = "\n".to_string() + &"unchanged tail line\n".repeat(8);
        fs::write(&path, format!("# Notes\n\nteh typo{tail}")).unwrap();

        let uri = ResourceUri::parse(&format!(
            "file:///{}",
            path.to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches('/')
        ))
        .unwrap();
        let session = TextViewerSession::open(
            Arc::new(DynamicFileHandle {
                uri,
                path: path.clone(),
            }),
            "md",
        )
        .expect("session");
        let before = session.markdown_html(&CancelToken::new()).expect("render");
        assert_eq!(session.poll_tail().unwrap().kind, TailPollKind::Unchanged);

        // Same length, same last 64 bytes, newer mtime: only the middle differs.
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(&path, format!("# Notes\n\nthe typo{tail}")).unwrap();
        let file = fs::File::options().write(true).open(&path).unwrap();
        file.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(2))
            .unwrap();
        drop(file);

        assert_eq!(session.poll_tail().unwrap().kind, TailPollKind::Rotated);
        let after = session
            .markdown_html(&CancelToken::new())
            .expect("re-render");
        let after = String::from_utf8(after.to_vec()).unwrap();
        assert!(after.contains("the typo"), "{after}");
        assert_ne!(&*before, after.as_bytes());
        assert_eq!(session.poll_tail().unwrap().kind, TailPollKind::Unchanged);

        // Growth can also overwrite an old prefix while preserving the last 64 bytes.
        fs::write(&path, format!("# Other\n\nthe typo{tail}appended\n")).unwrap();
        assert_eq!(session.poll_tail().unwrap().kind, TailPollKind::Rotated);
        let html = session.markdown_html(&CancelToken::new()).unwrap();
        let html = std::str::from_utf8(&html).unwrap();
        assert!(html.contains("Other") && html.contains("appended"));
        assert!(!html.contains("Notes"));

        drop(session);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn large_tail_append_is_incremental_and_middle_rewrite_rotates() {
        use std::io::{Seek, SeekFrom, Write as _};
        let dir = std::env::temp_dir().join(format!(
            "omniview_large_tail_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("large.log");
        let row = b"2026-12-21T10:00:00Z INFO heartbeat 012345678901234567890123456789\n";
        fs::write(&path, row.repeat(100_000)).unwrap();
        let uri = ResourceUri::parse(&format!(
            "file:///{}",
            path.to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches('/')
        ))
        .unwrap();
        let session = TextViewerSession::open(
            Arc::new(DynamicFileHandle {
                uri,
                path: path.clone(),
            }),
            "log",
        )
        .expect("session");
        let (total, complete) = session
            .complete_background_index(&CancelToken::new())
            .unwrap();
        assert!(complete && total == 100_000);
        let generation = session.large_storage().unwrap().index_generation();

        // Repeated pure appends keep the index and report exact added lines.
        for n in 1..=3u64 {
            let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
            writeln!(f, "2026-12-21T10:00:0{n}Z ERROR appended-{n}").unwrap();
            drop(f);
            let poll = session.poll_tail().unwrap();
            assert_eq!(poll.kind, TailPollKind::Appended);
            assert_eq!(poll.total_lines, 100_000 + n);
            assert_eq!(poll.added_lines, 1);
            assert!(poll.indexing_complete);
            assert_eq!(
                session.large_storage().unwrap().index_generation(),
                generation,
                "pure append must not restart the index"
            );
        }
        let tail = session.read_viewport(100_002, 1, 0, 256).unwrap();
        assert!(tail.lines[0].text.contains("appended-3"));

        // Growth that also rewrites the sampled middle is a rotation, never
        // a silent incremental adoption of mixed content.
        let size = fs::metadata(&path).unwrap().len();
        let mut f = fs::OpenOptions::new().write(true).open(&path).unwrap();
        f.seek(SeekFrom::Start(size / 2)).unwrap();
        f.write_all(b"REWRITTEN-MIDDLE").unwrap();
        drop(f);
        let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(f, "2026-12-21T10:00:09Z ERROR after-rewrite").unwrap();
        drop(f);
        let poll = session.poll_tail().unwrap();
        assert_eq!(poll.kind, TailPollKind::Rotated);

        drop(session);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tail_observes_size_and_time_from_the_same_opened_version() {
        use std::io::Write;
        struct RacingStat(GuardedFileHandle, std::sync::atomic::AtomicBool);
        impl ResourceHandle for RacingStat {
            fn uri(&self) -> &ResourceUri {
                self.0.uri()
            }
            fn size_bytes(&self) -> Option<u64> {
                self.0.size_bytes()
            }
            fn try_local_path(&self) -> Option<&Path> {
                None
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                self.0.open_reader()
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                self.0.open_seekable_reader()
            }
            fn observe_status(
                &self,
                cancel: &CancelToken,
            ) -> Result<ResourceObservation, AppError> {
                let observed = self.0.observe_status(cancel)?;
                // After both initial probes, but before adoption opens its reader.
                if self.1.swap(false, Ordering::AcqRel) {
                    let mut f = fs::OpenOptions::new()
                        .append(true)
                        .open(&self.0.path)
                        .unwrap();
                    writeln!(f, "ERROR second").unwrap();
                    f.set_modified(
                        std::time::SystemTime::now() + std::time::Duration::from_secs(2),
                    )
                    .unwrap();
                }
                Ok(observed)
            }
            fn live_stat(&self) -> Result<Option<LiveResourceStat>, AppError> {
                self.0.live_stat()
            }
        }
        let path = std::env::temp_dir().join(format!("ov-tail-stat-{}.log", std::process::id()));
        fs::write(
            &path,
            b"INFO sample 012345678901234567890123456789\n".repeat(110_000),
        )
        .unwrap();
        let handle = Arc::new(RacingStat(
            GuardedFileHandle {
                uri: ResourceUri::parse("file:///tail-stat.log").unwrap(),
                path: path.clone(),
            },
            false.into(),
        ));
        let session = TextViewerSession::open(handle.clone(), "log").unwrap();
        session
            .complete_background_index(&CancelToken::new())
            .unwrap();
        writeln!(
            fs::OpenOptions::new().append(true).open(&path).unwrap(),
            "ERROR first"
        )
        .unwrap();
        handle.1.store(true, Ordering::Release);
        let growth = session.poll_tail().unwrap();
        let stable = session.poll_tail().unwrap();
        fs::remove_file(path).unwrap();
        assert_eq!(growth.kind, TailPollKind::Appended);
        assert_eq!(growth.added_lines, 2);
        assert_eq!(stable.kind, TailPollKind::Unchanged);
        assert_eq!(stable.total_lines, 110_002);
    }

    #[test]
    fn large_tail_poll_never_errors_under_concurrent_appends() {
        use std::io::Write as _;
        let dir = std::env::temp_dir().join(format!(
            "omniview_large_poll_race_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("race.log");
        let row = b"2026-12-22T10:00:00Z INFO heartbeat 012345678901234567890123456789\n";
        fs::write(&path, row.repeat(100_000)).unwrap();
        let uri = ResourceUri::parse(&format!(
            "file:///{}",
            path.to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches('/')
        ))
        .unwrap();
        let session = TextViewerSession::open(
            Arc::new(GuardedFileHandle {
                uri,
                path: path.clone(),
            }),
            "log",
        )
        .expect("session");
        session
            .complete_background_index(&CancelToken::new())
            .unwrap();

        // Writer appends one line every 5ms while we poll 100 times (LOG-20):
        // pure growth racing the poll must never surface source_changed, and
        // reported totals must be monotonic with no lost/duplicated lines.
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let writer = {
            let stop = Arc::clone(&stop);
            let path = path.clone();
            std::thread::spawn(move || {
                let mut n = 0u64;
                while !stop.load(std::sync::atomic::Ordering::Acquire) {
                    let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
                    writeln!(f, "2026-12-22T10:00:01Z ERROR appended-{n}").unwrap();
                    drop(f);
                    n += 1;
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                n
            })
        };
        let mut errors = 0usize;
        let mut prev_total = 100_000u64;
        for _ in 0..100 {
            match session.poll_tail() {
                Ok(poll) => {
                    assert!(
                        poll.total_lines >= prev_total,
                        "total regressed {} -> {}",
                        prev_total,
                        poll.total_lines
                    );
                    prev_total = poll.total_lines;
                }
                Err(_) => errors += 1,
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        stop.store(true, std::sync::atomic::Ordering::Release);
        let appended = writer.join().unwrap();
        assert_eq!(errors, 0, "poll errored {errors}/100 under pure appends");
        // Final poll(s) converge to the exact line count.
        for _ in 0..5 {
            let poll = session.poll_tail().unwrap();
            if poll.total_lines == 100_000 + appended {
                break;
            }
        }
        assert_eq!(session.info().total_lines, 100_000 + appended);
        drop(session);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn estimated_viewport_never_becomes_exact_context() {
        let session =
            log_session(b"INFO abcdefghijklmnopqrstuvwxyz\n".repeat(650_000), "log").unwrap();
        let preview = session.read_viewport(620_000, 1, 0, 80).unwrap();
        assert!(preview.approximate && !preview.lines.is_empty());
        let context = || session.read_context_lines(620_000, 0, 0, 0, 80).unwrap();
        assert!(context().is_empty());
        session
            .complete_background_index(&CancelToken::new())
            .unwrap();
        assert_eq!(context()[0].byte_offset, 620_000 * 32);
    }

    #[test]
    fn large_unconfident_line_estimate_is_not_exposed_as_a_range() {
        let dir = std::env::temp_dir().join(format!(
            "omniview_unconfident_estimate_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("mixed.log");
        let mut data = Vec::new();
        for i in 0..100_000u32 {
            data.extend_from_slice(format!("h{i}\n").as_bytes());
        }
        for _ in 0..2_000 {
            data.extend_from_slice(&[b'x'; 4096]);
            data.push(b'\n');
        }
        fs::write(&path, &data).unwrap();
        let uri = ResourceUri::parse(&format!(
            "file:///{}",
            path.to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches('/')
        ))
        .unwrap();
        let session = TextViewerSession::open(
            Arc::new(GuardedFileHandle {
                uri,
                path: path.clone(),
            }),
            "log",
        )
        .expect("session");
        let info = session.info();
        assert!(!info.indexing_complete);
        // LOG-22 review: unconfident density estimates must not leak into the
        // status/range as `estimated_total_lines`; locating-only is the honest state.
        assert_eq!(info.estimated_total_lines, None);
        let response = session.read_viewport(10_000_000, 10, 0, 240).unwrap();
        assert!(response.locating);
        assert!(!response.approximate);
        assert_eq!(response.estimated_total_lines, None);
        drop(session);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn large_tail_classification_matrix_guarded() {
        use std::io::{Seek, SeekFrom, Write as _};
        let dir = std::env::temp_dir().join(format!(
            "omniview_large_matrix_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("matrix.log");
        let row = b"2026-12-21T10:00:00Z INFO heartbeat 012345678901234567890123456789\n";
        fs::write(&path, row.repeat(100_000)).unwrap();
        let uri = ResourceUri::parse(&format!(
            "file:///{}",
            path.to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches('/')
        ))
        .unwrap();
        let session = TextViewerSession::open(
            Arc::new(GuardedFileHandle {
                uri,
                path: path.clone(),
            }),
            "log",
        )
        .expect("session");
        session
            .complete_background_index(&CancelToken::new())
            .unwrap();

        // Pure growth racing reads: baseline verification allows it, and the
        // next poll adopts incrementally.
        let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(f, "2026-12-21T10:00:01Z ERROR grown").unwrap();
        drop(f);
        session
            .large_storage()
            .unwrap()
            .verify_current_baseline()
            .expect("pure growth must verify");
        let poll = session.poll_tail().unwrap();
        assert_eq!(poll.kind, TailPollKind::Appended);
        assert_eq!(poll.added_lines, 1);

        // Growth plus a sampled middle rewrite: verification fails closed
        // and the poll resets as a rotation.
        let size = fs::metadata(&path).unwrap().len();
        let mut f = fs::OpenOptions::new().write(true).open(&path).unwrap();
        f.seek(SeekFrom::Start(size / 2)).unwrap();
        f.write_all(b"REWRITTEN-MIDDLE").unwrap();
        drop(f);
        let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(f, "2026-12-21T10:00:02Z ERROR mixed").unwrap();
        drop(f);
        assert!(session
            .large_storage()
            .unwrap()
            .verify_current_baseline()
            .is_err());
        assert_eq!(session.poll_tail().unwrap().kind, TailPollKind::Rotated);
        session
            .complete_background_index(&CancelToken::new())
            .unwrap();

        // Same-size rewrite is a rotation.
        let size = fs::metadata(&path).unwrap().len();
        let mut f = fs::OpenOptions::new().write(true).open(&path).unwrap();
        f.seek(SeekFrom::Start(size / 4)).unwrap();
        f.write_all(b"SAME-SIZE-REWRITE").unwrap();
        f.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(2))
            .unwrap();
        drop(f);
        assert_eq!(session.poll_tail().unwrap().kind, TailPollKind::Rotated);
        session
            .complete_background_index(&CancelToken::new())
            .unwrap();

        // Rotation (rename-over) followed by appends is a rotation, and the
        // new content is what gets served.
        let replacement = dir.join("matrix.log.new");
        fs::write(&replacement, row.repeat(100_000)).unwrap();
        let mut f = fs::OpenOptions::new()
            .append(true)
            .open(&replacement)
            .unwrap();
        writeln!(f, "2026-12-21T10:00:03Z ERROR rotated-file").unwrap();
        drop(f);
        fs::rename(&replacement, &path).unwrap();
        let poll = session.poll_tail().unwrap();
        assert_eq!(poll.kind, TailPollKind::Rotated);
        session
            .complete_background_index(&CancelToken::new())
            .unwrap();
        let info = session.info();
        let tail = session
            .read_viewport(info.total_lines - 1, 1, 0, 256)
            .unwrap();
        assert!(tail.lines[0].text.contains("rotated-file"));

        // Truncation resets.
        let f = fs::OpenOptions::new().write(true).open(&path).unwrap();
        f.set_len(size / 2).unwrap();
        drop(f);
        assert_eq!(session.poll_tail().unwrap().kind, TailPollKind::Truncated);

        drop(session);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn background_index_dedupes_suppresses_stale_and_cancels_on_close() {
        fn large_session(rows: usize, tag: &str) -> (Arc<TextViewerSession>, std::path::PathBuf) {
            let dir = std::env::temp_dir().join(format!(
                "omniview_bg_index_{}_{}_{}",
                tag,
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir_all(&dir).unwrap();
            let path = dir.join("bg.log");
            let row = b"2026-12-21T10:00:00Z INFO heartbeat 012345678901234567890123456789\n";
            fs::write(&path, row.repeat(rows)).unwrap();
            let uri = ResourceUri::parse(&format!(
                "file:///{}",
                path.to_string_lossy()
                    .replace('\\', "/")
                    .trim_start_matches('/')
            ))
            .unwrap();
            let session = TextViewerSession::open(
                Arc::new(DynamicFileHandle {
                    uri,
                    path: path.clone(),
                }),
                "log",
            )
            .unwrap();
            (Arc::new(session), dir)
        }
        fn wait_events(sink: &SinkCollector, want: usize) -> usize {
            for _ in 0..100 {
                let n = sink.0.lock().unwrap().len();
                if n >= want {
                    return n;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            sink.0.lock().unwrap().len()
        }

        // Repeated scheduling for the same generation emits exactly once.
        let (session, dir) = large_session(200_000, "dedupe");
        let sink = Arc::new(SinkCollector(Mutex::new(Vec::new())));
        for _ in 0..3 {
            Arc::clone(&session).schedule_background_index(
                1,
                Arc::clone(&sink) as Arc<dyn EventSink>,
                None,
            );
        }
        assert_eq!(wait_events(&sink, 1), 1);
        std::thread::sleep(std::time::Duration::from_millis(150));
        let events = sink.0.lock().unwrap();
        assert_eq!(events.len(), 1, "duplicate schedule must not re-emit");
        assert!(format!("{:?}", events[0]).contains("200000"));
        drop(events);
        drop(session);
        let _ = fs::remove_dir_all(&dir);

        // Encoding switch supersedes the running job: only the new
        // generation's completion is emitted.
        let (session, dir) = large_session(400_000, "stale");
        let sink = Arc::new(SinkCollector(Mutex::new(Vec::new())));
        Arc::clone(&session).schedule_background_index(
            2,
            Arc::clone(&sink) as Arc<dyn EventSink>,
            None,
        );
        session.set_encoding("UTF-8").unwrap();
        Arc::clone(&session).schedule_background_index(
            2,
            Arc::clone(&sink) as Arc<dyn EventSink>,
            None,
        );
        assert_eq!(wait_events(&sink, 1), 1);
        std::thread::sleep(std::time::Duration::from_millis(200));
        assert_eq!(
            sink.0.lock().unwrap().len(),
            1,
            "stale generation must not emit index_completed"
        );
        drop(session);
        let _ = fs::remove_dir_all(&dir);

        // Closing the document (dropping the session) cancels the job and
        // no completion event is emitted.
        let (session, dir) = large_session(400_000, "close");
        let sink = Arc::new(SinkCollector(Mutex::new(Vec::new())));
        Arc::clone(&session).schedule_background_index(
            3,
            Arc::clone(&sink) as Arc<dyn EventSink>,
            None,
        );
        drop(session);
        std::thread::sleep(std::time::Duration::from_millis(600));
        assert_eq!(sink.0.lock().unwrap().len(), 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sparse_indexed_find_next_and_full_line_read_on_large_log() {
        let dir = std::env::temp_dir().join(format!(
            "omniview_p0_large_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("p0_large.log");
        let giant_padding = "x".repeat(42_000);
        let giant_json = format!(
            "{{\"level\":\"error\",\"service\":\"billing\",\"payload\":\"{giant_padding}\",\"tail_key\":\"tail_ok\"}}"
        );
        {
            let mut f = fs::File::create(&path).unwrap();
            // Line 0: > 42 KB single-line JSON (truncated in viewport, full in read_full_line)
            writeln!(f, "{giant_json}").unwrap();
            // Lines 1..=50_000 (~4.5 MB total -> LargeTextStorage with multiple SPARSE_STRIDE checkpoints)
            for i in 1..=50_000u64 {
                if i == 100 || i == 25_000 || i == 49_900 {
                    writeln!(
                        f,
                        "2026-12-05T02:00:00Z ERROR NEEDLE_TOKEN_CASE line={i} padding_0123456789abcdef0123456789abcdef"
                    )
                    .unwrap();
                } else {
                    writeln!(
                        f,
                        "2026-12-05T02:00:00Z INFO  ordinary traffic line={i} padding_0123456789abcdef0123456789abcdef"
                    )
                    .unwrap();
                }
            }
        }

        let uri = ResourceUri::parse(&format!(
            "file:///{}",
            path.to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches('/')
        ))
        .unwrap();
        let handle = Arc::new(DynamicFileHandle { uri, path });
        let session = TextViewerSession::open(handle, "log").expect("open large");
        let (total, complete) = session
            .complete_background_index(&CancelToken::new())
            .expect("bg index");
        assert!(complete);
        assert!(total > 50_000);

        // Viewport truncates giant line 0, while read_full_line returns complete valid JSON
        let vp = session.read_viewport(0, 1, 0, 8192).expect("viewport");
        assert!(vp.lines[0].truncated);
        let full = session
            .read_full_line(0, 512 * 1024)
            .expect("full line")
            .expect("some line");
        assert!(!full.truncated);
        assert!(full.text.ends_with("\"tail_key\":\"tail_ok\"}"));
        let parsed: serde_json::Value = serde_json::from_str(&full.text).expect("valid full json");
        assert_eq!(parsed["tail_key"], "tail_ok");

        // Forward, backward, and wrap-around sparse-indexed jumps (case-sensitive SIMD memmem)
        assert_eq!(
            session
                .find_next_occurrence("NEEDLE_TOKEN_CASE", 0, false, true)
                .unwrap(),
            Some(100)
        );
        assert_eq!(
            session
                .find_next_occurrence("NEEDLE_TOKEN_CASE", 100, false, true)
                .unwrap(),
            Some(25_000)
        );
        assert_eq!(
            session
                .find_next_occurrence("NEEDLE_TOKEN_CASE", 25_000, false, true)
                .unwrap(),
            Some(49_900)
        );
        // Wrap around forward past last match -> returns first match (100)
        assert_eq!(
            session
                .find_next_occurrence("NEEDLE_TOKEN_CASE", 49_900, false, true)
                .unwrap(),
            Some(100)
        );
        // Backward from 49_900 -> 25_000 -> 100 -> wraps to 49_900
        assert_eq!(
            session
                .find_next_occurrence("NEEDLE_TOKEN_CASE", 49_900, true, true)
                .unwrap(),
            Some(25_000)
        );
        assert_eq!(
            session
                .find_next_occurrence("NEEDLE_TOKEN_CASE", 25_000, true, true)
                .unwrap(),
            Some(100)
        );
        assert_eq!(
            session
                .find_next_occurrence("NEEDLE_TOKEN_CASE", 100, true, true)
                .unwrap(),
            Some(49_900)
        );
        // Case-sensitive mismatch returns None
        assert_eq!(
            session
                .find_next_occurrence("needle_token_case", 0, false, true)
                .unwrap(),
            None
        );

        drop(session);
        let _ = fs::remove_dir_all(&dir);
    }

    fn large_markdown_session(lines: &[String]) -> TextViewerSession {
        let data = lines.join("\n").into_bytes();
        assert!(data.len() as u64 >= SMALL_FILE_THRESHOLD);
        let uri = ResourceUri::parse("file:///D:/large.md").unwrap();
        TextViewerSession::open(
            Arc::new(MemHandle {
                uri,
                data: Arc::new(data),
            }),
            "md",
        )
        .expect("open large markdown")
    }

    fn rendered_markdown(session: &TextViewerSession) -> String {
        let html = session
            .markdown_html(&CancelToken::new())
            .expect("render markdown");
        String::from_utf8(html.to_vec()).expect("utf-8 html")
    }

    #[test]
    fn chunked_markdown_reaches_end_past_both_preview_limits() {
        let mut lines: Vec<String> = (0..3000)
            .flat_map(|_| ["a".repeat(2300), String::new()])
            .collect();
        lines.push("# END_SENTINEL".into());
        let session = large_markdown_session(&lines);
        let uri = ResourceUri::parse("file:///D:/large.md").unwrap();
        let ctx = InvokeContext {
            doc_id: 1,
            doc_uri: &uri,
            request_id: 1,
            cancel: CancelToken::new(),
            sink: Arc::new(SinkCollector(Mutex::new(Vec::new()))),
        };
        let index = session
            .md_index_args(
                MdIndexArgs {
                    target_chunk_bytes: None,
                },
                &ctx,
            )
            .unwrap();
        assert_eq!(index.total_lines, lines.len());
        assert!(!index.truncated);
        let args = MdRenderChunkArgs {
            block_start: index.blocks.len() - 1,
            block_count: 1,
            render_epoch: index.render_epoch,
        };
        let result = session.md_render_chunk_args(args, &ctx).unwrap();
        assert!(result.html.contains("END_SENTINEL"));
        assert!(result.html.contains(r#"data-source-line="6000""#));
        ctx.cancel.cancel();
        assert!(session
            .md_index_args(
                MdIndexArgs {
                    target_chunk_bytes: None
                },
                &ctx
            )
            .is_err());
    }

    #[test]
    fn md_chunk_index_truncates_at_line_limit_and_rejects_stale_epoch_and_non_markdown() {
        // Exactly at the line cap: no clip. One line over: clipped to the cap.
        let at_cap = "x\n".repeat(MAX_MD_SOURCE_LINES);
        assert_eq!(
            md_source_line_limit_end(&at_cap, at_cap.len()),
            at_cap.len()
        );
        let over = format!("{at_cap}overflow\n");
        assert_eq!(md_source_line_limit_end(&over, over.len()), at_cap.len());

        let session = small_markdown_session("# A\n\nbody\n");
        let uri = ResourceUri::parse("file:///D:/large.md").unwrap();
        let ctx = InvokeContext {
            doc_id: 1,
            doc_uri: &uri,
            request_id: 1,
            cancel: CancelToken::new(),
            sink: Arc::new(SinkCollector(Mutex::new(Vec::new()))),
        };
        let index = session
            .md_index_args(
                MdIndexArgs {
                    target_chunk_bytes: None,
                },
                &ctx,
            )
            .unwrap();
        let stale = session.md_render_chunk_args(
            MdRenderChunkArgs {
                block_start: 0,
                block_count: 1,
                render_epoch: index.render_epoch + 99,
            },
            &ctx,
        );
        let err = stale.expect_err("stale epoch rejected");
        assert!(err.recoverable);
        assert_eq!(err.params["reason"], "stale_epoch");

        let stale_search = session.md_search_args(
            MdSearchArgs {
                query: "hello".into(),
                case_sensitive: false,
                use_regex: false,
                render_epoch: index.render_epoch + 99,
            },
            &ctx,
        );
        assert_eq!(stale_search.unwrap_err().params["reason"], "stale_epoch");

        // TXT-05: an invalid pattern (including a property unsupported by the
        // regex crate regardless of workspace feature unification) is a
        // presented error, not a silent zero-hit result.
        for query in ["[unclosed", r"\p{InvalidProp}"] {
            let bad_re = session.md_search_args(
                MdSearchArgs {
                    query: query.into(),
                    case_sensitive: false,
                    use_regex: true,
                    render_epoch: index.render_epoch,
                },
                &ctx,
            );
            let err = bad_re.expect_err("invalid regex rejected");
            assert!(err.recoverable);
            assert!(
                err.params["detail"]
                    .as_str()
                    .is_some_and(|d| d.starts_with("INVALID_REGEX")),
                "{query}: {err:?}"
            );
        }

        let cancelled_token = CancelToken::new();
        cancelled_token.cancel();
        let cancel_ctx = InvokeContext {
            doc_id: 1,
            doc_uri: &uri,
            request_id: 2,
            cancel: cancelled_token,
            sink: Arc::new(SinkCollector(Mutex::new(Vec::new()))),
        };
        assert!(session
            .md_search_args(
                MdSearchArgs {
                    query: "Section".into(),
                    case_sensitive: false,
                    use_regex: false,
                    render_epoch: index.render_epoch,
                },
                &cancel_ctx,
            )
            .is_err());

        let text_session = log_session(b"hello\n".to_vec(), "txt").unwrap();
        assert!(text_session
            .md_index_args(
                MdIndexArgs {
                    target_chunk_bytes: None
                },
                &ctx
            )
            .is_err());
    }

    #[test]
    fn md_chunk_index_reports_truncation_past_source_line_limit() {
        let mut text = String::new();
        for i in 0..(MAX_MD_SOURCE_LINES + 10) {
            text.push_str(&format!("line {i}\n\n"));
        }
        text.push_str("BEYOND_LIMIT_SENTINEL\n");
        let session = small_markdown_session(&text);
        let uri = ResourceUri::parse("file:///D:/large.md").unwrap();
        let ctx = InvokeContext {
            doc_id: 1,
            doc_uri: &uri,
            request_id: 1,
            cancel: CancelToken::new(),
            sink: Arc::new(SinkCollector(Mutex::new(Vec::new()))),
        };
        let index = session
            .md_index_args(
                MdIndexArgs {
                    target_chunk_bytes: None,
                },
                &ctx,
            )
            .unwrap();
        assert!(index.truncated);
        assert!(index.total_lines <= MAX_MD_SOURCE_LINES);
        let last = session
            .md_render_chunk_args(
                MdRenderChunkArgs {
                    block_start: index.blocks.len() - 1,
                    block_count: 1,
                    render_epoch: index.render_epoch,
                },
                &ctx,
            )
            .unwrap();
        assert!(!last.html.contains("BEYOND_LIMIT_SENTINEL"));
    }

    #[test]
    fn large_markdown_preview_pages_past_viewport_cap_and_reports_real_line_count() {
        let filler = "x".repeat(1_100);
        let mut lines: Vec<String> = (0..5_000).map(|i| format!("p{i} {filler}")).collect();
        lines[0] = "# EarlyBig".to_string();
        lines[798] = "# MID400".to_string();
        lines[1_999] = "# LastPreviewed".to_string();
        lines[2_500] = "# BeyondPreview".to_string();
        let session = large_markdown_session(&lines);

        let html = rendered_markdown(&session);
        assert!(html.contains("EarlyBig"));
        // Line 799 lives far beyond the 500-line viewport cap and must still be rendered.
        assert!(html.contains("MID400"));
        // Preview lines keep the file's line numbers.
        assert!(html.contains(r#"data-source-line="798" data-md-slug="mid400">MID400"#));
        assert!(html.contains("LastPreviewed"));
        assert!(!html.contains("BeyondPreview"));
        assert!(html.contains(&format!(
            "data-md-preview-lines=\"{LARGE_MD_PREVIEW_LINES}\""
        )));
    }

    #[test]
    fn large_markdown_under_preview_limit_is_complete_and_restores_long_lines() {
        // ~1000 lines of 5 KB: above the small-file threshold, every line wider than the
        // preview column window, and fewer lines than the preview limit.
        let filler = "y".repeat(5_000);
        let mut lines: Vec<String> = (0..1_000).map(|i| format!("p{i} {filler}")).collect();
        lines[999] = format!("# TailHeading {filler}END_OF_LONG_LINE");
        let session = large_markdown_session(&lines);

        let html = rendered_markdown(&session);
        assert!(html.contains("TailHeading"));
        assert!(html.contains("END_OF_LONG_LINE"));
        assert!(!html.contains("data-md-truncated"));
    }

    #[test]
    fn large_markdown_preview_enforces_total_byte_budget() {
        // 500 lines x 20 KB = ~10 MB (> SMALL_FILE_THRESHOLD and > LARGE_MD_PREVIEW_MAX_BYTES),
        // even though line count (500) is well under LARGE_MD_PREVIEW_LINES (2000).
        let filler = "z".repeat(20 * 1024);
        let mut lines: Vec<String> = (0..500).map(|i| format!("row{i} {filler}")).collect();
        lines[0] = "# ByteBudgetTop".to_string();
        lines[499] = "# ByteBudgetTail".to_string();
        let session = large_markdown_session(&lines);

        let html = rendered_markdown(&session);
        assert!(html.contains("ByteBudgetTop"));
        assert!(!html.contains("ByteBudgetTail"));
        assert!(html.contains("data-md-truncated=\"true\""));
    }

    fn small_markdown_session(text: &str) -> TextViewerSession {
        TextViewerSession::open(
            Arc::new(MemHandle {
                uri: ResourceUri::parse("file:///D:/small.md").unwrap(),
                data: Arc::new(text.as_bytes().to_vec()),
            }),
            "md",
        )
        .expect("open small markdown")
    }

    #[test]
    fn markdown_html_renders_once_per_content_revision() {
        let session = small_markdown_session("# Cached\n\nbody\n");
        let first = session.markdown_html(&CancelToken::new()).expect("render");
        let again = session
            .markdown_html(&CancelToken::new())
            .expect("cache hit");
        assert!(
            Arc::ptr_eq(&first, &again),
            "second read must reuse the cached bytes"
        );

        session.set_encoding("UTF-8").expect("set encoding");
        let after_change = session
            .markdown_html(&CancelToken::new())
            .expect("re-render");
        assert!(
            !Arc::ptr_eq(&first, &after_change),
            "content change invalidates the cache"
        );
        assert_eq!(&*first, &*after_change);
    }

    #[test]
    fn cancelled_markdown_render_fails_and_is_not_cached() {
        let session = small_markdown_session("# Cancel\n\nbody\n");
        let cancelled = CancelToken::new();
        cancelled.cancel();
        assert!(session.markdown_html(&cancelled).is_err());
        assert!(session.markdown_html.lock().unwrap().is_none());
        assert!(session.markdown_html(&CancelToken::new()).is_ok());
    }

    #[test]
    fn markdown_html_asset_serves_raw_html_for_markdown_only() {
        let session = small_markdown_session("# Asset\n");
        let uri = ResourceUri::parse("file:///D:/small.md").unwrap();
        let ctx = InvokeContext {
            doc_id: 1,
            doc_uri: &uri,
            request_id: 0,
            cancel: CancelToken::new(),
            sink: Arc::new(SinkCollector(Mutex::new(Vec::new()))),
        };
        let asset = session
            .read_asset(MARKDOWN_HTML_ASSET, None, &ctx)
            .expect("md-html asset");
        assert_eq!(asset.mime, "text/html; charset=utf-8");
        assert!(String::from_utf8(asset.bytes.to_vec())
            .unwrap()
            .contains(r#"data-source-line="0" data-md-slug="asset">Asset</h1>"#));

        let plain = TextViewerSession::open(
            Arc::new(MemHandle {
                uri: ResourceUri::parse("file:///D:/notes.txt").unwrap(),
                data: Arc::new(b"# not markdown\n".to_vec()),
            }),
            "txt",
        )
        .expect("open txt");
        assert!(plain.read_asset(MARKDOWN_HTML_ASSET, None, &ctx).is_err());
        let page = session.read_asset("md-source/8/1/7", None, &ctx).unwrap();
        assert_eq!(&page.bytes[8..], b" Asset\n");
        for route in [
            "md-source/9/0/8",
            "md-source/8/2/7",
            "md-source/8/0/0",
            "md-source/8/0/262145",
        ] {
            assert!(session.read_asset(route, None, &ctx).is_err());
        }
        // Source windows serve every text format; only the rendered HTML is Markdown's own.
        let page = plain.read_asset("md-source/15/2/13", None, &ctx).unwrap();
        assert_eq!(&page.bytes[8..], b"not markdown\n");
        assert!(plain.read_asset("md-source/16/0/1", None, &ctx).is_err());

        let classic = b"one\rtwo\rthree\nfour";
        let mixed = TextViewerSession::open(
            Arc::new(MemHandle {
                uri: ResourceUri::parse("file:///D:/classic.txt").unwrap(),
                data: Arc::new(classic.to_vec()),
            }),
            "txt",
        )
        .expect("open classic txt");
        let page = mixed.read_asset("md-source/18/0/18", None, &ctx).unwrap();
        assert_eq!(&page.bytes[8..], classic);
    }

    #[test]
    fn markdown_copy_reads_a_deep_window_before_the_large_index_finishes() {
        let content = format!("{}\r\n末尾🙂", "# early\n".repeat(550_000));
        let size = content.len();
        let tail = "末尾🙂";
        let session = small_markdown_session(&content);
        assert!(session.large_storage().is_some());
        let path = format!("{size}/{}/{}", size - tail.len(), tail.len());
        let frame = session
            .source_window_bytes(&path, &CancelToken::new())
            .unwrap();
        assert_eq!(&frame.bytes[8..], tail.as_bytes());
        let cancel = CancelToken::new();
        cancel.cancel();
        assert!(session.source_window_bytes(&path, &cancel).is_err());
    }

    #[test]
    fn viewport_reads_are_capped_so_callers_must_page() {
        let text: String = (0..1_200).map(|i| format!("line {i}\n")).collect();
        let uri = ResourceUri::parse("file:///D:/cap.txt").unwrap();
        let session = TextViewerSession::open(
            Arc::new(MemHandle {
                uri,
                data: Arc::new(text.into_bytes()),
            }),
            "txt",
        )
        .unwrap();
        let vp = session.read_viewport(0, 5_000, 0, 120).unwrap();
        assert_eq!(vp.lines.len(), MAX_VIEWPORT_LINES);
        assert!(vp.total_lines > MAX_VIEWPORT_LINES as u64);
    }

    #[test]
    fn markdown_image_parent_levels_come_from_a_bounded_up_parameter() {
        assert_eq!(markdown_image_parent_levels(None).unwrap(), 0);
        assert_eq!(markdown_image_parent_levels(Some("req=7")).unwrap(), 0);
        assert_eq!(markdown_image_parent_levels(Some("up=2")).unwrap(), 2);
        assert_eq!(
            markdown_image_parent_levels(Some("req=7&up=64")).unwrap(),
            64
        );
        for bad in [
            "up=", "up=65", "up=-1", "up=+1", "up=1e2", "up=abc", "up=0001",
        ] {
            assert!(
                markdown_image_parent_levels(Some(bad)).is_err(),
                "input: {bad}"
            );
        }
    }

    #[test]
    fn queued_search_cancelled_in_scheduler_still_emits_terminal_search_completed() {
        let sched = Arc::new(WorkScheduler::new(1));
        let uri = ResourceUri::parse("file:///D:/cancel_sched.log").unwrap();
        let mut session = TextViewerSession::open(
            Arc::new(MemHandle {
                uri: uri.clone(),
                data: Arc::new(b"alpha\nbeta\ngamma\n".to_vec()),
            }),
            "log",
        )
        .expect("open session");
        session.set_scheduler(Arc::clone(&sched));
        let session = Arc::new(session);

        let sink = Arc::new(SinkCollector(Mutex::new(Vec::new())));
        let cancel = CancelToken::new();
        cancel.cancel();
        let ctx = InvokeContext {
            doc_id: 77,
            doc_uri: &uri,
            request_id: 901,
            cancel,
            sink: Arc::clone(&sink) as Arc<dyn EventSink>,
        };
        session
            .search_args(
                TextSearchArgs {
                    query: "alpha".into(),
                    include_terms: Vec::new(),
                    exclude: String::new(),
                    exclude_terms: Vec::new(),
                    include_mode: FilterCombineMode::All,
                    case_sensitive: false,
                    use_regex: false,
                },
                &ctx,
            )
            .expect("submit search");

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        let mut saw_completed = false;
        while std::time::Instant::now() < deadline {
            if sink.0.lock().unwrap().iter().any(|ev| {
                matches!(
                    ev,
                    EngineEvent::ViewerEvent {
                        doc_id: 77,
                        request_id: Some(901),
                        topic,
                        payload,
                        ..
                    } if topic == "search_completed"
                        && payload.get("completed").and_then(|v| v.as_bool()) == Some(true)
                        && payload.get("cancelled").and_then(|v| v.as_bool()) == Some(true)
                )
            }) {
                saw_completed = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert!(
            saw_completed,
            "pre-cancelled search skipped by WorkScheduler must still emit search_completed"
        );
    }

    /// A CSV too large to be held in memory, with its number of data rows.
    fn large_csv() -> (Vec<u8>, u64) {
        let mut csv = String::from("id,score,label\n");
        let mut rows = 0u64;
        while csv.len() < SMALL_FILE_THRESHOLD as usize + 64 * 1024 {
            rows += 1;
            csv.push_str(&format!(
                "{rows},{},label-{}\n",
                (rows * 7919) % 100_000,
                rows % 97
            ));
        }
        (csv.into_bytes(), rows)
    }

    fn sorted_stats_args() -> CsvWindowArgs {
        CsvWindowArgs {
            start: 0,
            source_line: None,
            count: 4,
            delimiter: ',',
            filter: String::new(),
            sort_col: Some(1),
            sort_dir: Some(crate::csv::CsvSortDirection::Asc),
            has_header: Some(true),
            stats_col: Some(1),
            number_format: None,
            collation_locale: Some("en".into()),
        }
    }

    #[test]
    fn csv_sort_and_stats_of_a_large_file_run_on_a_worker_and_reach_later_requests() {
        use crate::csv::{CsvSortStatus, CsvStatsStatus};
        let (bytes, rows) = large_csv();
        let uri = ResourceUri::parse("file:///D:/big.csv").unwrap();
        let mut session = TextViewerSession::open(
            Arc::new(MemHandle {
                uri: uri.clone(),
                data: Arc::new(bytes),
            }),
            "csv",
        )
        .expect("open csv");
        session.set_scheduler(Arc::new(WorkScheduler::new(2)));
        let session = Arc::new(session);
        let ctx = InvokeContext {
            doc_id: 5,
            doc_uri: &uri,
            request_id: 1,
            cancel: CancelToken::new(),
            sink: Arc::new(SinkCollector(Mutex::new(Vec::new()))),
        };

        let mut meta = session.csv_window(sorted_stats_args(), &ctx).unwrap();
        while !meta.complete {
            assert_eq!(meta.sort_status, CsvSortStatus::Pending);
            meta = session.csv_window(sorted_stats_args(), &ctx).unwrap();
        }
        // The request that finishes the index hands the work to a worker and does not wait.
        assert_eq!(meta.sort_status, CsvSortStatus::Pending);
        assert_eq!(meta.stats_status, CsvStatsStatus::Pending);

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        loop {
            meta = session.csv_window(sorted_stats_args(), &ctx).unwrap();
            if meta.sort_status == CsvSortStatus::Applied
                && meta.stats_status == CsvStatsStatus::Ready
            {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "the worker never delivered"
            );
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        let stats = meta.col_stats.clone().expect("stats");
        assert_eq!(stats.non_empty, rows);
        assert_eq!(stats.min, Some(0.0));
        let window = session
            .read_asset(&format!("csv-window/{}", meta.asset_id), None, &ctx)
            .expect("window asset");
        let body: serde_json::Value = serde_json::from_slice(&window.bytes).unwrap();
        // 7919 is prime, so the score is 0 exactly on the rows that are multiples of 100,000.
        assert_eq!(body["rows"][0]["cells"][1], "0");
        assert_eq!(body["rows"][0]["cells"][0], "100000");
    }

    #[test]
    fn csv_work_of_a_closed_document_is_thrown_away_without_running() {
        use std::sync::mpsc;
        use std::time::{Duration, Instant};
        let (bytes, _) = large_csv();
        let uri = ResourceUri::parse("file:///D:/closing.csv").unwrap();
        // The only worker is kept busy, so the CSV work stays in the queue.
        let scheduler = Arc::new(WorkScheduler::new(1));
        let (started_tx, started_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        scheduler
            .submit(WorkPriority::FirstPaint, move || {
                let _ = started_tx.send(());
                let _ = release_rx.recv();
            })
            .expect("occupy the worker");
        started_rx
            .recv_timeout(Duration::from_secs(10))
            .expect("worker started");

        let mut session = TextViewerSession::open(
            Arc::new(MemHandle {
                uri: uri.clone(),
                data: Arc::new(bytes),
            }),
            "csv",
        )
        .expect("open csv");
        session.set_scheduler(Arc::clone(&scheduler));
        let session = Arc::new(session);
        let ctx = InvokeContext {
            doc_id: 6,
            doc_uri: &uri,
            request_id: 1,
            cancel: CancelToken::new(),
            sink: Arc::new(SinkCollector(Mutex::new(Vec::new()))),
        };
        while !session
            .csv_window(sorted_stats_args(), &ctx)
            .unwrap()
            .complete
        {}
        // The sort and the statistics wait behind the busy worker.
        assert_eq!(scheduler.queued_len(), 2);
        // Queued work holds the bytes of the document, never the document itself.
        assert_eq!(Arc::strong_count(&session), 1);

        let closed = Arc::downgrade(&session);
        drop(session);
        assert!(closed.upgrade().is_none());

        // Closing cancelled both: once the worker is free they are discarded, not run.
        let discarded_before = scheduler.stats().purged_cancelled;
        release_tx.send(()).expect("release the worker");
        let deadline = Instant::now() + Duration::from_secs(10);
        while scheduler.stats().purged_cancelled < discarded_before + 2 {
            assert!(
                Instant::now() < deadline,
                "work of a closed document was not discarded"
            );
            std::thread::sleep(Duration::from_millis(2));
        }
        assert_eq!(scheduler.queued_len(), 0);
    }

    #[test]
    fn diff_window_reads_right_via_vfs_serves_asset_and_releases_on_close() {
        use crate::diff::{DiffStatus, DiffWindowArgs};
        use omniview_core::{ResourceKind, VfsEntry};
        use std::collections::HashMap;

        struct FakeVfs(HashMap<String, Vec<u8>>);
        impl VfsAccessor for FakeVfs {
            fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError> {
                let data = self
                    .0
                    .get(uri.as_str())
                    .ok_or_else(|| AppError::file_not_found(uri.as_str()))?;
                Ok(VfsEntry {
                    uri: uri.clone(),
                    parent_uri: None,
                    name: "right".into(),
                    kind: ResourceKind::File,
                    size_bytes: Some(data.len() as u64),
                    modified_at: Some(1),
                    attrs: Default::default(),
                    is_link: false,
                })
            }
            fn list_dir(&self, _dir: &ResourceUri) -> Result<Vec<VfsEntry>, AppError> {
                Ok(Vec::new())
            }
            fn open_read(&self, uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError> {
                let data = self
                    .0
                    .get(uri.as_str())
                    .ok_or_else(|| AppError::file_not_found(uri.as_str()))?;
                Ok(Box::new(MemHandle {
                    uri: uri.clone(),
                    data: Arc::new(data.clone()),
                }))
            }
        }

        let uri = ResourceUri::parse("file:///left.txt").unwrap();
        let mut session = TextViewerSession::open(
            Arc::new(MemHandle {
                uri: uri.clone(),
                data: Arc::new("甲\r\n乙\n丙\n".as_bytes().to_vec()),
            }),
            "txt",
        )
        .unwrap();
        let mut files = HashMap::new();
        files.insert(
            "memory://ephemeral/clip/clipboard.txt".to_string(),
            "甲\n乙改\n丙\n丁\n".as_bytes().to_vec(),
        );
        session.set_vfs(Arc::new(FakeVfs(files)));
        let session = Arc::new(session);
        let ctx = InvokeContext {
            doc_id: 9,
            doc_uri: &uri,
            request_id: 1,
            cancel: CancelToken::new(),
            sink: Arc::new(SinkCollector(Mutex::new(Vec::new()))),
        };
        let args = |close: bool| DiffWindowArgs {
            right_uri: Some("memory://ephemeral/clip/clipboard.txt".into()),
            start: 0,
            count: 200,
            close,
        };
        let meta = session.diff_window(args(false), &ctx).unwrap();
        assert_eq!(meta.status, DiffStatus::Ok);
        assert_eq!((meta.added, meta.removed, meta.unchanged), (2, 1, 2));
        assert_eq!(meta.change_starts, vec![1, 3]);
        assert_eq!(meta.inline_spans.len(), 1);
        let asset = session
            .read_asset(&format!("diff-window/{}", meta.asset_id), None, &ctx)
            .expect("diff asset");
        let body: serde_json::Value = serde_json::from_slice(&asset.bytes).unwrap();
        assert_eq!(body["rows"][1]["kind"], "change");
        assert_eq!(body["rows"][1]["left_line_no"], 1);
        assert_eq!(body["rows"][1]["right_text"], "乙改");
        assert_eq!(body["rows"][3]["kind"], "insert");
        assert_eq!(body["rows"][3]["right_line_no"], 3);

        // Cached: a second window reuses the single index.
        assert!(session.diff.lock().unwrap().is_some());
        // Exit releases it and the asset route expires.
        let closed = session.diff_window(args(true), &ctx).unwrap();
        assert_eq!(closed.total_rows, 0);
        assert!(session.diff.lock().unwrap().is_none());
        assert!(session
            .read_asset(&format!("diff-window/{}", meta.asset_id), None, &ctx)
            .is_err());

        // Encoding switch (content change) invalidates a fresh index.
        session.diff_window(args(false), &ctx).unwrap();
        assert!(session.diff.lock().unwrap().is_some());
        session.set_encoding("UTF-8").unwrap();
        assert!(session.diff.lock().unwrap().is_none());
    }
}
