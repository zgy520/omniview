use encoding_rs::{GB18030, GBK, UTF_16BE, UTF_16LE};
use omniview_core::{AppError, EditorEncoding, EditorLineEnding, ErrorCode};

const UTF8_BOM: &[u8] = &[0xEF, 0xBB, 0xBF];
const UTF16_LE_BOM: &[u8] = &[0xFF, 0xFE];
const UTF16_BE_BOM: &[u8] = &[0xFE, 0xFF];

/// Detects BOM-less UTF-16LE / UTF-16BE by checking for regular NUL byte cadence
/// in ASCII-heavy text before trusting `std::str::from_utf8` (since UTF-8 allows `\0`).
fn detect_bomless_utf16(bytes: &[u8]) -> Option<EditorEncoding> {
    if bytes.len() < 4 || !bytes.contains(&0) {
        return None;
    }
    let sample = &bytes[..bytes.len().min(4096)];
    let pair_count = sample.len() / 2;
    if pair_count < 2 {
        return None;
    }
    let mut even_nuls = 0usize;
    let mut odd_nuls = 0usize;
    for pair in sample.as_chunks::<2>().0 {
        if pair[0] == 0 && pair[1] != 0 {
            even_nuls += 1;
        } else if pair[1] == 0 && pair[0] != 0 {
            odd_nuls += 1;
        }
    }
    if odd_nuls >= 2 && odd_nuls * 4 >= pair_count && even_nuls == 0 {
        Some(EditorEncoding::Utf16Le)
    } else if even_nuls >= 2 && even_nuls * 4 >= pair_count && odd_nuls == 0 {
        Some(EditorEncoding::Utf16Be)
    } else {
        None
    }
}

/// Detects the most likely encoding of `bytes` using BOM precedence, BOM-less
/// UTF-16 NUL-cadence detection, strict UTF-8 validation, and `chardetng` fallback.
/// Refuses unsupported legacy encodings (e.g. Shift_JIS, EUC-KR, Big5, Windows-1252)
/// rather than silently misdecoding and corrupting them as GB18030.
pub fn detect_encoding(bytes: &[u8]) -> Result<EditorEncoding, AppError> {
    if bytes.starts_with(UTF8_BOM) {
        return Ok(EditorEncoding::Utf8Bom);
    }
    if bytes.starts_with(UTF16_LE_BOM) {
        return Ok(EditorEncoding::Utf16Le);
    }
    if bytes.starts_with(UTF16_BE_BOM) {
        return Ok(EditorEncoding::Utf16Be);
    }
    if bytes.is_empty() {
        return Ok(EditorEncoding::Utf8);
    }
    if let Some(utf16) = detect_bomless_utf16(bytes) {
        return Ok(utf16);
    }
    if std::str::from_utf8(bytes).is_ok() {
        return Ok(EditorEncoding::Utf8);
    }
    let mut detector = chardetng::EncodingDetector::new();
    let sample_len = bytes.len().min(64 * 1024);
    detector.feed(&bytes[..sample_len], sample_len == bytes.len());
    let guessed = detector.guess(None, true);
    if guessed == GB18030 || guessed == GBK {
        Ok(EditorEncoding::Gb18030)
    } else if guessed == UTF_16LE {
        Ok(EditorEncoding::Utf16Le)
    } else if guessed == UTF_16BE {
        Ok(EditorEncoding::Utf16Be)
    } else {
        Err(AppError::new(
            ErrorCode::UnsupportedFormat,
            serde_json::json!({
                "reason": "unsupported_editor_encoding",
                "encoding": guessed.name(),
            }),
            true,
        ))
    }
}

/// A read-only preview may tolerate replacement characters. An editable buffer must
/// distinguish a genuine U+FFFD from bytes that cannot be decoded.
pub(crate) fn decode_checked(bytes: &[u8], enc: EditorEncoding) -> Result<String, AppError> {
    let invalid = || {
        AppError::new(
            ErrorCode::UnsupportedFormat,
            serde_json::json!({"reason":"unsupported_editor_encoding"}),
            true,
        )
    };
    let (codec, body) = match enc {
        EditorEncoding::Utf8 | EditorEncoding::Utf8Bom => {
            let body = bytes.strip_prefix(UTF8_BOM).unwrap_or(bytes);
            return std::str::from_utf8(body)
                .map(str::to_owned)
                .map_err(|_| invalid());
        }
        EditorEncoding::Gb18030 => (GB18030, bytes),
        EditorEncoding::Utf16Le => (UTF_16LE, bytes.strip_prefix(UTF16_LE_BOM).unwrap_or(bytes)),
        EditorEncoding::Utf16Be => (UTF_16BE, bytes.strip_prefix(UTF16_BE_BOM).unwrap_or(bytes)),
    };
    let decoded = codec
        .decode_without_bom_handling_and_without_replacement(body)
        .ok_or_else(invalid)?;
    if enc == EditorEncoding::Gb18030 && GB18030.encode(&decoded).0.as_ref() != body {
        return Err(invalid());
    }
    Ok(decoded.into_owned())
}

/// Decodes raw file bytes into a Rust UTF-8 string, stripping any leading BOM.
pub fn decode_text(bytes: &[u8], enc: EditorEncoding) -> String {
    match enc {
        EditorEncoding::Utf8 => String::from_utf8_lossy(bytes).into_owned(),
        EditorEncoding::Utf8Bom => {
            let body = bytes.strip_prefix(UTF8_BOM).unwrap_or(bytes);
            String::from_utf8_lossy(body).into_owned()
        }
        EditorEncoding::Gb18030 => {
            let (cow, _, _) = GB18030.decode(bytes);
            cow.into_owned()
        }
        EditorEncoding::Utf16Le => {
            let body = bytes.strip_prefix(UTF16_LE_BOM).unwrap_or(bytes);
            let (cow, _, _) = UTF_16LE.decode(body);
            cow.into_owned()
        }
        EditorEncoding::Utf16Be => {
            let body = bytes.strip_prefix(UTF16_BE_BOM).unwrap_or(bytes);
            let (cow, _, _) = UTF_16BE.decode(body);
            cow.into_owned()
        }
    }
}

/// Detects dominant line ending in decoded text (defaults to `Lf`).
pub fn detect_line_ending(text: &str) -> EditorLineEnding {
    let bytes = text.as_bytes();
    let mut crlf = 0usize;
    let mut lf = 0usize;
    let mut cr = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'\r' => {
                if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                    crlf += 1;
                    i += 2;
                    continue;
                }
                cr += 1;
            }
            b'\n' => lf += 1,
            _ => {}
        }
        i += 1;
    }
    if crlf == 0 && lf == 0 && cr == 0 {
        return EditorLineEnding::Lf;
    }
    if crlf >= lf && crlf >= cr {
        EditorLineEnding::Crlf
    } else if cr > lf {
        EditorLineEnding::Cr
    } else {
        EditorLineEnding::Lf
    }
}

/// Normalizes CRLF and lone CR line endings to LF for the in-memory editor buffer.
pub fn normalize_to_lf(text: &str) -> String {
    if !text.contains('\r') {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
        } else {
            out.push(ch);
        }
    }
    out
}

fn apply_line_ending(text: &str, eol: EditorLineEnding) -> String {
    let lf = normalize_to_lf(text);
    match eol {
        EditorLineEnding::Lf => lf,
        EditorLineEnding::Crlf => lf.replace('\n', "\r\n"),
        EditorLineEnding::Cr => lf.replace('\n', "\r"),
    }
}

#[derive(Clone, Default)]
pub(crate) struct FileLayout {
    bomless: Option<EditorEncoding>,
    mixed: Option<(EditorLineEnding, std::sync::Arc<[EditorLineEnding]>)>,
}

impl FileLayout {
    pub(crate) fn capture(
        bytes: &[u8],
        text: &str,
        enc: EditorEncoding,
        dominant: EditorLineEnding,
    ) -> Self {
        let bomless = match enc {
            EditorEncoding::Utf16Le if !bytes.starts_with(UTF16_LE_BOM) => Some(enc),
            EditorEncoding::Utf16Be if !bytes.starts_with(UTF16_BE_BOM) => Some(enc),
            _ => None,
        };
        let endings = || {
            let mut iter = text.bytes().peekable();
            std::iter::from_fn(move || loop {
                match iter.next()? {
                    b'\r' if iter.next_if_eq(&b'\n').is_some() => {
                        return Some(EditorLineEnding::Crlf)
                    }
                    b'\r' => return Some(EditorLineEnding::Cr),
                    b'\n' => return Some(EditorLineEnding::Lf),
                    _ => {}
                }
            })
        };
        let mixed = endings()
            .any(|e| e != dominant)
            .then(|| (dominant, endings().collect()));
        Self { bomless, mixed }
    }

    pub(crate) fn is_mixed(&self) -> bool {
        self.mixed.is_some()
    }

    #[cfg(test)]
    pub(crate) fn encode(&self, text: &str, enc: EditorEncoding, eol: EditorLineEnding) -> Vec<u8> {
        self.encode_with_options(text, enc, eol, false)
    }

    pub(crate) fn encode_with_options(
        &self,
        text: &str,
        enc: EditorEncoding,
        eol: EditorLineEnding,
        normalize_line_endings: bool,
    ) -> Vec<u8> {
        let normalized = match &self.mixed {
            Some((original, endings)) if !normalize_line_endings && *original == eol => {
                let mut out = String::with_capacity(text.len());
                for (i, line) in normalize_to_lf(text).split('\n').enumerate() {
                    if i > 0 {
                        out.push_str(match endings.get(i - 1).copied().unwrap_or(eol) {
                            EditorLineEnding::Cr => "\r",
                            EditorLineEnding::Crlf => "\r\n",
                            EditorLineEnding::Lf => "\n",
                        });
                    }
                    out.push_str(line);
                }
                out
            }
            _ => apply_line_ending(text, eol),
        };
        encode_normalized(normalized, enc, self.bomless != Some(enc))
    }

    pub(crate) fn saved(
        &mut self,
        enc: EditorEncoding,
        eol: EditorLineEnding,
        normalize_line_endings: bool,
    ) {
        if self.bomless != Some(enc) {
            self.bomless = None;
        }
        if normalize_line_endings
            || self
                .mixed
                .as_ref()
                .is_some_and(|(original, _)| *original != eol)
        {
            self.mixed = None;
        }
    }
}

/// Encodes text from the LF editor buffer back into exact bytes for disk storage.
pub fn encode_text(text: &str, enc: EditorEncoding, eol: EditorLineEnding) -> Vec<u8> {
    encode_normalized(apply_line_ending(text, eol), enc, true)
}

fn encode_normalized(normalized: String, enc: EditorEncoding, include_bom: bool) -> Vec<u8> {
    match enc {
        EditorEncoding::Utf8 => normalized.into_bytes(),
        EditorEncoding::Utf8Bom => {
            let mut out = Vec::with_capacity(UTF8_BOM.len() + normalized.len());
            out.extend_from_slice(UTF8_BOM);
            out.extend_from_slice(normalized.as_bytes());
            out
        }
        EditorEncoding::Gb18030 => {
            let (cow, _, _) = GB18030.encode(&normalized);
            cow.into_owned()
        }
        EditorEncoding::Utf16Le => {
            let mut out = Vec::with_capacity(UTF16_LE_BOM.len() + normalized.len() * 2);
            if include_bom {
                out.extend_from_slice(UTF16_LE_BOM);
            }
            for unit in normalized.encode_utf16() {
                out.extend_from_slice(&unit.to_le_bytes());
            }
            out
        }
        EditorEncoding::Utf16Be => {
            let mut out = Vec::with_capacity(UTF16_BE_BOM.len() + normalized.len() * 2);
            if include_bom {
                out.extend_from_slice(UTF16_BE_BOM);
            }
            for unit in normalized.encode_utf16() {
                out.extend_from_slice(&unit.to_be_bytes());
            }
            out
        }
    }
}
