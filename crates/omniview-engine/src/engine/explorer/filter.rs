//! Compiled explorer filter (EXP-07/EXP-20): parsed once outside the
//! per-item loop so filtering 100k items allocates zero query strings.

use super::dto::{ExplorerFilterKind, ExplorerItem};
use omniview_core::{DirChild, ResourceKind};

pub(crate) fn extension_of(name: &str) -> &str {
    match name.rfind('.') {
        Some(idx) if idx > 0 => &name[idx + 1..],
        _ => "",
    }
}

/// Zero-allocation ASCII case-insensitive extension match.
fn ext_matches_any(name: &str, candidates: &[&str]) -> bool {
    let ext = extension_of(name);
    candidates.iter().any(|c| ext.eq_ignore_ascii_case(c))
}

impl ExplorerFilterKind {
    fn matches(self, item: &DirChild<'_>) -> bool {
        match self {
            ExplorerFilterKind::All => true,
            ExplorerFilterKind::Folders => {
                matches!(item.kind, ResourceKind::Directory | ResourceKind::Volume)
            }
            ExplorerFilterKind::Documents => ext_matches_any(
                item.name,
                &[
                    "txt", "md", "markdown", "log", "csv", "json", "xml", "epub", "rtf",
                ],
            ),
            ExplorerFilterKind::Images => ext_matches_any(
                item.name,
                &[
                    "png", "jpg", "jpeg", "webp", "gif", "bmp", "ico", "tif", "tiff", "svg", "avif",
                ],
            ),
            ExplorerFilterKind::Pdf => extension_of(item.name).eq_ignore_ascii_case("pdf"),
            ExplorerFilterKind::Office => ext_matches_any(
                item.name,
                &[
                    "docx", "xlsx", "xlsm", "xlsb", "xls", "ods", "pptx", "doc", "ppt", "odt",
                    "odp",
                ],
            ),
        }
    }
}

enum CompiledToken {
    Literal(String),
    Ext(String),
    Glob(Vec<char>),
    Type(ExplorerFilterKind),
    Size {
        op: u8,
        bytes: u64,
    },
    /// One calendar day as `[day_start, day_end)` in Unix seconds.
    Modified {
        op: u8,
        day_start: i64,
        day_end: i64,
    },
    Hidden(bool),
}

pub(crate) struct CompiledFilter {
    kind: ExplorerFilterKind,
    show_hidden: bool,
    tokens: Vec<CompiledToken>,
    needs_lower_name: bool,
}

impl CompiledFilter {
    pub(crate) fn compile(query: &str, kind: ExplorerFilterKind, show_hidden: bool) -> Self {
        let mut tokens = Vec::new();
        let mut needs_lower_name = false;
        for (raw, quoted) in filter_tokens(query) {
            if quoted {
                needs_lower_name = true;
                tokens.push(CompiledToken::Literal(raw.to_lowercase()));
                continue;
            }
            if let Some(cond) = compile_condition(&raw) {
                tokens.push(cond);
                continue;
            }
            if let Some(ext) = raw.strip_prefix("*.").or_else(|| raw.strip_prefix('.')) {
                if !ext.is_empty() && !ext.contains(['*', '?']) {
                    tokens.push(CompiledToken::Ext(ext.to_string()));
                    continue;
                }
            }
            needs_lower_name = true;
            if raw.contains(['*', '?']) {
                tokens.push(CompiledToken::Glob(raw.to_lowercase().chars().collect()));
            } else {
                tokens.push(CompiledToken::Literal(raw.to_lowercase()));
            }
        }
        Self {
            kind,
            show_hidden,
            tokens,
            needs_lower_name,
        }
    }

    pub(crate) fn matches(&self, item: &ExplorerItem) -> bool {
        self.matches_child(&DirChild {
            name: &item.name,
            kind: item.kind,
            is_link: item.is_link,
            size_bytes: item.size_bytes,
            modified_at: item.modified_at,
            attrs: item.attrs,
        })
    }

    pub(super) fn is_unrestricted_query(&self) -> bool {
        self.tokens.is_empty() && self.kind == ExplorerFilterKind::All
    }

    pub(super) fn includes_hidden(&self) -> bool {
        self.show_hidden
    }

    pub(super) fn matches_child(&self, item: &DirChild<'_>) -> bool {
        if !self.show_hidden && item.attrs.hidden {
            return false;
        }
        if !self.kind.matches(item) {
            return false;
        }
        if self.tokens.is_empty() {
            return true;
        }
        let lower_name = self.needs_lower_name.then(|| item.name.to_lowercase());
        self.tokens.iter().all(|tok| match tok {
            CompiledToken::Literal(needle) => lower_name
                .as_deref()
                .is_some_and(|name| name.contains(needle.as_str())),
            CompiledToken::Ext(ext) => extension_of(item.name).eq_ignore_ascii_case(ext),
            CompiledToken::Glob(pattern) => lower_name
                .as_deref()
                .is_some_and(|name| glob_matches_chars(pattern, name)),
            CompiledToken::Type(kind) => kind.matches(item),
            CompiledToken::Size { op, bytes } => {
                // Unknown size never masquerades as zero and never falls back to literal match.
                let Some(size) = item.size_bytes else {
                    return false;
                };
                match op {
                    0 => size == *bytes,
                    1 => size > *bytes,
                    2 => size >= *bytes,
                    3 => size < *bytes,
                    _ => size <= *bytes,
                }
            }
            CompiledToken::Modified {
                op,
                day_start,
                day_end,
            } => {
                // Unix seconds, matching VfsEntry.modified_at; unknown never matches.
                let Some(modified) = item.modified_at else {
                    return false;
                };
                match op {
                    0 => modified >= *day_start && modified < *day_end,
                    1 => modified >= *day_end,
                    2 => modified >= *day_start,
                    3 => modified < *day_start,
                    _ => modified < *day_end,
                }
            }
            CompiledToken::Hidden(want_hidden) => item.attrs.hidden == *want_hidden,
        })
    }
}

fn compile_condition(token: &str) -> Option<CompiledToken> {
    let (key, value) = token.split_once(':')?;
    let value = value.trim().to_ascii_lowercase();
    match key.to_ascii_lowercase().as_str() {
        "type" => {
            let kind = match value.as_str() {
                "folder" | "folders" | "directory" => ExplorerFilterKind::Folders,
                "document" | "documents" | "doc" => ExplorerFilterKind::Documents,
                "image" | "images" | "picture" | "pictures" => ExplorerFilterKind::Images,
                "pdf" => ExplorerFilterKind::Pdf,
                "office" => ExplorerFilterKind::Office,
                _ => return None,
            };
            Some(CompiledToken::Type(kind))
        }
        "ext" => {
            if value.is_empty() || value.contains(['*', '?', '.']) {
                return None;
            }
            Some(CompiledToken::Ext(value))
        }
        "size" => {
            let (op, bytes) = parse_size_condition(&value)?;
            Some(CompiledToken::Size { op, bytes })
        }
        "modified" | "date" => {
            let (op, day_start, day_end) = parse_date_condition(&value)?;
            Some(CompiledToken::Modified {
                op,
                day_start,
                day_end,
            })
        }
        "hidden" => match value.as_str() {
            "yes" | "true" | "only" => Some(CompiledToken::Hidden(true)),
            "no" | "false" => Some(CompiledToken::Hidden(false)),
            _ => None,
        },
        _ => None,
    }
}

fn glob_matches_chars(p: &[char], text: &str) -> bool {
    // Iterative wildcard match over chars; bounded by name length.
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti, mut star, mut mark) = (0usize, 0usize, None::<usize>, 0usize);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            mark = ti;
            pi += 1;
        } else if let Some(star_idx) = star {
            pi = star_idx + 1;
            mark += 1;
            ti = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// Splits a filter query into tokens, honoring double-quoted literal
/// tokens (EXP-07: an invalid condition can be kept as a literal search
/// by quoting it, spaces included).
fn filter_tokens(query: &str) -> Vec<(String, bool)> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    let mut in_quotes = false;
    for ch in query.chars() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
                quoted = true;
            }
            c if c.is_whitespace() && !in_quotes => {
                if !current.is_empty() {
                    tokens.push((std::mem::take(&mut current), quoted));
                    quoted = false;
                }
            }
            c => current.push(c),
        }
    }
    if !current.is_empty() {
        tokens.push((current, quoted));
    }
    tokens
}

fn parse_size_condition(value: &str) -> Option<(u8, u64)> {
    let (op, rest) = if let Some(r) = value.strip_prefix(">=") {
        (2, r)
    } else if let Some(r) = value.strip_prefix("<=") {
        (4, r)
    } else if let Some(r) = value.strip_prefix('>') {
        (1, r)
    } else if let Some(r) = value.strip_prefix('<') {
        (3, r)
    } else if let Some(r) = value.strip_prefix('=') {
        (0, r)
    } else {
        (0, value)
    };
    let rest = rest.trim().to_ascii_lowercase();
    let (number, multiplier) = if let Some(n) = rest.strip_suffix("gb") {
        (n, 1024u64.pow(3))
    } else if let Some(n) = rest.strip_suffix("mb") {
        (n, 1024u64.pow(2))
    } else if let Some(n) = rest.strip_suffix("kb") {
        (n, 1024)
    } else if let Some(n) = rest.strip_suffix('b') {
        (n, 1)
    } else {
        (rest.as_str(), 1)
    };
    let amount: f64 = number.trim().parse().ok()?;
    if !amount.is_finite() || amount < 0.0 {
        return None;
    }
    Some((op, (amount * multiplier as f64) as u64))
}

/// Parses `modified:` values: optional operator + a day, returning
/// (op, day start, day end) in epoch seconds, matching `VfsEntry.modified_at`.
/// A host that knows the user's time zone sends the day as `@start,end`
/// (EXP-33), so it matches the local dates shown in the list, daylight saving
/// included. A plain YYYY-MM-DD is a UTC day; its civil-date conversion is the
/// standard days-from-civil algorithm (no date dependency).
fn parse_date_condition(value: &str) -> Option<(u8, i64, i64)> {
    let (op, rest) = if let Some(r) = value.strip_prefix(">=") {
        (2, r)
    } else if let Some(r) = value.strip_prefix("<=") {
        (4, r)
    } else if let Some(r) = value.strip_prefix('>') {
        (1, r)
    } else if let Some(r) = value.strip_prefix('<') {
        (3, r)
    } else if let Some(r) = value.strip_prefix('=') {
        (0, r)
    } else {
        (0, value)
    };
    if let Some(range) = rest.trim().strip_prefix('@') {
        let (start, end) = range.split_once(',')?;
        let (start, end) = (start.parse().ok()?, end.parse().ok()?);
        return (start < end).then_some((op, start, end));
    }
    let mut parts = rest.trim().split('-');
    let year: i64 = parts.next()?.parse().ok()?;
    let month: i64 = parts.next()?.parse().ok()?;
    let day: i64 = parts.next()?.parse().ok()?;
    if parts.next().is_some() || !(1..=12).contains(&month) {
        return None;
    }
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days_in_month = match month {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    };
    if !(1..=days_in_month).contains(&day) {
        return None;
    }
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some((op, days * 86_400, (days + 1) * 86_400))
}

#[cfg(test)]
pub(crate) fn condition_matches(token: &str, item: &ExplorerItem) -> Option<bool> {
    let cond = compile_condition(token)?;
    let filter = CompiledFilter {
        kind: ExplorerFilterKind::All,
        show_hidden: true,
        tokens: vec![cond],
        needs_lower_name: false,
    };
    Some(filter.matches(item))
}

#[cfg(test)]
pub(crate) fn filter_matches(
    query: &str,
    kind: ExplorerFilterKind,
    show_hidden: bool,
    item: &ExplorerItem,
) -> bool {
    CompiledFilter::compile(query, kind, show_hidden).matches(item)
}
