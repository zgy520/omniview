/// Pure-Rust Excel serial date & number formatting helpers.
pub fn is_date_numfmt(num_fmt_id: u32, format_code: &str) -> bool {
    if matches!(num_fmt_id, 14..=22 | 45..=47) {
        return true;
    }
    let clean = strip_format_decorators(format_code).to_ascii_lowercase();
    if clean.is_empty() || clean == "general" || clean == "@" {
        return false;
    }
    // Check date/time tokens outside literal quotes
    let mut in_quotes = false;
    let mut has_date_token = false;
    for ch in clean.chars() {
        if ch == '"' {
            in_quotes = !in_quotes;
            continue;
        }
        if in_quotes {
            continue;
        }
        if matches!(ch, 'y' | 'd' | 'h' | 's') || ch == '年' || ch == '月' || ch == '日' {
            has_date_token = true;
        }
    }
    has_date_token && !clean.contains('#') && !clean.contains('0')
}

const EXCEL_1900_EPOCH_DAYS: i64 = 25569;
const EXCEL_1904_EPOCH_DAYS: i64 = 24107;

pub fn format_number_with_numfmt(value: f64, format_code: &str, num_fmt_id: u32) -> String {
    format_number_with_numfmt_epoch(value, format_code, num_fmt_id, false)
}

pub fn format_number_with_numfmt_epoch(
    value: f64,
    format_code: &str,
    num_fmt_id: u32,
    is_date_1904: bool,
) -> String {
    if !value.is_finite() {
        return format!("{value}");
    }
    if is_date_numfmt(num_fmt_id, format_code) {
        return format_excel_serial_with_pattern(value, format_code, num_fmt_id, is_date_1904);
    }

    let trimmed = format_code.trim();
    if num_fmt_id == 0 || trimmed.is_empty() || trimmed.eq_ignore_ascii_case("general") {
        return format_general_float(value);
    }

    // Standard built-in numeric formats
    match num_fmt_id {
        1 => return format!("{:.0}", value),
        2 => return format!("{:.2}", value),
        3 => return format_grouped_number(value, 0, "", false),
        4 => return format_grouped_number(value, 2, "", false),
        9 => return format!("{:.0}%", value * 100.0),
        10 => return format!("{:.2}%", value * 100.0),
        11 => return format!("{:.2E}", value),
        37 | 39 => {
            return format_grouped_number(value, if num_fmt_id == 39 { 2 } else { 0 }, "", true)
        }
        38 | 40 => {
            return format_grouped_number(value, if num_fmt_id == 40 { 2 } else { 0 }, "", true)
        }
        _ => {}
    }

    let section = pick_format_section(trimmed, value);
    let cleaned = strip_format_decorators(section);
    let is_percent = cleaned.contains('%');
    let scaled = if is_percent { value * 100.0 } else { value };
    let parens_neg = section.contains('(') && section.contains(')') && value < 0.0;
    let abs_val = if parens_neg { scaled.abs() } else { scaled };

    let currency = extract_currency_symbol(section);
    let use_grouping = cleaned.contains(',');
    let decimals = count_decimal_places(&cleaned);

    let mut body = if use_grouping {
        format_grouped_number(abs_val, decimals, "", false)
    } else {
        format!("{abs_val:.*}", decimals)
    };

    if is_percent {
        body.push('%');
    }

    if let Some(sym) = currency {
        if body.starts_with('-') {
            body = format!("-{sym}{}", &body[1..]);
        } else {
            body = format!("{sym}{body}");
        }
    }

    if parens_neg {
        format!("({body})")
    } else {
        body
    }
}

pub fn format_general_float(v: f64) -> String {
    if (v.fract()).abs() < 1e-12 && v >= (i64::MIN as f64) && v <= (i64::MAX as f64) {
        format!("{}", v as i64)
    } else {
        format!("{v}")
    }
}

fn format_grouped_number(value: f64, decimals: usize, prefix: &str, parens_neg: bool) -> String {
    let neg = value < 0.0;
    let formatted = format!("{:.*}", decimals, value.abs());
    let (int_part, frac_part) = match formatted.split_once('.') {
        Some((i, f)) => (i, Some(f)),
        None => (formatted.as_str(), None),
    };
    let grouped = insert_thousands_sep(int_part);
    let mut num = match frac_part {
        Some(f) => format!("{prefix}{grouped}.{f}"),
        None => format!("{prefix}{grouped}"),
    };
    if neg {
        if parens_neg {
            num = format!("({num})");
        } else {
            num = format!("-{num}");
        }
    }
    num
}

fn insert_thousands_sep(digits: &str) -> String {
    let len = digits.len();
    if len <= 3 {
        return digits.to_string();
    }
    let mut out = String::with_capacity(len + len / 3);
    for (i, ch) in digits.chars().enumerate() {
        if i > 0 && (len - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

fn pick_format_section(pattern: &str, value: f64) -> &str {
    let sections: Vec<&str> = pattern.split(';').collect();
    if sections.len() >= 2 && value < 0.0 {
        sections[1]
    } else if sections.len() >= 3 && value == 0.0 {
        sections[2]
    } else {
        sections[0]
    }
}

fn strip_format_decorators(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '[' => {
                // Skip [Color], [$¥-804], etc.
                for inner in chars.by_ref() {
                    if inner == ']' {
                        break;
                    }
                }
            }
            '_' | '*' => {
                let _ = chars.next();
            }
            '\\' => {
                if let Some(esc) = chars.next() {
                    out.push(esc);
                }
            }
            _ => out.push(c),
        }
    }
    out
}

fn extract_currency_symbol(s: &str) -> Option<&'static str> {
    if s.contains('¥') || s.contains("￥") || s.contains("[$¥") {
        Some("¥")
    } else if s.contains('$') && !s.contains("[$-") {
        Some("$")
    } else if s.contains('€') {
        Some("€")
    } else if s.contains('£') {
        Some("£")
    } else {
        None
    }
}

fn count_decimal_places(cleaned: &str) -> usize {
    let Some((_, after_dot)) = cleaned.split_once('.') else {
        return 0;
    };
    after_dot
        .chars()
        .take_while(|c| matches!(c, '0' | '#' | '?'))
        .count()
        .min(8)
}

fn format_excel_serial_with_pattern(
    serial: f64,
    format_code: &str,
    num_fmt_id: u32,
    is_date_1904: bool,
) -> String {
    if !serial.is_finite() || serial < 0.0 {
        return format!("{serial}");
    }
    let whole_days = serial.floor() as i64;
    let frac = serial - (whole_days as f64);
    let base_epoch_days = if is_date_1904 {
        EXCEL_1904_EPOCH_DAYS
    } else {
        EXCEL_1900_EPOCH_DAYS
    };
    let epoch_days = whole_days - base_epoch_days;
    let (year, month, day) = civil_from_days(epoch_days);
    let secs = (frac * 86400.0).round() as u32;
    let h = (secs / 3600) % 24;
    let m = (secs % 3600) / 60;
    let s = secs % 60;

    let lower = format_code.to_ascii_lowercase();
    if num_fmt_id == 20 || num_fmt_id == 21 || (lower.contains("hh") && !lower.contains('y')) {
        return if num_fmt_id == 20 {
            format!("{h:02}:{m:02}")
        } else {
            format!("{h:02}:{m:02}:{s:02}")
        };
    }
    if format_code.contains('年') && format_code.contains('月') {
        return format!("{year:04}年{month:02}月{day:02}日");
    }
    if lower.contains("mm/dd/yyyy") {
        return format!("{month:02}/{day:02}/{year:04}");
    }
    if lower.contains("yyyy/m") {
        return format!("{year:04}/{month:02}/{day:02}");
    }
    if secs == 0 {
        format!("{year:04}-{month:02}-{day:02}")
    } else {
        format!("{year:04}-{month:02}-{day:02} {h:02}:{m:02}:{s:02}")
    }
}

/// Pure-Rust Excel serial date conversion (1900 system by default).
pub fn format_excel_serial_date(serial: f64) -> String {
    format_excel_serial_date_with_epoch(serial, false)
}

/// Pure-Rust Excel serial date conversion supporting both 1900 and 1904 date systems.
pub fn format_excel_serial_date_with_epoch(serial: f64, is_date_1904: bool) -> String {
    if !serial.is_finite() || serial < 0.0 {
        return format!("{serial}");
    }
    let whole_days = serial.floor() as i64;
    let frac = serial - (whole_days as f64);

    let base_epoch_days = if is_date_1904 {
        EXCEL_1904_EPOCH_DAYS
    } else {
        EXCEL_1900_EPOCH_DAYS
    };
    let epoch_days = whole_days - base_epoch_days;
    let (year, month, day) = civil_from_days(epoch_days);

    let secs = (frac * 86400.0).round() as u32;
    if secs == 0 {
        format!("{year:04}-{month:02}-{day:02}")
    } else {
        let h = (secs / 3600) % 24;
        let m = (secs % 3600) / 60;
        let s = secs % 60;
        format!("{year:04}-{month:02}-{day:02} {h:02}:{m:02}:{s:02}")
    }
}

/// Howard Hinnant's civil-from-days algorithm (inverse of Euclidean affine calendar).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m as u32, d as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_currency_percent_thousands_and_dates() {
        assert_eq!(
            format_number_with_numfmt(12345.678, "#,##0.00", 164),
            "12,345.68"
        );
        assert_eq!(format_number_with_numfmt(1280.0, "$#,##0", 165), "$1,280");
        assert_eq!(
            format_number_with_numfmt(-42.5, "¥#,##0.00", 166),
            "-¥42.50"
        );
        assert_eq!(format_number_with_numfmt(0.962, "0.0%", 167), "96.2%");
        assert_eq!(format_number_with_numfmt(0.25, "0%", 9), "25%");
        assert_eq!(
            format_number_with_numfmt(45658.0, "yyyy-mm-dd", 14),
            "2025-01-01"
        );
        assert_eq!(format_number_with_numfmt(30.0, "General", 0), "30");
    }

    #[test]
    fn formats_1904_date_system_epochs() {
        assert_eq!(format_excel_serial_date_with_epoch(0.0, true), "1904-01-01");
        assert_eq!(
            format_excel_serial_date_with_epoch(44561.0, true),
            "2026-01-01"
        );
        assert_eq!(
            format_number_with_numfmt_epoch(44561.0, "yyyy-mm-dd", 14, true),
            "2026-01-01"
        );
        assert_eq!(
            format_number_with_numfmt_epoch(44562.0, "mm/dd/yyyy", 14, true),
            "01/02/2026"
        );
    }
}
