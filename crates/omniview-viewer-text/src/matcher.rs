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
pub fn contains_ascii_case_insensitive(haystack: &[u8], needle_lower: &[u8]) -> bool {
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

/// Full case folding of one character for search: Unicode simple folding plus the
/// multi-character full foldings `to_lowercase` misses (`ß` -> `ss`, ligatures),
/// with final sigma folded to `σ` so `ΟΣ` / `ος` / `οσ` all compare equal.
fn fold_char(ch: char, out: &mut String) {
    match ch {
        'ß' | 'ẞ' => out.push_str("ss"),
        'ς' | 'Σ' => out.push('σ'),
        '\u{FB00}' => out.push_str("ff"),
        '\u{FB01}' => out.push_str("fi"),
        '\u{FB02}' => out.push_str("fl"),
        '\u{FB03}' => out.push_str("ffi"),
        '\u{FB04}' => out.push_str("ffl"),
        '\u{FB05}' | '\u{FB06}' => out.push_str("st"),
        _ => out.extend(ch.to_lowercase()),
    }
}

/// Case-folded pattern text (see [`FoldedText`]).
pub fn fold_pattern(pattern: &str) -> String {
    let mut out = String::with_capacity(pattern.len());
    for ch in pattern.chars() {
        fold_char(ch, &mut out);
    }
    out
}

/// True when some non-ASCII character folds to a form containing ASCII
/// bytes (`ß`->`ss`, `ﬀ`->`ff`, `İ`->`i̇`, `K`->`k`, `ſ`->`s`), so an ASCII
/// needle could match text where it does not literally occur. When false,
/// ASCII-needle matching on the raw bytes is exactly equivalent to folded
/// matching: ASCII bytes in UTF-8 only ever encode ASCII characters, and
/// every other character folds to non-ASCII (LOG-14).
pub fn text_has_fold_to_ascii(text: &str) -> bool {
    if text.is_ascii() {
        return false;
    }
    let mut buf = String::new();
    for ch in text.chars() {
        if ch.is_ascii() {
            continue;
        }
        // Common CJK/kana/hangul blocks fold to themselves.
        if matches!(ch, '\u{3040}'..='\u{30ff}' | '\u{3400}'..='\u{9fff}' | '\u{ac00}'..='\u{d7a3}' | '\u{f900}'..='\u{faff}')
        {
            continue;
        }
        buf.clear();
        fold_char(ch, &mut buf);
        if buf.bytes().any(|b| b.is_ascii()) {
            return true;
        }
    }
    false
}

/// Non-overlapping ASCII case-insensitive occurrences as byte ranges,
/// quota-bounded like [`FoldedText::find_ranges_limited`].
pub fn find_ascii_ci_ranges_limited(
    text: &str,
    needle_lower: &[u8],
    limit: usize,
) -> (Vec<(usize, usize)>, bool) {
    let mut ranges = Vec::new();
    if needle_lower.is_empty() {
        return (ranges, false);
    }
    let hay = text.as_bytes();
    let n = needle_lower.len();
    if hay.len() < n {
        return (ranges, false);
    }
    let first_l = needle_lower[0];
    let first_u = first_l.to_ascii_uppercase();
    let mut pos = 0usize;
    while pos + n <= hay.len() {
        let Some(rel) = memchr::memchr2(first_l, first_u, &hay[pos..=hay.len() - n]) else {
            break;
        };
        let idx = pos + rel;
        if hay[idx..idx + n].eq_ignore_ascii_case(needle_lower) {
            if ranges.len() >= limit {
                return (ranges, true);
            }
            ranges.push((idx, idx + n));
            pos = idx + n;
        } else {
            pos = idx + 1;
        }
    }
    (ranges, false)
}

/// Zero-allocation ASCII / scratch-reusing Unicode case-insensitive substring test.
pub(crate) fn contains_case_insensitive_with_buf(
    haystack: &str,
    needle_folded: &str,
    ascii_needle_lower: Option<&[u8]>,
    scratch: &mut String,
) -> bool {
    if needle_folded.is_empty() {
        return true;
    }
    if let Some(ascii) = ascii_needle_lower {
        if contains_ascii_case_insensitive(haystack.as_bytes(), ascii) {
            return true;
        }
        if !text_has_fold_to_ascii(haystack) {
            return false;
        }
    }
    scratch.clear();
    for ch in haystack.chars() {
        fold_char(ch, scratch);
    }
    scratch.contains(needle_folded)
}

/// Raw-byte pre-screen for one literal needle against an undecoded line in
/// an ASCII-compatible encoding (`utf16_be`: `None` byte-oriented, `Some`
/// UTF-16LE/BE). Returns `false` only when the decoded line provably cannot
/// match: ASCII characters encode as themselves (trail bytes may cause
/// false positives, never false negatives), and case-insensitive needles
/// containing fold-expansion output letters (`s f i k`, from `ß ﬀ İ K`)
/// are never screened out. Callers must exclude ISO-2022-JP (stateful)
/// and UTF-8 (already borrowed) (LOG-14).
pub fn raw_ascii_needle_may_match(
    raw: &[u8],
    raw_needle: &str,
    lower_needle: &str,
    case_sensitive: bool,
    utf16_be: Option<bool>,
) -> bool {
    if !raw_needle.is_ascii() || raw_needle.is_empty() {
        return true;
    }
    if !case_sensitive
        && lower_needle
            .bytes()
            .any(|b| matches!(b, b's' | b'f' | b'i' | b'k'))
    {
        return true;
    }
    match utf16_be {
        None => {
            if case_sensitive {
                memchr::memmem::find(raw, raw_needle.as_bytes()).is_some()
            } else {
                contains_ascii_case_insensitive(raw, lower_needle.as_bytes())
            }
        }
        Some(is_be) => {
            let needle: &[u8] = if case_sensitive {
                raw_needle.as_bytes()
            } else {
                lower_needle.as_bytes()
            };
            let unit = |raw: &[u8], i: usize| -> u16 {
                if is_be {
                    u16::from_be_bytes([raw[i], raw[i + 1]])
                } else {
                    u16::from_le_bytes([raw[i], raw[i + 1]])
                }
            };
            if raw.len() < needle.len() * 2 {
                return false;
            }
            let mut i = 0usize;
            while i + needle.len() * 2 <= raw.len() {
                let first = unit(raw, i);
                let first_ok = if case_sensitive {
                    first == needle[0] as u16
                } else {
                    first < 128 && (first as u8).eq_ignore_ascii_case(&needle[0])
                };
                if first_ok
                    && needle.iter().enumerate().all(|(j, &nb)| {
                        let u = unit(raw, i + j * 2);
                        if case_sensitive {
                            u == nb as u16
                        } else {
                            u < 128 && (u as u8).eq_ignore_ascii_case(&nb)
                        }
                    })
                {
                    return true;
                }
                i += 2;
            }
            false
        }
    }
}

/// Case-folded text with a map from folded byte offsets back to original byte
/// offsets. Folding can change byte lengths (`İ` -> `i̇`, `ß` -> `ss`), so offsets
/// found in the folded string must never be used as original offsets directly:
/// they can land mid-character or on the wrong character entirely.
pub struct FoldedText {
    folded: String,
    /// `(folded_start, original_start)` per original character, plus a sentinel
    /// `(folded_len, original_len)`.
    map: Vec<(u32, u32)>,
    original_len: usize,
}

impl FoldedText {
    pub fn new(text: &str) -> Self {
        let mut folded = String::with_capacity(text.len());
        let mut map = Vec::with_capacity(text.len() / 2 + 1);
        for (orig_start, ch) in text.char_indices() {
            map.push((folded.len() as u32, orig_start as u32));
            fold_char(ch, &mut folded);
        }
        map.push((folded.len() as u32, text.len() as u32));
        Self {
            folded,
            map,
            original_len: text.len(),
        }
    }

    pub fn contains(&self, folded_pattern: &str) -> bool {
        self.folded.contains(folded_pattern)
    }

    /// Original byte offset for a folded byte offset. An offset inside one
    /// character's expansion maps to that character's start (for a match start)
    /// or end (for a match end), so ranges always cover whole characters.
    fn original_offset(&self, folded_pos: usize, is_end: bool) -> usize {
        if folded_pos >= self.folded.len() {
            return self.original_len;
        }
        let idx = match self
            .map
            .binary_search_by_key(&(folded_pos as u32), |&(f, _)| f)
        {
            Ok(i) => return self.map[i].1 as usize,
            Err(i) => i - 1,
        };
        if is_end {
            self.map[idx + 1].1 as usize
        } else {
            self.map[idx].1 as usize
        }
    }

    /// Non-overlapping occurrences of `folded_pattern`, as original byte
    /// ranges, stopping once `limit` ranges are collected. The second return
    /// value reports whether at least one more occurrence exists beyond the
    /// limit, so callers can mark truncation without enumerating every hit
    /// in a dense segment (LOG-13).
    pub fn find_ranges_limited(
        &self,
        folded_pattern: &str,
        limit: usize,
    ) -> (Vec<(usize, usize)>, bool) {
        let mut ranges = Vec::new();
        if folded_pattern.is_empty() {
            return (ranges, false);
        }
        let mut from = 0usize;
        while let Some(pos) = self.folded[from..].find(folded_pattern) {
            if ranges.len() >= limit {
                return (ranges, true);
            }
            let start = from + pos;
            let end = start + folded_pattern.len();
            ranges.push((
                self.original_offset(start, false),
                self.original_offset(end, true),
            ));
            from = end.max(start + 1);
        }
        (ranges, false)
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

    /// Whether matching this literal against `text` needs the folded form:
    /// non-ASCII patterns always do on non-ASCII text; ASCII patterns only
    /// when a fold-to-ASCII character is present (LOG-14).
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
                } else if lower.is_empty() {
                    line.contains(raw.as_str())
                } else if let Some(needle) = ascii_lower {
                    contains_ascii_case_insensitive(line.as_bytes(), needle)
                        || (text_has_fold_to_ascii(line) && FoldedText::new(line).contains(lower))
                } else if line.is_ascii() {
                    line.to_ascii_lowercase().contains(lower.as_str())
                } else {
                    FoldedText::new(line).contains(lower)
                }
            }
            Self::Regex(re) => re.is_match(line),
        }
    }
    /// Enumerates at most `limit` ranges; the flag reports one more match
    /// beyond the limit. Quota lives here, at enumeration time, so a dense
    /// segment cannot materialize millions of ranges before a cap check.
    fn find_all_byte_ranges_limited(
        &self,
        text: &str,
        text_lower: Option<&FoldedText>,
        case_sensitive: bool,
        limit: usize,
    ) -> (Vec<(usize, usize)>, bool) {
        let mut ranges = Vec::new();
        let mut overflow = false;
        match self {
            Self::None => {}
            Self::Literal {
                raw,
                lower,
                ascii_lower,
                finder,
            } => {
                if case_sensitive {
                    if let Some(f) = finder {
                        let bytes = text.as_bytes();
                        let mut from = 0;
                        while from < bytes.len() {
                            let Some(pos) = f.find(&bytes[from..]) else {
                                break;
                            };
                            if ranges.len() >= limit {
                                overflow = true;
                                break;
                            }
                            let start = from + pos;
                            let end = start + raw.len();
                            ranges.push((start, end));
                            from = end.max(start + 1);
                        }
                    } else {
                        let mut from = 0;
                        while let Some(pos) = text[from..].find(raw.as_str()) {
                            if ranges.len() >= limit {
                                overflow = true;
                                break;
                            }
                            let start = from + pos;
                            let end = start + raw.len();
                            ranges.push((start, end));
                            from = end.max(start + 1);
                        }
                    }
                } else if let Some(needle) = ascii_lower
                    .as_ref()
                    .filter(|_| !text_has_fold_to_ascii(text))
                {
                    let (found, over) =
                        find_ascii_ci_ranges_limited(text, needle.as_slice(), limit);
                    ranges = found;
                    overflow = over;
                } else if text.is_ascii() && lower.is_ascii() {
                    let hay = text.to_ascii_lowercase();
                    let mut from = 0;
                    while let Some(pos) = hay[from..].find(lower.as_str()) {
                        if ranges.len() >= limit {
                            overflow = true;
                            break;
                        }
                        let start = from + pos;
                        let end = start + lower.len();
                        ranges.push((start, end));
                        from = end.max(start + 1);
                    }
                } else {
                    let (found, over) = match text_lower {
                        Some(folded) => folded.find_ranges_limited(lower, limit),
                        None => FoldedText::new(text).find_ranges_limited(lower, limit),
                    };
                    ranges = found;
                    overflow = over;
                }
            }
            Self::Regex(re) => {
                for m in re.find_iter(text) {
                    if m.end() > m.start() {
                        if ranges.len() >= limit {
                            overflow = true;
                            break;
                        }
                        ranges.push((m.start(), m.end()));
                    }
                }
            }
        }
        (ranges, overflow)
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

    /// Whether an undecoded raw line could match the include terms; see
    /// [`raw_ascii_needle_may_match`] for the safety contract.
    pub fn raw_may_match(&self, raw: &[u8], utf16_be: Option<bool>) -> bool {
        if self.include_terms.is_empty() {
            return true;
        }
        match self.include_mode {
            FilterCombineMode::All => self
                .include_terms
                .iter()
                .all(|m| m.raw_may_match(raw, self.case_sensitive, utf16_be)),
            FilterCombineMode::Any => self
                .include_terms
                .iter()
                .any(|m| m.raw_may_match(raw, self.case_sensitive, utf16_be)),
        }
    }

    pub fn has_excludes(&self) -> bool {
        !self.exclude_terms.is_empty()
    }

    pub fn include_mode(&self) -> FilterCombineMode {
        self.include_mode
    }

    /// Fast SIMD pre-filter for an ASCII-only byte block (`block.is_ascii()`).
    /// Returns `false` only when it is mathematically impossible for any line in
    /// `block` to satisfy the literal include terms (even accounting for full
    /// Unicode case-folding such as `ß` -> `ss`).
    pub(crate) fn ascii_block_may_match(&self, block: &[u8]) -> bool {
        if !self.is_literal_only() || self.include_terms.is_empty() {
            return true;
        }
        let term_may_match = |term: &PatternMatcher| -> bool {
            match term {
                PatternMatcher::None => true,
                PatternMatcher::Regex(_) => true,
                PatternMatcher::Literal {
                    raw,
                    lower,
                    ascii_lower,
                    finder,
                } => {
                    if let Some(f) = finder {
                        f.find(block).is_some()
                    } else if lower.is_empty() {
                        memchr::memmem::find(block, raw.as_bytes()).is_some()
                    } else if let Some(needle) = ascii_lower {
                        contains_ascii_case_insensitive(block, needle)
                    } else if lower.is_ascii() {
                        // e.g. Unicode pattern "ß" folds to ASCII "ss"
                        contains_ascii_case_insensitive(block, lower.as_bytes())
                    } else {
                        // Non-ASCII folded needle cannot match an all-ASCII block.
                        false
                    }
                }
            }
        };
        match self.include_mode {
            FilterCombineMode::All => self.include_terms.iter().all(term_may_match),
            FilterCombineMode::Any => self.include_terms.iter().any(term_may_match),
        }
    }

    /// Sorts, deduplicates overlapping ranges, and caps at `limit`; the flag
    /// reports ranges beyond the limit (including per-term overflow).
    fn merge_ranges_limited(
        mut ranges: Vec<(usize, usize)>,
        overflow: bool,
        limit: usize,
    ) -> (Vec<(usize, usize)>, bool) {
        if ranges.len() > 1 {
            ranges.sort_by_key(|&(start, end)| (start, std::cmp::Reverse(end)));
            let mut merged: Vec<(usize, usize)> = Vec::with_capacity(ranges.len().min(limit));
            let mut tail = 0usize;
            let mut over = overflow;
            for (start, end) in ranges {
                if start >= tail && end > start {
                    if merged.len() >= limit {
                        over = true;
                        break;
                    }
                    merged.push((start, end));
                    tail = end;
                }
            }
            return (merged, over);
        }
        if ranges.len() > limit {
            ranges.truncate(limit);
            return (ranges, true);
        }
        (ranges, overflow)
    }

    /// Evaluates one streaming segment of a line: updates per-include and
    /// exclude flags and returns sorted deduplicated include match byte
    /// offsets within `segment`, capped at `limit` ranges. The flag reports
    /// at least one more match beyond the limit (LOG-13 quota).
    pub fn eval_segment_limited(
        &self,
        segment: &str,
        seen_includes: &mut [bool],
        seen_exclude: &mut bool,
        limit: usize,
    ) -> (Vec<(usize, usize)>, bool) {
        let needs_lower = !self.case_sensitive
            && self
                .include_terms
                .iter()
                .chain(self.exclude_terms.iter())
                .any(|m| m.needs_fold(segment));
        let lower = if needs_lower && !segment.is_ascii() {
            Some(FoldedText::new(segment))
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
        let mut overflow = false;
        for (idx, inc) in self.include_terms.iter().enumerate() {
            // Each term enumerates at most limit+1 so seen-flags stay exact
            // while total materialization stays quota-bounded.
            let (found, over) = inc.find_all_byte_ranges_limited(
                segment,
                lower.as_ref(),
                self.case_sensitive,
                limit.saturating_add(1),
            );
            if !found.is_empty() || over {
                if let Some(slot) = seen_includes.get_mut(idx) {
                    *slot = true;
                }
                ranges.extend(found);
                overflow = overflow || over;
            }
        }
        Self::merge_ranges_limited(ranges, overflow, limit)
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

    /// Line hits capped at `limit` ranges; the flag reports one more match
    /// beyond the limit.
    pub fn find_line_hits_limited(&self, line: &str, limit: usize) -> (Vec<(usize, usize)>, bool) {
        if self.include_terms.is_empty() || !self.line_matches(line) {
            return (Vec::new(), false);
        }
        let needs_lower =
            !self.case_sensitive && self.include_terms.iter().any(|m| m.needs_fold(line));
        let lower = if needs_lower && !line.is_ascii() {
            Some(FoldedText::new(line))
        } else {
            None
        };
        let mut ranges = Vec::new();
        let mut overflow = false;
        for inc in &self.include_terms {
            let (found, over) = inc.find_all_byte_ranges_limited(
                line,
                lower.as_ref(),
                self.case_sensitive,
                limit.saturating_add(1),
            );
            ranges.extend(found);
            overflow = overflow || over;
        }
        Self::merge_ranges_limited(ranges, overflow, limit)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hits(query: &str, line: &str) -> Vec<(usize, usize)> {
        SearchMatcher::compile_search(query, "", false, false)
            .expect("compile")
            .find_line_hits_limited(line, usize::MAX)
            .0
    }

    #[test]
    fn case_fold_ranges_map_back_to_original_bytes() {
        // İ (2 bytes) folds to i + combining dot (3 bytes): the match after it
        // must not shift, and slicing the original at the range must not panic.
        let line = "İstanbul TARGET";
        let ranges = hits("target", line);
        assert_eq!(ranges.len(), 1);
        assert_eq!(&line[ranges[0].0..ranges[0].1], "TARGET");
        // Searching the folded form finds the whole original character.
        let ranges = hits("i̇stanbul", line);
        assert_eq!(&line[ranges[0].0..ranges[0].1], "İstanbul");
        // ASCII pattern matching inside an expansion covers the whole character.
        let ranges = hits("i", "xİy");
        assert_eq!(ranges, vec![(1, 3)]);

        // ß folds to ss in both directions.
        let line = "Die Straße ist lang";
        let ranges = hits("STRASSE", line);
        assert_eq!(&line[ranges[0].0..ranges[0].1], "Straße");
        let ranges = hits("straße", "STRASSE");
        assert_eq!(ranges, vec![(0, 7)]);

        // Final sigma: ΟΣ / ος / οσ are the same search.
        for query in ["ΟΣ", "ος", "οσ"] {
            let ranges = hits(query, "xΟΣy");
            assert_eq!(ranges.len(), 1, "{query}");
            assert_eq!(&"xΟΣy"[ranges[0].0..ranges[0].1], "ΟΣ");
        }

        // Ligature ﬀ folds to ff and maps to the single original character.
        let line = "aﬀb";
        let ranges = hits("FF", line);
        assert_eq!(&line[ranges[0].0..ranges[0].1], "ﬀ");
    }

    #[test]
    fn unicode_property_support_matches_compiled_regex_features() {
        // TXT-05 pin, updated for Cargo feature unification: the standalone
        // workspace regex build enables `unicode-perl` + `unicode-case` +
        // `unicode-gencat` + `unicode-script`, while `tauri-utils` also pulls
        // in `regex/default` (including `unicode-bool`) during workspace builds.
        let matcher = SearchMatcher::compile_search(r"\p{Nd}+", "", true, true).unwrap();
        let ranges = matcher.find_line_hits_limited("a١٢٣b456", usize::MAX).0;
        assert_eq!(ranges.len(), 2);
        let matcher = SearchMatcher::compile_search(r"\p{White_Space}", "", true, true).unwrap();
        assert!(matcher.line_matches("a\u{3000}b"));
        // Category: letters across scripts, not digits/punctuation.
        let matcher = SearchMatcher::compile_search(r"\p{L}+", "", true, true).unwrap();
        let ranges = matcher
            .find_line_hits_limited("世界 abc 123 ひらがな", usize::MAX)
            .0;
        assert_eq!(ranges.len(), 3);
        assert_eq!(&"世界 abc 123 ひらがな"[ranges[0].0..ranges[0].1], "世界");
        // Script, both long and short property names.
        let matcher = SearchMatcher::compile_search(r"\p{Script=Han}+", "", true, true).unwrap();
        let ranges = matcher
            .find_line_hits_limited("abc世界def漢字", usize::MAX)
            .0;
        assert_eq!(ranges.len(), 2);
        let matcher = SearchMatcher::compile_search(r"\p{sc=Hiragana}+", "", true, true).unwrap();
        assert!(matcher.line_matches("ひらがな"));
        assert!(!matcher.line_matches("カタカナ"));
        // Combining mark category matches the mark, not the base letter.
        let matcher = SearchMatcher::compile_search(r"\p{Mn}", "", true, true).unwrap();
        assert!(matcher.line_matches("cafe\u{301}"));
        assert!(!matcher.line_matches("café"));
        // `\p{Alphabetic}+` and `\p{Emoji}` depend on whether `unicode-bool`
        // was unified in (e.g. via `tauri-utils` in desktop workspace builds):
        // either way they must never silently return zero hits.
        match SearchMatcher::compile_search(r"\p{Alphabetic}+", "", true, true) {
            Ok(m) => {
                assert!(m.line_matches("abc"));
                assert!(!m.line_matches("123"));
            }
            Err(err) => {
                assert!(
                    err.params["detail"]
                        .as_str()
                        .is_some_and(|d| d.starts_with("INVALID_REGEX")),
                    "\\p{{Alphabetic}}+: {err:?}"
                );
            }
        }
        match SearchMatcher::compile_search(r"\p{Emoji}", "", true, true) {
            Ok(m) => {
                assert!(m.line_matches("😀"));
                assert!(!m.line_matches("plain"));
            }
            Err(err) => {
                assert!(
                    err.params["detail"]
                        .as_str()
                        .is_some_and(|d| d.starts_with("INVALID_REGEX")),
                    "\\p{{Emoji}}: {err:?}"
                );
            }
        }
        let err = SearchMatcher::compile_search(r"\p{InvalidProp}", "", true, true)
            .expect_err("unsupported property rejected");
        assert!(
            err.params["detail"]
                .as_str()
                .is_some_and(|d| d.starts_with("INVALID_REGEX")),
            "\\p{{InvalidProp}}: {err:?}"
        );
        // Combining sequences are code points, not graphemes, on both the
        // engine and the JS highlight side: precomposed é does not match
        // e + combining acute, and vice versa.
        let matcher = SearchMatcher::compile_search("é", "", true, true).unwrap();
        assert!(!matcher.line_matches("cafe\u{301}"));
        let matcher = SearchMatcher::compile_search("e\u{301}", "", true, true).unwrap();
        assert!(!matcher.line_matches("café"));
        assert!(matcher.line_matches("cafe\u{301}"));
    }

    #[test]
    fn dense_segment_enumeration_stops_at_quota() {
        // LOG-13: a 4 MiB single-char segment used to materialize ~4M ranges
        // (~64 MiB) before the 10k cap was checked.
        let segment = "a".repeat(4 * 1024 * 1024);
        let matcher = SearchMatcher::compile_search("a", "", true, false).unwrap();
        let mut seen = vec![false; 1];
        let mut excluded = false;
        let (ranges, overflow) =
            matcher.eval_segment_limited(&segment, &mut seen, &mut excluded, 10_001);
        assert_eq!(ranges.len(), 10_001);
        assert!(overflow);
        assert_eq!(seen, vec![true]);
        let (hits, overflow) = matcher.find_line_hits_limited(&segment, 10_000);
        assert_eq!(hits.len(), 10_000);
        assert!(overflow);
        // Regex and folded paths obey the same quota.
        let regex = SearchMatcher::compile_search("a", "", true, true).unwrap();
        let (hits, overflow) = regex.find_line_hits_limited(&segment, 100);
        assert_eq!(hits.len(), 100);
        assert!(overflow);
        let folded = SearchMatcher::compile_search("A", "", false, false).unwrap();
        let (hits, overflow) = folded.find_line_hits_limited(&segment, 100);
        assert_eq!(hits.len(), 100);
        assert!(overflow);
    }

    #[test]
    fn case_fold_boolean_matches_agree_with_ranges() {
        let matcher = SearchMatcher::compile_search("strasse", "", false, false).unwrap();
        assert!(matcher.line_matches("STRASSE"));
        assert!(matcher.line_matches("straße"));
        assert!(!matcher.line_matches("strase"));
    }

    #[test]
    fn ascii_needle_on_cjk_line_matches_folded_semantics() {
        // LOG-14: byte pre-screen must agree with full folding, including
        // fold-to-ASCII expansions and multibyte boundaries.
        for (query, line, expect) in [
            ("error", "中文日志 ERROR 发生", true),
            ("error", "中文日志 eror 发生", false),
            ("strasse", "中文 straße 街道", true),
            ("ff", "中文 ﬀ 合字", true),
            ("i", "xİy 中文", true),
            ("k", "温度 K 中文", true),
            ("s", "long ſ 中文", false), // ſ does not fold in existing semantics
            ("target", "İstanbul TARGET", true),
            ("abc", "中文aXbc", false),
        ] {
            let m = SearchMatcher::compile_search(query, "", false, false).unwrap();
            assert_eq!(m.line_matches(line), expect, "{query} in {line}");
            let hits = m.find_line_hits_limited(line, usize::MAX).0;
            assert_eq!(!hits.is_empty(), expect, "hits {query} in {line}");
            for (a, b) in hits {
                assert!(line.is_char_boundary(a) && line.is_char_boundary(b));
            }
        }
        assert!(!text_has_fold_to_ascii("中文日志 ERROR"));
        assert!(text_has_fold_to_ascii("straße"));
    }
}
