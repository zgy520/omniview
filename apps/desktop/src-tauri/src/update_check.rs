//! Lightweight GitHub Releases update checker for the desktop shell.
//!
//! Queries the hardcoded public GitHub Releases API endpoint (`releases/latest`)
//! over HTTPS using OS WinHTTP on Windows so zero extra HTTP/TLS crates enter
//! the release binary. Carries no device identifiers, cookies, or credentials,
//! enforces bounded response size and total deadline, and validates the
//! returned release URL against the repository prefix.

use omniview_core::AppError;
use serde::Serialize;
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::Duration;
use tauri::Url;

#[cfg(target_os = "windows")]
const GITHUB_API_HOST: &str = "api.github.com";
#[cfg(target_os = "windows")]
const GITHUB_RELEASES_API_PATH: &str = "/repos/zgy520/omniview/releases/latest";
const GITHUB_RELEASES_FALLBACK_URL: &str = "https://github.com/zgy520/omniview/releases/latest";
const GITHUB_RELEASES_ALLOWED_PREFIX: &str = "https://github.com/zgy520/omniview/releases/";
#[cfg(target_os = "windows")]
const MAX_RESPONSE_BYTES: usize = 256 * 1024;
#[cfg(target_os = "windows")]
const TOTAL_DEADLINE: Duration = Duration::from_secs(8);
const MAX_NOTES_EXCERPT_CHARS: usize = 600;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub(crate) enum UpdateCheckStatus {
    UpdateAvailable,
    UpToDate,
    #[cfg_attr(
        all(target_os = "windows", not(feature = "ipc-contract")),
        allow(dead_code)
    )]
    Unsupported,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub(crate) struct UpdateCheckResult {
    pub status: UpdateCheckStatus,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub release_url: Option<String>,
    pub published_at: Option<String>,
    pub notes_excerpt: Option<String>,
}

/// Parses a strict `major.minor.patch` SemVer string with optional single leading
/// `v`/`V`, optional `-prerelease`, and optional `+build` metadata.
/// Returns `(major, minor, patch, is_prerelease)`.
pub(crate) fn parse_semver(raw: &str) -> Option<(u64, u64, u64, bool)> {
    let trimmed = raw.trim();
    let without_v = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let without_build = without_v.split('+').next()?;
    let (core, is_prerelease) = match without_build.split_once('-') {
        Some((core, pre)) => {
            if pre.is_empty() {
                return None;
            }
            (core, true)
        }
        None => (without_build, false),
    };
    let mut parts = core.split('.');
    let major = parse_numeric_segment(parts.next()?)?;
    let minor = parse_numeric_segment(parts.next()?)?;
    let patch = parse_numeric_segment(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch, is_prerelease))
}

fn parse_numeric_segment(segment: &str) -> Option<u64> {
    if segment.is_empty() || !segment.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    segment.parse::<u64>().ok()
}

/// Returns `true` only when `remote` is a valid stable release strictly newer
/// than `current`. Prerelease remotes never trigger update prompts.
pub(crate) fn is_newer_version(current: &str, remote: &str) -> bool {
    let (Some(cur), Some(rem)) = (parse_semver(current), parse_semver(remote)) else {
        return false;
    };
    if rem.3 {
        return false;
    }
    let cur_tuple = (cur.0, cur.1, cur.2);
    let rem_tuple = (rem.0, rem.1, rem.2);
    rem_tuple > cur_tuple || (rem_tuple == cur_tuple && cur.3)
}

/// Normalizes a release tag to bare `major.minor.patch...` (without leading `v`/`V`).
fn normalize_version_label(raw: &str) -> String {
    let trimmed = raw.trim();
    trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed)
        .to_string()
}

/// Ensures the returned download link stays on the official repository releases prefix.
pub(crate) fn sanitize_release_url(raw: Option<&str>) -> String {
    let Some(candidate) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return GITHUB_RELEASES_FALLBACK_URL.to_string();
    };
    let Ok(parsed) = Url::parse(candidate) else {
        return GITHUB_RELEASES_FALLBACK_URL.to_string();
    };
    if parsed.scheme() != "https"
        || parsed.host_str() != Some("github.com")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.port().is_some()
    {
        return GITHUB_RELEASES_FALLBACK_URL.to_string();
    }
    let canonical = parsed.as_str();
    if canonical.starts_with(GITHUB_RELEASES_ALLOWED_PREFIX) {
        canonical.to_string()
    } else {
        GITHUB_RELEASES_FALLBACK_URL.to_string()
    }
}

/// Cleans release notes for plain-text display and truncates safely at a UTF-8 char boundary.
pub(crate) fn sanitize_notes_excerpt(raw: Option<&str>) -> Option<String> {
    let text = raw?;
    let mut cleaned = String::with_capacity(text.len().min(MAX_NOTES_EXCERPT_CHARS * 2));
    let mut consecutive_newlines = 0usize;
    for ch in text.chars() {
        if ch == '\r' {
            continue;
        }
        if ch == '\n' {
            consecutive_newlines += 1;
            if consecutive_newlines <= 2 {
                cleaned.push('\n');
            }
            continue;
        }
        if ch == '\t' || !ch.is_control() {
            consecutive_newlines = 0;
            cleaned.push(ch);
        }
    }
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut chars = trimmed.chars();
    let mut out = String::with_capacity(trimmed.len().min(MAX_NOTES_EXCERPT_CHARS * 4));
    for _ in 0..MAX_NOTES_EXCERPT_CHARS {
        if let Some(ch) = chars.next() {
            out.push(ch);
        } else {
            return Some(out);
        }
    }
    if chars.next().is_some() {
        out.push('…');
    }
    Some(out)
}

/// Parses a GitHub `releases/latest` JSON body and compares it against `current_version`.
pub(crate) fn evaluate_github_release_json(
    current_version: &str,
    body: &[u8],
) -> Result<UpdateCheckResult, AppError> {
    let value: serde_json::Value = serde_json::from_slice(body)
        .map_err(|_| AppError::internal("update_check_invalid_response"))?;
    let Some(obj) = value.as_object() else {
        return Err(AppError::internal("update_check_invalid_response"));
    };

    let is_draft = obj
        .get("draft")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let is_prerelease = obj
        .get("prerelease")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    if is_draft || is_prerelease {
        return Ok(UpdateCheckResult {
            status: UpdateCheckStatus::UpToDate,
            current_version: current_version.to_string(),
            latest_version: None,
            release_url: None,
            published_at: None,
            notes_excerpt: None,
        });
    }

    let Some(tag_name) = obj
        .get("tag_name")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Err(AppError::internal("update_check_invalid_response"));
    };

    if parse_semver(tag_name).is_none() {
        return Err(AppError::internal("update_check_invalid_response"));
    }

    let latest_version = normalize_version_label(tag_name);
    let release_url = sanitize_release_url(obj.get("html_url").and_then(serde_json::Value::as_str));
    let published_at = obj
        .get("published_at")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let notes_excerpt = sanitize_notes_excerpt(obj.get("body").and_then(serde_json::Value::as_str));

    let status = if is_newer_version(current_version, tag_name) {
        UpdateCheckStatus::UpdateAvailable
    } else {
        UpdateCheckStatus::UpToDate
    };

    Ok(UpdateCheckResult {
        status,
        current_version: current_version.to_string(),
        latest_version: Some(latest_version),
        release_url: Some(release_url),
        published_at,
        notes_excerpt,
    })
}

struct SingleFlightState {
    in_flight: bool,
    last_result: Option<Result<UpdateCheckResult, AppError>>,
    generation: u64,
}

struct SingleFlight {
    state: Mutex<SingleFlightState>,
    cond: Condvar,
}

impl SingleFlight {
    fn new() -> Self {
        Self {
            state: Mutex::new(SingleFlightState {
                in_flight: false,
                last_result: None,
                generation: 0,
            }),
            cond: Condvar::new(),
        }
    }

    fn run<F>(&self, task: F) -> Result<UpdateCheckResult, AppError>
    where
        F: FnOnce() -> Result<UpdateCheckResult, AppError>,
    {
        let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if guard.in_flight {
            let target_gen = guard.generation;
            while guard.in_flight && guard.generation == target_gen {
                guard = self.cond.wait(guard).unwrap_or_else(|p| p.into_inner());
            }
            return guard
                .last_result
                .clone()
                .unwrap_or_else(|| Err(AppError::internal("update_check_aborted")));
        }
        guard.in_flight = true;
        guard.last_result = None;
        let run_gen = guard.generation;
        drop(guard);

        struct ResetGuard<'a> {
            flight: &'a SingleFlight,
            run_gen: u64,
            finished: bool,
        }
        impl Drop for ResetGuard<'_> {
            fn drop(&mut self) {
                if !self.finished {
                    let mut guard = self.flight.state.lock().unwrap_or_else(|p| p.into_inner());
                    if guard.generation == self.run_gen {
                        guard.in_flight = false;
                        guard.last_result = Some(Err(AppError::internal("update_check_aborted")));
                        guard.generation = guard.generation.wrapping_add(1);
                        self.flight.cond.notify_all();
                    }
                }
            }
        }

        let mut reset = ResetGuard {
            flight: self,
            run_gen,
            finished: false,
        };
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(task))
            .unwrap_or_else(|_| Err(AppError::internal("update_check_aborted")));

        let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        guard.in_flight = false;
        guard.last_result = Some(result.clone());
        guard.generation = guard.generation.wrapping_add(1);
        reset.finished = true;
        self.cond.notify_all();
        result
    }
}

fn update_check_flight() -> &'static SingleFlight {
    static FLIGHT: OnceLock<SingleFlight> = OnceLock::new();
    FLIGHT.get_or_init(SingleFlight::new)
}

/// Checks GitHub Releases (`releases/latest`) once across concurrent callers.
pub(crate) fn check_latest_release() -> Result<UpdateCheckResult, AppError> {
    update_check_flight().run(check_latest_release_uncached)
}

fn check_latest_release_uncached() -> Result<UpdateCheckResult, AppError> {
    let current_version = env!("CARGO_PKG_VERSION");

    #[cfg(target_os = "windows")]
    {
        let body = winhttp::fetch_github_latest_release()?;
        evaluate_github_release_json(current_version, &body)
    }

    #[cfg(not(target_os = "windows"))]
    {
        Ok(UpdateCheckResult {
            status: UpdateCheckStatus::Unsupported,
            current_version: current_version.to_string(),
            latest_version: None,
            release_url: None,
            published_at: None,
            notes_excerpt: None,
        })
    }
}

#[cfg(target_os = "windows")]
mod winhttp {
    use super::{GITHUB_API_HOST, GITHUB_RELEASES_API_PATH, MAX_RESPONSE_BYTES, TOTAL_DEADLINE};
    use omniview_core::AppError;
    use std::ffi::c_void;
    use std::iter::once;
    use std::ptr;
    use std::time::Instant;

    #[allow(clippy::upper_case_acronyms)]
    type HINTERNET = *mut c_void;

    const WINHTTP_ACCESS_TYPE_DEFAULT_PROXY: u32 = 0;
    const WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY: u32 = 4;
    const WINHTTP_FLAG_SECURE: u32 = 0x0080_0000;
    const WINHTTP_OPTION_DISABLE_FEATURE: u32 = 63;
    const WINHTTP_DISABLE_COOKIES: u32 = 0x0000_0001;
    const WINHTTP_DISABLE_REDIRECTS: u32 = 0x0000_0002;
    const WINHTTP_DISABLE_AUTHENTICATION: u32 = 0x0000_0004;
    const WINHTTP_QUERY_STATUS_CODE: u32 = 19;
    const WINHTTP_QUERY_CONTENT_LENGTH: u32 = 5;
    const WINHTTP_QUERY_FLAG_NUMBER: u32 = 0x2000_0000;
    const MAX_STAGE_TIMEOUT_MS: i32 = 8_000;

    #[link(name = "winhttp")]
    extern "system" {
        fn WinHttpOpen(
            psz_agent_w: *const u16,
            dw_access_type: u32,
            psz_proxy_w: *const u16,
            psz_proxy_bypass_w: *const u16,
            dw_flags: u32,
        ) -> HINTERNET;
        fn WinHttpSetTimeouts(
            h_internet: HINTERNET,
            n_resolve_timeout: i32,
            n_connect_timeout: i32,
            n_send_timeout: i32,
            n_receive_timeout: i32,
        ) -> i32;
        fn WinHttpConnect(
            h_session: HINTERNET,
            pswz_server_name: *const u16,
            n_server_port: u16,
            dw_reserved: u32,
        ) -> HINTERNET;
        fn WinHttpOpenRequest(
            h_connect: HINTERNET,
            pwsz_verb: *const u16,
            pwsz_object_name: *const u16,
            pwsz_version: *const u16,
            pwsz_referrer: *const u16,
            ppwsz_accept_types: *const *const u16,
            dw_flags: u32,
        ) -> HINTERNET;
        fn WinHttpSetOption(
            h_internet: HINTERNET,
            dw_option: u32,
            lp_buffer: *mut c_void,
            dw_buffer_length: u32,
        ) -> i32;
        fn WinHttpSendRequest(
            h_request: HINTERNET,
            lpsz_headers: *const u16,
            dw_headers_length: u32,
            lp_optional: *mut c_void,
            dw_optional_length: u32,
            dw_total_length: u32,
            dw_context: usize,
        ) -> i32;
        fn WinHttpReceiveResponse(h_request: HINTERNET, lp_reserved: *mut c_void) -> i32;
        fn WinHttpQueryHeaders(
            h_request: HINTERNET,
            dw_info_level: u32,
            pwsz_name: *const u16,
            lp_buffer: *mut c_void,
            lpdw_buffer_length: *mut u32,
            lpdw_index: *mut u32,
        ) -> i32;
        fn WinHttpQueryDataAvailable(
            h_request: HINTERNET,
            lpdw_number_of_bytes_available: *mut u32,
        ) -> i32;
        fn WinHttpReadData(
            h_request: HINTERNET,
            lp_buffer: *mut c_void,
            dw_number_of_bytes_to_read: u32,
            lpdw_number_of_bytes_read: *mut u32,
        ) -> i32;
        fn WinHttpCloseHandle(h_internet: HINTERNET) -> i32;
    }

    struct WinHttpHandle(HINTERNET);

    impl Drop for WinHttpHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = WinHttpCloseHandle(self.0);
                }
            }
        }
    }

    fn to_wide_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(once(0)).collect()
    }

    /// Milliseconds remaining until `deadline`, clamped to `[1, MAX_STAGE_TIMEOUT_MS]`
    /// because WinHTTP interprets `0` or `-1` as infinite timeout.
    fn stage_timeout_ms(deadline: Instant) -> Result<i32, AppError> {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .ok_or_else(|| AppError::internal("update_check_timeout"))?;
        let ms = remaining.as_millis().clamp(1, MAX_STAGE_TIMEOUT_MS as u128);
        Ok(ms as i32)
    }

    fn refresh_timeouts(handle: HINTERNET, deadline: Instant) -> Result<(), AppError> {
        let timeout = stage_timeout_ms(deadline)?;
        unsafe {
            let _ = WinHttpSetTimeouts(handle, timeout, timeout, timeout, timeout);
        }
        Ok(())
    }

    fn query_header_u32(request: HINTERNET, level: u32) -> Option<u32> {
        let mut value: u32 = 0;
        let mut len: u32 = std::mem::size_of::<u32>() as u32;
        let ok = unsafe {
            WinHttpQueryHeaders(
                request,
                level | WINHTTP_QUERY_FLAG_NUMBER,
                ptr::null(),
                (&mut value as *mut u32).cast::<c_void>(),
                &mut len,
                ptr::null_mut(),
            )
        };
        if ok != 0 {
            Some(value)
        } else {
            None
        }
    }

    pub(super) fn fetch_github_latest_release() -> Result<Vec<u8>, AppError> {
        let deadline = Instant::now() + TOTAL_DEADLINE;
        // GitHub REST API requires a User-Agent header; keep it minimal with no PII/device ID.
        let agent_w = to_wide_null("OmniView-UpdateCheck");
        let mut session = WinHttpHandle(unsafe {
            WinHttpOpen(
                agent_w.as_ptr(),
                WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                ptr::null(),
                ptr::null(),
                0,
            )
        });
        if session.0.is_null() {
            session = WinHttpHandle(unsafe {
                WinHttpOpen(
                    agent_w.as_ptr(),
                    WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                    ptr::null(),
                    ptr::null(),
                    0,
                )
            });
        }
        if session.0.is_null() {
            return Err(AppError::internal("update_check_network_init_failed"));
        }
        refresh_timeouts(session.0, deadline)?;

        let host_w = to_wide_null(GITHUB_API_HOST);
        let connect = WinHttpHandle(unsafe { WinHttpConnect(session.0, host_w.as_ptr(), 443, 0) });
        if connect.0.is_null() {
            return Err(AppError::internal("update_check_connect_failed"));
        }

        let verb_w = to_wide_null("GET");
        let path_w = to_wide_null(GITHUB_RELEASES_API_PATH);
        let request = WinHttpHandle(unsafe {
            WinHttpOpenRequest(
                connect.0,
                verb_w.as_ptr(),
                path_w.as_ptr(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                WINHTTP_FLAG_SECURE,
            )
        });
        if request.0.is_null() {
            return Err(AppError::internal("update_check_request_failed"));
        }

        let mut disable_flags =
            WINHTTP_DISABLE_COOKIES | WINHTTP_DISABLE_REDIRECTS | WINHTTP_DISABLE_AUTHENTICATION;
        let opt_ok = unsafe {
            WinHttpSetOption(
                request.0,
                WINHTTP_OPTION_DISABLE_FEATURE,
                (&mut disable_flags as *mut u32).cast::<c_void>(),
                std::mem::size_of::<u32>() as u32,
            )
        };
        if opt_ok == 0 {
            return Err(AppError::internal("update_check_request_failed"));
        }

        let headers_w = to_wide_null(
            "Accept: application/vnd.github+json\r\nX-GitHub-Api-Version: 2022-11-28\r\n",
        );
        refresh_timeouts(request.0, deadline)?;
        let sent = unsafe {
            WinHttpSendRequest(
                request.0,
                headers_w.as_ptr(),
                u32::MAX,
                ptr::null_mut(),
                0,
                0,
                0,
            )
        };
        if sent == 0 {
            return Err(AppError::internal("update_check_network_failed"));
        }

        refresh_timeouts(request.0, deadline)?;
        let received = unsafe { WinHttpReceiveResponse(request.0, ptr::null_mut()) };
        if received == 0 {
            return Err(AppError::internal("update_check_network_failed"));
        }

        let status = query_header_u32(request.0, WINHTTP_QUERY_STATUS_CODE)
            .ok_or_else(|| AppError::internal("update_check_invalid_response"))?;
        match status {
            200 => {}
            403 | 429 => return Err(AppError::internal("update_check_rate_limited")),
            _ => return Err(AppError::internal("update_check_http_error")),
        }

        if let Some(content_len) = query_header_u32(request.0, WINHTTP_QUERY_CONTENT_LENGTH) {
            if (content_len as usize) > MAX_RESPONSE_BYTES {
                return Err(AppError::internal("update_check_response_too_large"));
            }
        }

        let mut body = Vec::new();
        loop {
            refresh_timeouts(request.0, deadline)?;
            let mut available: u32 = 0;
            let avail_ok = unsafe { WinHttpQueryDataAvailable(request.0, &mut available) };
            if avail_ok == 0 {
                return Err(AppError::internal("update_check_network_failed"));
            }
            if available == 0 {
                break;
            }
            let remaining_cap = MAX_RESPONSE_BYTES.saturating_sub(body.len());
            if remaining_cap == 0 {
                return Err(AppError::internal("update_check_response_too_large"));
            }
            let to_read = (available as usize).min(remaining_cap).min(16 * 1024);
            let start = body.len();
            body.resize(start + to_read, 0);
            let mut read_bytes: u32 = 0;
            let read_ok = unsafe {
                WinHttpReadData(
                    request.0,
                    body[start..].as_mut_ptr().cast::<c_void>(),
                    to_read as u32,
                    &mut read_bytes,
                )
            };
            if read_ok == 0 {
                return Err(AppError::internal("update_check_network_failed"));
            }
            body.truncate(start + read_bytes as usize);
            if read_bytes == 0 {
                break;
            }
        }
        Ok(body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_semver_variants_and_rejects_invalid_tags() {
        assert_eq!(parse_semver("0.3.0"), Some((0, 3, 0, false)));
        assert_eq!(parse_semver("v1.2.10"), Some((1, 2, 10, false)));
        assert_eq!(parse_semver(" V2.0.0+build.42 "), Some((2, 0, 0, false)));
        assert_eq!(parse_semver("v0.4.0-beta.1"), Some((0, 4, 0, true)));
        assert_eq!(parse_semver("0.4.0-rc.1+sha.abc"), Some((0, 4, 0, true)));
        assert_eq!(parse_semver(""), None);
        assert_eq!(parse_semver("v0.3"), None);
        assert_eq!(parse_semver("0.3.0.1"), None);
        assert_eq!(parse_semver("vv0.3.0"), None);
        assert_eq!(parse_semver("0.3.x"), None);
        assert_eq!(parse_semver("0.3.0-"), None);
    }

    #[test]
    fn compares_versions_and_ignores_prerelease_remotes() {
        assert!(is_newer_version("0.3.0", "v0.3.1"));
        assert!(is_newer_version("0.3.0", "0.10.0"));
        assert!(is_newer_version("0.3.0", "1.0.0+meta"));
        assert!(is_newer_version("0.3.0-beta.1", "v0.3.0"));
        assert!(!is_newer_version("0.3.0", "v0.3.0"));
        assert!(!is_newer_version("0.3.0", "v0.2.9"));
        assert!(!is_newer_version("0.3.0", "v0.4.0-beta.1"));
        assert!(!is_newer_version("0.3.0", "nightly"));
        assert!(!is_newer_version("bad", "v1.0.0"));
    }

    #[test]
    fn sanitizes_release_url_to_official_repo_prefix() {
        let valid = "https://github.com/zgy520/omniview/releases/tag/v0.4.0";
        assert_eq!(sanitize_release_url(Some(valid)), valid);
        assert_eq!(
            sanitize_release_url(Some(
                "https://evil.example/zgy520/omniview/releases/tag/v0.4.0"
            )),
            GITHUB_RELEASES_FALLBACK_URL
        );
        assert_eq!(
            sanitize_release_url(Some(
                "http://github.com/zgy520/omniview/releases/tag/v0.4.0"
            )),
            GITHUB_RELEASES_FALLBACK_URL
        );
        assert_eq!(
            sanitize_release_url(Some(
                "https://user:pass@github.com/zgy520/omniview/releases/tag/v0.4.0"
            )),
            GITHUB_RELEASES_FALLBACK_URL
        );
        assert_eq!(
            sanitize_release_url(Some(
                "https://github.com:8443/zgy520/omniview/releases/tag/v0.4.0"
            )),
            GITHUB_RELEASES_FALLBACK_URL
        );
        assert_eq!(
            sanitize_release_url(Some("https://github.com/other/repo/releases/tag/v9.9.9")),
            GITHUB_RELEASES_FALLBACK_URL
        );
        assert_eq!(sanitize_release_url(None), GITHUB_RELEASES_FALLBACK_URL);
    }

    #[test]
    fn sanitizes_and_truncates_notes_excerpt_on_char_boundaries() {
        let cleaned = sanitize_notes_excerpt(Some("  第一行\r\n\u{0007}\n\n\n第二行\tok  "));
        assert_eq!(cleaned.as_deref(), Some("第一行\n\n第二行\tok"));
        assert_eq!(sanitize_notes_excerpt(Some("   \r\n\u{0000}  ")), None);

        let long_cjk: String = "更".repeat(MAX_NOTES_EXCERPT_CHARS + 20);
        let truncated = sanitize_notes_excerpt(Some(&long_cjk)).unwrap();
        assert_eq!(truncated.chars().count(), MAX_NOTES_EXCERPT_CHARS + 1);
        assert!(truncated.ends_with('…'));
    }

    #[test]
    fn evaluates_github_release_json_variants() {
        let newer = br#"{
            "tag_name": "v0.4.0",
            "html_url": "https://github.com/zgy520/omniview/releases/tag/v0.4.0",
            "published_at": "2026-12-20T10:00:00Z",
            "draft": false,
            "prerelease": false,
            "body": "Bug fixes and improvements."
        }"#;
        let res = evaluate_github_release_json("0.3.0", newer).unwrap();
        assert_eq!(res.status, UpdateCheckStatus::UpdateAvailable);
        assert_eq!(res.latest_version.as_deref(), Some("0.4.0"));
        assert_eq!(
            res.release_url.as_deref(),
            Some("https://github.com/zgy520/omniview/releases/tag/v0.4.0")
        );
        assert_eq!(res.published_at.as_deref(), Some("2026-12-20T10:00:00Z"));
        assert_eq!(
            res.notes_excerpt.as_deref(),
            Some("Bug fixes and improvements.")
        );

        let same = evaluate_github_release_json("0.4.0", newer).unwrap();
        assert_eq!(same.status, UpdateCheckStatus::UpToDate);
        assert_eq!(same.latest_version.as_deref(), Some("0.4.0"));

        let older = evaluate_github_release_json("0.5.0", newer).unwrap();
        assert_eq!(older.status, UpdateCheckStatus::UpToDate);

        let draft = br#"{"tag_name":"v9.9.9","draft":true,"prerelease":false}"#;
        let draft_res = evaluate_github_release_json("0.3.0", draft).unwrap();
        assert_eq!(draft_res.status, UpdateCheckStatus::UpToDate);
        assert_eq!(draft_res.latest_version, None);

        let prerelease = br#"{"tag_name":"v9.9.9","draft":false,"prerelease":true}"#;
        let pre_res = evaluate_github_release_json("0.3.0", prerelease).unwrap();
        assert_eq!(pre_res.status, UpdateCheckStatus::UpToDate);
        assert_eq!(pre_res.latest_version, None);

        assert!(evaluate_github_release_json("0.3.0", b"not json").is_err());
        assert!(evaluate_github_release_json("0.3.0", br#"{"name":"missing tag"}"#).is_err());
        assert!(evaluate_github_release_json("0.3.0", br#"{"tag_name":"invalid"}"#).is_err());
    }
}
