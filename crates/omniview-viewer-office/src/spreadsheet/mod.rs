pub mod numfmt;
pub mod view_transform;
pub mod xlsx_meta;

use self::numfmt::{
    format_excel_serial_date_with_epoch, format_general_float, format_number_with_numfmt_epoch,
};
use self::xlsx_meta::{validate_spreadsheet_zip_if_applicable, SheetXmlMeta, WorkbookMeta};
use crate::{
    SheetCellStyle, SheetDataEdgeResponse, SheetFormulaCell, SheetMeta, SheetRangeArgs,
    SheetRangeResponse, SheetSearchHit, SheetSearchResponse,
};
use calamine::{
    open_workbook_auto_from_rs, Data, DataRef, ExcelDateTime, ExcelDateTimeType, Reader,
    SheetVisible, Sheets,
};
use omniview_core::{AppError, CancelToken, ReadSeek, ResourceHandle, TextChunk};
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::io::{self, BufReader, Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::Duration;

const MAX_CACHED_SHEETS: usize = 4;
pub const MAX_CACHED_SHEET_BYTES: usize = 32 * 1024 * 1024;
const MAX_READ_RANGE_ROWS: usize = 500;
const MAX_READ_RANGE_COLS: usize = 200;
/// Hard budgets for one sheet load. Cells are stored sparsely (only used
/// cells), so a far-corner cell (XFD1048576) costs one entry, not a dense
/// bounding-box allocation. calamine's `Range::from_sparse` is dense
/// (`vec![default; rows * cols]`), so XLSX/XLSB are streamed cell-by-cell
/// via its cells reader instead of `worksheet_range()`.
const MAX_USED_CELLS: usize = 2_000_000;
const MAX_SHEET_ESTIMATED_BYTES: usize = 128 * 1024 * 1024;
const MAX_SHEET_XML_BYTES: u64 = 64 * 1024 * 1024;
const CELL_BUDGET_BYTES: usize = 48;
const INLINE_TEXT_BYTES: usize = 22;

pub struct ResourceReadSeek {
    handle: Arc<dyn ResourceHandle>,
    pos: u64,
    inner: Option<BufReader<Box<dyn ReadSeek + Send>>>,
    /// Original open error shared across calamine clones, so a blocked
    /// source (source_changed/missing/lock) is not flattened to corrupted.
    open_error: Arc<std::sync::Mutex<Option<AppError>>>,
}

impl ResourceReadSeek {
    fn new(handle: Arc<dyn ResourceHandle>) -> Self {
        Self {
            handle,
            pos: 0,
            inner: None,
            open_error: Arc::new(std::sync::Mutex::new(None)),
        }
    }

    fn ensure_reader(&mut self) -> io::Result<&mut BufReader<Box<dyn ReadSeek + Send>>> {
        if self.inner.is_none() {
            let mut raw = self.handle.open_seekable_reader().map_err(|e| {
                *self.open_error.lock().unwrap_or_else(|p| p.into_inner()) = Some(e.clone());
                io::Error::other(e.to_string())
            })?;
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
            open_error: Arc::clone(&self.open_error),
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

// Calamine lends the value of its current cell. Keep short labels directly in the sparse
// entry instead of allocating a second String for each ID, region, status, etc.
enum StoredCell {
    ShortText {
        len: u8,
        bytes: [u8; INLINE_TEXT_BYTES],
    },
    Other(Data),
}

impl StoredCell {
    fn from_ref(value: &DataRef<'_>) -> Option<Self> {
        let text = match value {
            DataRef::Empty => return None,
            DataRef::String(s) => s.as_str(),
            DataRef::SharedString(s) => s,
            _ => return Some(Self::Other(value.clone().into())),
        };
        let mut bytes = [0; INLINE_TEXT_BYTES];
        if text.len() <= bytes.len() {
            bytes[..text.len()].copy_from_slice(text.as_bytes());
            Some(Self::ShortText {
                len: text.len() as u8,
                bytes,
            })
        } else {
            Some(Self::Other(Data::String(text.to_owned())))
        }
    }

    fn budget_bytes(&self) -> usize {
        // Preserve the same conservative per-cell + logical text byte budget as before.
        CELL_BUDGET_BYTES
            + match self {
                Self::ShortText { len, .. } => usize::from(*len),
                Self::Other(Data::String(s) | Data::DateTimeIso(s) | Data::DurationIso(s)) => {
                    s.len()
                }
                _ => 0,
            }
    }

    fn is_non_empty(&self) -> bool {
        match self {
            Self::ShortText { len, bytes } => {
                std::str::from_utf8(&bytes[..usize::from(*len)]).is_ok_and(|s| !s.trim().is_empty())
            }
            Self::Other(Data::Empty) => false,
            Self::Other(Data::String(s) | Data::DateTimeIso(s) | Data::DurationIso(s)) => {
                !s.trim().is_empty()
            }
            Self::Other(_) => true,
        }
    }

    fn format(&self, fmt: Option<&xlsx_meta::XfNumFmt>, epoch: bool) -> (String, u8) {
        match self {
            Self::ShortText { len, bytes } => (
                std::str::from_utf8(&bytes[..usize::from(*len)])
                    .expect("copied UTF-8")
                    .to_owned(),
                1,
            ),
            Self::Other(data) => format_cell_with_meta(
                data,
                fmt.map_or(0, |f| f.num_fmt_id),
                fmt.map_or("", |f| f.format_code.as_str()),
                epoch,
            ),
        }
    }
}

type SparseEntry = ((u32, u32), StoredCell);
const _: () = assert!(std::mem::size_of::<SparseEntry>() <= CELL_BUDGET_BYTES);

/// Sparse used-cell storage: sorted by (row, col), binary-searched.
struct SparseCells {
    cells: Box<[SparseEntry]>,
    end: Option<(u32, u32)>,
    estimated_bytes: usize,
}

impl SparseCells {
    fn entries_from(&self, row: u32, col: u32) -> &[SparseEntry] {
        let start = self.cells.partition_point(|entry| entry.0 < (row, col));
        &self.cells[start..]
    }
    fn is_non_empty(&self, row: usize, col: usize) -> bool {
        let (Ok(r), Ok(c)) = (u32::try_from(row), u32::try_from(col)) else {
            return false;
        };
        self.cells
            .binary_search_by_key(&(r, c), |entry| entry.0)
            .ok()
            .is_some_and(|idx| self.cells[idx].1.is_non_empty())
    }
    fn total_bounds(&self) -> (usize, usize) {
        match self.end {
            Some((r, c)) => (r as usize + 1, c as usize + 1),
            None => (0, 0),
        }
    }
}

struct SparseFormulas {
    cells: Vec<((u32, u32), String)>,
    estimated_bytes: usize,
}

impl SparseFormulas {
    fn get(&self, row: u32, col: u32) -> Option<&str> {
        self.cells
            .binary_search_by_key(&(row, col), |e| e.0)
            .ok()
            .map(|i| self.cells[i].1.as_str())
    }
}

fn build_sparse_cells(mut cells: Vec<SparseEntry>, mut estimated_bytes: usize) -> SparseCells {
    if !cells.windows(2).all(|pair| pair[0].0 < pair[1].0) {
        cells.sort_by_key(|e| e.0);
        // Stable sort + keep the last value at a repeated coordinate. Don't charge removed
        // entries to the cache, but they still counted towards the load budget.
        cells.dedup_by(|later, earlier| {
            if earlier.0 != later.0 {
                return false;
            }
            estimated_bytes -= earlier.1.budget_bytes();
            std::mem::swap(earlier, later);
            true
        });
    }
    let end = cells.last().map(|((last_row, _), _)| {
        (
            *last_row,
            cells.iter().map(|((_, col), _)| *col).max().unwrap_or(0),
        )
    });
    SparseCells {
        cells: cells.into_boxed_slice(),
        end,
        estimated_bytes: estimated_bytes + 128,
    }
}

struct CachedSheetData {
    cells: SparseCells,
    /// Uninitialized until requested. A cancelled scan never initializes this cell.
    formulas: OnceLock<Option<Arc<SparseFormulas>>>,
    meta: SheetXmlMeta,
    estimated_bytes: AtomicUsize,
}

type FormulaIndex = Option<Arc<SparseFormulas>>;

#[derive(Clone)]
enum ScanState {
    Running,
    Finished(FormulaIndex),
    Failed(AppError),
    Retry,
}

struct FormulaFlight {
    sheet: usize,
    epoch: u64,
    outcome: Mutex<ScanState>,
    done: Condvar,
}

impl FormulaFlight {
    fn wait(&self, cancel: &CancelToken) -> Result<ScanState, AppError> {
        let mut outcome = self.outcome.lock().unwrap_or_else(|p| p.into_inner());
        while matches!(*outcome, ScanState::Running) {
            check_range_cancel(cancel)?;
            outcome = self
                .done
                .wait_timeout(outcome, Duration::from_millis(10))
                .unwrap_or_else(|p| p.into_inner())
                .0;
        }
        check_range_cancel(cancel)?;
        Ok(outcome.clone())
    }
}

// Loan the workbook reader to a single formula scanner. Cached viewport reads never need
// this reader; a concurrent miss can reopen via ResourceHandle. Return it even on errors,
// unless the session was trimmed or a different reader has already been installed.
struct FormulaLoan<'a> {
    state: &'a Mutex<WorkbookState>,
    flight: Arc<FormulaFlight>,
    reader: Option<Sheets<ResourceReadSeek>>,
}

impl Drop for FormulaLoan<'_> {
    fn drop(&mut self) {
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if state.epoch == self.flight.epoch && state.workbook.is_none() {
            state.workbook = self.reader.take();
        }
        state.flight = None;
        let mut outcome = self
            .flight
            .outcome
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if matches!(*outcome, ScanState::Running) {
            *outcome = ScanState::Retry;
        }
        self.flight.done.notify_all();
    }
}

fn check_range_cancel(cancel: &CancelToken) -> Result<(), AppError> {
    if cancel.is_cancelled() {
        Err(AppError::internal("sheet range cancelled"))
    } else {
        Ok(())
    }
}

fn estimate_meta_bytes(meta: &SheetXmlMeta) -> usize {
    meta.cell_xf
        .len()
        .saturating_mul(32)
        .saturating_add(meta.col_widths.len().saturating_mul(24))
        .saturating_add(meta.row_heights.len().saturating_mul(24))
        .saturating_add(meta.hidden_cols.len().saturating_mul(16))
        .saturating_add(meta.hidden_rows.len().saturating_mul(16))
        .saturating_add(meta.merges.len().saturating_mul(48))
}

struct WorkbookState {
    flight: Option<Arc<FormulaFlight>>,
    epoch: u64,
    workbook: Option<Sheets<ResourceReadSeek>>,
    sheet_names: Vec<String>,
    cached_sheets: HashMap<usize, Arc<CachedSheetData>>,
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
            self.workbook = Some(Self::reopen(resource)?);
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

    fn reopen(resource: &Arc<dyn ResourceHandle>) -> Result<Sheets<ResourceReadSeek>, AppError> {
        validate_spreadsheet_zip_if_applicable(resource.as_ref())?;
        let reader = ResourceReadSeek::new(Arc::clone(resource));
        let open_error = Arc::clone(&reader.open_error);
        open_workbook_auto_from_rs(reader).map_err(|_| {
            open_error
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .clone()
                .unwrap_or_else(|| {
                    AppError::corrupted_document("failed to reopen spreadsheet workbook")
                })
        })
    }

    /// Insert under a hard byte budget: a single sheet larger than the whole
    /// budget is returned transiently by the caller and never resident.
    fn insert_cached(&mut self, idx: usize, data: Arc<CachedSheetData>) {
        let data_bytes = data.estimated_bytes.load(Ordering::Relaxed);
        if data_bytes > self.max_cached_bytes {
            return;
        }
        if let Some(prev) = self.cached_sheets.remove(&idx) {
            self.total_cached_bytes = self
                .total_cached_bytes
                .saturating_sub(prev.estimated_bytes.load(Ordering::Relaxed));
            if let Some(pos) = self.lru_order.iter().position(|&x| x == idx) {
                self.lru_order.remove(pos);
            }
        }
        while !self.cached_sheets.is_empty()
            && (self.cached_sheets.len() >= MAX_CACHED_SHEETS
                || self.total_cached_bytes.saturating_add(data_bytes) > self.max_cached_bytes)
        {
            if let Some(oldest) = self.lru_order.pop_front() {
                if let Some(removed) = self.cached_sheets.remove(&oldest) {
                    self.total_cached_bytes = self
                        .total_cached_bytes
                        .saturating_sub(removed.estimated_bytes.load(Ordering::Relaxed));
                }
            } else {
                break;
            }
        }
        self.total_cached_bytes = self.total_cached_bytes.saturating_add(data_bytes);
        self.cached_sheets.insert(idx, data);
        self.touch(idx);
    }
}

pub(crate) fn is_blocked_source_error(err: &AppError) -> bool {
    matches!(
        err.params.get("reason").and_then(|v| v.as_str()),
        Some("source_changed" | "missing" | "sharing_violation" | "access_denied")
    )
}

fn sheet_too_large() -> AppError {
    AppError::corrupted_document("spreadsheet sheet exceeds sparse cell budget")
}

/// Stream used cells for XLSX/XLSB; convert the dense range for XLS/ODS
/// (whose formats bound or pre-scan the bounding box — see xlsx_meta).
fn load_sheet_cells(
    wb: &mut Sheets<ResourceReadSeek>,
    name: &str,
    cancel: Option<&CancelToken>,
) -> Result<SparseCells, AppError> {
    if cancel.is_some_and(CancelToken::is_cancelled) {
        return Err(AppError::internal("sheet search cancelled"));
    }
    let mut cells: Vec<SparseEntry> = Vec::new();
    let mut est_bytes = 0usize;
    let mut visited = 0usize;
    let mut push = |pos, val: StoredCell| {
        est_bytes = est_bytes.saturating_add(val.budget_bytes());
        cells.push((pos, val));
        cells.len() <= MAX_USED_CELLS && est_bytes <= MAX_SHEET_ESTIMATED_BYTES
    };
    match wb {
        Sheets::Xlsx(xlsx) => {
            let mut reader = xlsx
                .worksheet_cells_reader(name)
                .map_err(|_| AppError::corrupted_document("failed to parse worksheet"))?;
            loop {
                if visited.is_multiple_of(1024) && cancel.is_some_and(CancelToken::is_cancelled) {
                    return Err(AppError::internal("sheet search cancelled"));
                }
                visited = visited.saturating_add(1);
                match reader.next_cell() {
                    Ok(Some(cell)) => {
                        let Some(val) = StoredCell::from_ref(cell.get_value()) else {
                            continue;
                        };
                        if !push(cell.get_position(), val) {
                            return Err(sheet_too_large());
                        }
                    }
                    Ok(None) => break,
                    Err(_) => {
                        return Err(AppError::corrupted_document("failed to parse worksheet"))
                    }
                }
            }
        }
        Sheets::Xlsb(xlsb) => {
            let mut reader = xlsb
                .worksheet_cells_reader(name)
                .map_err(|_| AppError::corrupted_document("failed to parse worksheet"))?;
            loop {
                if visited.is_multiple_of(1024) && cancel.is_some_and(CancelToken::is_cancelled) {
                    return Err(AppError::internal("sheet search cancelled"));
                }
                visited = visited.saturating_add(1);
                match reader.next_cell() {
                    Ok(Some(cell)) => {
                        let Some(val) = StoredCell::from_ref(cell.get_value()) else {
                            continue;
                        };
                        if !push(cell.get_position(), val) {
                            return Err(sheet_too_large());
                        }
                    }
                    Ok(None) => break,
                    Err(_) => {
                        return Err(AppError::corrupted_document("failed to parse worksheet"))
                    }
                }
            }
        }
        other => {
            let range = other
                .worksheet_range(name)
                .map_err(|_| AppError::corrupted_document("failed to parse worksheet"))?;
            let (start_r, start_c) = range.start().unwrap_or((0, 0));
            for (rel_r, rel_c, cell) in range.used_cells() {
                if visited.is_multiple_of(1024) && cancel.is_some_and(CancelToken::is_cancelled) {
                    return Err(AppError::internal("sheet search cancelled"));
                }
                visited = visited.saturating_add(1);
                if matches!(cell, Data::Empty) {
                    continue;
                }
                let pos = (
                    start_r.saturating_add(rel_r as u32),
                    start_c.saturating_add(rel_c as u32),
                );
                if !push(pos, StoredCell::Other(cell.clone())) {
                    return Err(sheet_too_large());
                }
            }
        }
    }
    Ok(build_sparse_cells(cells, est_bytes))
}

fn load_sheet_formulas(
    wb: &mut Sheets<ResourceReadSeek>,
    name: &str,
    cancel: &CancelToken,
) -> Result<Option<SparseFormulas>, AppError> {
    let mut cells: Vec<((u32, u32), String)> = Vec::new();
    let mut est_bytes = 0usize;
    let mut push = |pos: (u32, u32), val: String, cells: &mut Vec<((u32, u32), String)>| {
        est_bytes = est_bytes.saturating_add(40).saturating_add(val.len());
        cells.push((pos, val));
        cells.len() <= MAX_USED_CELLS && est_bytes <= MAX_SHEET_ESTIMATED_BYTES
    };
    match wb {
        Sheets::Xlsx(xlsx) => {
            let mut reader = xlsx
                .worksheet_cells_reader(name)
                .map_err(|_| AppError::corrupted_document("failed to parse worksheet formulas"))?;
            loop {
                check_range_cancel(cancel)?;
                match reader.next_formula() {
                    Ok(Some(cell)) => {
                        if cell.get_value().is_empty() {
                            continue;
                        }
                        if !push(cell.get_position(), cell.get_value().clone(), &mut cells) {
                            return Err(sheet_too_large());
                        }
                    }
                    Ok(None) => break,
                    Err(_) => {
                        return Err(AppError::corrupted_document(
                            "failed to parse worksheet formulas",
                        ))
                    }
                }
            }
        }
        Sheets::Xlsb(xlsb) => {
            let mut reader = xlsb
                .worksheet_cells_reader(name)
                .map_err(|_| AppError::corrupted_document("failed to parse worksheet formulas"))?;
            loop {
                check_range_cancel(cancel)?;
                match reader.next_formula() {
                    Ok(Some(cell)) => {
                        if cell.get_value().is_empty() {
                            continue;
                        }
                        if !push(cell.get_position(), cell.get_value().clone(), &mut cells) {
                            return Err(sheet_too_large());
                        }
                    }
                    Ok(None) => break,
                    Err(_) => {
                        return Err(AppError::corrupted_document(
                            "failed to parse worksheet formulas",
                        ))
                    }
                }
            }
        }
        other => {
            let range = other
                .worksheet_formula(name)
                .map_err(|_| AppError::corrupted_document("failed to parse worksheet formulas"))?;
            // Dense formula range: refuse to walk an absurd bounding box.
            if range.width().saturating_mul(range.height()) > MAX_USED_CELLS.saturating_mul(4) {
                return Err(sheet_too_large());
            }
            let (start_r, start_c) = range.start().unwrap_or((0, 0));
            for (rel_r, rel_c, f) in range.used_cells() {
                check_range_cancel(cancel)?;
                if f.is_empty() {
                    continue;
                }
                let pos = (
                    start_r.saturating_add(rel_r as u32),
                    start_c.saturating_add(rel_c as u32),
                );
                if !push(pos, f.clone(), &mut cells) {
                    return Err(sheet_too_large());
                }
            }
        }
    }
    if cells.is_empty() {
        return Ok(None);
    }
    cells.sort_by_key(|e| e.0);
    cells.dedup_by_key(|e| e.0);
    Ok(Some(SparseFormulas {
        estimated_bytes: est_bytes.saturating_add(128),
        cells,
    }))
}

pub struct SpreadsheetDoc {
    resource: Arc<dyn ResourceHandle>,
    state: Mutex<WorkbookState>,
    initial_sheets: Vec<SheetMeta>,
    wb_meta: WorkbookMeta,
    complex_reasons: Mutex<Vec<String>>,
    /// XLSX/XLSM windows can be read without formulas (the shell fetches the formula of
    /// the selected cell on its own request), so a failed formula scan is reported to
    /// that request and may be retried. Every other format reads values and formulas
    /// in one window; there a formula failure must not take the values down with it.
    formula_failure_is_reported: bool,
}

impl SpreadsheetDoc {
    pub fn open(resource: Arc<dyn ResourceHandle>) -> Result<Self, AppError> {
        // Validate ZIP structure and load OOXML metadata BEFORE invoking calamine so ZIP bombs
        // are rejected before calamine touches the archive.
        let wb_meta = WorkbookMeta::load(resource.as_ref())?;
        let mut workbook = open_workbook_auto_from_rs(ResourceReadSeek::new(Arc::clone(&resource)))
            .map_err(|_| AppError::corrupted_document("failed to open spreadsheet workbook"))?;

        let sheet_names = workbook.sheet_names();
        // Calamine metadata carries visibility for XLS/XLSB/ODS as well as
        // XLSX; the OOXML workbook.xml parse below is only a fallback.
        let sheet_visibility: Vec<bool> = workbook
            .sheets_metadata()
            .iter()
            .map(|sheet| sheet.visible != SheetVisible::Visible)
            .collect();
        if sheet_names.is_empty() {
            return Err(AppError::corrupted_document("workbook has no sheets"));
        }
        let formula_failure_is_reported = matches!(workbook, Sheets::Xlsx(_));

        // Eagerly validate & measure sheet 0 so corrupted sheets fail before Recent Files entry.
        if let Some(size) = wb_meta.sheet_entry_size(&sheet_names[0]) {
            if size > MAX_SHEET_XML_BYTES {
                return Err(sheet_too_large());
            }
        }
        let first_cells = load_sheet_cells(&mut workbook, &sheet_names[0], None)?;
        let first_meta = wb_meta.load_sheet_meta(resource.as_ref(), &sheet_names[0])?;
        let (first_rows, first_cols) = first_cells.total_bounds();

        let mut reasons: BTreeSet<String> = wb_meta.complex_reasons.iter().cloned().collect();
        if first_meta.has_conditional_formatting {
            reasons.insert("conditional_formatting".to_string());
        }
        if first_meta.styles_truncated {
            reasons.insert("styles_truncated".to_string());
        }

        let first_bytes = first_cells
            .estimated_bytes
            .saturating_add(estimate_meta_bytes(&first_meta));
        // Hard cache budget: an oversized first sheet is not kept resident;
        // it is re-streamed on demand instead.
        let mut cached_sheets = HashMap::new();
        let mut lru_order = VecDeque::new();
        let mut total_cached_bytes = 0usize;
        if first_bytes <= MAX_CACHED_SHEET_BYTES {
            cached_sheets.insert(
                0,
                Arc::new(CachedSheetData {
                    cells: first_cells,
                    formulas: OnceLock::new(),
                    meta: first_meta,
                    estimated_bytes: AtomicUsize::new(first_bytes),
                }),
            );
            lru_order.push_back(0);
            total_cached_bytes = first_bytes;
        }

        let initial_sheets = sheet_names
            .iter()
            .enumerate()
            .map(|(idx, name)| {
                let hidden = sheet_visibility.get(idx).copied().unwrap_or(false)
                    || wb_meta.sheets.get(name).is_some_and(|s| s.hidden);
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
                flight: None,
                epoch: 0,
                workbook: Some(workbook),
                sheet_names,
                cached_sheets,
                lru_order,
                max_cached_bytes: MAX_CACHED_SHEET_BYTES,
                total_cached_bytes,
            }),
            initial_sheets,
            wb_meta,
            complex_reasons: Mutex::new(reasons.into_iter().collect()),
            formula_failure_is_reported,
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

    fn note_sheet_complexity(&self, meta: &SheetXmlMeta) {
        let mut extra: Vec<&str> = Vec::new();
        if meta.has_conditional_formatting {
            extra.push("conditional_formatting");
        }
        if meta.styles_truncated {
            extra.push("styles_truncated");
        }
        if extra.is_empty() {
            return;
        }
        let mut reasons = self
            .complex_reasons
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        for r in extra {
            if !reasons.iter().any(|x| x == r) {
                reasons.push(r.to_string());
            }
        }
        reasons.sort();
    }

    fn ensure_sheet_loaded(
        &self,
        guard: &mut WorkbookState,
        sheet_index: usize,
        cancel: Option<&CancelToken>,
    ) -> Result<(String, Arc<CachedSheetData>), AppError> {
        let name = guard.sheet_names.get(sheet_index).cloned().ok_or_else(|| {
            AppError::internal(format!("sheet index {sheet_index} out of bounds"))
        })?;

        if let Some(cached) = guard.cached_sheets.get(&sheet_index) {
            let cached = Arc::clone(cached);
            guard.touch(sheet_index);
            return Ok((name, cached));
        }

        if cancel.is_some_and(CancelToken::is_cancelled) {
            return Err(AppError::internal("sheet search cancelled"));
        }

        if let Some(size) = self.wb_meta.sheet_entry_size(&name) {
            if size > MAX_SHEET_XML_BYTES {
                return Err(sheet_too_large());
            }
        }
        // Cold loads reopen through the observed handle instead of reading
        // a resident workbook reader against the old central directory.
        guard.workbook = None;
        let cells = {
            let wb = guard.ensure_workbook(&self.resource)?;
            load_sheet_cells(wb, &name, cancel)?
        };
        let meta = self
            .wb_meta
            .load_sheet_meta(self.resource.as_ref(), &name)?;
        self.note_sheet_complexity(&meta);
        let estimated_bytes = cells
            .estimated_bytes
            .saturating_add(estimate_meta_bytes(&meta));
        let data = Arc::new(CachedSheetData {
            cells,
            formulas: OnceLock::new(),
            meta,
            estimated_bytes: AtomicUsize::new(estimated_bytes),
        });
        // Oversized sheets stay transient (hard budget), others are cached.
        guard.insert_cached(sheet_index, Arc::clone(&data));
        Ok((name, data))
    }

    fn ensure_sheet_formulas_loaded(
        &self,
        sheet_index: usize,
        name: &str,
        epoch: u64,
        cached: &Arc<CachedSheetData>,
        cancel: &CancelToken,
    ) -> Result<FormulaIndex, AppError> {
        if cached.meta.parsed_xml && !cached.meta.has_formulas {
            cached.formulas.get_or_init(|| None);
            return Ok(None);
        }
        let mut loan = loop {
            check_range_cancel(cancel)?;
            let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(result) = cached.formulas.get() {
                return Ok(result.clone());
            }
            if let Some(flight) = guard.flight.clone() {
                drop(guard);
                let result = flight.wait(cancel)?;
                if flight.sheet == sheet_index && flight.epoch == epoch {
                    match result {
                        ScanState::Finished(index) => return Ok(index),
                        ScanState::Failed(err) => return Err(err),
                        ScanState::Running | ScanState::Retry => {}
                    }
                }
                continue;
            }
            let flight = Arc::new(FormulaFlight {
                sheet: sheet_index,
                epoch,
                outcome: Mutex::new(ScanState::Running),
                done: Condvar::new(),
            });
            guard.flight = Some(flight.clone());
            break FormulaLoan {
                state: &self.state,
                flight,
                reader: if guard.epoch == epoch {
                    guard.workbook.take()
                } else {
                    None
                },
            };
        };
        if loan.reader.is_none() {
            match WorkbookState::reopen(&self.resource) {
                Ok(wb) => loan.reader = Some(wb),
                Err(err) => {
                    *loan
                        .flight
                        .outcome
                        .lock()
                        .unwrap_or_else(|p| p.into_inner()) = ScanState::Failed(err.clone());
                    return Err(err);
                }
            }
        }
        let formulas = match load_sheet_formulas(
            loan.reader.as_mut().expect("reader initialized"),
            name,
            cancel,
        ) {
            Ok(opt) => opt.map(Arc::new),
            Err(err) => {
                // Only broadcast Failed to coalesced waiters on real scan errors;
                // if this caller cancelled, leave Running so FormulaLoan::drop sets Retry
                // for any other non-cancelled waiter.
                if !cancel.is_cancelled() {
                    *loan
                        .flight
                        .outcome
                        .lock()
                        .unwrap_or_else(|p| p.into_inner()) = ScanState::Failed(err.clone());
                }
                return Err(err);
            }
        };
        check_range_cancel(cancel)?;
        let formula_bytes = formulas.as_ref().map_or(0, |f| f.estimated_bytes);
        let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        let retain = guard
            .cached_sheets
            .get(&sheet_index)
            .is_some_and(|s| Arc::ptr_eq(s, cached))
            && guard.total_cached_bytes.saturating_add(formula_bytes) <= guard.max_cached_bytes;
        if retain {
            let _ = cached.formulas.set(formulas.clone());
            cached
                .estimated_bytes
                .fetch_add(formula_bytes, Ordering::Relaxed);
            guard.total_cached_bytes = guard.total_cached_bytes.saturating_add(formula_bytes);
        }
        *loan
            .flight
            .outcome
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = ScanState::Finished(formulas.clone());
        Ok(formulas)
    }

    pub fn read_range(
        &self,
        sheet_index: usize,
        row_start: usize,
        row_count: usize,
        col_start: usize,
        col_count: usize,
    ) -> Result<SheetRangeResponse, AppError> {
        self.read_window(
            &SheetRangeArgs {
                sheet_index,
                row_start,
                row_count,
                col_start,
                col_count,
                include_formulas: true,
            },
            &CancelToken::new(),
        )
    }

    pub(crate) fn read_window(
        &self,
        args: &SheetRangeArgs,
        cancel: &CancelToken,
    ) -> Result<SheetRangeResponse, AppError> {
        self.read_projected_window(args, None, cancel)
    }

    pub(crate) fn project_sheet(
        &self,
        args: crate::ProjectSheetArgs,
        cancel: &CancelToken,
    ) -> Result<crate::SheetProjection, AppError> {
        use view_transform::{ColumnFilter, SheetViewTransform, SortDirection};
        check_range_cancel(cancel)?;
        let cached = {
            let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
            self.ensure_sheet_loaded(&mut guard, args.sheet_index, Some(cancel))?
                .1
        };
        let (rows, _) = cached.cells.total_bounds();
        if rows > 1_048_576 {
            return Err(sheet_too_large());
        }
        let mut view = SheetViewTransform::identity(rows, args.freeze_rows);
        let blocked_by_merge = args.sort_col.is_some()
            && cached
                .meta
                .merges
                .iter()
                .any(|m| m.end_row > m.start_row && m.end_row >= args.freeze_rows);
        if !blocked_by_merge {
            view.sort_col = args.sort_col;
            view.sort_dir = if args.descending {
                SortDirection::Desc
            } else {
                SortDirection::Asc
            };
        }
        for (col, needle) in args.filters {
            view.filters.insert(
                col,
                ColumnFilter {
                    contains: Some(needle),
                    ..ColumnFilter::default()
                },
            );
        }
        view.rebuild_cancellable(
            rows,
            args.freeze_rows,
            &cached.meta.hidden_rows,
            &cached.meta.merges,
            |r, c| {
                let pos = (r as u32, c as u32);
                let Some((_, cell)) = cached
                    .cells
                    .entries_from(pos.0, pos.1)
                    .first()
                    .filter(|(key, _)| *key == pos)
                else {
                    return String::new();
                };
                let xf = cached.meta.cell_xf.get(&(r, c)).copied().unwrap_or(0) as usize;
                cell.format(self.wb_meta.xf_numfmts.get(xf), self.wb_meta.is_date_1904)
                    .0
            },
            cancel,
        )?;
        Ok(crate::SheetProjection {
            row_map: view.into_rows(),
            blocked_by_merge,
        })
    }

    pub(crate) fn read_projected_window(
        &self,
        args: &SheetRangeArgs,
        projection: Option<&[u32]>,
        cancel: &CancelToken,
    ) -> Result<SheetRangeResponse, AppError> {
        let SheetRangeArgs {
            sheet_index,
            row_start,
            row_count,
            col_start,
            col_count,
            include_formulas,
        } = *args;
        check_range_cancel(cancel)?;
        let (sheet_name, cached, epoch) = {
            let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
            let (name, cached) = self.ensure_sheet_loaded(&mut guard, sheet_index, Some(cancel))?;
            (name, cached, guard.epoch)
        };
        let sheet_formulas = if include_formulas {
            match self.ensure_sheet_formulas_loaded(
                sheet_index,
                &sheet_name,
                epoch,
                &cached,
                cancel,
            ) {
                Ok(formulas) => formulas,
                Err(err) if self.formula_failure_is_reported || cancel.is_cancelled() => {
                    return Err(err);
                }
                Err(err) if is_blocked_source_error(&err) => return Err(err),
                Err(_) => {
                    // XLSB/XLS/ODS: the values are already loaded, and these formats have
                    // no values-only request to fall back on. A formula stream the reader
                    // cannot decode (unsupported token, over budget) therefore degrades to
                    // "no formulas" instead of failing the whole window. Remember that, so
                    // later windows of this sheet do not rescan to the same failure.
                    let _ = cached.formulas.set(None);
                    None
                }
            }
        } else {
            None
        };

        let (total_rows, total_cols) = cached.cells.total_bounds();
        if let Some(map) = projection {
            if map.len() > MAX_READ_RANGE_ROWS
                || map.len() > row_count
                || row_start.saturating_add(map.len()) > total_rows
                || map.iter().any(|&r| r as usize >= total_rows)
            {
                return Err(AppError::internal("invalid_projected_rows"));
            }
        }
        let physical = |v: usize| projection.map_or(v, |map| map[v - row_start] as usize);
        let row_count = projection.map_or(row_count, <[u32]>::len);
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

        for view_row in row_start..row_end {
            let r = physical(view_row);
            check_range_cancel(cancel)?;
            let mut used = cached
                .cells
                .entries_from(r as u32, col_start as u32)
                .iter()
                .peekable();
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
                let (text, kind) = match used.next_if(|(pos, _)| *pos == (r as u32, c as u32)) {
                    Some((_, cell)) => cell.format(num_fmt, self.wb_meta.is_date_1904),
                    None => (String::new(), 0u8),
                };
                row_cells.push(text);
                row_types.push(kind);

                if let Some(ref f_range) = sheet_formulas {
                    if let Some(f_str) = f_range.get(r as u32, c as u32) {
                        if !f_str.is_empty() {
                            formulas.push(SheetFormulaCell {
                                row: view_row,
                                col: c,
                                formula: if f_str.starts_with('=') {
                                    f_str.to_string()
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
            .map(|r| {
                cached
                    .meta
                    .row_heights
                    .get(&physical(r))
                    .copied()
                    .unwrap_or(0)
            })
            .collect();
        let hidden_cols: Vec<usize> = (col_start..col_end)
            .filter(|c| cached.meta.hidden_cols.contains(c))
            .collect();
        let hidden_rows: Vec<usize> = (row_start..row_end)
            .filter(|r| cached.meta.hidden_rows.contains(&physical(*r)))
            .collect();

        let positions = projection.map(|map| {
            map.iter()
                .enumerate()
                .map(|(i, &row)| (row as usize, row_start + i))
                .collect::<HashMap<_, _>>()
        });
        let merges = cached
            .meta
            .merges
            .iter()
            .filter_map(|m| {
                let mut m = m.clone();
                if let Some(pos) = &positions {
                    m.start_row = *pos.get(&m.start_row)?;
                    m.end_row = *pos.get(&m.end_row)?;
                }
                let in_win_row = m.end_row >= row_start && m.start_row < row_end;
                let in_win_col = m.end_col >= col_start && m.start_col < col_end;
                let in_frozen_row = m.start_row < cached.meta.freeze_rows.max(1);
                let in_frozen_col = m.start_col < cached.meta.freeze_cols;
                ((in_win_row || in_frozen_row) && (in_win_col || in_frozen_col)).then_some(m)
            })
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
            hidden_cols,
            hidden_rows,
            freeze_rows: cached.meta.freeze_rows,
            freeze_cols: cached.meta.freeze_cols,
        })
    }

    pub fn find_data_edge(
        &self,
        sheet_index: usize,
        row: usize,
        col: usize,
        dr: i8,
        dc: i8,
        cancel: &CancelToken,
    ) -> Result<SheetDataEdgeResponse, AppError> {
        if !matches!((dr, dc), (-1, 0) | (1, 0) | (0, -1) | (0, 1)) {
            return Err(AppError::internal("invalid sheet data edge direction"));
        }
        check_range_cancel(cancel)?;
        let cached = {
            let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
            let (_, cached) = self.ensure_sheet_loaded(&mut guard, sheet_index, None)?;
            cached
        };
        let (total_rows, total_cols) = cached.cells.total_bounds();
        if total_rows == 0 || total_cols == 0 {
            return Ok(SheetDataEdgeResponse { row, col });
        }
        let max_r = total_rows - 1;
        let max_c = total_cols - 1;
        let cur_r = row.min(max_r);
        let cur_c = col.min(max_c);
        let hidden_rows = &cached.meta.hidden_rows;
        let hidden_cols = &cached.meta.hidden_cols;

        let step_one = |r: usize, c: usize| -> Option<(usize, usize)> {
            let mut nr = r as isize + isize::from(dr);
            let mut nc = c as isize + isize::from(dc);
            while nr >= 0 && nr <= max_r as isize && nc >= 0 && nc <= max_c as isize {
                let ur = nr as usize;
                let uc = nc as usize;
                if !hidden_rows.contains(&ur) && !hidden_cols.contains(&uc) {
                    return Some((ur, uc));
                }
                nr += isize::from(dr);
                nc += isize::from(dc);
            }
            None
        };

        let Some(first_step) = step_one(cur_r, cur_c) else {
            return Ok(SheetDataEdgeResponse {
                row: cur_r,
                col: cur_c,
            });
        };

        let cur_filled = cached.cells.is_non_empty(cur_r, cur_c);
        let next_filled = cached.cells.is_non_empty(first_step.0, first_step.1);

        // Excel Ctrl+Arrow rule 1: inside a contiguous filled run, stop at the last filled visible cell.
        if cur_filled && next_filled {
            let mut last = first_step;
            let mut steps = 0usize;
            while let Some(probe) = step_one(last.0, last.1) {
                steps += 1;
                if steps.is_multiple_of(4096) {
                    check_range_cancel(cancel)?;
                }
                if !cached.cells.is_non_empty(probe.0, probe.1) {
                    break;
                }
                last = probe;
            }
            return Ok(SheetDataEdgeResponse {
                row: last.0,
                col: last.1,
            });
        }

        // Excel Ctrl+Arrow rule 2: jump across empty space to the next filled visible cell,
        // or to the farthest visible cell on the sheet boundary in that direction.
        let found = if dr == 0 {
            let r_u32 = cur_r as u32;
            let row_start_idx = cached.cells.cells.partition_point(|e| e.0 .0 < r_u32);
            let row_end_idx = cached.cells.cells.partition_point(|e| e.0 .0 <= r_u32);
            let row_slice = &cached.cells.cells[row_start_idx..row_end_idx];
            if dc > 0 {
                let first_c = first_step.1 as u32;
                let start = row_slice.partition_point(|e| e.0 .1 < first_c);
                row_slice[start..].iter().find_map(|((_, c), cell)| {
                    let uc = *c as usize;
                    (!hidden_cols.contains(&uc) && cell.is_non_empty()).then_some((cur_r, uc))
                })
            } else {
                let first_c = first_step.1 as u32;
                let end = row_slice.partition_point(|e| e.0 .1 <= first_c);
                row_slice[..end].iter().rev().find_map(|((_, c), cell)| {
                    let uc = *c as usize;
                    (!hidden_cols.contains(&uc) && cell.is_non_empty()).then_some((cur_r, uc))
                })
            }
        } else {
            let c_u32 = cur_c as u32;
            if dr > 0 {
                let first_r = first_step.0 as u32;
                let start = cached
                    .cells
                    .cells
                    .partition_point(|e| e.0 < (first_r, c_u32));
                let mut hit = None;
                for (i, ((r, c), cell)) in cached.cells.cells[start..].iter().enumerate() {
                    if i.is_multiple_of(8192) {
                        check_range_cancel(cancel)?;
                    }
                    if *c == c_u32 && !hidden_rows.contains(&(*r as usize)) && cell.is_non_empty() {
                        hit = Some((*r as usize, cur_c));
                        break;
                    }
                }
                hit
            } else {
                let first_r = first_step.0 as u32;
                let end = cached
                    .cells
                    .cells
                    .partition_point(|e| e.0 <= (first_r, c_u32));
                let mut hit = None;
                for (i, ((r, c), cell)) in cached.cells.cells[..end].iter().rev().enumerate() {
                    if i.is_multiple_of(8192) {
                        check_range_cancel(cancel)?;
                    }
                    if *c == c_u32 && !hidden_rows.contains(&(*r as usize)) && cell.is_non_empty() {
                        hit = Some((*r as usize, cur_c));
                        break;
                    }
                }
                hit
            }
        };

        if let Some((target_r, target_c)) = found {
            return Ok(SheetDataEdgeResponse {
                row: target_r,
                col: target_c,
            });
        }

        // Fall back to the farthest visible cell on the boundary in the requested direction.
        let boundary = match (dr, dc) {
            (1, 0) => (first_step.0..=max_r)
                .rev()
                .find(|r| !hidden_rows.contains(r))
                .map(|r| (r, cur_c))
                .unwrap_or(first_step),
            (-1, 0) => (0..=first_step.0)
                .find(|r| !hidden_rows.contains(r))
                .map(|r| (r, cur_c))
                .unwrap_or(first_step),
            (0, 1) => (first_step.1..=max_c)
                .rev()
                .find(|c| !hidden_cols.contains(c))
                .map(|c| (cur_r, c))
                .unwrap_or(first_step),
            (0, -1) => (0..=first_step.1)
                .find(|c| !hidden_cols.contains(c))
                .map(|c| (cur_r, c))
                .unwrap_or(first_step),
            _ => first_step,
        };
        Ok(SheetDataEdgeResponse {
            row: boundary.0,
            col: boundary.1,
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

        if cancel.is_cancelled() {
            return Err(AppError::internal("sheet search cancelled"));
        }
        // Verify the adopted source before searching even a cached sheet:
        // otherwise hits from the old generation would be presented as
        // current after an external replacement that no read has hit yet.
        // The observed open also surfaces missing/lock/permission reasons
        // instead of letting calamine flatten them to corrupted_document.
        drop(self.resource.open_seekable_reader_observed(cancel)?);
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (_, cached) = self.ensure_sheet_loaded(&mut guard, sheet_index, Some(cancel))?;
        drop(guard);

        let mut hits = Vec::new();
        let mut total_hits: u32 = 0;
        let mut truncated = false;

        for (visited, ((abs_r, abs_c), cell)) in cached.cells.cells.iter().enumerate() {
            if visited % 1024 == 0 && cancel.is_cancelled() {
                return Err(AppError::internal("sheet search cancelled"));
            }
            let r = *abs_r as usize;
            let c = *abs_c as usize;
            let xf_idx = cached.meta.cell_xf.get(&(r, c)).copied().unwrap_or(0) as usize;
            let num_fmt = self.wb_meta.xf_numfmts.get(xf_idx);
            let (text, _) = cell.format(num_fmt, self.wb_meta.is_date_1904);
            let matched = if case_sensitive {
                text.contains(&needle)
            } else {
                text.to_lowercase().contains(&needle)
            };
            if matched {
                total_hits = total_hits.saturating_add(1);
                if hits.len() < cap {
                    // Bound the IPC/DOM payload: matching uses the full
                    // display value, the returned preview is capped.
                    const MAX_HIT_VALUE_CHARS: usize = 512;
                    let value = if text.chars().count() > MAX_HIT_VALUE_CHARS {
                        let mut preview: String = text.chars().take(MAX_HIT_VALUE_CHARS).collect();
                        preview.push('…');
                        preview
                    } else {
                        text
                    };
                    hits.push(SheetSearchHit {
                        row: r,
                        col: c,
                        value,
                    });
                } else {
                    truncated = true;
                }
            }
        }

        // A long scan may race a replacement even when the sheet was cached.
        drop(self.resource.open_seekable_reader_observed(cancel)?);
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
            let (sheet_name, cached) = self.ensure_sheet_loaded(&mut guard, sheet_index, None)?;
            drop(guard);

            if !buf.is_empty() {
                buf.push('\n');
            }
            buf.push('[');
            buf.push_str(&sheet_name);
            buf.push_str("]\n");

            let mut current_row: Option<usize> = None;
            let mut prev_col: usize = 0;
            let mut row_line = String::new();

            for ((abs_r, abs_c), cell) in cached.cells.cells.iter() {
                let r = *abs_r as usize;
                let c = *abs_c as usize;
                let xf_idx = cached.meta.cell_xf.get(&(r, c)).copied().unwrap_or(0) as usize;
                let num_fmt = self.wb_meta.xf_numfmts.get(xf_idx);
                let (text, _) = cell.format(num_fmt, self.wb_meta.is_date_1904);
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
        guard.epoch = guard.epoch.wrapping_add(1);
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
            .is_some_and(|c| c.formulas.get().is_some())
    }
}

fn excel_datetime_is_1904(dt: &ExcelDateTime) -> bool {
    let v = dt.as_f64();
    *dt == ExcelDateTime::new(v, ExcelDateTimeType::DateTime, true)
        || *dt == ExcelDateTime::new(v, ExcelDateTimeType::TimeDelta, true)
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
        Data::Error(e) => (e.to_string(), 5),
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
    fn build_xlsx_with_sheets(
        sheet_xmls: &[&str],
        extra: &[(&str, usize)],
    ) -> Arc<dyn ResourceHandle> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            let mut content_types = String::from(
                "<?xml version=\"1.0\"?><Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/>",
            );
            let mut sheets = String::new();
            let mut rels = String::new();
            for i in 0..sheet_xmls.len() {
                content_types.push_str(&format!(
                    "<Override PartName=\"/xl/worksheets/sheet{}.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/>",
                    i + 1
                ));
                sheets.push_str(&format!(
                    "<sheet name=\"S{}\" sheetId=\"{}\" r:id=\"rId{}\"/>",
                    i + 1,
                    i + 1,
                    i + 1
                ));
                rels.push_str(&format!(
                    "<Relationship Id=\"rId{}\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet{}.xml\"/>",
                    i + 1,
                    i + 1
                ));
            }
            content_types.push_str("</Types>");
            let workbook = format!(
                "<?xml version=\"1.0\"?><workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><sheets>{sheets}</sheets></workbook>"
            );
            let workbook_rels = format!(
                "<?xml version=\"1.0\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">{rels}</Relationships>"
            );
            let root_rels = "<?xml version=\"1.0\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/></Relationships>";
            for (name, data) in [
                ("[Content_Types].xml", content_types.as_bytes()),
                ("_rels/.rels", root_rels.as_bytes()),
                ("xl/workbook.xml", workbook.as_bytes()),
                ("xl/_rels/workbook.xml.rels", workbook_rels.as_bytes()),
            ] {
                zw.start_file(name, opts).expect("start");
                zw.write_all(data).expect("write");
            }
            for (i, xml) in sheet_xmls.iter().enumerate() {
                zw.start_file(format!("xl/worksheets/sheet{}.xml", i + 1), opts)
                    .expect("start sheet");
                zw.write_all(xml.as_bytes()).expect("write sheet");
            }
            let chunk = vec![0u8; 1024 * 1024];
            for (name, mib) in extra {
                zw.start_file(*name, opts).expect("start extra");
                for _ in 0..*mib {
                    zw.write_all(&chunk).expect("write extra");
                }
            }
            zw.finish().expect("finish");
        }
        Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/offices/sparse2.xlsx").expect("uri"),
            bytes: cursor.into_inner(),
        })
    }

    #[test]
    fn projection_reads_cold_rows_and_returns_view_order_without_mutating_cells() {
        let sheet = r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
        <row r="1"><c r="A1"><v>20</v></c></row>
        <row r="2"><c r="A2"><v>30</v></c></row>
        <row r="402"><c r="A402"><v>10</v></c></row></sheetData></worksheet>"#;
        let doc = SpreadsheetDoc::open(build_xlsx_with_sheets(&[sheet], &[])).unwrap();
        let cancel = CancelToken::new();
        let args = || crate::ProjectSheetArgs {
            sheet_index: 0,
            freeze_rows: 0,
            sort_col: Some(0),
            descending: false,
            filters: vec![(0, "0".into())],
        };
        let projection = doc.project_sheet(args(), &cancel).unwrap();
        assert_eq!(projection.row_map, [401, 0, 1]);
        let window = SheetRangeArgs {
            sheet_index: 0,
            row_start: 0,
            row_count: 3,
            col_start: 0,
            col_count: 1,
            include_formulas: false,
        };
        let view = doc
            .read_projected_window(&window, Some(&projection.row_map), &cancel)
            .unwrap();
        assert_eq!(view.rows, [["10"], ["20"], ["30"]]);
        assert_eq!(doc.read_window(&window, &cancel).unwrap().rows[0][0], "20");
        assert!(doc
            .read_projected_window(&window, Some(&[402]), &cancel)
            .is_err());
        cancel.cancel();
        assert!(doc.project_sheet(args(), &cancel).is_err());
    }

    #[test]
    fn unordered_cells_keep_last_value_and_read_sparse_unicode_windows() {
        // Both sides of the inline byte limit; neither choice may truncate a UTF-8 codepoint.
        let short = "界".repeat(7) + "x";
        let long = short.clone() + "y";
        let sheet = format!(
            r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
            <row r="1"><c r="E1"><v>9</v></c><c r="B1"><v>1</v></c><c r="B1"><v>2</v></c>
            <c r="B1" t="inlineStr"><is><t>{short}</t></is></c></row>
            <row r="3"><c r="C3" t="inlineStr"><is><t>{long}</t></is></c></row>
            </sheetData></worksheet>"#
        );
        let doc = SpreadsheetDoc::open(build_xlsx_with_sheets(&[&sheet], &[])).unwrap();
        let view = doc.read_range(0, 0, 3, 1, 3).unwrap();
        assert_eq!((view.total_rows, view.total_cols), (3, 5));
        assert_eq!(
            view.rows,
            [
                [short.as_str(), "", ""],
                ["", "", ""],
                ["", long.as_str(), ""]
            ]
        );
        assert_eq!(view.cell_types, [[1, 0, 0], [0, 0, 0], [0, 1, 0]]);
        let hits = doc
            .search_sheet(0, &short, true, 10, &CancelToken::new())
            .unwrap();
        assert_eq!(hits.total_hits, 2);
        assert_eq!((hits.hits[0].row, hits.hits[0].col), (0, 1));
        assert_eq!((hits.hits[1].row, hits.hits[1].col), (2, 2));
    }

    #[test]
    fn sparse_far_corner_with_origin_cell_and_formula_stays_sparse() {
        // A1 + XFD1048576: a dense Range would try to allocate
        // 16384 * 1048576 cells. Streaming sparse storage must handle it.
        let sheet = r#"<?xml version="1.0"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Origin</t></is></c></row>
    <row r="1048576"><c r="XFD1048576"><f>1+2</f><v>3</v></c></row>
  </sheetData>
</worksheet>"#;
        let doc = SpreadsheetDoc::open(build_xlsx_with_sheets(&[sheet], &[]))
            .expect("open sparse far-corner xlsx");
        assert_eq!(doc.initial_sheets()[0].row_count, 1_048_576);
        assert_eq!(doc.initial_sheets()[0].col_count, 16_384);

        let origin = doc.read_range(0, 0, 2, 0, 2).expect("origin window");
        assert_eq!(origin.rows[0][0], "Origin");
        assert_eq!(origin.total_rows, 1_048_576);
        assert_eq!(origin.total_cols, 16_384);

        let far = doc
            .read_range(0, 1_048_575, 1, 16_383, 1)
            .expect("far window");
        assert_eq!(far.rows[0][0], "3");
        assert_eq!(far.formulas.len(), 1);
        assert_eq!(far.formulas[0].row, 1_048_575);
        assert_eq!(far.formulas[0].col, 16_383);

        let hits = doc
            .search_sheet(0, "origin", false, 10, &CancelToken::new())
            .expect("search");
        assert_eq!(hits.total_hits, 1);
    }

    #[test]
    fn large_unrelated_media_and_second_sheet_complexity_are_surfaced() {
        let sheet1 = r#"<?xml version="1.0"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>
</worksheet>"#;
        let sheet2 = r#"<?xml version="1.0"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData><row r="1"><c r="A1"><v>2</v></c></row></sheetData>
  <conditionalFormatting sqref="A1"><cfRule type="cellIs" priority="1"/></conditionalFormatting>
</worksheet>"#;
        let doc = SpreadsheetDoc::open(build_xlsx_with_sheets(
            &[sheet1, sheet2],
            &[("xl/media/video.mp4", 40)],
        ))
        .expect("large unrelated media must not reject the workbook");
        assert!(
            doc.complex_element_reasons()
                .contains(&"large_media".to_string()),
            "reasons: {:?}",
            doc.complex_element_reasons()
        );
        assert!(!doc
            .complex_element_reasons()
            .contains(&"conditional_formatting".to_string()));
        let _ = doc.read_range(1, 0, 2, 0, 2).expect("second sheet");
        assert!(
            doc.complex_element_reasons()
                .contains(&"conditional_formatting".to_string()),
            "non-first sheet complexity must refresh: {:?}",
            doc.complex_element_reasons()
        );
    }

    #[test]
    fn deferred_values_and_shared_formulas_round_trip_independently() {
        let sheet = r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
          <row r="1"><c r="A1"><v>1</v></c><c r="B1"><f t="shared" ref="B1:B2" si="0">A1+1</f><v>2</v></c></row>
          <row r="2"><c r="A2"><v>2</v></c><c r="B2"><f t="shared" si="0"/><v>3</v></c></row>
          </sheetData></worksheet>"#;
        let doc = SpreadsheetDoc::open(build_xlsx_with_sheets(&[sheet], &[])).unwrap();
        let mut args = SheetRangeArgs {
            sheet_index: 0,
            row_start: 0,
            row_count: 2,
            col_start: 0,
            col_count: 2,
            include_formulas: false,
        };
        let values = doc.read_window(&args, &CancelToken::new()).unwrap();
        assert_eq!(values.rows, [["1", "2"], ["2", "3"]]);
        assert!(values.formulas.is_empty());
        assert!(!doc.is_sheet_formulas_loaded(0));
        args.include_formulas = true;
        let full = doc.read_window(&args, &CancelToken::new()).unwrap();
        assert_eq!(
            full.formulas
                .iter()
                .map(|f| f.formula.as_str())
                .collect::<Vec<_>>(),
            ["=A1+1", "=A2+1"]
        );
        assert_eq!(full.rows, values.rows);
        args.include_formulas = false;
        assert!(doc
            .read_window(&args, &CancelToken::new())
            .unwrap()
            .formulas
            .is_empty());
    }

    #[test]
    fn formula_flight_allows_scroll_shares_results_and_survives_cancel_or_trim() {
        use std::sync::mpsc::{channel, Receiver, Sender};
        struct PausedResource {
            inner: Arc<dyn ResourceHandle>,
            pause: Mutex<Option<(Sender<()>, Receiver<()>)>>,
        }
        impl ResourceHandle for PausedResource {
            fn uri(&self) -> &ResourceUri {
                self.inner.uri()
            }
            fn try_local_path(&self) -> Option<&Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                self.inner.size_bytes()
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                self.inner.open_reader()
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                let pause = self.pause.lock().unwrap().take();
                if let Some((entered, resume)) = pause {
                    entered.send(()).unwrap();
                    resume
                        .recv_timeout(Duration::from_secs(10))
                        .expect("formula I/O must not block viewport");
                }
                self.inner.open_seekable_reader()
            }
        }
        for cancel_first in [true, false] {
            let handle = Arc::new(PausedResource {
                inner: build_rich_xlsx(),
                pause: Mutex::new(None),
            });
            let doc = SpreadsheetDoc::open(handle.clone()).unwrap();
            let args = SheetRangeArgs {
                sheet_index: 0,
                row_start: 0,
                row_count: 4,
                col_start: 0,
                col_count: 4,
                include_formulas: false,
            };
            let expected = doc.read_window(&args, &CancelToken::new()).unwrap();
            let cancel = CancelToken::new();
            doc.state.lock().unwrap().workbook = None;
            let (entered, started) = channel();
            let (resume, blocked) = channel();
            *handle.pause.lock().unwrap() = Some((entered, blocked));
            std::thread::scope(|scope| {
                let leader = scope.spawn(|| {
                    doc.read_window(
                        &SheetRangeArgs {
                            include_formulas: true,
                            ..args
                        },
                        &cancel,
                    )
                });
                started.recv_timeout(Duration::from_secs(5)).unwrap();
                let scroll = doc.read_window(&args, &CancelToken::new()).unwrap();
                assert_eq!(scroll.rows, expected.rows);
                assert!(scroll.formulas.is_empty());
                let waiter = scope.spawn(|| {
                    doc.read_window(
                        &SheetRangeArgs {
                            include_formulas: true,
                            ..args
                        },
                        &CancelToken::new(),
                    )
                });
                let deadline = std::time::Instant::now() + Duration::from_secs(5);
                while Arc::strong_count(doc.state.lock().unwrap().flight.as_ref().unwrap()) < 3 {
                    assert!(
                        std::time::Instant::now() < deadline,
                        "second formula request did not join"
                    );
                    std::thread::yield_now();
                }
                if cancel_first {
                    cancel.cancel();
                } else {
                    doc.trim_caches();
                }
                resume.send(()).unwrap();
                let first = leader.join().unwrap();
                if cancel_first {
                    assert!(first.is_err());
                } else {
                    assert_eq!(first.unwrap().formulas[0].formula, "=1000+234.5");
                }
                assert_eq!(
                    waiter.join().unwrap().unwrap().formulas[0].formula,
                    "=1000+234.5"
                );
            });
            assert_eq!(doc.is_sheet_formulas_loaded(0), cancel_first);
            assert_eq!(doc.has_open_workbook(), cancel_first);
        }
    }

    #[test]
    fn skips_formula_scan_for_formula_free_xlsx_while_preserving_formula_sheets() {
        let plain_sheet = r#"<?xml version="1.0"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c><c r="B1"><v>42</v></c></row>
  </sheetData>
</worksheet>"#;
        let plain_doc = SpreadsheetDoc::open(build_xlsx_with_sheets(&[plain_sheet], &[]))
            .expect("open formula-free xlsx");
        {
            let mut guard = plain_doc.state.lock().unwrap();
            guard.workbook = None;
        }
        let plain_resp = plain_doc
            .read_range(0, 0, 5, 0, 5)
            .expect("read plain range");
        assert_eq!(plain_resp.rows[0][0], "Name");
        assert_eq!(plain_resp.rows[0][1], "42");
        assert!(plain_resp.formulas.is_empty());
        assert!(plain_doc.is_sheet_formulas_loaded(0));
        assert!(
            !plain_doc.has_open_workbook(),
            "formula-free xlsx must not reopen workbook to scan formulas"
        );

        let formula_sheet = r#"<?xml version="1.0"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1"><f>10+20</f><v>30</v></c></row>
  </sheetData>
</worksheet>"#;
        let formula_doc = SpreadsheetDoc::open(build_xlsx_with_sheets(&[formula_sheet], &[]))
            .expect("open formula xlsx");
        {
            let mut guard = formula_doc.state.lock().unwrap();
            guard.workbook = None;
        }
        let formula_resp = formula_doc
            .read_range(0, 0, 5, 0, 5)
            .expect("read formula range");
        assert!(formula_doc.is_sheet_formulas_loaded(0));
        assert!(formula_doc.has_open_workbook());
        assert_eq!(formula_resp.formulas.len(), 1);
        assert_eq!(formula_resp.formulas[0].formula, "=10+20");
    }

    #[test]
    fn reports_hidden_rows_and_cols_without_fake_col_width() {
        let sheet = r#"<?xml version="1.0"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <cols>
    <col min="1" max="1" width="18" customWidth="1"/>
    <col min="2" max="2" width="12" hidden="1"/>
  </cols>
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Visible</t></is></c><c r="B1" t="inlineStr"><is><t>HiddenCol</t></is></c><c r="C1" t="inlineStr"><is><t>Third</t></is></c></row>
    <row r="2" hidden="1"><c r="A2" t="inlineStr"><is><t>HiddenRow</t></is></c></row>
    <row r="3"><c r="A3" t="inlineStr"><is><t>AfterHidden</t></is></c></row>
  </sheetData>
</worksheet>"#;
        let doc = SpreadsheetDoc::open(build_xlsx_with_sheets(&[sheet], &[]))
            .expect("open hidden-track xlsx");
        let resp = doc.read_range(0, 0, 5, 0, 5).expect("read range");
        assert_eq!(resp.hidden_cols, vec![1]);
        assert_eq!(resp.hidden_rows, vec![1]);
        assert_eq!(
            resp.col_widths[1], 0,
            "hidden col must not fabricate a 16px width"
        );
        assert!(resp.col_widths[0] > 100);
    }

    #[test]
    fn formula_scan_failure_is_not_cached_and_recovers_on_retry() {
        use std::sync::atomic::AtomicBool;
        struct FlakyResource {
            inner: Arc<dyn ResourceHandle>,
            fail_seekable: AtomicBool,
        }
        impl ResourceHandle for FlakyResource {
            fn uri(&self) -> &ResourceUri {
                self.inner.uri()
            }
            fn try_local_path(&self) -> Option<&Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                self.inner.size_bytes()
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                self.inner.open_reader()
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                if self.fail_seekable.load(Ordering::SeqCst) {
                    return Err(AppError::corrupted_document("transient formula read error"));
                }
                self.inner.open_seekable_reader()
            }
        }

        let formula_sheet = r#"<?xml version="1.0"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1"><f>10+20</f><v>30</v></c></row>
  </sheetData>
</worksheet>"#;
        let handle = Arc::new(FlakyResource {
            inner: build_xlsx_with_sheets(&[formula_sheet], &[]),
            fail_seekable: AtomicBool::new(false),
        });
        let doc = SpreadsheetDoc::open(handle.clone()).expect("open xlsx");
        // Drop cached workbook handle and force transient reopen failure on formula scan.
        doc.state.lock().unwrap().workbook = None;
        handle.fail_seekable.store(true, Ordering::SeqCst);

        let err = doc
            .read_range(0, 0, 4, 0, 4)
            .expect_err("formula scan failure must surface error");
        assert_eq!(err.code, omniview_core::ErrorCode::CorruptedDocument);
        assert!(
            !doc.is_sheet_formulas_loaded(0),
            "failed formula scan must not poison OnceLock as formula-free"
        );

        // Retry after underlying error clears -> succeeds and caches formula.
        handle.fail_seekable.store(false, Ordering::SeqCst);
        let recovered = doc
            .read_range(0, 0, 4, 0, 4)
            .expect("retry after transient failure should succeed");
        assert!(doc.is_sheet_formulas_loaded(0));
        assert_eq!(recovered.formulas.len(), 1);
        assert_eq!(recovered.formulas[0].formula, "=10+20");
    }

    fn build_ods_with_formula() -> Arc<dyn ResourceHandle> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let stored = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            let deflated = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            zw.start_file("mimetype", stored).expect("start mimetype");
            zw.write_all(b"application/vnd.oasis.opendocument.spreadsheet")
                .expect("write mimetype");
            zw.start_file("META-INF/manifest.xml", deflated)
                .expect("start manifest");
            zw.write_all(br#"<?xml version="1.0" encoding="UTF-8"?>
<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.spreadsheet"/></manifest:manifest>"#)
                .expect("write manifest");
            zw.start_file("content.xml", deflated)
                .expect("start content");
            // No whitespace between a row and its cells: the reader rejects stray text there.
            zw.write_all(br#"<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="S1"><table:table-row><table:table-cell office:value-type="float" office:value="30" table:formula="of:=10+20"><text:p>30</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>label</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>"#)
                .expect("write content");
            zw.finish().expect("finish");
        }
        Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/offices/formula.ods").expect("uri"),
            bytes: cursor.into_inner(),
        })
    }

    #[test]
    fn formula_scan_failure_outside_xlsx_keeps_the_values_readable() {
        use std::sync::atomic::AtomicBool;
        struct FlakyResource {
            inner: Arc<dyn ResourceHandle>,
            fail_seekable: AtomicBool,
            failed_opens: AtomicUsize,
        }
        impl ResourceHandle for FlakyResource {
            fn uri(&self) -> &ResourceUri {
                self.inner.uri()
            }
            fn try_local_path(&self) -> Option<&Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                self.inner.size_bytes()
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                self.inner.open_reader()
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                if self.fail_seekable.load(Ordering::SeqCst) {
                    self.failed_opens.fetch_add(1, Ordering::SeqCst);
                    return Err(AppError::corrupted_document("formula stream unreadable"));
                }
                self.inner.open_seekable_reader()
            }
        }

        // Only XLSX/XLSM have a values-only request, so only they report the failure.
        let formula_sheet = r#"<?xml version="1.0"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData><row r="1"><c r="A1"><f>10+20</f><v>30</v></c></row></sheetData>
</worksheet>"#;
        let xlsx =
            SpreadsheetDoc::open(build_xlsx_with_sheets(&[formula_sheet], &[])).expect("open xlsx");
        assert!(xlsx.formula_failure_is_reported);

        // A healthy ODS serves its formulas together with the values.
        let healthy = SpreadsheetDoc::open(build_ods_with_formula()).expect("open ods");
        assert!(!healthy.formula_failure_is_reported);
        let resp = healthy.read_range(0, 0, 4, 0, 4).expect("read ods");
        assert_eq!(resp.rows[0][0], "30");
        assert_eq!(resp.formulas.len(), 1);
        assert!(resp.formulas[0].formula.contains("10+20"));

        // When its formula scan fails, the window still returns the values.
        let handle = Arc::new(FlakyResource {
            inner: build_ods_with_formula(),
            fail_seekable: AtomicBool::new(false),
            failed_opens: AtomicUsize::new(0),
        });
        let doc = SpreadsheetDoc::open(handle.clone()).expect("open flaky ods");
        doc.state.lock().unwrap().workbook = None;
        handle.fail_seekable.store(true, Ordering::SeqCst);

        let degraded = doc
            .read_range(0, 0, 4, 0, 4)
            .expect("values must stay readable when formulas cannot be read");
        assert_eq!(degraded.rows[0][0], "30");
        assert_eq!(degraded.rows[0][1], "label");
        assert!(degraded.formulas.is_empty());
        let attempts = handle.failed_opens.load(Ordering::SeqCst);
        assert!(attempts >= 1, "the formula scan was attempted");

        // Later windows reuse that outcome instead of rescanning to the same failure.
        assert!(doc.is_sheet_formulas_loaded(0));
        let again = doc.read_range(0, 0, 4, 0, 4).expect("second window");
        assert_eq!(again.rows[0][0], "30");
        assert_eq!(handle.failed_opens.load(Ordering::SeqCst), attempts);

        // A cancelled request never degrades or records anything.
        let fresh = SpreadsheetDoc::open(build_ods_with_formula()).expect("open ods");
        let cancelled = CancelToken::new();
        cancelled.cancel();
        let args = SheetRangeArgs {
            sheet_index: 0,
            row_start: 0,
            row_count: 4,
            col_start: 0,
            col_count: 4,
            include_formulas: true,
        };
        assert!(fresh.read_window(&args, &cancelled).is_err());
        assert!(!fresh.is_sheet_formulas_loaded(0));
    }

    #[test]
    fn find_data_edge_handles_large_gaps_contiguous_runs_and_hidden_tracks() {
        let sheet = r#"<?xml version="1.0"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <cols>
    <col min="3" max="3" hidden="1"/>
  </cols>
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>Start</t></is></c>
      <c r="B1" t="inlineStr"><is><t>Adj</t></is></c>
      <c r="C1" t="inlineStr"><is><t>HiddenC</t></is></c>
      <c r="D1" t="inlineStr"><is><t>RunEnd</t></is></c>
      <c r="AE1" t="inlineStr"><is><t>FarCol</t></is></c>
    </row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>R2</t></is></c></row>
    <row r="3" hidden="1"><c r="A3" t="inlineStr"><is><t>HiddenR3</t></is></c></row>
    <row r="4"><c r="A4" t="inlineStr"><is><t>R4</t></is></c></row>
    <row r="150"><c r="A150" t="inlineStr"><is><t>FarRow</t></is></c></row>
  </sheetData>
</worksheet>"#;
        let doc = SpreadsheetDoc::open(build_xlsx_with_sheets(&[sheet], &[]))
            .expect("open sparse edge xlsx");
        let cancel = CancelToken::new();

        // Contiguous vertical run skips hidden row 2 (Excel row 3) and stops at row 3 (Excel row 4).
        let down1 = doc.find_data_edge(0, 0, 0, 1, 0, &cancel).unwrap();
        assert_eq!((down1.row, down1.col), (3, 0));

        // From row 3 across 145 empty rows (>64 chunk boundary) jumps straight to row 149 (Excel row 150).
        let down2 = doc.find_data_edge(0, 3, 0, 1, 0, &cancel).unwrap();
        assert_eq!((down2.row, down2.col), (149, 0));

        // Jumping back up from row 149 lands on row 3.
        let up1 = doc.find_data_edge(0, 149, 0, -1, 0, &cancel).unwrap();
        assert_eq!((up1.row, up1.col), (3, 0));

        // Horizontal contiguous run skips hidden col 2 (C) and lands on col 3 (D).
        let right1 = doc.find_data_edge(0, 0, 0, 0, 1, &cancel).unwrap();
        assert_eq!((right1.row, right1.col), (0, 3));

        // Across >24 cols gap jumps to col 30 (AE).
        let right2 = doc.find_data_edge(0, 0, 3, 0, 1, &cancel).unwrap();
        assert_eq!((right2.row, right2.col), (0, 30));

        // Jumping down in empty column B goes to farthest visible bottom row (149).
        let empty_down = doc.find_data_edge(0, 0, 1, 1, 0, &cancel).unwrap();
        assert_eq!((empty_down.row, empty_down.col), (149, 1));

        // Invalid direction fails explicitly.
        assert!(doc.find_data_edge(0, 0, 0, 1, 1, &cancel).is_err());
    }

    #[test]
    fn search_sheet_honors_cancel_before_loading_cold_sheet() {
        let sheet0 = r#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Summary</t></is></c></row></sheetData>
</worksheet>"#;
        let sheet1 = r#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData><row r="2"><c r="A2" t="inlineStr"><is><t>ColdStartMs</t></is></c></row></sheetData>
</worksheet>"#;
        let doc = SpreadsheetDoc::open(build_xlsx_with_sheets(&[sheet0, sheet1], &[]))
            .expect("open 2-sheet xlsx");

        let cancelled = CancelToken::new();
        cancelled.cancel();
        let err = doc
            .search_sheet(1, "ColdStartMs", false, 500, &cancelled)
            .expect_err("cancelled cold sheet search must fail");
        assert!(err.params["detail"]
            .as_str()
            .unwrap_or("")
            .contains("cancel"));

        // Confirm sheet 1 was not loaded into cache by the cancelled search.
        {
            let guard = doc.state.lock().unwrap();
            assert!(!guard.cached_sheets.contains_key(&1));
        }

        // Subsequent uncancelled search loads sheet 1 and finds A2 (row 1, col 0).
        let res = doc
            .search_sheet(1, "ColdStartMs", false, 500, &CancelToken::new())
            .expect("uncancelled cold sheet search");
        assert_eq!(res.hits.len(), 1);
        assert_eq!((res.hits[0].row, res.hits[0].col), (1, 0));
    }

    #[test]
    fn search_sheet_cap_truncation_error_value_and_preview_bound() {
        let long = format!("Needle{}", "x".repeat(600));
        let sheet = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
<row r="1"><c r="A1" t="inlineStr"><is><t>Needle one</t></is></c></row>
<row r="2"><c r="A2" t="inlineStr"><is><t>needle two</t></is></c></row>
<row r="3"><c r="A3" t="e"><v>#DIV/0!</v></c></row>
<row r="4"><c r="A4" t="inlineStr"><is><t>{long}</t></is></c></row>
</sheetData></worksheet>"#
        );
        let doc = SpreadsheetDoc::open(build_xlsx_with_sheets(&[&sheet], &[])).expect("open");

        let capped = doc
            .search_sheet(0, "NEEDLE", false, 2, &CancelToken::new())
            .expect("capped search");
        assert_eq!(capped.hits.len(), 2);
        assert_eq!(capped.total_hits, 3);
        assert!(capped.truncated);

        let exact = doc
            .search_sheet(0, "needle", false, 3, &CancelToken::new())
            .expect("exact search");
        assert_eq!(exact.hits.len(), 3);
        assert_eq!(exact.total_hits, 3);
        assert!(!exact.truncated);
        assert_eq!(exact.hits[2].value.chars().count(), 513);
        assert!(exact.hits[2].value.ends_with('…'));

        let zero_cap = doc
            .search_sheet(0, "needle", false, 0, &CancelToken::new())
            .expect("zero cap clamps to one");
        assert_eq!(zero_cap.hits.len(), 1);
        assert!(zero_cap.truncated);

        let error = doc
            .search_sheet(0, "#DIV/0!", false, 10, &CancelToken::new())
            .expect("error search");
        assert_eq!(error.total_hits, 1);
        assert_eq!(error.hits[0].value, "#DIV/0!");
    }

    #[test]
    fn ods_hidden_sheet_metadata_is_reported() {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let stored = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            let deflated = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            zw.start_file("mimetype", stored).expect("mimetype");
            zw.write_all(b"application/vnd.oasis.opendocument.spreadsheet")
                .expect("write mimetype");
            zw.start_file("META-INF/manifest.xml", deflated)
                .expect("manifest");
            zw.write_all(br#"<?xml version="1.0" encoding="UTF-8"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.spreadsheet"/></manifest:manifest>"#)
                .expect("write manifest");
            zw.start_file("content.xml", deflated).expect("content");
            zw.write_all(br#"<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:automatic-styles><style:style style:name="hidden-table" style:family="table"><style:table-properties table:display="false"/></style:style></office:automatic-styles><office:body><office:spreadsheet><table:table table:name="Visible"><table:table-row><table:table-cell office:value-type="string"><text:p>shown</text:p></table:table-cell></table:table-row></table:table><table:table table:name="Secret" table:style-name="hidden-table"><table:table-row><table:table-cell office:value-type="string"><text:p>hidden</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>"#)
                .expect("write content");
            zw.finish().expect("finish");
        }
        let handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/offices/hidden.ods").expect("uri"),
            bytes: cursor.into_inner(),
        });
        let doc = SpreadsheetDoc::open(handle).expect("open ods");
        assert_eq!(doc.initial_sheets().len(), 2);
        assert!(!doc.initial_sheets()[0].hidden);
        assert!(doc.initial_sheets()[1].hidden);
    }
}
