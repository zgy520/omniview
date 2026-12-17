//! Whole-column work over an indexed CSV: ordering the rows by one column and summarizing one
//! column. Each reads every needed block once, away from the index, and stops between blocks
//! when cancelled.

use super::number::{CellReading, CellValue, ColumnEvidence, CsvNumberFormat, NumberRule};
use super::{CsvColumnStats, ScanPlan, Scanner, CHUNK};
use omniview_core::{AppError, CancelToken, TextCollator};
use std::cmp::Ordering;
use std::collections::HashSet;
use std::ops::ControlFlow;

/// A text cell is ordered by its first characters only.
const MAX_SORT_TEXT_CHARS: usize = 64;
/// Upper bound of one text sort key; a longer key is cut, which keeps the order of the part kept.
const MAX_SORT_TEXT_KEY_BYTES: usize = 128;
const MAX_STATS_UNIQUE_VALUES: usize = 100_000;
const MAX_STATS_UNIQUE_BYTES: usize = 8 * 1024 * 1024;
/// Slots of the cache that lets a repeated cell value reuse its sort key. A power of two.
const RECENT_KEYS: usize = 1024;

/// Reads `len` bytes of the document at an offset.
pub(crate) type ReadBytes<'a> = dyn FnMut(u64, usize) -> Result<Vec<u8>, AppError> + 'a;

/// One record inside the index: its block and its position in that block. The order of these
/// is the order of the records in the file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct RowRef {
    pub block_idx: u32,
    pub record_in_block: u16,
}

enum Cell<'a> {
    /// The trimmed text of the cell; empty when the record has no such column.
    Text(&'a str),
    /// The record is too large to be read back, so its cells are unknown.
    Oversized,
}

struct Visit<'a> {
    row: RowRef,
    /// Whether the record matches the filter of the index.
    matched: bool,
    cell: Cell<'a>,
}

fn cancelled() -> AppError {
    AppError::internal("csv_cancelled")
}

/// Calls `visit` with the cell of column `col` in every data record, in file order. Records
/// that do not match the filter are visited only when `include_unmatched` is set. `visit`
/// returns `Break` to stop the pass.
fn for_each_cell(
    plan: &ScanPlan,
    col: usize,
    has_header: bool,
    include_unmatched: bool,
    cancel: &CancelToken,
    read: &mut ReadBytes<'_>,
    mut visit: impl FnMut(Visit<'_>) -> ControlFlow<()>,
) -> Result<(), AppError> {
    for (block_idx, block) in plan.blocks.iter().enumerate() {
        if cancel.is_cancelled() {
            return Err(cancelled());
        }
        let has_match = block.end.matched != block.start.matched;
        if !has_match && !include_unmatched {
            continue;
        }
        let span = block.end.byte - block.start.byte;
        if span > CHUNK as u64 {
            // A block this large holds a single record.
            let is_header = has_header && block.start.record == 0;
            if has_match && !is_header {
                let stop = visit(Visit {
                    row: RowRef {
                        block_idx: block_idx as u32,
                        record_in_block: 0,
                    },
                    matched: true,
                    cell: Cell::Oversized,
                });
                if stop.is_break() {
                    return Ok(());
                }
            }
            continue;
        }
        let buf = read(block.start.byte, span as usize)?;
        if buf.len() != span as usize {
            return Err(AppError::internal("csv_changed"));
        }
        // Without a filter every record matches whatever its cells are, so only the column
        // asked for needs to be kept.
        let mut scanner = if plan.syntax.needle_folded.is_empty() {
            Scanner::for_column(block.start, col)
        } else {
            Scanner::at(block.start)
        };
        let mut in_block: u16 = 0;
        let mut stopped = false;
        scanner.scan(
            &buf,
            block.end.byte == plan.size,
            &plan.syntax,
            |pos, end, row, _| {
                let record_in_block = in_block;
                in_block = in_block.saturating_add(1);
                if stopped || (has_header && row.record == 0) {
                    return;
                }
                let matched = pos.matched != end.matched;
                if !matched && !include_unmatched {
                    return;
                }
                let text = row.cells.get(col).map_or("", |cell| cell.trim());
                stopped = visit(Visit {
                    row: RowRef {
                        block_idx: block_idx as u32,
                        record_in_block,
                    },
                    matched,
                    cell: Cell::Text(text),
                })
                .is_break();
            },
        );
        if stopped {
            return Ok(());
        }
    }
    if cancel.is_cancelled() {
        return Err(cancelled());
    }
    Ok(())
}

#[derive(Clone, Copy)]
enum SortKey {
    Number(f64),
    /// A collation key in the key arena.
    Text {
        off: u32,
        len: u16,
    },
}

#[derive(Clone, Copy)]
struct SortEntry {
    row: RowRef,
    key: SortKey,
}

/// A cell that is a number in both conventions with different values. Whether it is a number,
/// and which one, is known only once the whole column has been seen.
struct Undecided {
    entry: SortEntry,
    dot: f64,
    comma: f64,
    has_comma: bool,
}

/// Numbers before text; numbers by value, text by collation key.
fn compare_keys(a: SortKey, b: SortKey, arena: &[u8]) -> Ordering {
    match (a, b) {
        (SortKey::Number(x), SortKey::Number(y)) => x.total_cmp(&y),
        (SortKey::Number(_), SortKey::Text { .. }) => Ordering::Less,
        (SortKey::Text { .. }, SortKey::Number(_)) => Ordering::Greater,
        (SortKey::Text { off: ao, len: al }, SortKey::Text { off: bo, len: bl }) => {
            let a = &arena[ao as usize..ao as usize + al as usize];
            let b = &arena[bo as usize..bo as usize + bl as usize];
            a.cmp(b)
        }
    }
}

enum KeyError {
    OverBudget,
    Collation,
}

#[derive(Default)]
struct RecentKey {
    text: String,
    off: u32,
    len: u16,
    used: bool,
}

/// Collation keys of the text cells, stored back to back. A value that repeats, as category
/// columns do, is keyed once: the cache below hands the earlier key out again.
struct TextKeys<'a> {
    collator: &'a dyn TextCollator,
    arena: Vec<u8>,
    budget: usize,
    recent: Vec<RecentKey>,
}

impl<'a> TextKeys<'a> {
    fn new(collator: &'a dyn TextCollator, budget: usize) -> Self {
        Self {
            collator,
            arena: Vec::new(),
            budget,
            recent: (0..RECENT_KEYS).map(|_| RecentKey::default()).collect(),
        }
    }

    fn key(&mut self, text: &str) -> Result<SortKey, KeyError> {
        let prefix = match text.char_indices().nth(MAX_SORT_TEXT_CHARS) {
            Some((end, _)) => &text[..end],
            None => text,
        };
        // FNV-1a: the texts are short and the cache only has to be cheap, not well spread.
        let hash = prefix.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, b| {
            (hash ^ u64::from(b)).wrapping_mul(0x0000_0100_0000_01b3)
        });
        let slot = (hash as usize) & (RECENT_KEYS - 1);
        let recent = &self.recent[slot];
        if recent.used && recent.text == prefix {
            return Ok(SortKey::Text {
                off: recent.off,
                len: recent.len,
            });
        }
        let off = self.arena.len();
        if !self.collator.sort_key(prefix, &mut self.arena) {
            self.arena.truncate(off);
            return Err(KeyError::Collation);
        }
        let len = (self.arena.len() - off).min(MAX_SORT_TEXT_KEY_BYTES);
        self.arena.truncate(off + len);
        if self.arena.len() > self.budget || off > u32::MAX as usize {
            return Err(KeyError::OverBudget);
        }
        let recent = &mut self.recent[slot];
        recent.text.clear();
        recent.text.push_str(prefix);
        recent.off = off as u32;
        recent.len = len as u16;
        recent.used = true;
        Ok(SortKey::Text {
            off: off as u32,
            len: len as u16,
        })
    }
}

/// The rows of a table ordered by one column.
pub(crate) struct SortedRows {
    /// Rows with a value in ascending order, then rows without one in file order.
    ascending: Vec<RowRef>,
    /// How many rows have a value.
    with_value: usize,
    /// One bit per row with a value: set when its key differs from the key of the row before.
    group_starts: Vec<u64>,
    /// Whether any text was ordered, as opposed to numbers only.
    pub ordered_text: bool,
}

impl SortedRows {
    pub(crate) fn ascending(&self) -> &[RowRef] {
        &self.ascending
    }

    fn starts_group(&self, index: usize) -> bool {
        self.group_starts[index / 64] & (1 << (index % 64)) != 0
    }

    /// The descending order: the groups of equal keys in reverse, each group in file order as
    /// in the ascending order, and the rows without a value last again.
    pub(crate) fn descending(&self) -> Vec<RowRef> {
        let mut out = Vec::with_capacity(self.ascending.len());
        let mut end = self.with_value;
        while end > 0 {
            let mut start = end - 1;
            while !self.starts_group(start) {
                start -= 1;
            }
            out.extend_from_slice(&self.ascending[start..end]);
            end = start;
        }
        out.extend_from_slice(&self.ascending[self.with_value..]);
        out
    }
}

pub(crate) enum SortOutcome {
    Sorted(SortedRows),
    /// The table has more rows, or more key bytes, than a sort may hold.
    BudgetExceeded,
}

/// Orders the data rows that match the filter by column `col`.
///
/// Numbers come first, by value; then text, by the collator; rows with an empty cell come last.
/// Rows with equal keys keep their file order.
pub(crate) fn compute_sort(
    plan: &ScanPlan,
    col: usize,
    has_header: bool,
    format: CsvNumberFormat,
    collator: &dyn TextCollator,
    cancel: &CancelToken,
    read: &mut ReadBytes<'_>,
) -> Result<SortOutcome, AppError> {
    let data_rows = plan
        .matched_records
        .saturating_sub(u64::from(has_header && plan.first_record_matches));
    if data_rows > plan.max_sort_records as u64 {
        return Ok(SortOutcome::BudgetExceeded);
    }
    let fixed_rule = NumberRule::fixed(format);
    let mut keyed: Vec<SortEntry> = Vec::with_capacity(data_rows as usize);
    let mut without_value: Vec<RowRef> = Vec::new();
    let mut undecided: Vec<Undecided> = Vec::new();
    let mut evidence = ColumnEvidence::default();
    let mut keys = TextKeys::new(collator, plan.max_sort_key_bytes);
    let mut rows = 0usize;
    let mut failure: Option<KeyError> = None;

    // Under `auto` the rule of the column comes from all of its cells, whatever the filter.
    for_each_cell(
        plan,
        col,
        has_header,
        fixed_rule.is_none(),
        cancel,
        read,
        |visit| {
            let text = match visit.cell {
                Cell::Text(text) => text,
                Cell::Oversized => "",
            };
            let reading = (fixed_rule.is_none() && !text.is_empty()).then(|| {
                let reading = CellReading::of(text);
                evidence.observe(&reading);
                reading
            });
            if !visit.matched {
                return ControlFlow::Continue(());
            }
            if rows >= plan.max_sort_records {
                failure = Some(KeyError::OverBudget);
                return ControlFlow::Break(());
            }
            rows += 1;
            if text.is_empty() {
                without_value.push(visit.row);
                return ControlFlow::Continue(());
            }
            let number = match (fixed_rule, reading) {
                (Some(rule), _) => match rule.value(text) {
                    CellValue::Number(n) => Some(n),
                    CellValue::Ambiguous | CellValue::NotNumber => None,
                },
                (None, Some(reading)) if reading.ambiguous().is_none() => {
                    // A cell that reads one way is a number under every rule `auto` can still
                    // arrive at: its own presence excludes the rule that would make it text.
                    reading.dot.or(reading.comma)
                }
                (None, _) => None,
            };
            let key = match number {
                Some(n) => SortKey::Number(n),
                None => match keys.key(text) {
                    Ok(key) => key,
                    Err(error) => {
                        failure = Some(error);
                        return ControlFlow::Break(());
                    }
                },
            };
            let entry = SortEntry {
                row: visit.row,
                key,
            };
            match reading.and_then(|reading| reading.ambiguous()) {
                Some((dot, comma)) => undecided.push(Undecided {
                    entry,
                    dot,
                    comma,
                    has_comma: text.contains(','),
                }),
                None => keyed.push(entry),
            }
            ControlFlow::Continue(())
        },
    )?;
    match failure {
        Some(KeyError::OverBudget) => return Ok(SortOutcome::BudgetExceeded),
        Some(KeyError::Collation) => return Err(AppError::internal("csv_collation_failed")),
        None => {}
    }

    let rule = fixed_rule.unwrap_or_else(|| NumberRule::from_evidence(evidence));
    for cell in undecided {
        let reading = CellReading {
            dot: Some(cell.dot),
            comma: Some(cell.comma),
        };
        let mut entry = cell.entry;
        if let CellValue::Number(n) = rule.value_of(&reading, cell.has_comma) {
            entry.key = SortKey::Number(n);
        }
        keyed.push(entry);
    }

    let arena = keys.arena;
    keyed.sort_unstable_by(|a, b| {
        compare_keys(a.key, b.key, &arena).then_with(|| a.row.cmp(&b.row))
    });
    if cancel.is_cancelled() {
        return Err(cancelled());
    }

    let with_value = keyed.len();
    let mut group_starts = vec![0u64; with_value.div_ceil(64)];
    for index in 0..with_value {
        let starts = index == 0
            || compare_keys(keyed[index - 1].key, keyed[index].key, &arena) != Ordering::Equal;
        if starts {
            group_starts[index / 64] |= 1 << (index % 64);
        }
    }
    let ordered_text = keyed
        .iter()
        .any(|entry| matches!(entry.key, SortKey::Text { .. }));
    let mut ascending = Vec::with_capacity(with_value + without_value.len());
    ascending.extend(keyed.iter().map(|entry| entry.row));
    ascending.extend(without_value);
    Ok(SortOutcome::Sorted(SortedRows {
        ascending,
        with_value,
        group_starts,
        ordered_text,
    }))
}

/// Count, sum and range of some numbers.
#[derive(Clone, Copy, Default)]
struct Numbers {
    count: u64,
    sum: f64,
    min: Option<f64>,
    max: Option<f64>,
}

impl Numbers {
    fn add(&mut self, value: f64) {
        self.count += 1;
        self.sum += value;
        self.min = Some(self.min.map_or(value, |min| min.min(value)));
        self.max = Some(self.max.map_or(value, |max| max.max(value)));
    }

    fn merge(&mut self, other: &Numbers) {
        self.count += other.count;
        self.sum += other.sum;
        for value in [other.min, other.max].into_iter().flatten() {
            self.min = Some(self.min.map_or(value, |min| min.min(value)));
            self.max = Some(self.max.map_or(value, |max| max.max(value)));
        }
    }
}

/// Summarizes column `col` over the data rows that match the filter.
pub(crate) fn compute_stats(
    plan: &ScanPlan,
    col: usize,
    has_header: bool,
    format: CsvNumberFormat,
    cancel: &CancelToken,
    read: &mut ReadBytes<'_>,
) -> Result<CsvColumnStats, AppError> {
    let fixed_rule = NumberRule::fixed(format);
    let mut non_empty: u64 = 0;
    let mut unique: HashSet<String> = HashSet::new();
    let mut unique_bytes: usize = 0;
    let mut unique_capped = false;
    let mut evidence = ColumnEvidence::default();
    // Cells that are numbers whatever the rule of the column turns out to be.
    let mut numbers = Numbers::default();
    // Cells that read as two different numbers, kept apart until the rule is known: all of
    // them read with a decimal point, all of them read with a decimal comma, and those
    // without a comma read with a decimal point.
    let mut two_way_as_dot = Numbers::default();
    let mut two_way_as_comma = Numbers::default();
    let mut two_way_without_comma = Numbers::default();
    let mut two_way_with_comma: u64 = 0;

    for_each_cell(
        plan,
        col,
        has_header,
        fixed_rule.is_none(),
        cancel,
        read,
        |visit| {
            let Cell::Text(text) = visit.cell else {
                return ControlFlow::Continue(());
            };
            if text.is_empty() {
                return ControlFlow::Continue(());
            }
            let reading = fixed_rule.is_none().then(|| {
                let reading = CellReading::of(text);
                evidence.observe(&reading);
                reading
            });
            if !visit.matched {
                return ControlFlow::Continue(());
            }
            non_empty += 1;
            if !unique_capped && !unique.contains(text) {
                if unique.len() >= MAX_STATS_UNIQUE_VALUES
                    || unique_bytes + text.len() > MAX_STATS_UNIQUE_BYTES
                {
                    unique_capped = true;
                } else {
                    unique_bytes += text.len();
                    unique.insert(text.to_owned());
                }
            }
            match (fixed_rule, reading) {
                (Some(rule), _) => {
                    if let CellValue::Number(n) = rule.value(text) {
                        numbers.add(n);
                    }
                }
                (None, Some(reading)) => match reading.ambiguous() {
                    Some((dot, comma)) => {
                        two_way_as_dot.add(dot);
                        two_way_as_comma.add(comma);
                        if text.contains(',') {
                            two_way_with_comma += 1;
                        } else {
                            two_way_without_comma.add(dot);
                        }
                    }
                    None => {
                        if let Some(n) = reading.dot.or(reading.comma) {
                            numbers.add(n);
                        }
                    }
                },
                (None, None) => {}
            }
            ControlFlow::Continue(())
        },
    )?;

    let rule = fixed_rule.unwrap_or_else(|| NumberRule::from_evidence(evidence));
    let ambiguous = match rule {
        NumberRule::Dot => {
            numbers.merge(&two_way_as_dot);
            0
        }
        NumberRule::Comma => {
            numbers.merge(&two_way_as_comma);
            0
        }
        NumberRule::Mixed => two_way_as_dot.count,
        NumberRule::Unproven => {
            numbers.merge(&two_way_without_comma);
            two_way_with_comma
        }
    };
    Ok(CsvColumnStats {
        col_index: col,
        non_empty,
        unique: unique.len() as u64,
        unique_capped,
        is_numeric: numbers.count > 0 && numbers.count == non_empty,
        sum: numbers.sum,
        avg: if numbers.count > 0 {
            numbers.sum / numbers.count as f64
        } else {
            0.0
        },
        min: numbers.min,
        max: numbers.max,
        number_format: rule.reported_format(),
        ambiguous,
        mixed: rule.is_mixed(),
    })
}
