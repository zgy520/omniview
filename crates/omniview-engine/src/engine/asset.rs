use super::explorer::parse_explorer_thumb_route;
use super::OmniViewEngine;
use omniview_core::{AppError, AssetHeadPayload, AssetPayload, AssetRangeOutcome, ByteRangeSpec};

/// Parses an `omniview-asset://` path into `(expected_viewer_kind, doc_id, sub_path)`.
/// Format-agnostic: the kernel never parses format-specific sub-paths or query parameters.
pub fn parse_asset_uri_path(path: &str) -> Option<(String, u64, String)> {
    let parts: Vec<&str> = path
        .trim_start_matches('/')
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    if parts.len() < 3 {
        return None;
    }
    let kind_seg = parts[0];
    let doc_id = parts[1].parse::<u64>().ok()?;
    let rest = parts[2..].join("/");
    if rest.trim().is_empty() {
        return None;
    }
    if kind_seg == "md-img" {
        return Some(("text".to_string(), doc_id, format!("md-img/{rest}")));
    }
    Some((kind_seg.to_string(), doc_id, rest))
}

/// Parses an `omniview-epub://` resource path into `(doc_id, internal_path)`.
pub fn parse_epub_resource_route(path: &str) -> Option<(u64, String)> {
    let trimmed = path.trim_start_matches('/');
    let (id_part, internal_path) = trimmed.split_once('/')?;
    let doc_id = id_part.parse::<u64>().ok()?;
    if internal_path.trim().is_empty() {
        return None;
    }
    Some((doc_id, internal_path.to_string()))
}

fn extract_request_id(query: Option<&str>) -> u64 {
    let Some(q) = query else {
        return 0;
    };
    for pair in q.split('&') {
        if let Some(("req", v)) = pair.split_once('=') {
            if let Ok(parsed) = v.parse::<u64>() {
                return parsed;
            }
        }
    }
    0
}

impl OmniViewEngine {
    pub fn read_doc_asset(
        &self,
        doc_id: u64,
        sub_path: &str,
        query: Option<&str>,
        request_id: u64,
    ) -> Result<AssetPayload, AppError> {
        let call = self.begin_doc_call(doc_id, request_id, None)?;
        let provider = call
            .session
            .as_asset_provider()
            .ok_or_else(AppError::unsupported_format)?;
        let ctx = self.invoke_context(doc_id, &call.uri, request_id, call.cancel);
        provider.read_asset(sub_path, query, &ctx)
    }

    pub fn read_asset_uri(
        &self,
        path: &str,
        query: Option<&str>,
    ) -> Option<Result<AssetPayload, AppError>> {
        // EXP-13 explorer thumbnails: snapshot-constrained, no doc_id.
        if let Some((snapshot_id, view_index)) = parse_explorer_thumb_route(path) {
            return Some(self.read_explorer_thumbnail(snapshot_id, view_index));
        }
        // P2-06 notes CAS / linked media assets.
        if let Some((page_id, att_id)) = super::notes::parse_notes_asset_route(path) {
            return Some(self.read_notes_asset(&page_id, &att_id));
        }
        let (expected_kind, doc_id, sub_path) = parse_asset_uri_path(path)?;
        let request_id = extract_request_id(query);
        let res = (|| {
            let call = self.begin_doc_call(doc_id, request_id, Some(&expected_kind))?;
            let provider = call
                .session
                .as_asset_provider()
                .ok_or_else(AppError::unsupported_format)?;
            let ctx = self.invoke_context(doc_id, &call.uri, request_id, call.cancel);
            provider.read_asset(&sub_path, query, &ctx)
        })();
        Some(res)
    }

    /// Reads `omniview-epub://<doc_id>/<path>[?query]`. The query is passed to the EPUB session
    /// untouched (e.g. `ov=body` / `ov=css` for chapter parts, ADR-006).
    pub fn read_epub_asset_path(
        &self,
        path: &str,
        query: Option<&str>,
    ) -> Option<Result<AssetPayload, AppError>> {
        let (doc_id, internal_path) = parse_epub_resource_route(path)?;
        let res = (|| {
            let call = self.begin_doc_call(doc_id, 0, Some("epub"))?;
            let provider = call
                .session
                .as_asset_provider()
                .ok_or_else(AppError::unsupported_format)?;
            let ctx = self.invoke_context(doc_id, &call.uri, 0, call.cancel);
            provider.read_asset(&internal_path, query, &ctx)
        })();
        Some(res)
    }

    /// Bounded byte-range variant of [`OmniViewEngine::read_epub_asset_path`]
    /// for media seeking (EPUB-09). Outer `None`: not an EPUB route. Inner
    /// `None`: the session does not serve this asset by range; the shell
    /// falls back to the full read and slices.
    pub fn read_epub_asset_range(
        &self,
        path: &str,
        query: Option<&str>,
        range: ByteRangeSpec,
    ) -> Option<Option<Result<AssetRangeOutcome, AppError>>> {
        let (doc_id, internal_path) = parse_epub_resource_route(path)?;
        let call = match self.begin_doc_call(doc_id, 0, Some("epub")) {
            Ok(call) => call,
            Err(err) => return Some(Some(Err(err))),
        };
        let Some(provider) = call.session.as_asset_provider() else {
            return Some(Some(Err(AppError::unsupported_format())));
        };
        let ctx = self.invoke_context(doc_id, &call.uri, 0, call.cancel);
        Some(provider.read_asset_range(&internal_path, query, range, &ctx))
    }

    /// Metadata-only lookup for HTTP `HEAD` and bounded streaming decisions on large assets.
    pub fn stat_asset_uri(
        &self,
        path: &str,
        _query: Option<&str>,
    ) -> Option<Result<AssetHeadPayload, AppError>> {
        if let Some((page_id, att_id)) = super::notes::parse_notes_asset_route(path) {
            return Some(self.stat_notes_asset(&page_id, &att_id));
        }
        None
    }

    /// Bounded byte-range read for `omniview-asset://` routes (currently `/notes/<page_id>/att/<att_id>`).
    pub fn read_asset_uri_range(
        &self,
        path: &str,
        _query: Option<&str>,
        range: ByteRangeSpec,
    ) -> Option<Result<AssetRangeOutcome, AppError>> {
        if let Some((page_id, att_id)) = super::notes::parse_notes_asset_route(path) {
            return Some(self.read_notes_asset_range(&page_id, &att_id, range));
        }
        None
    }
}

#[cfg(test)]
mod asset_tests {
    use super::*;

    #[test]
    fn parses_generic_asset_and_epub_routes() {
        assert_eq!(
            parse_asset_uri_path("/image/7/raw"),
            Some(("image".into(), 7, "raw".into()))
        );
        assert_eq!(
            parse_asset_uri_path("/image/7/tile/2/3/4"),
            Some(("image".into(), 7, "tile/2/3/4".into()))
        );
        assert_eq!(
            parse_asset_uri_path("/office/5/media/img1.png"),
            Some(("office".into(), 5, "media/img1.png".into()))
        );
        assert_eq!(
            parse_asset_uri_path("/md-img/9/assets/pic.png"),
            Some(("text".into(), 9, "md-img/assets/pic.png".into()))
        );
        assert_eq!(
            parse_asset_uri_path("/pdf/12/page/3"),
            Some(("pdf".into(), 12, "page/3".into()))
        );
        assert_eq!(
            parse_epub_resource_route("/4/OEBPS/images/cover.jpg"),
            Some((4, "OEBPS/images/cover.jpg".into()))
        );
        assert_eq!(parse_epub_resource_route("/4/"), None);
        assert_eq!(parse_asset_uri_path("/onlyone"), None);
    }
}
