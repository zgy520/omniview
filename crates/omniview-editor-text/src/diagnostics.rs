use omniview_core::{
    AppError, EditorConfigKind, EditorDiagnostic, EditorDiagnosticSeverity, EditorFormatJsonResult,
    EditorValidateConfigResult, ErrorCode, MAX_LIGHTWEIGHT_EDIT_BYTES,
};

const MAX_DIAGNOSTICS: usize = 50;

pub fn validate_config(kind: EditorConfigKind, content: &str) -> EditorValidateConfigResult {
    let mut diagnostics = match kind {
        EditorConfigKind::Json => validate_json(content),
        EditorConfigKind::Xml => validate_xml(content),
        EditorConfigKind::Ini => validate_ini(content),
        EditorConfigKind::Toml => validate_toml(content),
        EditorConfigKind::Yaml => validate_yaml(content),
    };
    diagnostics.truncate(MAX_DIAGNOSTICS);
    let valid = !diagnostics
        .iter()
        .any(|d| d.severity == EditorDiagnosticSeverity::Error);
    EditorValidateConfigResult { valid, diagnostics }
}

pub fn format_json(content: &str, minify: bool) -> Result<EditorFormatJsonResult, AppError> {
    check_size(content.len())?;
    // Only checks the syntax. Going through a parsed value would sort keys, drop duplicates
    // and round long numbers, so the text itself is laid out again.
    serde_json::from_str::<serde::de::IgnoredAny>(content).map_err(|err| {
        AppError::new(
            ErrorCode::InternalError,
            serde_json::json!({
                "reason": "invalid_json",
                "line": err.line() as u32,
                "column": err.column() as u32,
                "detail": err.to_string(),
            }),
            true,
        )
    })?;
    Ok(EditorFormatJsonResult {
        formatted: layout_json(content, !minify)?,
    })
}

fn check_size(bytes: usize) -> Result<(), AppError> {
    if bytes as u64 > MAX_LIGHTWEIGHT_EDIT_BYTES {
        return Err(AppError::new(
            ErrorCode::InternalError,
            serde_json::json!({
                "reason": "file_too_large", "size_bytes": bytes, "limit_bytes": MAX_LIGHTWEIGHT_EDIT_BYTES
            }),
            true,
        ));
    }
    Ok(())
}

/// Rewrites the whitespace of valid JSON and copies every token unchanged.
fn layout_json(content: &str, pretty: bool) -> Result<String, AppError> {
    fn new_line(out: &mut String, depth: usize) -> Result<(), AppError> {
        check_size(out.len() + 1 + 2 * depth)?;
        out.push('\n');
        out.extend(std::iter::repeat_n("  ", depth));
        Ok(())
    }
    let mut out = String::with_capacity(content.len());
    let mut depth = 0usize;
    let mut chars = content.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            ' ' | '\t' | '\r' | '\n' => {}
            '"' => {
                out.push(ch);
                while let Some(inner) = chars.next() {
                    out.push(inner);
                    match inner {
                        '\\' => out.extend(chars.next()),
                        '"' => break,
                        _ => {}
                    }
                }
            }
            '{' | '[' => {
                out.push(ch);
                while chars.next_if(|c| c.is_ascii_whitespace()).is_some() {}
                if let Some(close) = chars.next_if(|c| matches!(c, '}' | ']')) {
                    out.push(close);
                } else {
                    depth += 1;
                    if pretty {
                        new_line(&mut out, depth)?;
                    }
                }
            }
            '}' | ']' => {
                depth = depth.saturating_sub(1);
                if pretty {
                    new_line(&mut out, depth)?;
                }
                out.push(ch);
            }
            ',' => {
                out.push(ch);
                if pretty {
                    new_line(&mut out, depth)?;
                }
            }
            ':' => out.push_str(if pretty { ": " } else { ":" }),
            _ => out.push(ch),
        }
    }
    check_size(out.len())?;
    Ok(out)
}

fn push_diag(
    out: &mut Vec<EditorDiagnostic>,
    line: u32,
    column: u32,
    severity: EditorDiagnosticSeverity,
    code: &str,
    message: impl Into<String>,
) {
    if out.len() < MAX_DIAGNOSTICS {
        out.push(EditorDiagnostic {
            line: line.max(1),
            column: column.max(1),
            severity,
            code: code.to_string(),
            message: message.into(),
        });
    }
}

fn validate_json(content: &str) -> Vec<EditorDiagnostic> {
    if content.trim().is_empty() {
        return Vec::new();
    }
    match serde_json::from_str::<serde_json::Value>(content) {
        Ok(_) => Vec::new(),
        Err(err) => vec![EditorDiagnostic {
            line: (err.line() as u32).max(1),
            column: (err.column() as u32).max(1),
            severity: EditorDiagnosticSeverity::Error,
            code: "json_syntax".to_string(),
            message: err.to_string(),
        }],
    }
}

fn validate_xml(content: &str) -> Vec<EditorDiagnostic> {
    if content.trim().is_empty() {
        return Vec::new();
    }
    match roxmltree::Document::parse(content) {
        Ok(_) => Vec::new(),
        Err(err) => {
            let pos = err.pos();
            vec![EditorDiagnostic {
                line: pos.row.max(1),
                column: pos.col.max(1),
                severity: EditorDiagnosticSeverity::Error,
                code: "xml_syntax".to_string(),
                message: err.to_string(),
            }]
        }
    }
}

fn strip_inline_comment<'a>(line: &'a str, comment_chars: &[char]) -> &'a str {
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    for (idx, ch) in line.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if in_double && ch == '\\' {
            escaped = true;
            continue;
        }
        if !in_single && ch == '"' {
            in_double = !in_double;
            continue;
        }
        if !in_double && ch == '\'' {
            in_single = !in_single;
            continue;
        }
        if !in_single && !in_double && comment_chars.contains(&ch) {
            let at_start_or_ws = idx == 0
                || line[..idx]
                    .chars()
                    .next_back()
                    .is_some_and(|prev| prev.is_whitespace());
            if ch != '#' || at_start_or_ws {
                return &line[..idx];
            }
        }
    }
    line
}

fn has_unclosed_quote(line: &str) -> Option<(char, u32)> {
    let mut quote: Option<(char, u32)> = None;
    let mut escaped = false;
    for (col_idx, ch) in line.chars().enumerate() {
        if escaped {
            escaped = false;
            continue;
        }
        if let Some((q, _)) = quote {
            if q == '"' && ch == '\\' {
                escaped = true;
                continue;
            }
            if ch == q {
                quote = None;
            }
        } else if ch == '"' || ch == '\'' {
            quote = Some((ch, (col_idx + 1) as u32));
        }
    }
    quote
}

fn validate_ini(content: &str) -> Vec<EditorDiagnostic> {
    let mut diags = Vec::new();
    for (idx, raw) in content.lines().enumerate() {
        let line_no = (idx + 1) as u32;
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with(';') {
            continue;
        }
        let body = strip_inline_comment(raw, &['#', ';']).trim();
        if body.starts_with('[') {
            if !body.ends_with(']') || body.len() <= 2 {
                push_diag(
                    &mut diags,
                    line_no,
                    1,
                    EditorDiagnosticSeverity::Error,
                    "ini_section",
                    "unclosed or empty section header",
                );
            }
            continue;
        }
        if !body.contains('=') {
            push_diag(
                &mut diags,
                line_no,
                1,
                EditorDiagnosticSeverity::Error,
                "ini_kv",
                "expected key = value",
            );
            continue;
        }
        if let Some((_, col)) = has_unclosed_quote(body) {
            push_diag(
                &mut diags,
                line_no,
                col,
                EditorDiagnosticSeverity::Warning,
                "ini_quote",
                "unclosed quote",
            );
        }
    }
    diags
}

fn validate_toml(content: &str) -> Vec<EditorDiagnostic> {
    let mut diags = Vec::new();
    let mut bracket_depth: i32 = 0;
    let mut brace_depth: i32 = 0;
    let mut in_multiline: Option<&str> = None;

    for (idx, raw) in content.lines().enumerate() {
        let line_no = (idx + 1) as u32;
        if let Some(delim) = in_multiline {
            if raw.contains(delim) {
                in_multiline = None;
            }
            continue;
        }
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let body = strip_inline_comment(raw, &['#']).trim();
        if body.contains("\"\"\"") && body.matches("\"\"\"").count() % 2 == 1 {
            in_multiline = Some("\"\"\"");
            continue;
        }
        if body.contains("'''") && body.matches("'''").count() % 2 == 1 {
            in_multiline = Some("'''");
            continue;
        }
        if bracket_depth == 0 && brace_depth == 0 {
            if body.starts_with('[') {
                let is_array_table =
                    body.starts_with("[[") && body.ends_with("]]") && body.len() > 4;
                let is_table = body.starts_with('[') && body.ends_with(']') && body.len() > 2;
                if !is_array_table && !is_table {
                    push_diag(
                        &mut diags,
                        line_no,
                        1,
                        EditorDiagnosticSeverity::Error,
                        "toml_table",
                        "unclosed or empty table header",
                    );
                }
                continue;
            }
            if !body.contains('=') {
                push_diag(
                    &mut diags,
                    line_no,
                    1,
                    EditorDiagnosticSeverity::Error,
                    "toml_kv",
                    "expected key = value",
                );
                continue;
            }
        }
        if let Some((_, col)) = has_unclosed_quote(body) {
            push_diag(
                &mut diags,
                line_no,
                col,
                EditorDiagnosticSeverity::Error,
                "toml_quote",
                "unclosed string literal",
            );
        }
        let mut in_s = false;
        let mut in_d = false;
        let mut esc = false;
        for (col_idx, ch) in body.chars().enumerate() {
            if esc {
                esc = false;
                continue;
            }
            if in_d && ch == '\\' {
                esc = true;
                continue;
            }
            if !in_s && ch == '"' {
                in_d = !in_d;
                continue;
            }
            if !in_d && ch == '\'' {
                in_s = !in_s;
                continue;
            }
            if in_s || in_d {
                continue;
            }
            match ch {
                '[' => bracket_depth += 1,
                ']' => {
                    bracket_depth -= 1;
                    if bracket_depth < 0 {
                        bracket_depth = 0;
                        push_diag(
                            &mut diags,
                            line_no,
                            (col_idx + 1) as u32,
                            EditorDiagnosticSeverity::Error,
                            "toml_bracket",
                            "unmatched ']'",
                        );
                    }
                }
                '{' => brace_depth += 1,
                '}' => {
                    brace_depth -= 1;
                    if brace_depth < 0 {
                        brace_depth = 0;
                        push_diag(
                            &mut diags,
                            line_no,
                            (col_idx + 1) as u32,
                            EditorDiagnosticSeverity::Error,
                            "toml_brace",
                            "unmatched '}'",
                        );
                    }
                }
                _ => {}
            }
        }
    }

    let last_line = content.lines().count().max(1) as u32;
    if in_multiline.is_some() {
        push_diag(
            &mut diags,
            last_line,
            1,
            EditorDiagnosticSeverity::Error,
            "toml_multiline",
            "unclosed multiline string",
        );
    }
    if bracket_depth > 0 {
        push_diag(
            &mut diags,
            last_line,
            1,
            EditorDiagnosticSeverity::Error,
            "toml_bracket",
            "unclosed '['",
        );
    }
    if brace_depth > 0 {
        push_diag(
            &mut diags,
            last_line,
            1,
            EditorDiagnosticSeverity::Error,
            "toml_brace",
            "unclosed '{'",
        );
    }
    diags
}

fn validate_yaml(content: &str) -> Vec<EditorDiagnostic> {
    let mut diags = Vec::new();
    let mut in_block_scalar_indent: Option<usize> = None;
    let mut flow_brackets = 0i32;
    let mut flow_braces = 0i32;

    for (idx, raw) in content.lines().enumerate() {
        let line_no = (idx + 1) as u32;
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed == "---" || trimmed == "..." {
            continue;
        }
        let leading_ws = raw.len() - raw.trim_start_matches([' ', '\t']).len();
        if raw[..leading_ws].contains('\t') {
            push_diag(
                &mut diags,
                line_no,
                (raw.find('\t').unwrap_or(0) + 1) as u32,
                EditorDiagnosticSeverity::Error,
                "yaml_tab_indent",
                "tabs are not allowed for YAML indentation",
            );
            continue;
        }
        if let Some(base_indent) = in_block_scalar_indent {
            if leading_ws > base_indent {
                continue;
            }
            in_block_scalar_indent = None;
        }
        let body = strip_inline_comment(raw, &['#']).trim();
        if body.ends_with('|')
            || body.ends_with('>')
            || body.ends_with("|-")
            || body.ends_with(">-")
        {
            in_block_scalar_indent = Some(leading_ws);
        }
        if let Some((_, col)) = has_unclosed_quote(body) {
            push_diag(
                &mut diags,
                line_no,
                (leading_ws as u32) + col,
                EditorDiagnosticSeverity::Error,
                "yaml_quote",
                "unclosed quote in YAML value",
            );
        }
        if body.starts_with('-') && body.len() > 1 {
            let after_dash = &body[1..];
            if !after_dash.starts_with(' ') && !after_dash.starts_with('\t') {
                push_diag(
                    &mut diags,
                    line_no,
                    (leading_ws + 2) as u32,
                    EditorDiagnosticSeverity::Warning,
                    "yaml_seq_space",
                    "expected space after '-'",
                );
            }
        }
        let mut in_s = false;
        let mut in_d = false;
        for ch in body.chars() {
            if !in_s && ch == '"' {
                in_d = !in_d;
            } else if !in_d && ch == '\'' {
                in_s = !in_s;
            } else if !in_s && !in_d {
                match ch {
                    '[' => flow_brackets += 1,
                    ']' => flow_brackets -= 1,
                    '{' => flow_braces += 1,
                    '}' => flow_braces -= 1,
                    _ => {}
                }
            }
        }
        if flow_brackets < 0 || flow_braces < 0 {
            push_diag(
                &mut diags,
                line_no,
                (leading_ws + 1) as u32,
                EditorDiagnosticSeverity::Error,
                "yaml_flow_balance",
                "unbalanced inline flow brackets or braces",
            );
            flow_brackets = flow_brackets.max(0);
            flow_braces = flow_braces.max(0);
        }
    }
    if flow_brackets != 0 || flow_braces != 0 {
        let last_line = content.lines().count().max(1) as u32;
        push_diag(
            &mut diags,
            last_line,
            1,
            EditorDiagnosticSeverity::Error,
            "yaml_flow_balance",
            "unclosed inline flow bracket or brace",
        );
    }
    diags
}
