use crate::remote_image::{ensure_remote_image_doc, fetch_allowed_remote_image};
use crate::state::AppState;
use omniview_core::{
    exposed_asset_error, AppError, AssetHeadPayload, AssetRangeOutcome, ByteRangeSpec,
    MAX_CANVAS_MANAGED_ATTACHMENT_BYTES,
};
use std::sync::Arc;
use tauri::{http::Response, Manager, UriSchemeContext, UriSchemeResponder};

fn empty_404() -> Response<Vec<u8>> {
    Response::builder()
        .status(404)
        .body(Vec::<u8>::new())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

/// Asset reads cannot return the structured AppError envelope. Preserve only
/// allow-listed reasons (blocked source 409, PDF region-copy 403/413/400) so
/// fetch-based viewers can react; all other failures remain an opaque 404.
fn asset_error_response(err: &AppError) -> Response<Vec<u8>> {
    let Some((reason, status)) = exposed_asset_error(err) else {
        return empty_404();
    };
    Response::builder()
        .status(status)
        .header("X-Omniview-Error-Reason", reason)
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Expose-Headers", "X-Omniview-Error-Reason")
        .header("Cache-Control", "no-store")
        .body(Vec::<u8>::new())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

/// Sanitized SVG is inert markup, but serve it sandboxed anyway: if an
/// asset URL is ever navigated to as a document instead of loaded via
/// `<img>`, no script or external resource may run/load from it.
/// `style-src 'unsafe-inline'` and `img-src data:` preserve Illustrator
/// `<style>` blocks, inline `style="..."`, and sanitized base64 raster embeds.
fn svg_asset_csp(mime: &str) -> Option<&'static str> {
    (mime == "image/svg+xml")
        .then_some("default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox")
}

fn is_internal_only_asset_path(path: &str) -> bool {
    let trimmed = path.trim_start_matches('/');
    let mut segs = trimmed.split('/');
    matches!(
        (segs.next(), segs.next(), segs.next()),
        (Some("pdf"), Some(doc_id), Some("print" | "attachment")) if !doc_id.is_empty()
    )
}

fn has_session_nonce(query: Option<&str>) -> bool {
    query.is_some_and(|q| {
        q.split('&')
            .any(|pair| pair.strip_prefix("s=").is_some_and(|val| !val.is_empty()))
    })
}

fn asset_cache_control(path: &str, query: Option<&str>) -> &'static str {
    let trimmed = path.trim_end_matches('/');
    // Region-copy rasters must reflect the current source/permissions.
    let region_copy = query.is_some_and(|q| q.split('&').any(|pair| pair == "purpose=region-copy"));
    if region_copy
        || trimmed.ends_with("/docx-html")
        || trimmed.ends_with("/md-html")
        || trimmed.contains("/md-source/")
        || trimmed.contains("/csv-window/")
        || trimmed.contains("/diff-window/")
        || trimmed.starts_with("/notes/")
        || !has_session_nonce(query)
    {
        "no-store"
    } else {
        "private, max-age=300"
    }
}

fn parse_remote_image_query(query: Option<&str>) -> Option<(u64, String)> {
    let q = query?;
    let dummy =
        tauri::Url::parse(&format!("http://omniview-asset.localhost/remote-img?{q}")).ok()?;
    let mut doc_id: Option<u64> = None;
    let mut url: Option<String> = None;
    for (k, v) in dummy.query_pairs() {
        match k.as_ref() {
            "doc_id" => doc_id = v.parse::<u64>().ok(),
            "url" if !v.is_empty() => {
                url = Some(v.into_owned());
            }
            _ => {}
        }
    }
    Some((doc_id?, url?))
}

pub(crate) fn handle_asset_protocol<R: tauri::Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: tauri::http::Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let path = request.uri().path().to_string();
    if is_internal_only_asset_path(&path) {
        responder.respond(empty_404());
        return;
    }
    if let Some((id, _)) = omniview_engine::engine::explorer::parse_explorer_thumb_route(&path) {
        let state = ctx.app_handle().state::<AppState>();
        if !state
            .window_registry
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .owns_explorer(
                ctx.webview_label(),
                crate::window_registry::ExplorerResource::Snapshot(id),
            )
        {
            responder.respond(empty_404());
            return;
        }
    }
    let query = request.uri().query().map(ToString::to_string);
    if path.trim_end_matches('/') == "/remote-img" {
        // The proxy URL carries a guessable doc_id, so every layer re-checks: GET only, the
        // document must currently be an open Markdown document, and the fetch itself verifies
        // per-host consent. No CORS header is emitted: an <img> load needs none, and
        // `Access-Control-Allow-Origin: *` would let any origin read proxied bytes.
        if request.method() != tauri::http::Method::GET {
            responder.respond(empty_404());
            return;
        }
        let Some((doc_id, remote_url)) = parse_remote_image_query(query.as_deref()) else {
            responder.respond(empty_404());
            return;
        };
        let state = ctx.app_handle().state::<AppState>();
        if ensure_remote_image_doc(&state.engine, doc_id).is_err() {
            responder.respond(empty_404());
            return;
        }
        let allowlist = Arc::clone(&state.remote_image_allowlist);
        tauri::async_runtime::spawn_blocking(move || {
            let resp = match fetch_allowed_remote_image(&allowlist, doc_id, &remote_url) {
                Ok(payload) => Response::builder()
                    .status(200)
                    .header("Content-Type", payload.mime)
                    .header("X-Content-Type-Options", "nosniff")
                    .header("Content-Security-Policy", "default-src 'none'; sandbox")
                    .header("Cache-Control", "no-store")
                    .body(payload.bytes.to_vec())
                    .unwrap_or_else(|_| Response::new(Vec::new())),
                Err(_) => empty_404(),
            };
            responder.respond(resp);
        });
        return;
    }
    let cache_control = asset_cache_control(&path, query.as_deref());
    let is_head = request.method() == tauri::http::Method::HEAD;
    let range_header = request
        .headers()
        .get("range")
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string);
    let engine = Arc::clone(&ctx.app_handle().state::<AppState>().engine);
    tauri::async_runtime::spawn_blocking(move || {
        if is_head {
            if let Some(res) = engine.stat_asset_uri(&path, query.as_deref()) {
                responder.respond(build_asset_head_response(res, cache_control));
                return;
            }
            let resp = match engine.read_asset_uri(&path, query.as_deref()) {
                Some(Ok(asset)) => {
                    let mut builder = Response::builder()
                        .status(200)
                        .header("Content-Type", asset.mime)
                        .header("Accept-Ranges", "bytes")
                        .header("Content-Length", asset.bytes.len().to_string())
                        .header("Access-Control-Allow-Origin", "*")
                        .header("Cache-Control", cache_control);
                    if let Some(csp) = svg_asset_csp(asset.mime) {
                        builder = builder
                            .header("Content-Security-Policy", csp)
                            .header("X-Content-Type-Options", "nosniff");
                    }
                    builder
                        .body(Vec::new())
                        .unwrap_or_else(|_| Response::new(Vec::new()))
                }
                Some(Err(err)) => asset_error_response(&err),
                None => empty_404(),
            };
            responder.respond(resp);
            return;
        }
        let parsed_range = range_header
            .as_deref()
            .map(parse_byte_range_header)
            .unwrap_or(ParsedRangeHeader::Ignore);
        if matches!(parsed_range, ParsedRangeHeader::Invalid) {
            responder.respond(epub_416_response(None));
            return;
        }
        if let ParsedRangeHeader::Valid(spec) = parsed_range {
            if let Some(res) = engine.read_asset_uri_range(&path, query.as_deref(), spec) {
                let resp = build_asset_range_response(res, cache_control);
                responder.respond(resp);
                return;
            }
        }
        // Unranged GET on a large Linked asset (>64 MiB): refuse with 413 instead of returning
        // an unsolicited 206 Partial Content (RFC 9110 §15.3.7). Ranged requests stream via 206 above.
        if let Some(Ok(head)) = engine.stat_asset_uri(&path, query.as_deref()) {
            if head.total_bytes > MAX_CANVAS_MANAGED_ATTACHMENT_BYTES as u64 {
                let resp = Response::builder()
                    .status(413)
                    .header("Accept-Ranges", "bytes")
                    .header("Content-Length", "0")
                    .header("Access-Control-Allow-Origin", "*")
                    .header("Cache-Control", "no-store")
                    .body(Vec::new())
                    .unwrap_or_else(|_| Response::new(Vec::new()));
                responder.respond(resp);
                return;
            }
        }
        let resp = match engine.read_asset_uri(&path, query.as_deref()) {
            Some(Ok(asset)) => {
                let mut builder = Response::builder()
                    .status(200)
                    .header("Content-Type", asset.mime)
                    .header("Accept-Ranges", "bytes")
                    .header("Content-Length", asset.bytes.len().to_string())
                    .header("Access-Control-Allow-Origin", "*")
                    .header("Cache-Control", cache_control);
                if let Some(csp) = svg_asset_csp(asset.mime) {
                    builder = builder
                        .header("Content-Security-Policy", csp)
                        .header("X-Content-Type-Options", "nosniff");
                }
                builder
                    .body(asset.bytes.to_vec())
                    .unwrap_or_else(|_| Response::new(Vec::new()))
            }
            Some(Err(err)) => asset_error_response(&err),
            None => empty_404(),
        };
        responder.respond(resp);
    });
}

fn build_asset_head_response(
    result: Result<AssetHeadPayload, AppError>,
    cache_control: &'static str,
) -> Response<Vec<u8>> {
    match result {
        Ok(head) => {
            let mut builder = Response::builder()
                .status(200)
                .header("Content-Type", head.mime)
                .header("Accept-Ranges", "bytes")
                .header("Content-Length", head.total_bytes.to_string())
                .header("Access-Control-Allow-Origin", "*")
                .header("X-Content-Type-Options", "nosniff")
                .header("Cache-Control", cache_control);
            if let Some(csp) = svg_asset_csp(head.mime) {
                builder = builder.header("Content-Security-Policy", csp);
            }
            builder
                .body(Vec::new())
                .unwrap_or_else(|_| Response::new(Vec::new()))
        }
        Err(err) => asset_error_response(&err),
    }
}

fn build_asset_range_response(
    result: Result<AssetRangeOutcome, AppError>,
    cache_control: &'static str,
) -> Response<Vec<u8>> {
    match result {
        Ok(AssetRangeOutcome::Satisfied(range)) => {
            let len = range.bytes.len();
            let mut builder = Response::builder()
                .status(206)
                .header("Content-Type", range.mime)
                .header("Accept-Ranges", "bytes")
                .header(
                    "Content-Range",
                    format!("bytes {}-{}/{}", range.start, range.end, range.total),
                )
                .header("Content-Length", len.to_string())
                .header("Access-Control-Allow-Origin", "*")
                .header("X-Content-Type-Options", "nosniff")
                .header("Cache-Control", cache_control);
            if let Some(csp) = svg_asset_csp(range.mime) {
                builder = builder.header("Content-Security-Policy", csp);
            }
            builder
                .body(range.bytes)
                .unwrap_or_else(|_| Response::new(Vec::new()))
        }
        Ok(AssetRangeOutcome::Unsatisfiable { total }) => epub_416_response(Some(total)),
        Err(err) => asset_error_response(&err),
    }
}

enum ParsedRangeHeader {
    /// RFC 9110 §14.1.2: unknown range units must be ignored (serve 200 OK).
    Ignore,
    /// `bytes=` header was present but malformed or unsatisfiable (e.g. `bytes=-0`).
    Invalid,
    Valid(ByteRangeSpec),
}

/// Parses a `Range` header into a spec without knowing the asset length,
/// so the engine can serve the slice without materializing the whole asset
/// (EPUB-09). Multi-range falls back to the first range, as before.
fn parse_byte_range_header(header_val: &str) -> ParsedRangeHeader {
    let trimmed = header_val.trim();
    let Some(spec) = trimmed.strip_prefix("bytes=") else {
        return ParsedRangeHeader::Ignore;
    };
    let Some(first) = spec.split(',').next().map(str::trim) else {
        return ParsedRangeHeader::Invalid;
    };
    let Some((start_str, end_str)) = first.split_once('-') else {
        return ParsedRangeHeader::Invalid;
    };
    let start_s = start_str.trim();
    let end_s = end_str.trim();
    if start_s.is_empty() {
        let Ok(suffix) = end_s.parse::<u64>() else {
            return ParsedRangeHeader::Invalid;
        };
        return if suffix > 0 {
            ParsedRangeHeader::Valid(ByteRangeSpec::Suffix(suffix))
        } else {
            ParsedRangeHeader::Invalid
        };
    }
    let Ok(start) = start_s.parse::<u64>() else {
        return ParsedRangeHeader::Invalid;
    };
    let end = if end_s.is_empty() {
        None
    } else {
        let Ok(parsed_end) = end_s.parse::<u64>() else {
            return ParsedRangeHeader::Invalid;
        };
        Some(parsed_end)
    };
    ParsedRangeHeader::Valid(ByteRangeSpec::From { start, end })
}

#[cfg(test)]
fn parse_byte_range_spec(header_val: &str) -> Option<ByteRangeSpec> {
    match parse_byte_range_header(header_val) {
        ParsedRangeHeader::Valid(spec) => Some(spec),
        ParsedRangeHeader::Ignore | ParsedRangeHeader::Invalid => None,
    }
}

fn epub_416_response(total: Option<u64>) -> Response<Vec<u8>> {
    let content_range = match total {
        Some(n) => format!("bytes */{n}"),
        None => "bytes */*".to_string(),
    };
    Response::builder()
        .status(416)
        .header("Content-Range", content_range)
        .header("Access-Control-Allow-Origin", "*")
        .header("Cache-Control", "no-store")
        .body(Vec::new())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn epub_csp_for_mime(mime: &str) -> &'static str {
    if mime == "image/svg+xml" {
        "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox"
    } else {
        "default-src 'none'; script-src 'none';"
    }
}

fn parse_byte_range(header_val: &str, total_len: usize) -> Option<(usize, usize)> {
    if total_len == 0 {
        return None;
    }
    let spec = header_val.trim().strip_prefix("bytes=")?;
    // Handle single byte range; multi-range falls back to first range safely
    let first = spec.split(',').next()?.trim();
    let (start_str, end_str) = first.split_once('-')?;
    let start_s = start_str.trim();
    let end_s = end_str.trim();
    if start_s.is_empty() {
        let suffix: usize = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix);
        return Some((start, total_len - 1));
    }
    let start: usize = start_s.parse().ok()?;
    if start >= total_len {
        return None;
    }
    let end = if end_s.is_empty() {
        total_len - 1
    } else {
        end_s.parse::<usize>().ok()?.min(total_len - 1)
    };
    if end < start {
        None
    } else {
        Some((start, end))
    }
}

/// Chapter parts (`?ov=body` / `?ov=css`, ADR-006) and nonce-less resources are never cached:
/// document ids restart at 1 after a relaunch, so a cached part or image could belong to another book.
fn epub_cache_control(query: Option<&str>) -> &'static str {
    let is_chapter_part = query.is_some_and(|q| q.split('&').any(|pair| pair.starts_with("ov=")));
    if is_chapter_part || !has_session_nonce(query) {
        "no-store"
    } else {
        "private, max-age=300"
    }
}

pub(crate) fn handle_epub_protocol<R: tauri::Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: tauri::http::Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let path = request.uri().path().to_string();
    let query = request.uri().query().map(ToString::to_string);
    let range_header = request
        .headers()
        .get("range")
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string);
    let engine = Arc::clone(&ctx.app_handle().state::<AppState>().engine);
    tauri::async_runtime::spawn_blocking(move || {
        let cache_control = epub_cache_control(query.as_deref());
        let parsed_range = range_header
            .as_deref()
            .map(parse_byte_range_header)
            .unwrap_or(ParsedRangeHeader::Ignore);
        if matches!(parsed_range, ParsedRangeHeader::Invalid) {
            responder.respond(epub_416_response(None));
            return;
        }
        // Bounded range path (EPUB-09): large media entries are inflated
        // only up to the requested slice. `None` (chapter parts, obfuscated
        // fonts) falls through to the full read below.
        if let ParsedRangeHeader::Valid(spec) = parsed_range {
            match engine.read_epub_asset_range(&path, query.as_deref(), spec) {
                Some(Some(Ok(AssetRangeOutcome::Satisfied(range)))) => {
                    let len = range.bytes.len();
                    let mut builder = Response::builder()
                        .status(206)
                        .header("Content-Type", range.mime)
                        .header("Accept-Ranges", "bytes")
                        .header(
                            "Content-Range",
                            format!("bytes {}-{}/{}", range.start, range.end, range.total),
                        )
                        .header("Content-Length", len.to_string())
                        .header("Access-Control-Allow-Origin", "*")
                        .header("Content-Security-Policy", epub_csp_for_mime(range.mime))
                        .header("Cache-Control", cache_control);
                    if range.mime == "image/svg+xml" {
                        builder = builder.header("X-Content-Type-Options", "nosniff");
                    }
                    let resp = builder
                        .body(range.bytes)
                        .unwrap_or_else(|_| Response::new(Vec::new()));
                    responder.respond(resp);
                    return;
                }
                Some(Some(Ok(AssetRangeOutcome::Unsatisfiable { total }))) => {
                    responder.respond(epub_416_response(Some(total)));
                    return;
                }
                Some(Some(Err(err))) => {
                    responder.respond(asset_error_response(&err));
                    return;
                }
                Some(None) | None => {}
            }
        }
        let resp = match engine.read_epub_asset_path(&path, query.as_deref()) {
            Some(Ok(asset)) => {
                let total = asset.bytes.len();
                let range_opt = match parsed_range {
                    ParsedRangeHeader::Valid(_) => range_header.as_deref(),
                    ParsedRangeHeader::Ignore | ParsedRangeHeader::Invalid => None,
                };
                if let Some(rh) = range_opt {
                    if let Some((start, end)) = parse_byte_range(rh, total) {
                        let slice = asset.bytes[start..=end].to_vec();
                        let mut builder = Response::builder()
                            .status(206)
                            .header("Content-Type", asset.mime)
                            .header("Accept-Ranges", "bytes")
                            .header("Content-Range", format!("bytes {start}-{end}/{total}"))
                            .header("Content-Length", slice.len().to_string())
                            .header("Access-Control-Allow-Origin", "*")
                            .header("Content-Security-Policy", epub_csp_for_mime(asset.mime))
                            .header("Cache-Control", cache_control);
                        if asset.mime == "image/svg+xml" {
                            builder = builder.header("X-Content-Type-Options", "nosniff");
                        }
                        builder
                            .body(slice)
                            .unwrap_or_else(|_| Response::new(Vec::new()))
                    } else {
                        epub_416_response(Some(total as u64))
                    }
                } else {
                    let mut builder = Response::builder()
                        .status(200)
                        .header("Content-Type", asset.mime)
                        .header("Accept-Ranges", "bytes")
                        .header("Content-Length", total.to_string())
                        .header("Access-Control-Allow-Origin", "*")
                        .header("Content-Security-Policy", epub_csp_for_mime(asset.mime))
                        .header("Cache-Control", cache_control);
                    if asset.mime == "image/svg+xml" {
                        builder = builder.header("X-Content-Type-Options", "nosniff");
                    }
                    builder
                        .body(asset.bytes.to_vec())
                        .unwrap_or_else(|_| Response::new(Vec::new()))
                }
            }
            Some(Err(err)) => asset_error_response(&err),
            None => empty_404(),
        };
        responder.respond(resp);
    });
}

#[cfg(test)]
mod tests {
    use super::{
        asset_cache_control, asset_error_response, build_asset_head_response,
        build_asset_range_response, epub_cache_control, is_internal_only_asset_path,
        parse_byte_range, parse_byte_range_spec, parse_remote_image_query, svg_asset_csp,
    };
    use omniview_core::{AppError, AssetHeadPayload, AssetRangeOutcome, ByteRangeSpec};

    #[test]
    fn blocks_internal_pdf_print_and_attachment_protocol_routes() {
        assert!(is_internal_only_asset_path("/pdf/1/print/page/0"));
        assert!(is_internal_only_asset_path("/pdf/1/attachment/0"));
        assert!(is_internal_only_asset_path("pdf/42/attachment/2"));

        assert!(!is_internal_only_asset_path("/pdf/1/page/0"));
        assert!(!is_internal_only_asset_path("/image/1/full"));
        assert!(!is_internal_only_asset_path("/pdf//attachment/0"));
    }

    #[test]
    fn svg_assets_are_served_sandboxed() {
        assert_eq!(
            svg_asset_csp("image/svg+xml"),
            Some("default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox")
        );
        assert_eq!(svg_asset_csp("image/png"), None);
        assert_eq!(svg_asset_csp("text/html"), None);
    }

    #[test]
    fn range_header_distinguishes_unknown_unit_from_invalid_bytes_and_416_has_cors() {
        assert!(matches!(
            super::parse_byte_range_header("items=0-9"),
            super::ParsedRangeHeader::Ignore
        ));
        assert!(matches!(
            super::parse_byte_range_header("bytes=-0"),
            super::ParsedRangeHeader::Invalid
        ));
        assert!(matches!(
            super::parse_byte_range_header("bytes=bad"),
            super::ParsedRangeHeader::Invalid
        ));
        let resp = super::epub_416_response(Some(1024));
        assert_eq!(resp.status(), 416);
        assert_eq!(
            resp.headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("*")
        );
        assert_eq!(
            resp.headers()
                .get("cache-control")
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        assert_eq!(
            resp.headers()
                .get("content-range")
                .and_then(|v| v.to_str().ok()),
            Some("bytes */1024")
        );
    }

    #[test]
    fn asset_errors_expose_only_blocked_source_reasons() {
        for reason in [
            "source_changed",
            "missing",
            "sharing_violation",
            "access_denied",
        ] {
            let resp = asset_error_response(&AppError::resource_status_error(reason, true));
            assert_eq!(resp.status(), 409);
            assert_eq!(
                resp.headers()
                    .get("x-omniview-error-reason")
                    .and_then(|v| v.to_str().ok()),
                Some(reason)
            );
            assert_eq!(
                resp.headers()
                    .get("cache-control")
                    .and_then(|v| v.to_str().ok()),
                Some("no-store")
            );
        }
        let resp = asset_error_response(&AppError::resource_status_error("io_error", true));
        assert_eq!(resp.status(), 404);
        assert!(resp.headers().get("x-omniview-error-reason").is_none());
        for (reason, status) in [
            ("pdf_copy_restricted", 403),
            ("pdf_region_over_budget", 413),
            ("pdf_region_invalid_params", 400),
        ] {
            let resp = asset_error_response(&AppError::resource_status_error(reason, true));
            assert_eq!(resp.status(), status);
            assert_eq!(
                resp.headers()
                    .get("x-omniview-error-reason")
                    .and_then(|v| v.to_str().ok()),
                Some(reason)
            );
        }
    }

    #[test]
    fn never_caches_rendered_html_asset_routes() {
        assert_eq!(
            asset_cache_control("/text/1/md-source/80/0/80", Some("s=nonce1")),
            "no-store"
        );
        assert_eq!(asset_cache_control("/office/1/docx-html", None), "no-store");
        assert_eq!(
            asset_cache_control("/office/1/docx-html", Some("s=nonce1")),
            "no-store"
        );
        assert_eq!(
            asset_cache_control("/text/1/md-html", Some("s=nonce1")),
            "no-store"
        );
        assert_eq!(
            asset_cache_control("/office/1/media/img_1", None),
            "no-store"
        );
        assert_eq!(
            asset_cache_control("/office/1/media/img_1", Some("s=")),
            "no-store"
        );
        assert_eq!(
            asset_cache_control("/office/1/media/img_1", Some("s=nonce1")),
            "private, max-age=300"
        );
        assert_eq!(
            asset_cache_control("/pdf/1/page/0", Some("scale=1.0&s=nonce1")),
            "private, max-age=300"
        );
        assert_eq!(
            asset_cache_control(
                "/pdf/1/page/0",
                Some("scale=4.17&purpose=region-copy&s=nonce1")
            ),
            "no-store"
        );
        assert_eq!(
            asset_cache_control("/notes/p1/att/a1", Some("s=nonce1")),
            "no-store"
        );
    }

    #[test]
    fn never_caches_chapter_parts() {
        assert_eq!(epub_cache_control(Some("ov=body")), "no-store");
        assert_eq!(epub_cache_control(Some("v=1&ov=css&s=nonce1")), "no-store");
        assert_eq!(epub_cache_control(None), "no-store");
        assert_eq!(epub_cache_control(Some("cov=1")), "no-store");
        assert_eq!(epub_cache_control(Some("s=")), "no-store");
        assert_eq!(epub_cache_control(Some("s=nonce1")), "private, max-age=300");
    }

    #[test]
    fn parses_http_byte_ranges_for_media_seeking() {
        assert_eq!(parse_byte_range("bytes=0-99", 1000), Some((0, 99)));
        assert_eq!(parse_byte_range("bytes=500-", 1000), Some((500, 999)));
        assert_eq!(parse_byte_range("bytes=-200", 1000), Some((800, 999)));
        assert_eq!(parse_byte_range("bytes=1000-1200", 1000), None);
        assert_eq!(parse_byte_range("bytes=500-200", 1000), None);
    }

    #[test]
    fn parses_byte_range_specs_without_total_length() {
        assert_eq!(
            parse_byte_range_spec("bytes=0-99"),
            Some(ByteRangeSpec::From {
                start: 0,
                end: Some(99)
            })
        );
        assert_eq!(
            parse_byte_range_spec("bytes=500-"),
            Some(ByteRangeSpec::From {
                start: 500,
                end: None
            })
        );
        assert_eq!(
            parse_byte_range_spec("bytes=-200"),
            Some(ByteRangeSpec::Suffix(200))
        );
        // Multi-range keeps the first range, matching the slicing fallback.
        assert_eq!(
            parse_byte_range_spec("bytes=0-9,20-29"),
            Some(ByteRangeSpec::From {
                start: 0,
                end: Some(9)
            })
        );
        assert_eq!(parse_byte_range_spec("bytes=-0"), None);
        assert_eq!(parse_byte_range_spec("items=0-9"), None);
        assert_eq!(parse_byte_range_spec("bytes=abc-def"), None);
    }

    #[test]
    fn parses_remote_img_proxy_query_params() {
        assert_eq!(
            parse_remote_image_query(Some(
                "doc_id=42&url=https%3A%2F%2Fcdn.example.com%2Fa.png%3Fw%3D800"
            )),
            Some((42, "https://cdn.example.com/a.png?w=800".to_string()))
        );
        assert!(parse_remote_image_query(Some("doc_id=bad&url=https://a.com/a.png")).is_none());
        assert!(parse_remote_image_query(Some("doc_id=42&url=")).is_none());
        assert!(parse_remote_image_query(None).is_none());
    }

    #[test]
    fn builds_206_and_416_responses_for_asset_ranges() {
        let ok = build_asset_range_response(
            Ok(AssetRangeOutcome::Satisfied(
                omniview_core::AssetRangePayload {
                    bytes: b"0123".to_vec(),
                    mime: "video/mp4",
                    total: 16,
                    start: 0,
                    end: 3,
                },
            )),
            "no-store",
        );
        assert_eq!(ok.status(), 206);
        assert_eq!(ok.headers().get("content-range").unwrap(), "bytes 0-3/16");
        assert_eq!(ok.headers().get("accept-ranges").unwrap(), "bytes");
        assert_eq!(ok.headers().get("content-length").unwrap(), "4");
        assert_eq!(ok.body().as_slice(), b"0123");

        let oob = build_asset_range_response(
            Ok(AssetRangeOutcome::Unsatisfiable { total: 16 }),
            "no-store",
        );
        assert_eq!(oob.status(), 416);
        assert_eq!(oob.headers().get("content-range").unwrap(), "bytes */16");
    }

    #[test]
    fn builds_head_response_for_large_linked_video() {
        let resp = build_asset_head_response(
            Ok(AssetHeadPayload {
                mime: "video/mp4",
                total_bytes: 100 * 1024 * 1024,
            }),
            "no-store",
        );
        assert_eq!(resp.status(), 200);
        assert_eq!(resp.headers().get("content-type").unwrap(), "video/mp4");
        assert_eq!(resp.headers().get("accept-ranges").unwrap(), "bytes");
        assert_eq!(resp.headers().get("content-length").unwrap(), "104857600");
        assert!(resp.body().is_empty());
    }
}
