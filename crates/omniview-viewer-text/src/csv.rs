//! Read-only logical-record windows. The physical text index never depends on CSV syntax.
use crate::encoding::{decode_bytes_cow, resolve_encoding};
use crate::matcher::{contains_case_insensitive_with_buf, fold_pattern};
use encoding_rs::{Decoder, Encoding, UTF_16BE, UTF_16LE};
use omniview_core::{AppError, CancelToken};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering as CmpOrdering;
use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

const CHUNK: usize = 64 * 1024;
const STEP: usize = 2 * 1024 * 1024;
const ASSET_LIMIT: usize = 256 * 1024;
const CELL_BYTES: usize = 32 * 1024;
const MAX_COLS: usize = 512;
const DEFAULT_MAX_SORT_RECORDS: usize = 1_000_000;
const DEFAULT_MAX_SORT_KEY_BYTES: usize = 32 * 1024 * 1024;
const MAX_SORT_TEXT_KEY_BYTES: usize = 128;
const MAX_STATS_UNIQUE_VALUES: usize = 100_000;
const MAX_STATS_UNIQUE_BYTES: usize = 8 * 1024 * 1024;
static NEXT_ASSET: AtomicU64 = AtomicU64::new(1);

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
    Pending,
    Applied,
    BudgetExceeded,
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
}
impl Parser {
    fn push(&mut self, ch: char) {
        if self.bytes + ch.len_utf8() <= CELL_BYTES && self.fields.len() < MAX_COLS {
            self.cell.push(ch);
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
        let fields = std::mem::take(self);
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

fn parse_numeric_cell(raw: &str) -> Option<f64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if !trimmed.as_bytes().contains(&b',') {
        return trimmed.parse::<f64>().ok().filter(|n| n.is_finite());
    }
    if trimmed.len() > 128 {
        return None;
    }
    let mut cleaned = String::with_capacity(trimmed.len());
    for b in trimmed.bytes() {
        if b != b',' {
            cleaned.push(b as char);
        }
    }
    cleaned.parse::<f64>().ok().filter(|n| n.is_finite())
}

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
struct Block {
    start: Position,
    end: Position,
    partial: bool,
    oversized_records: u64,
}

#[derive(Clone, Copy)]
enum SortKey {
    Num(f64),
    Text { off: u32, len: u16 },
    Empty,
}

#[derive(Clone, Copy)]
struct SortEntry {
    block_idx: u32,
    record_in_block: u16,
    record: u64,
    key: SortKey,
}

#[derive(Clone, Copy)]
struct RowRef {
    block_idx: u32,
    record_in_block: u16,
}

struct CachedSort {
    col_index: usize,
    has_header: bool,
    status: CsvSortStatus,
    /// Sorted ascending non-empty row refs followed by empty row refs in original record order.
    entries: Vec<RowRef>,
    non_empty_count: usize,
}

impl CachedSort {
    fn entry_at(&self, idx: usize, dir: CsvSortDirection) -> Option<RowRef> {
        if idx >= self.entries.len() {
            return None;
        }
        match dir {
            CsvSortDirection::Asc => Some(self.entries[idx]),
            CsvSortDirection::Desc => {
                if idx < self.non_empty_count {
                    Some(self.entries[self.non_empty_count - 1 - idx])
                } else {
                    Some(self.entries[idx])
                }
            }
        }
    }
}

struct CachedColStats {
    col_index: usize,
    has_header: bool,
    stats: CsvColumnStats,
}

pub(crate) struct CsvIndex {
    revision: u64,
    syntax: Syntax,
    scanner: Scanner,
    blocks: Vec<Block>,
    header: Option<CsvRow>,
    partial: bool,
    skipped_oversized_records: u64,
    asset: Option<(String, Arc<[u8]>)>,
    sort_cache: Option<CachedSort>,
    stats_cache: Option<CachedColStats>,
    max_sort_records: usize,
    max_sort_key_bytes: usize,
}

impl CsvIndex {
    /// The last block may end at a synthetic EOF (including an unclosed field).
    /// Keep the completed prefix, but reparse that block and any pending record.
    pub fn appended(&mut self, rev: u64, old_size: u64) {
        self.revision = rev;
        self.asset = None;
        self.sort_cache = None;
        self.stats_cache = None;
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
            revision,
            syntax: Syntax::new(resolve_encoding(encoding), delim, needle),
            scanner: Scanner::at(Position::default()),
            blocks: Vec::new(),
            header: None,
            partial: false,
            skipped_oversized_records: 0,
            asset: None,
            sort_cache: None,
            stats_cache: None,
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

    fn ensure_sort_cache(
        &mut self,
        size: u64,
        col_index: usize,
        has_header: bool,
        cancel: &CancelToken,
        read: &mut impl FnMut(u64, usize) -> Result<Vec<u8>, AppError>,
    ) -> Result<CsvSortStatus, AppError> {
        if let Some(cached) = &self.sort_cache {
            if cached.col_index == col_index && cached.has_header == has_header {
                return Ok(cached.status);
            }
        }
        let check = || {
            if cancel.is_cancelled() {
                Err(AppError::internal("csv_cancelled"))
            } else {
                Ok(())
            }
        };
        let header_matches = self.header.as_ref().is_some_and(|r| self.syntax.matches(r));
        let estimated_rows = self
            .scanner
            .start
            .matched
            .saturating_sub(u64::from(has_header && header_matches));
        if estimated_rows as usize > self.max_sort_records {
            self.sort_cache = Some(CachedSort {
                col_index,
                has_header,
                status: CsvSortStatus::BudgetExceeded,
                entries: Vec::new(),
                non_empty_count: 0,
            });
            return Ok(CsvSortStatus::BudgetExceeded);
        }

        let cap = (estimated_rows as usize).min(self.max_sort_records);
        let mut non_empty: Vec<SortEntry> = Vec::with_capacity(cap);
        let mut empty: Vec<SortEntry> = Vec::new();
        let mut arena: Vec<u8> = Vec::new();
        let mut budget_exceeded = false;

        for block_idx in 0..self.blocks.len() {
            check()?;
            let block = &self.blocks[block_idx];
            if block.end.matched == block.start.matched {
                continue;
            }
            let span = block.end.byte - block.start.byte;
            if span > CHUNK as u64 {
                if !has_header || block.start.record != 0 {
                    if non_empty.len() + empty.len() >= self.max_sort_records {
                        budget_exceeded = true;
                        break;
                    }
                    empty.push(SortEntry {
                        block_idx: block_idx as u32,
                        record_in_block: 0,
                        record: block.start.record,
                        key: SortKey::Empty,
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
                |pos, end, row, _| {
                    let cur_local = local_idx;
                    local_idx = local_idx.saturating_add(1);
                    if budget_exceeded || pos.matched == end.matched {
                        return;
                    }
                    if has_header && row.record == 0 {
                        return;
                    }
                    if non_empty.len() + empty.len() >= self.max_sort_records {
                        budget_exceeded = true;
                        return;
                    }
                    let val = row.cells.get(col_index).map(|s| s.trim()).unwrap_or("");
                    if val.is_empty() {
                        empty.push(SortEntry {
                            block_idx: block_idx as u32,
                            record_in_block: cur_local,
                            record: row.record,
                            key: SortKey::Empty,
                        });
                    } else if let Some(num) = parse_numeric_cell(val) {
                        non_empty.push(SortEntry {
                            block_idx: block_idx as u32,
                            record_in_block: cur_local,
                            record: row.record,
                            key: SortKey::Num(num),
                        });
                    } else {
                        let off = arena.len();
                        let written = if val.is_ascii() {
                            let take_len = val.len().min(MAX_SORT_TEXT_KEY_BYTES);
                            if off + take_len > self.max_sort_key_bytes {
                                budget_exceeded = true;
                                return;
                            }
                            arena.extend(
                                val.as_bytes()[..take_len]
                                    .iter()
                                    .map(u8::to_ascii_lowercase),
                            );
                            take_len
                        } else {
                            let folded = fold_pattern(val);
                            let mut end_idx = folded.len().min(MAX_SORT_TEXT_KEY_BYTES);
                            while end_idx > 0 && !folded.is_char_boundary(end_idx) {
                                end_idx -= 1;
                            }
                            if off + end_idx > self.max_sort_key_bytes {
                                budget_exceeded = true;
                                return;
                            }
                            arena.extend_from_slice(&folded.as_bytes()[..end_idx]);
                            end_idx
                        };
                        if off > u32::MAX as usize {
                            budget_exceeded = true;
                            return;
                        }
                        non_empty.push(SortEntry {
                            block_idx: block_idx as u32,
                            record_in_block: cur_local,
                            record: row.record,
                            key: SortKey::Text {
                                off: off as u32,
                                len: written as u16,
                            },
                        });
                    }
                },
            );
            if budget_exceeded {
                break;
            }
        }
        check()?;
        if budget_exceeded {
            self.sort_cache = Some(CachedSort {
                col_index,
                has_header,
                status: CsvSortStatus::BudgetExceeded,
                entries: Vec::new(),
                non_empty_count: 0,
            });
            return Ok(CsvSortStatus::BudgetExceeded);
        }

        // Strict total order: numeric values first (ascending), then case-folded text,
        // with deterministic record number tie-breaking. Empty rows stay at the end.
        let arena_ref = &arena;
        non_empty.sort_unstable_by(|a, b| {
            let ord = match (a.key, b.key) {
                (SortKey::Num(x), SortKey::Num(y)) => x.total_cmp(&y),
                (SortKey::Num(_), SortKey::Text { .. }) => CmpOrdering::Less,
                (SortKey::Text { .. }, SortKey::Num(_)) => CmpOrdering::Greater,
                (SortKey::Text { off: ao, len: al }, SortKey::Text { off: bo, len: bl }) => {
                    let sa = &arena_ref[ao as usize..ao as usize + al as usize];
                    let sb = &arena_ref[bo as usize..bo as usize + bl as usize];
                    sa.cmp(sb)
                }
                _ => CmpOrdering::Equal,
            };
            ord.then_with(|| a.record.cmp(&b.record))
        });
        check()?;

        let non_empty_count = non_empty.len();
        let mut refs = Vec::with_capacity(non_empty_count + empty.len());
        refs.extend(non_empty.into_iter().map(|e| RowRef {
            block_idx: e.block_idx,
            record_in_block: e.record_in_block,
        }));
        refs.extend(empty.into_iter().map(|e| RowRef {
            block_idx: e.block_idx,
            record_in_block: e.record_in_block,
        }));
        drop(arena);
        self.sort_cache = Some(CachedSort {
            col_index,
            has_header,
            status: CsvSortStatus::Applied,
            entries: refs,
            non_empty_count,
        });
        Ok(CsvSortStatus::Applied)
    }

    fn ensure_col_stats(
        &mut self,
        size: u64,
        col_index: usize,
        has_header: bool,
        cancel: &CancelToken,
        read: &mut impl FnMut(u64, usize) -> Result<Vec<u8>, AppError>,
    ) -> Result<CsvColumnStats, AppError> {
        if let Some(cached) = &self.stats_cache {
            if cached.col_index == col_index && cached.has_header == has_header {
                return Ok(cached.stats.clone());
            }
        }
        let check = || {
            if cancel.is_cancelled() {
                Err(AppError::internal("csv_cancelled"))
            } else {
                Ok(())
            }
        };
        let mut non_empty: u64 = 0;
        let mut unique_set: HashSet<String> = HashSet::new();
        let mut unique_bytes: usize = 0;
        let mut unique_capped = false;
        let mut num_count: u64 = 0;
        let mut sum: f64 = 0.0;
        let mut min_val: Option<f64> = None;
        let mut max_val: Option<f64> = None;

        for block_idx in 0..self.blocks.len() {
            check()?;
            let block = &self.blocks[block_idx];
            if block.end.matched == block.start.matched {
                continue;
            }
            let span = block.end.byte - block.start.byte;
            if span > CHUNK as u64 {
                continue;
            }
            let buf = read(block.start.byte, span as usize)?;
            if buf.len() != span as usize {
                return Err(AppError::internal("csv_changed"));
            }
            Scanner::at(block.start).scan(
                &buf,
                block.end.byte == size,
                &self.syntax,
                |pos, end, row, _| {
                    if pos.matched == end.matched {
                        return;
                    }
                    if has_header && row.record == 0 {
                        return;
                    }
                    let val = row.cells.get(col_index).map(|s| s.trim()).unwrap_or("");
                    if val.is_empty() {
                        return;
                    }
                    non_empty += 1;
                    if !unique_capped && !unique_set.contains(val) {
                        if unique_set.len() >= MAX_STATS_UNIQUE_VALUES
                            || unique_bytes + val.len() > MAX_STATS_UNIQUE_BYTES
                        {
                            unique_capped = true;
                        } else {
                            unique_bytes += val.len();
                            unique_set.insert(val.to_owned());
                        }
                    }
                    if let Some(n) = parse_numeric_cell(val) {
                        num_count += 1;
                        sum += n;
                        min_val = Some(match min_val {
                            Some(cur) => cur.min(n),
                            None => n,
                        });
                        max_val = Some(match max_val {
                            Some(cur) => cur.max(n),
                            None => n,
                        });
                    }
                },
            );
        }
        check()?;
        let stats = CsvColumnStats {
            col_index,
            non_empty,
            unique: unique_set.len() as u64,
            unique_capped,
            is_numeric: num_count > 0 && num_count == non_empty,
            sum,
            avg: if num_count > 0 {
                sum / num_count as f64
            } else {
                0.0
            },
            min: min_val,
            max: max_val,
        };
        self.stats_cache = Some(CachedColStats {
            col_index,
            has_header,
            stats: stats.clone(),
        });
        Ok(stats)
    }

    pub fn window(
        &mut self,
        size: u64,
        args: &CsvWindowArgs,
        cancel: &CancelToken,
        mut read: impl FnMut(u64, usize) -> Result<Vec<u8>, AppError>,
    ) -> Result<CsvWindowMeta, AppError> {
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

        let sort_request = match (args.sort_col, args.sort_dir) {
            (Some(col), Some(dir)) => Some((col, dir)),
            _ => None,
        };
        let sort_status = match sort_request {
            None => CsvSortStatus::None,
            Some(_) if !complete => CsvSortStatus::Pending,
            Some((col, _)) => self.ensure_sort_cache(size, col, has_header, cancel, &mut read)?,
        };

        let col_stats = match args.stats_col {
            Some(col) if complete => {
                Some(self.ensure_col_stats(size, col, has_header, cancel, &mut read)?)
            }
            _ => None,
        };

        let mut body = CsvWindowBody {
            header: self.header.clone(),
            rows: Vec::new(),
        };
        let mut left =
            ASSET_LIMIT - serde_json::to_vec(&body).expect("csv header").len() - 128 * 128;

        let start = if let (Some((_, dir)), CsvSortStatus::Applied) = (sort_request, sort_status) {
            let cached = self.sort_cache.as_ref().expect("sort cache present");
            let total_sorted = cached.entries.len() as u64;
            let wanted = if total_sorted == 0 {
                0
            } else {
                args.start.min(total_sorted - 1)
            };
            let take_end = ((wanted as usize).saturating_add(count)).min(cached.entries.len());
            let slice_len = take_end.saturating_sub(wanted as usize);
            let mut by_block: BTreeMap<u32, Vec<(usize, u16)>> = BTreeMap::new();
            for slot in 0..slice_len {
                if let Some(entry) = cached.entry_at(wanted as usize + slot, dir) {
                    by_block
                        .entry(entry.block_idx)
                        .or_default()
                        .push((slot, entry.record_in_block));
                }
            }
            let mut slots: Vec<Option<CsvRow>> = vec![None; slice_len];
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
        Ok(CsvWindowMeta {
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
        })
    }
}

#[cfg(test)]
mod tests;
