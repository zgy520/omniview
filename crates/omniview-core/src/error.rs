use serde::{Deserialize, Serialize};
use serde_json::json;
use std::fmt;

/// Machine-readable error codes mapped to i18n keys (`errors.{CODE}`) on the UI shell.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    FileNotFound,
    PermissionDenied,
    InvalidResourceUri,
    UnsupportedUriScheme,
    UnsupportedFormat,
    CorruptedDocument,
    EncodingDetectionFailed,
    PluginNotInstalled,
    PluginVerificationFailed,
    EntitlementRequired,
    InternalError,
}

/// Structured error envelope exposed across engine boundaries; never exposes raw panics.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct AppError {
    pub code: ErrorCode,
    pub params: serde_json::Value,
    pub recoverable: bool,
}

impl AppError {
    pub fn new(code: ErrorCode, params: serde_json::Value, recoverable: bool) -> Self {
        Self {
            code,
            params: sanitize_params(params),
            recoverable,
        }
    }

    /// Re-sanitizes an error that arrived via deserialization (e.g. from a plugin
    /// worker), where the constructor never ran.
    pub fn sanitized(mut self) -> Self {
        self.params = sanitize_params(self.params);
        self
    }

    pub fn file_not_found(uri: &str) -> Self {
        Self::new(
            ErrorCode::FileNotFound,
            json!({ "uri": display_name_for_uri(uri) }),
            true,
        )
    }

    pub fn permission_denied(uri: &str) -> Self {
        Self::new(
            ErrorCode::PermissionDenied,
            json!({ "uri": display_name_for_uri(uri) }),
            true,
        )
    }

    pub fn invalid_uri(uri: &str) -> Self {
        Self::new(
            ErrorCode::InvalidResourceUri,
            json!({ "uri": display_name_for_uri(uri) }),
            true,
        )
    }

    pub fn unsupported_scheme(scheme: &str) -> Self {
        Self::new(
            ErrorCode::UnsupportedUriScheme,
            json!({ "scheme": scheme }),
            true,
        )
    }

    pub fn unsupported_format() -> Self {
        Self::new(ErrorCode::UnsupportedFormat, json!({}), true)
    }

    pub fn unsupported_action(viewer_kind: &str, action: &str) -> Self {
        Self::new(
            ErrorCode::UnsupportedFormat,
            json!({ "viewer_kind": viewer_kind, "action": action }),
            true,
        )
    }

    pub fn corrupted_document(detail: impl Into<String>) -> Self {
        Self::new(
            ErrorCode::CorruptedDocument,
            json!({ "detail": detail.into() }),
            true,
        )
    }

    pub fn plugin_not_installed(plugin_id: &str) -> Self {
        Self::new(
            ErrorCode::PluginNotInstalled,
            json!({ "plugin_id": plugin_id }),
            true,
        )
    }

    pub fn plugin_verification_failed(plugin_id: &str) -> Self {
        Self::new(
            ErrorCode::PluginVerificationFailed,
            json!({ "plugin_id": plugin_id }),
            true,
        )
    }

    pub fn plugin_crashed(plugin_id: &str, detail: impl Into<String>) -> Self {
        Self::new(
            ErrorCode::InternalError,
            json!({
                "plugin_id": plugin_id,
                "reason": "plugin_worker_crashed",
                "detail": detail.into(),
            }),
            true,
        )
    }

    pub fn entitlement_required() -> Self {
        Self::new(ErrorCode::EntitlementRequired, json!({}), true)
    }

    pub fn internal(detail: impl Into<String>) -> Self {
        Self::new(
            ErrorCode::InternalError,
            json!({ "detail": detail.into() }),
            false,
        )
    }

    /// Structured failure for resource-status observation (`params.reason`, never raw OS text).
    pub fn resource_status_error(reason: &'static str, recoverable: bool) -> Self {
        Self::new(
            ErrorCode::InternalError,
            json!({ "reason": reason }),
            recoverable,
        )
    }

    pub fn write_conflict(uri: &str) -> Self {
        Self::new(
            ErrorCode::InternalError,
            json!({ "reason": "write_conflict", "uri": display_name_for_uri(uri) }),
            true,
        )
    }

    pub fn already_exists(uri: &str) -> Self {
        Self::new(
            ErrorCode::InternalError,
            json!({ "reason": "already_exists", "uri": display_name_for_uri(uri) }),
            true,
        )
    }

    pub fn sharing_violation(uri: &str) -> Self {
        Self::new(
            ErrorCode::PermissionDenied,
            json!({ "reason": "sharing_violation", "uri": display_name_for_uri(uri) }),
            true,
        )
    }

    pub fn invalid_name(name: &str) -> Self {
        Self::new(
            ErrorCode::InvalidResourceUri,
            json!({ "reason": "invalid_name", "name": display_name_for_uri(name) }),
            true,
        )
    }

    pub fn cycle_detected(uri: &str) -> Self {
        Self::new(
            ErrorCode::InvalidResourceUri,
            json!({ "reason": "cycle_detected", "uri": display_name_for_uri(uri) }),
            true,
        )
    }

    pub fn operation_cancelled() -> Self {
        Self::new(
            ErrorCode::InternalError,
            json!({ "reason": "cancelled" }),
            true,
        )
    }

    pub fn unsupported_operation(op: &str) -> Self {
        Self::new(
            ErrorCode::UnsupportedFormat,
            json!({ "reason": "unsupported_operation", "op": op }),
            true,
        )
    }

    pub fn cross_volume_link_unsupported(uri: &str) -> Self {
        Self::new(
            ErrorCode::UnsupportedFormat,
            json!({ "reason": "cross_volume_link_unsupported", "uri": display_name_for_uri(uri) }),
            true,
        )
    }

    pub fn cross_volume_contains_links(uri: &str, skipped_links: usize) -> Self {
        Self::new(
            ErrorCode::UnsupportedFormat,
            json!({
                "reason": "cross_volume_contains_links",
                "uri": display_name_for_uri(uri),
                "skipped_links": skipped_links,
            }),
            true,
        )
    }
}

const MAX_DETAIL_CHARS: usize = 160;
const MAX_PARAM_STRING_CHARS: usize = 128;

/// Strips anything that must never reach the UI, logs, or screenshots from error
/// params: full URIs/paths become a bare display name, free-form `detail` text
/// that looks like a path, URL, or credential is replaced by a generic reason,
/// and every string is length-capped. Machine-readable short reasons survive.
fn sanitize_param_value(key: &str, value: serde_json::Value) -> serde_json::Value {
    match (key, value) {
        ("uri" | "path" | "local_uri", serde_json::Value::String(v)) => {
            serde_json::Value::String(display_name_for_uri(&v))
        }
        ("detail", serde_json::Value::String(v)) => serde_json::Value::String(sanitize_detail(&v)),
        (_, serde_json::Value::String(v)) => {
            serde_json::Value::String(truncate_chars(&v, MAX_PARAM_STRING_CHARS))
        }
        (_, serde_json::Value::Object(obj)) => {
            let mut out = serde_json::Map::new();
            for (k, v) in obj {
                let sanitized = sanitize_param_value(&k, v);
                out.insert(k, sanitized);
            }
            serde_json::Value::Object(out)
        }
        (_, serde_json::Value::Array(arr)) => serde_json::Value::Array(
            arr.into_iter()
                .map(|v| sanitize_param_value("", v))
                .collect(),
        ),
        (_, other) => other,
    }
}

fn sanitize_params(params: serde_json::Value) -> serde_json::Value {
    let serde_json::Value::Object(map) = params else {
        return json!({});
    };
    let mut out = serde_json::Map::new();
    for (key, value) in map {
        let sanitized = sanitize_param_value(key.as_str(), value);
        out.insert(key, sanitized);
    }
    serde_json::Value::Object(out)
}

/// Last path segment of a URI/path, percent-decoded best-effort, length-capped.
/// Never returns directory components.
pub fn display_name_for_uri(raw: &str) -> String {
    let without_query = raw.split(['?', '#']).next().unwrap_or(raw);
    let leaf = without_query
        .trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("");
    let decoded = percent_decode_lossy(leaf);
    let cleaned: String = decoded.chars().filter(|c| !c.is_control()).collect();
    if cleaned.is_empty() {
        return "resource".to_string();
    }
    truncate_chars(&cleaned, 80)
}

fn percent_decode_lossy(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
            if let Ok(byte) = u8::from_str_radix(hex, 16) {
                out.push(byte);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Keeps short, plain diagnostic phrases; replaces anything path/URL/token-like.
pub fn sanitize_detail(detail: &str) -> String {
    let trimmed = detail.trim();
    let lower = trimmed.to_ascii_lowercase();
    let suspicious = trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("://")
        || lower.contains("token")
        || lower.contains("password")
        || lower.contains("secret")
        || lower.contains("api_key")
        || lower.contains("apikey")
        || lower.contains("authorization")
        || lower.contains("bearer ")
        || trimmed.chars().any(|c| c.is_control())
        || has_long_hex_run(trimmed);
    if suspicious || trimmed.is_empty() {
        // Preserve a leading machine-readable reason code (`invalid_anchor: ...`,
        // `INVALID_REGEX:...`) when it is a bare snake_case token; drop the rest.
        if let Some((head, _)) = trimmed.split_once([':', ' ']) {
            if head.contains('_')
                && head.len() <= 48
                && head
                    .bytes()
                    .all(|b| b.is_ascii_alphabetic() || b.is_ascii_digit() || b == b'_')
            {
                return head.to_string();
            }
        }
        return "internal".to_string();
    }
    truncate_chars(trimmed, MAX_DETAIL_CHARS)
}

fn has_long_hex_run(text: &str) -> bool {
    let mut run = 0usize;
    for b in text.bytes() {
        if b.is_ascii_hexdigit() {
            run += 1;
            if run >= 32 {
                return true;
            }
        } else {
            run = 0;
        }
    }
    false
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    text.chars().take(max_chars).collect()
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?} ({})", self.code, self.params)
    }
}

impl std::error::Error for AppError {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uri_params_never_carry_directory_components() {
        let err = AppError::file_not_found("file:///D:/Users/alice/secret/report.pdf");
        assert_eq!(err.params["uri"], json!("report.pdf"));
        let err = AppError::invalid_uri("file:///home/alice/%E4%B8%AD%E6%96%87.txt");
        assert_eq!(err.params["uri"], json!("中文.txt"));
    }

    #[test]
    fn detail_with_paths_or_tokens_is_replaced() {
        let err = AppError::internal("open C:\\Users\\alice\\secret.db failed");
        assert_eq!(err.params["detail"], json!("internal"));
        let err = AppError::internal("auth failed token=abc123");
        assert_eq!(err.params["detail"], json!("internal"));
        let err = AppError::internal("invalid_anchor: file:///etc/passwd");
        assert_eq!(err.params["detail"], json!("invalid_anchor"));
        // Uppercase machine codes survive too; the regex parser text does not.
        let err = AppError::internal("INVALID_REGEX:regex parse error:\n    [\n    ^");
        assert_eq!(err.params["detail"], json!("INVALID_REGEX"));
        // Short plain diagnostics survive for supportability.
        let err = AppError::internal("worker request timed out after 30000ms");
        assert_eq!(
            err.params["detail"],
            json!("worker request timed out after 30000ms")
        );
        // Deserialized (plugin-supplied) errors are re-sanitized on demand.
        let raw: AppError = serde_json::from_value(json!({
            "code": "INTERNAL_ERROR",
            "params": {"detail": "/home/alice/.ssh/id_rsa", "uri": "file:///home/alice/x.txt"},
            "recoverable": true
        }))
        .expect("deserialize");
        let clean = raw.sanitized();
        assert_eq!(clean.params["detail"], json!("internal"));
        assert_eq!(clean.params["uri"], json!("x.txt"));
    }
}
