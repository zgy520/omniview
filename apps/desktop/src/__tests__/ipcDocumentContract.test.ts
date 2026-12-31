import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { docClient } from '../services/docClient';
import { textClient } from '../services/textClient';
import { invokeCoreCommand } from '../services/coreContractClient';
import { samples } from '../generated/fixtures';
import type { AnchorCoordinate, EngineEvent } from '../generated/core';
import { startRustContractBridge, type RustContractBridge } from './support/rustContractBridge.mjs';

describe('document commands through the real client, engine and SQLite', () => {
  let bridge: RustContractBridge;
  const requests: Array<{ command: string; args: unknown }> = [];
  const textAnchor: AnchorCoordinate = { kind: 'text_byte_range', start_byte: 6, end_byte: 16, line_hint: 1 };
  const restart = () => bridge.request('contract.restart_engine', null);

  beforeEach(async () => {
    // Each case owns its database; restart keeps that database within the same case.
    bridge = await startRustContractBridge();
    requests.length = 0;
    mockIPC((command, args) => {
      requests.push({ command, args });
      return bridge.request(command, args);
    });
  }, 180_000);
  afterEach(async () => {
    clearMocks();
    await bridge?.close();
  });

  it('fences stale IPC opens, saves and repeated clears while retaining progress and bookmarks', async () => {
    const uri = bridge.fixtures.unicode;
    const initial = await docClient.historyGet();
    expect(initial).toEqual({ record_recent_files: true, restore_session: true, recent_epoch: 1, restore_epoch: 1, workspace_seq: 0 });
    const doc = await docClient.docOpen(uri, { recentEpoch: 1 });
    const order = { writeEpoch: await docClient.docBeginReadingEpoch(), actionSeq: 1 };
    await docClient.docSaveReadingState(doc.doc_id, textAnchor, 1.25, null, order);
    const bookmark = await docClient.docUpsertBookmark(doc.doc_id, null, 'WS07', textAnchor);
    const snapshot = { open_uris: [uri], active_uri: uri };
    const read = () => invokeCoreCommand('prefs_get', { key: 'workspace_session' });
    await expect(docClient.workspaceSave({ restoreEpoch: 1, seq: 2, snapshot: { ...snapshot, body: 'private' } }))
      .rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    await expect(docClient.workspaceSave({ restoreEpoch: 1, seq: 2, snapshot: { open_uris: ['D:/private.txt'] } }))
      .rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    const invalidFolders: Record<string, string>[] = [
      { uri: 'https://example.org/' }, { uri: 'file:///D:/missing-slash' },
      { uri: 'file:///D:/', authorization: 'private' },
    ];
    for (const folder of invalidFolders) {
      await expect(docClient.workspaceSave({ restoreEpoch: 1, seq: 2, snapshot: {
        ...snapshot, directory_tabs: [{ index: 0, pinned: false, ...folder }],
      } })).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    }
    expect(await docClient.workspaceSave({ restoreEpoch: 1, seq: 2, snapshot })).toBe(true);
    expect(await docClient.workspaceSave({ restoreEpoch: 1, seq: 1, snapshot: { open_uris: [], active_uri: null } })).toBe(false);
    expect(await read()).toEqual(snapshot);
    const clear = { expectedRecentEpoch: 1, expectedRestoreEpoch: 1, change: { kind: 'clear_all' } } as const;
    expect(await docClient.historyApply(clear)).toEqual({ ...initial, recent_epoch: 2, restore_epoch: 2 });
    expect(await docClient.workspaceSave({ restoreEpoch: 1, seq: 99, snapshot })).toBe(false);
    await expect(docClient.docOpen(uri, { recentEpoch: 1, restoreEpoch: 1 })).rejects.toMatchObject({code:'INTERNAL_ERROR'});
    const stale = await docClient.docOpen(uri, { recentEpoch: 1 });
    expect(stale.last_anchor).toEqual(textAnchor);
    expect(await docClient.docListRecent()).toEqual([]);
    expect(await docClient.docListBookmarks(doc.doc_id)).toContainEqual(expect.objectContaining({ id: bookmark.id }));
    const manual = await docClient.docOpen(uri, { recentEpoch: 2 });
    await expect(docClient.historyApply(clear)).rejects.toMatchObject({code:'INTERNAL_ERROR'});
    expect(await docClient.docListRecent()).toMatchObject([{ file_id: manual.file_id }]);
    for (const key of ['workspace_session', 'record_recent_files', 'restore_session']) {
      await expect(invokeCoreCommand('prefs_set', { key, value: false })).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    }
    await restart();
    expect(await read()).toEqual({ open_uris: [], active_uri: null });
    expect(await docClient.docListRecent()).toMatchObject([{ file_id: manual.file_id }]);
  });

  it('keeps recording and restoration independent even across disable/enable and restart', async () => {
    const uri = bridge.fixtures.unicode;
    const snapshot = { open_uris: [uri], active_uri: uri };
    const save = (restoreEpoch: number, seq: number) => docClient.workspaceSave({restoreEpoch, seq, snapshot});
    const read = () => invokeCoreCommand('prefs_get', { key: 'workspace_session' });
    const change = async (kind: 'set_recording' | 'set_restore', enabled: boolean) => {
      const state = await docClient.historyGet();
      return docClient.historyApply({ expectedRecentEpoch: state.recent_epoch, expectedRestoreEpoch: state.restore_epoch, change: { kind, enabled } });
    };
    await docClient.docOpen(uri, {recentEpoch: 1});
    expect(await save(1, 1)).toBe(true);
    await docClient.docClearRecent();
    expect(await docClient.docListRecent()).toEqual([]);
    expect(await read()).toEqual(snapshot);
    expect(await change('set_recording', false)).toMatchObject({ recent_epoch: 3, restore_epoch: 1, workspace_seq: 1 });
    await docClient.docOpen(uri, {recentEpoch: 3, restoreEpoch: 1});
    expect(await docClient.docListRecent()).toEqual([]);
    expect(await save(1, 2)).toBe(true);
    await change('set_recording', true);
    await docClient.docOpen(uri, {recentEpoch: 3});
    expect(await docClient.docListRecent()).toEqual([]);
    await docClient.docOpen(uri, {recentEpoch: 4});
    expect(await change('set_restore', false)).toMatchObject({ recent_epoch: 4, restore_epoch: 2, restore_session: false });
    expect(await save(2, 3)).toBe(false);
    expect(await docClient.docListRecent()).toHaveLength(1);
    await change('set_restore', true);
    expect(await save(1, 4)).toBe(false);
    expect(await read()).toEqual({ open_uris: [], active_uri: null });
    expect(await save(3, 1)).toBe(true);
    await change('set_restore', false);
    await restart();
    expect(await docClient.historyGet()).toMatchObject({ record_recent_files: true, restore_session: false });
    expect(await docClient.docListRecent()).toHaveLength(1);
    expect(await read()).toEqual({ open_uris: [], active_uri: null });
    await expect(invoke('doc_open', { uri })).rejects.toMatchObject({code: 'INTERNAL_ERROR'});
  });

  it('recovers an already delivered merge from the live session with its bookmarks and progress', async () => {
    async function takeHash(docId: number) {
      const end = Date.now() + 10_000;
      while (Date.now() < end) {
        const { events } = await invoke<{events: EngineEvent[]}>('contract.take_events');
        for (const event of events) {
          if (event.event === 'hash_computed' && event.doc_id === docId) return event;
        }
      }
      throw new Error('hash_computed timeout');
    }
    const uri = bridge.fixtures.progressive;
    const first = await docClient.docOpen(uri);
    const original = await takeHash(first.doc_id);
    const bookmark = await docClient.docUpsertBookmark(first.doc_id, null, 'WS08', textAnchor);
    await docClient.docSaveReadingState(first.doc_id, textAnchor, 1.25, { startLine: 1 }, {
      writeEpoch: await docClient.docBeginReadingEpoch(), actionSeq: 1,
    });
    await docClient.docClose(first.doc_id);
    await docClient.docClearRecent();
    const opened = await docClient.docOpen(uri);
    expect(opened.identity_verified).toBe(false);
    expect(opened.file_id).not.toBe(original.file_id);
    const merged = await takeHash(opened.doc_id);
    expect(merged.previous_file_id).toBe(opened.file_id);
    expect(await docClient.docGetIdentity(opened.doc_id)).toEqual({
      doc_id: opened.doc_id, file_id: original.file_id, canonical_key: original.canonical_key,
    });
    expect(await docClient.docListBookmarks(opened.doc_id)).toMatchObject([{ id: bookmark.id }]);
    await docClient.docClose(opened.doc_id);
    const next = await docClient.docOpen(uri);
    expect(next).toMatchObject({ identity_verified: false, canonical_key: original.canonical_key,
      last_anchor: textAnchor, zoom_scale: 1.25, view_state: { startLine: 1 } });
    await docClient.docClose(next.doc_id);
  }, 30_000);

  it('lists empty and populated recent files with default, null, zero and explicit limits', async () => {
    expect(await docClient.docListRecent()).toEqual([]);
    expect(requests.at(-1)).toEqual({ command: 'doc_list_recent', args: { limit: 12 } });
    for (let i = 0; i < 14; i++) {
      const doc = await docClient.docOpen(bridge.fixtures[`recent-${i}`]);
      await docClient.docClose(doc.doc_id);
    }
    expect(await docClient.docListRecent()).toHaveLength(12);
    expect(await invokeCoreCommand('doc_list_recent', {})).toHaveLength(12);
    expect(await invokeCoreCommand('doc_list_recent', { limit: null })).toHaveLength(12);
    expect(await docClient.docListRecent(0)).toEqual([]);
    expect(await docClient.docListRecent(3)).toHaveLength(3);
    const all = await docClient.docListRecent(100);
    expect(all).toHaveLength(14);
    expect(new Set(all.map(item => item.local_uri))).toEqual(new Set(Array.from({ length: 14 }, (_, i) => bridge.fixtures[`recent-${i}`])));
    for (const item of all) {
      expect(item).toMatchObject({ file_id: expect.any(String), display_name: expect.stringMatching(/^recent-\d+\.txt$/),
        mime_or_ext: 'txt', file_size: expect.any(Number), last_opened_at: expect.any(Number) });
      expect(item.local_uri.startsWith('file://')).toBe(true);
    }
    await restart();
    expect(new Set((await docClient.docListRecent(100)).map(item => item.local_uri))).toEqual(new Set(all.map(item => item.local_uri)));
  });

  it('persists reading state and late unmount saves across actual engine restart', async () => {
    const doc = await docClient.docOpen(bridge.fixtures.unicode);
    const first = { viewMode: 'source', startLine: 1, wrap: true, selectedLevels: ['ERROR'], nested: { nullable: null } };
    const order = { writeEpoch: await docClient.docBeginReadingEpoch(), actionSeq: 1 };
    expect(await docClient.docSaveReadingState(doc.doc_id, textAnchor, 1.25, first, order)).toBeUndefined();
    expect(requests.at(-1)).toEqual({ command: 'doc_save_reading_state', args: {
      docId: doc.doc_id, anchor: textAnchor, zoomScale: 1.25, viewState: first, order,
    } });
    expect(await docClient.docClose(doc.doc_id)).toBeUndefined();
    expect(requests.at(-1)).toEqual({ command: 'doc_close', args: { docId: doc.doc_id } });
    const late = { ...first, fontSize: 18, bookmarksOpen: true };
    await docClient.docSaveReadingState(doc.doc_id, textAnchor, 1.5, late, { ...order, actionSeq: 2 });
    await docClient.docSaveReadingState(doc.doc_id, textAnchor, 1.25, first, order);
    await restart();
    const reopened = await docClient.docOpen(bridge.fixtures.unicode);
    expect(reopened).toMatchObject({ last_anchor: textAnchor, zoom_scale: 1.5, view_state: late });
    await docClient.docClose(reopened.doc_id);
  });

  it('commits a complete snapshot, without taking missing fields from another view', async () => {
    const doc = await docClient.docOpen(bridge.fixtures.unicode);
    const state = { viewMode: 'source', startLine: 1 };
    const writeEpoch = await docClient.docBeginReadingEpoch();
    await docClient.docSaveReadingState(doc.doc_id, textAnchor, 1.3, state, { writeEpoch, actionSeq: 1 });
    await docClient.docSaveReadingState(doc.doc_id, textAnchor, 1, state, { writeEpoch, actionSeq: 2 });
    expect(requests.at(-1)).toEqual({ command: 'doc_save_reading_state', args: { docId: doc.doc_id, anchor: textAnchor, zoomScale: 1, viewState: state, order: { writeEpoch, actionSeq: 2 } } });
    let reopened = await docClient.docOpen(bridge.fixtures.unicode);
    expect(reopened).toMatchObject({ last_anchor: textAnchor, zoom_scale: 1, view_state: state });
    await docClient.docClose(reopened.doc_id);
    expect(await invokeCoreCommand('doc_save_reading_state', { docId: doc.doc_id, zoomScale: 1.4, order: { writeEpoch, actionSeq: 3 } })).toBeNull();
    const order = { writeEpoch, actionSeq: 4 };
    await docClient.docSaveReadingState(doc.doc_id, null, 1.6, null, order);
    expect(requests.at(-1)).toEqual({ command: 'doc_save_reading_state', args: { docId: doc.doc_id, anchor: null, zoomScale: 1.6, viewState: null, order } });
    await docClient.docClose(doc.doc_id);
    await restart();
    reopened = await docClient.docOpen(bridge.fixtures.unicode);
    expect(reopened).toMatchObject({ last_anchor: null, zoom_scale: 1.6, view_state: null });
    const nextEpoch = await docClient.docBeginReadingEpoch();
    expect(nextEpoch).toBeGreaterThan(writeEpoch);
    await docClient.docSaveReadingState(reopened.doc_id, textAnchor, 1.7, state, { writeEpoch: nextEpoch, actionSeq: 1 });
    await docClient.docSaveReadingState(reopened.doc_id, null, 2, null, { writeEpoch, actionSeq: 100 });
    expect(await docClient.docOpen(bridge.fixtures.unicode)).toMatchObject({ last_anchor: textAnchor, zoom_scale: 1.7, view_state: state });
    await docClient.docClose(reopened.doc_id);
  });

  it('normalizes loose UI state using the existing JSON transport rules before typed invocation', async () => {
    const doc = await docClient.docOpen(bridge.fixtures.unicode);
    const state: Record<string, unknown> = {
      omitted: undefined, nested: { omitted: undefined, keep: true }, array: [undefined, Number.NaN],
      date: new Date('2026-12-11T10:00:00Z'), custom: { toJSON: () => ({ value: '中文🙂' }) },
    };
    const expected = JSON.parse(JSON.stringify(state));
    const order = { writeEpoch: await docClient.docBeginReadingEpoch(), actionSeq: 1 };
    await docClient.docSaveReadingState(doc.doc_id, textAnchor, 1, state, order);
    expect(requests.at(-1)).toMatchObject({ args: { viewState: expected } });
    await docClient.docClose(doc.doc_id);
    await restart();
    const reopened = await docClient.docOpen(bridge.fixtures.unicode);
    expect(reopened.view_state).toEqual(expected);
    // A root toJSON returning undefined omits viewState, like JSON.stringify of the original args.
    const next = { writeEpoch: await docClient.docBeginReadingEpoch(), actionSeq: 1 };
    await docClient.docSaveReadingState(reopened.doc_id, null, 1, { toJSON: () => undefined }, next);
    expect(requests.at(-1)).toEqual({ command: 'doc_save_reading_state', args: { docId: reopened.doc_id, anchor: null, zoomScale: 1, order: next } });
    const before = requests.length;
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(docClient.docSaveReadingState(reopened.doc_id, null, 1, circular, next)).rejects.toBeInstanceOf(TypeError);
    expect(requests).toHaveLength(before);
    await docClient.docClose(reopened.doc_id);
  });

  it('keeps arbitrary wire JSON and cross-format anchors while narrowing the UI open response', async () => {
    const doc = await docClient.docOpen(bridge.fixtures.unicode);
    const anchor: AnchorCoordinate = { kind: 'pdf_page_rect', page_index: 3, x: 0, y: 0.5, w: 1, h: 0.5 };
    const writeEpoch = await docClient.docBeginReadingEpoch();
    let actionSeq = 0;
    for (const state of [false, 42, 'state', [1, null, { value: '中文' }]]) {
      await invokeCoreCommand('doc_save_reading_state', { docId: doc.doc_id, anchor, zoomScale: 1.1, viewState: state, order: { writeEpoch, actionSeq: ++actionSeq } });
      const wire = await invokeCoreCommand('doc_open', { uri: bridge.fixtures.unicode, history: { recentEpoch: 1 } });
      expect(wire).toMatchObject({ last_anchor: anchor, view_state: state });
      await docClient.docClose(wire.doc_id);
      const ui = await docClient.docOpen(bridge.fixtures.unicode);
      expect(ui.view_state).toBeNull();
      await docClient.docClose(ui.doc_id);
    }
    await docClient.docClose(doc.doc_id);
  });

  it('round-trips bookmark create/update/dedup, previews, nullable values and restart persistence', async () => {
    const doc = await docClient.docOpen(bridge.fixtures.unicode);
    expect(await docClient.docListBookmarks(doc.doc_id)).toEqual([]);
    expect(requests.at(-1)).toEqual({ command: 'doc_list_bookmarks', args: { docId: doc.doc_id } });
    const created = await docClient.docUpsertBookmark(doc.doc_id, null, '中文书签🙂', textAnchor);
    expect(requests.at(-1)).toEqual({ command: 'doc_upsert_bookmark', args: {
      docId: doc.doc_id, bookmarkId: null, title: '中文书签🙂', anchor: textAnchor,
    } });
    expect(created).toMatchObject({ id: expect.any(String), title: '中文书签🙂', anchor: textAnchor,
      preview: '中文🙂', stale: false, created_at: expect.any(Number) });
    const dedup = await invokeCoreCommand('doc_upsert_bookmark', { docId: doc.doc_id, title: '改名', anchor: textAnchor });
    expect(dedup.id).toBe(created.id);
    expect(dedup.created_at).toBe(created.created_at);
    const updated = await docClient.docUpsertBookmark(doc.doc_id, created.id, '显式更新', textAnchor);
    expect(updated).toMatchObject({ id: created.id, title: '显式更新' });
    const stale = await docClient.docUpsertBookmark(doc.doc_id, null, '失效位置', {
      kind: 'text_byte_range', start_byte: 9999, end_byte: 10000, line_hint: 9999,
    });
    expect(stale).toMatchObject({ preview: null, stale: true });
    await docClient.docClose(doc.doc_id);
    await restart();
    const reopened = await docClient.docOpen(bridge.fixtures.unicode);
    expect(await docClient.docListBookmarks(reopened.doc_id)).toEqual(expect.arrayContaining([updated, stale]));
    expect(await docClient.docListBookmarks(reopened.doc_id)).toHaveLength(2);
    await docClient.docClose(reopened.doc_id);
  });

  it('preserves per-document deletion, boolean/count results and deletion across restart', async () => {
    const a = await docClient.docOpen(bridge.fixtures.unicode);
    const b = await docClient.docOpen(bridge.fixtures.matches);
    const first = await docClient.docUpsertBookmark(a.doc_id, null, 'first', textAnchor);
    await docClient.docUpsertBookmark(a.doc_id, null, 'second', { kind: 'text_byte_range', start_byte: 0, end_byte: 5, line_hint: 0 });
    expect(await docClient.docDeleteBookmark(b.doc_id, first.id)).toBe(false);
    expect(await docClient.docDeleteBookmark(a.doc_id, first.id)).toBe(true);
    expect(requests.at(-1)).toEqual({ command: 'doc_delete_bookmark', args: { docId: a.doc_id, bookmarkId: first.id } });
    expect(await docClient.docDeleteBookmark(a.doc_id, first.id)).toBe(false);
    expect(await docClient.docClearBookmarks(a.doc_id)).toBe(1);
    expect(requests.at(-1)).toEqual({ command: 'doc_clear_bookmarks', args: { docId: a.doc_id } });
    expect(await docClient.docClearBookmarks(a.doc_id)).toBe(0);
    await docClient.docClose(a.doc_id);
    await docClient.docClose(b.doc_id);
    await restart();
    const reopened = await docClient.docOpen(bridge.fixtures.unicode);
    expect(await docClient.docListBookmarks(reopened.doc_id)).toEqual([]);
    await docClient.docClose(reopened.doc_id);
  });

  it('applies cross-session bookmark intents once, preserving notes, ownership and generation', async () => {
    const a = await docClient.docOpen(bridge.fixtures.unicode);
    const b = await docClient.docOpen(a.uri);
    const token = { docId: a.doc_id, expectedFileId: a.file_id, contentGeneration: 1 };
    const add = { kind: 'add', anchor: textAnchor, title: 'note' } as const;
    const apply = docClient.docApplyBookmarkIntent;
    const results = await Promise.all([apply({ ...token, intent: add }), apply({ ...token, docId:b.doc_id, intent:add })]);
    expect(results.map(r => r.kind).sort()).toEqual(['added','exists']);
    const [row] = await docClient.docListBookmarks(b.doc_id);
    expect(results.every(r => 'id' in r && r.id === row.id)).toBe(true);
    const notices = async () => (await invoke<{events: EngineEvent[]}>('contract.take_events')).events.filter(e => e.event === 'bookmarks_changed');
    expect(await notices()).toEqual([{event:'bookmarks_changed',file_id:a.file_id}]);
    const update = {kind:'update',id:row.id,expected_anchor:textAnchor,expected_title:'note',title:'kept',anchor:textAnchor} as const;
    expect(await apply({...token,intent:update})).toEqual({kind:'updated', id:row.id});
    await expect(apply({...token,intent:update})).rejects.toMatchObject({code:'INTERNAL_ERROR'});
    expect(await apply({...token,intent:add})).toEqual({kind:'exists',id:row.id});
    expect((await docClient.docListBookmarks(a.doc_id))[0].title).toBe('kept');
    for (const changed of [{expectedFileId:'wrong'}, {contentGeneration:2}]) {
      await expect(apply({...token,...changed,intent:{kind:'clear'}})).rejects.toBeDefined();
    }
    const preview = await docClient.docOpen(a.uri,{recentEpoch:1, preview:true});
    await expect(apply({...token,docId:preview.doc_id,expectedFileId:preview.file_id,intent:add})).rejects.toBeDefined();
    const other = {...textAnchor,end_byte:8};
    expect((await apply({...token,intent:{...add,anchor:other}})).kind).toBe('added');
    expect(await apply({...token,docId:b.doc_id,intent:{...add,kind:'toggle'}})).toEqual({kind:'removed',id:row.id});
    await expect(apply({...token,intent:{...update,expected_title:'kept'}})).rejects.toBeDefined();
    await docClient.docClose(a.doc_id);
    await expect(apply({...token,intent:{kind:'clear'}})).rejects.toBeDefined();
    await restart();
    const reopened = await docClient.docOpen(a.uri);
    expect(await docClient.docListBookmarks(reopened.doc_id)).toMatchObject([{anchor:other,title:'note'}]);
    expect(await apply({...token,docId:reopened.doc_id,intent:{kind:'clear'}})).toEqual({kind:'cleared',count:1});
    expect(await apply({...token,docId:reopened.doc_id,intent:{kind:'clear'}})).toEqual({kind:'cleared',count:0});
    expect(await notices()).toEqual([{event:'bookmarks_changed',file_id:a.file_id}]);
  });

  it('keeps close idempotent and preserves unknown-document errors for state and bookmark operations', async () => {
    const doc = await docClient.docOpen(bridge.fixtures.unicode);
    expect(await docClient.docSetActive(doc.doc_id)).toBeUndefined();
    expect(requests.at(-1)).toEqual({ command: 'doc_set_active', args: { docId: doc.doc_id } });
    expect(await docClient.docSetActive(null)).toBeUndefined();
    expect(requests.at(-1)).toEqual({ command: 'doc_set_active', args: { docId: null } });
    expect(await invokeCoreCommand('doc_close', { docId: doc.doc_id })).toBeNull();
    expect(await docClient.docClose(doc.doc_id)).toBeUndefined();
    expect(await docClient.docClose(999999)).toBeUndefined();
    await expect(textClient.textGetInfo(doc.doc_id)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    for (const operation of [
      () => docClient.docSaveReadingState(999999, textAnchor, 1, null, { writeEpoch: 1, actionSeq: 1 }), () => docClient.docListBookmarks(999999),
      () => docClient.docUpsertBookmark(999999, null, 'x', textAnchor),
      () => docClient.docDeleteBookmark(999999, 'x'), () => docClient.docClearBookmarks(999999),
    ]) await expect(operation()).rejects.toMatchObject({ code: 'INTERNAL_ERROR', recoverable: false });
  });

  it('cancels a real registered token, preserves request isolation, and handles repeated/pre-cancel', async () => {
    await bridge.request('contract.task_probe_start', { requestId: 7101 });
    expect(await bridge.request('contract.task_probe_status', null)).toEqual({ active_requests: 1, cancelled: false });
    expect(await docClient.requestCancel(7199)).toBeUndefined();
    expect(await bridge.request('contract.task_probe_status', null)).toEqual({ active_requests: 1, cancelled: false });
    expect(await docClient.requestCancel(7101)).toBeUndefined();
    expect(requests.at(-1)).toEqual({ command: 'request_cancel', args: { requestId: 7101 } });
    expect(await bridge.request('contract.task_probe_status', null)).toEqual({ active_requests: 0, cancelled: true });
    expect(await invokeCoreCommand('request_cancel', { requestId: 7101 })).toBeNull();
    await bridge.request('contract.task_probe_release', null);
    await docClient.requestCancel(7102);
    await docClient.requestCancel(7102);
    await bridge.request('contract.task_probe_start', { requestId: 7102 });
    expect(await bridge.request('contract.task_probe_status', null)).toEqual({ active_requests: 0, cancelled: true });
    await bridge.request('contract.task_probe_release', null);
  });

  it('rejects unsafe, zero and unallocated orders without changing the saved position', async () => {
    const { doc_id: docId } = await docClient.docOpen(bridge.fixtures.unicode);
    const writeEpoch = await docClient.docBeginReadingEpoch();
    for (const order of [
      { writeEpoch, actionSeq: 0 }, { writeEpoch: 0, actionSeq: 1 },
      { writeEpoch: writeEpoch + 1, actionSeq: 1 }, { writeEpoch, actionSeq: 2 ** 53 },
    ]) {
      await expect(docClient.docSaveReadingState(docId, textAnchor, 2, null, order)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    }
    expect(await docClient.docOpen(bridge.fixtures.unicode)).toMatchObject({ last_anchor: null, zoom_scale: 1 });
  });

  it('rejects malformed requests for all eight commands and keeps Rust-serialized nullable fixtures', async () => {
    const order = { writeEpoch: 1, actionSeq: 1 };
    for (const [command, args] of [
      ['doc_close', { doc_id: 1 }], ['doc_close', { docId: -1 }],
      ['doc_save_reading_state', { docId: 1, zoomScale: 1 }],
      ['doc_save_reading_state', { docId: 1, order, anchor: null }],
      ['doc_save_reading_state', { docId: 1, order, zoomScale: '1' }],
      ['doc_save_reading_state', { docId: 1, order, zoomScale: 1, anchor: { kind: 'bad' } }],
      ['doc_list_recent', { limit: -1 }], ['doc_list_recent', { limit: 0.5 }],
      ['doc_list_bookmarks', { docId: null }],
      ['doc_upsert_bookmark', { docId: 1, title: 'x', anchor: null }],
      ['doc_upsert_bookmark', { docId: 1, title: 4, anchor: textAnchor }],
      ['doc_delete_bookmark', { docId: 1, bookmark_id: 'x' }],
      ['doc_clear_bookmarks', { docId: '1' }], ['request_cancel', { request_id: 1 }],
    ] as const) await expect(invoke(command, args)).rejects.toMatchObject({ code: 'INTERNAL_ERROR', recoverable: false });
    expect(samples.recentFiles[0].file_size).toBe(0);
    expect(samples.recentFiles[1]).toHaveProperty('file_size', null);
    expect(samples.bookmarks[0]).toMatchObject({ stale: false, preview: '中文🙂' });
    expect(samples.bookmarks[1]).toHaveProperty('preview', null);
  });

  it('observes resource status through the real client and rejects invalid IDs', async () => {
    const doc = await docClient.docOpen(bridge.fixtures.unicode);
    const status = await docClient.docGetResourceStatus(doc.doc_id, 101);
    expect(status).toMatchObject({
      doc_id: doc.doc_id,
      content_generation: 1,
      availability: 'available',
      read_access: 'available',
      change: 'no_change_observed',
      continuity_verified: false,
    });
    expect(typeof status?.size_bytes).toBe('number');
    expect(status?.capabilities.live_stat).toBe(true);
    await expect(docClient.docGetResourceStatus(doc.doc_id, 0)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      params: { reason: 'invalid_request_id' },
      recoverable: false,
    });
    await expect(docClient.docGetResourceStatus(999_999, 102)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      params: { reason: 'unknown_doc_id' },
      recoverable: false,
    });
  });

  it('retains browser-only fallbacks without invoking any shell command', async () => {
    clearMocks();
    const marker = Object.getOwnPropertyDescriptor(window, '__TAURI_INTERNALS__');
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
    try {
      expect(await docClient.docClose(1)).toBeUndefined();
      expect(await docClient.docSaveReadingState(1, textAnchor, 1, null, { writeEpoch: 1, actionSeq: 1 })).toBeUndefined();
      expect(await docClient.docListRecent()).toEqual([]);
      expect(await docClient.docListBookmarks(1)).toEqual([]);
      expect(await docClient.docUpsertBookmark(1, null, 'local', textAnchor)).toMatchObject({
        id: 'local-1', title: 'local', anchor: textAnchor, preview: null, stale: false, created_at: expect.any(Number),
      });
      expect(await docClient.docDeleteBookmark(1, 'x')).toBe(true);
      expect(await docClient.docClearBookmarks(1)).toBe(0);
      expect(await docClient.requestCancel(1)).toBeUndefined();
      expect(requests).toEqual([]);
    } finally { if (marker) Object.defineProperty(window, '__TAURI_INTERNALS__', marker); }
  });
});
