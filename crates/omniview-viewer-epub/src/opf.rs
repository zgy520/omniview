use crate::archive::{
    decode_text_bytes, normalize_archive_path, resolve_relative_archive_path, EpubArchive,
};
use crate::font::{parse_encryption_xml, FontObfuscation};
use omniview_core::AppError;
use roxmltree::{Document, Node};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::HashMap;

/// Strips harmless `<!DOCTYPE ...>` declarations (such as `<!DOCTYPE html>` or standard external
/// NCX DTD declarations) so `roxmltree` can parse publisher-generated EPUB metadata XML files,
/// while preserving any DTD that defines `<!ENTITY` so `roxmltree` continues rejecting entity
/// expansion / XXE payloads.
pub(crate) fn strip_harmless_xml_doctype(xml: &str) -> Cow<'_, str> {
    let bytes = xml.as_bytes();
    let lower = xml.to_ascii_lowercase();
    let Some(start) = lower.find("<!doctype") else {
        return Cow::Borrowed(xml);
    };
    let after = start + "<!doctype".len();
    if !matches!(
        bytes.get(after).copied(),
        Some(b' ' | b'\t' | b'\r' | b'\n')
    ) {
        return Cow::Borrowed(xml);
    }

    let mut idx = after;
    let mut quote: Option<u8> = None;
    let mut bracket_depth: usize = 0;
    let mut end: Option<usize> = None;
    while idx < bytes.len() {
        let b = bytes[idx];
        if let Some(q) = quote {
            if b == q {
                quote = None;
            }
        } else {
            match b {
                b'"' | b'\'' => quote = Some(b),
                b'[' => bracket_depth += 1,
                b']' => bracket_depth = bracket_depth.saturating_sub(1),
                b'>' if bracket_depth == 0 => {
                    end = Some(idx + 1);
                    break;
                }
                _ => {}
            }
        }
        idx += 1;
    }

    let Some(dtd_end) = end else {
        return Cow::Borrowed(xml);
    };
    if lower[start..dtd_end].contains("<!entity") {
        return Cow::Borrowed(xml);
    }

    let mut cleaned = String::with_capacity(xml.len() - (dtd_end - start));
    cleaned.push_str(&xml[..start]);
    cleaned.push_str(&xml[dtd_end..]);
    Cow::Owned(cleaned)
}

fn default_true() -> bool {
    true
}

fn default_spread() -> String {
    "auto".to_string()
}

fn default_orientation() -> String {
    "auto".to_string()
}

/// Bounds forged metadata: caps list length and per-value length (EPUB-08).
fn push_meta_unique(list: &mut Vec<String>, value: &str, cap: usize) {
    let trimmed: String = value.trim().chars().take(512).collect();
    if !trimmed.is_empty() && list.len() < cap && !list.iter().any(|v| v == &trimmed) {
        list.push(trimmed);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EpubSpineItem {
    pub index: usize,
    pub id: String,
    pub href: String,
    pub media_type: String,
    #[serde(default = "default_true")]
    pub linear: bool,
    #[serde(default)]
    pub properties: String,
    #[serde(default)]
    pub byte_len: u64,
    /// The manifest item declares a SMIL media overlay (`media-overlay` attribute)
    /// whose document exists in the package (EPUB-05).
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<bool>", optional))]
    pub has_media_overlay: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EpubTocItem {
    pub title: String,
    pub level: u16,
    pub spine_index: usize,
    pub fragment: Option<String>,
    pub href: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EpubPackage {
    pub title: String,
    pub author: String,
    pub language: String,
    pub publisher: String,
    pub description: String,
    pub unique_identifier: String,
    pub cover_href: Option<String>,
    pub page_progression: String,
    pub rendition_layout: String,
    #[serde(default = "default_spread")]
    pub rendition_spread: String,
    /// `rendition:orientation` (`auto` / `portrait` / `landscape`, EPUB-08).
    #[serde(default = "default_orientation")]
    pub rendition_orientation: String,
    pub spine: Vec<EpubSpineItem>,
    pub toc: Vec<EpubTocItem>,
    pub landmarks: Vec<EpubTocItem>,
    #[serde(default)]
    pub page_list: Vec<EpubTocItem>,
    /// `dc:contributor` entries, formatted `Name (role)` when a role is declared.
    #[serde(default)]
    pub contributors: Vec<String>,
    /// `belongs-to-collection` entries, formatted `Name #position` when declared.
    #[serde(default)]
    pub collections: Vec<String>,
    #[serde(default)]
    pub access_modes: Vec<String>,
    #[serde(default)]
    pub accessibility_features: Vec<String>,
    #[serde(default)]
    pub accessibility_hazards: Vec<String>,
    #[serde(default)]
    pub accessibility_summary: String,
    #[serde(default)]
    pub accessibility_conformance: String,
    /// Nav `loi` (list of illustrations) entries.
    #[serde(default)]
    pub list_of_illustrations: Vec<EpubTocItem>,
    /// Nav `lot` (list of tables) entries.
    #[serde(default)]
    pub list_of_tables: Vec<EpubTocItem>,
    #[serde(default)]
    pub epub_version: String,
    #[serde(default)]
    pub pub_date: String,
    #[serde(default)]
    pub rights: String,
    #[serde(default)]
    pub subjects: Vec<String>,
    /// Kindle / EPUB 2 `<meta name="primary-writing-mode">` value, lowercased
    /// (`horizontal-lr`, `horizontal-rl`, `vertical-rl`, `vertical-lr`).
    #[serde(default)]
    pub primary_writing_mode: Option<String>,
    #[serde(skip)]
    pub font_obfuscation: HashMap<String, FontObfuscation>,
    /// Declared media overlays in spine order (EPUB-05); empty for ordinary books.
    #[serde(skip)]
    pub media_overlays: Vec<crate::smil::MediaOverlayRef>,
    #[serde(skip)]
    pub media_active_class: Option<String>,
    #[serde(skip)]
    pub media_playback_active_class: Option<String>,
}

#[derive(Debug, Clone)]
struct ManifestEntry {
    href: String,
    media_type: String,
    media_overlay_id: Option<String>,
}

pub fn parse_epub_package(archive: &EpubArchive) -> Result<EpubPackage, AppError> {
    let font_obfuscation = parse_encryption_xml(archive)?;

    let container_bytes = archive
        .read_entry("META-INF/container.xml")
        .map_err(|_| AppError::corrupted_document("missing META-INF/container.xml"))?;
    let container_xml = decode_text_bytes(&container_bytes);
    let container_clean = strip_harmless_xml_doctype(&container_xml);
    let container_doc = Document::parse(&container_clean)
        .map_err(|e| AppError::corrupted_document(format!("parse container.xml: {e}")))?;

    let opf_raw_path = container_doc
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "rootfile")
        .and_then(|n| n.attribute("full-path"))
        .ok_or_else(|| AppError::corrupted_document("missing rootfile full-path"))?;

    let opf_path = normalize_archive_path(opf_raw_path)
        .ok_or_else(|| AppError::corrupted_document("invalid rootfile path"))?;
    let opf_bytes = archive
        .read_entry(&opf_path)
        .map_err(|_| AppError::corrupted_document("missing OPF package document"))?;
    let opf_xml = decode_text_bytes(&opf_bytes);
    let opf_clean = strip_harmless_xml_doctype(&opf_xml);
    let opf_doc = Document::parse(&opf_clean)
        .map_err(|e| AppError::corrupted_document(format!("parse OPF: {e}")))?;

    let unique_id_attr = opf_doc
        .root_element()
        .attribute("unique-identifier")
        .unwrap_or("");
    let epub_version = opf_doc
        .root_element()
        .attribute("version")
        .unwrap_or("")
        .trim()
        .to_string();

    let mut title = String::new();
    let mut creators: Vec<String> = Vec::new();
    let mut language = String::new();
    let mut publisher = String::new();
    let mut description = String::new();
    let mut pub_date = String::new();
    let mut rights = String::new();
    let mut subjects: Vec<String> = Vec::new();
    let mut unique_identifier = String::new();
    let mut first_identifier = String::new();
    let mut meta_cover_id: Option<String> = None;
    let mut rendition_layout = "reflowable".to_string();
    let mut rendition_spread = "auto".to_string();
    let mut rendition_orientation = "auto".to_string();
    let mut contributors: Vec<String> = Vec::new();
    let mut collections: Vec<String> = Vec::new();
    let mut access_modes: Vec<String> = Vec::new();
    let mut accessibility_features: Vec<String> = Vec::new();
    let mut accessibility_hazards: Vec<String> = Vec::new();
    let mut accessibility_summary = String::new();
    let mut accessibility_conformance = String::new();
    let mut primary_writing_mode: Option<String> = None;
    let mut media_active_class: Option<String> = None;
    let mut media_playback_active_class: Option<String> = None;

    if let Some(meta_node) = opf_doc
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "metadata")
    {
        // Refinements (`<meta refines="#id" property="role">`) may precede or
        // follow the element they refine; collect them first (EPUB-08).
        let mut refinements: HashMap<String, Vec<(String, String)>> = HashMap::new();
        for m in meta_node
            .descendants()
            .filter(|n| n.is_element() && n.tag_name().name() == "meta")
        {
            if let (Some(refines), Some(property), Some(text)) =
                (m.attribute("refines"), m.attribute("property"), m.text())
            {
                if let Some(id) = refines.trim().strip_prefix('#') {
                    refinements
                        .entry(id.to_string())
                        .or_default()
                        .push((property.trim().to_string(), text.trim().to_string()));
                }
            }
        }
        let refinement = |id: Option<&str>, property: &str| -> Option<String> {
            id.and_then(|i| refinements.get(i))
                .and_then(|list| list.iter().find(|(p, _)| p == property))
                .map(|(_, v)| v.clone())
                .filter(|v| !v.is_empty())
        };
        for child in meta_node.descendants().filter(|n| n.is_element()) {
            let local = child.tag_name().name();
            if local == "title" && title.is_empty() {
                if let Some(txt) = child.text() {
                    title = txt.trim().to_string();
                }
            } else if local == "creator" {
                if let Some(txt) = child.text() {
                    let trimmed = txt.trim();
                    if !trimmed.is_empty() && !creators.iter().any(|c| c == trimmed) {
                        creators.push(trimmed.to_string());
                    }
                }
            } else if local == "contributor" {
                if let Some(txt) = child.text() {
                    let name = txt.trim();
                    if !name.is_empty() {
                        let role = child
                            .attributes()
                            .find(|a| a.name() == "role")
                            .map(|a| a.value().trim().to_string())
                            .filter(|r| !r.is_empty())
                            .or_else(|| refinement(child.attribute("id"), "role"));
                        let formatted = match role {
                            Some(r) => format!("{name} ({r})"),
                            None => name.to_string(),
                        };
                        push_meta_unique(&mut contributors, &formatted, 64);
                    }
                }
            } else if local == "language" && language.is_empty() {
                if let Some(txt) = child.text() {
                    language = txt.trim().to_string();
                }
            } else if local == "publisher" && publisher.is_empty() {
                if let Some(txt) = child.text() {
                    publisher = txt.trim().to_string();
                }
            } else if local == "description" && description.is_empty() {
                if let Some(txt) = child.text() {
                    description = txt.trim().to_string();
                }
            } else if local == "date" && pub_date.is_empty() {
                if let Some(txt) = child.text() {
                    let trimmed = txt.trim();
                    if !trimmed.is_empty() {
                        pub_date = trimmed.to_string();
                    }
                }
            } else if local == "rights" && rights.is_empty() {
                if let Some(txt) = child.text() {
                    let trimmed = txt.trim();
                    if !trimmed.is_empty() {
                        rights = trimmed.to_string();
                    }
                }
            } else if local == "subject" {
                if let Some(txt) = child.text() {
                    let trimmed = txt.trim();
                    if !trimmed.is_empty() && !subjects.iter().any(|s| s == trimmed) {
                        subjects.push(trimmed.to_string());
                    }
                }
            } else if local == "identifier" {
                if let Some(txt) = child.text() {
                    let trimmed = txt.trim();
                    if first_identifier.is_empty() {
                        first_identifier = trimmed.to_string();
                    }
                    if !unique_id_attr.is_empty() && child.attribute("id") == Some(unique_id_attr) {
                        unique_identifier = trimmed.to_string();
                    }
                }
            } else if local == "meta" {
                if child.attribute("name") == Some("cover") {
                    if let Some(content) = child.attribute("content") {
                        let trimmed = content.trim();
                        if !trimmed.is_empty() {
                            meta_cover_id = Some(trimmed.to_string());
                        }
                    }
                } else if child
                    .attribute("name")
                    .is_some_and(|n| n.trim().eq_ignore_ascii_case("primary-writing-mode"))
                {
                    if let Some(content) = child.attribute("content") {
                        let norm = content.trim().to_ascii_lowercase();
                        if matches!(
                            norm.as_str(),
                            "horizontal-lr" | "horizontal-rl" | "vertical-rl" | "vertical-lr"
                        ) {
                            primary_writing_mode = Some(norm);
                        }
                    }
                } else if child.attribute("refines").is_none()
                    && child.attribute("property") == Some("media:active-class")
                {
                    if media_active_class.is_none() {
                        media_active_class =
                            child.text().and_then(crate::smil::sanitize_class_token);
                    }
                } else if child.attribute("refines").is_none()
                    && child.attribute("property") == Some("media:playback-active-class")
                {
                    if media_playback_active_class.is_none() {
                        media_playback_active_class =
                            child.text().and_then(crate::smil::sanitize_class_token);
                    }
                } else if child.attribute("refines").is_none()
                    && child.attribute("property") == Some("belongs-to-collection")
                {
                    if let Some(txt) = child.text() {
                        let name = txt.trim();
                        if !name.is_empty() {
                            let formatted =
                                match refinement(child.attribute("id"), "group-position") {
                                    Some(pos) => format!("{name} #{pos}"),
                                    None => name.to_string(),
                                };
                            push_meta_unique(&mut collections, &formatted, 16);
                        }
                    }
                } else if child.attribute("refines").is_none()
                    && matches!(
                        child.attribute("property"),
                        Some(
                            "schema:accessMode"
                                | "schema:accessModeSufficient"
                                | "schema:accessibilityFeature"
                                | "schema:accessibilityHazard"
                        )
                    )
                {
                    if let Some(txt) = child.text() {
                        let list = match child.attribute("property") {
                            Some("schema:accessibilityFeature") => &mut accessibility_features,
                            Some("schema:accessibilityHazard") => &mut accessibility_hazards,
                            _ => &mut access_modes,
                        };
                        for value in txt.split(',') {
                            push_meta_unique(list, value, 32);
                        }
                    }
                } else if child.attribute("refines").is_none()
                    && child.attribute("property") == Some("schema:accessibilitySummary")
                {
                    if accessibility_summary.is_empty() {
                        if let Some(txt) = child.text() {
                            accessibility_summary = txt.trim().chars().take(1024).collect();
                        }
                    }
                } else if child.attribute("refines").is_none()
                    && child.attribute("property") == Some("dcterms:conformsTo")
                {
                    if accessibility_conformance.is_empty() {
                        if let Some(txt) = child.text() {
                            accessibility_conformance = txt.trim().chars().take(512).collect();
                        }
                    }
                } else if child.attribute("property") == Some("rendition:orientation")
                    && child.attribute("refines").is_none()
                {
                    if let Some(txt) = child.text() {
                        let norm = txt.trim().to_ascii_lowercase();
                        if matches!(norm.as_str(), "auto" | "portrait" | "landscape") {
                            rendition_orientation = norm;
                        }
                    }
                } else if child.attribute("property") == Some("rendition:layout")
                    && child.attribute("refines").is_none()
                {
                    if let Some(txt) = child.text() {
                        if txt.trim().eq_ignore_ascii_case("pre-paginated") {
                            rendition_layout = "pre-paginated".to_string();
                        }
                    }
                } else if child.attribute("property") == Some("rendition:spread")
                    && child.attribute("refines").is_none()
                {
                    if let Some(txt) = child.text() {
                        let norm = txt.trim().to_ascii_lowercase();
                        if matches!(
                            norm.as_str(),
                            "none" | "landscape" | "portrait" | "both" | "auto"
                        ) {
                            rendition_spread = norm;
                        }
                    }
                }
            }
        }
    }

    if unique_identifier.is_empty() {
        unique_identifier = first_identifier;
    }
    let author = creators.join(", ");

    let mut manifest: HashMap<String, ManifestEntry> = HashMap::new();
    let mut nav_href: Option<String> = None;
    let mut ncx_id_fallback: Option<String> = None;
    let mut cover_href: Option<String> = None;

    for item in opf_doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "item")
    {
        let Some(id) = item.attribute("id") else {
            continue;
        };
        let Some(raw_href) = item.attribute("href") else {
            continue;
        };
        let Some(resolved_href) = resolve_relative_archive_path(&opf_path, raw_href) else {
            continue;
        };
        if manifest.contains_key(id) {
            // Duplicate manifest id: first entry wins deterministically; a
            // later shadow item must not retarget spine/nav/cover lookups.
            continue;
        }
        let media_type = item.attribute("media-type").unwrap_or("").to_string();
        let properties = item.attribute("properties").unwrap_or("").to_string();
        if nav_href.is_none() && properties.split_whitespace().any(|p| p == "nav") {
            nav_href = Some(resolved_href.clone());
        }
        if cover_href.is_none() && properties.split_whitespace().any(|p| p == "cover-image") {
            cover_href = Some(resolved_href.clone());
        }
        if ncx_id_fallback.is_none() && media_type == "application/x-dtbncx+xml" {
            ncx_id_fallback = Some(id.to_string());
        }
        let media_overlay_id = item
            .attribute("media-overlay")
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        manifest.insert(
            id.to_string(),
            ManifestEntry {
                href: resolved_href,
                media_type,
                media_overlay_id,
            },
        );
    }

    if cover_href.is_none() {
        if let Some(ref cid) = meta_cover_id {
            if let Some(entry) = manifest.get(cid) {
                if entry.media_type.starts_with("image/") {
                    cover_href = Some(entry.href.clone());
                }
            }
        }
    }

    let spine_node = opf_doc
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "spine")
        .ok_or_else(|| AppError::corrupted_document("OPF missing spine element"))?;

    let page_progression = match spine_node.attribute("page-progression-direction") {
        Some(dir) if dir.eq_ignore_ascii_case("rtl") => "rtl".to_string(),
        _ => "ltr".to_string(),
    };

    let mut spine = Vec::new();
    let mut media_overlays: Vec<crate::smil::MediaOverlayRef> = Vec::new();
    let mut path_to_spine: HashMap<String, usize> = HashMap::new();

    for itemref in spine_node
        .children()
        .filter(|n| n.is_element() && n.tag_name().name() == "itemref")
    {
        let Some(idref) = itemref.attribute("idref") else {
            continue;
        };
        let Some(entry) = manifest.get(idref) else {
            continue;
        };
        let linear = !itemref
            .attribute("linear")
            .map(|v| v.eq_ignore_ascii_case("no"))
            .unwrap_or(false);
        let props = itemref.attribute("properties").unwrap_or("").to_string();
        let index = spine.len();
        path_to_spine
            .entry(entry.href.to_ascii_lowercase())
            .or_insert(index);
        // EPUB-05: a declared overlay only counts when its SMIL document is
        // actually in the package; a dangling reference must not light the
        // narration badge for a book that cannot play.
        let overlay_href = entry
            .media_overlay_id
            .as_ref()
            .and_then(|oid| manifest.get(oid))
            .map(|o| o.href.clone())
            .filter(|href| archive.has_entry(href));
        if let Some(smil_href) = &overlay_href {
            media_overlays.push(crate::smil::MediaOverlayRef {
                spine_index: index,
                smil_href: smil_href.clone(),
            });
        }
        spine.push(EpubSpineItem {
            index,
            id: idref.to_string(),
            href: entry.href.clone(),
            media_type: entry.media_type.clone(),
            linear,
            properties: props,
            byte_len: archive.entry_size(&entry.href),
            has_media_overlay: overlay_href.is_some(),
        });
    }

    if spine.is_empty() {
        return Err(AppError::corrupted_document("EPUB spine has zero chapters"));
    }

    let mut toc = Vec::new();
    let mut landmarks = Vec::new();
    let mut page_list = Vec::new();
    let mut list_of_illustrations = Vec::new();
    let mut list_of_tables = Vec::new();
    if let Some(ref nav_path) = nav_href {
        if let Ok(bytes) = archive.read_entry(nav_path) {
            let xml = decode_text_bytes(&bytes);
            if let Some(prepared) = prepare_tolerant_nav_xml(&xml) {
                if let Ok(doc) = Document::parse(&prepared) {
                    toc = extract_epub3_nav_by_type(&doc, nav_path, &path_to_spine, "toc");
                    landmarks =
                        extract_epub3_nav_by_type(&doc, nav_path, &path_to_spine, "landmarks");
                    page_list =
                        extract_epub3_nav_by_type(&doc, nav_path, &path_to_spine, "page-list");
                    list_of_illustrations =
                        extract_epub3_nav_by_type(&doc, nav_path, &path_to_spine, "loi");
                    list_of_tables =
                        extract_epub3_nav_by_type(&doc, nav_path, &path_to_spine, "lot");
                }
            }
        }
    }

    if toc.is_empty()
        || (nav_href.is_none()
            && (page_list.is_empty()
                || list_of_illustrations.is_empty()
                || list_of_tables.is_empty()))
    {
        let ncx_id = spine_node
            .attribute("toc")
            .map(|s| s.to_string())
            .or(ncx_id_fallback);
        if let Some(id) = ncx_id {
            if let Some(entry) = manifest.get(&id) {
                if let Ok(bytes) = archive.read_entry(&entry.href) {
                    let xml = decode_text_bytes(&bytes);
                    if landmarks.is_empty() {
                        landmarks = parse_opf_guide_landmarks(&opf_doc, &opf_path, &path_to_spine);
                    }

                    if toc.is_empty() {
                        toc = parse_epub2_ncx(&xml, &entry.href, &path_to_spine);
                    }
                    if page_list.is_empty() {
                        page_list = parse_epub2_ncx_pagelist(&xml, &entry.href, &path_to_spine);
                    }
                    if list_of_illustrations.is_empty() {
                        list_of_illustrations =
                            parse_epub2_ncx_navlist(&xml, &entry.href, &path_to_spine, "loi");
                    }
                    if list_of_tables.is_empty() {
                        list_of_tables =
                            parse_epub2_ncx_navlist(&xml, &entry.href, &path_to_spine, "lot");
                    }
                }
            }
        }
    }

    if landmarks.is_empty() {
        landmarks = parse_opf_guide_landmarks(&opf_doc, &opf_path, &path_to_spine);
    }

    if toc.is_empty() {
        for item in &spine {
            let fallback_title = item
                .href
                .rsplit_once('/')
                .map(|(_, f)| f)
                .unwrap_or(&item.href)
                .rsplit_once('.')
                .map(|(stem, _)| stem)
                .unwrap_or(&item.id)
                .to_string();
            toc.push(EpubTocItem {
                title: fallback_title,
                level: 1,
                spine_index: item.index,
                fragment: None,
                href: item.href.clone(),
            });
        }
    }

    Ok(EpubPackage {
        title,
        author,
        language,
        publisher,
        description,
        unique_identifier,
        cover_href,
        page_progression,
        rendition_layout,
        rendition_spread,
        rendition_orientation,
        spine,
        toc,
        landmarks,
        page_list,
        contributors,
        collections,
        access_modes,
        accessibility_features,
        accessibility_hazards,
        accessibility_summary,
        accessibility_conformance,
        list_of_illustrations,
        list_of_tables,
        epub_version,
        pub_date,
        rights,
        subjects,
        primary_writing_mode,
        font_obfuscation,
        media_overlays,
        media_active_class,
        media_playback_active_class,
    })
}

fn split_href_and_fragment(base_file: &str, raw_href: &str) -> Option<(String, Option<String>)> {
    let (path_part, frag) = match raw_href.split_once('#') {
        Some((p, f)) => (
            p,
            if f.trim().is_empty() {
                None
            } else {
                Some(f.trim().to_string())
            },
        ),
        None => (raw_href, None),
    };
    let resolved = resolve_relative_archive_path(base_file, path_part)?;
    Some((resolved, frag))
}

fn extract_nav_sections(src: &str) -> String {
    let lower = src.to_ascii_lowercase();
    let mut out = String::new();
    let mut pos = 0usize;
    while let Some(rel_start) = lower[pos..].find("<nav") {
        let start = pos + rel_start;
        let after = lower.as_bytes().get(start + 4).copied();
        if !matches!(after, Some(b' ' | b'\t' | b'\r' | b'\n' | b'>')) {
            pos = start + 4;
            continue;
        }
        let mut depth = 0usize;
        let mut cursor = start;
        let mut end = None;
        while cursor < lower.len() {
            if let Some(rel_lt) = lower[cursor..].find('<') {
                let tag_pos = cursor + rel_lt;
                if lower[tag_pos..].starts_with("<nav")
                    && matches!(
                        lower.as_bytes().get(tag_pos + 4).copied(),
                        Some(b' ' | b'\t' | b'\r' | b'\n' | b'>')
                    )
                {
                    depth += 1;
                    cursor = tag_pos + 4;
                    continue;
                }
                if lower[tag_pos..].starts_with("</nav") {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        if let Some(rel_gt) = lower[tag_pos..].find('>') {
                            end = Some(tag_pos + rel_gt + 1);
                            break;
                        }
                    }
                    cursor = tag_pos + 5;
                    continue;
                }
                cursor = tag_pos + 1;
            } else {
                break;
            }
        }
        if let Some(nav_end) = end {
            out.push_str(&src[start..nav_end]);
            pos = nav_end;
        } else {
            break;
        }
    }
    out
}

fn prepare_tolerant_nav_xml<'a>(xml: &'a str) -> Option<std::borrow::Cow<'a, str>> {
    let clean = strip_harmless_xml_doctype(xml);
    if Document::parse(&clean).is_ok() {
        return Some(clean);
    }

    // Strip leading <?xml ...?> PI before wrapping fragment/namespace-less nav docs.
    let body = {
        let trimmed = clean.trim_start();
        if trimmed.starts_with("<?xml") {
            trimmed
                .find("?>")
                .map(|i| trimmed[i + 2..].trim_start())
                .unwrap_or(trimmed)
        } else {
            trimmed
        }
    };

    let wrapped = format!(
        "<ov_nav_root xmlns:epub=\"http://www.idpf.org/2007/ops\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\">{body}</ov_nav_root>"
    );
    if Document::parse(&wrapped).is_ok() {
        return Some(std::borrow::Cow::Owned(wrapped));
    }

    // Fallback for HTML5 nav documents containing unclosed <meta>/<link> in <head> or &nbsp; entities.
    let navs = extract_nav_sections(body);
    if navs.is_empty() {
        return None;
    }
    let normalized = navs
        .replace("&nbsp;", "&#160;")
        .replace("&rsquo;", "&#8217;")
        .replace("&lsquo;", "&#8216;")
        .replace("&rdquo;", "&#8221;")
        .replace("&ldquo;", "&#8220;")
        .replace("&mdash;", "&#8212;")
        .replace("&ndash;", "&#8211;")
        .replace("&hellip;", "&#8230;")
        .replace("&copy;", "&#169;")
        .replace("&reg;", "&#174;")
        .replace("&trade;", "&#8482;")
        .replace("<br>", "<br/>")
        .replace("<hr>", "<hr/>");
    let wrapped_navs = format!(
        "<ov_nav_root xmlns:epub=\"http://www.idpf.org/2007/ops\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\">{normalized}</ov_nav_root>"
    );
    if Document::parse(&wrapped_navs).is_ok() {
        Some(std::borrow::Cow::Owned(wrapped_navs))
    } else {
        None
    }
}

fn parse_opf_guide_landmarks(
    opf_doc: &Document<'_>,
    opf_path: &str,
    path_to_spine: &HashMap<String, usize>,
) -> Vec<EpubTocItem> {
    let Some(guide) = opf_doc
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "guide")
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for rf in guide
        .children()
        .filter(|n| n.is_element() && n.tag_name().name() == "reference")
    {
        let Some(raw_href) = rf.attribute("href") else {
            continue;
        };
        let Some((resolved, fragment)) = split_href_and_fragment(opf_path, raw_href) else {
            continue;
        };
        let Some(&spine_index) = path_to_spine.get(&resolved.to_ascii_lowercase()) else {
            continue;
        };
        let title = rf
            .attribute("title")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                rf.attribute("type")
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or_default()
            .to_string();
        if title.is_empty() {
            continue;
        }
        out.push(EpubTocItem {
            title,
            level: 1,
            spine_index,
            fragment,
            href: resolved,
        });
    }
    out
}

#[cfg(test)]
fn parse_epub3_nav_by_type(
    xml: &str,
    nav_path: &str,
    path_to_spine: &HashMap<String, usize>,
    target_type: &str,
) -> Vec<EpubTocItem> {
    let Some(prepared) = prepare_tolerant_nav_xml(xml) else {
        return Vec::new();
    };
    let Ok(doc) = Document::parse(&prepared) else {
        return Vec::new();
    };
    extract_epub3_nav_by_type(&doc, nav_path, path_to_spine, target_type)
}

fn extract_epub3_nav_by_type(
    doc: &Document<'_>,
    nav_path: &str,
    path_to_spine: &HashMap<String, usize>,
    target_type: &str,
) -> Vec<EpubTocItem> {
    let matched_nav = doc
        .descendants()
        .find(|n| {
            n.is_element()
                && n.tag_name().name() == "nav"
                && n.attributes().any(|a| {
                    (a.name() == "type" && a.value().split_whitespace().any(|t| t == target_type))
                        || (a.name() == "role"
                            && ((target_type == "page-list" && a.value() == "doc-pagelist")
                                || (target_type == "toc" && a.value() == "doc-toc")))
                })
        })
        .or_else(|| {
            if target_type == "toc" {
                doc.descendants()
                    .find(|n| n.is_element() && n.tag_name().name() == "nav")
            } else {
                None
            }
        });
    let Some(nav) = matched_nav else {
        return Vec::new();
    };

    let mut out = Vec::new();
    if let Some(root_ol) = nav
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "ol")
    {
        walk_nav_ol(root_ol, 1, nav_path, path_to_spine, &mut out);
    }
    out
}

fn walk_nav_ol(
    ol: Node<'_, '_>,
    level: u16,
    nav_path: &str,
    path_to_spine: &HashMap<String, usize>,
    out: &mut Vec<EpubTocItem>,
) {
    for li in ol
        .children()
        .filter(|n| n.is_element() && n.tag_name().name() == "li")
    {
        let mut pushed_self = false;
        if let Some(a) = li
            .children()
            .find(|n| n.is_element() && n.tag_name().name() == "a")
        {
            if let Some(href) = a.attribute("href") {
                if let Some((resolved, fragment)) = split_href_and_fragment(nav_path, href) {
                    if let Some(&spine_index) = path_to_spine.get(&resolved.to_ascii_lowercase()) {
                        let label = collect_label_text(a);
                        if !label.is_empty() {
                            out.push(EpubTocItem {
                                title: label,
                                level,
                                spine_index,
                                fragment,
                                href: resolved,
                            });
                            pushed_self = true;
                        }
                    }
                }
            }
        }

        let sub_ols: Vec<Node<'_, '_>> = li
            .children()
            .filter(|n| n.is_element() && n.tag_name().name() == "ol")
            .collect();

        // EPUB3 allows `<li><span>Part I</span><ol>...</ol></li>` section wrappers without `<a>`.
        // Link the group header to the first valid child spine target if available.
        if !pushed_self && !sub_ols.is_empty() {
            if let Some(span) = li
                .children()
                .find(|n| n.is_element() && n.tag_name().name() == "span")
            {
                let label = collect_label_text(span);
                let mut sub_items = Vec::new();
                for sub_ol in &sub_ols {
                    walk_nav_ol(*sub_ol, level + 1, nav_path, path_to_spine, &mut sub_items);
                }
                if !label.is_empty() {
                    if let Some(first_child) = sub_items.first() {
                        out.push(EpubTocItem {
                            title: label,
                            level,
                            spine_index: first_child.spine_index,
                            fragment: first_child.fragment.clone(),
                            href: first_child.href.clone(),
                        });
                    }
                }
                out.extend(sub_items);
                continue;
            }
        }

        for sub_ol in sub_ols {
            walk_nav_ol(sub_ol, level + 1, nav_path, path_to_spine, out);
        }
    }
}

fn parse_epub2_ncx(
    xml: &str,
    ncx_path: &str,
    path_to_spine: &HashMap<String, usize>,
) -> Vec<EpubTocItem> {
    let clean = strip_harmless_xml_doctype(xml);
    let Ok(doc) = Document::parse(&clean) else {
        return Vec::new();
    };
    let Some(nav_map) = doc
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "navMap")
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    walk_ncx_children(nav_map, 1, ncx_path, path_to_spine, &mut out);
    out
}

fn walk_ncx_children(
    parent: Node<'_, '_>,
    level: u16,
    ncx_path: &str,
    path_to_spine: &HashMap<String, usize>,
    out: &mut Vec<EpubTocItem>,
) {
    for np in parent
        .children()
        .filter(|n| n.is_element() && n.tag_name().name() == "navPoint")
    {
        let label = np
            .children()
            .find(|n| n.is_element() && n.tag_name().name() == "navLabel")
            .map(collect_label_text)
            .unwrap_or_default();
        let src = np
            .children()
            .find(|n| n.is_element() && n.tag_name().name() == "content")
            .and_then(|n| n.attribute("src"));

        let mut pushed_self = false;
        if let Some(raw_src) = src {
            if let Some((resolved, fragment)) = split_href_and_fragment(ncx_path, raw_src) {
                if let Some(&spine_index) = path_to_spine.get(&resolved.to_ascii_lowercase()) {
                    if !label.is_empty() {
                        out.push(EpubTocItem {
                            title: label.clone(),
                            level,
                            spine_index,
                            fragment,
                            href: resolved,
                        });
                        pushed_self = true;
                    }
                }
            }
        }

        if !pushed_self {
            let mut sub_items = Vec::new();
            walk_ncx_children(np, level + 1, ncx_path, path_to_spine, &mut sub_items);
            if !label.is_empty() {
                if let Some(first_child) = sub_items.first() {
                    out.push(EpubTocItem {
                        title: label,
                        level,
                        spine_index: first_child.spine_index,
                        fragment: first_child.fragment.clone(),
                        href: first_child.href.clone(),
                    });
                }
            }
            out.extend(sub_items);
        } else {
            walk_ncx_children(np, level + 1, ncx_path, path_to_spine, out);
        }
    }
}

fn parse_epub2_ncx_pagelist(
    xml: &str,
    ncx_path: &str,
    path_to_spine: &HashMap<String, usize>,
) -> Vec<EpubTocItem> {
    let clean = strip_harmless_xml_doctype(xml);
    let Ok(doc) = Document::parse(&clean) else {
        return Vec::new();
    };
    let Some(page_list) = doc
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "pageList")
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for pt in page_list
        .children()
        .filter(|n| n.is_element() && n.tag_name().name() == "pageTarget")
    {
        let label = pt
            .children()
            .find(|n| n.is_element() && n.tag_name().name() == "navLabel")
            .map(collect_label_text)
            .filter(|s| !s.is_empty())
            .or_else(|| pt.attribute("value").map(|v| v.trim().to_string()))
            .unwrap_or_default();
        let src = pt
            .children()
            .find(|n| n.is_element() && n.tag_name().name() == "content")
            .and_then(|n| n.attribute("src"));
        if let Some(raw_src) = src {
            if let Some((resolved, fragment)) = split_href_and_fragment(ncx_path, raw_src) {
                if let Some(&spine_index) = path_to_spine.get(&resolved.to_ascii_lowercase()) {
                    if !label.is_empty() {
                        out.push(EpubTocItem {
                            title: label,
                            level: 1,
                            spine_index,
                            fragment,
                            href: resolved,
                        });
                    }
                }
            }
        }
    }
    out
}

/// EPUB 2 NCX `<navList class="loi|lot">` (EPUB-08).
fn parse_epub2_ncx_navlist(
    xml: &str,
    ncx_path: &str,
    path_to_spine: &HashMap<String, usize>,
    class: &str,
) -> Vec<EpubTocItem> {
    let clean = strip_harmless_xml_doctype(xml);
    let Ok(doc) = Document::parse(&clean) else {
        return Vec::new();
    };
    let Some(nav_list) = doc.descendants().find(|n| {
        n.is_element()
            && n.tag_name().name() == "navList"
            && n.attribute("class")
                .is_some_and(|c| c.split_whitespace().any(|t| t.eq_ignore_ascii_case(class)))
    }) else {
        return Vec::new();
    };
    fn walk(
        parent: Node<'_, '_>,
        level: u16,
        ncx_path: &str,
        path_to_spine: &HashMap<String, usize>,
        out: &mut Vec<EpubTocItem>,
    ) {
        for nt in parent
            .children()
            .filter(|n| n.is_element() && n.tag_name().name() == "navTarget")
        {
            let label = nt
                .children()
                .find(|n| n.is_element() && n.tag_name().name() == "navLabel")
                .map(collect_label_text)
                .unwrap_or_default();
            let src = nt
                .children()
                .find(|n| n.is_element() && n.tag_name().name() == "content")
                .and_then(|n| n.attribute("src"));
            if let Some(raw_src) = src {
                if let Some((resolved, fragment)) = split_href_and_fragment(ncx_path, raw_src) {
                    if let Some(&spine_index) = path_to_spine.get(&resolved.to_ascii_lowercase()) {
                        if !label.is_empty() && out.len() < 2000 {
                            out.push(EpubTocItem {
                                title: label,
                                level,
                                spine_index,
                                fragment,
                                href: resolved,
                            });
                        }
                    }
                }
            }
            walk(nt, level + 1, ncx_path, path_to_spine, out);
        }
    }
    let mut out = Vec::new();
    walk(nav_list, 1, ncx_path, path_to_spine, &mut out);
    out
}

/// Collects human-readable label text without injecting spaces between inline `<span>` tags
/// and excluding `<rt>` / `<rp>` ruby annotation text so TOC entries remain clean.
fn collect_label_text(node: Node<'_, '_>) -> String {
    fn walk(n: Node<'_, '_>, buf: &mut String) {
        if n.is_element() {
            let tag = n.tag_name().name();
            if tag == "rt" || tag == "rp" {
                return;
            }
        }
        if n.is_text() {
            if let Some(t) = n.text() {
                buf.push_str(t);
            }
            return;
        }
        for child in n.children() {
            walk(child, buf);
        }
    }

    let mut raw = String::new();
    walk(node, &mut raw);
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_epub3_landmarks_pagelist_and_ncx_group_headers() {
        let mut path_to_spine = HashMap::new();
        path_to_spine.insert("oebps/ch1.xhtml".to_string(), 0);
        path_to_spine.insert("oebps/ch2.xhtml".to_string(), 1);

        let nav_xml = r#"<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
            <body>
                <nav epub:type="toc"><ol><li><a href="ch1.xhtml">Ch 1</a></li></ol></nav>
                <nav epub:type="landmarks"><ol><li><a epub:type="bodymatter" href="ch1.xhtml#start">Start</a></li></ol></nav>
                <nav epub:type="page-list"><ol><li><a href="ch2.xhtml#p42">42</a></li></ol></nav>
            </body>
        </html>"#;

        let landmarks =
            parse_epub3_nav_by_type(nav_xml, "OEBPS/nav.xhtml", &path_to_spine, "landmarks");
        assert_eq!(landmarks.len(), 1);
        assert_eq!(landmarks[0].title, "Start");
        assert_eq!(landmarks[0].fragment.as_deref(), Some("start"));

        let page_list =
            parse_epub3_nav_by_type(nav_xml, "OEBPS/nav.xhtml", &path_to_spine, "page-list");
        assert_eq!(page_list.len(), 1);
        assert_eq!(page_list[0].title, "42");
        assert_eq!(page_list[0].spine_index, 1);

        let ncx_xml = r#"<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/">
            <navMap>
                <navPoint id="part1">
                    <navLabel><text>Part I</text></navLabel>
                    <navPoint id="c1">
                        <navLabel><text>Chapter 1</text></navLabel>
                        <content src="ch1.xhtml"/>
                    </navPoint>
                </navPoint>
            </navMap>
            <pageList>
                <pageTarget value="12"><navLabel><text>12</text></navLabel><content src="ch2.xhtml#p12"/></pageTarget>
            </pageList>
        </ncx>"#;

        let ncx_toc = parse_epub2_ncx(ncx_xml, "OEBPS/toc.ncx", &path_to_spine);
        assert_eq!(ncx_toc.len(), 2);
        assert_eq!(ncx_toc[0].title, "Part I");
        assert_eq!(ncx_toc[0].spine_index, 0);
        assert_eq!(ncx_toc[1].level, 2);

        let ncx_pages = parse_epub2_ncx_pagelist(ncx_xml, "OEBPS/toc.ncx", &path_to_spine);
        assert_eq!(ncx_pages.len(), 1);
        assert_eq!(ncx_pages[0].title, "12");
        assert_eq!(ncx_pages[0].spine_index, 1);
    }

    #[test]
    fn strips_harmless_doctype_but_rejects_entity_dtd() {
        let harmless = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE html>\n<package xmlns=\"http://www.idpf.org/2007/opf\" version=\"3.0\"><metadata/></package>";
        let cleaned = strip_harmless_xml_doctype(harmless);
        assert!(Document::parse(&cleaned).is_ok());

        let ncx_dtd = "<?xml version=\"1.0\"?>\n<!DOCTYPE ncx PUBLIC \"-//NISO//DTD ncx 2005-1//EN\" \"http://www.daisy.org/z3986/2005/ncx-2005-1.dtd\">\n<ncx xmlns=\"http://www.daisy.org/z3986/2005/ncx/\"><navMap/></ncx>";
        let cleaned_ncx = strip_harmless_xml_doctype(ncx_dtd);
        assert!(Document::parse(&cleaned_ncx).is_ok());

        let entity_dtd =
            "<!DOCTYPE foo [<!ENTITY xxe SYSTEM \"file:///etc/passwd\">]><package>&xxe;</package>";
        let kept = strip_harmless_xml_doctype(entity_dtd);
        assert!(Document::parse(&kept).is_err());
    }

    #[test]
    fn parses_stripped_sbo_nav_fragments_without_xmlns_epub_and_opf_guide_fallback() {
        let mut path_to_spine = HashMap::new();
        path_to_spine.insert("cover.xhtml".to_string(), 0);
        path_to_spine.insert("f01.xhtml".to_string(), 1);
        path_to_spine.insert("ch01.xhtml".to_string(), 2);

        let sbo_nav = r#"<div id="sbo-rt-content"><section aria-label="chapter opening">
            <nav class="tocList" epub:type="toc" id="toc" role="doc-toc">
                <h1>Table of Contents</h1>
                <ol><li><a href="ch01.xhtml#s1">Chapter 1</a></li></ol>
            </nav>
            <nav class="guideList" epub:type="landmarks" id="guide">
                <h2>Guide</h2>
                <div><ol><li><a epub:type="cover" href="cover.xhtml">Cover Page</a></li></ol></div>
            </nav>
            <nav class="pageList" epub:type="page-list" id="pages" hidden="hidden" role="doc-pagelist">
                <h2>Pages</h2>
                <ol><li><a href="f01.xhtml#Page_ii">ii</a></li></ol>
            </nav>
        </section></div>"#;

        let toc = parse_epub3_nav_by_type(sbo_nav, "navigation.xhtml", &path_to_spine, "toc");
        assert_eq!(toc.len(), 1);
        assert_eq!(toc[0].title, "Chapter 1");

        let landmarks =
            parse_epub3_nav_by_type(sbo_nav, "navigation.xhtml", &path_to_spine, "landmarks");
        assert_eq!(landmarks.len(), 1);
        assert_eq!(landmarks[0].title, "Cover Page");
        assert_eq!(landmarks[0].spine_index, 0);

        let pages =
            parse_epub3_nav_by_type(sbo_nav, "navigation.xhtml", &path_to_spine, "page-list");
        assert_eq!(pages.len(), 1);
        assert_eq!(pages[0].title, "ii");
        assert_eq!(pages[0].fragment.as_deref(), Some("Page_ii"));

        let opf_xml = r#"<package xmlns="http://www.idpf.org/2007/opf" version="2.0">
            <guide>
                <reference type="cover" title="Cover" href="cover.xhtml"/>
                <reference type="text" title="Beginning" href="ch01.xhtml#start"/>
            </guide>
        </package>"#;
        let opf_doc = Document::parse(opf_xml).unwrap();
        let guide_lm = parse_opf_guide_landmarks(&opf_doc, "content.opf", &path_to_spine);
        assert_eq!(guide_lm.len(), 2);
        assert_eq!(guide_lm[0].title, "Cover");
        assert_eq!(guide_lm[1].fragment.as_deref(), Some("start"));
    }

    #[test]
    fn duplicate_manifest_id_first_entry_wins() {
        use omniview_core::{ReadSeek, ResourceHandle};
        use std::io::{Cursor, Read, Write};
        use std::sync::Arc;
        struct Mem(Vec<u8>);
        impl ResourceHandle for Mem {
            fn uri(&self) -> &omniview_core::ResourceUri {
                unreachable!()
            }
            fn try_local_path(&self) -> Option<&std::path::Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(self.0.len() as u64)
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
        }
        let mut buf = Vec::new();
        {
            let mut w = zip::ZipWriter::new(Cursor::new(&mut buf));
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file("META-INF/container.xml", opts).unwrap();
            w.write_all(br#"<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>"#).unwrap();
            w.start_file("content.opf", opts).unwrap();
            w.write_all(br#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">x</dc:identifier><dc:title>T</dc:title><dc:language>en</dc:language></metadata><manifest><item id="ch1" href="real.xhtml" media-type="application/xhtml+xml"/><item id="ch1" href="shadow.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>"#).unwrap();
            w.start_file("real.xhtml", opts).unwrap();
            w.write_all(b"<html><body><p>real</p></body></html>")
                .unwrap();
            w.start_file("shadow.xhtml", opts).unwrap();
            w.write_all(b"<html><body><p>shadow</p></body></html>")
                .unwrap();
            w.finish().unwrap();
        }
        let archive = EpubArchive::open(Arc::new(Mem(buf))).unwrap();
        let pkg = parse_epub_package(&archive).unwrap();
        assert_eq!(pkg.spine.len(), 1);
        assert_eq!(pkg.spine[0].href, "real.xhtml");
    }
    #[test]
    fn parses_epub08_metadata_loi_lot_and_orientation() {
        use omniview_core::{ReadSeek, ResourceHandle};
        use std::io::{Cursor, Read, Write};
        use std::sync::Arc;
        struct Mem(Vec<u8>);
        impl ResourceHandle for Mem {
            fn uri(&self) -> &omniview_core::ResourceUri {
                unreachable!()
            }
            fn try_local_path(&self) -> Option<&std::path::Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(self.0.len() as u64)
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
        }
        let mut buf = Vec::new();
        {
            let mut w = zip::ZipWriter::new(Cursor::new(&mut buf));
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file("META-INF/container.xml", opts).unwrap();
            w.write_all(br#"<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>"#).unwrap();
            w.start_file("content.opf", opts).unwrap();
            w.write_all(r##"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:opf="http://www.idpf.org/2007/opf"><dc:identifier id="uid">x</dc:identifier><dc:title>T</dc:title><dc:language>ja</dc:language><dc:contributor id="tr">Translator A</dc:contributor><meta refines="#tr" property="role">trl</meta><dc:contributor opf:role="ill">Illustrator B</dc:contributor><meta property="belongs-to-collection" id="col">Series Name</meta><meta refines="#col" property="group-position">3</meta><meta property="schema:accessMode">textual</meta><meta property="schema:accessModeSufficient">textual, visual</meta><meta property="schema:accessibilityFeature">alternativeText</meta><meta property="schema:accessibilityHazard">noFlashingHazard</meta><meta property="schema:accessibilitySummary">Fully described.</meta><meta property="dcterms:conformsTo">EPUB Accessibility 1.1 - WCAG 2.2 AA</meta><meta property="rendition:layout">pre-paginated</meta><meta property="rendition:orientation">landscape</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine page-progression-direction="rtl"><itemref idref="ch1"/></spine></package>"##.as_bytes()).unwrap();
            w.start_file("nav.xhtml", opts).unwrap();
            w.write_all(br#"<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="ch1.xhtml">Ch1</a></li></ol></nav><nav epub:type="loi"><ol><li><a href="ch1.xhtml#fig1">Figure 1</a></li></ol></nav><nav epub:type="lot"><ol><li><a href="ch1.xhtml#tab1">Table 1</a></li></ol></nav></body></html>"#).unwrap();
            w.start_file("ch1.xhtml", opts).unwrap();
            w.write_all(b"<html><body><p id=\"fig1\">x</p></body></html>")
                .unwrap();
            w.finish().unwrap();
        }
        let archive = EpubArchive::open(Arc::new(Mem(buf))).unwrap();
        let pkg = parse_epub_package(&archive).unwrap();
        assert_eq!(pkg.rendition_orientation, "landscape");
        assert_eq!(
            pkg.contributors,
            vec!["Translator A (trl)", "Illustrator B (ill)"]
        );
        assert_eq!(pkg.collections, vec!["Series Name #3"]);
        assert_eq!(pkg.access_modes, vec!["textual", "visual"]);
        assert_eq!(pkg.accessibility_features, vec!["alternativeText"]);
        assert_eq!(pkg.accessibility_hazards, vec!["noFlashingHazard"]);
        assert_eq!(pkg.accessibility_summary, "Fully described.");
        assert!(pkg.accessibility_conformance.contains("WCAG"));
        assert_eq!(pkg.list_of_illustrations.len(), 1);
        assert_eq!(
            pkg.list_of_illustrations[0].fragment.as_deref(),
            Some("fig1")
        );
        assert_eq!(pkg.list_of_tables.len(), 1);
        assert_eq!(pkg.list_of_tables[0].title, "Table 1");

        // EPUB 2 NCX navList fallback.
        let mut map = HashMap::new();
        map.insert("ch1.xhtml".to_string(), 0usize);
        let ncx = r#"<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navList class="loi"><navTarget><navLabel><text>Fig A</text></navLabel><content src="ch1.xhtml#fa"/></navTarget></navList></ncx>"#;
        let loi = parse_epub2_ncx_navlist(ncx, "toc.ncx", &map, "loi");
        assert_eq!(loi.len(), 1);
        assert_eq!(loi[0].title, "Fig A");
    }
}
