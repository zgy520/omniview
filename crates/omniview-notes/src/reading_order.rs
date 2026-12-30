//! The order in which a page is read, for Markdown export.
//!
//! Copying and searching have the same rule in the frontend (`canvas/readingOrder.ts`); both are
//! held to `tests/fixtures/canvas_reading_order.json`, which states it.

use omniview_core::CanvasBlockDto;
use std::cmp::Ordering;

const FRAME_BLOCK_TYPE: &str = "frame";

pub(crate) fn reading_order(blocks: &[CanvasBlockDto]) -> Vec<&CanvasBlockDto> {
    // Innermost first. The order is total, so frames of equal size cannot contain each other.
    let mut frames: Vec<usize> = (0..blocks.len())
        .filter(|&i| blocks[i].block_type == FRAME_BLOCK_TYPE)
        .collect();
    frames.sort_by(|&a, &b| {
        let (a, b) = (&blocks[a], &blocks[b]);
        compare(a.w * a.h, b.w * b.h).then_with(|| b.id.cmp(&a.id))
    });
    let mut outer_from = vec![0; blocks.len()];
    for (rank, &frame) in frames.iter().enumerate() {
        outer_from[frame] = rank + 1;
    }
    let mut top_level = Vec::new();
    let mut inside: Vec<Vec<usize>> = vec![Vec::new(); blocks.len()];
    for (i, block) in blocks.iter().enumerate() {
        match frames[outer_from[i]..]
            .iter()
            .find(|&&frame| contains(&blocks[frame], block))
        {
            Some(&frame) => inside[frame].push(i),
            None => top_level.push(i),
        }
    }

    let mut out = Vec::with_capacity(blocks.len());
    let mut pending = by_rows(blocks, top_level);
    pending.reverse();
    while let Some(i) = pending.pop() {
        out.push(&blocks[i]);
        let contents = by_rows(blocks, std::mem::take(&mut inside[i]));
        pending.extend(contents.into_iter().rev());
    }
    out
}

fn by_rows(blocks: &[CanvasBlockDto], mut items: Vec<usize>) -> Vec<usize> {
    let layer = |a: &CanvasBlockDto, b: &CanvasBlockDto| {
        a.z_index.cmp(&b.z_index).then_with(|| a.id.cmp(&b.id))
    };
    items.sort_by(|&a, &b| {
        let (a, b) = (&blocks[a], &blocks[b]);
        compare(a.y, b.y)
            .then_with(|| compare(a.x, b.x))
            .then_with(|| layer(a, b))
    });
    let mut start = 0;
    while start < items.len() {
        let first = &blocks[items[start]];
        let end = items[start + 1..]
            .iter()
            .position(|&i| blocks[i].y - first.y > first.h.min(blocks[i].h) / 2.0)
            .map_or(items.len(), |offset| start + 1 + offset);
        items[start..end].sort_by(|&a, &b| {
            let (a, b) = (&blocks[a], &blocks[b]);
            compare(a.x, b.x)
                .then_with(|| compare(a.y, b.y))
                .then_with(|| layer(a, b))
        });
        start = end;
    }
    items
}

/// Adding zero makes negative zero equal to zero, as it is in the frontend.
fn compare(a: f64, b: f64) -> Ordering {
    (a + 0.0).total_cmp(&(b + 0.0))
}

fn contains(outer: &CanvasBlockDto, inner: &CanvasBlockDto) -> bool {
    inner.x >= outer.x
        && inner.y >= outer.y
        && inner.x + inner.w <= outer.x + outer.w
        && inner.y + inner.h <= outer.y + outer.h
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    const FIXTURE: &str = include_str!("../../../tests/fixtures/canvas_reading_order.json");

    #[derive(Deserialize)]
    struct Fixture {
        cases: Vec<Case>,
    }

    #[derive(Deserialize)]
    struct Case {
        name: String,
        blocks: Vec<(String, String, f64, f64, f64, f64, i64)>,
        order: Vec<String>,
    }

    #[test]
    fn follows_the_order_shared_with_the_frontend() {
        let fixture: Fixture = serde_json::from_str(FIXTURE).unwrap();
        assert!(!fixture.cases.is_empty());
        for case in fixture.cases {
            let mut page: Vec<CanvasBlockDto> = case
                .blocks
                .into_iter()
                .map(|(id, block_type, x, y, w, h, z_index)| CanvasBlockDto {
                    id,
                    page_id: "p".into(),
                    block_type,
                    x,
                    y,
                    w,
                    h,
                    z_index,
                    payload_json: "{}".into(),
                    attachment_ids: vec![],
                    file_id: None,
                    canonical_key: None,
                    source_uri: None,
                    anchor_json: None,
                    source_missing: false,
                    fallback_text: None,
                    schema_version: 1,
                    updated_at: 0,
                })
                .collect();
            // The order of creation must not matter.
            for _ in 0..2 {
                let ids: Vec<&str> = reading_order(&page).iter().map(|b| b.id.as_str()).collect();
                assert_eq!(ids, case.order, "{}", case.name);
                page.reverse();
            }
        }
    }
}
