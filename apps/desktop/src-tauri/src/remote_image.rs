//! Strict opt-in HTTPS remote image proxy backed by OS WinHTTP on Windows.
//!
//! Remote Markdown images are blocked by CSP by default and only fetched when the user explicitly
//! grants `(doc_id, host)` consent in the current session. The proxy is hardened against SSRF:
//! only port 443, only public DNS answers, no system proxy (so the address we validate is the
//! address WinHTTP dials, modulo a documented rebinding race), no cookies/auth/redirects inside
//! WinHTTP, bounded concurrency with in-flight de-duplication and a short in-memory cache, a
//! total deadline across redirect hops, and magic-byte/dimension validation of the payload.
//! Pure policy logic lives in [`guard`] and is unit-tested without platform dependencies.

mod guard;

#[cfg(target_os = "windows")]
use guard::{cache_control_allows_cache, resolve_host_public, validate_image_payload};
use guard::{
    is_blocked_ip, FetchGate, GateOutcome, GuardError, ImageCache, InFlightMap, InFlightRole,
};
use omniview_core::AppError;
use omniview_engine::OmniViewEngine;
use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::Url;

pub(crate) const MAX_REMOTE_IMAGE_BYTES: usize = 16 * 1024 * 1024;
const MAX_REDIRECT_HOPS: usize = 3;
/// Total budget for one proxied image, including queueing, DNS checks, and every redirect hop.
const TOTAL_DEADLINE: Duration = Duration::from_secs(20);
/// Simultaneous upstream fetches across all documents.
const MAX_CONCURRENT_FETCHES: usize = 4;
/// Requests allowed to wait for a fetch slot; beyond this they fail fast.
const MAX_QUEUED_FETCHES: usize = 32;
/// In-memory session cache bounds (see `guard::ImageCache` for the privacy tradeoff).
const CACHE_MAX_TOTAL_BYTES: usize = 32 * 1024 * 1024;
const CACHE_MAX_ENTRY_BYTES: usize = 8 * 1024 * 1024;
const CACHE_TTL: Duration = Duration::from_secs(300);

#[derive(Clone)]
pub(crate) struct RemoteImagePayload {
    pub(crate) mime: &'static str,
    pub(crate) bytes: Arc<[u8]>,
}

type FetchResult = Result<RemoteImagePayload, AppError>;
type FetchKey = (u64, String);

/// Per-session proxy state: the `(doc_id, host)` consent allowlist plus the fetch gate,
/// in-flight de-duplication map, and image cache that share its lifetime and revocation.
pub(crate) struct RemoteImageAllowlist {
    hosts_by_doc: Mutex<HashMap<u64, HashSet<String>>>,
    gate: FetchGate,
    in_flight: InFlightMap<FetchKey, FetchResult>,
    cache: Mutex<ImageCache<RemoteImagePayload>>,
}

impl Default for RemoteImageAllowlist {
    fn default() -> Self {
        Self::new()
    }
}

impl RemoteImageAllowlist {
    pub(crate) fn new() -> Self {
        Self {
            hosts_by_doc: Mutex::new(HashMap::new()),
            gate: FetchGate::new(MAX_CONCURRENT_FETCHES, MAX_QUEUED_FETCHES),
            in_flight: InFlightMap::new(),
            cache: Mutex::new(ImageCache::new(
                CACHE_MAX_TOTAL_BYTES,
                CACHE_MAX_ENTRY_BYTES,
                CACHE_TTL,
            )),
        }
    }

    pub(crate) fn allow(&self, doc_id: u64, raw_host: &str) -> Result<String, AppError> {
        let host = normalize_and_validate_host(raw_host)?;
        let mut guard = self
            .hosts_by_doc
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.entry(doc_id).or_default().insert(host.clone());
        Ok(host)
    }

    pub(crate) fn is_allowed(&self, doc_id: u64, raw_host: &str) -> bool {
        let Ok(host) = normalize_and_validate_host(raw_host) else {
            return false;
        };
        let guard = self
            .hosts_by_doc
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .get(&doc_id)
            .is_some_and(|hosts| hosts.contains(&host))
    }

    /// Drops consent and every cached image for a document. Called when the document closes
    /// (including tray hibernation, which closes the engine session).
    pub(crate) fn revoke_doc(&self, doc_id: u64) {
        {
            let mut guard = self
                .hosts_by_doc
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.remove(&doc_id);
        }
        self.cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .evict_doc(doc_id);
    }

    pub(crate) fn clear(&self) {
        {
            let mut guard = self
                .hosts_by_doc
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.clear();
        }
        self.cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
    }
}

/// Only Markdown documents render remote images, so only they may hold consent. `mime_or_ext`
/// mirrors the text viewer's own Markdown detection (extension-based).
pub(crate) fn is_remote_image_doc_kind(viewer_kind: &str, mime_or_ext: &str) -> bool {
    viewer_kind == "text" && matches!(mime_or_ext.to_ascii_lowercase().as_str(), "md" | "markdown")
}

/// Verifies that `doc_id` is a currently open Markdown document. Checked both when consent is
/// granted and again on every proxied fetch, so a guessed or stale `doc_id` (closed, hibernated,
/// or never a Markdown document) cannot reach the network even if an allowlist entry lingered.
pub(crate) fn ensure_remote_image_doc(
    engine: &OmniViewEngine,
    doc_id: u64,
) -> Result<(), AppError> {
    let session = engine
        .doc_session(doc_id)
        .map_err(|_| AppError::permission_denied("remote_image_unknown_doc"))?;
    let viewer_kind = session.viewer_kind();
    if viewer_kind != "text" {
        return Err(AppError::permission_denied("remote_image_doc_not_markdown"));
    }
    let metadata = session
        .metadata()
        .map_err(|_| AppError::permission_denied("remote_image_unknown_doc"))?;
    if !is_remote_image_doc_kind(viewer_kind, &metadata.mime_or_ext) {
        return Err(AppError::permission_denied("remote_image_doc_not_markdown"));
    }
    Ok(())
}

pub(crate) fn normalize_and_validate_host(raw_host: &str) -> Result<String, AppError> {
    let trimmed = raw_host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if trimmed.is_empty() || trimmed.len() > 253 {
        return Err(AppError::permission_denied("remote_image_invalid_host"));
    }
    if let Ok(ip) = trimmed.parse::<IpAddr>() {
        if is_blocked_ip(ip) {
            return Err(AppError::permission_denied("remote_image_private_host"));
        }
        return Ok(trimmed);
    }
    // Colons are only legitimate inside an IPv6 literal (handled above); underscores never
    // appear in a publicly certifiable hostname.
    if trimmed.contains(['/', '\\', '@', '?', '#', ' ', '_', ':']) {
        return Err(AppError::permission_denied("remote_image_invalid_host"));
    }
    if is_local_hostname(&trimmed) {
        return Err(AppError::permission_denied("remote_image_private_host"));
    }
    // URL parsing canonicalizes IDNA to punycode and exotic IPv4 spellings (decimal, hex, octal,
    // short forms) to dotted quads, so the checks below see the address that would be dialed.
    let parsed = Url::parse(&format!("https://{trimmed}/"))
        .map_err(|_| AppError::permission_denied("remote_image_invalid_host"))?;
    let host_str = parsed
        .host_str()
        .ok_or_else(|| AppError::permission_denied("remote_image_invalid_host"))?;
    let canonical = host_str
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    // A dot is required: single-label names resolve through DNS search domains / mDNS and
    // are intranet hosts by construction, never public image origins.
    if canonical.is_empty()
        || canonical.len() > 253
        || !canonical.contains('.')
        || canonical
            .split('.')
            .any(|label| label.is_empty() || label.len() > 63)
    {
        return Err(AppError::permission_denied("remote_image_invalid_host"));
    }
    if is_local_hostname(&canonical) {
        return Err(AppError::permission_denied("remote_image_private_host"));
    }
    if let Ok(ip) = canonical.parse::<IpAddr>() {
        if is_blocked_ip(ip) {
            return Err(AppError::permission_denied("remote_image_private_host"));
        }
    }
    Ok(canonical)
}

fn is_local_hostname(host: &str) -> bool {
    host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host.ends_with(".home.arpa")
        || host.ends_with(".lan")
        || host.ends_with(".intranet")
        || host.ends_with(".corp")
        || host.ends_with(".home")
}

pub(crate) fn validate_allowed_https_url(
    raw_url: &str,
    allowlist: &RemoteImageAllowlist,
    doc_id: u64,
) -> Result<(Url, String), AppError> {
    let mut parsed =
        Url::parse(raw_url.trim()).map_err(|_| AppError::invalid_uri("remote_image_url"))?;
    if parsed.scheme() != "https" {
        return Err(AppError::unsupported_scheme(parsed.scheme()));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(AppError::permission_denied("remote_image_userinfo_blocked"));
    }
    // Only the default HTTPS port. `Url::port` is `None` for an explicit `:443`, so any
    // remaining port is a non-standard one and is rejected, including after redirects.
    if parsed.port().is_some() {
        return Err(AppError::permission_denied("remote_image_port_blocked"));
    }
    let host_raw = parsed
        .host_str()
        .ok_or_else(|| AppError::invalid_uri("remote_image_missing_host"))?;
    let host = normalize_and_validate_host(host_raw)?;
    if !allowlist.is_allowed(doc_id, &host) {
        return Err(AppError::permission_denied(&format!(
            "remote_image_host_not_allowed:{host}"
        )));
    }
    // Fragments are never sent upstream; dropping them normalizes cache/de-dup keys.
    parsed.set_fragment(None);
    Ok((parsed, host))
}

/// Resolves a redirect `Location` against the current URL and re-validates the target with the
/// full policy (scheme, port, userinfo, host consent), so a redirect cannot escape to another
/// origin, a non-443 port, or plain HTTP.
pub(crate) fn validate_redirect_target(
    current: &Url,
    location: &str,
    allowlist: &RemoteImageAllowlist,
    doc_id: u64,
) -> Result<(Url, String), AppError> {
    let next = current
        .join(location.trim())
        .map_err(|_| AppError::invalid_uri("remote_image_redirect"))?;
    validate_allowed_https_url(next.as_str(), allowlist, doc_id)
}

pub(crate) fn validate_raster_mime(content_type: &str) -> Result<&'static str, AppError> {
    let mime = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match mime.as_str() {
        "image/png" => Ok("image/png"),
        "image/jpeg" | "image/jpg" => Ok("image/jpeg"),
        "image/webp" => Ok("image/webp"),
        "image/gif" => Ok("image/gif"),
        "image/avif" => Ok("image/avif"),
        "image/bmp" => Ok("image/bmp"),
        "image/x-icon" | "image/vnd.microsoft.icon" => Ok("image/x-icon"),
        _ => Err(AppError::unsupported_format()),
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn guard_error_to_app(error: GuardError) -> AppError {
    match error {
        GuardError::BlockedAddress => AppError::permission_denied("remote_image_private_address"),
        GuardError::ResolutionFailed => AppError::internal("remote_image_dns_failed"),
        GuardError::UnknownFormat | GuardError::FormatMismatch => AppError::unsupported_format(),
        GuardError::InvalidDimensions => {
            AppError::corrupted_document("remote_image_bad_dimensions")
        }
        GuardError::DimensionsTooLarge => {
            AppError::permission_denied("remote_image_dimensions_too_large")
        }
    }
}

fn deadline_exceeded() -> AppError {
    AppError::internal("remote_image_deadline_exceeded")
}

/// Fetches one consented remote image. Consent and URL policy are validated before the cache is
/// consulted, concurrent duplicates share one upstream fetch, and the whole operation (queueing
/// included) is bounded by [`TOTAL_DEADLINE`].
pub(crate) fn fetch_allowed_remote_image(
    allowlist: &RemoteImageAllowlist,
    doc_id: u64,
    raw_url: &str,
) -> FetchResult {
    let (url, host) = validate_allowed_https_url(raw_url, allowlist, doc_id)?;
    let deadline = Instant::now() + TOTAL_DEADLINE;
    let key: FetchKey = (doc_id, url.to_string());

    if let Some(cached) = allowlist
        .cache
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(doc_id, &key.1, Instant::now())
    {
        return Ok(cached);
    }

    match allowlist.in_flight.begin(&key) {
        InFlightRole::Follower(slot) => {
            let result = guard::wait_in_flight(&slot, deadline).ok_or_else(deadline_exceeded)?;
            // Consent may have been revoked while waiting (document closed).
            if result.is_ok() && !allowlist.is_allowed(doc_id, &host) {
                return Err(AppError::permission_denied("remote_image_consent_revoked"));
            }
            result
        }
        InFlightRole::Leader => {
            // Publish a result to followers even if the fetch panics, so they never wait for
            // the full deadline and the key never leaks.
            struct LeaderGuard<'a> {
                allowlist: &'a RemoteImageAllowlist,
                key: &'a FetchKey,
                finished: bool,
            }
            impl Drop for LeaderGuard<'_> {
                fn drop(&mut self) {
                    if !self.finished {
                        self.allowlist.in_flight.finish(
                            self.key,
                            Err(AppError::internal("remote_image_fetch_aborted")),
                        );
                    }
                }
            }
            let mut leader = LeaderGuard {
                allowlist,
                key: &key,
                finished: false,
            };
            let result = fetch_as_leader(allowlist, doc_id, &url, &host, deadline);
            allowlist.in_flight.finish(&key, result.clone());
            leader.finished = true;
            result
        }
    }
}

fn fetch_as_leader(
    allowlist: &RemoteImageAllowlist,
    doc_id: u64,
    url: &Url,
    host: &str,
    deadline: Instant,
) -> FetchResult {
    let _permit = match allowlist.gate.acquire(deadline) {
        GateOutcome::Acquired(permit) => permit,
        GateOutcome::Busy => return Err(AppError::internal("remote_image_busy")),
        GateOutcome::TimedOut => return Err(deadline_exceeded()),
    };
    // Another leader may have populated the cache while this request queued.
    if let Some(cached) = allowlist
        .cache
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(doc_id, url.as_str(), Instant::now())
    {
        return Ok(cached);
    }
    let (payload, cacheable) = fetch_with_redirects(allowlist, doc_id, url, host, deadline)?;
    // The document may have closed (revoking consent) while the fetch was in flight; do not
    // deliver or cache bytes for a document that no longer holds consent.
    if !allowlist.is_allowed(doc_id, host) {
        return Err(AppError::permission_denied("remote_image_consent_revoked"));
    }
    if cacheable {
        allowlist
            .cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(
                doc_id,
                url.as_str(),
                payload.clone(),
                payload.bytes.len(),
                Instant::now(),
            );
    }
    Ok(payload)
}

/// Platform fetch with manual redirect handling. Returns the payload and whether upstream
/// `Cache-Control` permits keeping it in the session cache.
fn fetch_with_redirects(
    allowlist: &RemoteImageAllowlist,
    doc_id: u64,
    initial_url: &Url,
    initial_host: &str,
    deadline: Instant,
) -> Result<(RemoteImagePayload, bool), AppError> {
    #[cfg(target_os = "windows")]
    {
        let mut current_url = initial_url.clone();
        let mut current_host = initial_host.to_string();
        for hop in 0..=MAX_REDIRECT_HOPS {
            if Instant::now() >= deadline {
                return Err(deadline_exceeded());
            }
            // Validate the DNS answers WinHTTP is about to dial (direct connection, no proxy).
            // Residual race: WinHTTP re-resolves, so a TTL-0 rebinding flip between this check
            // and the connect is possible; closing it needs connection pinning with a custom
            // TLS stack, which is out of scope for the no-new-dependencies constraint.
            resolve_host_public(&current_host).map_err(guard_error_to_app)?;
            match winhttp::fetch_https_single(&current_url, &current_host, deadline)? {
                winhttp::SingleResponse::Ok {
                    mime,
                    bytes,
                    cache_control,
                } => {
                    validate_image_payload(mime, &bytes).map_err(guard_error_to_app)?;
                    let cacheable = cache_control_allows_cache(cache_control.as_deref());
                    return Ok((
                        RemoteImagePayload {
                            mime,
                            bytes: Arc::from(bytes.into_boxed_slice()),
                        },
                        cacheable,
                    ));
                }
                winhttp::SingleResponse::Redirect(location) => {
                    if hop >= MAX_REDIRECT_HOPS {
                        return Err(AppError::permission_denied(
                            "remote_image_too_many_redirects",
                        ));
                    }
                    let (validated_url, validated_host) =
                        validate_redirect_target(&current_url, &location, allowlist, doc_id)?;
                    current_url = validated_url;
                    current_host = validated_host;
                }
            }
        }
        Err(AppError::permission_denied(
            "remote_image_too_many_redirects",
        ))
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (
            allowlist,
            doc_id,
            initial_url,
            initial_host,
            deadline,
            MAX_REDIRECT_HOPS,
        );
        Err(AppError::unsupported_action("remote_image", "proxy"))
    }
}

#[cfg(target_os = "windows")]
mod winhttp {
    use super::{deadline_exceeded, validate_raster_mime, MAX_REMOTE_IMAGE_BYTES};
    use omniview_core::AppError;
    use std::ffi::c_void;
    use std::iter::once;
    use std::ptr;
    use std::time::Instant;
    use tauri::Url;

    #[allow(clippy::upper_case_acronyms)]
    type HINTERNET = *mut c_void;

    /// Direct connections only. Honoring the system proxy/WPAD would let the proxy resolve and
    /// dial addresses we never validated (including intranet hosts behind the proxy), so the
    /// proxy is deliberately bypassed; in proxy-only networks remote images simply fail to
    /// load. This is a documented tradeoff of the SSRF hardening.
    const WINHTTP_ACCESS_TYPE_NO_PROXY: u32 = 1;
    const WINHTTP_FLAG_SECURE: u32 = 0x0080_0000;
    const WINHTTP_OPTION_DISABLE_FEATURE: u32 = 63;
    const WINHTTP_DISABLE_COOKIES: u32 = 0x0000_0001;
    const WINHTTP_DISABLE_REDIRECTS: u32 = 0x0000_0002;
    const WINHTTP_DISABLE_AUTHENTICATION: u32 = 0x0000_0004;
    const WINHTTP_QUERY_CONTENT_TYPE: u32 = 1;
    const WINHTTP_QUERY_CONTENT_LENGTH: u32 = 5;
    const WINHTTP_QUERY_STATUS_CODE: u32 = 19;
    const WINHTTP_QUERY_LOCATION: u32 = 33;
    const WINHTTP_QUERY_CACHE_CONTROL: u32 = 49;
    const WINHTTP_QUERY_FLAG_NUMBER: u32 = 0x2000_0000;
    const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
    /// Per-stage cap; the effective timeout is the smaller of this and the time left until the
    /// total deadline, refreshed before each blocking stage.
    const MAX_STAGE_TIMEOUT_MS: i32 = 10_000;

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

    extern "system" {
        fn GetLastError() -> u32;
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

    pub(super) enum SingleResponse {
        Ok {
            mime: &'static str,
            bytes: Vec<u8>,
            cache_control: Option<String>,
        },
        Redirect(String),
    }

    fn to_wide_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(once(0)).collect()
    }

    /// Milliseconds left until the deadline, clamped to `[1, MAX_STAGE_TIMEOUT_MS]`. The lower
    /// clamp matters: a WinHTTP timeout of 0 or -1 means "wait forever".
    fn stage_timeout_ms(deadline: Instant) -> Result<i32, AppError> {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .ok_or_else(deadline_exceeded)?;
        let ms = remaining.as_millis().clamp(1, MAX_STAGE_TIMEOUT_MS as u128);
        Ok(ms as i32)
    }

    /// Applies the remaining budget to every WinHTTP stage on `handle` (session before
    /// `WinHttpOpenRequest`, and request afterwards).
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

    fn query_header_string_at(request: HINTERNET, level: u32, index: &mut u32) -> Option<String> {
        let mut len: u32 = 0;
        let _ = unsafe {
            WinHttpQueryHeaders(
                request,
                level,
                ptr::null(),
                ptr::null_mut(),
                &mut len,
                index,
            )
        };
        if len == 0 || unsafe { GetLastError() } != ERROR_INSUFFICIENT_BUFFER {
            return None;
        }
        let u16_len = (len as usize).div_ceil(2);
        let mut buf = vec![0u16; u16_len];
        let mut actual_bytes = (buf.len() * 2) as u32;
        let ok = unsafe {
            WinHttpQueryHeaders(
                request,
                level,
                ptr::null(),
                buf.as_mut_ptr().cast::<c_void>(),
                &mut actual_bytes,
                index,
            )
        };
        if ok == 0 {
            return None;
        }
        let units = (actual_bytes as usize) / 2;
        let slice = &buf[..units.min(buf.len())];
        let trimmed_len = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
        Some(String::from_utf16_lossy(&slice[..trimmed_len]))
    }

    fn query_header_string(request: HINTERNET, level: u32) -> Option<String> {
        let mut index = 0u32;
        query_header_string_at(request, level, &mut index)
    }

    fn query_all_header_values(request: HINTERNET, level: u32) -> Option<String> {
        let mut index = 0u32;
        let mut values = Vec::new();
        for _ in 0..64 {
            let Some(val) = query_header_string_at(request, level, &mut index) else {
                break;
            };
            values.push(val);
        }
        if values.is_empty() {
            None
        } else {
            Some(values.join(", "))
        }
    }

    pub(super) fn fetch_https_single(
        url: &Url,
        host: &str,
        deadline: Instant,
    ) -> Result<SingleResponse, AppError> {
        // No agent string: the request carries no product/version fingerprint.
        let session = WinHttpHandle(unsafe {
            WinHttpOpen(
                ptr::null(),
                WINHTTP_ACCESS_TYPE_NO_PROXY,
                ptr::null(),
                ptr::null(),
                0,
            )
        });
        if session.0.is_null() {
            return Err(AppError::internal("winhttp session init failed"));
        }
        refresh_timeouts(session.0, deadline)?;

        let host_w = to_wide_null(host);
        // Port policy is enforced during URL validation; always dial 443.
        let connect = WinHttpHandle(unsafe { WinHttpConnect(session.0, host_w.as_ptr(), 443, 0) });
        if connect.0.is_null() {
            return Err(AppError::internal("winhttp connect failed"));
        }

        let mut object_path = if url.path().is_empty() {
            "/".to_string()
        } else {
            url.path().to_string()
        };
        if let Some(q) = url.query() {
            object_path.push('?');
            object_path.push_str(q);
        }
        let verb_w = to_wide_null("GET");
        let object_w = to_wide_null(&object_path);
        let request = WinHttpHandle(unsafe {
            WinHttpOpenRequest(
                connect.0,
                verb_w.as_ptr(),
                object_w.as_ptr(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                WINHTTP_FLAG_SECURE,
            )
        });
        if request.0.is_null() {
            return Err(AppError::internal("winhttp request open failed"));
        }

        // No cookies, no automatic redirects (handled manually with re-validation), and no
        // automatic authentication: a hostile origin must never trigger NTLM/Negotiate
        // credential material or a logon prompt.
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
            return Err(AppError::internal("winhttp disable option failed"));
        }

        let accept_header =
            to_wide_null("Accept: image/avif,image/webp,image/png,image/jpeg,image/gif,image/bmp,image/x-icon\r\n");
        refresh_timeouts(request.0, deadline)?;
        let sent = unsafe {
            WinHttpSendRequest(
                request.0,
                accept_header.as_ptr(),
                u32::MAX,
                ptr::null_mut(),
                0,
                0,
                0,
            )
        };
        if sent == 0 {
            return Err(AppError::internal("winhttp send failed"));
        }
        refresh_timeouts(request.0, deadline)?;
        if unsafe { WinHttpReceiveResponse(request.0, ptr::null_mut()) } == 0 {
            return Err(AppError::internal("winhttp response failed"));
        }

        let status = query_header_u32(request.0, WINHTTP_QUERY_STATUS_CODE).unwrap_or(0);
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let location = query_header_string(request.0, WINHTTP_QUERY_LOCATION)
                .ok_or_else(|| AppError::invalid_uri("remote_image_missing_redirect_location"))?;
            return Ok(SingleResponse::Redirect(location));
        }
        if status != 200 {
            return Err(AppError::internal(format!("remote_image_http_{status}")));
        }

        if let Some(len) = query_header_u32(request.0, WINHTTP_QUERY_CONTENT_LENGTH) {
            if (len as usize) > MAX_REMOTE_IMAGE_BYTES {
                return Err(AppError::permission_denied("remote_image_too_large"));
            }
        }

        let content_type =
            query_header_string(request.0, WINHTTP_QUERY_CONTENT_TYPE).unwrap_or_default();
        let mime = validate_raster_mime(&content_type)?;
        let cache_control = query_all_header_values(request.0, WINHTTP_QUERY_CACHE_CONTROL);

        let mut bytes = Vec::new();
        loop {
            // Re-arm the receive timeout on the request handle with the true remaining budget
            // so a trickling body cannot stretch past the total deadline.
            refresh_timeouts(request.0, deadline)?;
            let mut available: u32 = 0;
            if unsafe { WinHttpQueryDataAvailable(request.0, &mut available) } == 0 {
                return Err(AppError::internal("winhttp query data failed"));
            }
            if available == 0 {
                break;
            }
            let chunk_len = (available as usize).min(64 * 1024);
            if bytes.len().saturating_add(chunk_len) > MAX_REMOTE_IMAGE_BYTES {
                return Err(AppError::permission_denied("remote_image_too_large"));
            }
            refresh_timeouts(request.0, deadline)?;
            let mut chunk = vec![0u8; chunk_len];
            let mut read_len: u32 = 0;
            if unsafe {
                WinHttpReadData(
                    request.0,
                    chunk.as_mut_ptr().cast::<c_void>(),
                    chunk_len as u32,
                    &mut read_len,
                )
            } == 0
            {
                return Err(AppError::internal("winhttp read failed"));
            }
            if read_len == 0 {
                break;
            }
            chunk.truncate(read_len as usize);
            if bytes.len().saturating_add(chunk.len()) > MAX_REMOTE_IMAGE_BYTES {
                return Err(AppError::permission_denied("remote_image_too_large"));
            }
            bytes.extend_from_slice(&chunk);
        }

        if bytes.is_empty() {
            return Err(AppError::corrupted_document("remote_image_empty"));
        }

        Ok(SingleResponse::Ok {
            mime,
            bytes,
            cache_control,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{
        is_remote_image_doc_kind, normalize_and_validate_host, validate_allowed_https_url,
        validate_raster_mime, validate_redirect_target, RemoteImageAllowlist,
    };
    use omniview_core::ErrorCode;

    #[test]
    fn allowlist_grants_and_revokes_per_doc_host() {
        let allowlist = RemoteImageAllowlist::new();
        let host = allowlist
            .allow(1, "CDN.Example.COM.")
            .expect("allow valid host");
        assert_eq!(host, "cdn.example.com");
        assert!(allowlist.is_allowed(1, "cdn.example.com"));
        assert!(!allowlist.is_allowed(2, "cdn.example.com"));
        assert!(!allowlist.is_allowed(1, "other.example.com"));

        allowlist.revoke_doc(1);
        assert!(!allowlist.is_allowed(1, "cdn.example.com"));
    }

    #[test]
    fn rejects_non_https_private_hosts_and_unapproved_hosts() {
        let allowlist = RemoteImageAllowlist::new();
        allowlist.allow(1, "images.example.com").unwrap();

        let http_err = validate_allowed_https_url("http://images.example.com/a.png", &allowlist, 1)
            .expect_err("http must fail");
        assert_eq!(http_err.code, ErrorCode::UnsupportedUriScheme);

        let unapproved =
            validate_allowed_https_url("https://untrusted.example.com/a.png", &allowlist, 1)
                .expect_err("unapproved host must fail");
        assert_eq!(unapproved.code, ErrorCode::PermissionDenied);

        for private_host in [
            "localhost",
            "api.localhost",
            "127.0.0.1",
            "10.0.0.5",
            "172.16.1.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "::1",
            "fc00::1",
            "fe80::1",
            "printer.local",
            "nas.home.arpa",
            "server.lan",
            "wiki.intranet",
            "host.corp",
            "router.home",
            "db.internal",
            // Exotic IPv4 spellings canonicalize to loopback/private before the check.
            "2130706433",
            "0x7f000001",
            "0177.0.0.1",
            "127.1",
            "3232235777",
        ] {
            assert!(
                normalize_and_validate_host(private_host).is_err(),
                "private host must be blocked: {private_host}"
            );
        }
        for invalid_host in [
            "",
            "a..b.example.com",
            "under_score.example.com",
            "nas",
            "intranet-server",
        ] {
            assert!(
                normalize_and_validate_host(invalid_host).is_err(),
                "invalid host must be blocked: {invalid_host:?}"
            );
        }
    }

    #[test]
    fn only_port_443_is_allowed_including_after_redirects() {
        let allowlist = RemoteImageAllowlist::new();
        allowlist.allow(1, "images.example.com").unwrap();
        allowlist.allow(1, "cdn.example.com").unwrap();

        assert!(
            validate_allowed_https_url("https://images.example.com/a.png", &allowlist, 1).is_ok()
        );
        assert!(
            validate_allowed_https_url("https://images.example.com:443/a.png", &allowlist, 1)
                .is_ok()
        );
        for url in [
            "https://images.example.com:8443/a.png",
            "https://images.example.com:80/a.png",
            "https://images.example.com:22/a.png",
            "https://user:pass@images.example.com/a.png",
        ] {
            assert!(
                validate_allowed_https_url(url, &allowlist, 1).is_err(),
                "must reject {url}"
            );
        }

        let (current, _) =
            validate_allowed_https_url("https://images.example.com/a.png", &allowlist, 1).unwrap();
        // Same-host relative redirect and consented cross-host redirect pass.
        assert!(validate_redirect_target(&current, "/b.png", &allowlist, 1).is_ok());
        assert!(
            validate_redirect_target(&current, "https://cdn.example.com/b.png", &allowlist, 1)
                .is_ok()
        );
        // Redirects cannot change port, downgrade to HTTP, or escape to an unconsented host.
        for location in [
            "https://images.example.com:8443/b.png",
            "https://cdn.example.com:8080/b.png",
            "http://images.example.com/b.png",
            "https://untrusted.example.com/b.png",
            "https://169.254.169.254/latest/meta-data",
            "//untrusted.example.com/b.png",
        ] {
            assert!(
                validate_redirect_target(&current, location, &allowlist, 1).is_err(),
                "redirect must be rejected: {location}"
            );
        }
    }

    #[test]
    fn only_markdown_documents_may_hold_remote_image_consent() {
        assert!(is_remote_image_doc_kind("text", "md"));
        assert!(is_remote_image_doc_kind("text", "markdown"));
        assert!(is_remote_image_doc_kind("text", "MD"));
        assert!(!is_remote_image_doc_kind("text", "txt"));
        assert!(!is_remote_image_doc_kind("text", "json"));
        assert!(!is_remote_image_doc_kind("pdf", "md"));
        assert!(!is_remote_image_doc_kind("epub", "md"));
        assert!(!is_remote_image_doc_kind("image", "png"));
    }

    #[test]
    fn allows_only_strict_raster_image_mimes_and_rejects_svg_or_html() {
        assert_eq!(
            validate_raster_mime("image/png; charset=utf-8").unwrap(),
            "image/png"
        );
        assert_eq!(validate_raster_mime("IMAGE/JPEG").unwrap(), "image/jpeg");
        assert_eq!(validate_raster_mime("image/webp").unwrap(), "image/webp");
        assert_eq!(validate_raster_mime("image/avif").unwrap(), "image/avif");
        assert!(validate_raster_mime("image/svg+xml").is_err());
        assert!(validate_raster_mime("text/html").is_err());
        assert!(validate_raster_mime("application/octet-stream").is_err());
    }
}
