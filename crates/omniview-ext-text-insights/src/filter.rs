use omniview_core::{AppError, CancelToken, ErrorCode, ResourceHandle};
use omniview_viewer_text::encoding::{
    decode_bytes_cow_with_errors, resolve_encoding, stream_byte_lines, stream_utf16_lines,
    LineSegment,
};
use omniview_viewer_text::index::is_utf16_encoding;
use omniview_viewer_text::matcher::{
    fold_pattern, literal_hits, merge_hit_streams, raw_ascii_needle_may_match,
    text_has_fold_to_ascii, FoldedText, HitStream,
};
pub use omniview_viewer_text::FilterCombineMode;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::io::SeekFrom;
use std::ops::ControlFlow;

pub const MAX_FILTER_MATCHES: usize = 1_000_000;
pub const MAX_STACK_FOLLOW_LINES: usize = 200;
pub const FIRST_STAGE_TARGET_MATCHES: usize = 120;
pub const FIRST_STAGE_MAX_BYTES: u64 = 4 * 1024 * 1024;
pub const BG_STAGE_BATCH_BYTES: u64 = 4 * 1024 * 1024;
const FILTER_REGEX_SIZE_LIMIT: usize = 2 * 1024 * 1024;
const MAX_LINE_SCAN_BYTES: usize = 64 * 1024;
/// Regex window for over-long lines (512 KiB cancellation granularity,
/// LOG-13; see search).
const MAX_REGEX_LINE_BYTES: usize = 512 * 1024;
/// Overlap between regex scan windows of an over-long line (see search).
const REGEX_WINDOW_OVERLAP_BYTES: usize = 64 * 1024;

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LogLevel {
    Error,
    Warn,
    Info,
    Debug,
    Other,
}

impl LogLevel {
    pub fn from_filter_str(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "error" | "err" | "fatal" | "critical" => Some(Self::Error),
            "warn" | "warning" => Some(Self::Warn),
            "info" | "notice" => Some(Self::Info),
            "debug" | "trace" => Some(Self::Debug),
            "other" => Some(Self::Other),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct LogLevelCounts {
    pub error: u64,
    pub warn: u64,
    pub info: u64,
    pub debug: u64,
    pub other: u64,
}

impl LogLevelCounts {
    pub fn unrecord(&mut self, level: LogLevel) {
        match level {
            LogLevel::Error => self.error = self.error.saturating_sub(1),
            LogLevel::Warn => self.warn = self.warn.saturating_sub(1),
            LogLevel::Info => self.info = self.info.saturating_sub(1),
            LogLevel::Debug => self.debug = self.debug.saturating_sub(1),
            LogLevel::Other => self.other = self.other.saturating_sub(1),
        }
    }

    pub fn record(&mut self, level: LogLevel) {
        match level {
            LogLevel::Error => self.error += 1,
            LogLevel::Warn => self.warn += 1,
            LogLevel::Info => self.info += 1,
            LogLevel::Debug => self.debug += 1,
            LogLevel::Other => self.other += 1,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct TextFilterQuery {
    pub include: String,
    pub exclude: String,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub include_terms: Vec<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub exclude_terms: Vec<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub field_terms: Vec<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub include_mode: FilterCombineMode,
    pub case_sensitive: bool,
    pub use_regex: bool,
    pub levels: Vec<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub start_ts_ms: Option<i64>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub end_ts_ms: Option<i64>,
    #[serde(default = "default_true")]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub include_stack_traces: bool,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub newest_first: bool,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub recent_lines: Option<u64>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub recent_ms: Option<u64>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub correlation: Option<[String; 2]>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub last_only: bool,
    /// Latest N matching primary records in original row order; attached stack rows are free.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub last_matches: Option<u64>,
    /// Explicit recent window, intersected with a timeline brush rather than
    /// silently replacing it.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub window_start_ts_ms: Option<i64>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub window_end_ts_ms: Option<i64>,
}

impl Default for TextFilterQuery {
    fn default() -> Self {
        Self {
            include: String::new(),
            exclude: String::new(),
            include_terms: Vec::new(),
            exclude_terms: Vec::new(),
            field_terms: Vec::new(),
            include_mode: FilterCombineMode::All,
            case_sensitive: false,
            use_regex: false,
            levels: Vec::new(),
            start_ts_ms: None,
            end_ts_ms: None,
            include_stack_traces: true,
            newest_first: false,
            recent_lines: None,
            recent_ms: None,
            correlation: None,
            last_only: false,
            last_matches: None,
            window_start_ts_ms: None,
            window_end_ts_ms: None,
        }
    }
}

impl TextFilterQuery {
    pub fn has_non_time_criteria(&self) -> bool {
        self.correlation.is_some()
            || !self.include.trim().is_empty()
            || self.include_terms.iter().any(|s| !s.trim().is_empty())
            || !self.exclude.trim().is_empty()
            || self.exclude_terms.iter().any(|s| !s.trim().is_empty())
            || self.field_terms.iter().any(|s| !s.trim().is_empty())
            || !self.levels.is_empty()
    }

    pub fn reverse(&self) -> bool {
        self.newest_first
            || self.recent_lines.is_some()
            || self.recent_ms.is_some()
            || self.last_only
            || self.last_matches.is_some()
            || self.window_start_ts_ms.is_some()
            || self.window_end_ts_ms.is_some()
    }

    pub fn is_empty(&self) -> bool {
        !self.reverse()
            && !self.has_non_time_criteria()
            && self.start_ts_ms.is_none()
            && self.end_ts_ms.is_none()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct TextFilterSummary {
    /// Resolved relative interval before intersection with other conditions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub resolved_recent_range: Option<[i64; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub trace_elapsed_ms: Option<u64>,
    pub active: bool,
    pub matched_lines: u64,
    pub scanned_lines: u64,
    pub level_counts: LogLevelCounts,
    pub truncated: bool,
    #[serde(default)]
    pub attached_stack_lines: u64,
    #[serde(default)]
    pub scanning: bool,
    /// Some lines were scanned in windows (or had invalid bytes): matches may
    /// have been missed, so an empty result is not proof of absence.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub partial: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct TextFilteredViewportResponse {
    pub start_index: u64,
    pub total_matched: u64,
    pub total_lines: u64,
    pub lines: Vec<omniview_viewer_text::TextLineSlice>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub scanning: bool,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub partial: bool,
}

#[inline]
fn contains_ascii_case_insensitive(haystack: &[u8], needle_lower: &[u8]) -> bool {
    let n_len = needle_lower.len();
    if n_len == 0 {
        return true;
    }
    if haystack.len() < n_len {
        return false;
    }
    let first_l = needle_lower[0];
    let first_u = first_l.to_ascii_uppercase();
    let max_start = haystack.len() - n_len + 1;
    let mut pos = 0usize;
    while pos < max_start {
        let Some(rel) = memchr::memchr2(first_l, first_u, &haystack[pos..max_start]) else {
            return false;
        };
        let idx = pos + rel;
        if haystack[idx..idx + n_len].eq_ignore_ascii_case(needle_lower) {
            return true;
        }
        pos = idx + 1;
    }
    false
}

/// Per-line lazily-parsed structured views shared by every matcher and by
/// level detection (LOG-14): N JSON/logfmt field conditions plus correlation
/// plus level used to re-parse the whole line N+2 times.
pub(crate) struct LineContext<'a> {
    text: &'a str,
    json: std::cell::OnceCell<Option<serde_json::Value>>,
    logfmt: std::cell::OnceCell<Vec<(&'a str, &'a str)>>,
}

impl<'a> LineContext<'a> {
    pub(crate) fn new(text: &'a str) -> Self {
        Self {
            text,
            json: std::cell::OnceCell::new(),
            logfmt: std::cell::OnceCell::new(),
        }
    }

    fn json(&self) -> Option<&serde_json::Value> {
        self.json.get_or_init(|| json_record(self.text)).as_ref()
    }

    fn logfmt(&self) -> &[(&'a str, &'a str)] {
        self.logfmt
            .get_or_init(|| logfmt_pairs(self.text).collect())
    }
}

#[derive(Debug, Clone)]
enum PatternMatcher {
    None,
    Literal {
        raw: String,
        lower: String,
        ascii_lower: Option<Vec<u8>>,
        finder: Option<Box<memchr::memmem::Finder<'static>>>,
    },
    Regex(Regex),
    JsonField(Vec<String>, serde_json::Value),
    LogfmtField(String, String),
    Correlation(String, String),
}

impl PatternMatcher {
    fn filter_term(term: &str, query: &TextFilterQuery) -> Result<Self, AppError> {
        if !query.field_terms.iter().any(|t| t.trim() == term) {
            return Self::compile(term, query.case_sensitive, query.use_regex);
        }
        if term.starts_with('"') {
            let mut val: serde_json::Value = serde_json::from_str(&format!("{{{term}}}"))
                .map_err(|_| AppError::internal("invalid json field"))?;
            let mut path = Vec::new();
            while let serde_json::Value::Object(map) = val {
                if map.len() != 1 {
                    return Err(AppError::internal("invalid field path"));
                }
                let (key, child) = map.into_iter().next().unwrap();
                path.push(key);
                val = child;
            }
            Ok(Self::JsonField(path, val))
        } else {
            let (key, value) = logfmt_pairs(term)
                .next()
                .ok_or_else(|| AppError::internal("invalid logfmt field"))?;
            Ok(Self::LogfmtField(
                key.to_owned(),
                unquote(value).into_owned(),
            ))
        }
    }

    fn compile(pattern: &str, case_sensitive: bool, use_regex: bool) -> Result<Self, AppError> {
        if pattern.is_empty() {
            return Ok(Self::None);
        }
        if use_regex {
            let regex = RegexBuilder::new(pattern)
                .case_insensitive(!case_sensitive)
                .size_limit(FILTER_REGEX_SIZE_LIMIT)
                .build()
                .map_err(|e| {
                    AppError::new(
                        ErrorCode::InternalError,
                        serde_json::json!({ "detail": format!("INVALID_REGEX:{e}") }),
                        true,
                    )
                })?;
            Ok(Self::Regex(regex))
        } else {
            let (lower, ascii_lower) = if case_sensitive {
                (String::new(), None)
            } else if pattern.is_ascii() {
                let low = pattern.to_ascii_lowercase();
                let bytes = low.as_bytes().to_vec();
                (low, Some(bytes))
            } else {
                (fold_pattern(pattern), None)
            };
            let finder = if case_sensitive {
                Some(Box::new(
                    memchr::memmem::Finder::new(pattern.as_bytes()).into_owned(),
                ))
            } else {
                None
            };
            Ok(Self::Literal {
                raw: pattern.to_string(),
                lower,
                ascii_lower,
                finder,
            })
        }
    }

    fn selectivity_key(&self) -> (u8, usize) {
        match self {
            Self::Literal { raw, .. } => (0, usize::MAX.saturating_sub(raw.len())),
            Self::Regex(_)
            | Self::JsonField(..)
            | Self::LogfmtField(..)
            | Self::Correlation(..) => (1, 0),
            Self::None => (2, 0),
        }
    }

    fn is_regex(&self) -> bool {
        matches!(
            self,
            Self::Regex(_) | Self::JsonField(..) | Self::LogfmtField(..) | Self::Correlation(..)
        )
    }

    fn literal_utf8_len(&self) -> usize {
        match self {
            Self::Literal { raw, .. } => raw.len(),
            _ => 0,
        }
    }

    fn raw_may_match(&self, raw: &[u8], case_sensitive: bool, utf16_be: Option<bool>) -> bool {
        match self {
            Self::Literal {
                raw: needle, lower, ..
            } => raw_ascii_needle_may_match(raw, needle, lower, case_sensitive, utf16_be),
            _ => true,
        }
    }

    fn needs_fold(&self, text: &str) -> bool {
        match self {
            Self::Literal {
                lower, ascii_lower, ..
            } => {
                !lower.is_empty()
                    && !text.is_ascii()
                    && (ascii_lower.is_none() || text_has_fold_to_ascii(text))
            }
            _ => false,
        }
    }

    fn is_match(
        &self,
        ctx: &LineContext<'_>,
        text_lower: Option<&FoldedText>,
        case_sensitive: bool,
    ) -> bool {
        let text = ctx.text;
        match self {
            Self::None => true,
            Self::Literal {
                raw,
                lower,
                ascii_lower,
                finder,
            } => {
                if case_sensitive {
                    if let Some(f) = finder {
                        f.find(text.as_bytes()).is_some()
                    } else {
                        text.contains(raw.as_str())
                    }
                } else if let Some(needle) = ascii_lower {
                    // LOG-14: ASCII needle on a CJK line is a byte search;
                    // only fold-to-ASCII characters need the folded form.
                    contains_ascii_case_insensitive(text.as_bytes(), needle)
                        || (text_has_fold_to_ascii(text)
                            && match text_lower {
                                Some(folded) => folded.contains(lower),
                                None => FoldedText::new(text).contains(lower),
                            })
                } else if text.is_ascii() {
                    if !lower.is_ascii() {
                        false
                    } else {
                        text.to_ascii_lowercase().contains(lower.as_str())
                    }
                } else if let Some(folded) = text_lower {
                    folded.contains(lower)
                } else {
                    FoldedText::new(text).contains(lower)
                }
            }
            Self::Correlation(key, value) => {
                if !text.contains(value) && !text.contains('\\') {
                    return false;
                }
                if let Some(json) = ctx.json() {
                    return matches_json_id(json, key, value, 0);
                }
                ctx.logfmt()
                    .iter()
                    .any(|(k, v)| same_id_key(k, key) && unquote(v) == value.as_str())
            }
            Self::JsonField(path, expected) => {
                let Some(root) = ctx.json() else {
                    return false;
                };
                let mut value = root;
                for key in path {
                    let Some(child) = value.get(key) else {
                        return false;
                    };
                    value = child;
                }
                match (value.as_str(), expected.as_str()) {
                    (Some(a), Some(b)) => field_eq(a, b, case_sensitive),
                    _ => value == expected,
                }
            }
            Self::LogfmtField(key, expected) => ctx
                .logfmt()
                .iter()
                .any(|(k, v)| *k == key && field_eq(&unquote(v), expected, case_sensitive)),
            Self::Regex(re) => re.is_match(text),
        }
    }

    fn hits<'a>(&'a self, text: &'a str, folded: Option<&'a FoldedText>) -> HitStream<'a> {
        match self {
            Self::None | Self::JsonField(..) | Self::LogfmtField(..) | Self::Correlation(..) => {
                Box::new(std::iter::empty())
            }
            Self::Literal { finder, lower, .. } => {
                literal_hits(text, folded, finder.as_deref(), lower)
            }
            Self::Regex(re) => Box::new(
                re.find_iter(text)
                    .filter(|m| !m.is_empty())
                    .map(|m| (m.start(), m.end())),
            ),
        }
    }
}

#[derive(Debug, Clone)]
pub struct CompiledFilter {
    includes: Vec<PatternMatcher>,
    excludes: Vec<PatternMatcher>,
    include_mode: FilterCombineMode,
    case_sensitive: bool,
    allowed_levels: Option<[bool; 5]>,
    time_range: Option<(i64, i64)>,
    include_stack_traces: bool,
    trace: bool,
    collect_timestamps: bool,
    resolved_recent_range: Option<[i64; 2]>,
    // Relative clock intervals are cyclic, not Unix timestamps.
    recent_clock: Option<(i64, u64)>,
    explicit_date_window: bool,
}

fn push_unique_term<'a>(dst: &mut Vec<&'a str>, term: &'a str) {
    if !dst.contains(&term) {
        dst.push(term);
    }
}

impl CompiledFilter {
    pub(crate) fn set_collect_timestamps(&mut self, collect: bool) {
        self.collect_timestamps = collect;
    }

    pub(crate) fn limit_recent(&mut self, end: i64, duration: u64, has_date: bool) {
        let start = end.saturating_sub_unsigned(duration);
        self.resolved_recent_range = Some([start, end]);
        if has_date {
            let (lo, hi) = self.time_range.unwrap_or((i64::MIN, i64::MAX));
            self.time_range = Some((lo.max(start), hi.min(end)));
        } else {
            self.recent_clock = Some((end, duration));
        }
    }

    pub(crate) fn recent_clock_only(&self) -> bool {
        self.recent_clock.is_some()
    }

    fn matches_time(&self, line: &str) -> bool {
        if self.time_range.is_none() && self.recent_clock.is_none() {
            return true;
        }
        let Some((ts, has_date)) = crate::analysis::extract_timestamp_kind(line) else {
            return false;
        };
        if self.explicit_date_window && !has_date {
            return false;
        }
        if let Some((end, duration)) = self.recent_clock {
            // Every matching clock reading is a candidate, including the
            // previous side of midnight; without a date we cannot distinguish
            // occurrences on different days. The caller marks it partial.
            if has_date || (end - ts).rem_euclid(crate::analysis::DAY_MS) as u64 > duration {
                return false;
            }
        } else if self.resolved_recent_range.is_some() && !has_date {
            // A day-relative clock cannot satisfy an absolute recent interval.
            return false;
        }
        self.time_range
            .is_none_or(|(lo, hi)| (lo..=hi).contains(&ts))
    }

    pub(crate) fn resolved_recent_range(&self) -> Option<[i64; 2]> {
        self.resolved_recent_range
    }

    pub fn compile(query: &TextFilterQuery) -> Result<Self, AppError> {
        if query.last_matches == Some(0)
            || query.recent_lines == Some(0)
            || query.recent_ms == Some(0)
        {
            return Err(AppError::internal("log window must be positive"));
        }
        let mut raw_includes: Vec<&str> = Vec::new();
        if !query.include.trim().is_empty() {
            push_unique_term(&mut raw_includes, query.include.as_str());
        }
        for term in &query.include_terms {
            let trimmed = term.trim();
            if !trimmed.is_empty() {
                push_unique_term(&mut raw_includes, trimmed);
            }
        }
        // LOG-20: field_terms normally mark include/exclude terms as
        // structured; passed alone they are include conditions, never a
        // silent unfiltered scan. Terms already listed as excludes keep
        // that role (checked below once raw_excludes is known is too late
        // for ordering, so exclude membership is tested here directly).
        for term in &query.field_terms {
            let trimmed = term.trim();
            if !trimmed.is_empty()
                && !query.exclude_terms.iter().any(|e| e.trim() == trimmed)
                && query.exclude.trim() != trimmed
            {
                push_unique_term(&mut raw_includes, trimmed);
            }
        }
        let mut includes = Vec::with_capacity(raw_includes.len());
        if let Some([key, value]) = &query.correlation {
            let kind = ["traceid", "requestid", "spanid", "correlationid"]
                .into_iter()
                .find(|kind| {
                    same_id_key(key, kind) && !value.trim().is_empty() && value.len() <= 1024
                })
                .ok_or_else(|| AppError::internal("invalid correlation"))?;
            includes.push(PatternMatcher::Correlation(kind.into(), value.clone()));
        }
        for term in raw_includes {
            includes.push(PatternMatcher::filter_term(term, query)?);
        }
        if query.include_mode == FilterCombineMode::All && includes.len() > 1 {
            includes.sort_by_key(|m| m.selectivity_key());
        }

        let mut raw_excludes: Vec<&str> = Vec::new();
        let ex_primary = query.exclude.trim();
        if !ex_primary.is_empty() {
            push_unique_term(&mut raw_excludes, ex_primary);
        }
        for term in &query.exclude_terms {
            let trimmed = term.trim();
            if !trimmed.is_empty() {
                push_unique_term(&mut raw_excludes, trimmed);
            }
        }
        let mut excludes = Vec::with_capacity(raw_excludes.len());
        for term in raw_excludes {
            excludes.push(PatternMatcher::filter_term(term, query)?);
        }

        let allowed_levels = if query.levels.is_empty() {
            None
        } else {
            let mut flags = [false; 5];
            for item in &query.levels {
                if let Some(lvl) = LogLevel::from_filter_str(item) {
                    flags[level_slot(lvl)] = true;
                }
            }
            Some(flags)
        };

        let mut time_range = match (query.start_ts_ms, query.end_ts_ms) {
            (Some(lo), Some(hi)) => Some((lo.min(hi), lo.max(hi))),
            (Some(lo), None) => Some((lo, i64::MAX)),
            (None, Some(hi)) => Some((i64::MIN, hi)),
            (None, None) => None,
        };

        if query.window_start_ts_ms.is_some() || query.window_end_ts_ms.is_some() {
            let (Some(window_lo), Some(window_hi)) =
                (query.window_start_ts_ms, query.window_end_ts_ms)
            else {
                return Err(AppError::internal(
                    "log window interval requires both endpoints",
                ));
            };
            if window_lo > window_hi {
                return Err(AppError::internal("invalid log window interval"));
            }
            let (lo, hi) = time_range.unwrap_or((i64::MIN, i64::MAX));
            time_range = Some((lo.max(window_lo), hi.min(window_hi)));
        }

        Ok(Self {
            includes,
            excludes,
            include_mode: query.include_mode,
            case_sensitive: query.case_sensitive,
            allowed_levels,
            time_range,
            // LOG-21: correlation (Trace) attaches stacks like every other
            // mode; previously it silently dropped them.
            include_stack_traces: query.include_stack_traces,
            trace: query.correlation.is_some(),
            collect_timestamps: false,
            resolved_recent_range: None,
            recent_clock: None,
            explicit_date_window: query.window_start_ts_ms.is_some()
                || query.window_end_ts_ms.is_some(),
        })
    }

    pub fn compile_search(
        include_query: &str,
        exclude_query: &str,
        case_sensitive: bool,
        use_regex: bool,
    ) -> Result<Self, AppError> {
        Self::compile_search_multi(
            include_query,
            &[],
            exclude_query,
            &[],
            FilterCombineMode::All,
            case_sensitive,
            use_regex,
        )
    }

    pub fn compile_search_multi(
        include_query: &str,
        include_terms: &[String],
        exclude_query: &str,
        exclude_terms: &[String],
        include_mode: FilterCombineMode,
        case_sensitive: bool,
        use_regex: bool,
    ) -> Result<Self, AppError> {
        let mut raw_includes: Vec<&str> = Vec::new();
        if !include_query.is_empty() {
            push_unique_term(&mut raw_includes, include_query);
        }
        for term in include_terms {
            let trimmed = term.trim();
            if !trimmed.is_empty() {
                push_unique_term(&mut raw_includes, trimmed);
            }
        }
        let mut includes = Vec::with_capacity(raw_includes.len());
        for term in raw_includes {
            includes.push(PatternMatcher::compile(term, case_sensitive, use_regex)?);
        }

        let mut raw_excludes: Vec<&str> = Vec::new();
        let exclude_trimmed = exclude_query.trim();
        if !exclude_trimmed.is_empty() {
            push_unique_term(&mut raw_excludes, exclude_trimmed);
        }
        for term in exclude_terms {
            let trimmed = term.trim();
            if !trimmed.is_empty() {
                push_unique_term(&mut raw_excludes, trimmed);
            }
        }
        let mut excludes = Vec::with_capacity(raw_excludes.len());
        for term in raw_excludes {
            excludes.push(PatternMatcher::compile(term, case_sensitive, use_regex)?);
        }

        Ok(Self {
            includes,
            excludes,
            include_mode,
            case_sensitive,
            allowed_levels: None,
            time_range: None,
            include_stack_traces: false,
            trace: false,
            collect_timestamps: false,
            resolved_recent_range: None,
            recent_clock: None,
            explicit_date_window: false,
        })
    }

    pub fn is_excluded(&self, line: &str) -> bool {
        if self.excludes.is_empty() {
            return false;
        }
        let lower = self
            .excludes
            .iter()
            .any(|m| m.needs_fold(line))
            .then(|| FoldedText::new(line));
        let ctx = LineContext::new(line);
        self.excludes
            .iter()
            .any(|ex| ex.is_match(&ctx, lower.as_ref(), self.case_sensitive))
    }

    pub fn include_stack_traces_enabled(&self) -> bool {
        self.include_stack_traces
    }

    pub fn allows_level(&self, level: LogLevel) -> bool {
        match &self.allowed_levels {
            None => true,
            Some(flags) => flags[level_slot(level)],
        }
    }

    /// Criteria are a pure conjunction, so evaluation order is unobservable
    /// except in cost (LOG-01): cheap/selective term checks run first, the
    /// timestamp parse only for lines that pass them, and level detection
    /// only for lines that pass everything (callers read the level only when
    /// the criteria pass; failing lines report `Other`).
    fn eval_criteria_inner(&self, line: &str, check_time_range: bool) -> (bool, LogLevel) {
        let ctx = LineContext::new(line);
        let mut lower: Option<FoldedText> = self
            .excludes
            .iter()
            .any(|m| m.needs_fold(line))
            .then(|| FoldedText::new(line));

        if !self.excludes.is_empty()
            && self
                .excludes
                .iter()
                .any(|ex| ex.is_match(&ctx, lower.as_ref(), self.case_sensitive))
        {
            return (false, LogLevel::Other);
        }

        if !self.includes.is_empty() {
            if lower.is_none() && self.includes.iter().any(|m| m.needs_fold(line)) {
                lower = Some(FoldedText::new(line));
            }
            let matched = match self.include_mode {
                FilterCombineMode::All => self
                    .includes
                    .iter()
                    .all(|inc| inc.is_match(&ctx, lower.as_ref(), self.case_sensitive)),
                FilterCombineMode::Any => self
                    .includes
                    .iter()
                    .any(|inc| inc.is_match(&ctx, lower.as_ref(), self.case_sensitive)),
            };
            if !matched {
                return (false, LogLevel::Other);
            }
        }

        if check_time_range && !self.matches_time(line) {
            return (false, LogLevel::Other);
        }

        (true, detect_log_level_ctx(&ctx))
    }

    pub fn matches_non_level_criteria(&self, line: &str) -> (bool, LogLevel) {
        self.eval_criteria_inner(line, true)
    }

    /// Evaluates active excludes, includes, and allowed log levels while ignoring `time_range`
    /// so the incident timeline preserves full temporal context during brush selection.
    pub fn matches_without_time_range(&self, line: &str) -> (bool, LogLevel) {
        let (ok, level) = self.eval_criteria_inner(line, false);
        (ok && self.allows_level(level), level)
    }

    pub fn include_count(&self) -> usize {
        self.includes.len()
    }

    /// Whether an undecoded raw line could satisfy the include terms;
    /// see `raw_ascii_needle_may_match` for the safety contract (LOG-14).
    pub fn raw_may_match(&self, raw: &[u8], utf16_be: Option<bool>) -> bool {
        if self.includes.is_empty() {
            return true;
        }
        match self.include_mode {
            FilterCombineMode::All => self
                .includes
                .iter()
                .all(|m| m.raw_may_match(raw, self.case_sensitive, utf16_be)),
            FilterCombineMode::Any => self
                .includes
                .iter()
                .any(|m| m.raw_may_match(raw, self.case_sensitive, utf16_be)),
        }
    }

    pub fn is_literal_only(&self) -> bool {
        !self.includes.iter().any(PatternMatcher::is_regex)
            && !self.excludes.iter().any(PatternMatcher::is_regex)
    }

    pub fn max_literal_pattern_bytes(&self) -> usize {
        self.includes
            .iter()
            .chain(self.excludes.iter())
            .map(PatternMatcher::literal_utf8_len)
            .max()
            .unwrap_or(0)
    }

    pub fn eval_head_criteria(&self, head: &str) -> (bool, LogLevel) {
        if !self.matches_time(head) {
            return (false, LogLevel::Other);
        }
        (true, detect_log_level(head))
    }

    pub fn eval_segment_flags(
        &self,
        segment: &str,
        seen_includes: &mut [bool],
        seen_exclude: &mut bool,
    ) {
        let ctx = LineContext::new(segment);
        let mut lower: Option<FoldedText> = None;
        if !*seen_exclude && !self.excludes.is_empty() {
            if self.excludes.iter().any(|m| m.needs_fold(segment)) {
                lower = Some(FoldedText::new(segment));
            }
            if self
                .excludes
                .iter()
                .any(|ex| ex.is_match(&ctx, lower.as_ref(), self.case_sensitive))
            {
                *seen_exclude = true;
            }
        }
        if !self.includes.is_empty() {
            if lower.is_none() && self.includes.iter().any(|m| m.needs_fold(segment)) {
                lower = Some(FoldedText::new(segment));
            }
            for (idx, inc) in self.includes.iter().enumerate() {
                if !seen_includes.get(idx).copied().unwrap_or(true)
                    && inc.is_match(&ctx, lower.as_ref(), self.case_sensitive)
                {
                    if let Some(slot) = seen_includes.get_mut(idx) {
                        *slot = true;
                    }
                }
            }
        }
    }

    pub fn includes_satisfied(&self, seen_includes: &[bool]) -> bool {
        if self.includes.is_empty() {
            return true;
        }
        match self.include_mode {
            FilterCombineMode::All => seen_includes.iter().all(|&x| x),
            FilterCombineMode::Any => seen_includes.iter().any(|&x| x),
        }
    }

    pub fn line_matches(&self, line: &str) -> (bool, LogLevel) {
        let (non_level_ok, level) = self.matches_non_level_criteria(line);
        (non_level_ok && self.allows_level(level), level)
    }

    pub fn find_line_hits_limited(&self, line: &str, limit: usize) -> (Vec<(usize, usize)>, bool) {
        if self.includes.is_empty() {
            return (Vec::new(), false);
        }
        let (matched, _) = self.matches_non_level_criteria(line);
        if !matched {
            return (Vec::new(), false);
        }
        let needs_lower = !self.case_sensitive && self.includes.iter().any(|m| m.needs_fold(line));
        let lower = if needs_lower {
            (!line.is_ascii()).then(|| FoldedText::new(line))
        } else {
            None
        };
        merge_hit_streams(
            self.includes
                .iter()
                .map(|term| term.hits(line, lower.as_ref())),
            &mut [],
            limit,
        )
    }
}

fn level_slot(level: LogLevel) -> usize {
    match level {
        LogLevel::Error => 0,
        LogLevel::Warn => 1,
        LogLevel::Info => 2,
        LogLevel::Debug => 3,
        LogLevel::Other => 4,
    }
}

fn field_eq(a: &str, b: &str, sensitive: bool) -> bool {
    a == b
        || (!sensitive
            && if a.is_ascii() && b.is_ascii() {
                a.eq_ignore_ascii_case(b)
            } else {
                fold_pattern(a) == fold_pattern(b)
            })
}

fn same_id_key(key: &str, normalized: &str) -> bool {
    if normalized == "traceid" && key.eq_ignore_ascii_case("trace") {
        return true;
    }
    key.bytes()
        .filter(|b| !matches!(b, b'_' | b'-' | b'.'))
        .map(|b| b.to_ascii_lowercase())
        .eq(normalized.bytes())
}

fn matches_json_id(json: &serde_json::Value, key: &str, expected: &str, depth: usize) -> bool {
    if depth > 4 {
        return false;
    }
    json.as_object().is_some_and(|fields| {
        fields.iter().any(|(name, value)| {
            if value.is_object() {
                return matches_json_id(value, key, expected, depth + 1);
            }
            same_id_key(name, key)
                && match value {
                    serde_json::Value::String(s) => s == expected,
                    serde_json::Value::Number(n) => n.to_string() == expected,
                    _ => false,
                }
        })
    })
}

#[cfg(test)]
thread_local! {
    pub(crate) static JSON_PARSE_COUNT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    pub(crate) static LOGFMT_PARSE_COUNT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn json_record(line: &str) -> Option<serde_json::Value> {
    #[cfg(test)]
    JSON_PARSE_COUNT.with(|c| c.set(c.get() + 1));
    let start = line.find('{')?;
    let end = line.rfind('}')?;
    serde_json::from_str(line.get(start..=end)?).ok()
}

fn logfmt_pairs(line: &str) -> impl Iterator<Item = (&str, &str)> {
    #[cfg(test)]
    LOGFMT_PARSE_COUNT.with(|c| c.set(c.get() + 1));
    static PAIR: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
        Regex::new(r#"(?:^|\s)([A-Za-z_][A-Za-z0-9_.-]*)=("(?:\\.|[^"\\])*"|[^\s]+)"#).unwrap()
    });
    PAIR.captures_iter(line).map(|cap| {
        let (_, [key, value]) = cap.extract();
        (key, value)
    })
}

fn unquote(value: &str) -> std::borrow::Cow<'_, str> {
    if value.starts_with('"') {
        if let Ok(v) = serde_json::from_str::<String>(value) {
            return v.into();
        }
    }
    value.into()
}

const LEVEL_KEYS: [&str; 5] = ["level", "severity", "loglevel", "log_level", "lvl"];

fn level_key(key: &str) -> bool {
    LEVEL_KEYS.iter().any(|k| key.eq_ignore_ascii_case(k))
}

// Only a negative prefilter: the real logfmt parser still handles quoting,
// Unicode whitespace and field precedence. Avoid parsing every key/value on
// ordinary lines containing e.g. city= or channel= (same two-byte suffixes).
fn may_have_level_field(head: &[u8], has_tail: bool) -> bool {
    memchr::memchr_iter(b'=', head).any(|i| {
        let suffix = &head[i.saturating_sub(2)..i];
        if !suffix.eq_ignore_ascii_case(b"el")
            && !suffix.eq_ignore_ascii_case(b"ty")
            && !suffix.eq_ignore_ascii_case(b"vl")
        {
            return false;
        }
        // A suffix in the head historically enabled parsing beyond 512 bytes.
        // Keep that behavior when the head cannot rule out a later field.
        has_tail
            || LEVEL_KEYS.iter().any(|key| {
                i >= key.len() && head[i - key.len()..i].eq_ignore_ascii_case(key.as_bytes())
            })
    })
}

/// Fast bounded-token log level detector for common structured/unstructured log lines.
pub fn detect_log_level(line: &str) -> LogLevel {
    detect_log_level_ctx(&LineContext::new(line))
}

pub(crate) fn detect_log_level_ctx(ctx: &LineContext<'_>) -> LogLevel {
    let line = ctx.text;
    let bytes = line.as_bytes();
    let scan_len = bytes.len().min(512);
    let head = &bytes[..scan_len];

    // Explicit severity outranks words in a message or a "trace" field.
    if memchr::memchr(b'{', head).is_some() {
        if let Some(serde_json::Value::Object(record)) = ctx.json() {
            if let Some(level) = record.iter().find_map(|(k, v)| {
                level_key(k)
                    .then(|| match_level_token(v.as_str()?.as_bytes()))
                    .flatten()
            }) {
                return level;
            }
        }
    }
    if may_have_level_field(head, bytes.len() > head.len()) {
        for (key, value) in ctx.logfmt() {
            if level_key(key) {
                if let Some(level) = match_level_token(unquote(value).as_bytes()) {
                    return level;
                }
            }
        }
    }
    // Skip the numeric timestamp on the common ISO log path. Explicit
    // fields above still win, including those after an ordinary message.
    let mut i = if head.len() >= 20
        && head[4] == b'-'
        && head[7] == b'-'
        && matches!(head[10], b'T' | b' ')
        && head[13] == b':'
        && head[16] == b':'
        && head[..19]
            .iter()
            .enumerate()
            .all(|(n, b)| matches!(n, 4 | 7 | 10 | 13 | 16) || b.is_ascii_digit())
    {
        19
    } else {
        0
    };
    while i < head.len() {
        if !is_word_byte(head[i]) {
            i += 1;
            continue;
        }
        let start = i;
        while i < head.len() && is_word_byte(head[i]) {
            i += 1;
        }
        let token = &head[start..i];
        if let Some(level) = match_level_token(token) {
            return level;
        }
    }
    LogLevel::Other
}

#[inline]
fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn match_level_token(token: &[u8]) -> Option<LogLevel> {
    // Length dispatch first: most tokens are timestamps/ids/words that can
    // be rejected without a chain of case-insensitive compares (LOG-01).
    match token.len() {
        3 if token.eq_ignore_ascii_case(b"ERR") => Some(LogLevel::Error),
        4 if token.eq_ignore_ascii_case(b"CRIT") => Some(LogLevel::Error),
        4 if token.eq_ignore_ascii_case(b"WARN") => Some(LogLevel::Warn),
        4 if token.eq_ignore_ascii_case(b"INFO") => Some(LogLevel::Info),
        5 if token.eq_ignore_ascii_case(b"ERROR")
            || token.eq_ignore_ascii_case(b"FATAL")
            || token.eq_ignore_ascii_case(b"PANIC") =>
        {
            Some(LogLevel::Error)
        }
        5 if token.eq_ignore_ascii_case(b"DEBUG") || token.eq_ignore_ascii_case(b"TRACE") => {
            Some(LogLevel::Debug)
        }
        6 if token.eq_ignore_ascii_case(b"NOTICE") => Some(LogLevel::Info),
        7 if token.eq_ignore_ascii_case(b"WARNING") => Some(LogLevel::Warn),
        8 if token.eq_ignore_ascii_case(b"CRITICAL") => Some(LogLevel::Error),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct StackFollowState {
    pub active: bool,
    pub follow_count: usize,
    pub expect_python_code_line: bool,
    pub in_python_traceback: bool,
    pub in_go_goroutine: bool,
}

impl StackFollowState {
    pub fn reset(&mut self) {
        self.active = false;
        self.follow_count = 0;
        self.expect_python_code_line = false;
        self.in_python_traceback = false;
        self.in_go_goroutine = false;
    }

    /// Evaluates one line in a streaming filter pass.
    /// Returns `(keep_line, is_attached_stack, counts_for_level_facet, detected_level)`.
    pub fn eval_line(
        &mut self,
        line: &str,
        compiled: &CompiledFilter,
    ) -> (bool, bool, bool, LogLevel) {
        let (non_level_ok, level) = compiled.matches_non_level_criteria(line);
        self.eval_line_precomputed(line, non_level_ok, level, None, compiled)
    }

    fn eval_line_precomputed(
        &mut self,
        line: &str,
        non_level_ok: bool,
        level: LogLevel,
        precomputed_excluded: Option<bool>,
        compiled: &CompiledFilter,
    ) -> (bool, bool, bool, LogLevel) {
        let matched = non_level_ok && compiled.allows_level(level);
        if matched {
            if compiled.include_stack_traces {
                self.active = true;
                self.follow_count = 0;
                self.expect_python_code_line = is_python_frame_line(line);
                self.in_python_traceback = self.expect_python_code_line
                    || line.contains("Traceback (most recent call last):");
                self.in_go_goroutine = line.contains("goroutine ") && line.contains('[');
            } else {
                self.reset();
            }
            return (true, false, non_level_ok, level);
        }

        if !compiled.include_stack_traces || !self.active {
            self.reset();
            return (false, false, non_level_ok, level);
        }

        if self.follow_count >= MAX_STACK_FOLLOW_LINES {
            self.reset();
            return (false, false, non_level_ok, level);
        }

        let is_py_code = self.expect_python_code_line && is_indented_code_line(line);
        let is_py_exc = self.in_python_traceback && is_python_exception_summary_line(line);
        let is_go_func = self.in_go_goroutine && is_go_frame_symbol_line(line);
        let is_cont = is_stack_continuation_line(line) || is_py_code || is_py_exc || is_go_func;

        if !is_cont {
            self.reset();
            return (false, false, non_level_ok, level);
        }

        if precomputed_excluded.unwrap_or_else(|| compiled.is_excluded(line)) {
            self.follow_count += 1;
            self.expect_python_code_line = is_python_frame_line(line);
            return (false, false, non_level_ok, level);
        }

        self.follow_count += 1;
        let is_py_frame = is_python_frame_line(line);
        self.expect_python_code_line = is_py_frame;
        if is_py_frame
            || line
                .trim_start()
                .starts_with("Traceback (most recent call last):")
            || line
                .trim_start()
                .starts_with("During handling of the above exception")
            || line
                .trim_start()
                .starts_with("The above exception was the direct cause")
        {
            self.in_python_traceback = true;
        } else if is_py_exc {
            self.in_python_traceback = false;
        }
        if line.trim_start().starts_with("goroutine ") && line.contains('[') {
            self.in_go_goroutine = true;
        }
        (true, true, non_level_ok, level)
    }
}

pub fn is_python_frame_line(line: &str) -> bool {
    let trimmed = line.trim_start();
    trimmed.starts_with("File \"") && trimmed.contains("\", line ")
}

fn is_indented_code_line(line: &str) -> bool {
    let has_indent = line.starts_with("    ") || line.starts_with('\t') || line.starts_with("  ");
    has_indent && !line.trim().is_empty() && !line.trim_start().starts_with("File \"")
}

fn is_python_exception_summary_line(line: &str) -> bool {
    if line.is_empty() || line.as_bytes()[0].is_ascii_whitespace() {
        return false;
    }
    let Some((head, _rest)) = line.split_once(':') else {
        return false;
    };
    let head = head.trim();
    !head.is_empty()
        && !head.contains(' ')
        && (head.ends_with("Error")
            || head.ends_with("Exception")
            || head.ends_with("Interrupt")
            || head.ends_with("Exit")
            || head.ends_with("Warning"))
}

fn is_go_frame_symbol_line(line: &str) -> bool {
    if line.is_empty() || line.as_bytes()[0].is_ascii_whitespace() {
        return false;
    }
    let trimmed = line.trim();
    if trimmed.starts_with("created by ") {
        return true;
    }
    !starts_with_log_timestamp(trimmed) && (trimmed.contains('(') && trimmed.contains(')'))
}

fn starts_with_log_timestamp(trimmed: &str) -> bool {
    let b = trimmed.as_bytes();
    if b.len() >= 10
        && b[0].is_ascii_digit()
        && b[1].is_ascii_digit()
        && b[2].is_ascii_digit()
        && b[3].is_ascii_digit()
        && (b[4] == b'-' || b[4] == b'/')
    {
        return true;
    }
    b.len() >= 8
        && b[0].is_ascii_digit()
        && b[1].is_ascii_digit()
        && b[2] == b':'
        && b[3].is_ascii_digit()
}

fn contains_source_line_ref(text: &str, ext_colon: &str) -> bool {
    let mut rest = text;
    while let Some(pos) = rest.find(ext_colon) {
        let after = &rest[pos + ext_colon.len()..];
        if after.as_bytes().first().is_some_and(|b| b.is_ascii_digit()) {
            return true;
        }
        rest = &rest[pos + ext_colon.len()..];
    }
    false
}

fn starts_with_ignore_ascii_case(haystack: &str, prefix: &str) -> bool {
    haystack
        .get(..prefix.len())
        .is_some_and(|head| head.eq_ignore_ascii_case(prefix))
}

fn is_rust_backtrace_frame(trimmed: &str) -> bool {
    let bytes = trimmed.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == 0 {
        return false;
    }
    let Some(rest) = trimmed.get(i..).and_then(|s| s.strip_prefix(": ")) else {
        return false;
    };
    let rest = rest.trim_start();
    rest.starts_with("0x") || rest.starts_with('<') || rest.contains("::")
}

fn is_java_elided_frame(trimmed: &str) -> bool {
    let Some(rest) = trimmed.strip_prefix("... ") else {
        return false;
    };
    let bytes = rest.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == 0 {
        return false;
    }
    let suffix = &rest[i..];
    starts_with_ignore_ascii_case(suffix, " more")
        || starts_with_ignore_ascii_case(suffix, " common frames omitted")
}

/// LOG-21: conservative superset used only to keep reverse-scan chunk
/// boundaries from splitting a stack group: any line that could be an
/// attached continuation under some follow state.
pub fn is_potential_stack_continuation_line(line: &str) -> bool {
    is_stack_continuation_line(line)
        || is_indented_code_line(line)
        || is_python_exception_summary_line(line)
        || is_go_frame_symbol_line(line)
}

/// Fast zero-allocation detector for stack trace continuation lines across Java/JS/C#/Python/Go/Rust.
pub fn is_stack_continuation_line(line: &str) -> bool {
    if line.is_empty() {
        return false;
    }
    let has_leading_ws = line.as_bytes()[0].is_ascii_whitespace();
    let trimmed = line.trim_start();
    if trimmed.is_empty() {
        return false;
    }

    if has_leading_ws && trimmed.starts_with("at ") {
        let after_at = &trimmed[3..];
        if after_at.contains('(')
            || after_at.contains(':')
            || after_at.contains('.')
            || after_at.contains('/')
            || after_at.contains('\\')
        {
            return true;
        }
    }

    if starts_with_ignore_ascii_case(trimmed, "Caused by:")
        || starts_with_ignore_ascii_case(trimmed, "Suppressed:")
        || is_java_elided_frame(trimmed)
        || trimmed.starts_with("=== Exception Stack Trace ===")
        || trimmed.starts_with("--- End of inner exception stack trace ---")
        || trimmed.starts_with("--- End of stack trace")
    {
        return true;
    }

    if is_python_frame_line(line)
        || trimmed.starts_with("Traceback (most recent call last):")
        || trimmed.starts_with("During handling of the above exception")
        || trimmed.starts_with("The above exception was the direct cause")
    {
        return true;
    }

    if (trimmed.starts_with("goroutine ") && trimmed.contains('['))
        || trimmed.starts_with("created by ")
        || (line.starts_with('\t')
            && (contains_source_line_ref(trimmed, ".go:")
                || contains_source_line_ref(trimmed, ".rs:")))
    {
        return true;
    }

    is_rust_backtrace_frame(trimmed)
}

#[derive(Clone, Copy, Default)]
pub struct FilterScanBudget {
    pub max_matches: Option<usize>,
    pub max_bytes: Option<u64>,
    /// Allow the byte budget to stop inside an over-long line, returning a
    /// resumable [`PendingLineState`] instead of scanning to the line end
    /// (LOG-13 segment-level budget). Only for forward progressive scans
    /// that carry the pending state into the next chunk.
    pub stop_mid_line: bool,
}

impl FilterScanBudget {
    pub const UNBOUNDED: Self = Self {
        max_matches: None,
        max_bytes: None,
        stop_mid_line: false,
    };
}

/// Resumable state of an over-long line interrupted by the byte budget.
/// The next chunk resumes at `next_byte_offset` (overlap-backed) with these
/// flags, so the line is neither rescanned from its start nor split into
/// two logical lines.
#[derive(Clone)]
pub struct PendingLineState {
    pub line_head: String,
    pub head_ok: bool,
    pub head_level: LogLevel,
    pub seen_includes: Vec<bool>,
    pub seen_exclude: bool,
    pub line_start_offset: u64,
}

pub struct FilterScanRequest {
    pub start_byte: u64,
    pub start_line_number: u64,
    pub initial_stack_state: StackFollowState,
    pub initial_pending: Option<PendingLineState>,
    pub budget: FilterScanBudget,
}

#[derive(Default, Clone, Copy)]
pub(crate) struct TraceTimes {
    range: Option<(i64, i64)>,
    count: u64,
}

impl TraceTimes {
    fn record(&mut self, compiled: &CompiledFilter, text: &str) {
        if compiled.trace {
            if let Some(ts) = crate::analysis::extract_line_timestamp_ms(text) {
                self.merge(Self {
                    range: Some((ts, ts)),
                    count: 1,
                });
            }
        }
    }

    pub(crate) fn merge(&mut self, other: Self) {
        if let Some((lo, hi)) = other.range {
            let (start, end) = self.range.unwrap_or((lo, hi));
            self.range = Some((start.min(lo), end.max(hi)));
            self.count += other.count;
        }
    }

    pub(crate) fn elapsed(self) -> Option<u64> {
        self.range
            .filter(|_| self.count >= 2)
            .map(|(lo, hi)| lo.abs_diff(hi))
    }
}

#[derive(Default)]
pub struct FilterScanOutput {
    pub(crate) trace_times: TraceTimes,
    pub matched_lines: Vec<u64>,
    pub matched_offsets: Vec<u64>,
    pub matched_is_attached: Vec<bool>,
    /// Per-matched-line counted level (`None` for attached stack lines),
    /// parallel to `matched_lines`; lets preview retirement subtract the
    /// covered part from level counts exactly instead of zeroing them.
    pub matched_levels: Vec<Option<LogLevel>>,
    pub scanned_lines: u64,
    pub level_counts: LogLevelCounts,
    pub truncated: bool,
    pub partial: bool,
    pub attached_stack_lines: u64,
    pub end_stack_state: StackFollowState,
    pub pre_last_stack_state: StackFollowState,
    pub last_line_attached_stack: bool,
    pub last_counted_level: Option<LogLevel>,
    pub next_byte_offset: u64,
    pub next_line_number: u64,
    pub reached_eof: bool,
    /// Set when the byte budget stopped inside an over-long line; carry
    /// into the next chunk's `initial_pending`.
    pub pending_line: Option<PendingLineState>,
    /// Last parseable timestamp in physical order, not the maximum of a chunk.
    pub timestamp_last: Option<(i64, bool)>,
    pub saw_time_only: bool,
}

pub fn scan_filter_small(
    raw_bytes: &[u8],
    encoding: &str,
    compiled: &CompiledFilter,
    cancel: &CancelToken,
) -> FilterScanOutput {
    scan_filter_small_with_state(
        raw_bytes,
        encoding,
        compiled,
        StackFollowState::default(),
        cancel,
    )
}

pub fn scan_filter_small_with_state(
    raw_bytes: &[u8],
    encoding: &str,
    compiled: &CompiledFilter,
    initial_stack_state: StackFollowState,
    cancel: &CancelToken,
) -> FilterScanOutput {
    let mut matched = Vec::new();
    let mut matched_offsets = Vec::new();
    let mut matched_is_attached = Vec::new();
    let mut matched_levels = Vec::new();
    let mut counts = LogLevelCounts::default();
    let mut trace_times = TraceTimes::default();
    let mut scanned = 0u64;
    let mut truncated = false;
    let mut attached_stack_lines = 0u64;
    let mut stack_state = initial_stack_state;
    let mut pre_last_stack_state = stack_state;
    let mut last_line_attached_stack = false;
    let mut last_counted_level = None;
    let utf16 = is_utf16_encoding(encoding);
    let resolved_enc = resolve_encoding(encoding);
    let mut partial = false;

    if utf16 {
        let (decoded, had_errors) = decode_bytes_cow_with_errors(raw_bytes, resolved_enc, true);
        partial = had_errors;
        let mut total_lines = 0u64;
        for (idx, line) in decoded.split('\n').enumerate() {
            if cancel.is_cancelled() {
                break;
            }
            scanned += 1;
            total_lines = idx as u64 + 1;
            let trimmed = line.strip_suffix('\r').unwrap_or(line);
            pre_last_stack_state = stack_state;
            let (ok, is_attached, counts_for_facet, lvl) = stack_state.eval_line(trimmed, compiled);
            last_counted_level = counts_for_facet.then_some(lvl);
            if counts_for_facet {
                counts.record(lvl);
            }
            last_line_attached_stack = false;
            if ok {
                if matched.len() < MAX_FILTER_MATCHES {
                    trace_times.record(compiled, trimmed);
                    matched.push(idx as u64);
                    matched_is_attached.push(is_attached);
                    matched_levels.push(counts_for_facet.then_some(lvl));
                    if is_attached {
                        attached_stack_lines += 1;
                        last_line_attached_stack = true;
                    }
                } else {
                    // Cap reached and one more match exists: stop scanning
                    // instead of walking the rest of the file (LOG-13).
                    truncated = true;
                    break;
                }
            }
        }
        return FilterScanOutput {
            trace_times,
            matched_lines: matched,
            matched_offsets,
            matched_is_attached,
            matched_levels,
            scanned_lines: scanned,
            level_counts: counts,
            truncated,
            partial,
            attached_stack_lines,
            end_stack_state: stack_state,
            pre_last_stack_state,
            last_line_attached_stack,
            last_counted_level,
            next_byte_offset: raw_bytes.len() as u64,
            next_line_number: total_lines,
            reached_eof: !truncated,
            pending_line: None,
            timestamp_last: None,
            saw_time_only: false,
        };
    }

    let mut pos = 0usize;
    let mut line_num = 0u64;
    while pos < raw_bytes.len() || line_num == 0 {
        if cancel.is_cancelled() {
            break;
        }
        let next_nl = memchr::memchr(b'\n', &raw_bytes[pos..]).map(|rel| pos + rel);
        let end = next_nl.unwrap_or(raw_bytes.len());
        let line_slice = if end > pos && raw_bytes[end - 1] == b'\r' {
            &raw_bytes[pos..end - 1]
        } else {
            &raw_bytes[pos..end]
        };
        // LOG-14: skip decoding lines that provably cannot match, unless
        // a stack trace is being followed (attached lines need the text).
        if !stack_state.active
            && resolved_enc != encoding_rs::UTF_8
            && resolved_enc != encoding_rs::ISO_2022_JP
            && !compiled.raw_may_match(line_slice, None)
        {
            scanned += 1;
            pre_last_stack_state = stack_state;
            last_counted_level = None;
            last_line_attached_stack = false;
            line_num += 1;
            match next_nl {
                Some(nl_idx) if nl_idx + 1 < raw_bytes.len() => {
                    pos = nl_idx + 1;
                    continue;
                }
                _ => break,
            }
        }
        let (decoded, had_errors) =
            decode_bytes_cow_with_errors(line_slice, resolved_enc, line_num == 0);
        partial = partial || had_errors;
        scanned += 1;
        pre_last_stack_state = stack_state;
        let (ok, is_attached, counts_for_facet, lvl) = stack_state.eval_line(&decoded, compiled);
        last_counted_level = counts_for_facet.then_some(lvl);
        if counts_for_facet {
            counts.record(lvl);
        }
        last_line_attached_stack = false;
        if ok {
            if matched.len() < MAX_FILTER_MATCHES {
                trace_times.record(compiled, &decoded);
                matched.push(line_num);
                matched_offsets.push(pos as u64);
                matched_is_attached.push(is_attached);
                matched_levels.push(counts_for_facet.then_some(lvl));
                if is_attached {
                    attached_stack_lines += 1;
                    last_line_attached_stack = true;
                }
            } else {
                truncated = true;
            }
        }
        line_num += 1;
        if truncated {
            break;
        }
        match next_nl {
            Some(nl_idx) if nl_idx + 1 < raw_bytes.len() => pos = nl_idx + 1,
            _ => break,
        }
    }

    FilterScanOutput {
        trace_times,
        matched_lines: matched,
        matched_offsets,
        matched_is_attached,
        matched_levels,
        scanned_lines: scanned,
        level_counts: counts,
        truncated,
        partial,
        attached_stack_lines,
        end_stack_state: stack_state,
        pre_last_stack_state,
        last_line_attached_stack,
        last_counted_level,
        next_byte_offset: raw_bytes.len() as u64,
        next_line_number: line_num,
        reached_eof: !truncated,
        pending_line: None,
        timestamp_last: None,
        saw_time_only: false,
    }
}

pub fn scan_filter_large(
    handle: &dyn ResourceHandle,
    encoding: &str,
    compiled: &CompiledFilter,
    start_byte: u64,
    start_line_number: u64,
    cancel: &CancelToken,
) -> Result<FilterScanOutput, AppError> {
    scan_filter_large_with_state(
        handle,
        encoding,
        compiled,
        start_byte,
        start_line_number,
        StackFollowState::default(),
        cancel,
    )
}

pub fn scan_filter_large_with_state(
    handle: &dyn ResourceHandle,
    encoding: &str,
    compiled: &CompiledFilter,
    start_byte: u64,
    start_line_number: u64,
    initial_stack_state: StackFollowState,
    cancel: &CancelToken,
) -> Result<FilterScanOutput, AppError> {
    scan_filter_large_chunked(
        handle,
        encoding,
        compiled,
        FilterScanRequest {
            start_byte,
            start_line_number,
            initial_stack_state,
            initial_pending: None,
            budget: FilterScanBudget::UNBOUNDED,
        },
        cancel,
    )
}

pub fn scan_filter_large_chunked(
    handle: &dyn ResourceHandle,
    encoding: &str,
    compiled: &CompiledFilter,
    req: FilterScanRequest,
    cancel: &CancelToken,
) -> Result<FilterScanOutput, AppError> {
    let mut matched = Vec::new();
    let mut matched_offsets = Vec::new();
    let mut matched_is_attached = Vec::new();
    let mut matched_levels = Vec::new();
    let mut counts = LogLevelCounts::default();
    let mut trace_times = TraceTimes::default();
    let mut scanned = 0u64;
    let mut truncated = false;
    let mut attached_stack_lines = 0u64;
    let mut stack_state = req.initial_stack_state;
    let mut pre_last_stack_state = stack_state;
    let mut last_line_attached_stack = false;
    let mut last_counted_level = None;

    let utf16 = is_utf16_encoding(encoding);
    let start_byte = if utf16 {
        req.start_byte & !1
    } else {
        req.start_byte
    };
    let mut reader = handle.open_seekable_reader()?;
    if start_byte > 0 {
        reader
            .seek(SeekFrom::Start(start_byte))
            .map_err(|e| AppError::internal(format!("filter seek: {e}")))?;
    }

    let literal_only = compiled.is_literal_only();
    let max_line_bytes = if literal_only {
        MAX_LINE_SCAN_BYTES
    } else {
        MAX_REGEX_LINE_BYTES
    };
    let mut partial = false;
    let overlap_bytes = if literal_only {
        let pat = compiled.max_literal_pattern_bytes();
        if pat > MAX_LINE_SCAN_BYTES / 2 {
            partial = true;
        }
        if utf16 {
            (pat * 2).max(64)
        } else {
            pat.max(64)
        }
    } else if utf16 {
        REGEX_WINDOW_OVERLAP_BYTES * 2
    } else {
        REGEX_WINDOW_OVERLAP_BYTES
    };

    let mut line_num = req.start_line_number;
    let mut line_head = String::new();
    let mut head_ok = true;
    let mut head_level = LogLevel::Other;
    let mut seen_includes = vec![false; compiled.includes.len()];
    let mut seen_exclude = false;
    let mut current_line_start = start_byte;
    let mut resuming = false;
    if let Some(pending) = req.initial_pending.clone() {
        line_head = pending.line_head;
        head_ok = pending.head_ok;
        head_level = pending.head_level;
        if pending.seen_includes.len() == seen_includes.len() {
            seen_includes = pending.seen_includes;
        }
        seen_exclude = pending.seen_exclude;
        current_line_start = pending.line_start_offset;
        resuming = true;
    }
    let mut budget_stopped = false;
    let mut stopped_next_offset = start_byte;
    let mut pending_out: Option<PendingLineState> = None;
    let mut timestamp_last: Option<(i64, bool)> = None;
    let mut saw_time_only = false;
    let collect_timestamps = compiled.collect_timestamps;

    let mut handle_seg = |seg: LineSegment<'_>| -> Result<ControlFlow<()>, AppError> {
        if cancel.is_cancelled() {
            stopped_next_offset = seg.segment_start_offset;
            return Ok(ControlFlow::Break(()));
        }
        if seg.partial || seg.had_decode_errors {
            partial = true;
        }

        if seg.is_first && seg.is_last && !resuming {
            scanned += 1;
            if collect_timestamps {
                if let Some(ts) = crate::analysis::extract_timestamp_kind(seg.text.as_ref()) {
                    saw_time_only |= !ts.1;
                    timestamp_last = Some(ts);
                }
            }
            pre_last_stack_state = stack_state;
            let (ok, is_attached, counts_for_facet, lvl) =
                stack_state.eval_line(seg.text.as_ref(), compiled);
            last_counted_level = counts_for_facet.then_some(lvl);
            if counts_for_facet {
                counts.record(lvl);
            }
            last_line_attached_stack = false;
            if ok {
                if matched.len() < MAX_FILTER_MATCHES {
                    trace_times.record(compiled, seg.text.as_ref());
                    matched.push(line_num);
                    matched_offsets.push(seg.line_start_offset);
                    matched_is_attached.push(is_attached);
                    matched_levels.push(counts_for_facet.then_some(lvl));
                    if is_attached {
                        attached_stack_lines += 1;
                        last_line_attached_stack = true;
                    }
                } else {
                    truncated = true;
                }
            }
            line_num += 1;
        } else {
            if seg.is_first && !resuming {
                current_line_start = seg.line_start_offset;
                line_head.clear();
                let mut end = seg.text.len().min(4096);
                while end > 0 && !seg.text.is_char_boundary(end) {
                    end -= 1;
                }
                line_head.push_str(&seg.text[..end]);
                let (h_ok, h_lvl) = compiled.eval_head_criteria(&line_head);
                head_ok = h_ok;
                head_level = h_lvl;
                seen_includes.fill(false);
                seen_exclude = false;
            }
            compiled.eval_segment_flags(seg.text.as_ref(), &mut seen_includes, &mut seen_exclude);
            if seg.is_last {
                scanned += 1;
                if collect_timestamps {
                    if let Some(ts) = crate::analysis::extract_timestamp_kind(&line_head) {
                        saw_time_only |= !ts.1;
                        timestamp_last = Some(ts);
                    }
                }
                let non_level_ok =
                    head_ok && !seen_exclude && compiled.includes_satisfied(&seen_includes);
                pre_last_stack_state = stack_state;
                let (ok, is_attached, counts_for_facet, lvl) = stack_state.eval_line_precomputed(
                    &line_head,
                    non_level_ok,
                    head_level,
                    Some(seen_exclude),
                    compiled,
                );
                last_counted_level = counts_for_facet.then_some(lvl);
                if counts_for_facet {
                    counts.record(lvl);
                }
                last_line_attached_stack = false;
                if ok {
                    if matched.len() < MAX_FILTER_MATCHES {
                        trace_times.record(compiled, &line_head);
                        matched.push(line_num);
                        matched_offsets.push(current_line_start);
                        matched_is_attached.push(is_attached);
                        matched_levels.push(counts_for_facet.then_some(lvl));
                        if is_attached {
                            attached_stack_lines += 1;
                            last_line_attached_stack = true;
                        }
                    } else {
                        truncated = true;
                    }
                }
                line_num += 1;
            }
        }
        if seg.is_last {
            resuming = false;
        }

        if truncated {
            // Match cap overflowed: stop instead of scanning to EOF.
            budget_stopped = true;
            stopped_next_offset = seg.next_offset;
            return Ok(ControlFlow::Break(()));
        }
        if !seg.is_last && req.budget.stop_mid_line {
            if let Some(max_bytes) = req.budget.max_bytes {
                let segment_end = seg.segment_start_offset + seg.raw.len() as u64;
                if segment_end.saturating_sub(start_byte) >= max_bytes {
                    // Segment-level budget: stop inside the over-long line
                    // and hand back resumable state (overlap-backed so a
                    // match straddling the stop point is not missed).
                    let mut resume = segment_end.saturating_sub(overlap_bytes as u64);
                    if utf16 {
                        resume &= !1;
                    }
                    budget_stopped = true;
                    stopped_next_offset = resume.max(start_byte);
                    pending_out = Some(PendingLineState {
                        line_head: line_head.clone(),
                        head_ok,
                        head_level,
                        seen_includes: seen_includes.clone(),
                        seen_exclude,
                        line_start_offset: current_line_start,
                    });
                    return Ok(ControlFlow::Break(()));
                }
            }
        }
        if seg.is_last
            && (req.budget.max_matches.is_some_and(|m| matched.len() >= m)
                || req
                    .budget
                    .max_bytes
                    .is_some_and(|b| seg.next_offset.saturating_sub(start_byte) >= b))
        {
            budget_stopped = true;
            stopped_next_offset = seg.next_offset;
            return Ok(ControlFlow::Break(()));
        }

        Ok(ControlFlow::Continue(()))
    };

    let (end_offset, stream_eof) = if utf16 {
        stream_utf16_lines(
            reader.as_mut(),
            encoding,
            start_byte,
            None,
            max_line_bytes,
            overlap_bytes,
            cancel,
            &mut handle_seg,
        )?
    } else {
        stream_byte_lines(
            reader.as_mut(),
            encoding,
            start_byte,
            None,
            true,
            max_line_bytes,
            overlap_bytes,
            cancel,
            &mut handle_seg,
        )?
    };

    let reached_eof = !cancel.is_cancelled() && !budget_stopped && stream_eof;
    let next_byte_offset = if budget_stopped {
        stopped_next_offset
    } else {
        end_offset
    };

    Ok(FilterScanOutput {
        trace_times,
        matched_lines: matched,
        matched_offsets,
        matched_is_attached,
        matched_levels,
        scanned_lines: scanned,
        level_counts: counts,
        truncated,
        partial,
        attached_stack_lines,
        end_stack_state: stack_state,
        pre_last_stack_state,
        last_line_attached_stack,
        last_counted_level,
        next_byte_offset,
        next_line_number: line_num,
        reached_eof,
        pending_line: pending_out,
        timestamp_last,
        saw_time_only,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_core::ResourceUri;
    use std::io::Cursor;

    struct MemHandle {
        uri: ResourceUri,
        bytes: Vec<u8>,
    }

    impl ResourceHandle for MemHandle {
        fn uri(&self) -> &ResourceUri {
            &self.uri
        }
        fn size_bytes(&self) -> Option<u64> {
            Some(self.bytes.len() as u64)
        }
        fn try_local_path(&self) -> Option<&std::path::Path> {
            None
        }
        fn open_reader(&self) -> Result<Box<dyn std::io::Read + Send>, AppError> {
            Ok(Box::new(Cursor::new(self.bytes.clone())))
        }
        fn open_seekable_reader(
            &self,
        ) -> Result<Box<dyn omniview_core::ReadSeek + Send>, AppError> {
            Ok(Box::new(Cursor::new(self.bytes.clone())))
        }
    }

    #[test]
    fn segment_budget_stops_mid_huge_line_and_resumes() {
        // LOG-13: the 4 MiB chunk budget used to be checked only at line
        // end, so one huge line blew through it in a single chunk.
        let mut raw = Vec::new();
        raw.extend_from_slice(b"ERROR ");
        raw.extend(std::iter::repeat_n(b'x', 600 * 1024));
        raw.extend_from_slice(b" DEEP_KEY\nERROR second\n");
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///huge_line_filter.log").unwrap(),
            bytes: raw,
        };
        let compiled = CompiledFilter::compile(&TextFilterQuery {
            include: "DEEP_KEY".into(),
            case_sensitive: true,
            ..Default::default()
        })
        .unwrap();
        let first = scan_filter_large_chunked(
            &handle,
            "UTF-8",
            &compiled,
            FilterScanRequest {
                start_byte: 0,
                start_line_number: 0,
                initial_stack_state: StackFollowState::default(),
                initial_pending: None,
                budget: FilterScanBudget {
                    max_matches: None,
                    max_bytes: Some(64 * 1024),
                    stop_mid_line: true,
                },
            },
            &CancelToken::new(),
        )
        .unwrap();
        assert!(first.pending_line.is_some(), "budget must stop mid-line");
        assert_eq!(first.scanned_lines, 0);
        assert!(!first.reached_eof);
        assert!(first.next_byte_offset < 200 * 1024);

        // Resume in bounded chunks until EOF; the huge line matches once,
        // with its true start offset, and line numbering stays exact.
        let mut matched = first.matched_lines.clone();
        let mut offsets = first.matched_offsets.clone();
        let (mut next_byte, mut next_line) = (first.next_byte_offset, first.next_line_number);
        let mut stack_state = first.end_stack_state;
        let mut pending = first.pending_line.clone();
        loop {
            let out = scan_filter_large_chunked(
                &handle,
                "UTF-8",
                &compiled,
                FilterScanRequest {
                    start_byte: next_byte,
                    start_line_number: next_line,
                    initial_stack_state: stack_state,
                    initial_pending: pending.take(),
                    budget: FilterScanBudget {
                        max_matches: None,
                        max_bytes: Some(64 * 1024),
                        stop_mid_line: true,
                    },
                },
                &CancelToken::new(),
            )
            .unwrap();
            matched.extend(&out.matched_lines);
            offsets.extend(&out.matched_offsets);
            next_byte = out.next_byte_offset;
            next_line = out.next_line_number;
            stack_state = out.end_stack_state;
            pending = out.pending_line.clone();
            if out.reached_eof {
                break;
            }
        }
        assert_eq!(matched, vec![0]);
        assert_eq!(offsets, vec![0]);
        assert_eq!(next_line, 2);
    }

    #[test]
    fn filter_cap_overflow_stops_scanning() {
        // LOG-13: reaching MAX_FILTER_MATCHES used to keep scanning to EOF.
        let mut raw = Vec::new();
        for _ in 0..(MAX_FILTER_MATCHES + 5_000) {
            raw.extend_from_slice(b"ERROR x\n");
        }
        let compiled = CompiledFilter::compile(&TextFilterQuery {
            include: "ERROR".into(),
            case_sensitive: true,
            ..Default::default()
        })
        .unwrap();
        let out = scan_filter_small(&raw, "UTF-8", &compiled, &CancelToken::new());
        assert_eq!(out.matched_lines.len(), MAX_FILTER_MATCHES);
        assert!(out.truncated);
        assert!(!out.reached_eof);
        assert_eq!(out.scanned_lines, MAX_FILTER_MATCHES as u64 + 1);
    }

    #[test]
    fn chunked_filter_matches_long_lines_past_64kib_and_streams_utf16_with_budget() {
        let mut raw = Vec::new();
        raw.extend_from_slice(b"INFO boot\nERROR ");
        raw.extend(std::iter::repeat_n(b'a', 110 * 1024));
        raw.extend_from_slice(b" DEEP_INC_KEY\nERROR ");
        raw.extend(std::iter::repeat_n(b'b', 110 * 1024));
        raw.extend_from_slice(b" DEEP_INC_KEY DEEP_EXC_KEY\n");

        let handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/long_filter.log").unwrap(),
            bytes: raw,
        };
        let compiled = CompiledFilter::compile(&TextFilterQuery {
            include: "DEEP_INC_KEY".into(),
            exclude: "DEEP_EXC_KEY".into(),
            case_sensitive: true,
            ..Default::default()
        })
        .unwrap();
        let out = scan_filter_large_chunked(
            &handle,
            "UTF-8",
            &compiled,
            FilterScanRequest {
                start_byte: 0,
                start_line_number: 0,
                initial_stack_state: StackFollowState::default(),
                initial_pending: None,
                budget: FilterScanBudget::UNBOUNDED,
            },
            &CancelToken::new(),
        )
        .unwrap();
        assert_eq!(out.matched_lines, vec![1]);
        assert!(out.reached_eof);

        // UTF-16LE budgeted incremental filter scan (first 1 match, then resume to EOF)
        let mut u16_bytes = vec![0xFF, 0xFE];
        let mut push_u16 = |s: &str| {
            for unit in s.encode_utf16() {
                u16_bytes.extend_from_slice(&unit.to_le_bytes());
            }
        };
        push_u16("INFO ok\nERROR hit_one\nINFO mid\nERROR hit_two\n");
        let u16_handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/u16_filter.log").unwrap(),
            bytes: u16_bytes,
        };
        let u16_filter = CompiledFilter::compile(&TextFilterQuery {
            include: "hit_".into(),
            case_sensitive: true,
            ..Default::default()
        })
        .unwrap();
        let part1 = scan_filter_large_chunked(
            &u16_handle,
            "UTF-16LE",
            &u16_filter,
            FilterScanRequest {
                start_byte: 0,
                start_line_number: 0,
                initial_stack_state: StackFollowState::default(),
                initial_pending: None,
                budget: FilterScanBudget {
                    max_matches: Some(1),
                    max_bytes: None,
                    stop_mid_line: false,
                },
            },
            &CancelToken::new(),
        )
        .unwrap();
        assert_eq!(part1.matched_lines, vec![1]);
        assert_eq!(part1.matched_offsets.len(), 1);
        assert!(!part1.reached_eof);

        let part2 = scan_filter_large_chunked(
            &u16_handle,
            "UTF-16LE",
            &u16_filter,
            FilterScanRequest {
                start_byte: part1.next_byte_offset,
                start_line_number: part1.next_line_number,
                initial_stack_state: part1.end_stack_state,
                initial_pending: None,
                budget: FilterScanBudget::UNBOUNDED,
            },
            &CancelToken::new(),
        )
        .unwrap();
        assert_eq!(part2.matched_lines, vec![3]);
        assert!(part2.reached_eof);
    }

    #[test]
    fn regex_filter_scans_past_4mib_line_and_marks_partial() {
        let mut raw = vec![b'x'; 5 * 1024 * 1024];
        let tail = raw.len() - 64;
        raw[tail..tail + 12].copy_from_slice(b"TAIL_NEEDLE_");
        raw.extend_from_slice(b"\nINFO short\n");
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/long_regex_filter.log").unwrap(),
            bytes: raw,
        };
        let compiled = CompiledFilter::compile(&TextFilterQuery {
            include: "TAIL_NEEDLE_[0-9]*".into(),
            case_sensitive: true,
            use_regex: true,
            ..Default::default()
        })
        .unwrap();
        let out = scan_filter_large_chunked(
            &handle,
            "UTF-8",
            &compiled,
            FilterScanRequest {
                start_byte: 0,
                start_line_number: 0,
                initial_stack_state: StackFollowState::default(),
                initial_pending: None,
                budget: FilterScanBudget::UNBOUNDED,
            },
            &CancelToken::new(),
        )
        .unwrap();
        assert_eq!(out.matched_lines, vec![0]);
        assert!(out.partial);
    }

    #[test]
    fn field_terms_alone_activate_filtering() {
        // LOG-20: field_terms passed without include/exclude terms must not
        // silently degrade to an unfiltered full scan.
        let q = TextFilterQuery {
            field_terms: vec!["traceId=abc".into()],
            ..Default::default()
        };
        assert!(q.has_non_time_criteria());
        assert!(!q.is_empty());
        let m = CompiledFilter::compile(&q).unwrap();
        assert!(m.line_matches("msg=ok traceId=abc").0);
        assert!(!m.line_matches("msg=ok traceId=xyz").0);
        assert!(!m.line_matches("msg=ok").0);
        // Invalid field term alone errors explicitly instead of full scan.
        let bad = TextFilterQuery {
            field_terms: vec!["\"http\":".into()],
            ..Default::default()
        };
        assert!(CompiledFilter::compile(&bad).is_err());
        // Empty query stays empty/full.
        assert!(TextFilterQuery::default().is_empty());
    }

    #[test]
    fn structured_fields_are_typed_and_distinct_from_literals() {
        assert_eq!(
            detect_log_level(r#"{"trace":"req1","level":"ERROR"}"#),
            LogLevel::Error
        );
        assert_eq!(
            detect_log_level(r#"{"msg":"no error","level":"INFO"}"#),
            LogLevel::Info
        );
        assert_eq!(
            detect_log_level(r#"msg="warning" severity="CRITICAL""#),
            LogLevel::Error
        );
        let field = r#""http":{"status":50}"#.to_owned();
        let q = TextFilterQuery {
            include_terms: vec![field.clone()],
            field_terms: vec![field],
            ..Default::default()
        };
        let m = CompiledFilter::compile(&q).unwrap();
        assert!(
            m.line_matches(r#"{"http": { "status": 50, "method": "GET" }}"#)
                .0
        );
        for row in [
            r#"{"http":{"status":500}}"#,
            r#"{"other":{"status":50}}"#,
            r#"{"http":{"status":"50"}}"#,
        ] {
            assert!(!m.line_matches(row).0);
        }
        let m = CompiledFilter::compile(&TextFilterQuery {
            exclude_terms: vec!["traceId=a.1".into()],
            field_terms: vec!["traceId=a.1".into()],
            use_regex: true,
            include: "ok|done".into(),
            ..Default::default()
        })
        .unwrap();
        assert!(!m.line_matches(r#"msg=ok traceId="a.1""#).0);
        assert!(m.line_matches("msg=done traceId=a21").0);
        assert!(m.line_matches("msg=done traceId=a.12").0);
    }

    #[test]
    fn filter_hit_budget_counts_only_disjoint_ranges() {
        let compiled = CompiledFilter::compile(&TextFilterQuery {
            include: "a".into(),
            include_terms: vec!["aaaa".into()],
            ..Default::default()
        })
        .unwrap();
        assert_eq!(
            compiled.find_line_hits_limited("AAAAaaaaa", 3),
            (vec![(0, 4), (4, 8), (8, 9)], false)
        );
        assert!(compiled.find_line_hits_limited("AAAAaaaaa", 2).1);
    }

    #[test]
    fn case_fold_filter_ranges_stay_on_original_boundaries() {
        let compiled = CompiledFilter::compile(&TextFilterQuery {
            include: "target".into(),
            case_sensitive: false,
            ..Default::default()
        })
        .unwrap();
        let line = "İstanbul TARGET straße ΟΣ";
        let (ok, _) = compiled.line_matches(line);
        assert!(ok);
        let hits = compiled.find_line_hits_limited(line, usize::MAX).0;
        assert_eq!(hits.len(), 1);
        assert_eq!(&line[hits[0].0..hits[0].1], "TARGET");
        let sharp = CompiledFilter::compile(&TextFilterQuery {
            include: "strasse".into(),
            case_sensitive: false,
            ..Default::default()
        })
        .unwrap();
        assert!(sharp.line_matches(line).0);
        let hits = sharp.find_line_hits_limited(line, usize::MAX).0;
        assert_eq!(&line[hits[0].0..hits[0].1], "straße");
    }

    /// LOG-01: criteria evaluation order (terms → time → level) must not
    /// change matched lines, attached stack lines, or level facet counts.
    #[test]
    fn combined_criteria_order_preserves_matches_and_level_counts() {
        let day0 = 1_797_724_800_000i64; // 2026-12-20T00:00:00Z
        let raw = concat!(
            "2026-12-20T07:59:59.000 ERROR api timeout database retry\n",
            "2026-12-20T08:00:00.000 ERROR api timeout database retry\n",
            "\tat com.example.Service.run(Service.java:40)\n",
            "2026-12-20T09:00:00.000 WARN api timeout database retry\n",
            "2026-12-20T10:00:00.000 ERROR api timeout database retry healthcheck\n",
            "2026-12-20T11:00:00.000 ERROR api timeout database\n",
            "no timestamp ERROR api timeout database retry\n",
            "2026-12-20T16:00:00.001 ERROR api timeout database retry\n",
        );
        let compiled = CompiledFilter::compile(&TextFilterQuery {
            include: "timeout".into(),
            include_terms: vec!["database".into(), "retry".into()],
            exclude: "healthcheck".into(),
            levels: vec!["error".into()],
            start_ts_ms: Some(day0 + 8 * 3600 * 1000),
            end_ts_ms: Some(day0 + 16 * 3600 * 1000),
            ..Default::default()
        })
        .unwrap();
        let out = scan_filter_small(raw.as_bytes(), "UTF-8", &compiled, &CancelToken::new());
        // Line 1 matches and line 2 attaches as its stack frame; line 3 is
        // WARN (facet-counted, not matched), the rest fail a criterion.
        assert_eq!(out.matched_lines, vec![1, 2]);
        assert_eq!(out.matched_is_attached, vec![false, true]);
        assert_eq!(out.attached_stack_lines, 1);
        assert_eq!(out.level_counts.error, 1);
        assert_eq!(out.level_counts.warn, 1);
        assert_eq!(out.level_counts.info, 0);
        assert_eq!(out.scanned_lines, 8);
    }

    /// LOG-01: progressive chunked scanning (budget steps carrying stack
    /// state across boundaries) must equal one full pass in matched lines,
    /// order, attached flags, and level counts; a pre-cancelled scan must
    /// not report EOF.
    #[test]
    fn chunked_progressive_filter_equals_single_pass_and_honours_cancel() {
        let mut raw = String::new();
        for i in 0..2000 {
            let level = if i % 10 == 0 { "ERROR" } else { "INFO" };
            raw.push_str(&format!(
                "2026-12-20T08:{:02}:{:02}.000 {level} api timeout req={i}\n",
                (i / 60) % 60,
                i % 60
            ));
            if i % 100 == 0 {
                raw.push_str("\tat com.example.Service.run(Service.java:40)\n");
                raw.push_str("\tat com.example.Main.main(Main.java:10)\n");
            }
        }
        let query = TextFilterQuery {
            include: "timeout".into(),
            levels: vec!["error".into()],
            ..Default::default()
        };
        let compiled = CompiledFilter::compile(&query).unwrap();
        let single = scan_filter_small(raw.as_bytes(), "UTF-8", &compiled, &CancelToken::new());

        let handle = MemHandle {
            uri: ResourceUri::parse("file:///chunked_filter.log").unwrap(),
            bytes: raw.clone().into_bytes(),
        };
        let mut matched: Vec<u64> = Vec::new();
        let mut attached: Vec<bool> = Vec::new();
        let mut counts = LogLevelCounts::default();
        let mut scanned = 0u64;
        let (mut next_byte, mut next_line) = (0u64, 0u64);
        let mut stack_state = StackFollowState::default();
        let mut pending = None;
        loop {
            let out = scan_filter_large_chunked(
                &handle,
                "UTF-8",
                &compiled,
                FilterScanRequest {
                    start_byte: next_byte,
                    start_line_number: next_line,
                    initial_stack_state: stack_state,
                    initial_pending: pending.take(),
                    budget: FilterScanBudget {
                        max_matches: None,
                        max_bytes: Some(4096),
                        stop_mid_line: true,
                    },
                },
                &CancelToken::new(),
            )
            .unwrap();
            matched.extend(&out.matched_lines);
            attached.extend(&out.matched_is_attached);
            counts.error += out.level_counts.error;
            counts.warn += out.level_counts.warn;
            counts.info += out.level_counts.info;
            counts.debug += out.level_counts.debug;
            counts.other += out.level_counts.other;
            scanned += out.scanned_lines;
            next_byte = out.next_byte_offset;
            next_line = out.next_line_number;
            stack_state = out.end_stack_state;
            pending = out.pending_line.clone();
            if out.reached_eof {
                break;
            }
        }
        assert_eq!(matched, single.matched_lines);
        assert_eq!(attached, single.matched_is_attached);
        assert_eq!(counts, single.level_counts);
        assert_eq!(scanned, single.scanned_lines);

        let cancel = CancelToken::new();
        cancel.cancel();
        let out = scan_filter_large_chunked(
            &handle,
            "UTF-8",
            &compiled,
            FilterScanRequest {
                start_byte: 0,
                start_line_number: 0,
                initial_stack_state: StackFollowState::default(),
                initial_pending: None,
                budget: FilterScanBudget::UNBOUNDED,
            },
            &cancel,
        )
        .unwrap();
        assert!(!out.reached_eof);
        assert!(out.matched_lines.is_empty());
    }

    #[test]
    fn level_prefilter_skips_unrelated_fields_but_preserves_explicit_levels() {
        let prefix = "2026-11-11 20:02:02.452 INFO city=武汉 channel=wallet";
        LOGFMT_PARSE_COUNT.with(|c| c.set(0));
        assert_eq!(detect_log_level(prefix), LogLevel::Info);
        assert_eq!(LOGFMT_PARSE_COUNT.with(|c| c.get()), 0);
        for name in ["Level", "SEVERITY", "LogLevel", "log_LEVEL", "LvL"] {
            let entry = format!("{prefix}\u{2003}{name}=\"ERROR\"");
            assert_eq!(detect_log_level(&entry), LogLevel::Error);
        }
        assert_eq!(
            detect_log_level(&format!("{prefix} msg=\"x level=ERROR\"")),
            LogLevel::Info
        );
        assert_eq!(
            detect_log_level(&format!("{prefix} {} lvl=WARN", "x".repeat(512))),
            LogLevel::Warn
        );
    }

    #[test]
    fn structured_line_parsed_once_across_matchers_and_level() {
        // LOG-14 slice 1: 3 JSON fields + correlation + level detection
        // share one parse; logfmt fields + level share one pair scan.
        let fields: Vec<String> = [
            r#""level":"ERROR""#,
            r#""http":{"status":500}"#,
            r#""service":"api""#,
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let compiled = CompiledFilter::compile(&TextFilterQuery {
            include_terms: fields.clone(),
            field_terms: fields,
            correlation: Some(["traceId".into(), "req-1".into()]),
            ..Default::default()
        })
        .unwrap();
        let line = r#"{"level":"ERROR","service":"api","traceId":"req-1","http":{"status":500}}"#;
        JSON_PARSE_COUNT.with(|c| c.set(0));
        let (ok, level) = compiled.line_matches(line);
        assert!(ok);
        assert_eq!(level, LogLevel::Error);
        assert_eq!(JSON_PARSE_COUNT.with(|c| c.get()), 1);

        let fields: Vec<String> = ["level=ERROR", "service=api", "status=500"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let compiled = CompiledFilter::compile(&TextFilterQuery {
            include_terms: fields.clone(),
            field_terms: fields,
            ..Default::default()
        })
        .unwrap();
        LOGFMT_PARSE_COUNT.with(|c| c.set(0));
        let (ok, level) = compiled.line_matches("level=ERROR service=api status=500 msg=boom");
        assert!(ok);
        assert_eq!(level, LogLevel::Error);
        assert_eq!(LOGFMT_PARSE_COUNT.with(|c| c.get()), 1);
    }
}
