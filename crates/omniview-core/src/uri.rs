use crate::error::AppError;
use serde::{Deserialize, Serialize};
use url::Url;

/// Canonical RFC 3986 / 8089 resource identifier (`file://`, `disk://`, `content://`, `https://`, `archive://`).
/// Raw OS paths are forbidden inside core, IPC, UI, and SQLite.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct ResourceUri(String);

impl ResourceUri {
    /// Parses and canonicalizes a resource URI, rejecting path-traversal segments (`..` or encoded `%2e%2e`).
    pub fn parse(raw: &str) -> Result<Self, AppError> {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.contains('\\') {
            return Err(AppError::invalid_uri(raw));
        }

        let lower = trimmed.to_ascii_lowercase();
        // Reject raw or percent-encoded traversal segments before URL normalization masks them.
        if contains_traversal_segment(&lower) {
            return Err(AppError::invalid_uri(raw));
        }

        let parsed = Url::parse(trimmed).map_err(|_| AppError::invalid_uri(raw))?;
        let scheme = parsed.scheme();
        // Reject single-letter pseudo-schemes so Windows drive paths like `D:/...` never pass as URIs.
        if scheme.len() < 2 {
            return Err(AppError::invalid_uri(raw));
        }

        if let Some(segments) = parsed.path_segments() {
            for seg in segments {
                let seg_lower = seg.to_ascii_lowercase();
                if seg_lower == ".."
                    || seg_lower == "%2e%2e"
                    || seg_lower == "%2e."
                    || seg_lower == ".%2e"
                {
                    return Err(AppError::invalid_uri(raw));
                }
            }
        }

        Ok(Self(parsed.into()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn scheme(&self) -> &str {
        self.0.split(':').next().unwrap_or("")
    }

    /// Canonical form of a directory URI (EXP-01): `file:` directories end
    /// with `/`, a Windows drive letter is upper-cased (`file:///d:/x` ->
    /// `file:///D:/x/`), the host (UNC server) is lower-cased, query and
    /// fragment are dropped. The volume root collection ("This PC") is
    /// modelled as `disk://volumes/`; a single volume root keeps its
    /// `file:///D:/` form. Non-`file:`/`disk:` schemes are rejected so a
    /// directory view can never be pointed at a web/archive resource.
    pub fn canonical_directory(&self) -> Result<Self, AppError> {
        let mut url = Url::parse(&self.0).map_err(|_| AppError::invalid_uri(&self.0))?;
        match url.scheme() {
            "file" | "disk" => {}
            _ => return Err(AppError::invalid_uri(&self.0)),
        }
        url.set_query(None);
        url.set_fragment(None);
        if let Some(host) = url.host_str().map(str::to_ascii_lowercase) {
            let _ = url.set_host(Some(&host));
        }
        let mut path = url.path().to_string();
        if url.scheme() == "file" {
            // Upper-case a leading drive letter segment (`/d:/...`).
            let bytes = path.as_bytes();
            if bytes.len() >= 3 && bytes[0] == b'/' && bytes[2] == b':' {
                path.replace_range(1..2, &path[1..2].to_ascii_uppercase());
            }
        }
        if !path.ends_with('/') {
            path.push('/');
        }
        url.set_path(&path);
        ResourceUri::parse(url.as_str())
    }

    /// Logical parent directory of this URI, or `None` at a root
    /// (`file:///`, `file:///D:/`, `file://server/share/`, `disk://volumes/`).
    /// Purely lexical: link targets are not resolved, so "up" from a
    /// directory reached through a link returns to its logical parent.
    pub fn parent_directory(&self) -> Option<Self> {
        let url = Url::parse(&self.0).ok()?;
        let segments: Vec<&str> = url.path_segments()?.filter(|seg| !seg.is_empty()).collect();
        if segments.is_empty() {
            return None;
        }
        let is_drive = segments.first().is_some_and(|seg| is_drive_letter(seg));
        let is_share = url.host_str().is_some_and(|host| !host.is_empty());
        let fixed = usize::from(is_drive || is_share);
        if segments.len() <= fixed {
            return None;
        }
        let kept = &segments[..segments.len() - 1];
        let mut parent = url.clone();
        parent.set_query(None);
        parent.set_fragment(None);
        if kept.is_empty() {
            parent.set_path("/");
        } else {
            parent.set_path(&format!("/{}/", kept.join("/")));
        }
        ResourceUri::parse(parent.as_str()).ok()
    }

    /// Last path segment (directory or file name), percent-decoded for
    /// display. `None` at a root.
    pub fn last_segment(&self) -> Option<String> {
        let url = Url::parse(&self.0).ok()?;
        let seg = url.path_segments()?.rfind(|seg| !seg.is_empty())?;
        Some(percent_decode(seg).unwrap_or_else(|| seg.to_string()))
    }

    /// Resolves a safe relative path (no leading `/`, no scheme, no `..` traversal) against this URI's parent directory.
    pub fn resolve_relative(&self, rel_path: &str) -> Result<Self, AppError> {
        let base = Url::parse(&self.0).map_err(|_| AppError::invalid_uri(&self.0))?;
        join_relative(&base, rel_path)
    }

    /// Like [`Self::resolve_relative`], but against the folder `levels` directories above this
    /// URI's parent directory (`levels = 0` is `resolve_relative`). Only `file:` URIs may climb,
    /// and never past the drive (`file:///D:/`), the network share (`file://server/share/`) or
    /// the root (`file:///`): a climb past it is an error, not clamped to it.
    pub fn resolve_relative_in_ancestor(
        &self,
        levels: usize,
        rel_path: &str,
    ) -> Result<Self, AppError> {
        if levels == 0 {
            return self.resolve_relative(rel_path);
        }
        let base = Url::parse(&self.0).map_err(|_| AppError::invalid_uri(&self.0))?;
        if base.scheme() != "file" {
            return Err(AppError::invalid_uri(rel_path));
        }
        let segments: Vec<&str> = base
            .path_segments()
            .ok_or_else(|| AppError::invalid_uri(&self.0))?
            .collect();
        // The last segment is the file name; the drive letter or the share is kept.
        let dir_segments = segments.len().saturating_sub(1);
        let is_drive = segments.first().is_some_and(|seg| is_drive_letter(seg));
        let is_share = base.host_str().is_some_and(|host| !host.is_empty());
        let fixed = usize::from(is_drive || is_share);
        let climbable = dir_segments.saturating_sub(fixed);
        if levels > climbable {
            return Err(AppError::invalid_uri(rel_path));
        }
        let kept = &segments[..dir_segments - levels];
        let mut ancestor = base.clone();
        ancestor.set_query(None);
        ancestor.set_fragment(None);
        if kept.is_empty() {
            ancestor.set_path("/");
        } else {
            ancestor.set_path(&format!("/{}/", kept.join("/")));
        }
        join_relative(&ancestor, rel_path)
    }
}

/// Joins a safe relative path (see [`ResourceUri::resolve_relative`]) onto `base`.
fn join_relative(base: &Url, rel_path: &str) -> Result<ResourceUri, AppError> {
    let trimmed = rel_path.trim().split(['?', '#']).next().unwrap_or("");
    if trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        // Either a scheme (`file:`, `C:`) or, on NTFS, a named stream (`a.png:x` reads `x` of `a.png`).
        || trimmed.contains(':')
    {
        return Err(AppError::invalid_uri(rel_path));
    }
    let lower = trimmed.to_ascii_lowercase();
    // Encoded separators survive URL joining as part of a single segment, but local adapters
    // decode them into real separators (`..%5C..%5Cx` becomes `..\..\x` on Windows); an encoded
    // `:` likewise becomes a stream separator.
    if contains_traversal_segment(&lower)
        || contains_encoded_separator(&lower)
        || lower.contains("%3a")
    {
        return Err(AppError::invalid_uri(rel_path));
    }
    let joined = base
        .join(trimmed)
        .map_err(|_| AppError::invalid_uri(rel_path))?;
    ResourceUri::parse(joined.as_str())
}

fn percent_decode(seg: &str) -> Option<String> {
    let bytes = seg.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// `C:` as the first path segment of a `file:` URL.
fn is_drive_letter(segment: &str) -> bool {
    let bytes = segment.as_bytes();
    bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn contains_traversal_segment(lower: &str) -> bool {
    lower
        .split(['/', '\\'])
        .any(|seg| seg == ".." || seg == "%2e%2e" || seg == "%2e." || seg == ".%2e")
}

/// Detects percent-encoded `/`, `\` or NUL in an already lower-cased path.
fn contains_encoded_separator(lower: &str) -> bool {
    lower.contains("%2f") || lower.contains("%5c") || lower.contains("%00")
}

/// Normalizes a URI string for case/query/fragment-insensitive identity comparisons:
/// strips `?query` / `#fragment`, lowercases the scheme, and lowercases a Windows
/// single-letter drive prefix (`file:///D:/...` -> `file:///d:/...`).
pub fn normalize_uri_for_compare(raw: &str) -> String {
    let base = raw.split(['?', '#']).next().unwrap_or(raw);
    if let Some(scheme_end) = base.find("://") {
        let scheme = base[..scheme_end].to_ascii_lowercase();
        let rest = &base[scheme_end + 3..];
        if scheme == "file" && rest.len() >= 3 {
            let b = rest.as_bytes();
            if b[0] == b'/' && b[2] == b':' {
                return format!(
                    "{scheme}:///{}{}",
                    rest[1..2].to_ascii_lowercase(),
                    &rest[2..]
                );
            }
        }
        return format!("{scheme}://{rest}");
    }
    base.to_string()
}

/// Returns `true` when `current` equals `target` (ignoring trailing `/` for
/// directories) or lies strictly inside `target` when `is_dir` is `true`.
pub fn uri_matches_target(current: &str, target: &str, is_dir: bool) -> bool {
    let cur_norm = normalize_uri_for_compare(current);
    let tgt_norm = normalize_uri_for_compare(target);
    if is_dir {
        if cur_norm.trim_end_matches('/') == tgt_norm.trim_end_matches('/') {
            return true;
        }
        let prefix = format!("{}/", tgt_norm.trim_end_matches('/'));
        return cur_norm.starts_with(&prefix);
    }
    cur_norm == tgt_norm
}

/// Computes the relocated URI string for `current` when `old_uri` is renamed or
/// moved to `new_uri`. Returns `None` when `current` is unaffected.
pub fn relocate_uri_str(
    current: &str,
    old_uri: &str,
    new_uri: &str,
    is_dir: bool,
) -> Option<String> {
    let cur_norm = normalize_uri_for_compare(current);
    let old_norm = normalize_uri_for_compare(old_uri);
    if is_dir {
        if cur_norm.trim_end_matches('/') == old_norm.trim_end_matches('/') {
            return Some(new_uri.to_string());
        }
        let old_prefix = format!("{}/", old_norm.trim_end_matches('/'));
        if cur_norm.starts_with(&old_prefix) {
            let cur_base = current.split(['?', '#']).next().unwrap_or(current);
            let suffix = cur_base.get(old_prefix.len()..)?;
            return Some(format!("{}/{suffix}", new_uri.trim_end_matches('/')));
        }
        return None;
    }
    (cur_norm == old_norm).then(|| new_uri.to_string())
}

/// Typed wrapper around [`relocate_uri_str`] returning a parsed [`ResourceUri`].
pub fn relocate_uri(
    current: &ResourceUri,
    old_uri: &ResourceUri,
    new_uri: &ResourceUri,
    is_dir: bool,
) -> Option<ResourceUri> {
    if is_dir
        && normalize_uri_for_compare(current.as_str()).trim_end_matches('/')
            == normalize_uri_for_compare(old_uri.as_str()).trim_end_matches('/')
    {
        return Some(new_uri.clone());
    }
    if !is_dir
        && normalize_uri_for_compare(current.as_str())
            == normalize_uri_for_compare(old_uri.as_str())
    {
        return Some(new_uri.clone());
    }
    let relocated = relocate_uri_str(current.as_str(), old_uri.as_str(), new_uri.as_str(), is_dir)?;
    ResourceUri::parse(&relocated).ok()
}

impl TryFrom<String> for ResourceUri {
    type Error = AppError;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::parse(&value)
    }
}

impl From<ResourceUri> for String {
    fn from(uri: ResourceUri) -> Self {
        uri.0
    }
}

impl AsRef<str> for ResourceUri {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorCode;

    #[test]
    fn accepts_valid_windows_file_and_web_uris() {
        let win = ResourceUri::parse("file:///D:/docs/hello%20world/%E4%B8%AD%E6%96%87.txt")
            .expect("valid windows file uri");
        assert_eq!(win.scheme(), "file");

        let web = ResourceUri::parse("https://example.com/docs?page=1").expect("valid https uri");
        assert_eq!(web.scheme(), "https");

        let disk = ResourceUri::parse("disk://volumes").expect("valid disk uri");
        assert_eq!(disk.scheme(), "disk");
    }

    #[test]
    fn rejects_empty_relative_and_traversal_uris() {
        for bad in [
            "",
            "D:\\docs\\file.txt",
            "file:///D:/docs/../secret.txt",
            "file:///D:/docs/%2e%2e/secret.txt",
            "https://example.com/a/%2E./b",
        ] {
            let err = ResourceUri::parse(bad).expect_err("should reject invalid or traversal uri");
            assert_eq!(err.code, ErrorCode::InvalidResourceUri, "input: {bad}");
        }
    }

    #[test]
    fn resolves_safe_relative_paths_and_blocks_traversal() {
        let base =
            ResourceUri::parse("file:///D:/docs/guide/README.md").expect("valid base file uri");
        let resolved = base
            .resolve_relative("./images/diagram.png?v=1#top")
            .expect("should resolve sibling subdir");
        assert_eq!(
            resolved.as_str(),
            "file:///D:/docs/guide/images/diagram.png"
        );

        let spaced = base
            .resolve_relative("assets/my chart.svg")
            .expect("should encode spaces safely");
        assert_eq!(
            spaced.as_str(),
            "file:///D:/docs/guide/assets/my%20chart.svg"
        );

        for bad in [
            "../secret.png",
            "images/../../secret.png",
            "/etc/passwd.png",
            "C:\\Windows\\win.png",
            "",
            "..%5C..%5Csecret.png",
            "..%5c..%5csecret.png",
            "a%2F..%2F..%2Fsecret.png",
            "a%2f..%2f..%2fsecret.png",
            "images%5Cdiagram.png",
            "diagram%00.png",
        ] {
            let err = base
                .resolve_relative(bad)
                .expect_err("should reject traversal or absolute path");
            assert_eq!(err.code, ErrorCode::InvalidResourceUri, "input: {bad}");
        }

        let percent = base
            .resolve_relative("100%25%20done.png")
            .expect("ordinary percent escapes stay allowed");
        assert_eq!(percent.as_str(), "file:///D:/docs/guide/100%25%20done.png");
    }

    #[test]
    fn rejects_colons_that_would_address_ntfs_streams() {
        let base = ResourceUri::parse("file:///D:/docs/README.md").expect("valid base file uri");
        for bad in [
            "img/a.png:hidden.png",
            "img/a:b.png",
            "a.png%3Ab.png",
            "img/a%3ab.png",
        ] {
            let err = base
                .resolve_relative(bad)
                .expect_err("a colon must not reach the local adapter");
            assert_eq!(err.code, ErrorCode::InvalidResourceUri, "input: {bad}");
        }
    }

    #[test]
    fn resolves_in_ancestor_folders_within_the_drive() {
        let base =
            ResourceUri::parse("file:///D:/docs/guide/README.md").expect("valid base file uri");
        let same = base
            .resolve_relative_in_ancestor(0, "img/a.png")
            .expect("level 0 is the document folder");
        assert_eq!(same.as_str(), "file:///D:/docs/guide/img/a.png");
        let parent = base
            .resolve_relative_in_ancestor(1, "assets/my chart.png?v=1#x")
            .expect("one level up");
        assert_eq!(parent.as_str(), "file:///D:/docs/assets/my%20chart.png");
        let drive_root = base
            .resolve_relative_in_ancestor(2, "logo.png")
            .expect("up to the drive root");
        assert_eq!(drive_root.as_str(), "file:///D:/logo.png");

        let err = base
            .resolve_relative_in_ancestor(3, "logo.png")
            .expect_err("past the drive root is not clamped to it");
        assert_eq!(err.code, ErrorCode::InvalidResourceUri);

        // The joined part follows the same rules as `resolve_relative`.
        for bad in [
            "../x.png",
            "a%2F..%2Fx.png",
            "/x.png",
            "a:b.png",
            "..%5Cx.png",
        ] {
            let err = base
                .resolve_relative_in_ancestor(1, bad)
                .expect_err("relative part stays traversal-free");
            assert_eq!(err.code, ErrorCode::InvalidResourceUri, "input: {bad}");
        }
    }

    #[test]
    fn ancestor_climb_stops_at_share_root_and_other_schemes() {
        let unc = ResourceUri::parse("file://server/share/team/notes.md").expect("valid unc uri");
        let parent = unc
            .resolve_relative_in_ancestor(1, "a.png")
            .expect("up to the share root");
        assert_eq!(parent.as_str(), "file://server/share/a.png");
        let err = unc
            .resolve_relative_in_ancestor(2, "a.png")
            .expect_err("never above the share");
        assert_eq!(err.code, ErrorCode::InvalidResourceUri);

        let root_doc = ResourceUri::parse("file:///D:/README.md").expect("valid uri");
        assert!(root_doc.resolve_relative_in_ancestor(1, "a.png").is_err());

        let posix = ResourceUri::parse("file:///home/u/notes.md").expect("valid posix uri");
        let top = posix
            .resolve_relative_in_ancestor(2, "a.png")
            .expect("up to the file system root");
        assert_eq!(top.as_str(), "file:///a.png");
        assert!(posix.resolve_relative_in_ancestor(3, "a.png").is_err());

        let web = ResourceUri::parse("https://example.com/docs/a.md").expect("valid https uri");
        assert!(web.resolve_relative_in_ancestor(0, "a.png").is_ok());
        let err = web
            .resolve_relative_in_ancestor(1, "a.png")
            .expect_err("only file: documents may climb");
        assert_eq!(err.code, ErrorCode::InvalidResourceUri);
    }
    #[test]
    fn canonical_directory_normalizes_drive_slash_and_host() {
        let cases = [
            ("file:///d:/docs", "file:///D:/docs/"),
            ("file:///D:/docs/", "file:///D:/docs/"),
            ("file:///D:", "file:///D:/"),
            ("file://SERVER/Share/dir", "file://server/Share/dir/"),
            ("file:///home/u/a%20b", "file:///home/u/a%20b/"),
            ("disk://volumes", "disk://volumes/"),
        ];
        for (raw, want) in cases {
            let got = ResourceUri::parse(raw)
                .unwrap()
                .canonical_directory()
                .unwrap();
            assert_eq!(got.as_str(), want, "input {raw}");
            // Idempotent.
            assert_eq!(got.canonical_directory().unwrap(), got);
        }
        assert!(ResourceUri::parse("https://example.com/x")
            .unwrap()
            .canonical_directory()
            .is_err());
    }

    #[test]
    fn parent_directory_is_logical_and_stops_at_roots() {
        let p = |raw: &str| {
            ResourceUri::parse(raw)
                .unwrap()
                .parent_directory()
                .map(|u| u.as_str().to_string())
        };
        assert_eq!(p("file:///D:/a/b/").as_deref(), Some("file:///D:/a/"));
        assert_eq!(p("file:///D:/a/").as_deref(), Some("file:///D:/"));
        assert_eq!(p("file:///D:/"), None);
        assert_eq!(p("file:///"), None);
        assert_eq!(p("file:///home/u/").as_deref(), Some("file:///home/"));
        assert_eq!(
            p("file://server/share/dir/").as_deref(),
            Some("file://server/share/")
        );
        assert_eq!(p("file://server/share/"), None);
        assert_eq!(p("disk://volumes/"), None);
        assert_eq!(
            ResourceUri::parse("file:///D:/a%20b/c.txt")
                .unwrap()
                .last_segment()
                .as_deref(),
            Some("c.txt")
        );
    }

    #[test]
    fn normalize_match_and_relocate_uri_helpers() {
        assert_eq!(
            normalize_uri_for_compare("FILE:///D:/docs/a.md?v=1#top"),
            "file:///d:/docs/a.md"
        );
        assert!(uri_matches_target(
            "file:///d:/docs/a.md#sec",
            "file:///D:/docs/a.md",
            false
        ));
        assert!(!uri_matches_target(
            "file:///D:/docs2/a.md",
            "file:///D:/docs",
            true
        ));
        assert!(uri_matches_target(
            "file:///D:/docs",
            "file:///d:/docs/",
            true
        ));
        assert!(uri_matches_target(
            "file:///D:/docs/sub/a.md",
            "file:///d:/docs",
            true
        ));

        assert_eq!(
            relocate_uri_str(
                "file:///d:/old.md?x=1",
                "file:///D:/old.md",
                "file:///D:/new.md",
                false
            )
            .as_deref(),
            Some("file:///D:/new.md")
        );
        assert_eq!(
            relocate_uri_str(
                "file:///D:/dir",
                "file:///d:/dir/",
                "file:///D:/moved/",
                true
            )
            .as_deref(),
            Some("file:///D:/moved/")
        );
        assert_eq!(
            relocate_uri_str(
                "file:///d:/dir/sub/file.txt#h1",
                "FILE:///D:/dir/",
                "file:///E:/archive",
                true
            )
            .as_deref(),
            Some("file:///E:/archive/sub/file.txt")
        );
        assert_eq!(
            relocate_uri_str(
                "file:///D:/dir2/sub/file.txt",
                "file:///D:/dir",
                "file:///E:/archive",
                true
            ),
            None
        );

        let cur = ResourceUri::parse("file:///d:/dir/nested/note.md").unwrap();
        let old_dir = ResourceUri::parse("file:///D:/dir").unwrap();
        let new_dir = ResourceUri::parse("file:///E:/notes/").unwrap();
        assert_eq!(
            relocate_uri(&cur, &old_dir, &new_dir, true)
                .unwrap()
                .as_str(),
            "file:///E:/notes/nested/note.md"
        );
    }
}
