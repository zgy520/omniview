import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { docClient } from '../services/docClient';
import { textClient, decodeTextIndexCompleted, decodeTextSearchCompleted } from '../services/textClient';
import { systemClient } from '../services/systemClient';
import { samples } from '../generated/fixtures';
import type { EngineEvent, JsonValue } from '../generated/core';
import type { TextFilterQuery, TextJsonChildrenResponse } from '../generated/insights';
import { startRustContractBridge, type RustContractBridge } from './support/rustContractBridge.mjs';

describe('search and insights through real clients, events and Rust extension dispatch', () => {
  let bridge: RustContractBridge;
  let fixtures: Record<string, string>;
  const requests: Array<{ command: string; args: unknown }> = [];
  const query = (include = ''): TextFilterQuery => ({ include, exclude: '', levels: [], case_sensitive: false, use_regex: false });

  beforeAll(async () => { bridge = await startRustContractBridge(); fixtures = bridge.fixtures; }, 180_000);
  beforeEach(() => {
    requests.length = 0;
    mockIPC((command, args) => {
      requests.push({ command, args });
      return bridge.request(command, args);
    }, { shouldMockEvents: true });
  });
  afterEach(() => clearMocks());
  afterAll(async () => { await bridge?.close(); });

  async function drainEvents(): Promise<number> {
    const batch = await invoke<{ active_requests: number; events: EngineEvent[] }>('contract.take_events');
    for (const event of batch.events) await emit('omniview://engine-event', event);
    return batch.active_requests;
  }

  it('delivers real search batches through the real event subscription and isolates request/doc IDs', async () => {
    const events: EngineEvent[] = [];
    const unlisten = await systemClient.onEngineEvent(event => events.push(event));
    const a = await docClient.docOpen(fixtures.matches);
    const b = await docClient.docOpen(fixtures.unicode);
    await textClient.textSearch(a.doc_id, 'match', false, 9101);
    expect(requests.at(-1)).toEqual({ command: 'doc_invoke', args: {
      docId: a.doc_id, action: 'text.search', requestId: 9101,
      payload: { query: 'match', include_terms: [], exclude: '', exclude_terms: [], case_sensitive: false, use_regex: false },
    } });
    await textClient.textSearch(b.doc_id, '中文', true, 9102);
    await waitFor(async () => expect(await drainEvents()).toBe(0));
    const hits = events.filter(e => e.event === 'search_hit_batch');
    expect(hits.filter(e => e.request_id === 9101).flatMap(e => e.anchors)).toHaveLength(3);
    expect(hits.filter(e => e.request_id === 9101).every(e => e.doc_id === a.doc_id)).toBe(true);
    expect(hits.filter(e => e.request_id === 9102)).toEqual([expect.objectContaining({ doc_id: b.doc_id,
      anchors: [{ kind: 'text_byte_range', start_byte: 6, end_byte: 12, line_hint: 1 }] })]);
    unlisten();
    await docClient.docClose(a.doc_id); await docClient.docClose(b.doc_id);
  });

  it('validates regexes before accepting a search and honours cancellation arriving before dispatch', async () => {
    const doc = await docClient.docOpen(fixtures.matches);
    await expect(textClient.textSearch(doc.doc_id, '[', true, 9201, true))
      .rejects.toMatchObject({ code: 'INTERNAL_ERROR', params: { detail: 'INVALID_REGEX' } });
    const events: EngineEvent[] = [];
    const unlisten = await systemClient.onEngineEvent(e => events.push(e));
    await docClient.requestCancel(9202);
    expect(requests.at(-1)).toEqual({ command: 'request_cancel', args: { requestId: 9202 } });
    await textClient.textSearch(doc.doc_id, 'match', false, 9202);
    await waitFor(async () => expect(await drainEvents()).toBe(0));
    expect(events.filter(e => e.event === 'search_hit_batch' && e.request_id === 9202)).toEqual([]);
    await textClient.textSearch(doc.doc_id, '', false, 9203, false, 'again', {
      includeTerms: ['zero', 'MATCH'], excludeTerms: [], includeMode: 'any',
    });
    await waitFor(async () => expect(await drainEvents()).toBe(0));
    expect(events.filter(e => e.event === 'search_hit_batch').filter(e => e.request_id === 9203)
      .flatMap(e => e.anchors).map(a => a.kind === 'text_byte_range' ? a.line_hint : null)).toEqual([0, 0, 3]);
    unlisten(); await docClient.docClose(doc.doc_id);
  });

  it('filters with optional defaults, includes stack lines, polls status and reads bounded results', async () => {
    const doc = await docClient.docOpen(fixtures.logs);
    const filter: TextFilterQuery = { ...query('failed'), levels: ['error'] };
    const summary = await textClient.textFilterApply(doc.doc_id, filter, 9301);
    expect(requests.at(-1)).toEqual({ command: 'doc_invoke', args: { docId: doc.doc_id,
      action: 'text.filter_apply', requestId: 9301, payload: { query: filter } } });
    expect(summary).toMatchObject({ active: true, matched_lines: 3, attached_stack_lines: 1, scanning: false });
    expect(await textClient.textFilterStatus(doc.doc_id)).toEqual(summary);
    expect((await textClient.textReadFilteredViewport(doc.doc_id, 0, 80)).lines.map(l => l.line_number)).toEqual([1, 2, 4]);
    const noStacks = await textClient.textFilterApply(doc.doc_id, { ...filter, include_stack_traces: false }, 9302);
    expect(noStacks).toMatchObject({ matched_lines: 2, attached_stack_lines: 0 });
    await expect(textClient.textFilterApply(doc.doc_id, { ...query('['), use_regex: true }, 9303))
      .rejects.toMatchObject({ code: 'INTERNAL_ERROR', params: { detail: 'INVALID_REGEX' } });
    expect(await textClient.textFilterApply(doc.doc_id, query(), 9304)).toMatchObject({ active: false, scanning: false });
    await docClient.docClose(doc.doc_id);
  });

  it('handles progressive filtering, superseding requests, pre-cancel and the actual index event', async () => {
    const events: EngineEvent[] = [];
    const unlisten = await systemClient.onEngineEvent(e => events.push(e));
    const doc = await docClient.docOpen(fixtures.progressive);
    const initial = await textClient.textFilterApply(doc.doc_id, query('ERROR'), 9401);
    expect(initial).toMatchObject({ active: true, scanning: true });
    await docClient.requestCancel(9401);
    await textClient.textFilterApply(doc.doc_id, query('NO_MATCH'), 9402);
    await waitFor(async () => expect(await textClient.textFilterStatus(doc.doc_id))
      .toMatchObject({ active: true, scanning: false, matched_lines: 0 }));
    expect((await textClient.textReadFilteredViewport(doc.doc_id, 0, 80)).lines).toEqual([]);
    await textClient.textFilterApply(doc.doc_id, query(), 9403);
    await docClient.requestCancel(9404);
    expect(await textClient.textFilterApply(doc.doc_id, query('ERROR'), 9404)).toMatchObject({ active: false, scanning: false });
    await waitFor(async () => {
      await drainEvents();
      expect(events.some(e => e.event === 'viewer_event' && e.doc_id === doc.doc_id && decodeTextIndexCompleted(e) !== null)).toBe(true);
    });
    const index = events.find(e => e.event === 'viewer_event' && e.doc_id === doc.doc_id && decodeTextIndexCompleted(e));
    expect(index && decodeTextIndexCompleted(index)?.total_lines).toBe((await textClient.textGetInfo(doc.doc_id)).total_lines);
    unlisten(); await docClient.docClose(doc.doc_id);
  });

  it('preserves time jump, minimap and histogram output fields and time/filter options', async () => {
    const doc = await docClient.docOpen(fixtures.logs);
    expect(await textClient.textJumpTimestamp(doc.doc_id, '2026-12-11T10:00:03Z')).toMatchObject({ found: true, line_number: 4, exact: true });
    const map = await textClient.textGetMinimap(doc.doc_id, 32, 9501);
    expect(map).toMatchObject({ sampled: false, has_timestamps: true, has_stack_traces: true, level_counts: { error: 2, warn: 1 } });
    expect(map.buckets.reduce((n,b) => n + b.error_count, 0)).toBe(2);
    const all = await textClient.textGetTimeHistogram(doc.doc_id, 8, 9502);
    expect(all).toMatchObject({ has_timestamps: true, sampled: false, filtered: false, total_errors: 2, total_warns: 1 });
    expect(all).toHaveProperty('largest_gap_start_idx');
    await textClient.textFilterApply(doc.doc_id, { ...query(), levels: ['error'] }, 9503);
    const filtered = await textClient.textGetTimeHistogram(doc.doc_id, 8, 9504, {
      startTsMs: Date.parse('2026-12-11T10:00:00Z'), endTsMs: Date.parse('2026-12-11T10:00:04Z'), useActiveFilter: true,
    });
    expect(filtered).toMatchObject({ filtered: true, total_errors: 2, total_warns: 0 });
    await docClient.docClose(doc.doc_id);
  });

  it('keeps JSON pagination, optional preview markers, byte ranges and JSONL semantics', async () => {
    const doc = await docClient.docOpen(fixtures.json);
    const old = await textClient.textJsonInspectChildren(doc.doc_id);
    expect(old).toMatchObject({ container_kind: 'object', is_jsonl: false, error: null });
    expect(old.children.every(c => !Object.hasOwn(c, 'preview_truncated'))).toBe(true);
    const preview = await textClient.textJsonInspectChildren(doc.doc_id, 0, 0, 0, 200, 16);
    expect(preview.children.find(c => c.key === 'long')).toMatchObject({ preview_truncated: true });
    const name = preview.children.find(c => c.key === 'name')!;
    expect(name).toMatchObject({ kind: 'string', preview_truncated: false });
    const raw = await textClient.textJsonReadNode(doc.doc_id, name.start_byte, name.end_byte);
    expect(JSON.parse(raw.content)).toBe('中文');
    expect(raw.byte_len).toBe(8);
    const page = await textClient.textJsonInspectChildren(doc.doc_id, 0, 0, 0, 1);
    expect(page.children).toHaveLength(1); expect(page.has_more).toBe(true);
    const next = await textClient.textJsonInspectChildren(doc.doc_id, 0, 0, 1, 1);
    expect(next.children[0].index).toBe(1);
    const explicitNull = await invoke<TextJsonChildrenResponse>('doc_invoke', { docId: doc.doc_id, action: 'text.json_inspect_children', payload: { start_byte: 0, end_byte: 0, preview_chars: null } });
    expect(explicitNull).toEqual(old);
    await docClient.docClose(doc.doc_id);
    const jsonl = await docClient.docOpen(fixtures.jsonl);
    expect(await textClient.textJsonInspectChildren(jsonl.doc_id)).toMatchObject({ is_jsonl: true });
    await docClient.docClose(jsonl.doc_id);
  });

  it('builds bounded plain/markdown excerpts and preserves sanitization and optional settings', async () => {
    const doc = await docClient.docOpen(fixtures.logs);
    const excerpt = await textClient.textBuildExcerpt(doc.doc_id, 'bookmarks', [1, 4], true, 1);
    expect(excerpt).toMatchObject({ line_count: 1, truncated: true });
    expect(excerpt.redacted_count).toBeGreaterThan(0);
    expect(excerpt.content).not.toContain('abc12345');
    const markdown = await textClient.textBuildExcerpt(doc.doc_id, 'bookmark_span', [1, 4], false, 100, {
      format: 'markdown', title: 'Contract report', context_radius: 0, include_line_numbers: true,
      bookmark_meta: [{ line_number: 1, note: '中文 note', delta_label: null }],
    });
    expect(markdown.content).toContain('Contract report');
    expect(markdown.content).toContain('中文 note');
    expect(markdown.line_count).toBe(4);
    await docClient.docClose(doc.doc_id);
  });

  it('rejects malformed extension/search payloads and ignores malformed index events', async () => {
    const doc = await docClient.docOpen(fixtures.logs);
    for (const [action, payload] of [
      ['text.search', { include_mode: 'invalid' }], ['text.search', { case_sensitive: null }],
      ['text.filter_apply', { query: {} }], ['text.filter_apply', { query: { ...query('x'), include_stack_traces: null } }],
      ['text.read_filtered_viewport', { start_index: -1, line_count: 1 }],
      ['text.json_inspect_children', { start_byte: 0, end_byte: 0, preview_chars: '16' }],
      ['text.json_read_node', { start_byte: 0, end_byte: '10' }], ['text.jump_timestamp', { query: 123 }],
      ['text.get_minimap', { bucketCount: 32 }], ['text.get_time_histogram', { bucket_count: 8, use_active_filter: null }],
      ['text.build_excerpt', { source: 'invalid', max_lines: 10 }],
    ]) await expect(invoke('doc_invoke', { docId: doc.doc_id, action, payload })).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    const invalidPayloads: JsonValue[] = [null, [], {}, { total_lines: '5' }, { total_lines: -1 }];
    for (const payload of invalidPayloads) {
      expect(decodeTextIndexCompleted({ event: 'viewer_event', viewer_kind: 'text', topic: 'index_completed', doc_id: doc.doc_id, request_id: null, payload })).toBeNull();
    }
    await docClient.docClose(doc.doc_id);
  });

  it('checks serialized event samples and complete browser-only fallback responses', async () => {
    expect(samples.events[0]).toMatchObject({ event: 'search_hit_batch', doc_id: 3, request_id: 7 });
    expect(decodeTextIndexCompleted(samples.events[1] as EngineEvent)).toEqual({ total_lines: 5 });
    expect(decodeTextSearchCompleted(samples.events[2] as EngineEvent)).toEqual({
      requestId: 7,
      payload: {
        total_hits: 2,
        scanned_lines: 10,
        truncated: false,
        partial: true,
        cancelled: false,
        completed: true,
        failed: false,
      },
    });
    expect(samples.events[3]).toMatchObject({ event: 'document_external_modified', uri: 'file:///contract/example.txt' });
    clearMocks();
    const marker = Object.getOwnPropertyDescriptor(window, '__TAURI_INTERNALS__');
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
    try {
      expect(await textClient.textFilterStatus(1)).toMatchObject({ active: false, scanning: false, attached_stack_lines: 0 });
      expect(await textClient.textJumpTimestamp(1, '10:00')).toMatchObject({ found: false, matched_timestamp: null });
      expect(await textClient.textGetMinimap(1)).toMatchObject({ has_timestamps: false, has_stack_traces: false, level_counts: { error: 0, warn: 0 } });
      expect(await textClient.textGetTimeHistogram(1)).toMatchObject({ min_ms: null, max_ms: null, filtered: false, peak_error_bucket_idx: null });
      expect(await textClient.textBuildExcerpt(1, 'bookmarks', [], false)).toEqual({ content: '', line_count: 0, redacted_count: 0, truncated: false });
      expect(requests).toHaveLength(0);
    } finally { if (marker) Object.defineProperty(window, '__TAURI_INTERNALS__', marker); }
  });
});
