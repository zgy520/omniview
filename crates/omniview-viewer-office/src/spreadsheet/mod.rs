pub mod numfmt;
pub mod xlsx_meta;

use self::numfmt::{
    format_excel_serial_date_with_epoch, format_general_float, format_number_with_numfmt_epoch,
};
use self::xlsx_meta::{validate_spreadsheet_zip_if_applicable, SheetXmlMeta, WorkbookMeta};
use crate::{
    SheetCellStyle, SheetFormulaCell, SheetMeta, SheetRangeResponse, SheetSearchHit,
    SheetSearchResponse,
};
use calamine::{
    open_workbook_auto_from_rs, Data, ExcelDateTime, ExcelDateTimeType, Range, Reader, Sheets,
};
use omniview_core::{AppError, CancelToken, ReadSeek, ResourceHandle, TextChunk};
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::io::{self, BufReader, Read, Seek, SeekFrom};
use std::sync::{Arc, Mutex};

const MAX_CACHED_SHEETS: usize = 4;
pub const MAX_CACHED_SHEET_BYTES: usize = 32 * 1024 * 1024;
const MAX_READ_RANGE_ROWS: usize = 500;
const MAX_READ_RANGE_COLS: usize = 200;

pub struct ResourceReadSeek {
    handle: Arc<dyn ResourceHandle>,
    pos: u64,
    inner: Option<BufReader<Box<dyn ReadSeek + Send>>>,
}

impl ResourceReadSeek {
    fn new(handle: Arc<dyn ResourceHandle>) -> Self {
        Self {
            handle,
            pos: 0,
            inner: None,
        }
    }

    fn ensure_reader(&mut self) -> io::Result<&mut BufReader<Box<dyn ReadSeek + Send>>> {
        if self.inner.is_none() {
            let mut raw = self
                .handle
                .open_seekable_reader()
                .map_err(|e| io::Error::other(e.to_string()))?;
            if self.pos > 0 {
                raw.seek(SeekFrom::Start(self.pos))?;
            }
            self.inner = Some(BufReader::new(raw));
        }
        Ok(self.inner.as_mut().expect("reader initialized"))
    }
}

impl Clone for ResourceReadSeek {
    fn clone(&self) -> Self {
        Self {
            handle: Arc::clone(&self.handle),
            pos: self.pos,
            inner: None,
        }
    }
}

impl Read for ResourceReadSeek {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let reader = self.ensure_reader()?;
        let n = reader.read(buf)?;
        self.pos += n as u64;
        Ok(n)
    }
}

impl Seek for ResourceReadSeek {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        let reader = self.ensure_reader()?;
        let new_pos = reader.seek(pos)?;
        self.pos = new_pos;
        Ok(new_pos)
    }
}

struct CachedSheetData {
    range: Range<Data>,
    formulas: Option<Range<String>>,
    formulas_loaded: bool,
    meta: SheetXmlMeta,
    estimated_bytes: usize,
}

fn estimate_sheet_bytes(
    range: &Range<Data>,
    formulas: Option<&Range<String>>,
    meta: &SheetXmlMeta,
) -> usize {
    let mut bytes = range
        .width()
        .saturating_mul(range.height())
        .saturating_mul(std::mem::size_of::<Data>());
    for (_, _, cell) in range.used_cells() {
        match cell {
            Data::String(s) | Data::DateTimeIso(s) | Data::DurationIso(s) => {
                bytes = bytes.saturating_add(s.len());
            }
            _ => {}
        }
    }
    if let Some(f_range) = formulas {
        bytes = bytes.saturating_add(
            f_range
                .width()
                .saturating_mul(f_range.height())
                .saturating_mul(std::mem::size_of::<String>()),
        );
        for (_, _, f) in f_range.used_cells() {
            bytes = bytes.saturating_add(f.len());
        }
    }
    bytes = bytes
        .saturating_add(meta.cell_xf.len().saturating_mul(24))
        .saturating_add(meta.col_widths.len().saturating_mul(16))
        .saturating_add(meta.row_heights.len().saturating_mul(16))
        .saturating_add(meta.merges.len().saturating_mul(32));
    bytes.max(256)
}

struct WorkbookState {
    workbook: Option<Sheets<ResourceReadSeek>>,
    sheet_names: Vec<String>,
    cached_sheets: HashMap<usize, CachedSheetData>,
    lru_order: VecDeque<usize>,
    max_cached_bytes: usize,
    total_cached_bytes: usize,
}

impl WorkbookState {
    fn ensure_workbook(
        &mut self,
        resource: &Arc<dyn ResourceHandle>,
    ) -> Result<&mut Sheets<ResourceReadSeek>, AppError> {
        if self.workbook.is_none() {
            validate_spreadsheet_zip_if_applicable(resource.as_ref())?;
            let wb = open_workbook_auto_from_rs(ResourceReadSeek::new(Arc::clone(resource)))
                .map_err(|_| {
                    AppError::corrupted_document("failed to reopen spreadsheet workbook")
                })?;
            self.workbook = Some(wb);
        }
        self.workbook
            .as_mut()
            .ok_or_else(|| AppError::internal("missing workbook handle"))
    }

    fn touch(&mut self, idx: usize) {
        if let Some(pos) = self.lru_order.iter().position(|&x| x == idx) {
            self.lru_order.remove(pos);
        }
        self.lru_order.push_back(idx);
    }

    fn insert_cached(&mut self, idx: usize, data: CachedSheetData) {
        if let Some(prev) = self.cached_sheets.remove(&idx) {
            self.total_cached_bytes = self.total_cached_bytes.saturating_sub(prev.estimated_bytes);
            if let Some(pos) = self.lru_order.iter().position(|&x| x == idx) {
                self.lru_order.remove(pos);
            }
        }
        while !self.cached_sheets.is_empty()
            && (self.cached_sheets.len() >= MAX_CACHED_SHEETS
                || self.total_cached_bytes.saturating_add(data.estimated_bytes)
                    > self.max_cached_bytes)
        {
            if let Some(oldest) = self.lru_order.pop_front() {
                if let Some(removed) = self.cached_sheets.remove(&oldest) {
                    self.total_cached_bytes = self
                        .total_cached_bytes
                        .saturating_sub(removed.estimated_bytes);
                }
            } else {
                break;
            }
        }
        self.total_cached_bytes = self.total_cached_bytes.saturating_add(data.estimated_bytes);
        self.cached_sheets.insert(idx, data);
        self.touch(idx);
    }
}

pub struct SpreadsheetDoc {
    resource: Arc<dyn ResourceHandle>,
    state: Mutex<WorkbookState>,
    initial_sheets: Vec<SheetMeta>,
    wb_meta: WorkbookMeta,
    complex_reasons: Mutex<Vec<String>>,
}

impl SpreadsheetDoc {
    pub fn open(resource: Arc<dyn ResourceHandle>) -> Result<Self, AppError> {
        // Validate ZIP structure and load OOXML metadata BEFORE invoking calamine so ZIP bombs
        // are rejected before calamine touches the archive.
        let wb_meta = WorkbookMeta::load(resource.as_ref())?;
        let mut workbook = open_workbook_auto_from_rs(ResourceReadSeek::new(Arc::clone(&resource)))
            .map_err(|_| AppError::corrupted_document("failed to open spreadsheet workbook"))?;

        let sheet_names = workbook.sheet_names();
        if sheet_names.is_empty() {
            return Err(AppError::corrupted_document("workbook has no sheets"));
        }

        // Eagerly validate & measure sheet 0 so corrupted sheets fail before Recent Files entry.
        let first_range = workbook
            .worksheet_range(&sheet_names[0])
            .map_err(|_| AppError::corrupted_document("failed to parse first worksheet"))?;
        let first_meta = wb_meta.load_sheet_meta(resource.as_ref(), &sheet_names[0]);
        let (first_rows, first_cols) = range_total_bounds(&first_range);

        let mut reasons: BTreeSet<String> = wb_meta.complex_reasons.iter().cloned().collect();
        if first_meta.has_conditional_formatting {
            reasons.insert("conditional_formatting".to_string());
        }

        let first_bytes = estimate_sheet_bytes(&first_range, None, &first_meta);
        let mut cached_sheets = HashMap::new();
        cached_sheets.insert(
            0,
            CachedSheetData {
                range: first_range,
                formulas: None,
                formulas_loaded: false,
                meta: first_meta,
                estimated_bytes: first_bytes,
            },
        );
        let mut lru_order = VecDeque::new();
        lru_order.push_back(0);

        let initial_sheets = sheet_names
            .iter()
            .enumerate()
            .map(|(idx, name)| {
                let hidden = wb_meta.sheets.get(name).is_some_and(|s| s.hidden);
                if idx == 0 {
                    SheetMeta {
                        index: 0,
                        name: name.clone(),
                        row_count: first_rows,
                        col_count: first_cols,
                        hidden,
                    }
                } else {
                    SheetMeta {
                        index: idx,
                        name: name.clone(),
                        row_count: 0,
                        col_count: 0,
                        hidden,
                    }
                }
            })
            .collect();

        Ok(Self {
            resource,
            state: Mutex::new(WorkbookState {
                workbook: Some(workbook),
                sheet_names,
                cached_sheets,
                lru_order,
                max_cached_bytes: MAX_CACHED_SHEET_BYTES,
                total_cached_bytes: first_bytes,
            }),
            initial_sheets,
            wb_meta,
            complex_reasons: Mutex::new(reasons.into_iter().collect()),
        })
    }

    pub fn initial_sheets(&self) -> &[SheetMeta] {
        &self.initial_sheets
    }

    pub fn complex_element_reasons(&self) -> Vec<String> {
        self.complex_reasons
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    fn ensure_sheet_loaded<'a>(
        &self,
        guard: &'a mut WorkbookState,
        sheet_index: usize,
    ) -> Result<(&'a str, &'a CachedSheetData), AppError> {
        let name = guard.sheet_names.get(sheet_index).cloned().ok_or_else(|| {
            AppError::internal(format!("sheet index {sheet_index} out of bounds"))
        })?;

        if !guard.cached_sheets.contains_key(&sheet_index) {
            let range = {
                let wb = guard.ensure_workbook(&self.resource)?;
                wb.worksheet_range(&name)
                    .map_err(|_| AppError::corrupted_document("failed to parse worksheet"))?
            };
            let meta = self.wb_meta.load_sheet_meta(self.resource.as_ref(), &name);
            if meta.has_conditional_formatting {
                let mut reasons = self
                    .complex_reasons
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                if !reasons.iter().any(|r| r == "conditional_formatting") {
                    reasons.push("conditional_formatting".to_string());
                    reasons.sort();
                }
            }
            let estimated_bytes = estimate_sheet_bytes(&range, None, &meta);
            guard.insert_cached(
                sheet_index,
                CachedSheetData {
                    range,
                    formulas: None,
                    formulas_loaded: false,
                    meta,
                    estimated_bytes,
                },
            );
        } else {
            guard.touch(sheet_index);
        }

        let name_ref = guard.sheet_names[sheet_index].as_str();
        let cached = guard
            .cached_sheets
            .get(&sheet_index)
            .ok_or_else(|| AppError::internal("missing cached sheet"))?;
        Ok((name_ref, cached))
    }

    fn ensure_sheet_formulas_loaded(
        &self,
        guard: &mut WorkbookState,
        sheet_index: usize,
    ) -> Result<(), AppError> {
        let already_loaded = guard
            .cached_sheets
            .get(&sheet_index)
            .is_some_and(|c| c.formulas_loaded);
        if already_loaded {
            return Ok(());
        }
        let name = guard.sheet_names.get(sheet_index).cloned().ok_or_else(|| {
            AppError::internal(format!("sheet index {sheet_index} out of bounds"))
        })?;
        let formulas = guard
            .ensure_workbook(&self.resource)?
            .worksheet_formula(&name)
            .ok();

        let delta: isize;
        if let Some(entry) = guard.cached_sheets.get_mut(&sheet_index) {
            let old_bytes = entry.estimated_bytes;
            entry.formulas = formulas;
            entry.formulas_loaded = true;
            let new_bytes =
                estimate_sheet_bytes(&entry.range, entry.formulas.as_ref(), &entry.meta);
            entry.estimated_bytes = new_bytes;
            delta = (new_bytes as isize).saturating_sub(old_bytes as isize);
        } else {
            return Ok(());
        }
        if delta >= 0 {
            guard.total_cached_bytes = guard.total_cached_bytes.saturating_add(delta as usize);
        } else {
            guard.total_cached_bytes = guard
                .total_cached_bytes
                .saturating_sub(delta.unsigned_abs());
        }
        while guard.cached_sheets.len() > 1 && guard.total_cached_bytes > guard.max_cached_bytes {
            let Some(oldest_pos) = guard.lru_order.iter().position(|&id| id != sheet_index) else {
                break;
            };
            let oldest = guard.lru_order.remove(oldest_pos).expect("valid pos");
            if let Some(removed) = guard.cached_sheets.remove(&oldest) {
                guard.total_cached_bytes = guard
                    .total_cached_bytes
                    .saturating_sub(removed.estimated_bytes);
            }
        }
        Ok(())
    }

    pub fn read_range(
        &self,
        sheet_index: usize,
        row_start: usize,
        row_count: usize,
        col_start: usize,
        col_count: usize,
    ) -> Result<SheetRangeResponse, AppError> {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = self.ensure_sheet_loaded(&mut guard, sheet_index)?;
        self.ensure_sheet_formulas_loaded(&mut guard, sheet_index)?;
        let sheet_name = guard.sheet_names[sheet_index].clone();
        let cached = guard
            .cached_sheets
            .get(&sheet_index)
            .ok_or_else(|| AppError::internal("missing cached sheet"))?;

        let (total_rows, total_cols) = range_total_bounds(&cached.range);
        let row_end =
            (row_start.saturating_add(row_count.min(MAX_READ_RANGE_ROWS))).min(total_rows);
        let col_end =
            (col_start.saturating_add(col_count.min(MAX_READ_RANGE_COLS))).min(total_cols);

        let mut rows = Vec::with_capacity(row_end.saturating_sub(row_start));
        let mut cell_types = Vec::with_capacity(row_end.saturating_sub(row_start));
        let mut cell_styles = Vec::with_capacity(row_end.saturating_sub(row_start));
        let mut formulas = Vec::new();
        let mut used_style_map: HashMap<usize, u16> = HashMap::from([(0usize, 0u16)]);
        let mut local_styles: Vec<SheetCellStyle> =
            vec![self.wb_meta.styles.first().cloned().unwrap_or_default()];

        for r in row_start..row_end {
            let mut row_cells = Vec::with_capacity(col_end.saturating_sub(col_start));
            let mut row_types = Vec::with_capacity(col_end.saturating_sub(col_start));
            let mut row_styles = Vec::with_capacity(col_end.saturating_sub(col_start));

            for c in col_start..col_end {
                let xf_idx = cached.meta.cell_xf.get(&(r, c)).copied().unwrap_or(0) as usize;
                let global_style_idx = self.wb_meta.xf_to_style.get(xf_idx).copied().unwrap_or(0);
                let local_style_idx = if let Some(&existing) = used_style_map.get(&global_style_idx)
                {
                    existing
                } else {
                    let next = u16::try_from(local_styles.len()).unwrap_or(0);
                    if let Some(st) = self.wb_meta.styles.get(global_style_idx) {
                        local_styles.push(st.clone());
                        used_style_map.insert(global_style_idx, next);
                        next
                    } else {
                        0
                    }
                };
                row_styles.push(local_style_idx);

                let num_fmt = self.wb_meta.xf_numfmts.get(xf_idx);
                let (text, kind) = match cached.range.get_value((r as u32, c as u32)) {
                    Some(cell) => format_cell_with_meta(
                        cell,
                        num_fmt.map(|nf| nf.num_fmt_id).unwrap_or(0),
                        num_fmt.map(|nf| nf.format_code.as_str()).unwrap_or(""),
                        self.wb_meta.is_date_1904,
                    ),
                    None => (String::new(), 0u8),
                };
                row_cells.push(text);
                row_types.push(kind);

                if let Some(ref f_range) = cached.formulas {
                    if let Some(f_str) = f_range.get_value((r as u32, c as u32)) {
                        if !f_str.is_empty() {
                            formulas.push(SheetFormulaCell {
                                row: r,
                                col: c,
                                formula: if f_str.starts_with('=') {
                                    f_str.clone()
                                } else {
                                    format!("={f_str}")
                                },
                            });
                        }
                    }
                }
            }
            rows.push(row_cells);
            cell_types.push(row_types);
            cell_styles.push(row_styles);
        }

        let col_widths: Vec<u16> = (col_start..col_end)
            .map(|c| cached.meta.col_widths.get(&c).copied().unwrap_or(0))
            .collect();
        let row_heights: Vec<u16> = (row_start..row_end)
            .map(|r| cached.meta.row_heights.get(&r).copied().unwrap_or(0))
            .collect();

        let merges = cached
            .meta
            .merges
            .iter()
            .filter(|m| {
                let in_win_row = m.end_row >= row_start && m.start_row < row_end;
                let in_win_col = m.end_col >= col_start && m.start_col < col_end;
                let in_frozen_row = m.start_row < cached.meta.freeze_rows.max(1);
                let in_frozen_col = m.start_col < cached.meta.freeze_cols;
                (in_win_row || in_frozen_row) && (in_win_col || in_frozen_col)
            })
            .cloned()
            .collect();

        Ok(SheetRangeResponse {
            sheet_index,
            sheet_name,
            total_rows,
            total_cols,
            row_start,
            col_start,
            rows,
            cell_types,
            cell_styles,
            styles: local_styles,
            formulas,
            merges,
            col_widths,
            row_heights,
            freeze_rows: cached.meta.freeze_rows,
            freeze_cols: cached.meta.freeze_cols,
        })
    }

    pub fn search_sheet(
        &self,
        sheet_index: usize,
        query: &str,
        case_sensitive: bool,
        max_hits: usize,
        cancel: &CancelToken,
    ) -> Result<SheetSearchResponse, AppError> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(SheetSearchResponse {
                hits: Vec::new(),
                total_hits: 0,
                truncated: false,
            });
        }
        let needle = if case_sensitive {
            trimmed.to_string()
        } else {
            trimmed.to_lowercase()
        };
        let cap = max_hits.clamp(1, 2000);

        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (_, cached) = self.ensure_sheet_loaded(&mut guard, sheet_index)?;
        let (start_r, start_c) = cached.range.start().unwrap_or((0, 0));

        let mut hits = Vec::new();
        let mut total_hits: u32 = 0;
        let mut truncated = false;

        for (visited, (rel_r, rel_c, cell)) in cached.range.used_cells().enumerate() {
            if visited % 1024 == 0 && cancel.is_cancelled() {
                return Err(AppError::internal("sheet search cancelled"));
            }
            if matches!(cell, Data::Empty) {
                continue;
            }
            let r = (start_r as usize).saturating_add(rel_r);
            let c = (start_c as usize).saturating_add(rel_c);
            let xf_idx = cached.meta.cell_xf.get(&(r, c)).copied().unwrap_or(0) as usize;
            let num_fmt = self.wb_meta.xf_numfmts.get(xf_idx);
            let (text, _) = format_cell_with_meta(
                cell,
                num_fmt.map(|nf| nf.num_fmt_id).unwrap_or(0),
                num_fmt.map(|nf| nf.format_code.as_str()).unwrap_or(""),
                self.wb_meta.is_date_1904,
            );
            let hay = if case_sensitive {
                text.clone()
            } else {
                text.to_lowercase()
            };
            if hay.contains(&needle) {
                total_hits = total_hits.saturating_add(1);
                if hits.len() < cap {
                    hits.push(SheetSearchHit {
                        row: r,
                        col: c,
                        value: text,
                    });
                } else {
                    truncated = true;
                }
            }
        }

        Ok(SheetSearchResponse {
            hits,
            total_hits,
            truncated,
        })
    }

    pub fn extract_text_stream(
        &self,
        sink: &mut dyn FnMut(TextChunk) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        const CHUNK_TARGET_BYTES: usize = 16 * 1024;
        let sheet_count = self.initial_sheets.len();
        let mut byte_offset = 0u64;
        let mut buf = String::new();

        for sheet_index in 0..sheet_count {
            let mut guard = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let (sheet_name_ref, cached) = self.ensure_sheet_loaded(&mut guard, sheet_index)?;
            let sheet_name = sheet_name_ref.to_string();
            let (start_r, start_c) = cached.range.start().unwrap_or((0, 0));

            if !buf.is_empty() {
                buf.push('\n');
            }
            buf.push('[');
            buf.push_str(&sheet_name);
            buf.push_str("]\n");

            let mut current_row: Option<usize> = None;
            let mut prev_col: usize = 0;
            let mut row_line = String::new();

            for (rel_r, rel_c, cell) in cached.range.used_cells() {
                if matches!(cell, Data::Empty) {
                    continue;
                }
                let r = (start_r as usize).saturating_add(rel_r);
                let c = (start_c as usize).saturating_add(rel_c);
                let xf_idx = cached.meta.cell_xf.get(&(r, c)).copied().unwrap_or(0) as usize;
                let num_fmt = self.wb_meta.xf_numfmts.get(xf_idx);
                let (text, _) = format_cell_with_meta(
                    cell,
                    num_fmt.map(|nf| nf.num_fmt_id).unwrap_or(0),
                    num_fmt.map(|nf| nf.format_code.as_str()).unwrap_or(""),
                    self.wb_meta.is_date_1904,
                );
                if text.is_empty() {
                    continue;
                }
                if current_row != Some(r) {
                    if !row_line.is_empty() {
                        buf.push_str(&row_line);
                        buf.push('\n');
                        row_line.clear();
                        if buf.len() >= CHUNK_TARGET_BYTES {
                            let chunk = std::mem::take(&mut buf);
                            let len = chunk.len() as u64;
                            sink(TextChunk {
                                text: chunk,
                                byte_offset,
                            })?;
                            byte_offset += len;
                        }
                    }
                    current_row = Some(r);
                    prev_col = c;
                } else {
                    let gap = c.saturating_sub(prev_col);
                    if gap <= 8 {
                        for _ in 0..gap.max(1) {
                            row_line.push('\t');
                        }
                    } else {
                        row_line.push('\t');
                    }
                    prev_col = c;
                }
                row_line.push_str(&text);
            }
            if !row_line.is_empty() {
                buf.push_str(&row_line);
                buf.push('\n');
            }
            if buf.len() >= CHUNK_TARGET_BYTES {
                let chunk = std::mem::take(&mut buf);
                let len = chunk.len() as u64;
                sink(TextChunk {
                    text: chunk,
                    byte_offset,
                })?;
                byte_offset += len;
            }
        }

        if !buf.is_empty() {
            sink(TextChunk {
                text: buf,
                byte_offset,
            })?;
        }
        Ok(())
    }

    pub fn trim_caches(&self) {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.cached_sheets.clear();
        guard.lru_order.clear();
        guard.total_cached_bytes = 0;
        guard.workbook = None;
    }

    #[cfg(test)]
    pub(crate) fn set_max_cached_bytes_for_test(&self, max_bytes: usize) {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.max_cached_bytes = max_bytes;
    }

    #[cfg(test)]
    pub(crate) fn cached_sheet_count(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .cached_sheets
            .len()
    }

    #[cfg(test)]
    pub(crate) fn has_open_workbook(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .workbook
            .is_some()
    }

    #[cfg(test)]
    pub(crate) fn is_sheet_formulas_loaded(&self, sheet_index: usize) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .cached_sheets
            .get(&sheet_index)
            .is_some_and(|c| c.formulas_loaded)
    }
}

fn excel_datetime_is_1904(dt: &ExcelDateTime) -> bool {
    let v = dt.as_f64();
    *dt == ExcelDateTime::new(v, ExcelDateTimeType::DateTime, true)
        || *dt == ExcelDateTime::new(v, ExcelDateTimeType::TimeDelta, true)
}

fn range_total_bounds(range: &Range<Data>) -> (usize, usize) {
    match range.end() {
        Some((end_r, end_c)) => ((end_r as usize) + 1, (end_c as usize) + 1),
        None => range.get_size(),
    }
}

fn format_cell_with_meta(
    cell: &Data,
    num_fmt_id: u32,
    format_code: &str,
    wb_is_date_1904: bool,
) -> (String, u8) {
    match cell {
        Data::Empty => (String::new(), 0),
        Data::String(s) => (s.clone(), 1),
        Data::Int(v) => {
            if num_fmt_id == 0 && format_code.is_empty() {
                (v.to_string(), 2)
            } else {
                (
                    format_number_with_numfmt_epoch(
                        *v as f64,
                        format_code,
                        num_fmt_id,
                        wb_is_date_1904,
                    ),
                    2,
                )
            }
        }
        Data::Float(v) => {
            let txt = if num_fmt_id == 0 && format_code.is_empty() {
                format_general_float(*v)
            } else {
                format_number_with_numfmt_epoch(*v, format_code, num_fmt_id, wb_is_date_1904)
            };
            (txt, 2)
        }
        Data::Bool(b) => ((if *b { "TRUE" } else { "FALSE" }).to_string(), 3),
        Data::DateTime(dt) => {
            let is_date_1904 = wb_is_date_1904 || excel_datetime_is_1904(dt);
            let txt = if num_fmt_id == 0 && format_code.is_empty() {
                format_excel_serial_date_with_epoch(dt.as_f64(), is_date_1904)
            } else {
                format_number_with_numfmt_epoch(dt.as_f64(), format_code, num_fmt_id, is_date_1904)
            };
            (txt, 4)
        }
        Data::DateTimeIso(s) | Data::DurationIso(s) => (s.clone(), 4),
        Data::Error(e) => (format!("#{e:?}"), 5),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_core::ResourceUri;
    use std::io::{Cursor, Write};
    use std::path::Path;

    struct MemHandle {
        uri: ResourceUri,
        bytes: Vec<u8>,
    }

    impl ResourceHandle for MemHandle {
        fn uri(&self) -> &ResourceUri {
            &self.uri
        }
        fn try_local_path(&self) -> Option<&Path> {
            None
        }
        fn size_bytes(&self) -> Option<u64> {
            Some(self.bytes.len() as u64)
        }
        fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
            Ok(Box::new(Cursor::new(self.bytes.clone())))
        }
        fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
            Ok(Box::new(Cursor::new(self.bytes.clone())))
        }
    }

    fn build_rich_xlsx() -> Arc<dyn ResourceHandle> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default();
            let files: &[(&str, &[u8])] = &[
                (
                    "[Content_Types].xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>"#,
                ),
                (
                    "_rels/.rels",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#,
                ),
                (
                    "xl/workbook.xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Finance" sheetId="1" r:id="rId1"/></sheets>
</workbook>"#,
                ),
                (
                    "xl/_rels/workbook.xml.rels",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>"#,
                ),
                (
                    "xl/styles.xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1"><numFmt numFmtId="164" formatCode="$#,##0.00"/></numFmts>
  <fonts count="2">
    <font><sz val="11"/></font>
    <font><b/><sz val="12"/><color rgb="FFFFFFFF"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1E3A8A"/></patternFill></fill>
  </fills>
  <borders count="1"><border/></borders>
  <cellXfs count="3">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" applyFont="1" applyFill="1"/>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="0" applyNumberFormat="1"/>
  </cellXfs>
</styleSheet>"#,
                ),
                (
                    "xl/worksheets/sheet1.xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews><sheetView workbookViewId="0"><pane ySplit="1" xSplit="1" topLeftCell="B2" activePane="bottomRight" state="frozen"/></sheetView></sheetViews>
  <cols><col min="1" max="1" width="24" customWidth="1"/></cols>
  <sheetData>
    <row r="1" ht="28" customHeight="1">
      <c r="A1" s="1" t="inlineStr"><is><t>MergedBanner</t></is></c>
      <c r="B1" s="1"/>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>Revenue</t></is></c>
      <c r="B2" s="2"><f>1000+234.5</f><v>1234.5</v></c>
    </row>
  </sheetData>
  <mergeCells count="1"><mergeCell ref="A1:B1"/></mergeCells>
</worksheet>"#,
                ),
            ];
            for (name, data) in files {
                zw.start_file(*name, opts).expect("start");
                zw.write_all(data).expect("write");
            }
            zw.finish().expect("finish");
        }
        Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/offices/rich.xlsx").expect("uri"),
            bytes: cursor.into_inner(),
        })
    }

    #[test]
    fn reads_styles_merges_formulas_freeze_panes_and_searches_sheet() {
        let doc = SpreadsheetDoc::open(build_rich_xlsx()).expect("open rich xlsx");
        let resp = doc.read_range(0, 0, 10, 0, 10).expect("range");

        assert_eq!(resp.freeze_rows, 1);
        assert_eq!(resp.freeze_cols, 1);
        assert_eq!(resp.merges.len(), 1);
        assert_eq!(resp.merges[0].end_col, 1);
        assert!(resp.col_widths[0] > 140);
        assert!(resp.row_heights[0] > 26);

        // Header style A1
        let header_style_idx = resp.cell_styles[0][0] as usize;
        assert!(resp.styles[header_style_idx].bold);
        assert_eq!(
            resp.styles[header_style_idx].bg_color.as_deref(),
            Some("#1E3A8A")
        );

        // Currency formatted value + formula at B2
        assert_eq!(resp.rows[1][1], "$1,234.50");
        assert_eq!(resp.formulas.len(), 1);
        assert_eq!(resp.formulas[0].formula, "=1000+234.5");

        let search = doc
            .search_sheet(0, "revenue", false, 50, &CancelToken::new())
            .expect("search");
        assert_eq!(search.total_hits, 1);
        assert_eq!(search.hits[0].row, 1);
        assert_eq!(search.hits[0].col, 0);

        let cancelled = CancelToken::new();
        cancelled.cancel();
        assert!(doc
            .search_sheet(0, "revenue", false, 50, &cancelled)
            .is_err());
    }

    #[test]
    fn formats_1904_date_system_xlsx_dates_accurately() {
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default();
            let files: &[(&str, &[u8])] = &[
                (
                    "[Content_Types].xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>"#,
                ),
                (
                    "_rels/.rels",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#,
                ),
                (
                    "xl/workbook.xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <workbookPr date1904="1"/>
  <sheets><sheet name="Dates" sheetId="1" r:id="rId1"/></sheets>
</workbook>"#,
                ),
                (
                    "xl/_rels/workbook.xml.rels",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>"#,
                ),
                (
                    "xl/styles.xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="1"><font><sz val="11"/></font></fonts>
  <fills count="1"><fill><patternFill patternType="none"/></fill></fills>
  <borders count="1"><border/></borders>
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
    <xf numFmtId="14" fontId="0" fillId="0" borderId="0" applyNumberFormat="1"/>
  </cellXfs>
</styleSheet>"#,
                ),
                (
                    "xl/worksheets/sheet1.xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" s="1"><v>0</v></c>
      <c r="B1" s="1"><v>44561</v></c>
    </row>
  </sheetData>
</worksheet>"#,
                ),
            ];
            for (name, data) in files {
                zw.start_file(*name, opts).expect("start");
                zw.write_all(data).expect("write");
            }
            zw.finish().expect("finish");
        }
        let handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/offices/date1904.xlsx").expect("uri"),
            bytes: cursor.into_inner(),
        });
        let doc = SpreadsheetDoc::open(handle).expect("open 1904 xlsx");
        let resp = doc.read_range(0, 0, 5, 0, 5).expect("range");
        assert_eq!(resp.rows[0][0], "1904-01-01");
        assert_eq!(resp.rows[0][1], "2026-01-01");
    }

    #[test]
    fn enforces_sheet_byte_budget_and_reloads_transparently_after_trim() {
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default();
            let files: &[(&str, &[u8])] = &[
                (
                    "[Content_Types].xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>"#,
                ),
                (
                    "_rels/.rels",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#,
                ),
                (
                    "xl/workbook.xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="S1" sheetId="1" r:id="rId1"/>
    <sheet name="S2" sheetId="2" r:id="rId2"/>
    <sheet name="S3" sheetId="3" r:id="rId3"/>
  </sheets>
</workbook>"#,
                ),
                (
                    "xl/_rels/workbook.xml.rels",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/>
</Relationships>"#,
                ),
                (
                    "xl/worksheets/sheet1.xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Sheet1Payload</t></is></c></row></sheetData>
</worksheet>"#,
                ),
                (
                    "xl/worksheets/sheet2.xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Sheet2PayloadAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA</t></is></c></row></sheetData>
</worksheet>"#,
                ),
                (
                    "xl/worksheets/sheet3.xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Sheet3PayloadBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB</t></is></c></row></sheetData>
</worksheet>"#,
                ),
            ];
            for (name, data) in files {
                zw.start_file(*name, opts).expect("start");
                zw.write_all(data).expect("write");
            }
            zw.finish().expect("finish");
        }
        let handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/offices/budget.xlsx").expect("uri"),
            bytes: cursor.into_inner(),
        });
        let doc = SpreadsheetDoc::open(handle).expect("open budget xlsx");
        assert!(doc.has_open_workbook());
        assert_eq!(doc.cached_sheet_count(), 1);

        // Tight byte budget fits at most 1 sheet at a time even though count limit is 4.
        doc.set_max_cached_bytes_for_test(300);
        let r2 = doc.read_range(1, 0, 2, 0, 2).expect("read sheet 2");
        assert!(r2.rows[0][0].starts_with("Sheet2Payload"));
        assert_eq!(doc.cached_sheet_count(), 1);

        let r3 = doc.read_range(2, 0, 2, 0, 2).expect("read sheet 3");
        assert!(r3.rows[0][0].starts_with("Sheet3Payload"));
        assert_eq!(doc.cached_sheet_count(), 1);

        // trim_caches releases both cached sheets and workbook handle.
        doc.trim_caches();
        assert_eq!(doc.cached_sheet_count(), 0);
        assert!(!doc.has_open_workbook());

        // Subsequent read transparently reopens workbook and loads requested sheet.
        let r1 = doc.read_range(0, 0, 2, 0, 2).expect("reload sheet 1");
        assert_eq!(r1.rows[0][0], "Sheet1Payload");
        assert!(doc.has_open_workbook());
        assert_eq!(doc.cached_sheet_count(), 1);
    }

    #[test]
    fn defers_formula_parsing_until_read_range_and_skips_for_search_and_text_stream() {
        let doc = SpreadsheetDoc::open(build_rich_xlsx()).expect("open rich xlsx");
        assert!(
            !doc.is_sheet_formulas_loaded(0),
            "open must defer formula parsing until read_range"
        );

        let hit = doc
            .search_sheet(0, "revenue", false, 50, &CancelToken::new())
            .expect("search");
        assert_eq!(hit.total_hits, 1);
        assert!(
            !doc.is_sheet_formulas_loaded(0),
            "search_sheet must not parse formulas"
        );

        let mut streamed = String::new();
        doc.extract_text_stream(&mut |chunk| {
            streamed.push_str(&chunk.text);
            Ok(())
        })
        .expect("extract text stream");
        assert!(streamed.contains("Revenue"));
        assert!(
            !doc.is_sheet_formulas_loaded(0),
            "extract_text_stream must not parse formulas"
        );

        let resp = doc.read_range(0, 0, 10, 0, 10).expect("read range");
        assert!(doc.is_sheet_formulas_loaded(0));
        assert_eq!(resp.formulas.len(), 1);
        assert_eq!(resp.formulas[0].formula, "=1000+234.5");
    }

    #[test]
    fn rejects_zip_bomb_and_zip_slip_spreadsheet_before_calamine() {
        // Zip Slip in xlsx
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("../evil.xml", opts).expect("start");
            zw.write_all(b"evil").expect("write");
            zw.finish().expect("finish");
        }
        let handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/offices/slip.xlsx").expect("uri"),
            bytes: cursor.into_inner(),
        });
        let err = SpreadsheetDoc::open(handle)
            .err()
            .expect("must reject zip slip");
        assert_eq!(err.code, omniview_core::ErrorCode::CorruptedDocument);

        // Oversized uncompressed payload (> 32 MiB single entry)
        let mut bomb_cursor = std::io::Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut bomb_cursor);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            zw.start_file("xl/sharedStrings.xml", opts).expect("start");
            let chunk = vec![b'A'; 1024 * 1024];
            for _ in 0..33 {
                zw.write_all(&chunk).expect("write");
            }
            zw.finish().expect("finish");
        }
        let bomb_handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/offices/bomb.xlsx").expect("uri"),
            bytes: bomb_cursor.into_inner(),
        });
        let bomb_err = SpreadsheetDoc::open(bomb_handle)
            .err()
            .expect("must reject zip bomb");
        assert_eq!(bomb_err.code, omniview_core::ErrorCode::CorruptedDocument);
    }

    #[test]
    fn sparse_extreme_cell_searches_and_extracts_without_dense_loop() {
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default();
            let files: &[(&str, &[u8])] = &[
                (
                    "[Content_Types].xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>"#,
                ),
                (
                    "_rels/.rels",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#,
                ),
                (
                    "xl/workbook.xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Sparse" sheetId="1" r:id="rId1"/></sheets>
</workbook>"#,
                ),
                (
                    "xl/_rels/workbook.xml.rels",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>"#,
                ),
                (
                    "xl/worksheets/sheet1.xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1048576"><c r="XFD1048576" t="inlineStr"><is><t>FarCornerNeedle</t></is></c></row>
  </sheetData>
</worksheet>"#,
                ),
            ];
            for (name, data) in files {
                zw.start_file(*name, opts).expect("start");
                zw.write_all(data).expect("write");
            }
            zw.finish().expect("finish");
        }
        let handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/offices/sparse.xlsx").expect("uri"),
            bytes: cursor.into_inner(),
        });
        let doc = SpreadsheetDoc::open(handle).expect("open sparse xlsx");
        let hits = doc
            .search_sheet(0, "FarCornerNeedle", true, 10, &CancelToken::new())
            .expect("search sparse");
        assert_eq!(hits.total_hits, 1);
        assert_eq!(hits.hits[0].row, 1_048_575);
        assert_eq!(hits.hits[0].col, 16_383);

        let mut extracted = String::new();
        doc.extract_text_stream(&mut |chunk| {
            extracted.push_str(&chunk.text);
            Ok(())
        })
        .expect("extract sparse");
        assert!(extracted.contains("FarCornerNeedle"));
    }
}
