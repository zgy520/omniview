use crate::session::{PdfLinkTarget, PdfOutlineItem, PdfPageLink};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};

/// Raw page link paired with the text bounded by its annotation rectangle.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RawExtractedLink {
    pub link: PdfPageLink,
    pub label_text: String,
}

/// Document-level outline index used to detect and repair chapter-relative internal PDF links
/// (a common defect produced by EPUB-to-PDF converters that merge per-chapter PDFs without
/// rebasing `/GoTo` annotation page references, while still generating accurate outlines).
pub struct DocumentLinkContext {
    page_count: u32,
    outline_by_norm: HashMap<String, u32>,
    section_prefix_by_num: HashMap<String, u32>,
    chapter_ranges: HashMap<u32, (u32, u32)>,
    chapter_offset_detected: AtomicBool,
}

impl DocumentLinkContext {
    pub fn from_outline(outline: &[PdfOutlineItem], page_count: u32) -> Self {
        let mut outline_by_norm = HashMap::new();
        let mut duplicate_norms = HashSet::new();
        let mut section_prefix_by_num = HashMap::new();
        let mut duplicate_secs = HashSet::new();

        for item in outline {
            let Some(page_index) = item.page_index else {
                continue;
            };
            if page_index >= page_count {
                continue;
            }
            let norm = normalize_label(&item.title);
            if !norm.is_empty() && !duplicate_norms.contains(&norm) {
                if let Some(prev) = outline_by_norm.insert(norm.clone(), page_index) {
                    if prev != page_index {
                        outline_by_norm.remove(&norm);
                        duplicate_norms.insert(norm);
                    }
                }
            }
            if let Some(sec_num) = extract_leading_dotted_section(&item.title) {
                if !duplicate_secs.contains(&sec_num) {
                    if let Some(prev) = section_prefix_by_num.insert(sec_num.clone(), page_index) {
                        if prev != page_index {
                            section_prefix_by_num.remove(&sec_num);
                            duplicate_secs.insert(sec_num);
                        }
                    }
                }
            }
        }

        let chapter_ranges = build_chapter_ranges(outline, page_count);

        Self {
            page_count,
            outline_by_norm,
            section_prefix_by_num,
            chapter_ranges,
            chapter_offset_detected: AtomicBool::new(false),
        }
    }

    pub fn is_corruption_detected(&self) -> bool {
        self.chapter_offset_detected.load(Ordering::Relaxed)
    }

    /// Inspects and repairs internal links on `page_index` if chapter-relative corruption
    /// is detected for the page or document. Valid PDFs are returned completely untouched.
    pub fn repair_page_links(
        &self,
        page_index: u32,
        mut raw_links: Vec<RawExtractedLink>,
    ) -> Vec<PdfPageLink> {
        // Merge wrapped multi-rect internal link fragments sharing the exact same raw destination
        // (e.g. "Section" at end of line 1 + "2.6," at start of line 2) so both repair and peek
        // classification see the full reference label.
        merge_wrapped_link_labels(&mut raw_links);

        if raw_links.is_empty() || self.page_count == 0 || self.outline_by_norm.is_empty() {
            return raw_links.into_iter().map(|r| r.link).collect();
        }

        let mut strong_evidence = 0usize;
        let mut weak_evidence = 0usize;
        let mut valid_outline_matches = 0usize;

        for item in &raw_links {
            let PdfLinkTarget::InternalPage {
                page_index: raw_dest,
                ..
            } = item.link.target
            else {
                continue;
            };
            let norm = normalize_label(&item.label_text);
            if norm.is_empty() {
                continue;
            }

            if let Some(&expected) = self.outline_by_norm.get(&norm) {
                if raw_dest == expected {
                    if expected > 0 {
                        valid_outline_matches += 1;
                    }
                    continue;
                }
                if raw_dest == 0 && expected > 0 {
                    strong_evidence += 1;
                    continue;
                }
                if let Some((chap_num, _)) = extract_link_chapter_ref(&item.label_text) {
                    if let Some(&(start, _end)) = self.chapter_ranges.get(&chap_num) {
                        if start > 0 && start.saturating_add(raw_dest) == expected {
                            strong_evidence += 1;
                            continue;
                        }
                    }
                }
            }

            if let Some((chap_num, opt_sec)) = extract_link_chapter_ref(&item.label_text) {
                if let Some(&(start, end)) = self.chapter_ranges.get(&chap_num) {
                    let chap_len = end.saturating_sub(start);
                    if let Some(sec_target) = opt_sec
                        .as_deref()
                        .and_then(|s| self.section_prefix_by_num.get(s).copied())
                    {
                        if raw_dest == sec_target && sec_target > 0 {
                            valid_outline_matches += 1;
                            continue;
                        }
                    }
                    if start > 0 && raw_dest < start && raw_dest < chap_len {
                        let confirmed_by_section = opt_sec
                            .as_deref()
                            .and_then(|s| self.section_prefix_by_num.get(s).copied())
                            .is_some_and(|exp| start.saturating_add(raw_dest) == exp);
                        if confirmed_by_section {
                            strong_evidence += 1;
                        } else {
                            let in_same_chapter_body = page_index >= start && page_index < end;
                            if in_same_chapter_body || raw_dest == 0 {
                                weak_evidence += 1;
                            }
                        }
                    }
                }
            }
        }

        let total_evidence = strong_evidence + weak_evidence;
        let page_corrupted = strong_evidence >= 1
            && total_evidence > valid_outline_matches
            && (strong_evidence >= 2 || total_evidence >= 2);

        if page_corrupted {
            self.chapter_offset_detected.store(true, Ordering::Relaxed);
        }

        if !page_corrupted && !self.chapter_offset_detected.load(Ordering::Relaxed) {
            return raw_links.into_iter().map(|r| r.link).collect();
        }

        raw_links
            .into_iter()
            .map(|mut item| {
                if let PdfLinkTarget::InternalPage {
                    page_index: ref mut dest,
                    target_y: ref mut y_opt,
                } = item.link.target
                {
                    if let Some((repaired, preserve_y)) =
                        self.resolve_repaired_dest(*dest, &item.label_text)
                    {
                        if repaired != *dest {
                            *dest = repaired;
                            // Preserve exact intra-page Y coordinate when rebasing a chapter-relative
                            // page index (`chapter_start + raw_dest`), since the Y offset belongs to
                            // that exact rebased page. Only clear Y when falling back to an outline
                            // entry whose page did not come from `chapter_start + raw_dest`.
                            if !preserve_y {
                                *y_opt = None;
                            }
                        }
                    }
                }
                item.link
            })
            .collect()
    }

    fn resolve_repaired_dest(&self, raw_dest: u32, label_text: &str) -> Option<(u32, bool)> {
        let norm = normalize_label(label_text);
        if norm.is_empty() {
            return None;
        }

        // Priority 1: Exact normalized match against a document outline entry.
        if let Some(&target) = self.outline_by_norm.get(&norm) {
            if target < self.page_count {
                let exact_chapter_rebase = extract_link_chapter_ref(label_text)
                    .and_then(|(chap_num, _)| self.chapter_ranges.get(&chap_num))
                    .is_some_and(|&(start, _)| start.saturating_add(raw_dest) == target);
                return Some((target, exact_chapter_rebase));
            }
        }

        // Priority 2: Chapter-relative numbered reference (e.g. `1.5.1 Deployment`,
        // `Listing 8.21`, `Section 8.4`, `Figure 8.6`, `Figures 1.6-`, `第 2 章`).
        if let Some((chap_num, opt_sec)) = extract_link_chapter_ref(label_text) {
            if let Some(&(start, end)) = self.chapter_ranges.get(&chap_num) {
                // Do not rebase links that already target a known section or point directly into [start, end)
                // when referencing the chapter root itself.
                if let Some(sec) = opt_sec.as_deref() {
                    if self.section_prefix_by_num.get(sec).copied() == Some(raw_dest) {
                        return None;
                    }
                } else if raw_dest >= start && raw_dest < end {
                    return None;
                }

                let chap_len = end.saturating_sub(start);
                if raw_dest < chap_len {
                    let candidate = start.saturating_add(raw_dest);
                    if candidate < self.page_count {
                        // Chapter-relative rebase lands on the exact page whose Y coordinate was
                        // encoded in the original PDF destination.
                        return Some((candidate, true));
                    }
                }
            }
            if raw_dest == 0 {
                if let Some(sec) = opt_sec {
                    if let Some(&target) = self.section_prefix_by_num.get(&sec) {
                        if target < self.page_count {
                            return Some((target, false));
                        }
                    }
                }
            }
        }

        None
    }
}

/// Joins text across wrapped multi-rectangle internal links that point to the exact same
/// raw destination on a page (such as `"Section"` at end of line 1 + `"2.6,"` at start of line 2).
/// Strictly avoids merging distinct sibling links that happen to share a broken `(0, y)` destination
/// (such as `"Chapter 7"` and `"Chapter 8"` in a chapter-relative PDF).
fn merge_wrapped_link_labels(raw_links: &mut [RawExtractedLink]) {
    if raw_links.len() < 2 {
        return;
    }

    let mut visited = vec![false; raw_links.len()];

    for i in 0..raw_links.len() {
        if visited[i] {
            continue;
        }
        let PdfLinkTarget::InternalPage {
            page_index: p_i,
            target_y: y_i,
        } = raw_links[i].link.target
        else {
            continue;
        };

        // Collect all candidates sharing the exact same raw destination, sorted in reading order.
        let mut same_dest: Vec<usize> = vec![i];
        for j in (i + 1)..raw_links.len() {
            if visited[j] {
                continue;
            }
            let PdfLinkTarget::InternalPage {
                page_index: p_j,
                target_y: y_j,
            } = raw_links[j].link.target
            else {
                continue;
            };
            if p_i != p_j {
                continue;
            }
            let same_y = match (y_i, y_j) {
                (Some(a), Some(b)) => (a - b).abs() < 0.002,
                (None, None) => true,
                _ => false,
            };
            if same_y {
                same_dest.push(j);
            }
        }
        if same_dest.len() < 2 {
            continue;
        }

        same_dest.sort_by(|&a_idx, &b_idx| {
            let a = &raw_links[a_idx].link;
            let b = &raw_links[b_idx].link;
            let line_tol = (a.h.max(b.h) * 0.6).max(0.008);
            if (a.y - b.y).abs() > line_tol {
                a.y.total_cmp(&b.y)
            } else {
                a.x.total_cmp(&b.x)
            }
        });

        // Chain only genuinely line-wrapped pairs: next rect starts on the immediately following
        // line to the left of the previous rect, and at least one half is an incomplete fragment.
        let mut pos = 0usize;
        while pos < same_dest.len() {
            let mut chain = vec![same_dest[pos]];
            visited[same_dest[pos]] = true;
            while pos + 1 < same_dest.len() {
                let prev_idx = *chain.last().unwrap();
                let next_idx = same_dest[pos + 1];
                let a = &raw_links[prev_idx].link;
                let b = &raw_links[next_idx].link;
                let line_h = a.h.max(b.h).max(0.012);
                let dy = b.y - a.y;
                let is_next_line_wrap = dy >= line_h * 0.5 && dy <= line_h * 2.4 && b.x < a.x;
                let prev_complete =
                    extract_link_chapter_ref(&raw_links[prev_idx].label_text).is_some();
                let next_complete =
                    extract_link_chapter_ref(&raw_links[next_idx].label_text).is_some();
                if is_next_line_wrap && !(prev_complete && next_complete) {
                    chain.push(next_idx);
                    visited[next_idx] = true;
                    pos += 1;
                } else {
                    break;
                }
            }
            if chain.len() > 1 {
                let parts: Vec<String> = chain
                    .iter()
                    .map(|&idx| raw_links[idx].label_text.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect();
                if parts.len() > 1 {
                    let combined = parts.join(" ");
                    for &idx in &chain {
                        raw_links[idx].label_text = combined.clone();
                        raw_links[idx].link.label = Some(combined.clone());
                    }
                }
            }
            pos += 1;
        }
    }
}

fn build_chapter_ranges(outline: &[PdfOutlineItem], page_count: u32) -> HashMap<u32, (u32, u32)> {
    // Prefer explicit `Chapter N` / `Ch. N` / `第 N 章` outline headings.
    let mut explicit: Vec<(usize, u16, u32, u32)> = Vec::new();
    for (idx, item) in outline.iter().enumerate() {
        let Some(page_index) = item.page_index else {
            continue;
        };
        if page_index >= page_count {
            continue;
        }
        if let Some(num) = extract_explicit_chapter_heading(&item.title) {
            explicit.push((idx, item.level, num, page_index));
        }
    }

    let candidates: Vec<(usize, u16, u32, u32)> = if !explicit.is_empty() {
        let min_lvl = explicit.iter().map(|e| e.1).min().unwrap_or(1);
        explicit.into_iter().filter(|e| e.1 == min_lvl).collect()
    } else {
        // Fallback: top-level numbered headings like `1. Introduction` or `2 Strings`.
        let min_lvl = outline.iter().map(|i| i.level).min().unwrap_or(1);
        outline
            .iter()
            .enumerate()
            .filter_map(|(idx, item)| {
                let page_index = item.page_index?;
                if item.level != min_lvl || page_index >= page_count {
                    return None;
                }
                let num = extract_bare_chapter_number(&item.title)?;
                Some((idx, item.level, num, page_index))
            })
            .collect()
    };

    let mut ranges = HashMap::new();
    for (idx, chap_lvl, num, start_page) in candidates {
        let mut end_page = page_count;
        for later in &outline[(idx + 1)..] {
            let Some(later_page) = later.page_index else {
                continue;
            };
            if later.level <= chap_lvl && later_page > start_page {
                end_page = later_page.min(page_count);
                break;
            }
        }
        ranges.entry(num).or_insert((start_page, end_page));
    }
    ranges
}

pub fn normalize_label(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_space = true;
    for ch in raw.chars() {
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
            prev_space = false;
        } else if !prev_space {
            out.push(' ');
            prev_space = true;
        }
    }
    while out.ends_with(' ') {
        out.pop();
    }
    out
}

fn extract_explicit_chapter_heading(title: &str) -> Option<u32> {
    let trimmed = title.trim();
    if let Some(rest) = trimmed.strip_prefix('第') {
        let rest = rest.trim_start();
        let (num, after) = take_leading_u32(rest)?;
        if after.trim_start().starts_with('章') && (1..=200).contains(&num) {
            return Some(num);
        }
    }

    let lower = trimmed.to_ascii_lowercase();
    for prefix in ["chapter ", "chapter\t", "ch. ", "ch "] {
        if let Some(rest) = lower.strip_prefix(prefix) {
            let (num, after) = take_leading_u32(rest.trim_start())?;
            if (1..=200).contains(&num) && is_number_boundary(after) {
                return Some(num);
            }
        }
    }
    None
}

fn extract_bare_chapter_number(title: &str) -> Option<u32> {
    let trimmed = title.trim();
    let (num, after) = take_leading_u32(trimmed)?;
    if !(1..=200).contains(&num) {
        return None;
    }
    // Must not be a dotted subsection like `1.1`
    if let Some(rest) = after.strip_prefix('.') {
        if rest.chars().next().is_some_and(|c| c.is_ascii_digit()) {
            return None;
        }
        return Some(num);
    }
    if after.starts_with(char::is_whitespace) {
        return Some(num);
    }
    None
}

fn extract_leading_dotted_section(title: &str) -> Option<String> {
    let trimmed = title.trim();
    let (sec, after) = take_dotted_section(trimmed)?;
    if is_number_boundary(after) {
        Some(sec)
    } else {
        None
    }
}

/// Extracts `(chapter_number, optional_section_number)` from a link label such as:
/// - `1.5.1 Deployment` -> `Some((1, Some("1.5.1")))`
/// - `Chapter 2 Strings` -> `Some((2, None))`
/// - `Section 8.4.` -> `Some((8, Some("8.4")))`
/// - `Listing 8.21` -> `Some((8, None))`
/// - `(Figure 8.6)` -> `Some((8, None))`
/// - `第 3 章` -> `Some((3, None))`
fn extract_link_chapter_ref(label: &str) -> Option<(u32, Option<String>)> {
    let trimmed = label
        .trim()
        .trim_start_matches(['(', '[', '{'])
        .trim_end_matches([')', ']', '}', '.', ',', ';', ':'])
        .trim();
    if trimmed.is_empty() {
        return None;
    }

    // Bare dotted section number at start: e.g. `1.5.1 Deployment` or `11.8 Further Resources`.
    if let Some((sec, after)) = take_dotted_section(trimmed) {
        if is_number_boundary(after) {
            let chap_num: u32 = sec.split('.').next()?.parse().ok()?;
            if (1..=200).contains(&chap_num) {
                return Some((chap_num, Some(sec)));
            }
        }
    }

    // CJK `第 N 章` / `第 N.M 节`
    if let Some(rest) = trimmed.strip_prefix('第') {
        let rest = rest.trim_start();
        if let Some((sec, after)) = take_dotted_section(rest) {
            let chap_num: u32 = sec.split('.').next()?.parse().ok()?;
            if (1..=200).contains(&chap_num) && is_number_boundary(after) {
                return Some((chap_num, Some(sec)));
            }
        }
        if let Some((num, after)) = take_leading_u32(rest) {
            if (1..=200).contains(&num)
                && (after.trim_start().starts_with('章') || after.trim_start().starts_with('节'))
            {
                return Some((num, None));
            }
        }
    }

    let lower = trimmed.to_ascii_lowercase();
    let section_keywords = ["sections ", "section ", "sec. ", "sec ", "§", "§ "];
    for kw in section_keywords {
        if let Some(rest) = lower.strip_prefix(kw) {
            let rest = rest.trim_start();
            if let Some((sec, after)) = take_dotted_section(rest) {
                if is_number_boundary(after) {
                    let chap_num: u32 = sec.split('.').next()?.parse().ok()?;
                    if (1..=200).contains(&chap_num) {
                        return Some((chap_num, Some(sec)));
                    }
                }
            }
            if let Some((num, after)) = take_leading_u32(rest) {
                if (1..=200).contains(&num) && is_number_boundary(after) {
                    return Some((num, None));
                }
            }
        }
    }

    let chapter_keywords = ["chapters ", "chapter ", "ch. ", "ch "];
    for kw in chapter_keywords {
        if let Some(rest) = lower.strip_prefix(kw) {
            let rest = rest.trim_start();
            if let Some((sec, after)) = take_dotted_section(rest) {
                if is_number_boundary(after) {
                    let chap_num: u32 = sec.split('.').next()?.parse().ok()?;
                    if (1..=200).contains(&chap_num) {
                        return Some((chap_num, Some(sec)));
                    }
                }
            }
            if let Some((num, after)) = take_leading_u32(rest) {
                if (1..=200).contains(&num) && is_number_boundary(after) {
                    return Some((num, None));
                }
            }
        }
    }

    // Require dotted X.Y syntax for Figure/Table/Listing/Example/Exercise so sequential numbers
    // like "Figure 2" or "Table 1" are never misidentified as Chapter N references.
    let dotted_ref_keywords = [
        "listings ",
        "listing ",
        "figures ",
        "figure ",
        "figs. ",
        "fig. ",
        "fig ",
        "tables ",
        "table ",
        "examples ",
        "example ",
        "exercises ",
        "exercise ",
    ];
    for kw in dotted_ref_keywords {
        if let Some(rest) = lower.strip_prefix(kw) {
            let rest = rest.trim_start();
            if let Some((sec, after)) = take_dotted_section(rest) {
                if is_number_boundary(after) {
                    let chap_num: u32 = sec.split('.').next()?.parse().ok()?;
                    if (1..=200).contains(&chap_num) {
                        return Some((chap_num, Some(sec)));
                    }
                }
            }
        }
    }

    None
}

fn take_leading_u32(s: &str) -> Option<(u32, &str)> {
    let end = s.find(|c: char| !c.is_ascii_digit()).unwrap_or(s.len());
    if end == 0 {
        return None;
    }
    let num = s[..end].parse::<u32>().ok()?;
    Some((num, &s[end..]))
}

fn take_dotted_section(s: &str) -> Option<(String, &str)> {
    let bytes = s.as_bytes();
    let mut i = 0usize;
    let mut dots = 0usize;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == 0 {
        return None;
    }
    while i + 1 < bytes.len() && bytes[i] == b'.' && bytes[i + 1].is_ascii_digit() {
        dots += 1;
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
    }
    if dots == 0 {
        return None;
    }
    Some((s[..i].to_string(), &s[i..]))
}

fn is_number_boundary(after: &str) -> bool {
    match after.chars().next() {
        None => true,
        Some(c) => !c.is_ascii_alphanumeric(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_outline() -> Vec<PdfOutlineItem> {
        vec![
            PdfOutlineItem {
                title: "Contents".into(),
                level: 1,
                page_index: Some(7),
                target_y: None,
            },
            PdfOutlineItem {
                title: "Preface".into(),
                level: 1,
                page_index: Some(13),
                target_y: Some(0.1),
            },
            PdfOutlineItem {
                title: "Chapter 1. Hello, World!".into(),
                level: 1,
                page_index: Some(17),
                target_y: Some(0.05),
            },
            PdfOutlineItem {
                title: "1.1 Introduction to Python".into(),
                level: 2,
                page_index: Some(20),
                target_y: Some(0.35),
            },
            PdfOutlineItem {
                title: "1.5 Python in a Web Browser".into(),
                level: 2,
                page_index: Some(27),
                target_y: None,
            },
            PdfOutlineItem {
                title: "Chapter 2. Strings".into(),
                level: 1,
                page_index: Some(43),
                target_y: None,
            },
            PdfOutlineItem {
                title: "2.3 Printing".into(),
                level: 2,
                page_index: Some(50),
                target_y: None,
            },
            PdfOutlineItem {
                title: "Chapter 8. Testing".into(),
                level: 1,
                page_index: Some(166),
                target_y: None,
            },
            PdfOutlineItem {
                title: "8.4 Refactor".into(),
                level: 2,
                page_index: Some(184),
                target_y: None,
            },
            PdfOutlineItem {
                title: "Index".into(),
                level: 1,
                page_index: Some(196),
                target_y: None,
            },
        ]
    }

    fn mk_raw_link(dest: u32, label: &str) -> RawExtractedLink {
        RawExtractedLink {
            link: PdfPageLink {
                x: 0.1,
                y: 0.1,
                w: 0.5,
                h: 0.03,
                target: PdfLinkTarget::InternalPage {
                    page_index: dest,
                    target_y: Some(0.42),
                },
                label: Some(label.to_string()),
            },
            label_text: label.to_string(),
        }
    }

    fn dest_of(link: &PdfPageLink) -> u32 {
        match link.target {
            PdfLinkTarget::InternalPage { page_index, .. } => page_index,
            PdfLinkTarget::ExternalUri { .. } => panic!("expected internal link"),
        }
    }

    fn target_y_of(link: &PdfPageLink) -> Option<f32> {
        match link.target {
            PdfLinkTarget::InternalPage { target_y, .. } => target_y,
            PdfLinkTarget::ExternalUri { .. } => panic!("expected internal link"),
        }
    }

    #[test]
    fn repairs_chapter_relative_toc_and_nested_subsections() {
        let ctx = DocumentLinkContext::from_outline(&mk_outline(), 220);
        let raw = vec![
            mk_raw_link(0, "Preface"),
            mk_raw_link(0, "Chapter 1 Hello, World!"),
            mk_raw_link(3, "1.1 Introduction to Python"),
            // 1.5.1 has raw_dest == chapter_start (17), must rebase to 17 + 17 = 34
            mk_raw_link(17, "1.5.1 Deployment"),
            // 1.5.2 has raw_dest > chapter_start (25), still < chapter_len (26) -> 17 + 25 = 42
            mk_raw_link(25, "1.5.2 Exercises"),
            mk_raw_link(0, "Chapter 2 Strings"),
            mk_raw_link(7, "2.3 Printing"),
            mk_raw_link(23, "2.5.1 Exercises"),
        ];

        let repaired = ctx.repair_page_links(7, raw);
        assert!(ctx.is_corruption_detected());
        let dests: Vec<u32> = repaired.iter().map(dest_of).collect();
        assert_eq!(dests, vec![13, 17, 20, 34, 42, 43, 50, 66]);
    }

    #[test]
    fn repairs_body_cross_references_without_visiting_toc_first() {
        let ctx = DocumentLinkContext::from_outline(&mk_outline(), 220);
        let raw = vec![
            mk_raw_link(11, "Listing 8.21"),
            mk_raw_link(12, "(Figure 8.6)"),
            mk_raw_link(18, "Section 8.4."),
        ];

        let repaired = ctx.repair_page_links(178, raw);
        assert!(ctx.is_corruption_detected());
        let dests: Vec<u32> = repaired.iter().map(dest_of).collect();
        assert_eq!(dests, vec![177, 178, 184]);
    }

    #[test]
    fn preserves_valid_pdf_links_untouched() {
        let ctx = DocumentLinkContext::from_outline(&mk_outline(), 220);
        let raw = vec![
            mk_raw_link(13, "Preface"),
            mk_raw_link(17, "Chapter 1. Hello, World!"),
            mk_raw_link(20, "1.1 Introduction to Python"),
            mk_raw_link(50, "2.3 Printing"),
            mk_raw_link(177, "Listing 8.21"),
        ];

        let out = ctx.repair_page_links(7, raw);
        assert!(!ctx.is_corruption_detected());
        let dests: Vec<u32> = out.iter().map(dest_of).collect();
        assert_eq!(dests, vec![13, 17, 20, 50, 177]);
    }

    #[test]
    fn preserves_external_links_and_out_of_bounds_guards() {
        let ctx = DocumentLinkContext::from_outline(&mk_outline(), 220);
        let raw = vec![
            mk_raw_link(0, "Preface"),
            mk_raw_link(0, "Chapter 2 Strings"),
            RawExtractedLink {
                link: PdfPageLink {
                    x: 0.1,
                    y: 0.2,
                    w: 0.3,
                    h: 0.04,
                    target: PdfLinkTarget::ExternalUri {
                        uri: "https://example.com".into(),
                    },
                    label: None,
                },
                label_text: "Chapter 1".into(),
            },
        ];

        let out = ctx.repair_page_links(7, raw);
        assert_eq!(dest_of(&out[0]), 13);
        assert_eq!(dest_of(&out[1]), 43);
        match &out[2].target {
            PdfLinkTarget::ExternalUri { uri } => assert_eq!(uri, "https://example.com"),
            _ => panic!("external link must not be altered"),
        }
    }

    #[test]
    fn preserves_target_y_on_chapter_rebase_and_merges_wrapped_links_and_plural_figures() {
        let ctx = DocumentLinkContext::from_outline(&mk_outline(), 220);
        // Wrapped link: "Section" at end of line 1 + "2.3," at start of line 2, sharing raw dest (7, 0.61)
        let wrapped_a = RawExtractedLink {
            link: PdfPageLink {
                x: 0.80,
                y: 0.30,
                w: 0.10,
                h: 0.02,
                target: PdfLinkTarget::InternalPage {
                    page_index: 7,
                    target_y: Some(0.61),
                },
                label: Some("Section".into()),
            },
            label_text: "Section".into(),
        };
        let wrapped_b = RawExtractedLink {
            link: PdfPageLink {
                x: 0.10,
                y: 0.325,
                w: 0.08,
                h: 0.02,
                target: PdfLinkTarget::InternalPage {
                    page_index: 7,
                    target_y: Some(0.61),
                },
                label: Some("2.3,".into()),
            },
            label_text: "2.3,".into(),
        };
        let plural_fig = RawExtractedLink {
            link: PdfPageLink {
                x: 0.10,
                y: 0.50,
                w: 0.18,
                h: 0.02,
                target: PdfLinkTarget::InternalPage {
                    page_index: 12,
                    target_y: Some(0.601),
                },
                label: Some("Figures 1.4,".into()),
            },
            label_text: "Figures 1.4,".into(),
        };

        let out = ctx.repair_page_links(55, vec![wrapped_a, wrapped_b, plural_fig]);
        assert!(ctx.is_corruption_detected());
        // Both wrapped halves rebase to 43 + 7 = 50 and preserve target_y = 0.61
        assert_eq!(dest_of(&out[0]), 50);
        assert_eq!(dest_of(&out[1]), 50);
        assert_eq!(target_y_of(&out[0]), Some(0.61));
        assert_eq!(target_y_of(&out[1]), Some(0.61));
        assert_eq!(out[0].label.as_deref(), Some("Section 2.3,"));
        // Plural "Figures 1.4," rebases to 17 + 12 = 29 and preserves target_y = 0.601
        assert_eq!(dest_of(&out[2]), 29);
        assert_eq!(target_y_of(&out[2]), Some(0.601));
    }

    #[test]
    fn ignores_non_dotted_figure_table_and_ambiguous_duplicate_outline_entries() {
        let mut outline = mk_outline();
        outline.push(PdfOutlineItem {
            title: "Summary".into(),
            level: 2,
            page_index: Some(40),
            target_y: None,
        });
        outline.push(PdfOutlineItem {
            title: "Summary".into(),
            level: 2,
            page_index: Some(160),
            target_y: None,
        });
        let ctx = DocumentLinkContext::from_outline(&outline, 220);

        // Non-dotted Figure 2 / Table 1 must not trigger chapter-2 / chapter-1 heuristics,
        // and ambiguous duplicate outline title "Summary" must stay untouched.
        let raw = vec![
            mk_raw_link(18, "Figure 2"),
            mk_raw_link(19, "Table 1"),
            mk_raw_link(160, "Summary"),
        ];
        let out = ctx.repair_page_links(19, raw);
        assert!(!ctx.is_corruption_detected());
        assert_eq!(
            out.iter().map(dest_of).collect::<Vec<_>>(),
            vec![18, 19, 160]
        );
    }
}
