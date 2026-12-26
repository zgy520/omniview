import { describe, expect, it, vi, beforeEach } from 'vitest';
import { lineByteRange, editorLineStart, offsetFromByte } from '../utils/textAnchor';
import { parseAnchorJsonToJumpTarget, subscribeViewerJump, publishViewerJump, consumePendingViewerJump } from '../utils/viewerJumpBus';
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

  it('parses epub_chapter spine_index and 1-based text_line anchors', () => {
    const epubTarget = parseAnchorJsonToJumpTarget(
      'file:///D:/book.epub',
      JSON.stringify({
        kind: 'epub_chapter',
        spine_index: 4,
        chapter_title: 'Chapter 1',
        block_index: 7,
      }),
    );
    expect(epubTarget).toEqual({
      kind: 'epub_chapter',
      uri: 'file:///D:/book.epub',
      spineIndex: 4,
      chapterTitle: 'Chapter 1',
      blockIndex: 7,
    });

    const textTarget = parseAnchorJsonToJumpTarget(
      'file:///D:/notes.md',
      JSON.stringify({ kind: 'text_byte_range', line_hint: 15 }),
    );
    expect(textTarget).toEqual({
      kind: 'text_line',
      uri: 'file:///D:/notes.md',
      line: 15,
    });
  });

  it('retains UTF-8 byte columns across CRLF and targets only the opened view', () => {
    const text = 'abc中文Z';
    const row = { text, line_number: 0, total_line_bytes: 10, byte_offset: 0 };
    expect(lineByteRange(row, 'UTF-8', 3, 5)).toEqual({ start_byte: 3, end_byte: 9 });
    const base = editorLineStart(text + '\n', 'utf8', 'crlf', 0);
    const range = lineByteRange({ ...row, byte_offset: base, line_number: 1 }, 'UTF-8', 3, 5);
    expect(range).toEqual({ start_byte: 15, end_byte: 21 });
    expect(offsetFromByte(text, 'utf8', 15 - base)).toBe(3);
    expect(offsetFromByte(text, 'utf8', 16 - base)).toBeNull();
    const uri = 'file:///D:/pair.txt';
    const target = parseAnchorJsonToJumpTarget(uri, JSON.stringify({
      kind: 'text_byte_range', line_hint: 2, ...range,
    }))!;
    expect(target).toMatchObject({ line: 2, startByte: 15, endByte: 21 });
    const other = vi.fn();
    const stop = subscribeViewerJump(uri, other, 2);
    publishViewerJump(target, 4);
    expect(other).not.toHaveBeenCalled();
    expect(consumePendingViewerJump(uri, 2)).toBeNull();
    expect(consumePendingViewerJump(uri, 4)).toEqual(target);
    stop();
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
