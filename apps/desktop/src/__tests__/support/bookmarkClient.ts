import { vi } from 'vitest';
import { engineClient } from '../../services/engineClient';
import type { DocBookmarkItem } from '../../types/core';

/** In-memory transport for component tests. Transaction semantics are tested against real SQLite.
 *  The engine reads each bookmark's line again when it lists them: pass `lines` whenever a test
 *  depends on that text, which otherwise comes back empty. */
export function mockBookmarkClient(initial: DocBookmarkItem[] = [], lines: Record<number, string> = {}) {
  const rows = new Map(initial.map(b => [b.id, b]));
  let sequence = 0;
  const previewOf = (anchor: DocBookmarkItem['anchor']) =>
    (anchor.kind === 'text_byte_range' ? lines[anchor.line_hint ?? -1]?.slice(0, 120) : undefined) ?? null;
  vi.spyOn(engineClient, 'docListBookmarks').mockImplementation(async () => [...rows.values()]);
  vi.spyOn(engineClient, 'docGetResourceStatus').mockImplementation(async doc_id => ({ doc_id, content_generation: 1,
    availability: 'available', read_access: 'available', size_bytes: 1024, modified_at: null, created_at: null,
    capabilities: { live_stat: true, immutable_snapshot: false, bounded_sampling: true, object_identity: true, source_revision: false },
    change: 'no_change_observed', continuity_verified: true }));
  return vi.spyOn(engineClient, 'docApplyBookmarkIntent').mockImplementation(async ({ intent }) => {
    if (intent.kind === 'clear') { const count = rows.size; rows.clear(); return { kind: 'cleared', count }; }
    if (intent.kind === 'remove') { rows.delete(intent.id); return { kind: 'removed', id: intent.id }; }
    if (intent.kind === 'clear_unreviewed') {
      const old = [...rows.values()].filter(b => b.needs_review);
      for (const row of old) rows.delete(row.id);
      return { kind: 'cleared', count: old.length };
    }
    if (intent.kind === 'confirm') {
      const row = rows.get(intent.id); if (!row) return { kind: 'absent' };
      rows.set(row.id, { ...row, needs_review: false }); return { kind: 'updated', id: row.id };
    }
    if (intent.kind === 'update') {
      const row = rows.get(intent.id); if (!row) throw new Error('unknown id');
      rows.set(row.id, { ...row, title: intent.title, anchor: intent.anchor }); return { kind: 'updated', id: row.id };
    }
    const existing = [...rows.values()].find(b => JSON.stringify(b.anchor) === JSON.stringify(intent.anchor));
    if (existing) {
      if (intent.kind === 'add') return { kind: 'exists', id: existing.id };
      rows.delete(existing.id); return { kind: 'removed', id: existing.id };
    }
    const id = `bm-test-${++sequence}`;
    rows.set(id, { id, title: intent.title, anchor: intent.anchor, created_at: 1, stale: false, needs_review: false, preview: previewOf(intent.anchor) });
    return { kind: 'added', id };
  });
}
