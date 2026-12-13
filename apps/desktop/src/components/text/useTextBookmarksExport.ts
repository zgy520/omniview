import { useCallback, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import type { ExcerptExportRequest } from './ExportExcerptDialog';
import type { LogBookmarkItem } from './LogBookmarksPanel';
import { engineClient } from '../../services/engineClient';
import type { TextViewMode } from '../../types/text';
import type { DocBookmarkItem, TextExcerptOptions, TextLineSlice } from '../../types/engine';
import { isAppError, normalizeAppError } from '../../utils/appError';
import { extractJsTimestampMs, formatTimeDelta } from './utils/logTime';
import { mapDocBookmarksToUi } from './utils/textViewerHelpers';

export interface TextBookmarksActions {
  clearFilterViewState: () => void;
  jumpToLine: (lineNum: number) => void;
}

export interface UseTextBookmarksExportParams {
  docId: number;
  title: string;
  activeDocIdRef: React.RefObject<number>;
  isFilterActive: boolean;
  lines: TextLineSlice[];
  filteredLines: TextLineSlice[];
  focusedLine: TextLineSlice | null;
  startLine: number;
  viewMode: TextViewMode;
  needsScrollSyncRef: React.MutableRefObject<boolean>;
  setFocusedLine: React.Dispatch<React.SetStateAction<TextLineSlice | null>>;
  setSearchMode: React.Dispatch<React.SetStateAction<'find' | 'filter'>>;
  setViewMode: React.Dispatch<React.SetStateAction<TextViewMode>>;
  actionsRef: React.RefObject<TextBookmarksActions>;
  t: TFunction;
}

export function useTextBookmarksExport({
  docId,
  title,
  activeDocIdRef,
  isFilterActive,
  lines,
  filteredLines,
  focusedLine,
  startLine,
  viewMode,
  needsScrollSyncRef,
  setFocusedLine,
  setSearchMode,
  setViewMode,
  actionsRef,
  t,
}: UseTextBookmarksExportParams) {
  const [bookmarksOpen, setBookmarksOpen] = useState<boolean>(false);
  const [bookmarks, setBookmarks] = useState<LogBookmarkItem[]>([]);
  const [exportOpen, setExportOpen] = useState<boolean>(false);
  const [exportStatusMsg, setExportStatusMsg] = useState<string | null>(null);

  const bookmarkIdByLineRef = useRef<Map<number, string>>(new Map());
  const bookmarkOpQueueRef = useRef<Promise<void>>(Promise.resolve());
  const bookmarksRef = useRef<LogBookmarkItem[]>(bookmarks);
  bookmarksRef.current = bookmarks;

  const enqueueBookmarkOp = useCallback((task: () => Promise<void>) => {
    bookmarkOpQueueRef.current = bookmarkOpQueueRef.current.then(task).catch(() => {});
  }, []);

  const hydrateBookmarks = useCallback(
    (items: DocBookmarkItem[], openPref?: boolean, keepOpenUnchanged = false) => {
      const mapped = mapDocBookmarksToUi(items);
      bookmarkIdByLineRef.current.clear();
      for (const bm of mapped) {
        if (bm.id) {
          bookmarkIdByLineRef.current.set(bm.lineNumber, bm.id);
        }
      }
      setBookmarks(mapped);
      if (!keepOpenUnchanged) {
        if (openPref !== undefined) {
          setBookmarksOpen(openPref);
        } else if (mapped.length > 0) {
          setBookmarksOpen(true);
        }
      }
    },
    [],
  );

  const resetBookmarksForDocSwitch = useCallback((openPref?: boolean) => {
    setBookmarksOpen(openPref ?? false);
    setBookmarks([]);
    bookmarkIdByLineRef.current.clear();
    bookmarkOpQueueRef.current = Promise.resolve();
    setExportOpen(false);
    setExportStatusMsg(null);
  }, []);

  function handleToggleBookmark(line: TextLineSlice) {
    const activeSlice =
      (isFilterActive ? filteredLines : lines).find((l) => l.line_number === line.line_number) ??
      line;
    setFocusedLine(activeSlice);
    const existing = bookmarksRef.current.find((b) => b.lineNumber === activeSlice.line_number);
    if (existing) {
      const knownId = existing.id ?? bookmarkIdByLineRef.current.get(activeSlice.line_number);
      setBookmarks((prev) => prev.filter((b) => b.lineNumber !== activeSlice.line_number));
      enqueueBookmarkOp(async () => {
        const idToDelete = knownId ?? bookmarkIdByLineRef.current.get(activeSlice.line_number);
        if (!idToDelete) return;
        await engineClient.docDeleteBookmark(docId, idToDelete);
        if (activeDocIdRef.current === docId) {
          bookmarkIdByLineRef.current.delete(activeSlice.line_number);
        }
      });
      return;
    }

    const startByte = activeSlice.byte_offset;
    const endByte = startByte + Math.max(0, activeSlice.total_line_bytes);
    setBookmarks((prev) => {
      if (prev.some((b) => b.lineNumber === activeSlice.line_number)) {
        return prev;
      }
      return [
        ...prev,
        {
          lineNumber: activeSlice.line_number,
          byteOffset: startByte,
          totalLineBytes: activeSlice.total_line_bytes,
          preview: activeSlice.text.slice(0, 120),
          tsMs: extractJsTimestampMs(activeSlice.text),
        },
      ].sort((a, b) => a.lineNumber - b.lineNumber);
    });
    setBookmarksOpen(true);

    enqueueBookmarkOp(async () => {
      const saved = await engineClient.docUpsertBookmark(docId, null, '', {
        kind: 'text_byte_range',
        start_byte: startByte,
        end_byte: endByte,
        line_hint: activeSlice.line_number,
      });
      if (activeDocIdRef.current !== docId) return;
      bookmarkIdByLineRef.current.set(activeSlice.line_number, saved.id);
      setBookmarks((prev) =>
        prev.map((b) => (b.lineNumber === activeSlice.line_number ? { ...b, id: saved.id } : b)),
      );
    });
  }

  function handleStepBookmark(delta: number) {
    if (bookmarks.length === 0) return;
    const sorted = [...bookmarks].sort((a, b) => a.lineNumber - b.lineNumber);
    const curLine = focusedLine?.line_number ?? startLine;
    let targetIdx = 0;
    if (delta > 0) {
      const found = sorted.findIndex((b) => b.lineNumber > curLine);
      targetIdx = found >= 0 ? found : 0;
    } else {
      let found = -1;
      for (let i = sorted.length - 1; i >= 0; i--) {
        if (sorted[i].lineNumber < curLine) {
          found = i;
          break;
        }
      }
      targetIdx = found >= 0 ? found : sorted.length - 1;
    }
    const target = sorted[targetIdx];
    setFocusedLine({
      line_number: target.lineNumber,
      byte_offset: 0,
      text: target.preview,
      truncated: false,
      total_line_bytes: target.preview.length,
    });
    if (viewMode !== 'source') {
      needsScrollSyncRef.current = true;
    }
    actionsRef.current.clearFilterViewState();
    setSearchMode('find');
    setViewMode('source');
    actionsRef.current.jumpToLine(target.lineNumber);
  }

  function handleUpdateBookmarkNote(lineNumber: number, note: string) {
    const current = bookmarksRef.current.find((b) => b.lineNumber === lineNumber);
    const fallbackSlice = (isFilterActive ? filteredLines : lines).find(
      (l) => l.line_number === lineNumber,
    );
    const startByte = current?.byteOffset ?? fallbackSlice?.byte_offset ?? 0;
    const byteLen = current?.totalLineBytes ?? fallbackSlice?.total_line_bytes ?? 0;
    const knownId = current?.id ?? bookmarkIdByLineRef.current.get(lineNumber) ?? null;

    setBookmarks((prev) =>
      prev.map((b) =>
        b.lineNumber === lineNumber ? { ...b, note: note.length > 0 ? note : undefined } : b,
      ),
    );

    enqueueBookmarkOp(async () => {
      const resolvedId = knownId ?? bookmarkIdByLineRef.current.get(lineNumber) ?? null;
      const saved = await engineClient.docUpsertBookmark(docId, resolvedId, note, {
        kind: 'text_byte_range',
        start_byte: startByte,
        end_byte: startByte + Math.max(0, byteLen),
        line_hint: lineNumber,
      });
      if (activeDocIdRef.current !== docId) return;
      bookmarkIdByLineRef.current.set(lineNumber, saved.id);
      setBookmarks((prev) =>
        prev.map((b) => (b.lineNumber === lineNumber ? { ...b, id: saved.id } : b)),
      );
    });
  }

  function handleRemoveBookmark(lineNumber: number) {
    const knownId =
      bookmarksRef.current.find((b) => b.lineNumber === lineNumber)?.id ??
      bookmarkIdByLineRef.current.get(lineNumber);
    setBookmarks((prev) => prev.filter((b) => b.lineNumber !== lineNumber));
    enqueueBookmarkOp(async () => {
      const idToDelete = knownId ?? bookmarkIdByLineRef.current.get(lineNumber);
      if (!idToDelete) return;
      await engineClient.docDeleteBookmark(docId, idToDelete);
      if (activeDocIdRef.current === docId) {
        bookmarkIdByLineRef.current.delete(lineNumber);
      }
    });
  }

  function handleClearBookmarks() {
    setBookmarks([]);
    bookmarkIdByLineRef.current.clear();
    enqueueBookmarkOp(async () => {
      await engineClient.docClearBookmarks(docId);
    });
  }

  function buildExcerptRequestPayload(req: ExcerptExportRequest): {
    bmLines: number[];
    options: TextExcerptOptions;
  } {
    const sorted = [...bookmarks].sort((a, b) => a.lineNumber - b.lineNumber);
    const bmLines = sorted.map((b) => b.lineNumber);
    const bookmarkMeta = sorted.map((bm, idx) => {
      const prev = idx > 0 ? sorted[idx - 1] : null;
      const deltaLabel =
        idx === 0
          ? t('text_viewer.bookmark_base')
          : bm.tsMs !== null && prev !== null && prev.tsMs !== null
            ? formatTimeDelta(bm.tsMs - prev.tsMs)
            : null;
      return {
        line_number: bm.lineNumber,
        ...(bm.note ? { note: bm.note } : {}),
        ...(deltaLabel ? { delta_label: deltaLabel } : {}),
      };
    });
    return {
      bmLines,
      options: {
        context_radius: req.contextRadius,
        include_line_numbers: req.includeLineNumbers,
        format: req.format,
        title,
        bookmark_meta: bookmarkMeta,
      },
    };
  }

  async function handleCopyExcerpt(req: ExcerptExportRequest) {
    setExportStatusMsg(null);
    try {
      const { bmLines, options } = buildExcerptRequestPayload(req);
      const res = await engineClient.textBuildExcerpt(
        docId,
        req.source,
        bmLines,
        req.sanitize,
        10000,
        options,
      );
      if (res.line_count === 0) {
        setExportStatusMsg(t('text_viewer.export_no_lines'));
        return;
      }
      await navigator.clipboard?.writeText(res.content);
      const baseMsg = t('text_viewer.export_copied_status', {
        lines: res.line_count,
        redacted: res.redacted_count,
      });
      const partialHint =
        (res.partial_lines ?? 0) > 0
          ? ` ${t('text_viewer.export_partial_lines_hint', { count: res.partial_lines ?? 0 })}`
          : '';
      setExportStatusMsg(
        `${baseMsg}${res.truncated ? ` ${t('text_viewer.export_truncated_hint')}` : ''}${partialHint}`,
      );
    } catch (err) {
      if (isAppError(err)) {
        const normalized = normalizeAppError(err);
        setExportStatusMsg(
          t(`errors.${normalized.code}`, {
            defaultValue: t('text_viewer.export_failed'),
            ...normalized.params,
          }),
        );
      } else {
        setExportStatusMsg(t('text_viewer.export_failed'));
      }
    }
  }

  async function handleSaveExcerpt(req: ExcerptExportRequest) {
    setExportStatusMsg(null);
    try {
      const { bmLines, options } = buildExcerptRequestPayload(req);
      const stem = title.replace(/\.[^.]+$/, '');
      const defaultName =
        req.format === 'markdown' ? `${stem}-report.md` : `${stem}-excerpt.log`;
      const res = await engineClient.textSaveExcerptFile(
        docId,
        req.source,
        bmLines,
        req.sanitize,
        defaultName,
        10000,
        options,
      );
      if (!res.saved) return;
      const baseMsg = t('text_viewer.export_saved_status', {
        lines: res.line_count,
        redacted: res.redacted_count,
      });
      setExportStatusMsg(
        res.truncated ? `${baseMsg} ${t('text_viewer.export_truncated_hint')}` : baseMsg,
      );
    } catch (err) {
      if (isAppError(err)) {
        const normalized = normalizeAppError(err);
        setExportStatusMsg(
          t(`errors.${normalized.code}`, {
            defaultValue: t('text_viewer.export_failed'),
            ...normalized.params,
          }),
        );
      } else {
        setExportStatusMsg(t('text_viewer.export_failed'));
      }
    }
  }

  return {
    bookmarks,
    bookmarksRef,
    bookmarksOpen,
    setBookmarksOpen,
    exportOpen,
    setExportOpen,
    exportStatusMsg,
    setExportStatusMsg,
    hydrateBookmarks,
    resetBookmarksForDocSwitch,
    handleToggleBookmark,
    handleStepBookmark,
    handleUpdateBookmarkNote,
    handleRemoveBookmark,
    handleClearBookmarks,
    handleCopyExcerpt,
    handleSaveExcerpt,
  };
}
