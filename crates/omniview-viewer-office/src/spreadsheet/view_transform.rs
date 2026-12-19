//! Spreadsheet `physical_row <-> view_row` coordinate projection, stable column sort,
//! and multi-condition non-mutating autofilter (`XLS-02` / `XLS-03`, ADR-015).
//!
//! Never modifies source cell storage (`CachedSheetData`), never recalculates formulas,
//! and never writes back to the workbook file.

use crate::SheetMergeRange;
use omniview_core::AppError;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SortDirection {
    #[default]
    None,
    Asc,
    Desc,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ColumnFilter {
    #[serde(default)]
    pub allowed_values: Option<HashSet<String>>,
    #[serde(default)]
    pub contains: Option<String>,
    #[serde(default)]
    pub non_empty_only: bool,
    #[serde(default)]
    pub empty_only: bool,
}

impl ColumnFilter {
    pub fn is_active(&self) -> bool {
        self.allowed_values.is_some()
            || self.contains.as_deref().is_some_and(|s| !s.is_empty())
            || self.non_empty_only
            || self.empty_only
    }

    pub fn matches(&self, value: &str) -> bool {
        let trimmed = value.trim();
        let is_empty = trimmed.is_empty();
        if self.empty_only && !is_empty {
            return false;
        }
        if self.non_empty_only && is_empty {
            return false;
        }
        if let Some(allowed) = &self.allowed_values {
            if !allowed.contains(value) {
                return false;
            }
        }
        if let Some(needle) = self.contains.as_deref().filter(|s| !s.is_empty()) {
            if !value.to_lowercase().contains(&needle.to_lowercase()) {
                return false;
            }
        }
        true
    }
}

/// Pure in-memory projection mapping screen `view_row` indices to authoritative file
/// `physical_row` indices. When unsorted and unfiltered with no hidden rows, keeps
/// `row_map: None` (zero allocation identity mapping).
#[derive(Debug, Clone)]
pub struct SheetViewTransform {
    total_rows: usize,
    freeze_rows: usize,
    pub sort_col: Option<usize>,
    pub sort_dir: SortDirection,
    pub filters: HashMap<usize, ColumnFilter>,
    row_map: Option<Vec<u32>>,
    physical_to_view_cache: Option<HashMap<u32, u32>>,
}

impl SheetViewTransform {
    pub fn identity(total_rows: usize, freeze_rows: usize) -> Self {
        Self {
            total_rows,
            freeze_rows: freeze_rows.min(total_rows),
            sort_col: None,
            sort_dir: SortDirection::None,
            filters: HashMap::new(),
            row_map: None,
            physical_to_view_cache: None,
        }
    }

    pub fn is_identity(&self) -> bool {
        self.row_map.is_none()
    }

    pub fn visible_row_count(&self) -> usize {
        self.row_map.as_ref().map_or(self.total_rows, |m| m.len())
    }

    pub fn view_to_physical(&self, view_row: usize) -> Option<u32> {
        if let Some(map) = &self.row_map {
            map.get(view_row).copied()
        } else if view_row < self.total_rows {
            Some(view_row as u32)
        } else {
            None
        }
    }

    /// Returns the `view_row` corresponding to `physical_row`, or `None` if filtered out / hidden.
    pub fn physical_to_view(&self, physical_row: u32) -> Option<u32> {
        if self.row_map.is_none() {
            return ((physical_row as usize) < self.total_rows).then_some(physical_row);
        }
        if let Some(cache) = &self.physical_to_view_cache {
            return cache.get(&physical_row).copied();
        }
        self.row_map
            .as_ref()?
            .iter()
            .position(|&p| p == physical_row)
            .map(|idx| idx as u32)
    }

    /// Clears all sorts and filters, restoring exact original `physical_row` order.
    pub fn reset(&mut self) {
        self.sort_col = None;
        self.sort_dir = SortDirection::None;
        self.filters.clear();
        self.row_map = None;
        self.physical_to_view_cache = None;
    }

    /// Recomputes `row_map` safely against cell lookup closure `get_cell(phys_row, col)`,
    /// hidden rows, frozen header rows, and merge ranges.
    ///
    /// Returns an explicit `AppError` if sorting is requested across a region containing
    /// multi-row merged cells inside the data area (preventing silent merge tearing).
    pub fn rebuild<F>(
        &mut self,
        total_rows: usize,
        freeze_rows: usize,
        hidden_rows: &HashSet<usize>,
        merges: &[SheetMergeRange],
        get_cell: F,
    ) -> Result<(), AppError>
    where
        F: Fn(usize, usize) -> String,
    {
        self.rebuild_cancellable(
            total_rows,
            freeze_rows,
            hidden_rows,
            merges,
            get_cell,
            &omniview_core::CancelToken::new(),
        )
    }

    pub(super) fn into_rows(self) -> Vec<u32> {
        self.row_map
            .unwrap_or_else(|| (0..self.total_rows as u32).collect())
    }

    pub(super) fn rebuild_cancellable<F>(
        &mut self,
        total_rows: usize,
        freeze_rows: usize,
        hidden_rows: &HashSet<usize>,
        merges: &[SheetMergeRange],
        get_cell: F,
        cancel: &omniview_core::CancelToken,
    ) -> Result<(), AppError>
    where
        F: Fn(usize, usize) -> String,
    {
        super::check_range_cancel(cancel)?;
        self.total_rows = total_rows;
        self.freeze_rows = freeze_rows.min(total_rows);

        let sorting = self.sort_col.is_some() && self.sort_dir != SortDirection::None;
        let has_active_filter = self.filters.values().any(ColumnFilter::is_active);

        if sorting {
            let data_start = self.freeze_rows;
            let has_blocking_merge = merges
                .iter()
                .any(|m| m.end_row > m.start_row && m.end_row >= data_start);
            if has_blocking_merge {
                return Err(AppError::internal(
                    "cannot sort sheet containing merged cells spanning data rows",
                ));
            }
        }

        if !sorting && !has_active_filter && hidden_rows.is_empty() {
            self.row_map = None;
            self.physical_to_view_cache = None;
            return Ok(());
        }

        let mut projected: Vec<u32> = Vec::with_capacity(total_rows);
        // Frozen header rows stay pinned at the top in original order.
        for r in 0..self.freeze_rows {
            if !hidden_rows.contains(&r) {
                projected.push(r as u32);
            }
        }

        let mut data_rows: Vec<u32> =
            Vec::with_capacity(total_rows.saturating_sub(self.freeze_rows));
        for r in self.freeze_rows..total_rows {
            if r.is_multiple_of(1024) {
                super::check_range_cancel(cancel)?;
            }
            if hidden_rows.contains(&r) {
                continue;
            }
            if has_active_filter {
                let mut keep = true;
                for (&col, filter) in &self.filters {
                    if filter.is_active() && !filter.matches(&get_cell(r, col)) {
                        keep = false;
                        break;
                    }
                }
                if !keep {
                    continue;
                }
            }
            data_rows.push(r as u32);
        }

        if let Some(sort_col) = self.sort_col {
            if self.sort_dir != SortDirection::None {
                let desc = self.sort_dir == SortDirection::Desc;
                // Format each key once. Sorting runs are bounded so a superseding
                // query can interrupt even a large sparse sheet.
                let mut keys = Vec::with_capacity(data_rows.len());
                for (i, &row) in data_rows.iter().enumerate() {
                    if i.is_multiple_of(1024) {
                        super::check_range_cancel(cancel)?;
                    }
                    keys.push((row, get_cell(row as usize, sort_col)));
                }
                let mut order: Vec<usize> = (0..keys.len()).collect();
                let compare =
                    |&a: &usize, &b: &usize| compare_cell_values(&keys[a].1, &keys[b].1, desc);
                let mut width = 4096;
                for run in order.chunks_mut(width) {
                    super::check_range_cancel(cancel)?;
                    run.sort_by(compare);
                }
                let mut scratch = Vec::new();
                while width < order.len() {
                    for pair in order.chunks_mut(2 * width) {
                        if pair.len() <= width {
                            continue;
                        }
                        scratch.clear();
                        let (mut a, mut b) = (0, width);
                        while a < width && b < pair.len() {
                            if scratch.len().is_multiple_of(1024) {
                                super::check_range_cancel(cancel)?;
                            }
                            let next = if compare(&pair[a], &pair[b]).is_gt() {
                                &mut b
                            } else {
                                &mut a
                            };
                            scratch.push(pair[*next]);
                            *next += 1;
                        }
                        scratch.extend_from_slice(&pair[a..width]);
                        scratch.extend_from_slice(&pair[b..]);
                        pair.copy_from_slice(&scratch);
                    }
                    width *= 2;
                }
                data_rows.clear();
                data_rows.extend(order.into_iter().map(|idx| keys[idx].0));
            }
        }

        super::check_range_cancel(cancel)?;
        projected.extend(data_rows);
        self.row_map = Some(projected);
        self.physical_to_view_cache = None;
        Ok(())
    }
}

/// Stable spreadsheet cell comparator:
/// - Empty values are always pinned to the bottom (regardless of Asc/Desc).
/// - Numbers compare numerically before booleans and text.
/// - Text compares case-insensitively with exact tie-break.
fn compare_cell_values(a: &str, b: &str, desc: bool) -> Ordering {
    let ta = a.trim();
    let tb = b.trim();
    match (ta.is_empty(), tb.is_empty()) {
        (true, true) => return Ordering::Equal,
        (true, false) => return Ordering::Greater,
        (false, true) => return Ordering::Less,
        (false, false) => {}
    }
    let ord = match (parse_number_like(ta), parse_number_like(tb)) {
        (Some(na), Some(nb)) => na.partial_cmp(&nb).unwrap_or(Ordering::Equal),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => match (parse_bool_like(ta), parse_bool_like(tb)) {
            (Some(ba), Some(bb)) => ba.cmp(&bb),
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (None, None) => ta
                .to_lowercase()
                .cmp(&tb.to_lowercase())
                .then_with(|| ta.cmp(tb)),
        },
    };
    if desc {
        ord.reverse()
    } else {
        ord
    }
}

fn parse_number_like(s: &str) -> Option<f64> {
    let cleaned = s.replace(',', "");
    cleaned.parse::<f64>().ok().filter(|n| n.is_finite())
}

fn parse_bool_like(s: &str) -> Option<bool> {
    if s.eq_ignore_ascii_case("true") {
        Some(true)
    } else if s.eq_ignore_ascii_case("false") {
        Some(false)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identity_mapping_allocates_nothing_and_round_trips() {
        let vt = SheetViewTransform::identity(5, 1);
        assert!(vt.is_identity());
        assert_eq!(vt.visible_row_count(), 5);
        assert_eq!(vt.view_to_physical(3), Some(3));
        assert_eq!(vt.physical_to_view(3), Some(3));
        assert_eq!(vt.view_to_physical(5), None);
    }

    #[test]
    fn stable_order_across_sort_runs_and_cancellation_before_publication() {
        let rows = 10_003;
        let mut view = SheetViewTransform::identity(rows, 0);
        view.sort_col = Some(0);
        view.sort_dir = SortDirection::Asc;
        let hidden = HashSet::new();
        view.rebuild(rows, 0, &hidden, &[], |row, _| (row % 3).to_string())
            .unwrap();
        let expected: Vec<u32> = (0..3)
            .flat_map(|start| (start..rows).step_by(3))
            .map(|row| row as u32)
            .collect();
        assert_eq!(view.row_map.as_ref(), Some(&expected));

        let cancel = omniview_core::CancelToken::new();
        let result = view.rebuild_cancellable(
            rows,
            0,
            &hidden,
            &[],
            |row, _| {
                if row == 4096 {
                    cancel.cancel();
                }
                row.to_string()
            },
            &cancel,
        );
        assert!(result.is_err());
        assert_eq!(view.row_map.as_ref(), Some(&expected));
    }

    #[test]
    fn stable_sort_pins_frozen_header_and_empties_and_restores_original_order() {
        let rows: Vec<Vec<&str>> = vec![
            vec!["Name", "Score"], // row 0: frozen header
            vec!["Alice", "10"],
            vec!["Bob", ""],
            vec!["Carol", "2"],
            vec!["Dave", "10"],
            vec!["Eve", "hidden"],
        ];
        let mut hidden = HashSet::new();
        hidden.insert(5);

        let mut vt = SheetViewTransform::identity(rows.len(), 1);
        vt.sort_col = Some(1);
        vt.sort_dir = SortDirection::Asc;
        vt.rebuild(rows.len(), 1, &hidden, &[], |r, c| rows[r][c].to_string())
            .expect("rebuild asc");

        // Header pinned at view_row 0; numeric 2 before 10; Alice before Dave (stable); empty last; row 5 hidden.
        let order: Vec<u32> = (0..vt.visible_row_count())
            .map(|v| vt.view_to_physical(v).unwrap())
            .collect();
        assert_eq!(order, vec![0, 3, 1, 4, 2]);
        assert_eq!(vt.physical_to_view(5), None);
        assert_eq!(vt.physical_to_view(3), Some(1));

        // Descending still pins header at top and empty at bottom.
        vt.sort_dir = SortDirection::Desc;
        vt.rebuild(rows.len(), 1, &hidden, &[], |r, c| rows[r][c].to_string())
            .expect("rebuild desc");
        let desc_order: Vec<u32> = (0..vt.visible_row_count())
            .map(|v| vt.view_to_physical(v).unwrap())
            .collect();
        assert_eq!(desc_order, vec![0, 1, 4, 3, 2]);

        // Reset restores exact identity mapping.
        vt.reset();
        assert!(vt.is_identity());
        assert_eq!(vt.view_to_physical(4), Some(4));
    }

    #[test]
    fn multi_condition_and_filter_and_merged_cell_sort_guard() {
        let rows: Vec<Vec<&str>> = vec![
            vec!["Team", "City", "Amount"],
            vec!["Alpha", "Tokyo", "100"],
            vec!["Beta", "Tokyo", "200"],
            vec!["Alpha", "Berlin", "300"],
        ];
        let mut vt = SheetViewTransform::identity(rows.len(), 1);
        vt.filters.insert(
            0,
            ColumnFilter {
                allowed_values: Some(["Alpha".to_string()].into_iter().collect()),
                ..Default::default()
            },
        );
        vt.filters.insert(
            1,
            ColumnFilter {
                contains: Some("tok".to_string()),
                ..Default::default()
            },
        );
        vt.rebuild(rows.len(), 1, &HashSet::new(), &[], |r, c| {
            rows[r][c].to_string()
        })
        .expect("filter");
        assert_eq!(vt.visible_row_count(), 2);
        assert_eq!(vt.view_to_physical(0), Some(0));
        assert_eq!(vt.view_to_physical(1), Some(1));
        assert_eq!(vt.physical_to_view(2), None);
        assert_eq!(vt.physical_to_view(3), None);

        // Merged cell spanning data rows blocks sorting cleanly without corrupting state.
        vt.sort_col = Some(2);
        vt.sort_dir = SortDirection::Asc;
        let err = vt.rebuild(
            rows.len(),
            1,
            &HashSet::new(),
            &[SheetMergeRange {
                start_row: 1,
                start_col: 0,
                end_row: 2,
                end_col: 0,
            }],
            |r, c| rows[r][c].to_string(),
        );
        assert!(err.is_err());
    }
}
