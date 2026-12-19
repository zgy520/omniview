use crate::archive::{
    normalize_ooxml_target, read_zip_text_limited, validate_zip_archive, ZipValidation,
    MAX_SINGLE_ENTRY_BYTES, MAX_TEXT_ENTRY_BYTES,
};
use crate::docx::styles::{attr_local, child_named, ThemeData};
use crate::{BoxedReadSeek, SheetCellStyle, SheetMergeRange};
use omniview_core::AppError;
use omniview_core::ResourceHandle;
use roxmltree::{Document, Node};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::{BufReader, Read};
use zip::ZipArchive;

const FULL_CELL_STYLE_XML_LIMIT: usize = 8 * 1024 * 1024;
const MAX_STYLED_CELLS: usize = 250_000;

fn is_zip_container(resource: &dyn ResourceHandle) -> Result<bool, AppError> {
    // Scan a bounded prefix for the local-file-header signature so prefixed
    // (e.g. self-extracting) archives are still recognized; the zip reader
    // itself resolves the archive offset from the end-of-central-directory.
    let mut reader = resource.open_reader()?;
    let mut buf = vec![0u8; 64 * 1024];
    let mut read = 0usize;
    while read < buf.len() {
        let n = reader
            .read(&mut buf[read..])
            .map_err(|e| AppError::internal(format!("peek spreadsheet header: {e}")))?;
        if n == 0 {
            break;
        }
        read += n;
    }
    let buf = &buf[..read];
    Ok(buf
        .windows(4)
        .any(|w| w == b"PK\x03\x04" || w == b"PK\x05\x06" || w == b"PK\x07\x08"))
}

pub(crate) fn validate_spreadsheet_zip_if_applicable(
    resource: &dyn ResourceHandle,
) -> Result<ZipValidation, AppError> {
    if !is_zip_container(resource)? {
        return Ok(ZipValidation::default());
    }
    let reader = resource.open_seekable_reader()?;
    let mut archive = ZipArchive::new(BufReader::new(BoxedReadSeek(reader)))
        .map_err(|_| AppError::corrupted_document("invalid spreadsheet zip archive"))?;
    validate_zip_archive(&mut archive)
}

/// ODS sheets are parsed eagerly and densely by calamine, expanding
/// `number-rows/columns-repeated`. Pre-scan `content.xml` and reject sheets
/// whose non-empty bounding box would force a huge dense allocation.
fn check_ods_dense_bounds<R: std::io::Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
) -> Result<(), AppError> {
    const MAX_ODS_DENSE_CELLS: u64 = 8_000_000;
    let Ok(xml) = read_zip_text_limited(archive, "content.xml", MAX_TEXT_ENTRY_BYTES) else {
        return Ok(());
    };
    let Ok(doc) = Document::parse(&xml) else {
        return Ok(());
    };
    fn collect_ods_rows<'a>(node: roxmltree::Node<'a, 'a>, out: &mut Vec<roxmltree::Node<'a, 'a>>) {
        for child in node.children().filter(|n| n.is_element()) {
            match child.tag_name().name() {
                "table-row" => out.push(child),
                "table-header-rows" | "table-row-group" => collect_ods_rows(child, out),
                _ => {}
            }
        }
    }

    for table in doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "table")
    {
        let mut row_cursor: u64 = 0;
        let mut first_nonempty: Option<u64> = None;
        let mut last_nonempty: u64 = 0;
        let mut max_col_extent: u64 = 0;
        let mut rows = Vec::new();
        collect_ods_rows(table, &mut rows);
        for row in rows {
            let row_repeats: u64 = attr_local(row, "number-rows-repeated")
                .and_then(|v| v.parse().ok())
                .unwrap_or(1)
                .max(1);
            let mut col_cursor: u64 = 0;
            let mut row_nonempty_extent: u64 = 0;
            for cell in row.children().filter(|n| {
                n.is_element() && matches!(n.tag_name().name(), "table-cell" | "covered-table-cell")
            }) {
                let col_repeats: u64 = attr_local(cell, "number-columns-repeated")
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(1)
                    .max(1);
                let has_value = cell.attributes().any(|a| {
                    matches!(
                        a.name(),
                        "value"
                            | "date-value"
                            | "time-value"
                            | "boolean-value"
                            | "string-value"
                            | "currency"
                            | "formula"
                    )
                }) || cell
                    .descendants()
                    .any(|n| n.is_text() && n.text().is_some_and(|t| !t.trim().is_empty()));
                if has_value {
                    row_nonempty_extent = col_cursor.saturating_add(col_repeats);
                }
                col_cursor = col_cursor.saturating_add(col_repeats);
            }
            if row_nonempty_extent > 0 {
                if first_nonempty.is_none() {
                    first_nonempty = Some(row_cursor);
                }
                last_nonempty = row_cursor.saturating_add(row_repeats - 1);
                max_col_extent = max_col_extent.max(row_nonempty_extent);
            }
            row_cursor = row_cursor.saturating_add(row_repeats);
        }
        if let Some(first) = first_nonempty {
            let rows = last_nonempty.saturating_sub(first).saturating_add(1);
            if rows.saturating_mul(max_col_extent) > MAX_ODS_DENSE_CELLS {
                return Err(AppError::corrupted_document(
                    "spreadsheet sheet exceeds sparse cell budget",
                ));
            }
        }
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct XfNumFmt {
    pub num_fmt_id: u32,
    pub format_code: String,
}

#[derive(Debug, Clone)]
pub struct SheetInfoEntry {
    pub path: String,
    pub hidden: bool,
}

#[derive(Debug, Clone, Default)]
pub struct WorkbookMeta {
    pub sheets: HashMap<String, SheetInfoEntry>,
    pub is_date_1904: bool,
    pub styles: Vec<SheetCellStyle>,
    pub xf_to_style: Vec<usize>,
    pub xf_numfmts: Vec<XfNumFmt>,
    pub complex_reasons: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct SheetXmlMeta {
    pub merges: Vec<SheetMergeRange>,
    pub col_widths: HashMap<usize, u16>,
    pub row_heights: HashMap<usize, u16>,
    pub hidden_cols: HashSet<usize>,
    pub hidden_rows: HashSet<usize>,
    pub freeze_rows: usize,
    pub freeze_cols: usize,
    pub cell_xf: HashMap<(usize, usize), u16>,
    pub has_conditional_formatting: bool,
    pub styles_truncated: bool,
    pub parsed_xml: bool,
    pub has_formulas: bool,
}

impl WorkbookMeta {
    pub fn load(resource: &dyn ResourceHandle) -> Result<Self, AppError> {
        if !is_zip_container(resource)? {
            return Ok(Self::default());
        }
        let reader = resource.open_seekable_reader()?;
        let mut archive = ZipArchive::new(BufReader::new(BoxedReadSeek(reader)))
            .map_err(|_| AppError::corrupted_document("invalid spreadsheet zip archive"))?;
        let validation = validate_zip_archive(&mut archive)?;
        // ODS (content.xml, no xl/workbook.xml) needs the dense-bounds pre-scan
        // before calamine eagerly expands repeated rows/columns.
        let has_xl_workbook = archive.by_name("xl/workbook.xml").is_ok();
        let has_ods_content = archive.by_name("content.xml").is_ok();
        if has_ods_content && !has_xl_workbook {
            check_ods_dense_bounds(&mut archive)?;
        }

        let mut reasons: BTreeSet<String> = validation.complex_reasons.into_iter().collect();
        for i in 0..archive.len() {
            if let Ok(entry) = archive.by_index(i) {
                let name = entry.name();
                if name.starts_with("xl/charts/") {
                    reasons.insert("charts".to_string());
                } else if name.starts_with("xl/comments")
                    || name.starts_with("xl/threadedComments/")
                {
                    reasons.insert("comments".to_string());
                } else if name.starts_with("xl/pivotTables/") {
                    reasons.insert("pivot_tables".to_string());
                } else if name.starts_with("xl/revisions/") {
                    reasons.insert("tracked_changes".to_string());
                }
            }
        }

        let (sheets, is_date_1904) = parse_workbook_sheets(&mut archive);
        let theme = load_xl_theme(&mut archive);
        let (styles, xf_to_style, xf_numfmts, styles_truncated) =
            parse_styles(&mut archive, &theme);
        if styles_truncated {
            reasons.insert("styles_truncated".to_string());
        }

        Ok(Self {
            sheets,
            is_date_1904,
            styles,
            xf_to_style,
            xf_numfmts,
            complex_reasons: reasons.into_iter().collect(),
        })
    }

    pub fn load_sheet_meta(
        &self,
        resource: &dyn ResourceHandle,
        sheet_name: &str,
    ) -> Result<SheetXmlMeta, AppError> {
        let Some(entry) = self.sheets.get(sheet_name) else {
            return Ok(SheetXmlMeta::default());
        };
        let reader = match resource.open_seekable_reader() {
            Ok(reader) => reader,
            Err(err) if super::is_blocked_source_error(&err) => return Err(err),
            Err(_) => return Ok(SheetXmlMeta::default()),
        };
        let Ok(mut archive) = ZipArchive::new(BufReader::new(BoxedReadSeek(reader))) else {
            return Ok(SheetXmlMeta::default());
        };
        let Ok(xml) = read_zip_text_limited(&mut archive, &entry.path, MAX_SINGLE_ENTRY_BYTES)
        else {
            return Ok(SheetXmlMeta {
                styles_truncated: true,
                ..SheetXmlMeta::default()
            });
        };
        Ok(parse_sheet_xml_meta(&xml))
    }
}

impl WorkbookMeta {
    pub fn sheet_entry_size(
        &self,
        resource: &dyn ResourceHandle,
        sheet_name: &str,
    ) -> Result<Option<u64>, AppError> {
        let Some(entry) = self.sheets.get(sheet_name) else {
            return Ok(None);
        };
        let reader = match resource.open_seekable_reader() {
            Ok(reader) => reader,
            Err(err) if super::is_blocked_source_error(&err) => return Err(err),
            Err(_) => return Ok(None),
        };
        let Ok(mut archive) = ZipArchive::new(BufReader::new(BoxedReadSeek(reader))) else {
            return Ok(None);
        };
        Ok(archive.by_name(&entry.path).ok().map(|f| f.size()))
    }
}

fn load_xl_theme<R: std::io::Read + std::io::Seek>(archive: &mut ZipArchive<R>) -> ThemeData {
    let Ok(xml) = read_zip_text_limited(archive, "xl/theme/theme1.xml", MAX_TEXT_ENTRY_BYTES)
    else {
        return ThemeData::default();
    };
    ThemeData::parse(&xml)
}

fn parse_workbook_sheets<R: std::io::Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
) -> (HashMap<String, SheetInfoEntry>, bool) {
    let mut map = HashMap::new();
    let Ok(wb_xml) = read_zip_text_limited(archive, "xl/workbook.xml", MAX_TEXT_ENTRY_BYTES) else {
        return (map, false);
    };
    let Ok(wb_doc) = Document::parse(&wb_xml) else {
        return (map, false);
    };
    let is_date_1904 = wb_doc
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "workbookPr")
        .and_then(|n| attr_local(n, "date1904"))
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));

    let mut rels = HashMap::new();
    if let Ok(rels_xml) =
        read_zip_text_limited(archive, "xl/_rels/workbook.xml.rels", MAX_TEXT_ENTRY_BYTES)
    {
        if let Ok(rels_doc) = Document::parse(&rels_xml) {
            for rel in rels_doc
                .descendants()
                .filter(|n| n.is_element() && n.tag_name().name() == "Relationship")
            {
                if let (Some(id), Some(target)) = (rel.attribute("Id"), rel.attribute("Target")) {
                    if let Some(norm) = normalize_ooxml_target("xl", target) {
                        rels.insert(id.to_string(), norm);
                    }
                }
            }
        }
    }

    for sh in wb_doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "sheet")
    {
        let Some(name) = attr_local(sh, "name") else {
            continue;
        };
        let hidden = matches!(attr_local(sh, "state"), Some("hidden") | Some("veryHidden"));
        if let Some(rid) = attr_local(sh, "id") {
            if let Some(path) = rels.get(rid) {
                map.insert(
                    name.to_string(),
                    SheetInfoEntry {
                        path: path.clone(),
                        hidden,
                    },
                );
            }
        }
    }
    (map, is_date_1904)
}

fn parse_styles<R: std::io::Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    theme: &ThemeData,
) -> (Vec<SheetCellStyle>, Vec<usize>, Vec<XfNumFmt>, bool) {
    const MAX_STYLE_DEFS: usize = 100_000;
    let default_style = SheetCellStyle::default();
    let Ok(xml) = read_zip_text_limited(archive, "xl/styles.xml", MAX_TEXT_ENTRY_BYTES) else {
        // Missing styles.xml is normal; an unreadable/oversized one is a
        // visible degradation, not a silent one.
        let present = archive.by_name("xl/styles.xml").is_ok();
        return (vec![default_style], Vec::new(), Vec::new(), present);
    };
    let Ok(doc) = Document::parse(&xml) else {
        return (vec![default_style], Vec::new(), Vec::new(), true);
    };
    let mut truncated = false;

    let mut num_fmts: HashMap<u32, String> = HashMap::new();
    if let Some(nfs) = doc
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "numFmts")
    {
        for nf in nfs
            .children()
            .filter(|n| n.is_element() && n.tag_name().name() == "numFmt")
        {
            if let (Some(id), Some(code)) = (
                attr_local(nf, "numFmtId").and_then(|s| s.parse::<u32>().ok()),
                attr_local(nf, "formatCode"),
            ) {
                num_fmts.insert(id, code.to_string());
            }
        }
    }

    #[derive(Clone, Default)]
    struct FontDef {
        bold: bool,
        italic: bool,
        color: Option<String>,
        size: Option<u8>,
    }
    let mut fonts = Vec::new();
    if let Some(fs) = doc
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "fonts")
    {
        for f in fs
            .children()
            .filter(|n| n.is_element() && n.tag_name().name() == "font")
            .take(MAX_STYLE_DEFS)
        {
            let bold = child_named(f, "b").is_some_and(|n| attr_local(n, "val") != Some("0"));
            let italic = child_named(f, "i").is_some_and(|n| attr_local(n, "val") != Some("0"));
            let color = child_named(f, "color").and_then(|c| resolve_xl_color(c, theme));
            let size = child_named(f, "sz")
                .and_then(|s| attr_local(s, "val"))
                .and_then(|v| v.parse::<f32>().ok())
                .map(|pt| pt.round().clamp(8.0, 36.0) as u8);
            fonts.push(FontDef {
                bold,
                italic,
                color,
                size,
            });
        }
    }

    let mut fills: Vec<Option<String>> = Vec::new();
    if let Some(fls) = doc
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "fills")
    {
        for fl in fls
            .children()
            .filter(|n| n.is_element() && n.tag_name().name() == "fill")
            .take(MAX_STYLE_DEFS)
        {
            let mut bg = None;
            if let Some(pf) = child_named(fl, "patternFill") {
                if attr_local(pf, "patternType") == Some("solid") {
                    bg = child_named(pf, "fgColor").and_then(|c| resolve_xl_color(c, theme));
                }
            }
            fills.push(bg);
        }
    }

    let mut borders: Vec<u8> = Vec::new();
    if let Some(bds) = doc
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "borders")
    {
        for bd in bds
            .children()
            .filter(|n| n.is_element() && n.tag_name().name() == "border")
            .take(MAX_STYLE_DEFS)
        {
            let mut mask = 0u8;
            if child_named(bd, "top").is_some_and(|s| attr_local(s, "style").is_some()) {
                mask |= 1;
            }
            if child_named(bd, "right").is_some_and(|s| attr_local(s, "style").is_some()) {
                mask |= 2;
            }
            if child_named(bd, "bottom").is_some_and(|s| attr_local(s, "style").is_some()) {
                mask |= 4;
            }
            if child_named(bd, "left").is_some_and(|s| attr_local(s, "style").is_some()) {
                mask |= 8;
            }
            borders.push(mask);
        }
    }

    let mut styles = vec![default_style];
    let mut xf_to_style = Vec::new();
    let mut xf_numfmts = Vec::new();

    if let Some(xfs) = doc
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "cellXfs")
    {
        let xf_total = xfs
            .children()
            .filter(|n| n.is_element() && n.tag_name().name() == "xf")
            .count();
        if xf_total > MAX_STYLE_DEFS {
            truncated = true;
        }
        for xf in xfs
            .children()
            .filter(|n| n.is_element() && n.tag_name().name() == "xf")
            .take(MAX_STYLE_DEFS)
        {
            let num_fmt_id = attr_local(xf, "numFmtId")
                .and_then(|s| s.parse::<u32>().ok())
                .unwrap_or(0);
            let format_code = num_fmts.get(&num_fmt_id).cloned().unwrap_or_default();
            xf_numfmts.push(XfNumFmt {
                num_fmt_id,
                format_code,
            });

            let font_id = attr_local(xf, "fontId")
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(0);
            let fill_id = attr_local(xf, "fillId")
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(0);
            let border_id = attr_local(xf, "borderId")
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(0);

            let f = fonts.get(font_id).cloned().unwrap_or_default();
            let bg = fills.get(fill_id).cloned().flatten();
            let bmask = borders.get(border_id).copied().unwrap_or(0);
            let align_node = child_named(xf, "alignment");
            let align = align_node
                .and_then(|a| attr_local(a, "horizontal"))
                .map(|h| match h {
                    "center" | "centerContinuous" => "center".to_string(),
                    "right" => "right".to_string(),
                    _ => "left".to_string(),
                });
            let valign = align_node
                .and_then(|a| attr_local(a, "vertical"))
                .map(|v| match v {
                    "top" => "top".to_string(),
                    "bottom" => "bottom".to_string(),
                    _ => "middle".to_string(),
                });
            let wrap = align_node
                .and_then(|a| attr_local(a, "wrapText"))
                .is_some_and(|w| w == "1" || w.eq_ignore_ascii_case("true"));

            let style = SheetCellStyle {
                bold: f.bold,
                italic: f.italic,
                color: f.color,
                bg_color: bg,
                align,
                valign,
                wrap,
                border_mask: bmask,
                font_size: f.size,
            };

            let style_idx = if let Some(pos) = styles.iter().position(|s| s == &style) {
                pos
            } else {
                styles.push(style);
                styles.len() - 1
            };
            xf_to_style.push(style_idx);
        }
    }

    (styles, xf_to_style, xf_numfmts, truncated)
}

fn resolve_xl_color(node: Node<'_, '_>, theme: &ThemeData) -> Option<String> {
    if let Some(rgb) = attr_local(node, "rgb") {
        let clean = rgb.trim().trim_start_matches('#');
        if clean.len() == 8 && clean.chars().all(|c| c.is_ascii_hexdigit()) {
            let alpha = u8::from_str_radix(&clean[0..2], 16).unwrap_or(255);
            if alpha > 0 {
                return Some(format!("#{}", clean[2..].to_ascii_uppercase()));
            }
        } else if clean.len() == 6 && clean.chars().all(|c| c.is_ascii_hexdigit()) {
            return Some(format!("#{}", clean.to_ascii_uppercase()));
        }
    }
    if let Some(theme_idx) = attr_local(node, "theme").and_then(|s| s.parse::<usize>().ok()) {
        // OOXML spreadsheet theme index order: 0=lt1, 1=dk1, 2=lt2, 3=dk2, 4..9=accent1..6
        let slot = match theme_idx {
            0 => "lt1",
            1 => "dk1",
            2 => "lt2",
            3 => "dk2",
            4 => "accent1",
            5 => "accent2",
            6 => "accent3",
            7 => "accent4",
            8 => "accent5",
            9 => "accent6",
            _ => return None,
        };
        if let Some(base) = theme.colors.get(slot) {
            if let Some(tint) = attr_local(node, "tint").and_then(|s| s.parse::<f64>().ok()) {
                return Some(apply_xl_tint(base, tint));
            }
            return Some(base.clone());
        }
    }
    None
}

fn apply_xl_tint(hex: &str, tint: f64) -> String {
    let Some(clean) = hex.strip_prefix('#') else {
        return hex.to_string();
    };
    if clean.len() != 6 {
        return hex.to_string();
    }
    let r = f64::from(u8::from_str_radix(&clean[0..2], 16).unwrap_or(0));
    let g = f64::from(u8::from_str_radix(&clean[2..4], 16).unwrap_or(0));
    let b = f64::from(u8::from_str_radix(&clean[4..6], 16).unwrap_or(0));
    let adj = |c: f64| -> u8 {
        let res = if tint < 0.0 {
            c * (1.0 + tint)
        } else {
            c + (255.0 - c) * tint
        };
        res.round().clamp(0.0, 255.0) as u8
    };
    format!("#{:02X}{:02X}{:02X}", adj(r), adj(g), adj(b))
}

fn contains_formula_element(xml: &str) -> bool {
    // Search for the local name, not each possible delimiter (or every 'f' in cell text).
    let bytes = xml.as_bytes();
    ["<f", ":f"].iter().any(|name| {
        xml.match_indices(name).any(|(i, _)| {
            bytes
                .get(i + 2)
                .is_some_and(|&b| matches!(b, b'>' | b'/') || b.is_ascii_whitespace())
        })
    })
}

fn parse_sheet_xml_meta(xml: &str) -> SheetXmlMeta {
    let mut meta = SheetXmlMeta::default();
    if xml.contains("<conditionalFormatting") || xml.contains(":conditionalFormatting") {
        meta.has_conditional_formatting = true;
    }
    if xml.len() > FULL_CELL_STYLE_XML_LIMIT {
        // Fast path for massive sheets (e.g., 100k rows): extract only header/footer meta tags.
        // Per-cell styles are dropped; surface that instead of degrading silently.
        meta.parsed_xml = true;
        meta.has_formulas = contains_formula_element(xml);
        meta.styles_truncated = true;
        extract_tag_slice_meta(xml, &mut meta);
        return meta;
    }

    let Ok(doc) = Document::parse(xml) else {
        return meta;
    };
    meta.parsed_xml = true;

    if let Some(pane) = doc
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "pane")
    {
        if matches!(
            attr_local(pane, "state"),
            Some("frozen") | Some("frozenSplit")
        ) {
            meta.freeze_cols = attr_local(pane, "xSplit")
                .and_then(|s| s.parse::<f64>().ok())
                .map(|v| v.round().max(0.0) as usize)
                .unwrap_or(0);
            meta.freeze_rows = attr_local(pane, "ySplit")
                .and_then(|s| s.parse::<f64>().ok())
                .map(|v| v.round().max(0.0) as usize)
                .unwrap_or(0);
        }
    }

    for col in doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "col")
    {
        let min_c = attr_local(col, "min")
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(1)
            .saturating_sub(1);
        let max_c = attr_local(col, "max")
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(min_c + 1)
            .saturating_sub(1);
        let hidden = attr_local(col, "hidden").is_some_and(|v| v == "1" || v == "true");
        if hidden {
            for idx in min_c..=max_c.min(min_c + 256) {
                if meta.hidden_cols.len() < MAX_STYLED_CELLS {
                    meta.hidden_cols.insert(idx);
                }
            }
            continue;
        }
        let px = if let Some(w) = attr_local(col, "width").and_then(|s| s.parse::<f64>().ok()) {
            ((w * 7.5) + 12.0).round().clamp(48.0, 480.0) as u16
        } else {
            0
        };
        if px > 0 {
            for idx in min_c..=max_c.min(min_c + 256) {
                meta.col_widths.insert(idx, px);
            }
        }
    }

    for mc in doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "mergeCell")
    {
        if let Some(ref_str) = attr_local(mc, "ref") {
            if let Some(range) = parse_a1_range(ref_str) {
                if meta.merges.len() < 50_000 {
                    meta.merges.push(range);
                } else {
                    meta.styles_truncated = true;
                }
            }
        }
    }

    for row in doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "row")
    {
        if !meta.has_formulas
            && row
                .children()
                .filter(|n| n.is_element() && n.tag_name().name() == "c")
                .any(|c| {
                    c.children()
                        .any(|n| n.is_element() && n.tag_name().name() == "f")
                })
        {
            meta.has_formulas = true;
        }
        let row_idx = attr_local(row, "r")
            .and_then(|s| s.parse::<usize>().ok())
            .map(|r| r.saturating_sub(1));
        if let Some(r) = row_idx {
            let row_hidden = attr_local(row, "hidden").is_some_and(|v| v == "1" || v == "true");
            if row_hidden && meta.hidden_rows.len() < MAX_STYLED_CELLS {
                meta.hidden_rows.insert(r);
            }
            if let Some(ht) = attr_local(row, "ht").and_then(|s| s.parse::<f64>().ok()) {
                if meta.row_heights.len() < MAX_STYLED_CELLS {
                    let px = (ht * 96.0 / 72.0).round().clamp(18.0, 240.0) as u16;
                    meta.row_heights.insert(r, px);
                }
            }
        }
        if meta.cell_xf.len() >= MAX_STYLED_CELLS {
            meta.styles_truncated = true;
            continue;
        }
        for c in row
            .children()
            .filter(|n| n.is_element() && n.tag_name().name() == "c")
        {
            let Some(xf) = attr_local(c, "s").and_then(|s| s.parse::<u16>().ok()) else {
                continue;
            };
            if xf == 0 {
                continue;
            }
            if let Some((r, col)) = attr_local(c, "r").and_then(parse_a1_cell) {
                meta.cell_xf.insert((r, col), xf);
            }
        }
    }

    meta
}

fn extract_tag_slice_meta(xml: &str, meta: &mut SheetXmlMeta) {
    // Parse small prefix before <sheetData> (sheetViews, cols) if present
    if let Some(sd_idx) = xml.find("<sheetData") {
        let prefix = format!("{}</worksheet>", &xml[..sd_idx]);
        if let Ok(doc) = Document::parse(&prefix) {
            if let Some(pane) = doc
                .descendants()
                .find(|n| n.is_element() && n.tag_name().name() == "pane")
            {
                if matches!(
                    attr_local(pane, "state"),
                    Some("frozen") | Some("frozenSplit")
                ) {
                    meta.freeze_cols = attr_local(pane, "xSplit")
                        .and_then(|s| s.parse::<f64>().ok())
                        .map(|v| v.round().max(0.0) as usize)
                        .unwrap_or(0);
                    meta.freeze_rows = attr_local(pane, "ySplit")
                        .and_then(|s| s.parse::<f64>().ok())
                        .map(|v| v.round().max(0.0) as usize)
                        .unwrap_or(0);
                }
            }
        }
    }
    // Parse <mergeCells>...</mergeCells> suffix if present
    if let Some(start) = xml.find("<mergeCells") {
        if let Some(rel_end) = xml[start..].find("</mergeCells>") {
            let frag = &xml[start..start + rel_end + "</mergeCells>".len()];
            if let Ok(doc) = Document::parse(frag) {
                for mc in doc
                    .descendants()
                    .filter(|n| n.is_element() && n.tag_name().name() == "mergeCell")
                {
                    if let Some(ref_str) = attr_local(mc, "ref") {
                        if let Some(range) = parse_a1_range(ref_str) {
                            meta.merges.push(range);
                        }
                    }
                }
            }
        }
    }
}

pub(crate) fn parse_a1_cell(cell_ref: &str) -> Option<(usize, usize)> {
    let mut col: usize = 0;
    let mut row_start = 0;
    for (idx, b) in cell_ref.bytes().enumerate() {
        if b.is_ascii_alphabetic() {
            let up = b.to_ascii_uppercase();
            col = col * 26 + usize::from(up - b'A') + 1;
            row_start = idx + 1;
        } else {
            break;
        }
    }
    if col == 0 || row_start == 0 || row_start >= cell_ref.len() {
        return None;
    }
    let row = cell_ref[row_start..].parse::<usize>().ok()?;
    if row == 0 {
        return None;
    }
    Some((row - 1, col - 1))
}

fn parse_a1_range(range_ref: &str) -> Option<SheetMergeRange> {
    let (start_s, end_s) = range_ref.split_once(':')?;
    let (sr, sc) = parse_a1_cell(start_s.trim())?;
    let (er, ec) = parse_a1_cell(end_s.trim())?;
    Some(SheetMergeRange {
        start_row: sr.min(er),
        start_col: sc.min(ec),
        end_row: sr.max(er),
        end_col: sc.max(ec),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Write};
    use zip::write::SimpleFileOptions;

    #[test]
    fn ods_dense_bounds_counts_repeated_nonempty_columns_and_header_rows() {
        let content_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<office:document-content
  xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
  xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0">
  <office:body><office:spreadsheet>
    <table:table table:name="Bomb">
      <table:table-header-rows>
        <table:table-row table:number-rows-repeated="10">
          <table:table-cell office:value="1" table:number-columns-repeated="10000000"/>
        </table:table-row>
      </table:table-header-rows>
    </table:table>
  </office:spreadsheet></office:body>
</office:document-content>"#;
        let mut buf = Vec::new();
        {
            let mut w = zip::ZipWriter::new(Cursor::new(&mut buf));
            w.start_file("content.xml", SimpleFileOptions::default())
                .unwrap();
            w.write_all(content_xml.as_bytes()).unwrap();
            w.finish().unwrap();
        }
        let mut archive = ZipArchive::new(Cursor::new(buf)).unwrap();
        let err =
            check_ods_dense_bounds(&mut archive).expect_err("repeated cells must be rejected");
        assert!(matches!(
            err.code,
            omniview_core::ErrorCode::CorruptedDocument
        ));
    }

    #[test]
    fn parse_sheet_xml_meta_tracks_formula_presence_across_normal_and_fast_paths() {
        assert!(contains_formula_element("<x:f\n t=\"shared\"/>"));
        assert!(contains_formula_element("<f\tt=\"shared\"/>"));
        assert!(!contains_formula_element("<filter/><x:fill/>"));
        let plain_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData>
</worksheet>"#;
        let plain_meta = parse_sheet_xml_meta(plain_xml);
        assert!(plain_meta.parsed_xml);
        assert!(!plain_meta.has_formulas);

        let formula_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData><row r="1"><c r="A1"><f>1+2</f><v>3</v></c></row></sheetData>
</worksheet>"#;
        let formula_meta = parse_sheet_xml_meta(formula_xml);
        assert!(formula_meta.parsed_xml);
        assert!(formula_meta.has_formulas);

        let pad = " ".repeat(FULL_CELL_STYLE_XML_LIMIT + 64);
        let big_plain = format!(
            "<worksheet><sheetData>{pad}<row r=\"1\"><c r=\"A1\"><v>1</v></c></row></sheetData></worksheet>"
        );
        let big_plain_meta = parse_sheet_xml_meta(&big_plain);
        assert!(big_plain_meta.parsed_xml);
        assert!(big_plain_meta.styles_truncated);
        assert!(!big_plain_meta.has_formulas);

        let big_formula = format!(
            "<worksheet><sheetData>{pad}<row r=\"1\"><c r=\"A1\"><f>SUM(B1:B2)</f><v>5</v></c></row></sheetData></worksheet>"
        );
        let big_formula_meta = parse_sheet_xml_meta(&big_formula);
        assert!(big_formula_meta.parsed_xml);
        assert!(big_formula_meta.styles_truncated);
        assert!(big_formula_meta.has_formulas);
    }
}
