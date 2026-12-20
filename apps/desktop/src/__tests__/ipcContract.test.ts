import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { docClient } from '../services/docClient';
import { textClient } from '../services/textClient';
import { invokeDocumentAction } from '../services/contractClient';
import { samples } from '../generated/fixtures';
import type { TextDocumentInfo, TextLineSlice, TextViewportResponse } from '../generated/text';
import { startRustContractBridge, type RustContractBridge } from './support/rustContractBridge.mjs';

describe('Rust-owned IPC contracts through the real clients and headless engine', () => {
  let bridge: RustContractBridge;
  let fixtures: Record<string, string>;
  const requests: Array<{ command: string; args: unknown }> = [];

  beforeAll(async () => {
    bridge = await startRustContractBridge();
    fixtures = bridge.fixtures;
  }, 180_000);

  beforeEach(() => {
    requests.length = 0;
    // Only replace Tauri transport, never docClient/textClient/engineClient business methods.
    mockIPC((command, args) => {
      requests.push({ command, args });
      return bridge.request(command, args);
    });
  });
  afterEach(() => clearMocks());
  afterAll(async () => {
    await bridge?.close();
  });

  it('opens a document and reads Unicode lines with the real request names and byte offsets', async () => {
    const history = { recentEpoch: 1 };
    const doc = await docClient.docOpen(fixtures.unicode, history);
    expect(requests[0]).toEqual({ command: 'doc_open', args: { uri: fixtures.unicode, history } });
    expect(doc).toMatchObject({ viewer_kind: 'text', zoom_scale: 1, view_state: null, last_anchor: null, identity_verified: true });
    expect(doc.metadata.size_bytes).toBe(20);
    const viewport = await textClient.textReadViewport(doc.doc_id, 0, 3);
    expect(requests[1]).toEqual({ command: 'doc_invoke', args: {
      docId: doc.doc_id, action: 'text.read_viewport', requestId: 0,
      payload: { start_line: 0, line_count: 3, col_start: 0, max_cols: 240 },
    } });
    expect(viewport.lines.map(l => l.text)).toEqual(['alpha', '中文🙂', 'end']);
    expect(viewport.lines.map(l => l.byte_offset)).toEqual([0, 6, 17]);
    expect(viewport.lines.map(l => l.line_number)).toEqual([0, 1, 2]);
    expect(viewport.indexing_complete).toBe(true);
    expect(await docClient.docGetIdentity(doc.doc_id)).toEqual({
      doc_id: doc.doc_id, file_id: doc.file_id, canonical_key: doc.canonical_key,
    });
    expect(requests[2]).toEqual({ command: 'doc_get_identity', args: { docId: doc.doc_id } });
    await docClient.docClose(doc.doc_id);
    await expect(docClient.docGetIdentity(doc.doc_id)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('uses the generated action map with explicit column windows and request IDs', async () => {
    const doc = await docClient.docOpen(fixtures.unicode);
    const viewport = await invokeDocumentAction(doc.doc_id, 'text.read_viewport', {
      start_line: 0, line_count: 1, col_start: 1, max_cols: 2,
    }, 1234);
    expect(requests.at(-1)).toMatchObject({ args: { requestId: 1234, payload: { col_start: 1, max_cols: 2 } } });
    // The engine clamps max_cols to at least 16; col_start still selects the suffix.
    expect(viewport.lines[0]).toMatchObject({ text: 'lpha', truncated: false });
    await docClient.docClose(doc.doc_id);
  });

  it('returns the exact GB18030 context, original offset and UTF-16 selection through the real reveal client', async () => {
    const doc = await docClient.docOpen(fixtures.gbReveal);
    const docId = doc.doc_id;
    try {
      await textClient.textSetEncoding(docId, 'GB18030');
      const opts = { aroundByte: 24601, aroundEndByte: 24604, requestId: 6912 };
      await docClient.requestCancel(opts.requestId);
      await expect(textClient.textReadFullLine(docId, 0, 4097, opts)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      const read = async () => {
        const slice = await textClient.textReadFullLine(docId, 0, 4097, { ...opts, requestId: 6913 });
        expect(slice).not.toBeNull();
        return slice!;
      };
      const slice = await read();
      const source = '中𐀀'.repeat(4000) + 'x' + '中𐀀'.repeat(100) + 'HIT' + '中𐀀'.repeat(1000);
      // Each 6-byte unit occupies 3 UTF-16 units; a cut inside the astral character
      // is not a legal start even if decoding those raw bytes would appear to succeed.
      const start = slice.byte_offset;
      expect([0, 2]).toContain(start % 6);
      const utf16Start = Math.floor(start / 6) * 3 + (start % 6 === 2 ? 1 : 0);
      expect(slice.text).toBe(source.slice(utf16Start, utf16Start + slice.text.length));
      expect(slice.text.slice(...slice.highlight_range!)).toBe('HIT');
      expect(slice.highlight_range![0] + utf16Start).toBe(source.indexOf('HIT'));
      expect(slice).toMatchObject({ clipped_start: true, truncated: true, line_bytes_exact: true });
      await textClient.textSetEncoding(docId, 'windows-1252');
      expect((await read()).text).not.toBe(slice.text);
      await textClient.textSetEncoding(docId, 'GB18030');
      expect(await read()).toEqual(slice);
    } finally { await docClient.docClose(docId); }
  });

  it('reads one CSV record across physical line 500 via the versioned raw asset', async () => {
    const doc = await docClient.docOpen(fixtures.csv);
    const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const path = new URL(String(url)).pathname;
      const result = await bridge.request('contract.read_asset_uri', {path, query:null}) as {ok:boolean; mime:string; text:string};
      expect(result).toMatchObject({ok:true,mime:'application/json'});
      return new Response(result.text);
    });
    try {
      const args = {start:0,source_line:500,count:2,delimiter:',',filter:''};
      const w = await textClient.textCsvWindow(doc.doc_id,args,9091,new AbortController().signal);
      expect(w).toMatchObject({start:499,total_records:501,rows:[{line:499,cells:['42','first\r\nsecond "quoted" second']},{line:501,cells:['43','last']}]});
      const filtered = await textClient.textCsvWindow(doc.doc_id,{...args,source_line:null,filter:'SECOND'},9092,new AbortController().signal);
      expect(filtered.matched_records).toBe(1);
      expect(filtered.rows).toEqual(w.rows.slice(0,1));
      // Sort, statistics, number format and collation travel with the window request.
      expect(w).toMatchObject({sort_status:'none',stats_status:'none',col_stats:null,collation:null});
      const analysed = await textClient.textCsvWindow(doc.doc_id,
        {...args,source_line:null,count:3,sort_col:1,sort_dir:'asc',stats_col:0,number_format:'dot_decimal',collation_locale:'en'},
        9093,new AbortController().signal);
      // The bridge host has no platform collation, and the answer says which order it used.
      expect(analysed).toMatchObject({sort_status:'applied',stats_status:'ready',collation:'fallback',
        col_stats:{col_index:0,non_empty:500,is_numeric:true,sum:85,min:0,max:43,number_format:'dot_decimal',ambiguous:0,mixed:false}});
      expect(analysed.rows.map(r=>r.cells[1])).toEqual(['first\r\nsecond "quoted" second','last','ordinary']);
      await expect(textClient.textCsvWindow(doc.doc_id,{...args,source_line:null,sort_col:1,sort_dir:'asc',collation_locale:'en_US.UTF-8'},
        9094,new AbortController().signal)).rejects.toBeDefined();
      expect(await bridge.request('contract.read_asset_uri',{path:`/text/${doc.doc_id}/csv-window/${w.asset_id}`,query:null})).toMatchObject({ok:false});
      expect((await textClient.textReadViewport(doc.doc_id,499,2)).lines.map(l=>l.text)).toEqual(['42,"first','second ""quoted"" second"']);
    } finally {transport.mockRestore(); await docClient.docClose(doc.doc_id);}
  });

  it('diffs two real files through text.diff_window plus the diff-window asset (TXT-04)', async () => {
    const doc = await docClient.docOpen(fixtures.diffLeft);
    const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const path = new URL(String(url)).pathname;
      const result = await bridge.request('contract.read_asset_uri', {path, query:null}) as {ok:boolean; mime:string; text:string};
      expect(result).toMatchObject({ok:true,mime:'application/json'});
      return new Response(result.text);
    });
    try {
      const w = await textClient.textDiffWindow(doc.doc_id,
        {right_uri: fixtures.diffRight, start: 0, count: 200}, 9101, new AbortController().signal);
      expect(w).toMatchObject({status:'ok', total_rows:4, added:2, removed:1, unchanged:2,
        truncated_left:false, truncated_right:false, partial_fallback:false, change_starts:[1,3]});
      expect(w.rows[1]).toMatchObject({kind:'change', left_line_no:1, right_line_no:1,
        left_text:'乙', right_text:'乙改'});
      expect(w.rows[3]).toMatchObject({kind:'insert', left_line_no:null, right_line_no:3, right_text:'丁'});
      expect(w.inline_spans).toEqual([{row:1, left:[], right:[{start:1,end:2}]}]);
      // Binary right-hand side is rejected, not decoded as text.
      const bin = await textClient.textDiffWindow(doc.doc_id,
        {right_uri: fixtures.imagePng, start: 0, count: 200}, 9102, new AbortController().signal);
      expect(bin).toMatchObject({status:'binary_rejected', total_rows:0, rows:[]});
      // Close releases the single cached index; its asset expires.
      const closed = await textClient.textDiffWindow(doc.doc_id,
        {close:true}, 9103, new AbortController().signal);
      expect(closed).toMatchObject({total_rows:0, rows:[]});
      expect(await bridge.request('contract.read_asset_uri',
        {path:`/text/${doc.doc_id}/diff-window/${bin.asset_id}`,query:null})).toMatchObject({ok:false});
    } finally {transport.mockRestore(); await docClient.docClose(doc.doc_id);}
  });

  it('covers serde request defaults independently of frontend defaults and keeps paging bounded', async () => {
    const doc = await docClient.docOpen(fixtures.long);
    const viewport = await invoke<TextViewportResponse>('doc_invoke', {
      docId: doc.doc_id, action: 'text.read_viewport', payload: { start_line: 0, line_count: 1 },
    });
    expect(viewport.lines[0].text).toHaveLength(4096);
    expect(viewport.lines[0].truncated).toBe(true);
    const capped = await textClient.textReadViewport(doc.doc_id, 0, 1000);
    expect(capped.lines).toHaveLength(500);
    await docClient.docClose(doc.doc_id);
  });

  it('returns an empty viewport for an empty document', async () => {
    const doc = await docClient.docOpen(fixtures.empty);
    const viewport = await textClient.textReadViewport(doc.doc_id, 0, 80);
    expect(doc.metadata.size_bytes).toBe(0);
    expect(viewport.lines.every(line => line.text === '')).toBe(true);
    expect(viewport.total_lines).toBeLessThanOrEqual(1);
    await docClient.docClose(doc.doc_id);
  });

  it('reads real document info and changes encoding while preserving detected encoding', async () => {
    const doc = await docClient.docOpen(fixtures.unicode);
    const info = await textClient.textGetInfo(doc.doc_id);
    expect(requests.at(-1)).toEqual({ command: 'doc_invoke', args: {
      docId: doc.doc_id, action: 'text.get_info', payload: null, requestId: 0,
    } });
    expect(info).toMatchObject({ encoding: 'UTF-8', detected_encoding: 'UTF-8', total_lines: 3,
      indexing_complete: true, is_markdown: false, is_csv: false, file_size: 20 });
    expect(info.supported_encodings).toContain('windows-1252');
    const changed = await textClient.textSetEncoding(doc.doc_id, 'windows-1252');
    expect(requests.at(-1)).toEqual({ command: 'doc_invoke', args: {
      docId: doc.doc_id, action: 'text.set_encoding', payload: { encoding_name: 'windows-1252' }, requestId: 0,
    } });
    expect(changed).toMatchObject({ encoding: 'windows-1252', detected_encoding: 'UTF-8' });
    expect((await textClient.textReadFullLine(doc.doc_id, 1))?.text).not.toBe('中文🙂');
    expect(await textClient.textSetEncoding(doc.doc_id, ' utf-8 ')).toMatchObject({ encoding: 'UTF-8', detected_encoding: 'UTF-8' });
    expect((await textClient.textReadFullLine(doc.doc_id, 1))?.text).toBe('中文🙂');
    await expect(textClient.textSetEncoding(doc.doc_id, 'invalid-test-encoding')).rejects.toMatchObject({
      code: 'ENCODING_DETECTION_FAILED', params: { encoding: 'invalid-test-encoding' }, recoverable: true,
    });
    expect((await textClient.textGetInfo(doc.doc_id)).encoding).toBe('UTF-8');
    // No-argument handlers retain their existing tolerance of an unused payload.
    expect(await invoke<TextDocumentInfo>('doc_invoke', { docId: doc.doc_id, action: 'text.get_info', payload: {} }))
      .toEqual(info);
    await docClient.docClose(doc.doc_id);
  });

  it('reads context with frontend defaults, explicit columns and the 201-line bound', async () => {
    const doc = await docClient.docOpen(fixtures.unicode);
    const lines = await textClient.textReadContextLines(doc.doc_id, 1);
    expect(requests.at(-1)).toEqual({ command: 'doc_invoke', args: {
      docId: doc.doc_id, action: 'text.read_context_lines', requestId: 0,
      payload: { center_line: 1, before: 5, after: 5, col_start: 0, max_cols: 240 },
    } });
    expect(lines.map(l => l.text)).toEqual(['alpha', '中文🙂', 'end']);
    const selected = await textClient.textReadContextLines(doc.doc_id, 1, 0, 0, 1, 16);
    expect(requests.at(-1)).toMatchObject({ args: { payload: { center_line: 1, before: 0, after: 0, col_start: 1, max_cols: 16 } } });
    expect(selected).toEqual([expect.objectContaining({ line_number: 1, byte_offset: 6, text: '文🙂', total_line_bytes: 10 })]);
    expect((await textClient.textReadContextLines(doc.doc_id, 2, 1, 1)).map(l => l.line_number)).toEqual([1, 2]);
    await docClient.docClose(doc.doc_id);

    const long = await docClient.docOpen(fixtures.long);
    const capped = await textClient.textReadContextLines(long.doc_id, 200, 1000, 1000);
    expect(capped).toHaveLength(201);
    expect([capped[0].line_number, capped.at(-1)?.line_number]).toEqual([100, 300]);
    const defaults = await invoke<TextLineSlice[]>('doc_invoke', {
      docId: long.doc_id, action: 'text.read_context_lines', payload: { center_line: 0, before: 0, after: 0 },
    });
    expect(defaults[0].text).toHaveLength(4096);
    await docClient.docClose(long.doc_id);
  });

  it('reads selected line numbers in request order, skips missing lines and caps batches at 200', async () => {
    const doc = await docClient.docOpen(fixtures.unicode);
    const lines = await textClient.textReadLines(doc.doc_id, [2, 0, 2, 999]);
    expect(requests.at(-1)).toEqual({ command: 'doc_invoke', args: {
      docId: doc.doc_id, action: 'text.read_lines', requestId: 0,
      payload: { line_numbers: [2, 0, 2, 999], col_start: 0, max_cols: 320 },
    } });
    expect(lines.map(l => [l.line_number, l.text])).toEqual([[2, 'end'], [0, 'alpha'], [2, 'end']]);
    const count = requests.length;
    expect(await textClient.textReadLines(doc.doc_id, [])).toEqual([]);
    expect(requests).toHaveLength(count);
    expect(await invoke('doc_invoke', { docId: doc.doc_id, action: 'text.read_lines', payload: { line_numbers: [] } })).toEqual([]);
    expect((await textClient.textReadLines(doc.doc_id, Array(250).fill(0)))).toHaveLength(200);
    expect(await textClient.textReadLines(doc.doc_id, [1], 1, 16)).toEqual([
      expect.objectContaining({ line_number: 1, byte_offset: 6, text: '文🙂' }),
    ]);
    await docClient.docClose(doc.doc_id);

    const long = await docClient.docOpen(fixtures.long);
    const defaults = await invoke<TextLineSlice[]>('doc_invoke', {
      docId: long.doc_id, action: 'text.read_lines', payload: { line_numbers: [0] },
    });
    expect(defaults[0].text).toHaveLength(4096);
    expect((await textClient.textReadLines(long.doc_id, [0]))[0].text).toHaveLength(320);
    await docClient.docClose(long.doc_id);
  });

  it('keeps full-line null results, Unicode offsets and the default/minimum byte budgets', async () => {
    const doc = await docClient.docOpen(fixtures.unicode);
    expect(await textClient.textReadFullLine(doc.doc_id, 1)).toEqual({
      line_number: 1, byte_offset: 6, text: '中文🙂', total_line_bytes: 10, truncated: false, line_bytes_exact: true,
    });
    expect(requests.at(-1)).toEqual({ command: 'doc_invoke', args: {
      docId: doc.doc_id, action: 'text.read_full_line', requestId: 0,
      payload: { line_number: 1, max_bytes: 512 * 1024 },
    } });
    expect(await textClient.textReadFullLine(doc.doc_id, 999)).toBeNull();
    await docClient.docClose(doc.doc_id);

    const full = await docClient.docOpen(fixtures.full);
    const frontendDefault = await textClient.textReadFullLine(full.doc_id, 0);
    const backendDefault = await invoke<TextLineSlice | null>('doc_invoke', {
      docId: full.doc_id, action: 'text.read_full_line', payload: { line_number: 0 },
    });
    expect(frontendDefault).toEqual(backendDefault);
    expect(frontendDefault).toMatchObject({ total_line_bytes: 600_000, truncated: true });
    expect(frontendDefault?.text).toHaveLength(512 * 1024);
    expect((await textClient.textReadFullLine(full.doc_id, 0, 1))?.text).toHaveLength(4096);
    const complete = await textClient.textReadFullLine(full.doc_id, 0, 1024 * 1024);
    expect(complete?.text).toHaveLength(600_000);
    expect(complete?.truncated).toBe(false);
    await docClient.docClose(full.doc_id);
  });

  it('finds next/previous matches, preserves zero on wrap-around and null on a miss', async () => {
    const doc = await docClient.docOpen(fixtures.matches);
    expect(await textClient.textFindNext(doc.doc_id, 'match', 0)).toBe(2);
    expect(requests.at(-1)).toEqual({ command: 'doc_invoke', args: {
      docId: doc.doc_id, action: 'text.find_next', requestId: 0,
      payload: { query: 'match', from_line: 0, backward: false, case_sensitive: false },
    } });
    expect(await textClient.textFindNext(doc.doc_id, 'match', 3)).toBe(0);
    expect(await textClient.textFindNext(doc.doc_id, 'match', 3, true)).toBe(2);
    expect(await textClient.textFindNext(doc.doc_id, 'match', 0, true)).toBe(3);
    expect(await textClient.textFindNext(doc.doc_id, 'match', 0, false, true)).toBe(3);
    expect(await textClient.textFindNext(doc.doc_id, 'missing', 0)).toBeNull();
    expect(await textClient.textFindNext(doc.doc_id, '', 0)).toBeNull();
    expect(await invoke('doc_invoke', { docId: doc.doc_id, action: 'text.find_next', payload: { query: 'match', from_line: 0 } })).toBe(2);
    await docClient.docClose(doc.doc_id);
  });

  it('polls real external appends, truncation and replacement without changing the Tail wire states', async () => {
    const doc = await docClient.docOpen(fixtures.tail);
    expect(await textClient.textPollTail(doc.doc_id)).toEqual({
      kind: 'unchanged', total_lines: 2, added_lines: 0, file_size: 11, filtered_total_lines: null, indexing_complete: true,
    });
    expect(requests.at(-1)).toEqual({ command: 'doc_invoke', args: {
      docId: doc.doc_id, action: 'text.poll_tail', payload: null, requestId: 0,
    } });
    await bridge.request('contract.mutate_tail', { operation: 'append' });
    expect(await textClient.textPollTail(doc.doc_id)).toEqual({
      kind: 'appended', total_lines: 3, added_lines: 1, file_size: 16, filtered_total_lines: null, indexing_complete: true,
    });
    expect((await textClient.textReadFullLine(doc.doc_id, 2))?.text).toBe('next');
    await bridge.request('contract.mutate_tail', { operation: 'truncate' });
    expect(await textClient.textPollTail(doc.doc_id)).toEqual({
      kind: 'truncated', total_lines: 1, added_lines: 1, file_size: 1, filtered_total_lines: null, indexing_complete: true,
    });
    await bridge.request('contract.mutate_tail', { operation: 'replace' });
    expect(await textClient.textPollTail(doc.doc_id)).toEqual({
      kind: 'rotated', total_lines: 2, added_lines: 2, file_size: 19, filtered_total_lines: null, indexing_complete: true,
    });
    expect((await textClient.textReadLines(doc.doc_id, [0, 1])).map(l => l.text)).toEqual(['replacement', 'rotated']);
    expect(await textClient.textPollTail(doc.doc_id)).toMatchObject({ kind: 'unchanged', added_lines: 0 });
    await docClient.docClose(doc.doc_id);
  });

  it('retains the pre-existing non-Tauri short circuits of the migrated clients', async () => {
    clearMocks();
    // clearMocks removes the invoke function but retains the runtime marker object.
    const marker = Object.getOwnPropertyDescriptor(window, '__TAURI_INTERNALS__');
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
    try {
      expect(await textClient.textReadLines(1, [0])).toEqual([]);
      expect(await textClient.textReadFullLine(1, 0)).toBeNull();
      expect(await textClient.textFindNext(1, 'x', 0)).toBeNull();
      expect(requests).toHaveLength(0);
    } finally {
      if (marker) Object.defineProperty(window, '__TAURI_INTERNALS__', marker);
    }
  });

  it('rejects malformed requests for all parameterized migrated text actions', async () => {
    const doc = await docClient.docOpen(fixtures.unicode);
    const malformed: Array<[string, unknown]> = [
      ['text.set_encoding', { encodingName: 'UTF-8' }],
      ['text.set_encoding', { encoding_name: 42 }],
      ['text.read_context_lines', { center_line: 0 }],
      ['text.read_context_lines', { center_line: 0, before: -1, after: 0 }],
      ['text.read_lines', { lineNumbers: [0] }],
      ['text.read_lines', { line_numbers: ['0'] }],
      ['text.read_full_line', { line_number: -1 }],
      ['text.read_full_line', { line_number: 0, max_bytes: '100' }],
      ['text.find_next', { query: 'x', fromLine: 0 }],
      ['text.find_next', { query: 'x', from_line: 0, backward: 'true' }],
      ['text.find_next', { query: 'x', from_line: 0, case_sensitive: null }],
    ];
    for (const [action, payload] of malformed) {
      await expect(invoke('doc_invoke', { docId: doc.doc_id, action, payload }))
        .rejects.toMatchObject({ code: 'INTERNAL_ERROR', recoverable: false });
    }
    await docClient.docClose(doc.doc_id);
  });

  it('rejects misspelled payload fields, wrong numeric types, negative values and unknown actions', async () => {
    const doc = await docClient.docOpen(fixtures.unicode);
    for (const payload of [
      { startLine: 0, line_count: 1 },
      { start_line: '0', line_count: 1 },
      { start_line: -1, line_count: 1 },
      { start_line: 0.5, line_count: 1 },
      null,
    ]) {
      await expect(invoke('doc_invoke', { docId: doc.doc_id, action: 'text.read_viewport', payload }))
        .rejects.toMatchObject({ code: 'INTERNAL_ERROR', recoverable: false });
    }
    await expect(invoke('doc_invoke', { docId: doc.doc_id, action: 'text.nonexistent', payload: {} }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT', recoverable: true });
    await expect(invoke('doc_invoke', { doc_id: doc.doc_id, action: 'text.read_viewport', payload: {} }))
      .rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    await docClient.docClose(doc.doc_id);
  });

  it('preserves structured open errors rather than returning a success-shaped mock', async () => {
    await expect(docClient.docOpen('not-a-resource-uri')).rejects.toMatchObject({ code: 'INVALID_RESOURCE_URI', recoverable: true });
    await expect(docClient.docOpen(`${fixtures.unicode}.missing`)).rejects.toMatchObject({ code: 'FILE_NOT_FOUND', recoverable: true });
    await expect(invoke('doc_open', { uri: 42 })).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('checks Rust-serialized nullable, enum and JSON fixtures against generated types', () => {
    expect(samples.documents[0]).toMatchObject({ canonical_key: null, last_anchor: null, view_state: null, zoom_scale: 1 });
    expect(samples.documents[1].metadata.size_bytes).toBe(Number.MAX_SAFE_INTEGER);
    expect(new Set(samples.anchors.map(a => a.kind))).toEqual(new Set([
      'text_byte_range', 'pdf_page_rect', 'epub_cfi', 'spreadsheet_cell',
      'office_paragraph', 'media_timestamp', 'web_selection', 'custom',
    ]));
    expect(samples.anchors[0]).toHaveProperty('line_hint', null);
    expect(samples.anchors[1]).toHaveProperty('line_hint', 1);
    expect(samples.error.code).toBe('INVALID_RESOURCE_URI');
    expect(samples.textInfo.detected_encoding).toBe('UTF-8');
    expect(samples.tailStates.map(s => s.kind)).toEqual(['unchanged', 'appended', 'truncated', 'rotated']);
    expect(samples.tailStates[0].filtered_total_lines).toBeNull();
    expect(samples.tailStates[1].filtered_total_lines).toBe(0);
    // The existing number-based wire cannot promise precision beyond this boundary.
    expect(BigInt(JSON.parse(samples.oversizedU64Json))).not.toBe(BigInt(samples.oversizedU64Json));
  });

  it('narrows arbitrary JSON reading state at the real doc client boundary', async () => {
    for (const state of [null, false, 1, 'text', [], { viewMode: 'source' }]) {
      mockIPC(() => ({ ...samples.documents[0], view_state: state }));
      const doc = await docClient.docOpen(fixtures.unicode);
      expect(doc.view_state).toEqual(state !== null && typeof state === 'object' && !Array.isArray(state) ? state : null);
    }
  });
});
