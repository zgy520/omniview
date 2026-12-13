use omniview_core::{AppError, ErrorCode};
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};

const SEARCH_REGEX_SIZE_LIMIT: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum FilterCombineMode {
    #[default]
    All,
    Any,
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
}

impl PatternMatcher {
    fn compile(pattern: &str, case_sensitive: bool, use_regex: bool) -> Result<Self, AppError> {
        if pattern.is_empty() {
            return Ok(Self::None);
        }
        if use_regex {
            let regex = RegexBuilder::new(pattern)
                .case_insensitive(!case_sensitive)
                .size_limit(SEARCH_REGEX_SIZE_LIMIT)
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
                (pattern.to_lowercase(), None)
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
            Self::None => (0, 0),
            Self::Literal { raw, .. } => (1, usize::MAX - raw.len()),
            Self::Regex(_) => (2, 0),
        }
    }

    fn is_regex(&self) -> bool {
        matches!(self, Self::Regex(_))
    }

    fn literal_utf8_len(&self) -> usize {
        match self {
            Self::Literal { raw, .. } => raw.len(),
            Self::None | Self::Regex(_) => 0,
        }
    }

    #[inline]
    fn matches(&self, line: &str) -> bool {
        match self {
            Self::None => true,
            Self::Literal {
                raw,
                lower,
                ascii_lower,
                finder,
            } => {
                if let Some(f) = finder {
                    f.find(line.as_bytes()).is_some()
                } else if let Some(needle) = ascii_lower {
                    contains_ascii_case_insensitive(line.as_bytes(), needle)
                } else if lower.is_empty() {
                    line.contains(raw.as_str())
                } else {
                    line.to_lowercase().contains(lower.as_str())
                }
            }
            Self::Regex(re) => re.is_match(line),
        }
    }
    fn find_all_byte_ranges(
        &self,
        text: &str,
        text_lower: Option<&str>,
        case_sensitive: bool,
    ) -> Vec<(usize, usize)> {
        let mut ranges = Vec::new();
        match self {
            Self::None => {}
            Self::Literal {
                raw, lower, finder, ..
            } => {
                if case_sensitive {
                    if let Some(f) = finder {
                        let bytes = text.as_bytes();
                        let mut from = 0;
                        while from < bytes.len() {
                            let Some(pos) = f.find(&bytes[from..]) else {
                                break;
                            };
                            let start = from + pos;
                            let end = start + raw.len();
                            ranges.push((start, end));
                            from = end.max(start + 1);
                        }
                    } else {
                        let mut from = 0;
                        while let Some(pos) = text[from..].find(raw.as_str()) {
                            let start = from + pos;
                            let end = start + raw.len();
                            ranges.push((start, end));
                            from = end.max(start + 1);
                        }
                    }
                } else {
                    let hay = match text_lower {
                        Some(tl) => std::borrow::Cow::Borrowed(tl),
                        None => std::borrow::Cow::Owned(text.to_lowercase()),
                    };
                    let mut from = 0;
                    while let Some(pos) = hay[from..].find(lower.as_str()) {
                        let start = from + pos;
                        let end = start + lower.len();
                        ranges.push((start, end));
                        from = end.max(start + 1);
                    }
                }
            }
            Self::Regex(re) => {
                for m in re.find_iter(text) {
                    if m.end() > m.start() {
                        ranges.push((m.start(), m.end()));
                    }
                }
            }
        }
        ranges
    }
}

/// Core text search matcher supporting literal/regex multi-term include and exclude rules.
#[derive(Debug, Clone)]
pub struct SearchMatcher {
    include_terms: Vec<PatternMatcher>,
    include_mode: FilterCombineMode,
    exclude_terms: Vec<PatternMatcher>,
    case_sensitive: bool,
}

impl SearchMatcher {
    pub fn compile_search(
        include: &str,
        exclude: &str,
        case_sensitive: bool,
        use_regex: bool,
    ) -> Result<Self, AppError> {
        Self::compile_search_multi(
            include,
            &[],
            exclude,
            &[],
            FilterCombineMode::All,
            case_sensitive,
            use_regex,
        )
    }

    pub fn compile_search_multi(
        include: &str,
        include_extra: &[String],
        exclude: &str,
        exclude_extra: &[String],
        include_mode: FilterCombineMode,
        case_sensitive: bool,
        use_regex: bool,
    ) -> Result<Self, AppError> {
        let mut include_terms = Vec::new();
        if !include.is_empty() {
            include_terms.push(PatternMatcher::compile(include, case_sensitive, use_regex)?);
        }
        for term in include_extra {
            if !term.is_empty() {
                include_terms.push(PatternMatcher::compile(term, case_sensitive, use_regex)?);
            }
        }
        include_terms.sort_by_key(PatternMatcher::selectivity_key);

        let mut exclude_terms = Vec::new();
        if !exclude.is_empty() {
            exclude_terms.push(PatternMatcher::compile(exclude, case_sensitive, use_regex)?);
        }
        for term in exclude_extra {
            if !term.is_empty() {
                exclude_terms.push(PatternMatcher::compile(term, case_sensitive, use_regex)?);
            }
        }
        exclude_terms.sort_by_key(PatternMatcher::selectivity_key);

        Ok(Self {
            include_terms,
            include_mode,
            exclude_terms,
            case_sensitive,
        })
    }

    pub fn is_literal_only(&self) -> bool {
        !self.include_terms.iter().any(PatternMatcher::is_regex)
            && !self.exclude_terms.iter().any(PatternMatcher::is_regex)
    }

    pub fn max_literal_pattern_bytes(&self) -> usize {
        self.include_terms
            .iter()
            .chain(self.exclude_terms.iter())
            .map(PatternMatcher::literal_utf8_len)
            .max()
            .unwrap_or(0)
    }

    pub fn include_count(&self) -> usize {
        self.include_terms.len()
    }

    pub fn has_excludes(&self) -> bool {
        !self.exclude_terms.is_empty()
    }

    pub fn include_mode(&self) -> FilterCombineMode {
        self.include_mode
    }

    /// Evaluates one streaming segment of a line: updates per-include and exclude flags and returns
    /// sorted deduplicated include match byte offsets within `segment`.
    pub fn eval_segment(
        &self,
        segment: &str,
        seen_includes: &mut [bool],
        seen_exclude: &mut bool,
    ) -> Vec<(usize, usize)> {
        let needs_lower = !self.case_sensitive
            && (self
                .include_terms
                .iter()
                .chain(self.exclude_terms.iter())
                .any(|m| matches!(m, PatternMatcher::Literal { .. })));
        let lower = if needs_lower {
            Some(segment.to_lowercase())
        } else {
            None
        };
        if !*seen_exclude
            && !self.exclude_terms.is_empty()
            && self.exclude_terms.iter().any(|m| m.matches(segment))
        {
            *seen_exclude = true;
        }
        let mut ranges = Vec::new();
        for (idx, inc) in self.include_terms.iter().enumerate() {
            let found = inc.find_all_byte_ranges(segment, lower.as_deref(), self.case_sensitive);
            if !found.is_empty() {
                if let Some(slot) = seen_includes.get_mut(idx) {
                    *slot = true;
                }
                ranges.extend(found);
            }
        }
        if ranges.len() > 1 {
            ranges.sort_by_key(|&(start, end)| (start, std::cmp::Reverse(end)));
            let mut merged: Vec<(usize, usize)> = Vec::with_capacity(ranges.len());
            let mut tail = 0usize;
            for (start, end) in ranges {
                if start >= tail && end > start {
                    merged.push((start, end));
                    tail = end;
                }
            }
            return merged;
        }
        ranges
    }

    #[inline]
    pub fn line_matches(&self, line: &str) -> bool {
        if !self.include_terms.is_empty() {
            let ok = match self.include_mode {
                FilterCombineMode::All => self.include_terms.iter().all(|m| m.matches(line)),
                FilterCombineMode::Any => self.include_terms.iter().any(|m| m.matches(line)),
            };
            if !ok {
                return false;
            }
        }
        !self.exclude_terms.iter().any(|m| m.matches(line))
    }

    pub fn find_line_hits(&self, line: &str) -> Vec<(usize, usize)> {
        if self.include_terms.is_empty() || !self.line_matches(line) {
            return Vec::new();
        }
        let needs_lower = !self.case_sensitive
            && self
                .include_terms
                .iter()
                .any(|m| matches!(m, PatternMatcher::Literal { .. }));
        let lower = if needs_lower {
            Some(line.to_lowercase())
        } else {
            None
        };
        let mut ranges = Vec::new();
        for inc in &self.include_terms {
            ranges.extend(inc.find_all_byte_ranges(line, lower.as_deref(), self.case_sensitive));
        }
        if ranges.len() > 1 {
            ranges.sort_by_key(|&(start, end)| (start, std::cmp::Reverse(end)));
            let mut merged: Vec<(usize, usize)> = Vec::with_capacity(ranges.len());
            let mut tail = 0usize;
            for (start, end) in ranges {
                if start >= tail && end > start {
                    merged.push((start, end));
                    tail = end;
                }
            }
            return merged;
        }
        ranges
    }
}
