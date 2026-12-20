//! Read-only text diff (TXT-04, ADR-019 §3).
//!
//! Control plane (`text.diff_window`) carries only metadata; the window body
//! travels as raw bytes over `omniview-asset://localhost/text/{doc_id}/diff-window/{asset_id}`,
//! mirroring `text.csv_window`. Zero merge/edit/write-back surface exists here.
//!
//! Algorithm: encoding + line-ending (LF/CRLF/CR) normalization, common
//! prefix/suffix trim, `u32` line-hash pre-compression, then a Myers O(ND)
//! search bounded to `D <= 8192` and a Hirschberg-style linear-space
//! middle-snake bisection for reconstruction. `CancelToken` is polled every
//! 256 steps. Budgets: each side `<= 4 MiB` and `<= 50_000` lines (bounded
//! prefix fallback, `too_large`), NUL content is `binary_rejected`, a window
//! is at most 200 rows and one displayed line at most 4_096 chars.

use crate::encoding::decode_bytes;
use omniview_core::{AppError, CancelToken};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

pub const MAX_DIFF_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_DIFF_LINES: usize = 50_000;
pub const MAX_EDIT_DISTANCE: usize = 8_192;
pub const DIFF_WINDOW_ROWS: usize = 200;
pub const MAX_DISPLAY_CHARS: usize = 4_096;
pub const MAX_INLINE_CHARS: usize = 2_048;
/// Hard step budget for the bounded Myers search; exceeding it degrades to
/// `partial_fallback` instead of burning unbounded CPU on pathological input.
const MAX_SEARCH_STEPS: u64 = 96_000_000;
const CANCEL_CHECK_EVERY: u64 = 256;
static NEXT_ASSET: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum DiffStatus {
    Ok,
    TooLarge,
    PartialFallback,
    BinaryRejected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum DiffRowKind {
    Equal,
    Delete,
    Insert,
    /// Paired delete+insert aligned on one row (side-by-side replace).
    Change,
}

#[derive(Debug, Deserialize, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct DiffWindowArgs {
    /// Right-hand source as a normalized `ResourceUri` (open tab, disk file or
    /// `memory://ephemeral/` clipboard text). Omit only with `close: true`.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub right_uri: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub start: u64,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub count: usize,
    /// Release the session's single `CachedDiffIndex` (exit compare mode).
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub close: bool,
}
impl DiffWindowArgs {
    pub const ACTION: &'static str = "text.diff_window";
}

/// Unicode-scalar `[start, end)` span inside one displayed line.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct DiffInlineSpan {
    pub start: usize,
    pub end: usize,
}

/// Inline spans for one paired change row of the requested window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct DiffRowInline {
    /// Absolute diff-row index.
    pub row: u64,
    pub left: Vec<DiffInlineSpan>,
    pub right: Vec<DiffInlineSpan>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct DiffWindowMeta {
    pub status: DiffStatus,
    pub start: u64,
    pub total_rows: u64,
    pub left_lines: u64,
    pub right_lines: u64,
    pub edit_distance: u64,
    pub added: u64,
    pub removed: u64,
    pub unchanged: u64,
    /// Left/right source exceeded the byte or line budget; only a bounded
    /// prefix was compared. Never silently presented as a complete diff.
    pub truncated_left: bool,
    pub truncated_right: bool,
    /// `D > 8192` (or the step budget ran out): prefix/suffix + block
    /// delete/insert fallback rows are returned instead of a minimal diff.
    pub partial_fallback: bool,
    pub asset_id: String,
    /// Absolute row indices where each change block starts (navigation),
    /// capped at `MAX_EDIT_DISTANCE` entries.
    pub change_starts: Vec<u64>,
    pub inline_spans: Vec<DiffRowInline>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct DiffRow {
    pub kind: DiffRowKind,
    /// Original 0-based physical line numbers; null on the absent side.
    pub left_line_no: Option<u64>,
    pub right_line_no: Option<u64>,
    pub left_text: Option<String>,
    pub right_text: Option<String>,
    pub left_truncated: bool,
    pub right_truncated: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct DiffWindowBody {
    pub rows: Vec<DiffRow>,
}

/// One decoded, normalized side ready for comparison.
pub struct DiffSide {
    pub lines: Vec<String>,
    pub truncated: bool,
    pub binary: bool,
}

/// Decodes a bounded byte prefix and splits it into normalized lines.
///
/// `bytes` may hold one byte past the budget so truncation is detectable;
/// `total_bytes` is the source size when known. A byte-capped prefix drops
/// its final partial line; a line-capped side keeps the first
/// `MAX_DIFF_LINES` lines. Either cap sets `truncated`.
pub fn prepare_side(bytes: &[u8], total_bytes: Option<u64>, encoding: &str) -> DiffSide {
    let byte_truncated = bytes.len() > MAX_DIFF_BYTES
        || total_bytes.is_some_and(|total| total > MAX_DIFF_BYTES as u64);
    let prefix = &bytes[..bytes.len().min(MAX_DIFF_BYTES)];
    let text = decode_bytes(prefix, encoding, true);
    if text.contains('\0') {
        return DiffSide {
            lines: Vec::new(),
            truncated: byte_truncated,
            binary: true,
        };
    }
    // Cap during splitting: 4 MiB of tiny lines must not allocate millions
    // of strings before the 50k-line budget is applied.
    let mut lines = split_lines_limited(&text, MAX_DIFF_LINES + 1);
    let mut truncated = byte_truncated;
    if byte_truncated && !text.is_empty() && !ends_with_line_ending(&text) {
        // The byte cap cut the last line (possibly mid-character): drop it
        // rather than diffing a fabricated partial line.
        lines.pop();
    }
    if lines.len() > MAX_DIFF_LINES {
        lines.truncate(MAX_DIFF_LINES);
        truncated = true;
    }
    DiffSide {
        lines,
        truncated,
        binary: false,
    }
}

fn ends_with_line_ending(text: &str) -> bool {
    text.ends_with('\n') || text.ends_with('\r')
}

/// Splits on LF, CRLF or CR. A trailing line ending does not create an extra
/// empty line; interior empty lines are preserved with their line numbers.
pub fn split_lines(text: &str) -> Vec<String> {
    split_lines_limited(text, usize::MAX)
}

fn split_lines_limited(text: &str, limit: usize) -> Vec<String> {
    let mut lines = Vec::new();
    let mut start = 0usize;
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'\n' => {
                lines.push(text[start..i].to_string());
                if lines.len() >= limit {
                    return lines;
                }
                i += 1;
                start = i;
            }
            b'\r' => {
                lines.push(text[start..i].to_string());
                if lines.len() >= limit {
                    return lines;
                }
                i += if bytes.get(i + 1) == Some(&b'\n') {
                    2
                } else {
                    1
                };
                start = i;
            }
            _ => i += 1,
        }
    }
    if start < bytes.len() {
        lines.push(text[start..].to_string());
    } else if text.is_empty() {
        // An empty file has zero lines; "" vs "\n" therefore diffs as one
        // inserted empty line, matching physical line numbering elsewhere.
    }
    lines
}

fn line_hash(line: &str) -> u32 {
    // FNV-1a over bytes plus length; equality is always verified on the
    // string itself, so a hash collision can only cost a comparison.
    let mut hash: u32 = 0x811c_9dc5 ^ (line.len() as u32).wrapping_mul(0x0100_0193);
    for &b in line.as_bytes() {
        hash ^= u32::from(b);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Op {
    Equal(usize, usize),
    Delete(usize),
    Insert(usize),
}

struct CancelCheck<'a> {
    token: &'a CancelToken,
    steps: u64,
}
impl CancelCheck<'_> {
    fn step(&mut self) -> Result<(), AppError> {
        self.steps += 1;
        if self.steps.is_multiple_of(CANCEL_CHECK_EVERY) && self.token.is_cancelled() {
            return Err(AppError::internal("diff_cancelled"));
        }
        Ok(())
    }
    fn check_now(&self) -> Result<(), AppError> {
        if self.token.is_cancelled() {
            Err(AppError::internal("diff_cancelled"))
        } else {
            Ok(())
        }
    }
}

trait DiffSeq {
    fn eq_at(&self, other: &Self, i: usize, j: usize) -> bool;
}

struct Lines<'a> {
    text: &'a [String],
    hash: Vec<u32>,
}
impl DiffSeq for Lines<'_> {
    fn eq_at(&self, other: &Self, i: usize, j: usize) -> bool {
        self.hash[i] == other.hash[j] && self.text[i] == other.text[j]
    }
}

impl DiffSeq for [char] {
    fn eq_at(&self, other: &Self, i: usize, j: usize) -> bool {
        self[i] == other[j]
    }
}

const MAX_BISECT_DEPTH: usize = 64;

/// Bounded Myers O(ND) distance search. Returns `None` when the distance
/// exceeds `MAX_EDIT_DISTANCE` or the step budget runs out (partial fallback).
fn bounded_distance(
    a: &Lines<'_>,
    b: &Lines<'_>,
    a_range: (usize, usize),
    b_range: (usize, usize),
    check: &mut CancelCheck<'_>,
) -> Result<Option<usize>, AppError> {
    let n = a_range.1 - a_range.0;
    let m = b_range.1 - b_range.0;
    if n.abs_diff(m) > MAX_EDIT_DISTANCE {
        return Ok(None);
    }
    let max_d = MAX_EDIT_DISTANCE.min(n + m);
    let offset = max_d as i64 + 1;
    let mut v = vec![0i64; 2 * max_d + 3];
    for d in 0..=max_d {
        let mut k = -(d as i64);
        while k <= d as i64 {
            check.step()?;
            if check.steps > MAX_SEARCH_STEPS {
                return Ok(None);
            }
            let idx = (k + offset) as usize;
            let mut x = if k == -(d as i64) || (k != d as i64 && v[idx - 1] < v[idx + 1]) {
                v[idx + 1]
            } else {
                v[idx - 1] + 1
            };
            let mut y = x - k;
            while (x as usize) < n
                && (y as usize) < m
                && a.eq_at(b, a_range.0 + x as usize, b_range.0 + y as usize)
            {
                x += 1;
                y += 1;
                check.step()?;
                if check.steps > MAX_SEARCH_STEPS {
                    return Ok(None);
                }
            }
            v[idx] = x;
            if x as usize >= n && y as usize >= m {
                return Ok(Some(d));
            }
            k += 2;
        }
    }
    Ok(None)
}

/// Hirschberg-style linear-space middle-snake bisection (Myers). Appends ops
/// for `a[a0..a1]` vs `b[b0..b1]`; recursion depth is O(log D) in practice
/// and bounded by the degenerate-split guard below.
#[allow(clippy::too_many_arguments)]
fn bisect<S: DiffSeq + ?Sized>(
    a: &S,
    b: &S,
    a0: usize,
    a1: usize,
    b0: usize,
    b1: usize,
    depth: usize,
    ops: &mut Vec<Op>,
    check: &mut CancelCheck<'_>,
) -> Result<bool, AppError> {
    // Common prefix / suffix trim at every level.
    let (mut a0, mut b0, mut a1, mut b1) = (a0, b0, a1, b1);
    let mut prefix = 0usize;
    while a0 + prefix < a1 && b0 + prefix < b1 && a.eq_at(b, a0 + prefix, b0 + prefix) {
        prefix += 1;
        check.step()?;
    }
    for t in 0..prefix {
        ops.push(Op::Equal(a0 + t, b0 + t));
    }
    a0 += prefix;
    b0 += prefix;
    let mut suffix = 0usize;
    while suffix < a1 - a0 && suffix < b1 - b0 && a.eq_at(b, a1 - 1 - suffix, b1 - 1 - suffix) {
        suffix += 1;
        check.step()?;
    }
    a1 -= suffix;
    b1 -= suffix;

    let finish = |ops: &mut Vec<Op>| {
        for t in 0..suffix {
            ops.push(Op::Equal(a1 + t, b1 + t));
        }
    };
    let n = a1 - a0;
    let m = b1 - b0;
    if n == 0 {
        for j in 0..m {
            ops.push(Op::Insert(b0 + j));
        }
        finish(ops);
        return Ok(false);
    }
    if m == 0 {
        for i in 0..n {
            ops.push(Op::Delete(a0 + i));
        }
        finish(ops);
        return Ok(false);
    }
    if depth >= MAX_BISECT_DEPTH || check.steps > MAX_SEARCH_STEPS {
        for i in 0..n {
            ops.push(Op::Delete(a0 + i));
        }
        for j in 0..m {
            ops.push(Op::Insert(b0 + j));
        }
        finish(ops);
        return Ok(true);
    }

    let max_d = (n + m).div_ceil(2);
    let offset = max_d as i64 + 1;
    let vlen = 2 * max_d + 3;
    let mut v1 = vec![-1i64; vlen];
    let mut v2 = vec![-1i64; vlen];
    v1[(offset + 1) as usize] = 0;
    v2[(offset + 1) as usize] = 0;
    let delta = n as i64 - m as i64;
    let front = delta % 2 != 0;
    let (mut k1_start, mut k1_end, mut k2_start, mut k2_end) = (0i64, 0i64, 0i64, 0i64);
    let mut split: Option<(usize, usize)> = None;
    let mut budget_hit = false;

    'search: for d in 0..=max_d as i64 {
        let mut k = -d + k1_start;
        while k <= d - k1_end {
            check.step()?;
            if check.steps > MAX_SEARCH_STEPS {
                budget_hit = true;
                break 'search;
            }
            let ko = (offset + k) as usize;
            let mut x = if k == -d || (k != d && v1[ko - 1] < v1[ko + 1]) {
                v1[ko + 1]
            } else {
                v1[ko - 1] + 1
            };
            let mut y = x - k;
            let (xs, ys) = (x, y);
            while (x as usize) < n
                && (y as usize) < m
                && a.eq_at(b, a0 + x as usize, b0 + y as usize)
            {
                x += 1;
                y += 1;
                check.step()?;
                if check.steps > MAX_SEARCH_STEPS {
                    budget_hit = true;
                    break 'search;
                }
            }
            v1[ko] = x;
            if x as usize > n {
                k1_end += 2;
            } else if y as usize > m {
                k1_start += 2;
            } else if front {
                let k2o = offset + delta - k;
                if k2o >= 0 && (k2o as usize) < vlen && v2[k2o as usize] != -1 {
                    let x2 = n as i64 - v2[k2o as usize];
                    if x >= x2 {
                        split = Some((xs.max(0) as usize, ys.max(0) as usize));
                        break 'search;
                    }
                }
            }
            k += 2;
        }
        let mut k = -d + k2_start;
        while k <= d - k2_end {
            check.step()?;
            if check.steps > MAX_SEARCH_STEPS {
                budget_hit = true;
                break 'search;
            }
            let ko = (offset + k) as usize;
            let mut x = if k == -d || (k != d && v2[ko - 1] < v2[ko + 1]) {
                v2[ko + 1]
            } else {
                v2[ko - 1] + 1
            };
            let mut y = x - k;
            let (xs, ys) = (x, y);
            while (x as usize) < n
                && (y as usize) < m
                && a.eq_at(b, a0 + n - 1 - x as usize, b0 + m - 1 - y as usize)
            {
                x += 1;
                y += 1;
                check.step()?;
                if check.steps > MAX_SEARCH_STEPS {
                    budget_hit = true;
                    break 'search;
                }
            }
            v2[ko] = x;
            if x as usize > n {
                k2_end += 2;
            } else if y as usize > m {
                k2_start += 2;
            } else if !front {
                let k1o = offset + delta - k;
                if k1o >= 0 && (k1o as usize) < vlen && v1[k1o as usize] != -1 {
                    let x1 = v1[k1o as usize];
                    let x2 = n as i64 - x;
                    if x1 >= x2 {
                        split = Some((
                            (n as i64 - xs).clamp(0, n as i64) as usize,
                            (m as i64 - ys).clamp(0, m as i64) as usize,
                        ));
                        break 'search;
                    }
                }
            }
            k += 2;
        }
    }
    // Release scratch vectors before recursing so peak memory stays linear.
    drop((v1, v2));

    let degraded = if budget_hit {
        for i in 0..n {
            ops.push(Op::Delete(a0 + i));
        }
        for j in 0..m {
            ops.push(Op::Insert(b0 + j));
        }
        true
    } else {
        match split {
            Some((sx, sy)) if !(sx == 0 && sy == 0) && !(sx == n && sy == m) => {
                let d1 = bisect(a, b, a0, a0 + sx, b0, b0 + sy, depth + 1, ops, check)?;
                let d2 = bisect(a, b, a0 + sx, a1, b0 + sy, b1, depth + 1, ops, check)?;
                d1 || d2
            }
            _ => {
                ops.push(Op::Delete(a0));
                bisect(a, b, a0 + 1, a1, b0, b1, depth + 1, ops, check)?
            }
        }
    };
    finish(ops);
    Ok(degraded)
}

#[derive(Debug, Clone, Copy)]
struct RowIndex {
    kind: DiffRowKind,
    left: Option<u32>,
    right: Option<u32>,
}

/// The single diff index a session may retain; dropped on exit, close,
/// external change (`content_changed`) or memory trim.
pub struct CachedDiffIndex {
    pub right_uri: String,
    pub content_rev: u64,
    /// `(size_bytes, modified_at)` of the right source at compute time.
    pub right_stat: (Option<u64>, Option<i64>),
    status: DiffStatus,
    left: Vec<String>,
    right: Vec<String>,
    rows: Vec<RowIndex>,
    edit_distance: u64,
    added: u64,
    removed: u64,
    unchanged: u64,
    truncated_left: bool,
    truncated_right: bool,
    partial_fallback: bool,
    change_starts: Vec<u64>,
    asset: Option<(String, Arc<[u8]>)>,
}

impl CachedDiffIndex {
    pub fn compute(
        right_uri: String,
        content_rev: u64,
        right_stat: (Option<u64>, Option<i64>),
        left: DiffSide,
        right: DiffSide,
        cancel: &CancelToken,
    ) -> Result<Self, AppError> {
        let truncated_left = left.truncated;
        let truncated_right = right.truncated;
        if left.binary || right.binary {
            return Ok(Self {
                right_uri,
                content_rev,
                right_stat,
                status: DiffStatus::BinaryRejected,
                left: Vec::new(),
                right: Vec::new(),
                rows: Vec::new(),
                edit_distance: 0,
                added: 0,
                removed: 0,
                unchanged: 0,
                truncated_left,
                truncated_right,
                partial_fallback: false,
                change_starts: Vec::new(),
                asset: None,
            });
        }
        let a = Lines {
            hash: left.lines.iter().map(|l| line_hash(l)).collect(),
            text: &left.lines,
        };
        let b = Lines {
            hash: right.lines.iter().map(|l| line_hash(l)).collect(),
            text: &right.lines,
        };
        let mut check = CancelCheck {
            token: cancel,
            steps: 0,
        };
        check.check_now()?;
        // Trim first so the bounded search only pays for the changed middle.
        let (n, m) = (left.lines.len(), right.lines.len());
        let mut prefix = 0usize;
        while prefix < n && prefix < m && a.eq_at(&b, prefix, prefix) {
            prefix += 1;
            check.step()?;
        }
        let mut suffix = 0usize;
        while suffix < n - prefix
            && suffix < m - prefix
            && a.eq_at(&b, n - 1 - suffix, m - 1 - suffix)
        {
            suffix += 1;
            check.step()?;
        }
        let distance = bounded_distance(
            &a,
            &b,
            (prefix, n - suffix),
            (prefix, m - suffix),
            &mut check,
        )?;
        let mut ops: Vec<Op> = Vec::new();
        let mut partial_fallback = distance.is_none();
        if partial_fallback {
            for t in 0..prefix {
                ops.push(Op::Equal(t, t));
            }
            for i in prefix..n - suffix {
                ops.push(Op::Delete(i));
            }
            for j in prefix..m - suffix {
                ops.push(Op::Insert(j));
            }
            for t in 0..suffix {
                ops.push(Op::Equal(n - suffix + t, m - suffix + t));
            }
        } else {
            partial_fallback = bisect(&a, &b, 0, n, 0, m, 0, &mut ops, &mut check)?;
        }
        check.check_now()?;

        // Align consecutive delete/insert blocks into paired change rows.
        let mut rows: Vec<RowIndex> = Vec::with_capacity(ops.len());
        let (mut added, mut removed, mut unchanged) = (0u64, 0u64, 0u64);
        let mut i = 0usize;
        while i < ops.len() {
            match ops[i] {
                Op::Equal(li, ri) => {
                    unchanged += 1;
                    rows.push(RowIndex {
                        kind: DiffRowKind::Equal,
                        left: Some(li as u32),
                        right: Some(ri as u32),
                    });
                    i += 1;
                }
                Op::Delete(_) | Op::Insert(_) => {
                    let mut dels = Vec::new();
                    let mut inss = Vec::new();
                    while i < ops.len() {
                        match ops[i] {
                            Op::Delete(li) => dels.push(li),
                            Op::Insert(ri) => inss.push(ri),
                            Op::Equal(..) => break,
                        }
                        i += 1;
                    }
                    removed += dels.len() as u64;
                    added += inss.len() as u64;
                    let paired = dels.len().min(inss.len());
                    for t in 0..paired {
                        rows.push(RowIndex {
                            kind: DiffRowKind::Change,
                            left: Some(dels[t] as u32),
                            right: Some(inss[t] as u32),
                        });
                    }
                    for &li in &dels[paired..] {
                        rows.push(RowIndex {
                            kind: DiffRowKind::Delete,
                            left: Some(li as u32),
                            right: None,
                        });
                    }
                    for &ri in &inss[paired..] {
                        rows.push(RowIndex {
                            kind: DiffRowKind::Insert,
                            left: None,
                            right: Some(ri as u32),
                        });
                    }
                }
            }
        }
        let mut change_starts = Vec::new();
        let mut in_change = false;
        for (idx, row) in rows.iter().enumerate() {
            let changed = row.kind != DiffRowKind::Equal;
            if changed && !in_change && change_starts.len() < MAX_EDIT_DISTANCE {
                change_starts.push(idx as u64);
            }
            in_change = changed;
        }
        let status = if truncated_left || truncated_right {
            DiffStatus::TooLarge
        } else if partial_fallback {
            DiffStatus::PartialFallback
        } else {
            DiffStatus::Ok
        };
        Ok(Self {
            right_uri,
            content_rev,
            right_stat,
            status,
            edit_distance: added + removed,
            left: left.lines,
            right: right.lines,
            rows,
            added,
            removed,
            unchanged,
            truncated_left,
            truncated_right,
            partial_fallback,
            change_starts,
            asset: None,
        })
    }

    pub fn asset(&self, id: &str) -> Option<Arc<[u8]>> {
        self.asset
            .as_ref()
            .filter(|(key, _)| key == id)
            .map(|(_, bytes)| Arc::clone(bytes))
    }

    /// Builds one window (control metadata + raw-byte body asset).
    pub fn window(&mut self, start: u64, count: usize) -> DiffWindowMeta {
        let count = count.clamp(1, DIFF_WINDOW_ROWS);
        let total = self.rows.len() as u64;
        let start = start.min(total);
        let end = (start as usize + count).min(self.rows.len());
        let mut body_rows = Vec::with_capacity(end - start as usize);
        let mut inline_spans = Vec::new();
        for idx in start as usize..end {
            let row = self.rows[idx];
            let (left_text, left_truncated) = match row.left {
                Some(li) => {
                    let (text, truncated) = clip(&self.left[li as usize]);
                    (Some(text), truncated)
                }
                None => (None, false),
            };
            let (right_text, right_truncated) = match row.right {
                Some(ri) => {
                    let (text, truncated) = clip(&self.right[ri as usize]);
                    (Some(text), truncated)
                }
                None => (None, false),
            };
            if row.kind == DiffRowKind::Change {
                if let (Some(li), Some(ri)) = (row.left, row.right) {
                    let l = &self.left[li as usize];
                    let r = &self.right[ri as usize];
                    if l.chars().count() <= MAX_INLINE_CHARS
                        && r.chars().count() <= MAX_INLINE_CHARS
                    {
                        let (left, right) = inline_spans_for(l, r);
                        if !left.is_empty() || !right.is_empty() {
                            inline_spans.push(DiffRowInline {
                                row: idx as u64,
                                left,
                                right,
                            });
                        }
                    }
                }
            }
            body_rows.push(DiffRow {
                kind: row.kind,
                left_line_no: row.left.map(u64::from),
                right_line_no: row.right.map(u64::from),
                left_text,
                right_text,
                left_truncated,
                right_truncated,
            });
        }
        let bytes = serde_json::to_vec(&DiffWindowBody { rows: body_rows })
            .expect("diff window body serialization");
        let id = NEXT_ASSET.fetch_add(1, Ordering::Relaxed).to_string();
        self.asset = Some((id.clone(), Arc::from(bytes)));
        DiffWindowMeta {
            status: self.status,
            start,
            total_rows: total,
            left_lines: self.left.len() as u64,
            right_lines: self.right.len() as u64,
            edit_distance: self.edit_distance,
            added: self.added,
            removed: self.removed,
            unchanged: self.unchanged,
            truncated_left: self.truncated_left,
            truncated_right: self.truncated_right,
            partial_fallback: self.partial_fallback,
            asset_id: id,
            change_starts: self.change_starts.clone(),
            inline_spans,
        }
    }

    /// Metadata for a released index (`close: true`): no asset is served.
    pub fn closed_meta() -> DiffWindowMeta {
        DiffWindowMeta {
            status: DiffStatus::Ok,
            start: 0,
            total_rows: 0,
            left_lines: 0,
            right_lines: 0,
            edit_distance: 0,
            added: 0,
            removed: 0,
            unchanged: 0,
            truncated_left: false,
            truncated_right: false,
            partial_fallback: false,
            asset_id: String::new(),
            change_starts: Vec::new(),
            inline_spans: Vec::new(),
        }
    }
}

fn clip(line: &str) -> (String, bool) {
    let mut chars = line.chars();
    let clipped: String = chars.by_ref().take(MAX_DISPLAY_CHARS).collect();
    (clipped, chars.next().is_some())
}

/// Unicode-scalar inline spans for a paired change. Common scalar prefix /
/// suffix are trimmed first; a bounded char-level Myers bisection refines
/// the middle when it is small, otherwise the whole middle is one span.
fn inline_spans_for(left: &str, right: &str) -> (Vec<DiffInlineSpan>, Vec<DiffInlineSpan>) {
    let a: Vec<char> = left.chars().collect();
    let b: Vec<char> = right.chars().collect();
    let mut prefix = 0usize;
    while prefix < a.len() && prefix < b.len() && a[prefix] == b[prefix] {
        prefix += 1;
    }
    let mut suffix = 0usize;
    while suffix < a.len() - prefix
        && suffix < b.len() - prefix
        && a[a.len() - 1 - suffix] == b[b.len() - 1 - suffix]
    {
        suffix += 1;
    }
    let a_mid = &a[prefix..a.len() - suffix];
    let b_mid = &b[prefix..b.len() - suffix];
    if a_mid.is_empty() && b_mid.is_empty() {
        return (Vec::new(), Vec::new());
    }
    // Char bisection only for modest middles; larger ones keep the single
    // affix-trimmed span so a 200-row window stays cheap.
    if a_mid.len() > 512 || b_mid.len() > 512 {
        let span = |len: usize| {
            if len == 0 {
                Vec::new()
            } else {
                vec![DiffInlineSpan {
                    start: prefix,
                    end: prefix + len,
                }]
            }
        };
        return (span(a_mid.len()), span(b_mid.len()));
    }
    let token = CancelToken::new();
    let mut check = CancelCheck {
        token: &token,
        steps: 0,
    };
    let mut ops = Vec::new();
    if bisect(
        a_mid,
        b_mid,
        0,
        a_mid.len(),
        0,
        b_mid.len(),
        0,
        &mut ops,
        &mut check,
    )
    .is_err()
    {
        return (Vec::new(), Vec::new());
    }
    let (mut left_spans, mut right_spans) = (Vec::new(), Vec::new());
    for op in ops {
        match op {
            Op::Delete(i) => push_span(&mut left_spans, prefix + i),
            Op::Insert(j) => push_span(&mut right_spans, prefix + j),
            Op::Equal(..) => {}
        }
    }
    (left_spans, right_spans)
}

fn push_span(spans: &mut Vec<DiffInlineSpan>, at: usize) {
    if let Some(last) = spans.last_mut() {
        if last.end == at {
            last.end = at + 1;
            return;
        }
    }
    spans.push(DiffInlineSpan {
        start: at,
        end: at + 1,
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn side(text: &str) -> DiffSide {
        prepare_side(text.as_bytes(), Some(text.len() as u64), "UTF-8")
    }
    fn compute(left: &str, right: &str) -> CachedDiffIndex {
        CachedDiffIndex::compute(
            "file:///right.txt".into(),
            0,
            (None, None),
            side(left),
            side(right),
            &CancelToken::new(),
        )
        .unwrap()
    }
    fn body(index: &mut CachedDiffIndex) -> DiffWindowBody {
        let meta = index.window(0, DIFF_WINDOW_ROWS);
        let bytes = index.asset(&meta.asset_id).unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[test]
    fn chinese_crlf_cr_and_line_numbers() {
        let mut index = compute("甲\r\n乙\r丙\n丁", "甲\n乙改\r\n丙\r\n戊");
        let rows = body(&mut index).rows;
        assert_eq!(index.status, DiffStatus::Ok);
        // 甲 equal, 乙->乙改 change, 丙 equal, 丁->戊 change.
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[1].kind, DiffRowKind::Change);
        assert_eq!(rows[1].left_line_no, Some(1));
        assert_eq!(rows[1].right_line_no, Some(1));
        assert_eq!(rows[1].left_text.as_deref(), Some("乙"));
        assert_eq!(rows[3].left_line_no, Some(3));
        assert_eq!(rows[3].right_line_no, Some(3));
        assert_eq!(index.change_starts, vec![1, 3]);
    }

    #[test]
    fn different_encodings_compare_equal() {
        // Left UTF-8, right GBK bytes for the same Chinese text.
        let text = "中文第一行\n第二行\n";
        let (gbk, _, _) = encoding_rs::GBK.encode(text);
        let left = prepare_side(text.as_bytes(), None, "UTF-8");
        let right = prepare_side(&gbk, None, "GBK");
        let mut index = CachedDiffIndex::compute(
            "file:///r".into(),
            0,
            (None, None),
            left,
            right,
            &CancelToken::new(),
        )
        .unwrap();
        assert_eq!(index.edit_distance, 0);
        assert_eq!(index.unchanged, 2);
        let meta = index.window(0, 200);
        assert_eq!(meta.status, DiffStatus::Ok);
    }

    #[test]
    fn identical_and_fully_different() {
        let same = compute("a\nb\nc\n", "a\nb\nc\n");
        assert_eq!((same.edit_distance, same.unchanged), (0, 3));
        let diff = compute("a\nb\n", "x\ny\nz\n");
        assert_eq!(diff.edit_distance, 5);
        assert_eq!((diff.added, diff.removed), (3, 2));
    }

    #[test]
    fn insert_delete_alignment_and_original_line_numbers() {
        let mut index = compute("1\n2\n3\n4\n", "1\n9\n3\n");
        let rows = body(&mut index).rows;
        // 1 eq, 2->9 change, 3 eq, 4 delete (left_line_no 3, no right).
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[3].kind, DiffRowKind::Delete);
        assert_eq!(rows[3].left_line_no, Some(3));
        assert_eq!(rows[3].right_line_no, None);
    }

    #[test]
    fn too_large_prefix_fallback_is_flagged() {
        let big = "x\n".repeat(MAX_DIFF_LINES + 5);
        let left = prepare_side(big.as_bytes(), Some(big.len() as u64), "UTF-8");
        assert!(left.truncated);
        assert_eq!(left.lines.len(), MAX_DIFF_LINES);
        let mut index = CachedDiffIndex::compute(
            "file:///r".into(),
            0,
            (None, None),
            left,
            side("x\n"),
            &CancelToken::new(),
        )
        .unwrap();
        let meta = index.window(0, 200);
        assert_eq!(meta.status, DiffStatus::TooLarge);
        assert!(meta.truncated_left);
        assert!(!meta.truncated_right);

        // Byte cap: >4MiB single side, partial last line dropped.
        let huge = vec![b'a'; MAX_DIFF_BYTES + 10];
        let side = prepare_side(&huge, Some(huge.len() as u64), "UTF-8");
        assert!(side.truncated);
        assert!(side.lines.is_empty(), "cut line must be dropped");
    }

    #[test]
    fn binary_rejected() {
        let mut index = CachedDiffIndex::compute(
            "file:///r".into(),
            0,
            (None, None),
            side("ok\n"),
            prepare_side(b"a\0b\n", None, "UTF-8"),
            &CancelToken::new(),
        )
        .unwrap();
        let meta = index.window(0, 200);
        assert_eq!(meta.status, DiffStatus::BinaryRejected);
        assert_eq!(meta.total_rows, 0);
    }

    #[test]
    fn distance_over_cap_partial_fallback() {
        // 5000 vs 5000 all-different lines => D = 10000 > 8192.
        let left: String = (0..5000).map(|i| format!("L{i}\n")).collect();
        let right: String = (0..5000).map(|i| format!("R{i}\n")).collect();
        let mut index = compute(&left, &right);
        let meta = index.window(0, 200);
        assert_eq!(meta.status, DiffStatus::PartialFallback);
        assert!(meta.partial_fallback);
        assert_eq!(meta.total_rows, 5000, "paired change rows");
        assert_eq!(meta.change_starts, vec![0]);
    }

    #[test]
    fn cancelled_token_aborts() {
        let token = CancelToken::new();
        token.cancel();
        let err = CachedDiffIndex::compute(
            "file:///r".into(),
            0,
            (None, None),
            side("a\nb\n"),
            side("a\nc\n"),
            &token,
        )
        .err()
        .unwrap();
        assert!(format!("{err:?}").contains("diff_cancelled"));
    }

    #[test]
    fn inline_spans_are_scalar_offsets() {
        // "a😀bXc" -> "a😀bYc": only scalar index 3 differs.
        let (left, right) = inline_spans_for("a😀bXc", "a😀bYc");
        assert_eq!(left, vec![DiffInlineSpan { start: 3, end: 4 }]);
        assert_eq!(right, vec![DiffInlineSpan { start: 3, end: 4 }]);
        // Insertion-only span on the right.
        let (left, right) = inline_spans_for("中文行", "中文新行");
        assert!(left.is_empty());
        assert_eq!(right, vec![DiffInlineSpan { start: 2, end: 3 }]);
    }

    #[test]
    fn window_clips_long_lines_and_pages() {
        let long = "y".repeat(MAX_DISPLAY_CHARS + 100);
        let left = format!("{long}\nsecond\n");
        let mut index = compute(&left, &left);
        let meta = index.window(0, 1);
        assert_eq!(meta.total_rows, 2);
        let bytes = index.asset(&meta.asset_id).unwrap();
        let text = String::from_utf8(bytes.to_vec()).unwrap();
        assert!(text.contains("\"left_truncated\":true"));
        // Count is clamped to the 200-row window.
        let meta = index.window(0, 10_000);
        assert_eq!(meta.start, 0);
        let bytes = index.asset(&meta.asset_id).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(value["rows"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn split_lines_limited_caps_crlf_and_cr_files() {
        let crlf = "a\r\n".repeat(100);
        assert_eq!(split_lines_limited(&crlf, 10).len(), 10);
        let cr = "b\r".repeat(100);
        assert_eq!(split_lines_limited(&cr, 7).len(), 7);
    }

    #[test]
    fn bisect_is_minimal_against_brute_force_lcs() {
        // Deterministic LCG fuzz over a tiny alphabet vs LCS edit distance.
        let mut seed = 0x2545_f491_4f6c_dd1du64;
        let mut next = move || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        for _ in 0..600 {
            let n = (next() % 13) as usize;
            let m = (next() % 13) as usize;
            let alpha = 2 + next() % 4;
            let a: Vec<String> = (0..n).map(|_| (next() % alpha).to_string()).collect();
            let b: Vec<String> = (0..m).map(|_| (next() % alpha).to_string()).collect();
            let left = a.join("\n");
            let right = b.join("\n");
            // join/split round-trips except empty sides; build sides directly.
            let mk = |lines: Vec<String>| DiffSide {
                lines,
                truncated: false,
                binary: false,
            };
            let _ = (left, right);
            let index = CachedDiffIndex::compute(
                "file:///r".into(),
                0,
                (None, None),
                mk(a.clone()),
                mk(b.clone()),
                &CancelToken::new(),
            )
            .unwrap();
            // Brute LCS.
            let mut dp = vec![0usize; m + 1];
            for ai in a.iter() {
                let mut prev = 0;
                for j in 0..m {
                    let cur = dp[j + 1];
                    dp[j + 1] = if ai == &b[j] {
                        prev + 1
                    } else {
                        dp[j + 1].max(dp[j])
                    };
                    prev = cur;
                }
            }
            let expected = (n + m - 2 * dp[m]) as u64;
            assert_eq!(index.edit_distance, expected, "a={a:?} b={b:?}");
            assert_eq!(index.unchanged as usize, dp[m], "a={a:?} b={b:?}");
        }
    }
}
