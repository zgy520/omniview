import { describe, expect, it, vi, beforeEach } from 'vitest';
import { lineByteRange, editorLineStart, excerptWindow, locateExcerpt, offsetFromByte } from '../utils/textAnchor';
import { contentDiffers } from '../utils/contentDiffers';
import {
  consumePendingViewerJump, parseStoredAnchor, publishViewerJump, sheetPosition, subscribeViewerJump,
  textLineAnchor, textPosition,
} from '../utils/viewerJumpBus';
import {
  clearFileClipboard,
  getFileClipboard,
  setFileClipboard,
  subscribeFileClipboard,
} from '../components/explorer/fileClipboard';
import {
  publishNotesPageChanged,
  publishNotesTreeChanged,
  subscribeNotesToast,
  subscribeNotesTreeChanged,
} from '../services/notesBridge';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';

function makeDocTab(docId: number, uri: string, title: string): DocOpenResponse {
  return {
    doc_id: docId,
    uri,
    metadata: {
      title,
      mime_or_ext: title.split('.').pop() ?? 'txt',
      size_bytes: 128,
      viewer_kind: 'text',
    },
    viewer_kind: 'text',
    file_id: `fid-${docId}`,
    canonical_key: `ck-${docId}`,
    identity_verified: true,
    zoom_scale: 1,
    last_anchor: null,
    view_state: null,
  } as unknown as DocOpenResponse;
}

describe('Package I synergy & lifecycle regressions', () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearFileClipboard();
    useAppStore.setState({
      tabs: [],
      directoryTabs: [],
      activeDocId: null,
      activeDirectoryViewId: null,
      secondaryDocId: null,
      secondaryDirectoryViewId: null,
      focusedPane: 'primary',
    });
  });

  it('reads stored anchors: known positions, renamed or missing sheets, unknown and broken ones', () => {
    const line = (raw: unknown) => {
      const anchor = parseStoredAnchor(JSON.stringify(raw));
      return anchor && textPosition(anchor);
    };
    expect(line({ kind: 'text_byte_range', start_byte: 3, end_byte: 9, line_hint: 0 }))
      .toEqual({ line: 0, startByte: 3 });
    expect(line(textLineAnchor(14))).toEqual({ line: 14 });
    expect(line({ kind: 'custom', format: 'omniview.legacy', payload: { line: 4 } })).toBeNull();
    expect(line({ kind: 'later' })).toBeNull();
    expect(parseStoredAnchor('{')).toBeNull();
    expect(parseStoredAnchor('null')).toBeNull();

    const sheets = [{ name: 'Moved here' }, { name: 'Data' }];
    expect(sheetPosition({ kind: 'spreadsheet_cell', sheet: 'Data', row: 8, col: 2 }, sheets))
      .toEqual({ sheetIndex: 1, row: 8, col: 2 });
    expect(sheetPosition({ kind: 'spreadsheet_cell', sheet: 'Gone', row: 8, col: 2 }, sheets)).toBeNull();
    const old = (sheet_index: number) => ({
      kind: 'custom' as const, format: 'omniview.sheet_index', payload: { sheet_index, row: 8, col: 2 },
    });
    expect(sheetPosition(old(1), sheets)).toEqual({ sheetIndex: 1, row: 8, col: 2 });
    expect(sheetPosition(old(5), sheets)).toBeNull();
  });

  it('follows a quoted passage only when it is found in one place', () => {
    const rows = (...texts: string[]) => texts.map((text, i) => ({ text, line_number: 10 + i }));
    expect(locateExcerpt(rows('a', 'quote here', 'b'), 11, 'quote')).toEqual({ line: 11, certain: true });
    // Also elsewhere, but still where it was.
    expect(locateExcerpt(rows('quote', 'quote', 'quote'), 11, 'quote')).toEqual({ line: 11, certain: true });
    expect(locateExcerpt(rows('a', 'b', '', 'x first', 'second y'), 10, 'first\r\nsecond'))
      .toEqual({ line: 13, certain: true });
    expect(locateExcerpt(rows('quote', 'a', 'quote'), 11, 'quote')).toEqual({ line: 11, certain: false });
    expect(locateExcerpt(rows('quote quote', 'a'), 11, 'quote')).toEqual({ line: 11, certain: false });
    expect(locateExcerpt(rows('a', 'b'), 11, 'quote')).toEqual({ line: 11, certain: false });
    expect(locateExcerpt([], 11, 'quote')).toEqual({ line: 11, certain: false });
    expect(excerptWindow(400, 3200)).toEqual({ first: 0, last: 2400 });
    expect(excerptWindow(3100, 3200)).toEqual({ first: 1100, last: 3199 });
    for (const flag of [{ truncated: true }, { clipped_start: true }, { line_bytes_exact: false }, { line_number: 12 }]) {
      const incomplete = [{ line_number: 10, text: 'quote' }, { line_number: 11, text: 'other', ...flag }];
      expect(locateExcerpt(incomplete, 11, 'quote')).toEqual({ line: 11, certain: false });
    }
  });

  it('retains UTF-8 byte columns across CRLF and targets only the opened view', () => {
    const text = 'abc中文Z';
    const row = { text, line_number: 0, total_line_bytes: 10, byte_offset: 0 };
    expect(lineByteRange(row, 'UTF-8', 3, 5)).toEqual({ start_byte: 3, end_byte: 9 });
    const base = editorLineStart(text + '\n', 'utf8', 'crlf', 0);
    const range = lineByteRange({ ...row, byte_offset: base, line_number: 1 }, 'UTF-8', 3, 5)!;
    expect(range).toEqual({ start_byte: 15, end_byte: 21 });
    expect(offsetFromByte(text, 'utf8', 15 - base)).toBe(3);
    expect(offsetFromByte(text, 'utf8', 16 - base)).toBeNull();
    const uri = 'file:///D:/pair.txt';
    const target = { uri, anchor: { kind: 'text_byte_range' as const, ...range, line_hint: 1 } };
    const other = vi.fn();
    const stop = subscribeViewerJump(uri, other, 2);
    publishViewerJump(target, 4);
    expect(other).not.toHaveBeenCalled();
    expect(consumePendingViewerJump(uri, 2)).toBeNull();
    expect(consumePendingViewerJump(uri, 4)).toEqual(target);
    stop();
  });

  it('tells a changed source only from a verified key', async () => {
    const doc = makeDocTab(7, 'file:///D:/a.txt', 'a.txt');
    useAppStore.setState({ tabs: [{ ...doc, canonical_key: 'old', identity_verified: false }] });
    expect(await contentDiffers(7, null)).toBe(false);
    const pending = contentDiffers(7, 'old');
    useAppStore.setState({ tabs: [{ ...doc, canonical_key: 'new', identity_verified: true }] });
    expect(await pending).toBe(true);
    expect(await contentDiffers(7, 'new')).toBe(false);
    expect(await contentDiffers(8, 'new')).toBe(false);
  });

  it('syncs explorer fileClipboard across windows via localStorage storage events', () => {
    const onChange = vi.fn();
    const unsub = subscribeFileClipboard(onChange);
    const payload = {
      mode: 'copy' as const,
      uris: ['file:///D:/dir/a.txt'],
      names: ['a.txt'],
      sourceDirUri: 'file:///D:/dir/',
    };
    window.localStorage.setItem('omniview:explorer-file-clipboard', JSON.stringify(payload));
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'omniview:explorer-file-clipboard' }),
    );
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(getFileClipboard()).toEqual(payload);

    setFileClipboard(null);
    expect(window.localStorage.getItem('omniview:explorer-file-clipboard')).toBeNull();
    unsub();
  });

  it('toggleSplit pairs Explorer with Document tab in both directions', () => {
    const doc = makeDocTab(101, 'file:///D:/a.md', 'a.md');
    useAppStore.setState({
      tabs: [doc],
      directoryTabs: [{ viewId: 'dir-1', uri: 'file:///D:/', pinned: false }],
      activeDirectoryViewId: 'dir-1',
      activeDocId: null,
      secondaryDocId: null,
      secondaryDirectoryViewId: null,
    });

    useAppStore.getState().toggleSplit();
    expect(useAppStore.getState().secondaryDocId).toBe(101);
    expect(useAppStore.getState().secondaryDirectoryViewId).toBeNull();

    // Collapse then split from Document -> Explorer
    useAppStore.getState().toggleSplit();
    useAppStore.setState({ activeDirectoryViewId: null, activeDocId: 101 });
    useAppStore.getState().toggleSplit();
    expect(useAppStore.getState().secondaryDirectoryViewId).toBe('dir-1');
    expect(useAppStore.getState().secondaryDocId).toBeNull();
  });

  it('dispatches tree changes without inferring a screenshot from an untagged page event', () => {
    const reasons: string[] = [];
    const unsubTree = subscribeNotesTreeChanged((reason) => reasons.push(reason));
    publishNotesTreeChanged('page_created');
    expect(reasons).toEqual(['page_created']);
    unsubTree();

    const toasts: string[] = [];
    const unsubToast = subscribeNotesToast((p) => toasts.push(p.messageKey));
    publishNotesPageChanged('pg-after-rename');
    expect(toasts).toEqual([]);
    unsubToast();
  });
});
