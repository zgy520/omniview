import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useBookmarks } from '../../features/bookmarks/useBookmarks';
import { engineClient } from '../../services/engineClient';
import type { TextExcerptOptions, TextExportExcerptResponse, TextLineSlice, TextViewMode } from '../../types/engine';
import { isAppError, normalizeAppError } from '../../utils/appError';
import type { ExcerptExportRequest } from './ExportExcerptDialog';
import { lineBookmark, textBookmarkCapability } from './textBookmarkCapability';
import { formatTimeDelta } from './utils/logTime';
import { mapDocBookmarksToUi } from './utils/textViewerHelpers';
import { structuredCapability, type StructuredSurface } from './structuredBookmarks';

interface Params {
  docId: number; viewId: string; fileId: string; verified: boolean; persistent: boolean; ready: boolean;
  contentEpochRef: React.RefObject<string>; filterRequestRef: React.RefObject<number>; filterSnapshot: symbol; filteredStale?: boolean;
  title: string; activeDocIdRef: React.RefObject<number>; viewMode: TextViewMode; markdownRevision: number;
  currentBookmarkLine: () => number; sourceSlice: () => TextLineSlice | undefined;
  jumpToBookmark: (n: number) => void; setFocusedLine: (line: TextLineSlice) => void; t: TFunction;
  encoding: string; totalLines: number; fileSize: number; onStructuredJump: (line: number) => void;
}

/** Text presentation and excerpt formatting; persistence and operation ordering belong to useBookmarks. */
export function useTextBookmarksExport({ docId, viewId, fileId, verified, persistent, ready, contentEpochRef,
  filterRequestRef, filterSnapshot, filteredStale = false, title, activeDocIdRef, viewMode, markdownRevision,
  currentBookmarkLine, sourceSlice, jumpToBookmark, setFocusedLine, t, encoding, totalLines, fileSize, onStructuredJump }: Params) {
  const [bookmarksOpen, setBookmarksOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportStatusMsg, setExportStatusMsg] = useState<string | null>(null);
  const [bookmarkNotice, setBookmarkNotice] = useState<string | null>(null);
  const initial = useRef<{ open?: boolean } | null>({});
  const exportSeq = useRef(0);
  const snapshotRef = useRef(filterSnapshot);
  snapshotRef.current = filterSnapshot;
  const source = viewMode === 'source';
  const [{surface, epoch}, register] = useState<{surface: StructuredSurface | null; epoch: number}>({surface:null, epoch:0});
  const setSurface = useCallback((next: StructuredSurface | null) => {
    register(prev => ({surface:next, epoch:prev.epoch + 1}));
  }, []);
  useLayoutEffect(() => () => { surface?.begin(); }, [surface, fileId, docId, ready, contentEpochRef.current]);
  const unavailable = () => { setBookmarksOpen(true); setBookmarkNotice(t('bookmarks.not_visible')); };
  const adapter = source || viewMode === 'markdown'
    ? textBookmarkCapability(docId, source, currentBookmarkLine, sourceSlice, jumpToBookmark)
    : surface && (!surface.lazy || encoding.toLowerCase() === 'utf-8')
      ? structuredCapability(docId, surface, encoding, totalLines, fileSize, n => { setBookmarkNotice(null); onStructuredJump(n); }, unavailable)
      : null;
  const suite = useBookmarks({ docId, viewId, fileId, verified, persistent, surface: `${viewMode}:${epoch}`, revision: markdownRevision,
    projection: () => contentEpochRef.current }, ready ? adapter : null,
    rows => {
      if (!initial.current) return;
      if (initial.current.open === undefined && rows.length) setBookmarksOpen(true);
      initial.current = null;
    }, () => { setBookmarksOpen(true); setBookmarkNotice(t('text_viewer.bookmark_save_failed')); });
  const bookmarks = useMemo(() => {
    const mapped = mapDocBookmarksToUi(suite.items);
    // Raw line previews must not reveal values masked by the structured config reader.
    if (viewMode === 'config_view') for (const row of mapped) row.preview = '';
    return mapped;
  }, [suite.items, viewMode]);
  const bookmarksRef = useRef(bookmarks);
  bookmarksRef.current = bookmarks;
  const filterPreviewVersion = useMemo(() => Symbol(), [docId, contentEpochRef.current, filterSnapshot, filteredStale]);
  const bookmarkPreviewVersion = useMemo(() => Symbol(), [docId, contentEpochRef.current, bookmarks]);

  const resetBookmarksForDocSwitch = useCallback((open?: boolean) => {
    initial.current = { open }; setBookmarksOpen(open ?? false); setBookmarkNotice(null);
    exportSeq.current++; setExportOpen(false); setExportStatusMsg(null);
  }, []);
  function handleToggleBookmark(line?: TextLineSlice) {
    if (!suite.available) return;
    if (!source && viewMode !== 'markdown' && !surface?.current()) return unavailable();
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
  // LOG-47: carried bookmarks awaiting review must never reach the excerpt
  // engine — their notes/line numbers describe the previous content.
  const needsReviewCount = bookmarks.filter((b) => b.needsReview).length;
  async function previewExcerpt(req: ExcerptExportRequest): Promise<TextExportExcerptResponse | null> {
    if (req.source !== 'filtered' && needsReviewCount > 0) return null;
    if (req.source === 'filtered' ? filteredStale : bookmarks.some((b) => b.stale)) return null;
    const epoch = contentEpochRef.current, filter = filterRequestRef.current;
    const { lines, options } = payload(req);
    const response = await engineClient.textBuildExcerpt(docId, req.source, lines, req.sanitize, 10000, options);
    if (activeDocIdRef.current !== docId || epoch !== contentEpochRef.current ||
      (req.source === 'filtered'
        ? filter !== filterRequestRef.current || filterSnapshot !== snapshotRef.current
        : bookmarks !== bookmarksRef.current)) return null;
    return response;
  }
  async function exportExcerpt(req: ExcerptExportRequest, save: boolean) {
    if (req.source !== 'filtered' && needsReviewCount > 0) {
      setExportStatusMsg(t('bookmarks.export_needs_review', { count: needsReviewCount }));
      return;
    }
    if (req.source === 'filtered' ? filteredStale : bookmarks.some((b) => b.stale)) {
      setExportStatusMsg(t(req.source === 'filtered' ? 'text_viewer.results_stale' : 'bookmarks.not_visible'));
      return;
    }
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
        if (!navigator.clipboard) throw new Error();
        await navigator.clipboard.writeText(res.content);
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
  const toggleRef = useRef(handleToggleBookmark);
  toggleRef.current = handleToggleBookmark;
  const toggle = useCallback((line?: TextLineSlice) => toggleRef.current(line), []);
  return { bookmarks, bookmarksRef, bookmarksOpen, setBookmarksOpen, bookmarkNotice, resetBookmarksForDocSwitch, setSurface,
    available: suite.available, loadBookmarks: suite.refresh, handleToggleBookmark: toggle, handleStepBookmark: suite.step,
    reveal(id: string) { const row = suite.items.find(b => b.id === id); if (row) suite.reveal(row); },
    handleUpdateBookmarkNote(id: string, note: string, expected: string) {
      const row = suite.items.find(b => b.id === id);
      if (row) { setBookmarkNotice(null); suite.manage({ kind: 'update', id, expected_title: expected, expected_anchor: row.anchor, anchor: row.anchor, title: note }); }
    },
    handleRemoveBookmark(id: string) { setBookmarkNotice(null); suite.manage({ kind: 'remove', id }); },
    handleClearBookmarks() { setBookmarkNotice(null); suite.manage({ kind: 'clear' }); },
    review: {
      confirm(id: string) { setBookmarkNotice(null); suite.review.confirm(id); },
      clear() { setBookmarkNotice(null); suite.review.clear(); },
    },
    exportOpen, setExportOpen, exportStatusMsg, setExportStatusMsg, needsReviewCount,
    filterPreviewVersion, bookmarkPreviewVersion, handlePreviewExcerpt: previewExcerpt,
    handleCopyExcerpt: (req: ExcerptExportRequest) => exportExcerpt(req, false),
    handleSaveExcerpt: (req: ExcerptExportRequest) => exportExcerpt(req, true),
  };
}
