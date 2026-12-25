use omniview_core::{EditorDiffRow, EditorDiffRowKind};

/// Computes a bounded line-oriented diff between disk text (left) and local
/// editor buffer (right) for OCC save-conflict review.
pub fn compute_line_diff(
    disk_text: &str,
    local_text: &str,
    max_rows: usize,
) -> (Vec<EditorDiffRow>, bool) {
    let left: Vec<&str> = disk_text.split('\n').collect();
    let right: Vec<&str> = local_text.split('\n').collect();

    let mut prefix = 0usize;
    while prefix < left.len() && prefix < right.len() && left[prefix] == right[prefix] {
        prefix += 1;
    }

    let mut suffix = 0usize;
    while suffix < left.len() - prefix
        && suffix < right.len() - prefix
        && left[left.len() - 1 - suffix] == right[right.len() - 1 - suffix]
    {
        suffix += 1;
    }

    let mut rows = Vec::new();
    let mut truncated = false;
    let push_row = |rows: &mut Vec<EditorDiffRow>,
                    truncated: &mut bool,
                    kind: EditorDiffRowKind,
                    left_line: Option<u32>,
                    right_line: Option<u32>,
                    text: &str| {
        if rows.len() >= max_rows {
            *truncated = true;
            return;
        }
        rows.push(EditorDiffRow {
            kind,
            left_line,
            right_line,
            text: text.to_string(),
        });
    };

    // Include up to 2 leading context lines before the changed hunk.
    let ctx_start = prefix.saturating_sub(2);
    for (idx, line) in left.iter().enumerate().take(prefix).skip(ctx_start) {
        push_row(
            &mut rows,
            &mut truncated,
            EditorDiffRowKind::Equal,
            Some((idx + 1) as u32),
            Some((idx + 1) as u32),
            line,
        );
    }

    let left_mid = &left[prefix..left.len() - suffix];
    let right_mid = &right[prefix..right.len() - suffix];

    // Guard DP memory for huge changed hunks; fall back to block delete + insert.
    if left_mid.len().saturating_mul(right_mid.len()) <= 64 * 1024 {
        let m = left_mid.len();
        let n = right_mid.len();
        let stride = n + 1;
        let mut dp = vec![0u32; (m + 1) * stride];
        for i in (0..m).rev() {
            for j in (0..n).rev() {
                dp[i * stride + j] = if left_mid[i] == right_mid[j] {
                    dp[(i + 1) * stride + (j + 1)] + 1
                } else {
                    dp[(i + 1) * stride + j].max(dp[i * stride + (j + 1)])
                };
            }
        }
        let mut i = 0usize;
        let mut j = 0usize;
        while i < m || j < n {
            if i < m && j < n && left_mid[i] == right_mid[j] {
                push_row(
                    &mut rows,
                    &mut truncated,
                    EditorDiffRowKind::Equal,
                    Some((prefix + i + 1) as u32),
                    Some((prefix + j + 1) as u32),
                    left_mid[i],
                );
                i += 1;
                j += 1;
            } else if i < m && (j == n || dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
                push_row(
                    &mut rows,
                    &mut truncated,
                    EditorDiffRowKind::Delete,
                    Some((prefix + i + 1) as u32),
                    None,
                    left_mid[i],
                );
                i += 1;
            } else {
                push_row(
                    &mut rows,
                    &mut truncated,
                    EditorDiffRowKind::Insert,
                    None,
                    Some((prefix + j + 1) as u32),
                    right_mid[j],
                );
                j += 1;
            }
            if truncated {
                break;
            }
        }
    } else {
        for (i, line) in left_mid.iter().enumerate() {
            push_row(
                &mut rows,
                &mut truncated,
                EditorDiffRowKind::Delete,
                Some((prefix + i + 1) as u32),
                None,
                line,
            );
            if truncated {
                break;
            }
        }
        if !truncated {
            for (j, line) in right_mid.iter().enumerate() {
                push_row(
                    &mut rows,
                    &mut truncated,
                    EditorDiffRowKind::Insert,
                    None,
                    Some((prefix + j + 1) as u32),
                    line,
                );
                if truncated {
                    break;
                }
            }
        }
    }

    // Include up to 2 trailing context lines after the changed hunk.
    if !truncated {
        let left_tail_start = left.len() - suffix;
        let right_tail_start = right.len() - suffix;
        for offset in 0..suffix.min(2) {
            push_row(
                &mut rows,
                &mut truncated,
                EditorDiffRowKind::Equal,
                Some((left_tail_start + offset + 1) as u32),
                Some((right_tail_start + offset + 1) as u32),
                left[left_tail_start + offset],
            );
            if truncated {
                break;
            }
        }
    }

    (rows, truncated)
}
