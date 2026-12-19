use omniview_core::{AppError, ResourceHandle};
use serde::{Deserialize, Serialize};
use std::io::{Read, Seek, SeekFrom};

const CURSOR_BUF_BYTES: usize = 64 * 1024;
const MAX_KEY_BYTES: usize = 1024;
const MAX_PREVIEW_BYTES: usize = 200;
const MAX_NODE_READ_BYTES: usize = 4 * 1024 * 1024;
/// Bounds of the opt-in `preview_chars` budget (characters per child).
const MIN_PREVIEW_CHARS: usize = 16;
const MAX_PREVIEW_CHARS: usize = 8 * 1024;
const MAX_NUMBER_PREVIEW_BYTES: usize = 128;
const MAX_WORD_PREVIEW_BYTES: usize = 32;
pub const MAX_NON_UTF8_JSON_DECODE_BYTES: u64 = 16 * 1024 * 1024;

pub fn is_utf8_encoding(encoding: &str) -> bool {
    let trimmed = encoding.trim();
    trimmed.eq_ignore_ascii_case("utf-8") || trimmed.eq_ignore_ascii_case("utf8")
}

/// Converts raw document bytes into a UTF-8 byte slice suitable for the JSON tree scanner,
/// stripping any leading BOM. Borrows zero-copy for BOM-less UTF-8.
pub fn decode_json_bytes_for_tree<'a>(
    bytes: &'a [u8],
    encoding: &str,
) -> std::borrow::Cow<'a, [u8]> {
    if is_utf8_encoding(encoding) && !bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return std::borrow::Cow::Borrowed(bytes);
    }
    let enc = omniview_viewer_text::encoding::resolve_encoding(encoding);
    let cow = omniview_viewer_text::encoding::decode_bytes_cow(bytes, enc, true);
    match cow {
        std::borrow::Cow::Borrowed(s) => std::borrow::Cow::Borrowed(s.as_bytes()),
        std::borrow::Cow::Owned(s) => std::borrow::Cow::Owned(s.into_bytes()),
    }
}

pub fn inspect_json_children_encoded(
    bytes: &[u8],
    encoding: &str,
    start_byte: u64,
    end_byte: u64,
    offset: u64,
    limit: usize,
    preview_chars: Option<usize>,
) -> Result<TextJsonChildrenResponse, AppError> {
    let utf8 = decode_json_bytes_for_tree(bytes, encoding);
    inspect_json_children_small(&utf8, start_byte, end_byte, offset, limit, preview_chars)
}

pub fn read_json_node_encoded(
    bytes: &[u8],
    encoding: &str,
    start_byte: u64,
    end_byte: u64,
    max_bytes: usize,
) -> TextJsonNodeSliceResponse {
    let utf8 = decode_json_bytes_for_tree(bytes, encoding);
    read_json_node_small(&utf8, start_byte, end_byte, max_bytes)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum JsonLazyKind {
    Object,
    Array,
    String,
    Number,
    Boolean,
    Null,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct JsonLazyChild {
    pub key: Option<String>,
    pub index: u64,
    pub kind: JsonLazyKind,
    pub start_byte: u64,
    pub end_byte: u64,
    pub preview: String,
    /// Only present when the caller opted into `preview_chars`: `true` when `preview` is a
    /// strict prefix of the value. Legacy callers keep the in-band `…` marker and never see
    /// this field, so their serialized responses stay byte-for-byte unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_truncated: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct TextJsonChildrenResponse {
    pub container_kind: JsonLazyKind,
    pub start_byte: u64,
    pub end_byte: u64,
    pub offset: u64,
    pub children: Vec<JsonLazyChild>,
    pub has_more: bool,
    pub is_jsonl: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct TextJsonNodeSliceResponse {
    pub content: String,
    pub byte_len: u64,
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum JsonSearchMatchIn {
    Key,
    Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct JsonSearchPathSegment {
    pub key: Option<String>,
    pub index: u64,
    pub start_byte: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct JsonSearchHit {
    pub path: Vec<JsonSearchPathSegment>,
    pub match_in: JsonSearchMatchIn,
    pub kind: JsonLazyKind,
    pub start_byte: u64,
    pub end_byte: u64,
    pub preview: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct TextJsonSearchResponse {
    pub query: String,
    pub matches: Vec<JsonSearchHit>,
    pub truncated: bool,
    pub cancelled: bool,
    pub error: Option<String>,
}

/// How much of a scanned value should be captured as its row preview.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PreviewSpec {
    /// The child is skipped (before `offset`): capture nothing.
    Skip,
    /// Behaviour from before `preview_chars` existed, kept byte-for-byte: strings cut at
    /// `MAX_PREVIEW_BYTES` with a trailing `…`, containers as `{…}` / `[…]`.
    Legacy,
    /// Opt-in: up to N characters, never cut inside a UTF-8 sequence, truncation reported
    /// out-of-band. Strings are unescaped; containers are their compact raw JSON text.
    Chars(usize),
}

impl PreviewSpec {
    fn captures(self) -> bool {
        self != PreviewSpec::Skip
    }
}

/// Bounded capture buffer for row previews.
///
/// For valid UTF-8 it stops exactly after `max_chars` characters and never inside a sequence.
/// The input is not guaranteed to be UTF-8 (a GBK or binary file can be opened in the JSON
/// tree), so two further bounds make "at most `max_chars` characters" hold for any bytes:
/// a hard byte cap while capturing, and a character cut after lossy decoding.
struct CharBudgetBuf {
    bytes: Vec<u8>,
    max_chars: usize,
    /// A UTF-8 character is at most 4 bytes, so valid input never reaches this before
    /// `max_chars`; it only bites on bytes that never start a character.
    max_bytes: usize,
    chars: usize,
    truncated: bool,
}

impl CharBudgetBuf {
    fn new(max_chars: usize) -> Self {
        Self {
            bytes: Vec::with_capacity(max_chars.min(256)),
            max_chars,
            max_bytes: max_chars.saturating_mul(4),
            chars: 0,
            truncated: false,
        }
    }

    fn push(&mut self, b: u8) {
        if self.truncated {
            return;
        }
        // A byte that is not a UTF-8 continuation byte starts a new character.
        let starts_char = (b & 0xC0) != 0x80;
        if (starts_char && self.chars >= self.max_chars) || self.bytes.len() >= self.max_bytes {
            self.truncated = true;
            return;
        }
        if starts_char {
            self.chars += 1;
        }
        self.bytes.push(b);
    }

    fn push_char(&mut self, ch: char) {
        let mut tmp = [0u8; 4];
        for &b in ch.encode_utf8(&mut tmp).as_bytes() {
            self.push(b);
        }
    }

    fn into_parts(self) -> (String, bool) {
        let mut text = String::from_utf8_lossy(&self.bytes).into_owned();
        let mut truncated = self.truncated;
        // Lossy decoding turns every invalid byte into its own U+FFFD, which can exceed the
        // character budget; valid input is already within it and is left untouched.
        if let Some((cut, _)) = text.char_indices().nth(self.max_chars) {
            text.truncate(cut);
            truncated = true;
        }
        (text, truncated)
    }
}

struct ScannedValue {
    kind: JsonLazyKind,
    start: u64,
    end: u64,
    preview: String,
    preview_truncated: Option<bool>,
}

impl ScannedValue {
    fn into_child(self, key: Option<String>, index: u64) -> JsonLazyChild {
        JsonLazyChild {
            key,
            index,
            kind: self.kind,
            start_byte: self.start,
            end_byte: self.end,
            preview: self.preview,
            preview_truncated: self.preview_truncated,
        }
    }
}

enum CursorSource<'a> {
    Slice(&'a [u8]),
    Reader {
        reader: Box<dyn omniview_core::ReadSeek>,
        buf: Vec<u8>,
        buf_file_pos: u64,
        buf_len: usize,
        file_len: u64,
    },
}

struct ByteCursor<'a> {
    src: CursorSource<'a>,
    pos: u64,
    limit: u64,
}

impl<'a> ByteCursor<'a> {
    fn from_slice(bytes: &'a [u8], start: u64, end: u64) -> Self {
        let len = bytes.len() as u64;
        let clamped_end = if end == 0 || end > len { len } else { end };
        Self {
            src: CursorSource::Slice(bytes),
            pos: start.min(clamped_end),
            limit: clamped_end,
        }
    }

    fn from_handle(
        handle: &dyn ResourceHandle,
        file_len: u64,
        start: u64,
        end: u64,
    ) -> Result<Self, AppError> {
        let clamped_end = if end == 0 || end > file_len {
            file_len
        } else {
            end
        };
        let clamped_start = start.min(clamped_end);
        let mut reader = handle.open_seekable_reader()?;
        reader
            .seek(SeekFrom::Start(clamped_start))
            .map_err(|e| AppError::internal(format!("json seek: {e}")))?;
        Ok(Self {
            src: CursorSource::Reader {
                reader,
                buf: vec![0u8; CURSOR_BUF_BYTES],
                buf_file_pos: clamped_start,
                buf_len: 0,
                file_len: clamped_end,
            },
            pos: clamped_start,
            limit: clamped_end,
        })
    }

    fn pos(&self) -> u64 {
        self.pos
    }

    fn peek(&mut self) -> Result<Option<u8>, AppError> {
        if self.pos >= self.limit {
            return Ok(None);
        }
        match &mut self.src {
            CursorSource::Slice(bytes) => Ok(bytes.get(self.pos as usize).copied()),
            CursorSource::Reader {
                reader,
                buf,
                buf_file_pos,
                buf_len,
                file_len,
            } => {
                if self.pos >= *buf_file_pos && self.pos < *buf_file_pos + (*buf_len as u64) {
                    return Ok(Some(buf[(self.pos - *buf_file_pos) as usize]));
                }
                if self.pos != *buf_file_pos + (*buf_len as u64) {
                    reader
                        .seek(SeekFrom::Start(self.pos))
                        .map_err(|e| AppError::internal(format!("json re-seek: {e}")))?;
                }
                let max_read = ((*file_len - self.pos) as usize).min(buf.len());
                if max_read == 0 {
                    return Ok(None);
                }
                let n = reader
                    .read(&mut buf[..max_read])
                    .map_err(|e| AppError::internal(format!("json read: {e}")))?;
                *buf_file_pos = self.pos;
                *buf_len = n;
                if n == 0 {
                    Ok(None)
                } else {
                    Ok(Some(buf[0]))
                }
            }
        }
    }

    fn next_byte(&mut self) -> Result<Option<u8>, AppError> {
        let b = self.peek()?;
        if b.is_some() {
            self.pos += 1;
        }
        Ok(b)
    }

    fn skip_bom(&mut self) -> Result<(), AppError> {
        if self.pos == 0 && self.peek()? == Some(0xEF) {
            let saved = self.pos;
            self.next_byte()?;
            if self.next_byte()? == Some(0xBB) && self.next_byte()? == Some(0xBF) {
                return Ok(());
            }
            self.pos = saved;
        }
        Ok(())
    }

    fn skip_ws_and_comments(&mut self) -> Result<(), AppError> {
        loop {
            while let Some(b) = self.peek()? {
                if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
                    self.pos += 1;
                } else {
                    break;
                }
            }
            if self.peek()? != Some(b'/') {
                return Ok(());
            }
            let saved = self.pos;
            self.pos += 1;
            match self.peek()? {
                Some(b'/') => {
                    self.pos += 1;
                    while let Some(b) = self.next_byte()? {
                        if b == b'\n' {
                            break;
                        }
                    }
                }
                Some(b'*') => {
                    self.pos += 1;
                    let mut prev = 0u8;
                    while let Some(b) = self.next_byte()? {
                        if prev == b'*' && b == b'/' {
                            break;
                        }
                        prev = b;
                    }
                }
                _ => {
                    self.pos = saved;
                    return Ok(());
                }
            }
        }
    }

    /// Scans a quoted string (`"` or `'`) and optionally captures a preview up to `max_capture` bytes.
    fn scan_string(&mut self, max_capture: usize) -> Result<String, AppError> {
        let Some(quote) = self.next_byte()? else {
            return Ok(String::new());
        };
        let mut raw = Vec::with_capacity(max_capture.min(128));
        let mut escaped = false;
        let mut truncated = false;
        while let Some(b) = self.next_byte()? {
            if escaped {
                if raw.len() < max_capture {
                    match b {
                        b'n' => raw.push(b'\n'),
                        b'r' => raw.push(b'\r'),
                        b't' => raw.push(b'\t'),
                        b'"' => raw.push(b'"'),
                        b'\'' => raw.push(b'\''),
                        b'\\' => raw.push(b'\\'),
                        b'/' => raw.push(b'/'),
                        other => {
                            raw.push(b'\\');
                            if raw.len() < max_capture {
                                raw.push(other);
                            }
                        }
                    }
                } else {
                    truncated = true;
                }
                escaped = false;
                continue;
            }
            if b == b'\\' {
                escaped = true;
                continue;
            }
            if b == quote {
                break;
            }
            if raw.len() < max_capture {
                raw.push(b);
            } else {
                truncated = true;
            }
        }
        let mut s = String::from_utf8_lossy(&raw).into_owned();
        if truncated {
            s.push('…');
        }
        Ok(s)
    }

    /// Scans a quoted string and captures its *unescaped* text up to `max_chars` characters.
    ///
    /// Escapes follow the frontend's lossless JSON parser so both JSON trees render the same
    /// text: `\uXXXX` (including surrogate pairs) is decoded, a backslash before any other
    /// character keeps that character, and a backslash-newline is a JSON5 line continuation.
    /// Returns `(text, truncated)`; the cursor always ends up after the closing quote.
    fn scan_string_preview(&mut self, max_chars: usize) -> Result<(String, bool), AppError> {
        let Some(quote) = self.next_byte()? else {
            return Ok((String::new(), false));
        };
        let mut buf = CharBudgetBuf::new(max_chars);
        while let Some(b) = self.next_byte()? {
            if b == quote {
                break;
            }
            if b != b'\\' {
                buf.push(b);
                continue;
            }
            let Some(esc) = self.next_byte()? else {
                break;
            };
            match esc {
                b'n' => buf.push(b'\n'),
                b'r' => buf.push(b'\r'),
                b't' => buf.push(b'\t'),
                b'b' => buf.push(0x08),
                b'f' => buf.push(0x0C),
                b'u' => self.scan_unicode_escape(&mut buf)?,
                b'\n' => {}
                b'\r' => {
                    if self.peek()? == Some(b'\n') {
                        self.pos += 1;
                    }
                }
                other => buf.push(other),
            }
        }
        Ok(buf.into_parts())
    }

    /// Decodes the code unit after `\u`, pairing a high surrogate with a following `\uDC00`..
    /// `\uDFFF` escape. Malformed escapes degrade like the frontend parser (`\u` kept literally).
    fn scan_unicode_escape(&mut self, buf: &mut CharBudgetBuf) -> Result<(), AppError> {
        let Some(unit) = self.read_hex4()? else {
            buf.push(b'\\');
            buf.push(b'u');
            return Ok(());
        };
        let scalar = if (0xD800..0xDC00).contains(&unit) {
            let saved = self.pos;
            let mut low = None;
            if self.next_byte()? == Some(b'\\') && self.next_byte()? == Some(b'u') {
                low = self.read_hex4()?.filter(|l| (0xDC00..0xE000).contains(l));
            }
            match low {
                Some(l) => 0x10000 + ((unit - 0xD800) << 10) + (l - 0xDC00),
                None => {
                    self.pos = saved;
                    0xFFFD
                }
            }
        } else {
            unit
        };
        buf.push_char(char::from_u32(scalar).unwrap_or('\u{FFFD}'));
        Ok(())
    }

    /// Consumes exactly four hex digits, or nothing at all when they are not all hex digits.
    fn read_hex4(&mut self) -> Result<Option<u32>, AppError> {
        let saved = self.pos;
        let mut value = 0u32;
        for _ in 0..4 {
            match self.peek()?.and_then(|h| (h as char).to_digit(16)) {
                Some(digit) => {
                    value = value * 16 + digit;
                    self.pos += 1;
                }
                None => {
                    self.pos = saved;
                    return Ok(None);
                }
            }
        }
        Ok(Some(value))
    }

    /// Scans an unquoted JSON5 key (identifier) until `:` or whitespace.
    fn scan_unquoted_key(&mut self) -> Result<String, AppError> {
        let mut raw = Vec::new();
        while let Some(b) = self.peek()? {
            if matches!(b, b':' | b' ' | b'\t' | b'\r' | b'\n' | b'}' | b',') {
                break;
            }
            if raw.len() < MAX_KEY_BYTES {
                raw.push(b);
            }
            self.pos += 1;
        }
        Ok(String::from_utf8_lossy(&raw).into_owned())
    }

    /// Scans a full JSON value starting at the current cursor position.
    ///
    /// Nested containers are skipped in O(bytes). With `PreviewSpec::Chars` the same pass also
    /// captures the container's compact raw JSON text (whitespace and comments outside strings
    /// dropped) up to the budget, so no extra I/O is needed for row previews.
    fn scan_value(&mut self, spec: PreviewSpec) -> Result<Option<ScannedValue>, AppError> {
        self.skip_ws_and_comments()?;
        let start = self.pos;
        let Some(first) = self.peek()? else {
            return Ok(None);
        };
        match first {
            b'{' | b'[' => {
                let kind = if first == b'{' {
                    JsonLazyKind::Object
                } else {
                    JsonLazyKind::Array
                };
                let mut capture = match spec {
                    PreviewSpec::Chars(max_chars) => Some(CharBudgetBuf::new(max_chars)),
                    PreviewSpec::Skip | PreviewSpec::Legacy => None,
                };
                if let Some(buf) = capture.as_mut() {
                    buf.push(first);
                }
                self.pos += 1;
                let mut depth = 1usize;
                while depth > 0 {
                    let Some(b) = self.next_byte()? else {
                        break;
                    };
                    match b {
                        b'"' | b'\'' => {
                            let quote = b;
                            if let Some(buf) = capture.as_mut() {
                                buf.push(b);
                            }
                            let mut esc = false;
                            while let Some(sb) = self.next_byte()? {
                                if let Some(buf) = capture.as_mut() {
                                    buf.push(sb);
                                }
                                if esc {
                                    esc = false;
                                } else if sb == b'\\' {
                                    esc = true;
                                } else if sb == quote {
                                    break;
                                }
                            }
                        }
                        b'/' => {
                            if self.peek()? == Some(b'/') {
                                self.pos += 1;
                                while let Some(cb) = self.next_byte()? {
                                    if cb == b'\n' {
                                        break;
                                    }
                                }
                            } else if self.peek()? == Some(b'*') {
                                self.pos += 1;
                                let mut prev = 0u8;
                                while let Some(cb) = self.next_byte()? {
                                    if prev == b'*' && cb == b'/' {
                                        break;
                                    }
                                    prev = cb;
                                }
                            } else if let Some(buf) = capture.as_mut() {
                                buf.push(b);
                            }
                        }
                        b'{' | b'[' => {
                            depth += 1;
                            if let Some(buf) = capture.as_mut() {
                                buf.push(b);
                            }
                        }
                        b'}' | b']' => {
                            depth = depth.saturating_sub(1);
                            if let Some(buf) = capture.as_mut() {
                                buf.push(b);
                            }
                        }
                        b' ' | b'\t' | b'\r' | b'\n' => {}
                        _ => {
                            if let Some(buf) = capture.as_mut() {
                                buf.push(b);
                            }
                        }
                    }
                }
                let end = self.pos;
                let (preview, preview_truncated) = match (spec, capture) {
                    (PreviewSpec::Chars(_), Some(buf)) => {
                        let (text, truncated) = buf.into_parts();
                        (text, Some(truncated))
                    }
                    (PreviewSpec::Legacy, _) => {
                        let text = if kind == JsonLazyKind::Object {
                            "{…}"
                        } else {
                            "[…]"
                        };
                        (text.to_string(), None)
                    }
                    _ => (String::new(), None),
                };
                Ok(Some(ScannedValue {
                    kind,
                    start,
                    end,
                    preview,
                    preview_truncated,
                }))
            }
            b'"' | b'\'' => {
                let (preview, preview_truncated) = match spec {
                    PreviewSpec::Chars(max_chars) => {
                        let (text, truncated) = self.scan_string_preview(max_chars)?;
                        (text, Some(truncated))
                    }
                    PreviewSpec::Legacy => (self.scan_string(MAX_PREVIEW_BYTES)?, None),
                    PreviewSpec::Skip => (self.scan_string(0)?, None),
                };
                Ok(Some(ScannedValue {
                    kind: JsonLazyKind::String,
                    start,
                    end: self.pos,
                    preview,
                    preview_truncated,
                }))
            }
            b'-' | b'+' | b'0'..=b'9' => {
                let capture_preview = spec.captures();
                let mut raw = Vec::new();
                let mut cut = false;
                while let Some(b) = self.peek()? {
                    if matches!(
                        b,
                        b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E' | b'x' | b'X' | b'a'..=b'f' | b'A'..=b'F'
                    ) {
                        if capture_preview {
                            if raw.len() < MAX_NUMBER_PREVIEW_BYTES {
                                raw.push(b);
                            } else {
                                cut = true;
                            }
                        }
                        self.pos += 1;
                    } else {
                        break;
                    }
                }
                let preview = if capture_preview {
                    String::from_utf8_lossy(&raw).into_owned()
                } else {
                    String::new()
                };
                Ok(Some(ScannedValue {
                    kind: JsonLazyKind::Number,
                    start,
                    end: self.pos,
                    preview,
                    preview_truncated: matches!(spec, PreviewSpec::Chars(_)).then_some(cut),
                }))
            }
            _ => {
                let capture_preview = spec.captures();
                let mut raw = Vec::new();
                let mut cut = false;
                while let Some(b) = self.peek()? {
                    if b.is_ascii_alphanumeric() || b == b'_' {
                        if raw.len() < MAX_WORD_PREVIEW_BYTES {
                            raw.push(b);
                        } else {
                            cut = true;
                        }
                        self.pos += 1;
                    } else {
                        break;
                    }
                }
                if raw.is_empty() {
                    return Ok(None);
                }
                let word = String::from_utf8_lossy(&raw).into_owned();
                let lower = word.to_ascii_lowercase();
                let kind = match lower.as_str() {
                    "true" | "false" => JsonLazyKind::Boolean,
                    "null" | "none" => JsonLazyKind::Null,
                    "nan" | "infinity" => JsonLazyKind::Number,
                    _ => JsonLazyKind::String,
                };
                let preview = if capture_preview {
                    match lower.as_str() {
                        "true" => "true".to_string(),
                        "false" => "false".to_string(),
                        "null" | "none" => "null".to_string(),
                        _ => word,
                    }
                } else {
                    String::new()
                };
                Ok(Some(ScannedValue {
                    kind,
                    start,
                    end: self.pos,
                    preview,
                    preview_truncated: matches!(spec, PreviewSpec::Chars(_)).then_some(cut),
                }))
            }
        }
    }
}

fn inspect_cursor(
    cursor: &mut ByteCursor<'_>,
    start_byte: u64,
    end_byte: u64,
    offset: u64,
    limit: usize,
    preview_chars: Option<usize>,
) -> Result<TextJsonChildrenResponse, AppError> {
    let clamped_limit = limit.clamp(1, 500);
    let capture = match preview_chars {
        Some(chars) => PreviewSpec::Chars(chars.clamp(MIN_PREVIEW_CHARS, MAX_PREVIEW_CHARS)),
        None => PreviewSpec::Legacy,
    };
    let spec_for = |want: bool| if want { capture } else { PreviewSpec::Skip };
    let is_root = start_byte == 0 && end_byte == 0;
    cursor.skip_bom()?;
    cursor.skip_ws_and_comments()?;

    let root_start = cursor.pos();
    let Some(first) = cursor.peek()? else {
        return Ok(TextJsonChildrenResponse {
            container_kind: JsonLazyKind::Null,
            start_byte: root_start,
            end_byte: root_start,
            offset,
            children: Vec::new(),
            has_more: false,
            is_jsonl: false,
            error: Some("Empty JSON document".to_string()),
        });
    };

    // Detect JSONL/NDJSON at root: if root value finishes before EOF and another `{`/`[` follows.
    if is_root && (first == b'{' || first == b'[') {
        let probe_pos = cursor.pos();
        if let Some(first_record) = cursor.scan_value(capture)? {
            cursor.skip_ws_and_comments()?;
            let next_after = cursor.peek()?;
            if matches!(next_after, Some(b'{') | Some(b'[')) {
                // Virtual JSONL root array: stream record-by-record!
                let mut children = Vec::new();
                let mut idx = 0u64;
                let mut has_more = false;
                if offset == 0 {
                    children.push(first_record.into_child(None, 0));
                }
                idx += 1;
                loop {
                    cursor.skip_ws_and_comments()?;
                    if cursor.peek()?.is_none() {
                        break;
                    }
                    let want = idx >= offset && children.len() < clamped_limit;
                    if idx >= offset && children.len() >= clamped_limit {
                        has_more = true;
                        break;
                    }
                    let Some(record) = cursor.scan_value(spec_for(want))? else {
                        break;
                    };
                    if want {
                        children.push(record.into_child(None, idx));
                    }
                    idx += 1;
                }
                return Ok(TextJsonChildrenResponse {
                    container_kind: JsonLazyKind::Array,
                    start_byte: 0,
                    end_byte: cursor.limit,
                    offset,
                    children,
                    has_more,
                    is_jsonl: true,
                    error: None,
                });
            }
            // Regular single root JSON: rewind to root start
            cursor.pos = probe_pos;
        }
    }

    if first != b'{' && first != b'[' {
        let Some(scalar) = cursor.scan_value(capture)? else {
            return Ok(TextJsonChildrenResponse {
                container_kind: JsonLazyKind::Null,
                start_byte: root_start,
                end_byte: root_start,
                offset,
                children: Vec::new(),
                has_more: false,
                is_jsonl: false,
                error: Some("Unexpected token at JSON root".to_string()),
            });
        };
        let (kind, s, e) = (scalar.kind, scalar.start, scalar.end);
        let children = if offset == 0 {
            vec![scalar.into_child(None, 0)]
        } else {
            Vec::new()
        };
        return Ok(TextJsonChildrenResponse {
            container_kind: kind,
            start_byte: s,
            end_byte: e,
            offset,
            children,
            has_more: false,
            is_jsonl: false,
            error: None,
        });
    }

    let container_kind = if first == b'{' {
        JsonLazyKind::Object
    } else {
        JsonLazyKind::Array
    };
    let close_char = if first == b'{' { b'}' } else { b']' };
    cursor.pos += 1; // consume opening `{` or `[`

    let mut children = Vec::new();
    let mut idx = 0u64;
    let mut has_more = false;

    loop {
        cursor.skip_ws_and_comments()?;
        match cursor.peek()? {
            None => break,
            Some(b) if b == close_char => {
                cursor.pos += 1;
                break;
            }
            Some(b',') => {
                cursor.pos += 1;
                continue;
            }
            _ => {}
        }

        if idx >= offset && children.len() >= clamped_limit {
            has_more = true;
            break;
        }

        let want = idx >= offset;

        if container_kind == JsonLazyKind::Object {
            let key = match cursor.peek()? {
                Some(b'"') | Some(b'\'') => {
                    cursor.scan_string(if want { MAX_KEY_BYTES } else { 0 })?
                }
                Some(_) => cursor.scan_unquoted_key()?,
                None => break,
            };
            cursor.skip_ws_and_comments()?;
            if cursor.peek()? == Some(b':') {
                cursor.pos += 1;
            } else {
                return Ok(TextJsonChildrenResponse {
                    container_kind,
                    start_byte: root_start,
                    end_byte: end_byte.max(cursor.pos()),
                    offset,
                    children,
                    has_more: false,
                    is_jsonl: false,
                    error: Some(format!(
                        "Expected ':' after object key at byte {}",
                        cursor.pos()
                    )),
                });
            }
            let Some(value) = cursor.scan_value(spec_for(want))? else {
                break;
            };
            if want {
                children.push(value.into_child(Some(key), idx));
            }
        } else {
            let Some(value) = cursor.scan_value(spec_for(want))? else {
                break;
            };
            if want {
                children.push(value.into_child(None, idx));
            }
        }

        idx += 1;
        cursor.skip_ws_and_comments()?;
        if cursor.peek()? == Some(b',') {
            cursor.pos += 1;
        }
    }

    Ok(TextJsonChildrenResponse {
        container_kind,
        start_byte: root_start,
        end_byte: if end_byte > 0 { end_byte } else { cursor.limit },
        offset,
        children,
        has_more,
        is_jsonl: false,
        error: None,
    })
}

/// Lists the direct children of the JSON container at `[start_byte, end_byte)` (the whole
/// document when both are 0).
///
/// `preview_chars` is opt-in. `None` keeps the original previews (strings cut at 200 bytes with a
/// trailing `…`, containers as `{…}` / `[…]`). `Some(n)` returns up to `n` characters per child
/// (clamped to 16..=8192), never cut inside a UTF-8 sequence: strings unescaped, containers as
/// their compact raw JSON text, and sets `preview_truncated` on every child.
pub fn inspect_json_children_small(
    bytes: &[u8],
    start_byte: u64,
    end_byte: u64,
    offset: u64,
    limit: usize,
    preview_chars: Option<usize>,
) -> Result<TextJsonChildrenResponse, AppError> {
    let mut cursor = ByteCursor::from_slice(bytes, start_byte, end_byte);
    inspect_cursor(
        &mut cursor,
        start_byte,
        end_byte,
        offset,
        limit,
        preview_chars,
    )
}

/// Streaming variant of [`inspect_json_children_small`] for resources read through a handle.
pub fn inspect_json_children_large(
    handle: &dyn ResourceHandle,
    file_size: u64,
    start_byte: u64,
    end_byte: u64,
    offset: u64,
    limit: usize,
    preview_chars: Option<usize>,
) -> Result<TextJsonChildrenResponse, AppError> {
    let mut cursor = ByteCursor::from_handle(handle, file_size, start_byte, end_byte)?;
    inspect_cursor(
        &mut cursor,
        start_byte,
        end_byte,
        offset,
        limit,
        preview_chars,
    )
}

pub fn read_json_node_small(
    bytes: &[u8],
    start_byte: u64,
    end_byte: u64,
    max_bytes: usize,
) -> TextJsonNodeSliceResponse {
    let len = bytes.len() as u64;
    let s = start_byte.min(len);
    let e = if end_byte == 0 || end_byte > len {
        len
    } else {
        end_byte.max(s)
    };
    let byte_len = e.saturating_sub(s);
    let budget = max_bytes.clamp(4096, MAX_NODE_READ_BYTES) as u64;
    let take = byte_len.min(budget) as usize;
    let slice = &bytes[s as usize..s as usize + take];
    TextJsonNodeSliceResponse {
        content: String::from_utf8_lossy(slice).into_owned(),
        byte_len,
        truncated: byte_len > budget,
    }
}

pub fn read_json_node_large(
    handle: &dyn ResourceHandle,
    file_size: u64,
    start_byte: u64,
    end_byte: u64,
    max_bytes: usize,
) -> Result<TextJsonNodeSliceResponse, AppError> {
    let s = start_byte.min(file_size);
    let e = if end_byte == 0 || end_byte > file_size {
        file_size
    } else {
        end_byte.max(s)
    };
    let byte_len = e.saturating_sub(s);
    let budget = max_bytes.clamp(4096, MAX_NODE_READ_BYTES) as u64;
    let take = byte_len.min(budget) as usize;
    let mut reader = handle.open_seekable_reader()?;
    reader
        .seek(SeekFrom::Start(s))
        .map_err(|err| AppError::internal(format!("json node seek: {err}")))?;
    let mut buf = vec![0u8; take];
    let mut filled = 0usize;
    while filled < take {
        let n = reader
            .read(&mut buf[filled..])
            .map_err(|err| AppError::internal(format!("json node read: {err}")))?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    buf.truncate(filled);
    Ok(TextJsonNodeSliceResponse {
        content: String::from_utf8_lossy(&buf).into_owned(),
        byte_len,
        truncated: byte_len > budget,
    })
}

const DEFAULT_JSON_SEARCH_LIMIT: usize = 500;
const MAX_JSON_SEARCH_DEPTH: usize = 256;

struct SearchFrame {
    is_object: bool,
    next_index: u64,
    pending_key: Option<String>,
}

fn contains_query(haystack: &str, needle: &str, case_sensitive: bool) -> bool {
    if case_sensitive {
        haystack.contains(needle)
    } else {
        haystack.to_lowercase().contains(needle)
    }
}

fn scan_search_scalar(
    cursor: &mut ByteCursor<'_>,
    first: u8,
) -> Result<(JsonLazyKind, u64, u64, String), AppError> {
    let start = cursor.pos;
    match first {
        b'"' | b'\'' => {
            let (text, _) = cursor.scan_string_preview(MAX_PREVIEW_BYTES)?;
            Ok((JsonLazyKind::String, start, cursor.pos, text))
        }
        b'-' | b'+' | b'0'..=b'9' => {
            let mut raw = Vec::new();
            while let Some(b) = cursor.peek()? {
                if matches!(
                    b,
                    b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E' | b'x' | b'X' | b'a'..=b'f' | b'A'..=b'F'
                ) {
                    if raw.len() < MAX_NUMBER_PREVIEW_BYTES {
                        raw.push(b);
                    }
                    cursor.pos += 1;
                } else {
                    break;
                }
            }
            Ok((
                JsonLazyKind::Number,
                start,
                cursor.pos,
                String::from_utf8_lossy(&raw).into_owned(),
            ))
        }
        _ => {
            let mut raw = Vec::new();
            while let Some(b) = cursor.peek()? {
                if b.is_ascii_alphanumeric() || b == b'_' {
                    if raw.len() < MAX_WORD_PREVIEW_BYTES {
                        raw.push(b);
                    }
                    cursor.pos += 1;
                } else {
                    break;
                }
            }
            let text = String::from_utf8_lossy(&raw).into_owned();
            let kind = match text.as_str() {
                "true" | "false" => JsonLazyKind::Boolean,
                "null" => JsonLazyKind::Null,
                _ => JsonLazyKind::String,
            };
            if start == cursor.pos {
                // Skip unknown punctuation byte to guarantee forward progress.
                cursor.pos += 1;
            }
            Ok((kind, start, cursor.pos, text))
        }
    }
}

fn search_json_cursor(
    cursor: &mut ByteCursor<'_>,
    query: &str,
    case_sensitive: bool,
    limit: usize,
    cancel: &omniview_core::CancelToken,
) -> Result<TextJsonSearchResponse, AppError> {
    let trimmed = query.to_string();
    let max_hits = limit.clamp(1, DEFAULT_JSON_SEARCH_LIMIT);
    if trimmed.is_empty() {
        return Ok(TextJsonSearchResponse {
            query: trimmed,
            matches: Vec::new(),
            truncated: false,
            cancelled: false,
            error: None,
        });
    }
    let needle = if case_sensitive {
        trimmed.clone()
    } else {
        trimmed.to_lowercase()
    };
    let mut matches: Vec<JsonSearchHit> = Vec::new();
    let mut truncated = false;
    let mut cancelled = false;
    let mut stack: Vec<SearchFrame> = Vec::new();
    let mut path: Vec<JsonSearchPathSegment> = Vec::new();
    let mut jsonl_mode = false;
    let mut root_index: u64 = 0;
    let mut first_top_container_seen = false;
    let mut tokens_seen: u64 = 0;
    let mut initialized = false;

    loop {
        tokens_seen = tokens_seen.wrapping_add(1);
        if tokens_seen.is_multiple_of(1024) && cancel.is_cancelled() {
            cancelled = true;
            break;
        }
        cursor.skip_ws_and_comments()?;
        let Some(b) = cursor.peek()? else {
            break;
        };

        if !initialized {
            initialized = true;
            if matches!(b, b'{' | b'[') {
                first_top_container_seen = true;
                stack.push(SearchFrame {
                    is_object: b == b'{',
                    next_index: 0,
                    pending_key: None,
                });
                cursor.pos += 1;
                continue;
            }
            jsonl_mode = true;
        }

        if stack.is_empty() {
            if b == b',' {
                cursor.pos += 1;
                continue;
            }
            if matches!(b, b'{' | b'[') {
                if !jsonl_mode && first_top_container_seen {
                    jsonl_mode = true;
                    root_index = 1;
                }
                path.push(JsonSearchPathSegment {
                    key: None,
                    index: root_index,
                    start_byte: cursor.pos,
                });
                root_index += 1;
                stack.push(SearchFrame {
                    is_object: b == b'{',
                    next_index: 0,
                    pending_key: None,
                });
                cursor.pos += 1;
                continue;
            }
            let (kind, s, e, preview) = scan_search_scalar(cursor, b)?;
            if contains_query(&preview, &needle, case_sensitive) {
                if matches.len() >= max_hits {
                    truncated = true;
                    break;
                }
                let mut hit_path = path.clone();
                if jsonl_mode {
                    hit_path.push(JsonSearchPathSegment {
                        key: None,
                        index: root_index,
                        start_byte: s,
                    });
                }
                matches.push(JsonSearchHit {
                    path: hit_path,
                    match_in: JsonSearchMatchIn::Value,
                    kind,
                    start_byte: s,
                    end_byte: e,
                    preview,
                });
            }
            if jsonl_mode {
                root_index += 1;
            }
            continue;
        }

        let in_object = stack.last().map(|f| f.is_object).unwrap_or(false);
        let expect_key = in_object && stack.last().and_then(|f| f.pending_key.as_ref()).is_none();

        if b == b',' {
            cursor.pos += 1;
            continue;
        }
        if b == b'}' || b == b']' {
            cursor.pos += 1;
            stack.pop();
            if !path.is_empty() {
                path.pop();
            }
            continue;
        }

        if expect_key {
            let key = if matches!(b, b'"' | b'\'') {
                cursor.scan_string(MAX_KEY_BYTES)?
            } else {
                cursor.scan_unquoted_key()?
            };
            cursor.skip_ws_and_comments()?;
            if cursor.peek()? == Some(b':') {
                cursor.pos += 1;
            }
            if let Some(frame) = stack.last_mut() {
                frame.pending_key = Some(key);
            }
            continue;
        }

        let (key_opt, idx) = {
            let frame = stack.last_mut().expect("non-empty stack");
            let idx = frame.next_index;
            frame.next_index += 1;
            (frame.pending_key.take(), idx)
        };
        let key_matched = key_opt
            .as_deref()
            .is_some_and(|k| contains_query(k, &needle, case_sensitive));

        if matches!(b, b'{' | b'[') {
            let start = cursor.pos;
            let container_kind = if b == b'{' {
                JsonLazyKind::Object
            } else {
                JsonLazyKind::Array
            };
            if key_matched {
                if matches.len() >= max_hits {
                    truncated = true;
                    break;
                }
                let mut hit_path = path.clone();
                hit_path.push(JsonSearchPathSegment {
                    key: key_opt.clone(),
                    index: idx,
                    start_byte: start,
                });
                matches.push(JsonSearchHit {
                    path: hit_path,
                    match_in: JsonSearchMatchIn::Key,
                    kind: container_kind,
                    start_byte: start,
                    end_byte: start,
                    preview: key_opt.clone().unwrap_or_default(),
                });
            }
            if stack.len() >= MAX_JSON_SEARCH_DEPTH {
                let _ = cursor.scan_value(PreviewSpec::Skip)?;
                continue;
            }
            path.push(JsonSearchPathSegment {
                key: key_opt,
                index: idx,
                start_byte: start,
            });
            stack.push(SearchFrame {
                is_object: b == b'{',
                next_index: 0,
                pending_key: None,
            });
            cursor.pos += 1;
            continue;
        }

        let (kind, s, e, preview) = scan_search_scalar(cursor, b)?;
        let val_matched = contains_query(&preview, &needle, case_sensitive);
        if key_matched || val_matched {
            if matches.len() >= max_hits {
                truncated = true;
                break;
            }
            let mut hit_path = path.clone();
            hit_path.push(JsonSearchPathSegment {
                key: key_opt,
                index: idx,
                start_byte: s,
            });
            matches.push(JsonSearchHit {
                path: hit_path,
                match_in: if key_matched {
                    JsonSearchMatchIn::Key
                } else {
                    JsonSearchMatchIn::Value
                },
                kind,
                start_byte: s,
                end_byte: e,
                preview,
            });
        }
    }

    Ok(TextJsonSearchResponse {
        query: trimmed,
        matches,
        truncated,
        cancelled,
        error: None,
    })
}

/// Streaming byte-level search over raw UTF-8 JSON/JSONC/JSONL bytes.
/// Preserves exact numeric tokens (`> 2^53`) and duplicate keys via index-based path segments.
pub fn search_json_small(
    bytes: &[u8],
    query: &str,
    case_sensitive: bool,
    limit: usize,
    cancel: &omniview_core::CancelToken,
) -> Result<TextJsonSearchResponse, AppError> {
    let mut cursor = ByteCursor::from_slice(bytes, 0, 0);
    search_json_cursor(&mut cursor, query, case_sensitive, limit, cancel)
}

pub fn search_json_encoded(
    bytes: &[u8],
    encoding: &str,
    query: &str,
    case_sensitive: bool,
    limit: usize,
    cancel: &omniview_core::CancelToken,
) -> Result<TextJsonSearchResponse, AppError> {
    let utf8 = decode_json_bytes_for_tree(bytes, encoding);
    search_json_small(&utf8, query, case_sensitive, limit, cancel)
}

pub fn search_json_large(
    handle: &dyn ResourceHandle,
    file_size: u64,
    query: &str,
    case_sensitive: bool,
    limit: usize,
    cancel: &omniview_core::CancelToken,
) -> Result<TextJsonSearchResponse, AppError> {
    let mut cursor = ByteCursor::from_handle(handle, file_size, 0, 0)?;
    search_json_cursor(&mut cursor, query, case_sensitive, limit, cancel)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lazily_inspects_nested_jsonc_preserves_64bit_ints_and_paginates() {
        let sample = concat!(
            "// JSONC config with 64-bit snowflake id\n",
            "{\n",
            "  \"order_id\": 1844674407370955161,\n",
            "  \"items\": [\n",
            "    {\"id\": 1, \"name\": \"alpha\"},\n",
            "    {\"id\": 2, \"name\": \"beta\"},\n",
            "    {\"id\": 3, \"name\": \"gamma\"},\n",
            "  ],\n",
            "  \"ok\": true,\n",
            "}\n"
        );
        let root = inspect_json_children_small(sample.as_bytes(), 0, 0, 0, 50, None).unwrap();
        assert_eq!(root.container_kind, JsonLazyKind::Object);
        assert!(!root.is_jsonl);
        assert_eq!(root.children.len(), 3);
        assert_eq!(root.children[0].key.as_deref(), Some("order_id"));
        assert_eq!(root.children[0].kind, JsonLazyKind::Number);
        assert_eq!(root.children[0].preview, "1844674407370955161");

        let items_node = &root.children[1];
        assert_eq!(items_node.kind, JsonLazyKind::Array);

        // Paginate items array: 2 at a time
        let page1 = inspect_json_children_small(
            sample.as_bytes(),
            items_node.start_byte,
            items_node.end_byte,
            0,
            2,
            None,
        )
        .unwrap();
        assert_eq!(page1.children.len(), 2);
        assert!(page1.has_more);

        let page2 = inspect_json_children_small(
            sample.as_bytes(),
            items_node.start_byte,
            items_node.end_byte,
            2,
            2,
            None,
        )
        .unwrap();
        assert_eq!(page2.children.len(), 1);
        assert!(!page2.has_more);

        // Read exact byte slice for item[2]
        let slice = read_json_node_small(
            sample.as_bytes(),
            page2.children[0].start_byte,
            page2.children[0].end_byte,
            4096,
        );
        assert_eq!(slice.content, r#"{"id": 3, "name": "gamma"}"#);
        assert!(!slice.truncated);
    }

    #[test]
    fn lazily_detects_and_paginates_jsonl_records() {
        let jsonl = "{\"a\":1}\n{\"a\":2}\n{\"a\":3}\n";
        let page1 = inspect_json_children_small(jsonl.as_bytes(), 0, 0, 0, 2, None).unwrap();
        assert!(page1.is_jsonl);
        assert_eq!(page1.container_kind, JsonLazyKind::Array);
        assert_eq!(page1.children.len(), 2);
        assert!(page1.has_more);

        let page2 = inspect_json_children_small(jsonl.as_bytes(), 0, 0, 2, 2, None).unwrap();
        assert!(page2.is_jsonl);
        assert_eq!(page2.children.len(), 1);
        assert!(!page2.has_more);
        let rec = read_json_node_small(
            jsonl.as_bytes(),
            page2.children[0].start_byte,
            page2.children[0].end_byte,
            4096,
        );
        assert_eq!(rec.content, r#"{"a":3}"#);
    }

    fn legacy_characterization_sample() -> String {
        let long_ascii = "a".repeat(250);
        let cjk = "中".repeat(100);
        format!(
            concat!(
                "{{\"s\":\"{}\",\"c\":\"{}\",\"esc\":\"a\\nb\\u4e2d\\\"q\\\" \\u001b[31m\",",
                "\"o\":{{\"k\":[1, 2, {{\"z\":null}}], \"t\": \"x y\"}},\"a\":[1, 2],",
                "\"n\":-12.5e3,\"t\":true,\"z\":null}}"
            ),
            long_ascii, cjk
        )
    }

    /// Byte-for-byte serialized responses captured from the implementation *before* the optional
    /// `preview_chars` argument existed. Callers that omit it must keep getting exactly this,
    /// including the legacy quirks (trailing `…`, a UTF-8 sequence cut at the 200-byte budget
    /// surfacing as U+FFFD, `\uXXXX` passed through literally, `{…}` / `[…]` for containers).
    #[test]
    fn omitting_preview_chars_keeps_legacy_previews_byte_for_byte() {
        let sample = legacy_characterization_sample();
        let root = inspect_json_children_small(sample.as_bytes(), 0, 0, 0, 50, None).unwrap();
        let expected_obj = format!(
            concat!(
                r#"{{"container_kind":"object","start_byte":0,"end_byte":682,"offset":0,"children":["#,
                r#"{{"key":"s","index":0,"kind":"string","start_byte":5,"end_byte":257,"preview":"{a200}…"}},"#,
                r#"{{"key":"c","index":1,"kind":"string","start_byte":262,"end_byte":564,"preview":"{zh66}{fffd}…"}},"#,
                r#"{{"key":"esc","index":2,"kind":"string","start_byte":571,"end_byte":599,"preview":"a\nb\\u4e2d\"q\" \\u001b[31m"}},"#,
                r#"{{"key":"o","index":3,"kind":"object","start_byte":604,"end_byte":640,"preview":"{{…}}"}},"#,
                r#"{{"key":"a","index":4,"kind":"array","start_byte":645,"end_byte":651,"preview":"[…]"}},"#,
                r#"{{"key":"n","index":5,"kind":"number","start_byte":656,"end_byte":663,"preview":"-12.5e3"}},"#,
                r#"{{"key":"t","index":6,"kind":"boolean","start_byte":668,"end_byte":672,"preview":"true"}},"#,
                r#"{{"key":"z","index":7,"kind":"null","start_byte":677,"end_byte":681,"preview":"null"}}"#,
                r#"],"has_more":false,"is_jsonl":false,"error":null}}"#
            ),
            a200 = "a".repeat(200),
            zh66 = "中".repeat(66),
            fffd = '\u{FFFD}',
        );
        assert_eq!(serde_json::to_string(&root).unwrap(), expected_obj);

        let jsonl = "{\"a\":1}\n{\"b\":\"x\"}\n[1,2]\n";
        let page = inspect_json_children_small(jsonl.as_bytes(), 0, 0, 0, 50, None).unwrap();
        assert_eq!(
            serde_json::to_string(&page).unwrap(),
            concat!(
                r#"{"container_kind":"array","start_byte":0,"end_byte":24,"offset":0,"children":["#,
                r#"{"key":null,"index":0,"kind":"object","start_byte":0,"end_byte":7,"preview":"{…}"},"#,
                r#"{"key":null,"index":1,"kind":"object","start_byte":8,"end_byte":17,"preview":"{…}"},"#,
                r#"{"key":null,"index":2,"kind":"array","start_byte":18,"end_byte":23,"preview":"[…]"}"#,
                r#"],"has_more":false,"is_jsonl":true,"error":null}"#
            )
        );
    }

    fn child<'a>(resp: &'a TextJsonChildrenResponse, key: &str) -> &'a JsonLazyChild {
        resp.children
            .iter()
            .find(|c| c.key.as_deref() == Some(key))
            .unwrap_or_else(|| panic!("missing child {key}"))
    }

    #[test]
    fn preview_chars_returns_full_values_and_cuts_only_on_character_boundaries() {
        let sample = legacy_characterization_sample();

        // Budget above every value: nothing is cut, nothing carries an in-band ellipsis.
        let full = inspect_json_children_small(sample.as_bytes(), 0, 0, 0, 50, Some(2000)).unwrap();
        assert_eq!(child(&full, "s").preview, "a".repeat(250));
        assert_eq!(child(&full, "c").preview, "中".repeat(100));
        assert!(full
            .children
            .iter()
            .all(|c| c.preview_truncated == Some(false)));
        // Structure fields are identical to the legacy response.
        let legacy = inspect_json_children_small(sample.as_bytes(), 0, 0, 0, 50, None).unwrap();
        assert_eq!(full.children.len(), legacy.children.len());
        for (a, b) in full.children.iter().zip(&legacy.children) {
            assert_eq!(
                (&a.key, a.index, a.kind, a.start_byte, a.end_byte),
                (&b.key, b.index, b.kind, b.start_byte, b.end_byte)
            );
        }
        assert_eq!(
            (full.start_byte, full.end_byte, full.has_more, full.is_jsonl),
            (
                legacy.start_byte,
                legacy.end_byte,
                legacy.has_more,
                legacy.is_jsonl
            )
        );

        // Budget below the long values: cut after exactly N characters, flagged out-of-band,
        // and CJK is never split into a replacement character (the legacy path does that).
        let cut = inspect_json_children_small(sample.as_bytes(), 0, 0, 0, 50, Some(70)).unwrap();
        let s = child(&cut, "s");
        assert_eq!(s.preview, "a".repeat(70));
        assert_eq!(s.preview_truncated, Some(true));
        let c = child(&cut, "c");
        assert_eq!(c.preview, "中".repeat(70));
        assert_eq!(c.preview.len(), 210);
        assert!(!c.preview.contains('\u{FFFD}'));
        assert_eq!(c.preview_truncated, Some(true));
        assert_eq!(child(&cut, "n").preview, "-12.5e3");
        assert_eq!(child(&cut, "n").preview_truncated, Some(false));
        assert_eq!(child(&cut, "t").preview_truncated, Some(false));

        // A value of exactly N characters is complete, not truncated.
        let exact = inspect_json_children_small(sample.as_bytes(), 0, 0, 0, 50, Some(100)).unwrap();
        assert_eq!(child(&exact, "c").preview, "中".repeat(100));
        assert_eq!(child(&exact, "c").preview_truncated, Some(false));
        assert_eq!(child(&exact, "s").preview_truncated, Some(true));
    }

    #[test]
    fn preview_chars_unescapes_strings_like_the_frontend_parser() {
        let sample = concat!(
            r#"{"plain":"a\nb\t\"q\" \\ \/","uni":"\u4e2d\u6587 \u001b[31m","#,
            r#""pair":"\ud83d\ude00!","lone":"x\ud83dy","bad":"\u12zz","ctl":"\b\f","#,
            r#""raw":"中文 😀"}"#
        );
        let resp = inspect_json_children_small(sample.as_bytes(), 0, 0, 0, 50, Some(500)).unwrap();
        assert_eq!(child(&resp, "plain").preview, "a\nb\t\"q\" \\ /");
        assert_eq!(child(&resp, "uni").preview, "中文 \u{1b}[31m");
        assert_eq!(child(&resp, "pair").preview, "😀!");
        assert_eq!(child(&resp, "lone").preview, "x\u{FFFD}y");
        assert_eq!(child(&resp, "bad").preview, "\\u12zz");
        assert_eq!(child(&resp, "ctl").preview, "\u{8}\u{c}");
        assert_eq!(child(&resp, "raw").preview, "中文 😀");
        assert!(resp
            .children
            .iter()
            .all(|c| c.preview_truncated == Some(false)));

        // The cursor still lands after every string: byte ranges match the legacy scan.
        let legacy = inspect_json_children_small(sample.as_bytes(), 0, 0, 0, 50, None).unwrap();
        for (a, b) in resp.children.iter().zip(&legacy.children) {
            assert_eq!((a.start_byte, a.end_byte), (b.start_byte, b.end_byte));
        }

        // An astral character counts as one character and is never split.
        let astral = r#"{"e":"😀😀😀😀"}"#;
        let two = inspect_json_children_small(astral.as_bytes(), 0, 0, 0, 50, Some(16)).unwrap();
        assert_eq!(child(&two, "e").preview, "😀😀😀😀");
        let long_astral = format!(r#"{{"e":"{}"}}"#, "😀".repeat(40));
        let cut =
            inspect_json_children_small(long_astral.as_bytes(), 0, 0, 0, 50, Some(16)).unwrap();
        assert_eq!(child(&cut, "e").preview, "😀".repeat(16));
        assert_eq!(child(&cut, "e").preview_truncated, Some(true));
    }

    #[test]
    fn preview_chars_gives_containers_a_compact_raw_preview() {
        let sample = concat!(
            "{\n",
            "  // comment with { braces } and \"quotes\"\n",
            "  \"rec\": { \"type\" : \"msg\", /* inline */ \"text\": \"a  b\\n{x}\", \"n\": [1, 2,\n 3] },\n",
            "  \"list\": [ { \"k\": 1 }, \"two words\", null ],\n",
            "  \"empty\": {},\n",
            "  \"zh\": [\"中文字符中文字符中文字符中文字符\", \"尾\"]\n",
            "}\n"
        );
        let resp = inspect_json_children_small(sample.as_bytes(), 0, 0, 0, 50, Some(500)).unwrap();
        // Whitespace and comments outside strings are dropped; string contents stay verbatim.
        assert_eq!(
            child(&resp, "rec").preview,
            r#"{"type":"msg","text":"a  b\n{x}","n":[1,2,3]}"#
        );
        assert_eq!(child(&resp, "rec").preview_truncated, Some(false));
        assert_eq!(
            child(&resp, "list").preview,
            r#"[{"k":1},"two words",null]"#
        );
        assert_eq!(child(&resp, "empty").preview, "{}");

        // Cut on a character boundary inside a nested string, flagged as truncated.
        let cut = inspect_json_children_small(sample.as_bytes(), 0, 0, 0, 50, Some(16)).unwrap();
        let rec = child(&cut, "rec");
        assert_eq!(rec.preview, r#"{"type":"msg","t"#);
        assert_eq!(rec.preview.chars().count(), 16);
        assert_eq!(rec.preview_truncated, Some(true));
        let zh = child(&cut, "zh");
        assert_eq!(zh.preview, "[\"中文字符中文字符中文字符中文");
        assert_eq!(zh.preview.chars().count(), 16);
        assert!(!zh.preview.contains('\u{FFFD}'));
        assert_eq!(zh.preview_truncated, Some(true));
        assert_eq!(child(&cut, "empty").preview_truncated, Some(false));

        // Byte ranges are unaffected by capturing, so children can still be expanded.
        let legacy = inspect_json_children_small(sample.as_bytes(), 0, 0, 0, 50, None).unwrap();
        for (a, b) in resp.children.iter().zip(&legacy.children) {
            assert_eq!(
                (a.kind, a.start_byte, a.end_byte),
                (b.kind, b.start_byte, b.end_byte)
            );
        }
        let rec_range = child(&resp, "rec");
        let nested = inspect_json_children_small(
            sample.as_bytes(),
            rec_range.start_byte,
            rec_range.end_byte,
            0,
            50,
            Some(500),
        )
        .unwrap();
        assert_eq!(child(&nested, "text").preview, "a  b\n{x}");
        assert_eq!(child(&nested, "n").preview, "[1,2,3]");
    }

    #[test]
    fn preview_chars_is_clamped_and_covers_jsonl_records_and_pagination() {
        let long = "x".repeat(20_000);
        let jsonl = format!(
            "{{\"type\":\"a\",\"payload\":{{\"text\":\"{long}\"}}}}\n{{\"type\":\"b\"}}\n[1, 2]\n{{\"type\":\"d\"}}\n"
        );

        // Requests above the cap are clamped to MAX_PREVIEW_CHARS, below the floor to MIN.
        let huge =
            inspect_json_children_small(jsonl.as_bytes(), 0, 0, 0, 50, Some(usize::MAX)).unwrap();
        assert!(huge.is_jsonl);
        assert_eq!(huge.children[0].preview.chars().count(), MAX_PREVIEW_CHARS);
        assert_eq!(huge.children[0].preview_truncated, Some(true));
        let tiny = inspect_json_children_small(jsonl.as_bytes(), 0, 0, 0, 50, Some(0)).unwrap();
        assert_eq!(tiny.children[0].preview.chars().count(), MIN_PREVIEW_CHARS);
        assert_eq!(tiny.children[0].preview, r#"{"type":"a","pay"#);

        // Record rows carry their content instead of `{…}`.
        let page1 = inspect_json_children_small(jsonl.as_bytes(), 0, 0, 0, 2, Some(40)).unwrap();
        assert_eq!(page1.children.len(), 2);
        assert!(page1.has_more);
        assert_eq!(
            page1.children[0].preview,
            r#"{"type":"a","payload":{"text":"xxxxxxxxx"#
        );
        assert_eq!(page1.children[0].preview_truncated, Some(true));
        assert_eq!(page1.children[1].preview, r#"{"type":"b"}"#);
        assert_eq!(page1.children[1].preview_truncated, Some(false));

        let page2 = inspect_json_children_small(jsonl.as_bytes(), 0, 0, 2, 2, Some(40)).unwrap();
        assert_eq!(page2.children.len(), 2);
        assert!(!page2.has_more);
        assert_eq!(page2.children[0].preview, "[1,2]");
        assert_eq!(page2.children[0].index, 2);
        assert_eq!(page2.children[1].preview, r#"{"type":"d"}"#);

        // Serialized opt-in children expose the flag; legacy children never do.
        let json = serde_json::to_string(&page2).unwrap();
        assert!(json.contains(r#""preview":"[1,2]","preview_truncated":false"#));
        let legacy = inspect_json_children_small(jsonl.as_bytes(), 0, 0, 2, 2, None).unwrap();
        assert!(!serde_json::to_string(&legacy)
            .unwrap()
            .contains("preview_truncated"));
    }

    struct MemJsonHandle {
        uri: omniview_core::ResourceUri,
        data: Vec<u8>,
    }

    #[test]
    fn preview_chars_stays_bounded_on_input_that_is_not_valid_utf8() {
        // A GBK-encoded document: every byte of these characters lies in 0x80..=0xBF, i.e.
        // looks like a UTF-8 continuation byte and never starts a "character".
        let gbk_text: Vec<u8> = [0xB0u8, 0xA1].repeat(50_000);
        let mut doc: Vec<u8> = b"{\"s\":\"".to_vec();
        doc.extend_from_slice(&gbk_text);
        doc.extend_from_slice(b"\",\"o\":{\"k\":\"");
        doc.extend_from_slice(&gbk_text);
        doc.extend_from_slice(b"\"},\"after\":\"ok\"}");

        for budget in [16usize, 500, 2000] {
            let resp = inspect_json_children_small(&doc, 0, 0, 0, 50, Some(budget)).unwrap();
            assert_eq!(resp.children.len(), 3);
            for key in ["s", "o"] {
                let c = child(&resp, key);
                // The contract holds for any input: at most `budget` characters, flagged as cut,
                // and the payload stays small instead of growing with the value.
                assert!(
                    c.preview.chars().count() <= budget,
                    "{key}: {} chars for budget {budget}",
                    c.preview.chars().count()
                );
                assert!(
                    c.preview.len() <= budget * 4,
                    "{key}: {} bytes",
                    c.preview.len()
                );
                assert_eq!(c.preview_truncated, Some(true), "{key}");
            }
            // Scanning is unaffected: the following value is still found and complete.
            let after = child(&resp, "after");
            assert_eq!(after.preview, "ok");
            assert_eq!(after.preview_truncated, Some(false));
            assert_eq!(
                &doc[after.start_byte as usize..after.end_byte as usize],
                b"\"ok\""
            );
        }
    }

    impl ResourceHandle for MemJsonHandle {
        fn uri(&self) -> &omniview_core::ResourceUri {
            &self.uri
        }
        fn try_local_path(&self) -> Option<&std::path::Path> {
            None
        }
        fn size_bytes(&self) -> Option<u64> {
            Some(self.data.len() as u64)
        }
        fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
            Ok(Box::new(std::io::Cursor::new(self.data.clone())))
        }
        fn open_seekable_reader(
            &self,
        ) -> Result<Box<dyn omniview_core::ReadSeek + Send>, AppError> {
            Ok(Box::new(std::io::Cursor::new(self.data.clone())))
        }
    }

    #[test]
    fn streaming_reader_escape_lookahead_is_exact_at_every_buffer_boundary_offset() {
        // Raw value text (37 bytes): surrogate pair, BMP escape, lone high surrogate whose
        // look-ahead reads a full `\u00e9` and must rewind, then a raw 3-byte character.
        let raw_value = "\\ud83d\\ude00\\u4e2d\\ud83d\\u00e9中tail";
        assert_eq!(raw_value.len(), 37);
        let expected = "😀中\u{FFFD}é中tail";
        let head = "{\"pad\":\"";
        let mid = "\",\"k\":\"";
        let uri = omniview_core::ResourceUri::parse("file:///D:/samples/boundary.json").unwrap();

        // Slide the first read-buffer boundary (file offset 64 KiB) across every byte of the
        // value, from just before its opening quote to just after its closing quote.
        for shift in 0..=(raw_value.len() + 2) {
            let value_start = CURSOR_BUF_BYTES + 1 - shift;
            let pad_len = value_start - head.len() - mid.len();
            let doc = format!(
                "{head}{}{mid}{raw_value}\",\"o\":{{\"z\":\"{raw_value}\"}}}}",
                "p".repeat(pad_len)
            );
            assert_eq!(
                &doc.as_bytes()[value_start - 1..value_start + raw_value.len()],
                format!("\"{raw_value}").as_bytes()
            );
            let handle = MemJsonHandle {
                uri: uri.clone(),
                data: doc.clone().into_bytes(),
            };
            let streamed =
                inspect_json_children_large(&handle, doc.len() as u64, 0, 0, 0, 50, Some(200))
                    .unwrap();
            let mem = inspect_json_children_small(doc.as_bytes(), 0, 0, 0, 50, Some(200)).unwrap();
            assert_eq!(streamed, mem, "shift {shift}");
            let k = child(&streamed, "k");
            assert_eq!(k.preview, expected, "shift {shift}");
            assert_eq!(k.preview_truncated, Some(false));
            assert_eq!(
                (k.start_byte, k.end_byte),
                (
                    value_start as u64 - 1,
                    (value_start + raw_value.len() + 1) as u64
                )
            );
            // The following container is still located and captured verbatim.
            assert_eq!(
                child(&streamed, "o").preview,
                format!("{{\"z\":\"{raw_value}\"}}")
            );
            assert_eq!(streamed.children.len(), 3);
        }
    }

    #[test]
    fn streaming_reader_previews_match_the_in_memory_scan_across_buffer_refills() {
        // Differential check over a multi-buffer document: every root page and a sample of
        // expanded records must be identical between the in-memory and the streaming scan.
        let mut doc = String::new();
        for i in 0..600 {
            let pad = "p".repeat(97 + (i % 13));
            doc.push_str(&format!(
                "{{\"i\":{i},\"esc\":\"{pad}\\ud83d\\ude00\\u4e2d\\ud83dz\",\"zh\":\"{}\",\"o\":{{\"k\":[{i}, \"{pad}\"]}}}}\n",
                "中文".repeat(40 + (i % 7))
            ));
        }
        assert!(doc.len() > 3 * CURSOR_BUF_BYTES);
        let handle = MemJsonHandle {
            uri: omniview_core::ResourceUri::parse("file:///D:/samples/stream.jsonl").unwrap(),
            data: doc.clone().into_bytes(),
        };
        let size = doc.len() as u64;

        for preview_chars in [None, Some(16), Some(60), Some(2000)] {
            let mut offset = 0u64;
            let mut seen = 0usize;
            loop {
                let mem =
                    inspect_json_children_small(doc.as_bytes(), 0, 0, offset, 200, preview_chars)
                        .unwrap();
                let streamed =
                    inspect_json_children_large(&handle, size, 0, 0, offset, 200, preview_chars)
                        .unwrap();
                assert_eq!(streamed, mem, "root page at offset {offset}");
                // Expand every 37th record through both paths as well.
                for rec in mem.children.iter().step_by(37) {
                    let mem_rec = inspect_json_children_small(
                        doc.as_bytes(),
                        rec.start_byte,
                        rec.end_byte,
                        0,
                        200,
                        preview_chars,
                    )
                    .unwrap();
                    let streamed_rec = inspect_json_children_large(
                        &handle,
                        size,
                        rec.start_byte,
                        rec.end_byte,
                        0,
                        200,
                        preview_chars,
                    )
                    .unwrap();
                    assert_eq!(streamed_rec, mem_rec, "record {}", rec.index);
                    if preview_chars == Some(2000) {
                        let esc = child(&mem_rec, "esc");
                        assert!(esc.preview.ends_with("😀中\u{FFFD}z"), "{}", esc.preview);
                        assert_eq!(esc.preview_truncated, Some(false));
                    }
                }
                seen += mem.children.len();
                if !mem.has_more {
                    break;
                }
                offset += mem.children.len() as u64;
            }
            assert_eq!(seen, 600);
        }
    }

    #[test]
    fn inspects_utf16le_utf16be_and_gb18030_json_and_reads_nested_nodes() {
        let json_src = r#"{"user":{"name":"张三","id":42},"items":[10,20]}"#;

        // UTF-16LE with BOM
        let mut u16le = vec![0xFF, 0xFE];
        for unit in json_src.encode_utf16() {
            u16le.extend_from_slice(&unit.to_le_bytes());
        }
        let root_le =
            inspect_json_children_encoded(&u16le, "UTF-16LE", 0, 0, 0, 50, Some(64)).unwrap();
        assert_eq!(root_le.error, None);
        assert_eq!(root_le.children.len(), 2);
        let user_node = &root_le.children[0];
        assert_eq!(user_node.key.as_deref(), Some("user"));
        let user_children = inspect_json_children_encoded(
            &u16le,
            "UTF-16LE",
            user_node.start_byte,
            user_node.end_byte,
            0,
            50,
            Some(64),
        )
        .unwrap();
        assert_eq!(user_children.children[0].preview, "张三");
        let slice = read_json_node_encoded(
            &u16le,
            "UTF-16LE",
            user_node.start_byte,
            user_node.end_byte,
            4096,
        );
        assert_eq!(slice.content, r#"{"name":"张三","id":42}"#);

        // UTF-16BE with BOM
        let mut u16be = vec![0xFE, 0xFF];
        for unit in json_src.encode_utf16() {
            u16be.extend_from_slice(&unit.to_be_bytes());
        }
        let root_be =
            inspect_json_children_encoded(&u16be, "UTF-16BE", 0, 0, 0, 50, Some(64)).unwrap();
        assert_eq!(root_be.error, None);
        assert_eq!(root_be.children.len(), 2);

        // GB18030
        let (gbk_bytes, _, _) = encoding_rs::GB18030.encode(json_src);
        let root_gbk =
            inspect_json_children_encoded(&gbk_bytes, "GB18030", 0, 0, 0, 50, Some(64)).unwrap();
        assert_eq!(root_gbk.error, None);
        let gbk_user = inspect_json_children_encoded(
            &gbk_bytes,
            "GB18030",
            root_gbk.children[0].start_byte,
            root_gbk.children[0].end_byte,
            0,
            50,
            Some(64),
        )
        .unwrap();
        assert_eq!(gbk_user.children[0].preview, "张三");
    }

    #[test]
    fn streams_json_search_preserving_bigint_duplicate_keys_and_limit() {
        let sample = concat!(
            "{",
            "\"dup\":\"first_hit\",",
            "\"dup\":\"second_hit\",",
            "\"nested\":{\"big\":9007199254740993123456,\"items\":[{\"tag\":\"needle\"},{\"tag\":\"other\"}]}",
            "}"
        );
        let cancel = omniview_core::CancelToken::new();

        // Duplicate keys keep distinct index values for unambiguous lazy expansion.
        let dup_hits = search_json_small(sample.as_bytes(), "dup", false, 500, &cancel).unwrap();
        assert_eq!(dup_hits.matches.len(), 2);
        assert_eq!(dup_hits.matches[0].match_in, JsonSearchMatchIn::Key);
        assert_eq!(dup_hits.matches[0].path[0].index, 0);
        assert_eq!(dup_hits.matches[1].path[0].index, 1);

        // Big integer stays lossless verbatim string.
        let big_hits = search_json_small(
            sample.as_bytes(),
            "9007199254740993123456",
            false,
            500,
            &cancel,
        )
        .unwrap();
        assert_eq!(big_hits.matches.len(), 1);
        assert_eq!(big_hits.matches[0].kind, JsonLazyKind::Number);
        assert_eq!(big_hits.matches[0].preview, "9007199254740993123456");

        // Deep nested path segments match exact indices.
        let nested_hits =
            search_json_small(sample.as_bytes(), "NEEDLE", false, 500, &cancel).unwrap();
        assert_eq!(nested_hits.matches.len(), 1);
        let p = &nested_hits.matches[0].path;
        assert_eq!(p.len(), 4);
        assert_eq!(p[0].key.as_deref(), Some("nested"));
        assert_eq!(p[1].key.as_deref(), Some("items"));
        assert_eq!(p[2].index, 0);
        assert_eq!(p[3].key.as_deref(), Some("tag"));

        // Truncation limit enforced.
        let capped = search_json_small(sample.as_bytes(), "hit", false, 1, &cancel).unwrap();
        assert_eq!(capped.matches.len(), 1);
        assert!(capped.truncated);

        // Case-sensitive skips mismatched case.
        let cs = search_json_small(sample.as_bytes(), "NEEDLE", true, 500, &cancel).unwrap();
        assert!(cs.matches.is_empty());

        // Pre-cancelled token returns cleanly.
        let cancelled_tok = omniview_core::CancelToken::new();
        cancelled_tok.cancel();
        let mut many = String::from("[");
        for i in 0..2000 {
            if i > 0 {
                many.push(',');
            }
            many.push_str(&format!("{{\"k\":\"v{i}\"}}"));
        }
        many.push(']');
        let cancelled_res =
            search_json_small(many.as_bytes(), "v", false, 500, &cancelled_tok).unwrap();
        assert!(cancelled_res.cancelled);
    }
}
