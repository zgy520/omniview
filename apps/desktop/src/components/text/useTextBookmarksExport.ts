import { useCallback, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useBookmarks } from '../../features/bookmarks/useBookmarks';
import { engineClient } from '../../services/engineClient';
import type { TextExcerptOptions, TextLineSlice, TextViewMode } from '../../types/engine';
import { isAppError, normalizeAppError } from '../../utils/appError';
import type { ExcerptExportRequest } from './ExportExcerptDialog';
import { lineBookmark, textBookmarkCapability } from './textBookmarkCapability';
import { formatTimeDelta } from './utils/logTime';
import { mapDocBookmarksToUi } from './utils/textViewerHelpers';

interface Params {
  docId: number; viewId: string; fileId: string; verified: boolean; persistent: boolean; ready: boolean;
  contentEpochRef: React.RefObject<string>; filterRequestRef: React.RefObject<number>; filterSnapshot: symbol;
  title: string; activeDocIdRef: React.RefObject<number>; viewMode: TextViewMode; markdownRevision: number;
  currentBookmarkLine: () => number; sourceSlice: () => TextLineSlice | undefined;
  jumpToBookmark: (n: number) => void; setFocusedLine: (line: TextLineSlice) => void; t: TFunction;
}

/** Text presentation and excerpt formatting; persistence and operation ordering belong to useBookmarks. */
export function useTextBookmarksExport({ docId, viewId, fileId, verified, persistent, ready, contentEpochRef,
  filterRequestRef, filterSnapshot, title, activeDocIdRef, viewMode, markdownRevision,
  currentBookmarkLine, sourceSlice, jumpToBookmark, setFocusedLine, t }: Params) {
  const [bookmarksOpen, setBookmarksOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportStatusMsg, setExportStatusMsg] = useState<string | null>(null);
  const [bookmarkNotice, setBookmarkNotice] = useState<string | null>(null);
  const initial = useRef<{ open?: boolean } | null>({});
  const exportSeq = useRef(0);
  const snapshotRef = useRef(filterSnapshot);
  snapshotRef.current = filterSnapshot;
  const source = viewMode === 'source';
  const suite = useBookmarks({ docId, viewId, fileId, verified, persistent, surface: viewMode, revision: markdownRevision,
    projection: () => contentEpochRef.current }, ready && (source || viewMode === 'markdown')
    ? textBookmarkCapability(docId, source, currentBookmarkLine, sourceSlice, jumpToBookmark) : null,
    rows => {
      if (!initial.current) return;
      if (initial.current.open === undefined && rows.length) setBookmarksOpen(true);
      initial.current = null;
    }, () => { setBookmarksOpen(true); setBookmarkNotice(t('text_viewer.bookmark_save_failed')); });
  const bookmarks = useMemo(() => mapDocBookmarksToUi(suite.items), [suite.items]);
  const bookmarksRef = useRef(bookmarks);
  bookmarksRef.current = bookmarks;

  const resetBookmarksForDocSwitch = useCallback((open?: boolean) => {
    initial.current = { open }; setBookmarksOpen(open ?? false); setBookmarkNotice(null);
    exportSeq.current++; setExportOpen(false); setExportStatusMsg(null);
  }, []);
  function handleToggleBookmark(line?: TextLineSlice) {
    if (!suite.available) return;
    if (source && line) setFocusedLine(line);
    setBookmarkNotice(null); setBookmarksOpen(true);
    suite.dispatch('toggle', line && lineBookmark(line));
  }

  function payload(req: ExcerptExportRequest): { lines: number[]; options: TextExcerptOptions } {
    return { lines: bookmarks.map(b => b.lineNumber), options: {
      context_radius: req.contextRadius, include_line_numbers: req.includeLineNumbers, format: req.format, title,
      bookmark_meta: bookmarks.map((b, i) => {
        const previous = bookmarks[i - 1];
        const delta = !previous ? t('text_viewer.bookmark_base') : b.tsMs !== null && previous.tsMs !== null
          ? formatTimeDelta(b.tsMs - previous.tsMs) : null;
        return { line_number: b.lineNumber, ...(b.note ? { note: b.note } : {}), ...(delta ? { delta_label: delta } : {}) };
      }),
    } };
  }
  async function exportExcerpt(req: ExcerptExportRequest, save: boolean) {
    const seq = ++exportSeq.current;
    const epoch = contentEpochRef.current, filter = filterRequestRef.current;
    const current = () => seq === exportSeq.current && activeDocIdRef.current === docId && (save ||
      (epoch === contentEpochRef.current && (req.source === 'filtered' ? filter === filterRequestRef.current &&
        filterSnapshot === snapshotRef.current : bookmarks === bookmarksRef.current)));
    setExportStatusMsg(null);
    const { lines, options } = payload(req);
    try {
      const res = save ? await engineClient.textSaveExcerptFile(docId, req.source, lines, req.sanitize,
        `${title.replace(/\.[^.]+$/, '')}${req.format === 'markdown' ? '-report.md' : '-excerpt.log'}`, 10000, options)
        : await engineClient.textBuildExcerpt(docId, req.source, lines, req.sanitize, 10000, options);
      if (!current() || ('saved' in res && !res.saved)) return;
      if ('content' in res) {
        if (!res.line_count) { setExportStatusMsg(t('text_viewer.export_no_lines')); return; }
        await navigator.clipboard?.writeText(res.content);
        if (!current()) return;
      }
      const msg = t(save ? 'text_viewer.export_saved_status' : 'text_viewer.export_copied_status', { lines: res.line_count, redacted: res.redacted_count });
      const partial = 'partial_lines' in res && res.partial_lines ? ` ${t('text_viewer.export_partial_lines_hint', { count: res.partial_lines })}` : '';
      setExportStatusMsg(msg + (res.truncated ? ` ${t('text_viewer.export_truncated_hint')}` : '') + partial);
    } catch (err) {
      if (!current()) return;
      const error = isAppError(err) ? normalizeAppError(err) : null;
      setExportStatusMsg(error ? t(`errors.${error.code}`, { defaultValue: t('text_viewer.export_failed'), ...error.params }) : t('text_viewer.export_failed'));
    }
  }
  return { bookmarks, bookmarksRef, bookmarksOpen, setBookmarksOpen, bookmarkNotice, resetBookmarksForDocSwitch,
    available: suite.available, loadBookmarks: suite.refresh, handleToggleBookmark, handleStepBookmark: suite.step,
    reveal(id: string) { const row = suite.items.find(b => b.id === id); if (row) suite.reveal(row); },
    handleUpdateBookmarkNote(id: string, note: string, expected: string) {
      const row = suite.items.find(b => b.id === id);
      if (row) { setBookmarkNotice(null); suite.manage({ kind: 'update', id, expected_title: expected, expected_anchor: row.anchor, anchor: row.anchor, title: note }); }
    },
    handleRemoveBookmark(id: string) { setBookmarkNotice(null); suite.manage({ kind: 'remove', id }); },
    handleClearBookmarks() { setBookmarkNotice(null); suite.manage({ kind: 'clear' }); },
    exportOpen, setExportOpen, exportStatusMsg, setExportStatusMsg,
    handleCopyExcerpt: (req: ExcerptExportRequest) => exportExcerpt(req, false),
    handleSaveExcerpt: (req: ExcerptExportRequest) => exportExcerpt(req, true),
  };
}
