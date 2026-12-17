//! Numbers in CSV cells: one grammar, two conventions for the decimal separator, and the
//! per-column rule that decides which convention a column follows.
//!
//! The grammar and the rule are specified by `tests/fixtures/csv_numeric_cases.json`, which the
//! TypeScript table view is tested against as well.

use serde::{Deserialize, Serialize};

/// Cells longer than this are text; no number is written that long.
const MAX_NUMBER_BYTES: usize = 128;

/// How the numbers of a file are written, chosen per file by the reader.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum CsvNumberFormat {
    /// Decide per column from the cells that can only be read one way.
    #[default]
    Auto,
    /// `1,234.56`
    DotDecimal,
    /// `1.234,56`
    CommaDecimal,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Decimal {
    Dot,
    Comma,
}

/// Separators that may group the integer digits in threes, besides the one of `.` and `,` that
/// is not the decimal separator.
fn is_neutral_group_separator(ch: char) -> bool {
    matches!(ch, ' ' | '\u{a0}' | '\u{202f}' | '\'' | '\u{2019}')
}

fn all_digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())
}

/// The number being assembled in the form `f64::from_str` reads. Everything pushed is ASCII and
/// the result is never longer than the cell plus the `0` supplied for a missing integer part.
struct Normalized {
    bytes: [u8; MAX_NUMBER_BYTES + 1],
    len: usize,
}

impl Normalized {
    fn new() -> Self {
        Self {
            bytes: [0; MAX_NUMBER_BYTES + 1],
            len: 0,
        }
    }

    fn push(&mut self, byte: u8) {
        self.bytes[self.len] = byte;
        self.len += 1;
    }

    fn push_str(&mut self, text: &str) {
        self.bytes[self.len..self.len + text.len()].copy_from_slice(text.as_bytes());
        self.len += text.len();
    }

    fn value(&self) -> Option<f64> {
        std::str::from_utf8(&self.bytes[..self.len])
            .ok()?
            .parse::<f64>()
            .ok()
            .filter(|n| n.is_finite())
    }
}

/// Appends the digits of an integer part. The part is either plain digits or groups of three
/// joined by one separator, the first group being one to three digits not starting with 0.
fn push_integer_digits(part: &str, decimal: Decimal, out: &mut Normalized) -> bool {
    let Some(separator) = part.chars().find(|c| !c.is_ascii_digit()) else {
        out.push_str(part);
        return !part.is_empty();
    };
    let other = match decimal {
        Decimal::Dot => ',',
        Decimal::Comma => '.',
    };
    if separator != other && !is_neutral_group_separator(separator) {
        return false;
    }
    let mut groups = 0usize;
    for group in part.split(separator) {
        let well_formed = if groups == 0 {
            (1..=3).contains(&group.len()) && all_digits(group) && !group.starts_with('0')
        } else {
            group.len() == 3 && all_digits(group)
        };
        if !well_formed {
            return false;
        }
        out.push_str(group);
        groups += 1;
    }
    groups >= 2
}

/// True when `text` has nothing but digits, signs and an exponent mark: no separator of any
/// kind, so both conventions read it the same way and `f64::from_str` reads it as they do.
fn has_no_separator(text: &str) -> bool {
    text.bytes()
        .all(|b| b.is_ascii_digit() || matches!(b, b'+' | b'-' | b'e' | b'E'))
}

/// The value of `text` when numbers are written with the given decimal separator.
pub(crate) fn parse_number(text: &str, decimal: Decimal) -> Option<f64> {
    let text = text.trim();
    if text.is_empty() || text.len() > MAX_NUMBER_BYTES {
        return None;
    }
    if has_no_separator(text) {
        // Most cells of a numeric column: integers. The grammar below accepts exactly what
        // the standard parser accepts of such texts.
        return text.parse::<f64>().ok().filter(|n| n.is_finite());
    }
    let mut normalized = Normalized::new();
    let unsigned = if let Some(rest) = text.strip_prefix('+') {
        rest
    } else if let Some(rest) = text
        .strip_prefix('-')
        .or_else(|| text.strip_prefix('\u{2212}'))
    {
        normalized.push(b'-');
        rest
    } else {
        text
    };
    let (mantissa, exponent) = match unsigned.find(['e', 'E']) {
        Some(at) => (&unsigned[..at], Some(&unsigned[at + 1..])),
        None => (unsigned, None),
    };
    let separator = match decimal {
        Decimal::Dot => '.',
        Decimal::Comma => ',',
    };
    let (integer, fraction) = match mantissa.split_once(separator) {
        Some((integer, fraction)) => (integer, Some(fraction)),
        None => (mantissa, None),
    };
    if integer.is_empty() {
        // `.5` is a number; a lone separator or sign is not.
        fraction?;
        normalized.push(b'0');
    } else if !push_integer_digits(integer, decimal, &mut normalized) {
        return None;
    }
    if let Some(fraction) = fraction {
        if !all_digits(fraction) {
            return None;
        }
        normalized.push(b'.');
        normalized.push_str(fraction);
    }
    if let Some(exponent) = exponent {
        if !all_digits(exponent.strip_prefix(['+', '-']).unwrap_or(exponent)) {
            return None;
        }
        normalized.push(b'e');
        normalized.push_str(exponent);
    }
    normalized.value()
}

/// What a cell is under each convention.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct CellReading {
    pub dot: Option<f64>,
    pub comma: Option<f64>,
}

impl CellReading {
    pub(crate) fn of(text: &str) -> Self {
        let dot = parse_number(text, Decimal::Dot);
        if has_no_separator(text.trim()) {
            return Self { dot, comma: dot };
        }
        Self {
            dot,
            comma: parse_number(text, Decimal::Comma),
        }
    }

    /// Both readings of a cell that is a number in both conventions with different values
    /// (`1,234`), as `(with a decimal point, with a decimal comma)`.
    pub(crate) fn ambiguous(&self) -> Option<(f64, f64)> {
        match (self.dot, self.comma) {
            (Some(dot), Some(comma)) if dot != comma => Some((dot, comma)),
            _ => None,
        }
    }
}

/// Cells of one column that can be read in exactly one convention.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct ColumnEvidence {
    pub dot_only: u64,
    pub comma_only: u64,
}

impl ColumnEvidence {
    pub(crate) fn observe(&mut self, reading: &CellReading) {
        match (reading.dot, reading.comma) {
            (Some(_), None) => self.dot_only += 1,
            (None, Some(_)) => self.comma_only += 1,
            _ => {}
        }
    }
}

/// What a cell is once its column's rule is known.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum CellValue {
    Number(f64),
    /// A number in both conventions with different values, in a column that does not decide.
    Ambiguous,
    NotNumber,
}

/// How the cells of one column are read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum NumberRule {
    Dot,
    Comma,
    /// `auto`, and the column has cells for each convention: only cells with one reading count.
    Mixed,
    /// `auto`, and no cell decides: a lone dot is a decimal point, a lone comma is not guessed.
    Unproven,
}

impl NumberRule {
    /// The rule a format fixes without looking at the column; `None` for `auto`.
    pub(crate) fn fixed(format: CsvNumberFormat) -> Option<Self> {
        match format {
            CsvNumberFormat::DotDecimal => Some(Self::Dot),
            CsvNumberFormat::CommaDecimal => Some(Self::Comma),
            CsvNumberFormat::Auto => None,
        }
    }

    /// The rule of a column read as `auto`, given the cells that read only one way.
    pub(crate) fn from_evidence(evidence: ColumnEvidence) -> Self {
        match (evidence.dot_only > 0, evidence.comma_only > 0) {
            (true, false) => Self::Dot,
            (false, true) => Self::Comma,
            (true, true) => Self::Mixed,
            (false, false) => Self::Unproven,
        }
    }

    /// The value of a cell whose two readings are known. `has_comma` says whether the cell's
    /// text contains a comma.
    pub(crate) fn value_of(self, reading: &CellReading, has_comma: bool) -> CellValue {
        let number = |value: Option<f64>| value.map_or(CellValue::NotNumber, CellValue::Number);
        match self {
            Self::Dot => number(reading.dot),
            Self::Comma => number(reading.comma),
            Self::Mixed | Self::Unproven => {
                if reading.ambiguous().is_none() {
                    number(reading.dot.or(reading.comma))
                } else if self == Self::Unproven && !has_comma {
                    number(reading.dot)
                } else {
                    CellValue::Ambiguous
                }
            }
        }
    }

    pub(crate) fn value(self, text: &str) -> CellValue {
        let number = |value: Option<f64>| value.map_or(CellValue::NotNumber, CellValue::Number);
        match self {
            Self::Dot => number(parse_number(text, Decimal::Dot)),
            Self::Comma => number(parse_number(text, Decimal::Comma)),
            Self::Mixed | Self::Unproven => {
                self.value_of(&CellReading::of(text), text.contains(','))
            }
        }
    }

    /// The convention reported to the reader. A mixed column reports the default one and is
    /// flagged separately.
    pub(crate) fn reported_format(self) -> CsvNumberFormat {
        match self {
            Self::Comma => CsvNumberFormat::CommaDecimal,
            Self::Dot | Self::Mixed | Self::Unproven => CsvNumberFormat::DotDecimal,
        }
    }

    pub(crate) fn is_mixed(self) -> bool {
        self == Self::Mixed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CASES: &str = include_str!("../../../../tests/fixtures/csv_numeric_cases.json");

    fn cases() -> serde_json::Value {
        serde_json::from_str(CASES).expect("fixture is JSON")
    }

    #[test]
    fn cells_match_the_shared_truth_table() {
        let cases = cases();
        let cells = cases["cells"].as_array().expect("cells");
        assert!(cells.len() >= 80, "the truth table lost cases");
        for case in cells {
            let text = case["text"].as_str().expect("text");
            for (decimal, field) in [
                (Decimal::Dot, "dot_decimal"),
                (Decimal::Comma, "comma_decimal"),
            ] {
                assert_eq!(
                    parse_number(text, decimal),
                    case[field].as_f64(),
                    "{text:?} as {field}"
                );
            }
        }
    }

    #[test]
    fn auto_columns_match_the_shared_truth_table() {
        let cases = cases();
        let columns = cases["auto_columns"].as_array().expect("auto_columns");
        assert!(columns.len() >= 10, "the truth table lost columns");
        for column in columns {
            let name = column["name"].as_str().expect("name");
            let cells: Vec<&str> = column["cells"]
                .as_array()
                .expect("cells")
                .iter()
                .map(|c| c.as_str().expect("cell"))
                .collect();
            let mut evidence = ColumnEvidence::default();
            for cell in cells.iter().filter(|c| !c.trim().is_empty()) {
                evidence.observe(&CellReading::of(cell));
            }
            let rule = NumberRule::from_evidence(evidence);
            assert_eq!(
                serde_json::to_value(rule.reported_format()).unwrap(),
                column["number_format"],
                "{name}: format"
            );
            assert_eq!(rule.is_mixed(), column["mixed"], "{name}: mixed");
            let values: Vec<CellValue> = cells.iter().map(|c| rule.value(c)).collect();
            let ambiguous = values
                .iter()
                .filter(|v| **v == CellValue::Ambiguous)
                .count() as u64;
            assert_eq!(
                Some(ambiguous),
                column["ambiguous"].as_u64(),
                "{name}: ambiguous"
            );
            let numeric: Vec<Option<f64>> = values
                .iter()
                .map(|v| match v {
                    CellValue::Number(n) => Some(*n),
                    _ => None,
                })
                .collect();
            let expected: Vec<Option<f64>> = column["numeric"]
                .as_array()
                .expect("numeric")
                .iter()
                .map(serde_json::Value::as_f64)
                .collect();
            assert_eq!(numeric, expected, "{name}: values");
        }
    }

    #[test]
    fn an_explicit_format_reads_every_cell_one_way() {
        let dot = NumberRule::fixed(CsvNumberFormat::DotDecimal).expect("fixed");
        assert_eq!(dot.value("1,234"), CellValue::Number(1234.0));
        assert_eq!(dot.value("1.234,56"), CellValue::NotNumber);
        let comma = NumberRule::fixed(CsvNumberFormat::CommaDecimal).expect("fixed");
        assert_eq!(comma.value("1,234"), CellValue::Number(1.234));
        assert_eq!(comma.value("12.5"), CellValue::NotNumber);
        assert!(!comma.is_mixed());
        assert_eq!(NumberRule::fixed(CsvNumberFormat::Auto), None);
    }

    #[test]
    fn a_cell_that_reads_one_way_is_a_number_under_every_rule_auto_can_reach() {
        // Its own presence rules out the rule under which it would be text.
        let dot_only = CellReading::of("12.5");
        let rule = NumberRule::from_evidence(ColumnEvidence {
            dot_only: 1,
            comma_only: 0,
        });
        assert_eq!(rule.value_of(&dot_only, false), CellValue::Number(12.5));
        let mixed = NumberRule::from_evidence(ColumnEvidence {
            dot_only: 1,
            comma_only: 1,
        });
        assert_eq!(mixed.value_of(&dot_only, false), CellValue::Number(12.5));
        assert_eq!(
            mixed.value_of(&CellReading::of("12,5"), true),
            CellValue::Number(12.5)
        );
    }

    #[test]
    fn texts_without_a_separator_take_the_shortcut_to_the_same_values_as_the_grammar() {
        // The shortcut hands such texts to the standard parser. Spell the grammar out here,
        // independently, and compare on every text over a small alphabet.
        fn by_grammar(text: &str) -> Option<f64> {
            let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
            let (mantissa, exponent) = match unsigned.find(['e', 'E']) {
                Some(at) => (&unsigned[..at], Some(&unsigned[at + 1..])),
                None => (unsigned, None),
            };
            let exponent_ok =
                exponent.is_none_or(|e| all_digits(e.strip_prefix(['+', '-']).unwrap_or(e)));
            if !all_digits(mantissa) || !exponent_ok {
                return None;
            }
            text.parse::<f64>().ok().filter(|n| n.is_finite())
        }
        let alphabet = ['0', '7', '+', '-', 'e', 'E'];
        let mut texts = vec![String::new()];
        for _ in 0..5 {
            let longer: Vec<String> = texts
                .iter()
                .flat_map(|t| alphabet.iter().map(move |c| format!("{t}{c}")))
                .collect();
            for text in &longer {
                assert!(has_no_separator(text));
                let expected = by_grammar(text);
                assert_eq!(parse_number(text, Decimal::Dot), expected, "{text:?}");
                assert_eq!(parse_number(text, Decimal::Comma), expected, "{text:?}");
                assert_eq!(
                    CellReading::of(text),
                    CellReading {
                        dot: expected,
                        comma: expected
                    },
                    "{text:?}"
                );
            }
            texts = longer;
        }
        assert_eq!(parse_number("7e999", Decimal::Dot), None);
        assert!(
            !has_no_separator("1.5") && !has_no_separator("\u{2212}5") && !has_no_separator("inf")
        );
    }

    #[test]
    fn length_limit_counts_bytes_after_trimming() {
        let longest = "1".repeat(MAX_NUMBER_BYTES);
        assert!(parse_number(&format!("  {longest}  "), Decimal::Dot).is_some());
        assert!(parse_number(&format!("{longest}1"), Decimal::Dot).is_none());
        // The longest cell that needs the supplied leading zero still fits the buffer.
        let fraction = format!(".{}", "5".repeat(MAX_NUMBER_BYTES - 1));
        assert!(parse_number(&fraction, Decimal::Dot).is_some());
        let negative = format!("\u{2212}.{}", "5".repeat(MAX_NUMBER_BYTES - 4));
        assert!(parse_number(&negative, Decimal::Dot).is_some());
        // Groups joined by a three-byte separator: 26 groups are 101 characters but 151 bytes,
        // 22 groups are 127 bytes. The table view is tested on the same two cells.
        let grouped = |groups: usize| format!("1{}", "\u{202f}234".repeat(groups - 1));
        assert_eq!(grouped(26).len(), 151);
        assert!(parse_number(&grouped(26), Decimal::Dot).is_none());
        assert!(parse_number(&grouped(22), Decimal::Dot).is_some());
        // A byte order mark is not white space, so it is not trimmed.
        assert!(parse_number("\u{feff}12", Decimal::Dot).is_none());
        assert_eq!(parse_number("12\u{3000}", Decimal::Dot), Some(12.0));
    }
}
