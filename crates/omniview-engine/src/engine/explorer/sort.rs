//! Flat collation sort-key arena and view-order sorting (EXP-03/EXP-07).

use super::dto::{ExplorerItem, ExplorerSortKey};
use super::filter::extension_of;
use omniview_core::{ResourceKind, TextCollator};
use std::cmp::Ordering;

/// Contiguous byte buffer holding collation sort keys for all items in a
/// snapshot, avoiding 100k separate heap allocations.
pub(crate) struct CollationArena {
    data: Vec<u8>,
    ranges: Vec<(u32, u32)>,
}

impl CollationArena {
    pub(crate) fn build(items: &[ExplorerItem], collator: &dyn TextCollator) -> Self {
        let mut data = Vec::with_capacity(items.len() * 16);
        let mut ranges = Vec::with_capacity(items.len());
        let mut scratch = Vec::with_capacity(64);
        for item in items {
            let start = data.len() as u32;
            scratch.clear();
            if collator.sort_key(&item.name, &mut scratch) {
                data.extend_from_slice(&scratch);
            } else {
                data.extend_from_slice(item.name.as_bytes());
            }
            let end = data.len() as u32;
            ranges.push((start, end));
        }
        Self { data, ranges }
    }

    #[inline]
    pub(crate) fn key(&self, idx: usize) -> &[u8] {
        let (start, end) = self.ranges[idx];
        &self.data[start as usize..end as usize]
    }
}

/// Zero-allocation ASCII case-insensitive comparison.
#[inline]
fn cmp_ascii_ignore_case(a: &str, b: &str) -> Ordering {
    a.bytes()
        .map(|byte| byte.to_ascii_lowercase())
        .cmp(b.bytes().map(|byte| byte.to_ascii_lowercase()))
}

/// Computes the full sorted base order for `(sort_key, sort_desc)`:
/// folders first, primary sort key, localized name tie-break, raw name
/// position key final tie-break.
pub(crate) fn compute_base_order(
    items: &[ExplorerItem],
    arena: &CollationArena,
    sort_key: ExplorerSortKey,
    sort_desc: bool,
) -> Vec<u32> {
    let mut order: Vec<u32> = (0..items.len() as u32).collect();
    order.sort_by(|&a, &b| {
        let (ia, ib) = (&items[a as usize], &items[b as usize]);
        let folder_a = u8::from(ia.kind != ResourceKind::Directory);
        let folder_b = u8::from(ib.kind != ResourceKind::Directory);
        let primary = match sort_key {
            ExplorerSortKey::Name => arena.key(a as usize).cmp(arena.key(b as usize)),
            ExplorerSortKey::Modified => ia
                .modified_at
                .unwrap_or(i64::MIN)
                .cmp(&ib.modified_at.unwrap_or(i64::MIN)),
            ExplorerSortKey::Size => ia.size_bytes.unwrap_or(0).cmp(&ib.size_bytes.unwrap_or(0)),
            ExplorerSortKey::Kind => {
                cmp_ascii_ignore_case(extension_of(&ia.name), extension_of(&ib.name))
            }
        };
        let primary = if sort_desc {
            primary.reverse()
        } else {
            primary
        };
        folder_a
            .cmp(&folder_b)
            .then(primary)
            .then_with(|| arena.key(a as usize).cmp(arena.key(b as usize)))
            .then_with(|| ia.name.cmp(&ib.name))
    });
    order
}
