import { useCallback, useEffect, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import type { ExcerptExportRequest } from './ExportExcerptDialog';
import type { LogBookmarkItem } from './LogBookmarksPanel';
import { engineClient } from '../../services/engineClient';
import type { TextViewMode } from '../../types/text';
import type { DocBookmarkItem, TextExcerptOptions, TextLineSlice } from '../../types/engine';
import { isAppError, normalizeAppError } from '../../utils/appError';
import { extractJsTimestampMs, formatTimeDelta } from './utils/logTime';
import { mapDocBookmarksToUi } from './utils/textViewerHelpers';

export interface UseTextBookmarksExportParams {
  docId: number;
  contentEpochRef: React.RefObject<string>;
  filterRequestRef: React.RefObject<number>;
  filterSnapshot: symbol;
  title: string;
  activeDocIdRef: React.RefObject<number>;
  viewMode: TextViewMode;
  markdownRevision: number;
  currentBookmarkLine: () => number;
  jumpToBookmark: (line: number) => void;
  setFocusedLine: React.Dispatch<React.SetStateAction<TextLineSlice | null>>;
  t: TFunction;
}

export function useTextBookmarksExport({
  docId,
  contentEpochRef,
  filterRequestRef,
  filterSnapshot,
  title,
  activeDocIdRef,
  viewMode,
  markdownRevision,
  currentBookmarkLine,
  jumpToBookmark,
  setFocusedLine,
  t,
}: UseTextBookmarksExportParams) {
  const [bookmarksOpen, setBookmarksOpen] = useState<boolean>(false);
  const [bookmarks, renderBookmarks] = useState<LogBookmarkItem[]>([]);
  const bookmarksRef = useRef(bookmarks);
  // A reader line lookup may finish outside a React event. The persistence
  // queue and subsequent edits need the latest intent before React renders it.
  const setBookmarks = useCallback((update: React.SetStateAction<LogBookmarkItem[]>) => {
    const next = typeof update === 'function' ? update(bookmarksRef.current) : update;
    bookmarksRef.current = next;
    renderBookmarks(next);
  }, []);
  const [exportOpen, setExportOpen] = useState<boolean>(false);
  const [exportStatusMsg, setExportStatusMsg] = useState<string | null>(null);
  // LOG-12: optimistic bookmark failures surface here instead of silently
  // diverging from persistence (locale key already existed, unused).
  const [bookmarkNotice, setBookmarkNotice] = useState<string | null>(null);

  const bookmarkIdByLineRef = useRef<Map<number, string>>(new Map());
  const bookmarkOpQueueRef = useRef<Promise<void>>(Promise.resolve());
  // LOG-12: bumped on document switch so queued ops for the previous
  // document still persist in order but never roll back / notify into the
  // new document's UI.
  const bookmarkGenerationRef = useRef<number>(0);
  const readerBinding = useRef(0);
  useEffect(() => () => { readerBinding.current++; }, [docId, viewMode, markdownRevision]);
  // LOG-12: only the latest export/copy may write the clipboard or report
  // status; a superseded or cross-document result is discarded.
  const exportSeqRef = useRef<number>(0);
  const filterSnapshotRef = useRef(filterSnapshot);
  filterSnapshotRef.current = filterSnapshot;

  const enqueueBookmarkOp = useCallback(
    (task: () => Promise<void>, rollback?: () => void) => {
      const generation = bookmarkGenerationRef.current;
      bookmarkOpQueueRef.current = bookmarkOpQueueRef.current.then(task).catch(() => {
        if (generation !== bookmarkGenerationRef.current) return;
        rollback?.();
        setBookmarkNotice(t('text_viewer.bookmark_save_failed'));
      });
    },
    [t],
  );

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
      setBookmarkNotice(null);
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
    bookmarkGenerationRef.current += 1;
    exportSeqRef.current += 1;
    setBookmarksOpen(openPref ?? false);
    setBookmarks([]);
    bookmarkIdByLineRef.current.clear();
    // Keep the queue chained: in-flight ops for the previous document must
    // still land in order; the generation guard keeps their UI effects out.
    setExportOpen(false);
    setExportStatusMsg(null);
    setBookmarkNotice(null);
  }, []);

  function handleToggleBookmark(activeSlice: TextLineSlice) {
    setBookmarkNotice(null);
    if (viewMode !== 'markdown') setFocusedLine(activeSlice);
    const existing = bookmarksRef.current.find((b) => b.lineNumber === activeSlice.line_number);
    if (existing) {
      const knownId = existing.id ?? bookmarkIdByLineRef.current.get(activeSlice.line_number);
      setBookmarks((prev) => prev.filter((b) => b.lineNumber !== activeSlice.line_number));
      enqueueBookmarkOp(
        async () => {
          const idToDelete = knownId ?? bookmarkIdByLineRef.current.get(activeSlice.line_number);
          if (!idToDelete) return;
          await engineClient.docDeleteBookmark(docId, idToDelete);
          if (
            activeDocIdRef.current === docId &&
            bookmarkIdByLineRef.current.get(activeSlice.line_number) === idToDelete
          ) {
            bookmarkIdByLineRef.current.delete(activeSlice.line_number);
          }
        },
        () => {
          // Restore only if the line was not re-bookmarked meanwhile.
          setBookmarks((prev) =>
            prev.some((b) => b.lineNumber === existing.lineNumber)
              ? prev
              : [...prev, existing].sort((a, b) => a.lineNumber - b.lineNumber),
          );
        },
      );
      return;
    }

    const startByte = activeSlice.byte_offset;
    const endByte = startByte + Math.max(0, activeSlice.total_line_bytes);
    setBookmarks((prev) => [
      ...prev,
      {
        lineNumber: activeSlice.line_number,
        byteOffset: startByte,
        totalLineBytes: activeSlice.total_line_bytes,
        preview: activeSlice.text.slice(0, 120),
        tsMs: extractJsTimestampMs(activeSlice.text),
      },
    ].sort((a, b) => a.lineNumber - b.lineNumber));
    setBookmarksOpen(true);

    const generation = bookmarkGenerationRef.current;
    enqueueBookmarkOp(
      async () => {
        // Removed again before this op ran: the later intent wins, do not
        // resurrect the bookmark in persistence.
        if (
          generation === bookmarkGenerationRef.current &&
          !bookmarksRef.current.some((b) => b.lineNumber === activeSlice.line_number)
        ) {
          return;
        }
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
      },
      () => {
        setBookmarks((prev) =>
          prev.filter(
            (b) => !(b.lineNumber === activeSlice.line_number && b.id === undefined),
          ),
        );
      },
    );
  }

  async function toggleReaderBookmark() {
    const line = currentBookmarkLine();
    const binding = readerBinding.current;
    const epoch = contentEpochRef.current;
    const isCurrent = () => binding === readerBinding.current && epoch === contentEpochRef.current &&
      activeDocIdRef.current === docId;
    // The hidden source viewport need not contain the visible Markdown paragraph.
    const [slice] = await engineClient.textReadLines(docId, [line], 0, 120).catch(() => []);
    if (!isCurrent()) return;
    if (!slice || slice.line_number !== line) {
      setBookmarkNotice(t('text_viewer.bookmark_save_failed'));
      setBookmarksOpen(true);
      return;
    }
    handleToggleBookmark(slice);
  }

  function handleStepBookmark(delta: number) {
    const sorted = bookmarks.filter((b) => !b.stale);
    if (sorted.length === 0) return;
    const curLine = currentBookmarkLine();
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
    jumpToBookmark(sorted[targetIdx].lineNumber);
  }

  function handleUpdateBookmarkNote(lineNumber: number, note: string) {
    const current = bookmarksRef.current.find((b) => b.lineNumber === lineNumber);
    // LOG-12: a note for a deleted bookmark (e.g. blur after delete) is
    // discarded; it must never resurrect the bookmark.
    if (!current) return;
    // Only a reliable anchor may be written back. Previously a missing
    // byte range fell back to 0/0 and moved the anchor to the file start.
    if (current.byteOffset === undefined) {
      setBookmarkNotice(t('text_viewer.bookmark_save_failed'));
      return;
    }
    const startByte = current.byteOffset;
    const byteLen = current.totalLineBytes ?? 0;
    const knownId = current.id ?? bookmarkIdByLineRef.current.get(lineNumber) ?? null;
    const previousNote = current.note;
    const generation = bookmarkGenerationRef.current;

    setBookmarks((prev) =>
      prev.map((b) =>
        b.lineNumber === lineNumber ? { ...b, note: note.length > 0 ? note : undefined } : b,
      ),
    );

    enqueueBookmarkOp(
      async () => {
        // Deleted while queued (same document): later intent wins.
        if (
          generation === bookmarkGenerationRef.current &&
          !bookmarksRef.current.some((b) => b.lineNumber === lineNumber)
        ) {
          return;
        }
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
      },
      () => {
        setBookmarks((prev) =>
          prev.map((b) =>
            b.lineNumber === lineNumber && b.note === (note.length > 0 ? note : undefined)
              ? { ...b, note: previousNote }
              : b,
          ),
        );
      },
    );
  }

  function handleRemoveBookmark(lineNumber: number) {
    const existing = bookmarksRef.current.find((b) => b.lineNumber === lineNumber);
    const knownId = existing?.id ?? bookmarkIdByLineRef.current.get(lineNumber);
    setBookmarks((prev) => prev.filter((b) => b.lineNumber !== lineNumber));
    enqueueBookmarkOp(
      async () => {
        const idToDelete = knownId ?? bookmarkIdByLineRef.current.get(lineNumber);
        if (!idToDelete) return;
        await engineClient.docDeleteBookmark(docId, idToDelete);
        if (
          activeDocIdRef.current === docId &&
          bookmarkIdByLineRef.current.get(lineNumber) === idToDelete
        ) {
          bookmarkIdByLineRef.current.delete(lineNumber);
        }
      },
      () => {
        if (!existing) return;
        setBookmarks((prev) =>
          prev.some((b) => b.lineNumber === lineNumber)
            ? prev
            : [...prev, existing].sort((a, b) => a.lineNumber - b.lineNumber),
        );
      },
    );
  }

  function handleClearBookmarks() {
    const snapshot = bookmarksRef.current;
    const snapshotIds = new Map(bookmarkIdByLineRef.current);
    setBookmarks([]);
    bookmarkIdByLineRef.current.clear();
    enqueueBookmarkOp(
      async () => {
        await engineClient.docClearBookmarks(docId);
      },
      () => {
        // Merge back whatever was not re-added meanwhile.
        setBookmarks((prev) => {
          const present = new Set(prev.map((b) => b.lineNumber));
          return [...prev, ...snapshot.filter((b) => !present.has(b.lineNumber))].sort(
            (a, b) => a.lineNumber - b.lineNumber,
          );
        });
        for (const [line, id] of snapshotIds) {
          if (!bookmarkIdByLineRef.current.has(line)) {
            bookmarkIdByLineRef.current.set(line, id);
          }
        }
      },
    );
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
    const seq = ++exportSeqRef.current;
    const generation = bookmarkGenerationRef.current;
    const content = contentEpochRef.current;
    const filterRequest = filterRequestRef.current;
    const bookmarkSet = bookmarksRef.current;
    const isCurrent = () => seq === exportSeqRef.current &&
      generation === bookmarkGenerationRef.current && activeDocIdRef.current === docId &&
      content === contentEpochRef.current && (req.source === 'filtered'
        ? filterRequest === filterRequestRef.current && filterSnapshot === filterSnapshotRef.current
        : bookmarkSet === bookmarksRef.current);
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
      if (!isCurrent()) return;
      if (res.line_count === 0) {
        setExportStatusMsg(t('text_viewer.export_no_lines'));
        return;
      }
      await navigator.clipboard?.writeText(res.content);
      if (!isCurrent()) return;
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
      if (!isCurrent()) return;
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
    const seq = ++exportSeqRef.current;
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
      // The saved file holds the captured snapshot; only its status report
      // must not cross-talk into a newer export or another document.
      if (seq !== exportSeqRef.current || activeDocIdRef.current !== docId) return;
      const baseMsg = t('text_viewer.export_saved_status', {
        lines: res.line_count,
        redacted: res.redacted_count,
      });
      setExportStatusMsg(
        res.truncated ? `${baseMsg} ${t('text_viewer.export_truncated_hint')}` : baseMsg,
      );
    } catch (err) {
      if (seq !== exportSeqRef.current || activeDocIdRef.current !== docId) return;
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
    bookmarkNotice,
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
    toggleReaderBookmark,
    handleStepBookmark,
    handleUpdateBookmarkNote,
    handleRemoveBookmark,
    handleClearBookmarks,
    handleCopyExcerpt,
    handleSaveExcerpt,
  };
}
