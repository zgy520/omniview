//! Read-only logical-record windows. The physical text index never depends on CSV syntax.
mod column;
mod number;

use crate::encoding::{decode_bytes_cow, resolve_encoding};
use crate::matcher::{contains_case_insensitive_with_buf, fold_pattern};
pub(crate) use column::ReadBytes;
use column::{compute_sort, compute_stats, RowRef, SortOutcome, SortedRows};
use encoding_rs::{Decoder, Encoding, UTF_16BE, UTF_16LE};
pub use number::CsvNumberFormat;
use omniview_core::{AppError, CancelToken, CollationKind, CollationService};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

const CHUNK: usize = 64 * 1024;
const STEP: usize = 2 * 1024 * 1024;
const ASSET_LIMIT: usize = 256 * 1024;
const CELL_BYTES: usize = 32 * 1024;
const MAX_COLS: usize = 512;
const DEFAULT_MAX_SORT_RECORDS: usize = 1_000_000;
const DEFAULT_MAX_SORT_KEY_BYTES: usize = 32 * 1024 * 1024;
static NEXT_ASSET: AtomicU64 = AtomicU64::new(1);
static NEXT_INDEX: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum CsvSortDirection {
    Asc,
    Desc,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum CsvSortStatus {
    #[default]
    None,
    /// The table is still being indexed or sorted; the window is in file order meanwhile.
    Pending,
    Applied,
    BudgetExceeded,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum CsvStatsStatus {
    /// No column statistics were asked for.
    #[default]
    None,
    /// The table is still being indexed or the column summarized; `col_stats` is null meanwhile.
    Pending,
    Ready,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct CsvColumnStats {
    pub col_index: usize,
    pub non_empty: u64,
    pub unique: u64,
    pub unique_capped: bool,
    pub is_numeric: bool,
    pub sum: f64,
    pub avg: f64,
    pub min: Option<f64>,
    pub max: Option<f64>,
    /// How the numbers of the column were read: `dot_decimal` or `comma_decimal`, never `auto`.
    pub number_format: CsvNumberFormat,
    /// Cells left out of the numbers because they read as two different values, like `1,234`,
    /// and nothing in the column decides between them. Zero under an explicit format.
    pub ambiguous: u64,
    /// Under `auto`: the column has cells that read only with a decimal point and cells that
    /// read only with a decimal comma.
    pub mixed: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct CsvWindowArgs {
    pub start: u64,
    pub source_line: Option<u64>,
    pub count: usize,
    pub delimiter: char,
    pub filter: String,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub sort_col: Option<usize>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub sort_dir: Option<CsvSortDirection>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub has_header: Option<bool>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub stats_col: Option<usize>,
    /// How numbers are written in this file, for sorting and statistics. Defaults to `auto`.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub number_format: Option<CsvNumberFormat>,
    /// BCP 47 tag of the language whose order sorts text, normally the interface language.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub collation_locale: Option<String>,
}
impl CsvWindowArgs {
    pub const ACTION: &'static str = "text.csv_window";
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct CsvWindowMeta {
    pub start: u64,
    pub total_records: u64,
    pub matched_records: u64,
    pub header_matches: bool,
    pub complete: bool,
    pub partial: bool,
    pub scanned_bytes: u64,
    pub asset_id: String,
    #[serde(default)]
    pub skipped_oversized_records: u64,
    #[serde(default)]
    pub sort_status: CsvSortStatus,
    #[serde(default)]
    pub col_stats: Option<CsvColumnStats>,
    #[serde(default)]
    pub stats_status: CsvStatsStatus,
    /// What ordered the text of an applied sort; null when no text was ordered.
    #[serde(default)]
    pub collation: Option<CollationKind>,
}

#[derive(Clone, Debug, Serialize, Default)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct CsvRow {
    pub record: u64,
    pub line: u64,
    pub byte_offset: u64,
    pub cells: Vec<String>,
    pub incomplete: bool,
}
#[derive(Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct CsvWindowBody {
    pub header: Option<CsvRow>,
    pub rows: Vec<CsvRow>,
}

#[derive(Clone, Copy, Default, Debug)]
struct Position {
    byte: u64,
    line: u64,
    record: u64,
    matched: u64,
}

#[derive(Default, PartialEq, Eq)]
enum Field {
    #[default]
    Start,
    Plain,
    Quoted,
    AfterQuote,
}

#[derive(Default)]
struct Parser {
    state: Field,
    fields: Vec<String>,
    cell: String,
    bytes: usize,
    partial: bool,
    oversized: bool,
    cr: bool,
    /// When set, only the text of this column is kept; every other cell comes out empty.
    /// Records, lines and limits are counted exactly as when all cells are kept.
    only_col: Option<usize>,
}
impl Parser {
    fn push(&mut self, ch: char) {
        if self.bytes + ch.len_utf8() <= CELL_BYTES && self.fields.len() < MAX_COLS {
            if self.only_col.is_none_or(|col| col == self.fields.len()) {
                self.cell.push(ch);
            }
            self.bytes += ch.len_utf8();
        } else {
            self.partial = true;
            self.oversized = true;
        }
    }
    fn end_field(&mut self) {
        if self.fields.len() < MAX_COLS {
            self.fields.push(std::mem::take(&mut self.cell));
        } else {
            self.partial = true;
            self.oversized = true;
        }
        self.state = Field::Start;
    }
    fn text(&mut self, text: &str, delim: char) {
        for ch in text.chars() {
            if self.cr {
                self.push('\r');
                self.cr = false;
            }
            if ch == '\r' {
                self.cr = true;
                continue;
            }
            if ch == '"' {
                match self.state {
                    Field::Start => self.state = Field::Quoted,
                    Field::Quoted => self.state = Field::AfterQuote,
                    Field::AfterQuote => {
                        self.push('"');
                        self.state = Field::Quoted;
                    }
                    Field::Plain => self.push('"'),
                }
            } else if ch == delim && self.state != Field::Quoted {
                self.end_field();
            } else {
                if self.state == Field::AfterQuote {
                    self.partial = true;
                }
                if self.state != Field::Quoted {
                    self.state = Field::Plain;
                }
                self.push(ch);
            }
        }
    }
    fn boundary(&mut self, eof: bool, pos: Position) -> Option<(CsvRow, bool)> {
        if self.cr && (self.state == Field::Quoted || eof) {
            self.push('\r');
        }
        self.cr = false;
        if self.state == Field::Quoted && !eof {
            self.push('\n');
            return None;
        }
        self.partial |= self.state == Field::Quoted;
        self.end_field();
        let only_col = self.only_col;
        let fields = std::mem::take(self);
        self.only_col = only_col;
        Some((
            CsvRow {
                record: pos.record,
                line: pos.line,
                byte_offset: pos.byte,
                cells: fields.fields,
                incomplete: fields.partial,
            },
            fields.oversized,
        ))
    }
}

struct Scanner {
    start: Position,
    cursor: u64,
    line: u64,
    parser: Parser,
    decoder: Option<Decoder>,
    scratch: String,
    match_scratch: String,
}
impl Scanner {
    fn at(start: Position) -> Self {
        Self {
            start,
            cursor: start.byte,
            line: start.line,
            parser: Parser::default(),
            decoder: None,
            scratch: String::new(),
            match_scratch: String::new(),
        }
    }

    /// A scanner that keeps the text of one column only, for passes that read nothing else.
    /// The other cells come out empty, so it must not be used with a filter, which looks at
    /// every cell.
    fn for_column(start: Position, col: usize) -> Self {
        let mut scanner = Self::at(start);
        scanner.parser.only_col = Some(col);
        scanner
    }

    // Raw LF is unambiguous in the supported ASCII-compatible encodings; UTF-16 uses
    // aligned code units. Decode each physical line as the text viewer does, keeping
    // decoder state across byte chunks and CSV field state across physical lines.
    fn scan(
        &mut self,
        mut raw: &[u8],
        eof: bool,
        syntax: &Syntax,
        mut emit: impl FnMut(Position, Position, CsvRow, bool),
    ) {
        let wide = syntax.enc == UTF_16LE || syntax.enc == UTF_16BE;
        let newline = if syntax.enc == UTF_16LE {
            [10, 0]
        } else {
            [0, 10]
        };
        while !raw.is_empty() {
            let lf = if wide {
                raw.as_chunks::<2>()
                    .0
                    .iter()
                    .position(|p| *p == newline)
                    .map(|i| 2 * i)
            } else {
                memchr::memchr(b'\n', raw)
            };
            let n = lf.unwrap_or(raw.len());
            let final_segment = lf.is_some() || eof;
            if final_segment && self.decoder.is_none() {
                let s = decode_bytes_cow(&raw[..n], syntax.enc, self.cursor == 0);
                self.parser.text(&s, syntax.delim);
            } else {
                let decoder = self.decoder.get_or_insert_with(|| {
                    if self.cursor == 0 {
                        syntax.enc.new_decoder_with_bom_removal()
                    } else {
                        syntax.enc.new_decoder_without_bom_handling()
                    }
                });
                self.scratch.clear();
                self.scratch
                    .reserve(decoder.max_utf8_buffer_length(n).expect("bounded chunk"));
                let (_, consumed, _) =
                    decoder.decode_to_string(&raw[..n], &mut self.scratch, final_segment);
                debug_assert_eq!(consumed, n);
                self.parser.text(&self.scratch, syntax.delim);
                if final_segment {
                    self.decoder = None;
                }
            }
            let consumed = n + if lf.is_some() {
                if wide {
                    2
                } else {
                    1
                }
            } else {
                0
            };
            self.cursor += consumed as u64;
            raw = &raw[consumed..];
            if lf.is_some() || eof {
                self.line += 1;
                if let Some((mut row, mut oversized)) =
                    self.parser.boundary(lf.is_none(), self.start)
                {
                    // Oversized raw records are represented by a single skippable span.
                    // Never allocate/replay a giant record on random seeks.
                    if self.cursor - self.start.byte > CHUNK as u64 {
                        row.incomplete = true;
                        row.cells.clear();
                        oversized = true;
                    }
                    let hit = syntax.matches_with_buf(&row, &mut self.match_scratch);
                    let next = Position {
                        byte: self.cursor,
                        line: self.line,
                        record: self.start.record + 1,
                        matched: self.start.matched + u64::from(hit),
                    };
                    emit(self.start, next, row, oversized);
                    self.start = next;
                }
            }
        }
        // A quoted LF immediately before EOF is content, not a record terminator.
        if eof && self.cursor > self.start.byte {
            let (mut row, mut oversized) = self.parser.boundary(true, self.start).expect("EOF");
            if self.cursor - self.start.byte > CHUNK as u64 {
                row.incomplete = true;
                row.cells.clear();
                oversized = true;
            }
            let hit = syntax.matches_with_buf(&row, &mut self.match_scratch);
            let next = Position {
                byte: self.cursor,
                line: self.line + 1,
                record: self.start.record + 1,
                matched: self.start.matched + u64::from(hit),
            };
            emit(self.start, next, row, oversized);
            self.start = next;
        }
    }
}

#[derive(Clone)]
struct Syntax {
    enc: &'static Encoding,
    delim: char,
    needle: String,
    needle_folded: String,
    ascii_needle_lower: Option<Vec<u8>>,
}
impl Syntax {
    fn new(enc: &'static Encoding, delim: char, needle: String) -> Self {
        let (needle_folded, ascii_needle_lower) = if needle.is_empty() {
            (String::new(), None)
        } else if needle.is_ascii() {
            let low = needle.to_ascii_lowercase();
            let bytes = low.as_bytes().to_vec();
            (low, Some(bytes))
        } else {
            (fold_pattern(&needle), None)
        };
        Self {
            enc,
            delim,
            needle,
            needle_folded,
            ascii_needle_lower,
        }
    }

    fn matches(&self, row: &CsvRow) -> bool {
        let mut scratch = String::new();
        self.matches_with_buf(row, &mut scratch)
    }

    fn matches_with_buf(&self, row: &CsvRow, scratch: &mut String) -> bool {
        if self.needle_folded.is_empty() {
            return true;
        }
        row.cells.iter().any(|c| {
            contains_case_insensitive_with_buf(
                c,
                &self.needle_folded,
                self.ascii_needle_lower.as_deref(),
                scratch,
            )
        })
    }
}

#[derive(Clone, Copy)]
struct Block {
    start: Position,
    end: Position,
    partial: bool,
    oversized_records: u64,
}

/// What a whole-column pass needs from the index, detached from it so that the pass can run
/// while the index keeps serving windows.
#[derive(Clone)]
pub(crate) struct ScanPlan {
    blocks: Vec<Block>,
    syntax: Syntax,
    size: u64,
    /// Records that match the filter, the first record included.
    matched_records: u64,
    /// Whether the first record matches the filter.
    first_record_matches: bool,
    max_sort_records: usize,
    max_sort_key_bytes: usize,
}

/// What a sort depends on. The direction is not part of it: one sort serves both.
#[derive(Clone, Debug, PartialEq, Eq)]
struct SortSpec {
    col: usize,
    has_header: bool,
    format: CsvNumberFormat,
    locale: String,
}

/// What the statistics of a column depend on.
#[derive(Clone, Debug, PartialEq, Eq)]
struct StatsSpec {
    col: usize,
    has_header: bool,
    format: CsvNumberFormat,
}

enum SortState {
    Sorted {
        rows: SortedRows,
        /// The descending order, made the first time it is asked for.
        descending: Option<Vec<RowRef>>,
        collation: CollationKind,
    },
    BudgetExceeded,
}

impl SortState {
    fn new(outcome: SortOutcome, collation: CollationKind) -> Self {
        match outcome {
            SortOutcome::Sorted(rows) => Self::Sorted {
                rows,
                descending: None,
                collation,
            },
            SortOutcome::BudgetExceeded => Self::BudgetExceeded,
        }
    }

    fn status(&self) -> CsvSortStatus {
        match self {
            Self::Sorted { .. } => CsvSortStatus::Applied,
            Self::BudgetExceeded => CsvSortStatus::BudgetExceeded,
        }
    }

    /// What ordered the text, when any text was ordered.
    fn text_collation(&self) -> Option<CollationKind> {
        match self {
            Self::Sorted {
                rows, collation, ..
            } if rows.ordered_text => Some(*collation),
            _ => None,
        }
    }

    fn order(&mut self, dir: CsvSortDirection) -> Option<&[RowRef]> {
        match self {
            Self::Sorted {
                rows, descending, ..
            } => Some(match dir {
                CsvSortDirection::Asc => rows.ascending(),
                CsvSortDirection::Desc => descending
                    .get_or_insert_with(|| rows.descending())
                    .as_slice(),
            }),
            Self::BudgetExceeded => None,
        }
    }
}

/// A value derived from the whole table for one request: computed, being computed, or failed.
struct Derived<S, V> {
    ready: Option<(S, V)>,
    running: Option<(S, CancelToken)>,
    /// A computation that ran outside a request and failed. The next request for the same
    /// thing reports the failure, once.
    failed: Option<S>,
}

impl<S: PartialEq, V> Derived<S, V> {
    fn new() -> Self {
        Self {
            ready: None,
            running: None,
            failed: None,
        }
    }

    fn ready(&self, spec: &S) -> Option<&V> {
        self.ready
            .as_ref()
            .filter(|(ready, _)| ready == spec)
            .map(|(_, value)| value)
    }

    fn is_running(&self, spec: &S) -> bool {
        matches!(&self.running, Some((running, _)) if running == spec)
    }

    /// Cancels the computation in progress, if any.
    fn stop(&mut self) {
        if let Some((_, cancel)) = self.running.take() {
            cancel.cancel();
        }
    }

    fn clear(&mut self) {
        self.stop();
        self.ready = None;
        self.failed = None;
    }

    /// Makes `spec` the computation in progress. What was computed for another request is
    /// dropped: only one result is kept.
    fn start(&mut self, spec: S) -> CancelToken {
        self.clear();
        let cancel = CancelToken::new();
        self.running = Some((spec, cancel.clone()));
        cancel
    }

    fn take_failure(&mut self, spec: &S) -> bool {
        if self.failed.as_ref() == Some(spec) {
            self.failed = None;
            true
        } else {
            false
        }
    }

    /// Records the end of a computation, unless another one has replaced it meanwhile.
    fn finish(&mut self, spec: S, result: Result<V, AppError>) {
        if !self.is_running(&spec) {
            return;
        }
        self.running = None;
        match result {
            Ok(value) => self.ready = Some((spec, value)),
            Err(_) => self.failed = Some(spec),
        }
    }
}

/// How a window request gets a sort or statistics that are not computed yet.
pub(crate) enum Heavy<'a> {
    /// Compute them before answering.
    Inline(&'a CollationService),
    /// Answer `pending` and hand the work back to the caller, to run away from the index.
    Deferred,
}

/// Identifies the index, and the content revision, that some work was started for.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Ticket {
    index: u64,
    revision: u64,
}

enum WorkKind {
    Sort(SortSpec),
    Stats(StatsSpec),
}

/// A sort or the statistics of a column, to be computed away from the index.
pub(crate) struct Work {
    ticket: Ticket,
    plan: ScanPlan,
    cancel: CancelToken,
    kind: WorkKind,
}

enum WorkResult {
    Sort(SortSpec, Result<SortState, AppError>),
    Stats(StatsSpec, Result<CsvColumnStats, AppError>),
}

/// The result of [`Work`], to be handed back to the index with [`CsvIndex::finish`].
pub(crate) struct Finished {
    ticket: Ticket,
    result: WorkResult,
}

impl Work {
    /// Cancelled when the index stops wanting this work.
    pub(crate) fn cancel_token(&self) -> CancelToken {
        self.cancel.clone()
    }

    pub(crate) fn run(self, collation: &CollationService, read: &mut ReadBytes<'_>) -> Finished {
        let result = match self.kind {
            WorkKind::Sort(spec) => {
                let resolved = collation.collator(&spec.locale);
                let result = compute_sort(
                    &self.plan,
                    spec.col,
                    spec.has_header,
                    spec.format,
                    resolved.collator.as_ref(),
                    &self.cancel,
                    read,
                )
                .map(|outcome| SortState::new(outcome, resolved.kind));
                WorkResult::Sort(spec, result)
            }
            WorkKind::Stats(spec) => {
                let result = compute_stats(
                    &self.plan,
                    spec.col,
                    spec.has_header,
                    spec.format,
                    &self.cancel,
                    read,
                );
                WorkResult::Stats(spec, result)
            }
        };
        Finished {
            ticket: self.ticket,
            result,
        }
    }
}

/// A window of records, and the work its request started.
pub(crate) struct WindowOutcome {
    pub meta: CsvWindowMeta,
    pub work: Vec<Work>,
}

pub(crate) struct CsvIndex {
    /// Distinguishes this index from the one that replaces it.
    id: u64,
    revision: u64,
    syntax: Syntax,
    scanner: Scanner,
    blocks: Vec<Block>,
    header: Option<CsvRow>,
    partial: bool,
    skipped_oversized_records: u64,
    asset: Option<(String, Arc<[u8]>)>,
    sort: Derived<SortSpec, SortState>,
    stats: Derived<StatsSpec, CsvColumnStats>,
    max_sort_records: usize,
    max_sort_key_bytes: usize,
}

impl Drop for CsvIndex {
    fn drop(&mut self) {
        // Work started for this index has nowhere left to deliver its result.
        self.sort.stop();
        self.stats.stop();
    }
}

impl CsvIndex {
    /// The last block may end at a synthetic EOF (including an unclosed field).
    /// Keep the completed prefix, but reparse that block and any pending record.
    pub fn appended(&mut self, rev: u64, old_size: u64) {
        self.revision = rev;
        self.asset = None;
        self.sort.clear();
        self.stats.clear();
        if self.scanner.cursor == old_size {
            if let Some(last) = self.blocks.pop() {
                self.scanner = Scanner::at(last.start);
                if last.start.record == 0 {
                    self.header = None;
                }
                self.partial = self.blocks.iter().any(|b| b.partial);
                self.skipped_oversized_records =
                    self.blocks.iter().map(|b| b.oversized_records).sum();
            }
        }
    }
    pub fn new(revision: u64, encoding: &str, delim: char, needle: String) -> Self {
        Self {
            id: NEXT_INDEX.fetch_add(1, Ordering::Relaxed),
            revision,
            syntax: Syntax::new(resolve_encoding(encoding), delim, needle),
            scanner: Scanner::at(Position::default()),
            blocks: Vec::new(),
            header: None,
            partial: false,
            skipped_oversized_records: 0,
            asset: None,
            sort: Derived::new(),
            stats: Derived::new(),
            max_sort_records: DEFAULT_MAX_SORT_RECORDS,
            max_sort_key_bytes: DEFAULT_MAX_SORT_KEY_BYTES,
        }
    }
    pub fn same(&self, rev: u64, delim: char, needle: &str) -> bool {
        self.revision == rev && self.syntax.delim == delim && self.syntax.needle == needle
    }
    pub fn asset(&self, rev: u64, id: &str) -> Option<Arc<[u8]>> {
        self.asset
            .as_ref()
            .filter(|(key, _)| self.revision == rev && key == id)
            .map(|(_, v)| Arc::clone(v))
    }

    fn ticket(&self) -> Ticket {
        Ticket {
            index: self.id,
            revision: self.revision,
        }
    }

    fn plan(&self, size: u64) -> ScanPlan {
        ScanPlan {
            blocks: self.blocks.clone(),
            syntax: self.syntax.clone(),
            size,
            matched_records: self.scanner.start.matched,
            first_record_matches: self.header.as_ref().is_some_and(|r| self.syntax.matches(r)),
            max_sort_records: self.max_sort_records,
            max_sort_key_bytes: self.max_sort_key_bytes,
        }
    }

    /// Takes in the result of work this index handed out. A result for content, or for a
    /// request, that has since been replaced is dropped.
    pub fn finish(&mut self, finished: Finished) {
        if finished.ticket != self.ticket() {
            return;
        }
        match finished.result {
            WorkResult::Sort(spec, result) => self.sort.finish(spec, result),
            WorkResult::Stats(spec, result) => self.stats.finish(spec, result),
        }
    }

    /// The status of the sort `spec` once the table is fully indexed, computing or starting
    /// the sort when there is none.
    fn ensure_sort(
        &mut self,
        size: u64,
        spec: &SortSpec,
        heavy: &Heavy<'_>,
        cancel: &CancelToken,
        read: &mut ReadBytes<'_>,
        work: &mut Vec<Work>,
    ) -> Result<CsvSortStatus, AppError> {
        if let Some(state) = self.sort.ready(spec) {
            return Ok(state.status());
        }
        if self.sort.take_failure(spec) {
            return Err(AppError::internal("csv_sort_failed"));
        }
        match heavy {
            Heavy::Inline(collation) => {
                self.sort.clear();
                let resolved = collation.collator(&spec.locale);
                let outcome = compute_sort(
                    &self.plan(size),
                    spec.col,
                    spec.has_header,
                    spec.format,
                    resolved.collator.as_ref(),
                    cancel,
                    read,
                )?;
                let state = SortState::new(outcome, resolved.kind);
                let status = state.status();
                self.sort.ready = Some((spec.clone(), state));
                Ok(status)
            }
            Heavy::Deferred => {
                if !self.sort.is_running(spec) {
                    let cancel = self.sort.start(spec.clone());
                    work.push(Work {
                        ticket: self.ticket(),
                        plan: self.plan(size),
                        cancel,
                        kind: WorkKind::Sort(spec.clone()),
                    });
                }
                Ok(CsvSortStatus::Pending)
            }
        }
    }

    /// The statistics `spec` once the table is fully indexed, or `None` while they are being
    /// computed elsewhere.
    fn ensure_stats(
        &mut self,
        size: u64,
        spec: &StatsSpec,
        heavy: &Heavy<'_>,
        cancel: &CancelToken,
        read: &mut ReadBytes<'_>,
        work: &mut Vec<Work>,
    ) -> Result<Option<CsvColumnStats>, AppError> {
        if let Some(stats) = self.stats.ready(spec) {
            return Ok(Some(stats.clone()));
        }
        if self.stats.take_failure(spec) {
            return Err(AppError::internal("csv_stats_failed"));
        }
        match heavy {
            Heavy::Inline(_) => {
                self.stats.clear();
                let stats = compute_stats(
                    &self.plan(size),
                    spec.col,
                    spec.has_header,
                    spec.format,
                    cancel,
                    read,
                )?;
                self.stats.ready = Some((spec.clone(), stats.clone()));
                Ok(Some(stats))
            }
            Heavy::Deferred => {
                if !self.stats.is_running(spec) {
                    let cancel = self.stats.start(spec.clone());
                    work.push(Work {
                        ticket: self.ticket(),
                        plan: self.plan(size),
                        cancel,
                        kind: WorkKind::Stats(spec.clone()),
                    });
                }
                Ok(None)
            }
        }
    }

    /// Advances the index by a bounded step and returns a window of records.
    ///
    /// A sort or statistics are answered once the whole table is indexed. With
    /// [`Heavy::Deferred`] they are not computed here: the request is answered `pending`, with
    /// the window in file order, and the returned work computes them. The caller runs that work
    /// and passes its result to [`CsvIndex::finish`]; a later request then finds them ready.
    pub fn window(
        &mut self,
        size: u64,
        args: &CsvWindowArgs,
        cancel: &CancelToken,
        heavy: Heavy<'_>,
        mut read: impl FnMut(u64, usize) -> Result<Vec<u8>, AppError>,
    ) -> Result<WindowOutcome, AppError> {
        let first = self.scanner.cursor == 0;
        let until = size.min(
            self.scanner
                .cursor
                .saturating_add(if first { CHUNK } else { STEP } as u64),
        );
        let check = || {
            if cancel.is_cancelled() {
                Err(AppError::internal("csv_cancelled"))
            } else {
                Ok(())
            }
        };
        check()?;
        while self.scanner.cursor < until {
            check()?;
            let offset = self.scanner.cursor;
            let n = (until - offset).min(CHUNK as u64) as usize;
            let buf = read(offset, n)?;
            if buf.len() != n {
                return Err(AppError::internal("csv_changed"));
            }
            self.scanner.scan(
                &buf,
                offset + n as u64 == size,
                &self.syntax,
                |start, end, row, oversized| {
                    let partial = row.incomplete;
                    if row.incomplete {
                        self.partial = true;
                    }
                    if oversized {
                        self.skipped_oversized_records += 1;
                    }
                    if row.record == 0 {
                        self.header = Some(row);
                    }
                    if let Some(last) = self.blocks.last_mut() {
                        if end.byte - last.start.byte <= CHUNK as u64
                            && end.record - last.start.record <= 256
                        {
                            last.end = end;
                            last.partial |= partial;
                            last.oversized_records += u64::from(oversized);
                            return;
                        }
                    }
                    self.blocks.push(Block {
                        start,
                        end,
                        partial,
                        oversized_records: u64::from(oversized),
                    });
                },
            );
        }
        let total = self.scanner.start;
        let count = args.count.clamp(1, 128);
        let complete = self.scanner.cursor == size;
        let has_header = args.has_header.unwrap_or(true);
        let header_matches = self.header.as_ref().is_some_and(|r| self.syntax.matches(r));
        let format = args.number_format.unwrap_or_default();
        let mut work = Vec::new();

        let sort_request = match (args.sort_col, args.sort_dir) {
            (Some(col), Some(dir)) => Some((
                SortSpec {
                    col,
                    has_header,
                    format,
                    locale: args.collation_locale.clone().unwrap_or_default(),
                },
                dir,
            )),
            _ => None,
        };
        let sort_status = match &sort_request {
            None => {
                // Nobody is waiting for the sort any more.
                self.sort.stop();
                CsvSortStatus::None
            }
            Some(_) if !complete => CsvSortStatus::Pending,
            Some((spec, _)) => {
                self.ensure_sort(size, spec, &heavy, cancel, &mut read, &mut work)?
            }
        };

        let stats_request = args.stats_col.map(|col| StatsSpec {
            col,
            has_header,
            format,
        });
        let (stats_status, col_stats) = match &stats_request {
            None => {
                self.stats.stop();
                (CsvStatsStatus::None, None)
            }
            Some(_) if !complete => (CsvStatsStatus::Pending, None),
            Some(spec) => {
                match self.ensure_stats(size, spec, &heavy, cancel, &mut read, &mut work)? {
                    Some(stats) => (CsvStatsStatus::Ready, Some(stats)),
                    None => (CsvStatsStatus::Pending, None),
                }
            }
        };

        let mut body = CsvWindowBody {
            header: self.header.clone(),
            rows: Vec::new(),
        };
        let mut left =
            ASSET_LIMIT - serde_json::to_vec(&body).expect("csv header").len() - 128 * 128;

        let applied = match (&sort_request, sort_status) {
            (Some((spec, dir)), CsvSortStatus::Applied) => self
                .sort
                .ready
                .as_mut()
                .filter(|(ready, _)| ready == spec)
                .map(|(_, state)| (state.text_collation(), state.order(*dir))),
            _ => None,
        };
        let (collation, order) = match applied {
            Some((collation, Some(order))) => (collation, Some(order)),
            _ => (None, None),
        };

        let start = if let Some(order) = order {
            let total_sorted = order.len() as u64;
            // `source_line` is a physical line, including continuations inside
            // quoted records. Replay just its index block, then locate the
            // corresponding RowRef in the already bounded sort permutation.
            let mut requested = args.start;
            if let Some(line) = args.source_line {
                let block_idx = self.blocks.partition_point(|b| b.end.line <= line);
                if let Some(block) = self.blocks.get(block_idx) {
                    let span = block.end.byte - block.start.byte;
                    if span <= CHUNK as u64 {
                        let buf = read(block.start.byte, span as usize)?;
                        if buf.len() != span as usize {
                            return Err(AppError::internal("csv_changed"));
                        }
                        let mut target = None;
                        Scanner::at(block.start).scan(
                            &buf,
                            block.end.byte == size,
                            &self.syntax,
                            |pos, end, _, _| {
                                if pos.line <= line && line < end.line {
                                    target = Some(RowRef {
                                        block_idx: block_idx as u32,
                                        record_in_block: (pos.record - block.start.record) as u16,
                                    });
                                }
                            },
                        );
                        if let Some(target) = target {
                            for (index, row) in order.iter().enumerate() {
                                if index % 4096 == 0 {
                                    check()?;
                                }
                                if *row == target {
                                    requested = index as u64;
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            let wanted = if total_sorted == 0 {
                0
            } else {
                requested.min(total_sorted - 1)
            };
            let take_end = ((wanted as usize).saturating_add(count)).min(order.len());
            let slice = &order[(wanted as usize).min(take_end)..take_end];
            let mut by_block: BTreeMap<u32, Vec<(usize, u16)>> = BTreeMap::new();
            for (slot, row) in slice.iter().enumerate() {
                by_block
                    .entry(row.block_idx)
                    .or_default()
                    .push((slot, row.record_in_block));
            }
            let mut slots: Vec<Option<CsvRow>> = vec![None; slice.len()];
            for (block_idx, targets) in by_block {
                check()?;
                let block = &self.blocks[block_idx as usize];
                let span = block.end.byte - block.start.byte;
                if span > CHUNK as u64 {
                    for (slot, _) in targets {
                        slots[slot] = Some(CsvRow {
                            record: block.start.record,
                            line: block.start.line,
                            byte_offset: block.start.byte,
                            incomplete: true,
                            ..Default::default()
                        });
                    }
                    continue;
                }
                let buf = read(block.start.byte, span as usize)?;
                if buf.len() != span as usize {
                    return Err(AppError::internal("csv_changed"));
                }
                let mut local_idx: u16 = 0;
                Scanner::at(block.start).scan(
                    &buf,
                    block.end.byte == size,
                    &self.syntax,
                    |_, _, row, _| {
                        let cur_local = local_idx;
                        local_idx = local_idx.saturating_add(1);
                        for &(slot, wanted_local) in &targets {
                            if cur_local == wanted_local {
                                slots[slot] = Some(row.clone());
                            }
                        }
                    },
                );
            }
            for mut row in slots.into_iter().flatten() {
                let used = serde_json::to_vec(&row).expect("csv row").len() + 1;
                if used > left {
                    row.cells.clear();
                    row.incomplete = true;
                } else {
                    left -= used;
                }
                body.rows.push(row);
            }
            wanted
        } else {
            let mut wanted = args.start;
            if complete && args.source_line.is_none() {
                wanted = wanted.min(total.matched.saturating_sub(1));
            }
            let mut anchor = args.source_line.map(|n| {
                if complete {
                    n.min(total.line.saturating_sub(1))
                } else {
                    n
                }
            });
            let mut index = self
                .blocks
                .partition_point(|b| anchor.map_or(b.end.matched <= wanted, |ln| b.end.line <= ln));
            let mut start = wanted;
            while let Some(block) = self.blocks.get(index) {
                check()?;
                let mut take = |pos: Position, end: Position, mut row: CsvRow, _: bool| {
                    if let Some(line) = anchor {
                        if line >= end.line {
                            return;
                        }
                        anchor = None;
                        wanted = pos.matched;
                        start = wanted;
                    }
                    if pos.matched < wanted
                        || pos.matched == end.matched
                        || body.rows.len() == count
                    {
                        return;
                    }
                    let used = serde_json::to_vec(&row).expect("csv row").len() + 1;
                    if used > left {
                        row.cells.clear();
                        row.incomplete = true;
                    } else {
                        left -= used;
                    }
                    body.rows.push(row);
                };
                let span = block.end.byte - block.start.byte;
                if span > CHUNK as u64 {
                    take(
                        block.start,
                        block.end,
                        CsvRow {
                            record: block.start.record,
                            line: block.start.line,
                            byte_offset: block.start.byte,
                            incomplete: true,
                            ..Default::default()
                        },
                        true,
                    );
                } else {
                    let buf = read(block.start.byte, span as usize)?;
                    if buf.len() != span as usize {
                        return Err(AppError::internal("csv_changed"));
                    }
                    Scanner::at(block.start).scan(&buf, block.end.byte == size, &self.syntax, take);
                }
                if body.rows.len() == count {
                    break;
                }
                // Binary skip even a very wide gap between two matching records.
                index += 1;
                index +=
                    self.blocks[index..].partition_point(|b| b.end.matched == block.end.matched);
            }
            start
        };

        let bytes = serde_json::to_vec(&body).expect("csv window");
        if bytes.len() > ASSET_LIMIT {
            return Err(AppError::internal("csv_window_budget"));
        }
        check()?;
        let id = NEXT_ASSET.fetch_add(1, Ordering::Relaxed).to_string();
        self.asset = Some((id.clone(), Arc::from(bytes)));
        Ok(WindowOutcome {
            meta: CsvWindowMeta {
                start,
                total_records: total.record,
                matched_records: total.matched,
                header_matches,
                complete,
                partial: self.partial,
                scanned_bytes: self.scanner.cursor,
                asset_id: id,
                skipped_oversized_records: self.skipped_oversized_records,
                sort_status,
                col_stats,
                stats_status,
                collation,
            },
            work,
        })
    }
}

#[cfg(test)]
mod tests;
