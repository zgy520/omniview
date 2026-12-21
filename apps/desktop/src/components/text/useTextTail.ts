import { detectUiLogLevel } from './utils/logHighlight';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { engineClient } from '../../services/engineClient';
import {
  publishTextTailPoll,
  registerExternalChangeOwner,
  subscribeTextTailPoll,
} from '../../services/externalChangeRegistry';
import type { TextViewMode } from '../../types/text';
import type { TextDocumentInfo, TextFilterSummary, TextTailPollResponse } from '../../types/engine';

export interface TextTailActions {
  scrollToTailEnd: (rowCount: number) => void;
  loadViewport: (line: number, col: number) => Promise<void>;
  loadFilteredViewport: (idx: number, col: number) => Promise<void>;
}

export interface UseTextTailParams {
  docId: number;
  viewMode: TextViewMode;
  activeRowCount: number;
  totalLines: number;
  visibleRows: number;
  visibleRowsRef: React.RefObject<number>;
  isFilterActive: boolean;
  filterSummary: TextFilterSummary | null;
  needsScrollSyncRef: React.MutableRefObject<boolean>;
  setViewMode: React.Dispatch<React.SetStateAction<TextViewMode>>;
  setInfo: React.Dispatch<React.SetStateAction<TextDocumentInfo | null>>;
  setFilterSummary: React.Dispatch<React.SetStateAction<TextFilterSummary | null>>;
  setDrawerCacheEpoch: React.Dispatch<React.SetStateAction<number>>;
  actionsRef: React.RefObject<TextTailActions>;
  t: TFunction;
}

export function useTextTail({
  docId,
  viewMode,
  activeRowCount,
  totalLines,
  visibleRows,
  visibleRowsRef,
  isFilterActive,
  filterSummary,
  needsScrollSyncRef,
  setViewMode,
  setInfo,
  setFilterSummary,
  setDrawerCacheEpoch,
  actionsRef,
  t,
}: UseTextTailParams) {
  const [tailEnabled, setTailEnabled] = useState<boolean>(false);
  const [tailPaused, setTailPaused] = useState<boolean>(false);
  const [pendingTailLines, setPendingTailLines] = useState<number>(0);
  const [pendingErrors, setPendingErrors] = useState(0);
  const [countIncomplete, setCountIncomplete] = useState(false);
  const pausedRange = useRef<{ start: number; cursor: number; end: number; busy: boolean } | null>(null);

  function resetCounts() {
    pausedRange.current = null;
    setPendingTailLines(0);
    setPendingErrors(0);
    setCountIncomplete(false);
  }

  useEffect(() => () => { pausedRange.current = null; }, [docId]);

  async function countErrors(range: NonNullable<typeof pausedRange.current>) {
    if (range.busy || range.cursor >= range.end) return;
    range.busy = true;
    setCountIncomplete(true);
    try {
      while (range.cursor < range.end) {
        const count = Math.min(128, range.end - range.cursor);
        const { lines } = await engineClient.textReadViewport(docId, range.cursor, count, 0, 512);
        if (pausedRange.current !== range || !lines.length || lines[0].line_number !== range.cursor) return;
        const errors = lines.filter((line) => detectUiLogLevel(line.text) === 'error').length;
        setPendingErrors((n) => n + errors);
        range.cursor += lines.length;
      }
      setCountIncomplete(false);
    } catch {
      // Keep the known lower bound and retry the same range on the next poll.
    } finally {
      range.busy = false;
    }
  }

  const [tailNotice, setTailNotice] = useState<string | null>(null);
  const pollErrorActiveRef = useRef<boolean>(false);

  function resetTailForDocSwitch(restoredEnabled: boolean) {
    pollErrorActiveRef.current = false;
    setTailEnabled(restoredEnabled);
    setTailPaused(false);
    resetCounts();
    setTailNotice(null);
  }

  // LOG-11: restore a saved Tail state after a trace/window round trip
  // without jumping to the end or silently resuming a paused follow.
  function restoreTailState(enabled: boolean, paused: boolean) {
    pollErrorActiveRef.current = false;
    setTailEnabled(enabled);
    setTailPaused(enabled && paused);
    resetCounts();
    setTailNotice(null);
  }

  function handleToggleTail() {
    const next = !tailEnabled;
    pollErrorActiveRef.current = false;
    setTailEnabled(next);
    setTailPaused(false);
    resetCounts();
    setTailNotice(null);
    if (next) {
      if (viewMode !== 'source' && viewMode !== 'csv_table') {
        needsScrollSyncRef.current = true;
        setViewMode('source');
      }
      actionsRef.current.scrollToTailEnd(activeRowCount);
    }
  }

  function handleResumeTail() {
    setTailPaused(false);
    resetCounts();
    actionsRef.current.scrollToTailEnd(activeRowCount);
    if (isFilterActive) {
      const targetIdx = Math.max(0, (filterSummary?.matched_lines ?? 0) - visibleRows);
      void actionsRef.current.loadFilteredViewport(targetIdx, 0);
    } else {
      const targetLine = Math.max(0, totalLines - visibleRows);
      void actionsRef.current.loadViewport(targetLine, 0);
    }
  }

  // Index completion and progressive filtering can move the bottom well after
  // poll_tail returned. Follow the current result set, including sparse suffixes.
  const previousCount = useRef(activeRowCount);
  useEffect(() => {
    const changed = previousCount.current !== activeRowCount;
    previousCount.current = activeRowCount;
    if (changed && tailEnabled && !tailPaused && !window.getSelection()?.toString().trim()) {
      actionsRef.current.scrollToTailEnd(activeRowCount);
    }
  }, [activeRowCount, tailEnabled, tailPaused, actionsRef]);

  // The engine consumes each append once. Pause changes how we display the reply,
  // not the lifetime of the poll that is reading it.
  const applyPoll = useEffectEvent((polledDocId: number, resp: TextTailPollResponse) => {
    if (!tailEnabled || polledDocId !== docId) return;
    if (pollErrorActiveRef.current) {
      pollErrorActiveRef.current = false;
      const errMsg = t('text_viewer.tail_poll_error');
      setTailNotice((cur) => (cur === errMsg ? null : cur));
    }
    // Even an unchanged file can have a catching-up index.
    const indexingComplete = resp.indexing_complete ?? true;
    setInfo((prev) => {
      if (!prev) return prev;
      if (resp.kind === 'unchanged' && prev.total_lines === resp.total_lines &&
          prev.indexing_complete === indexingComplete) return prev;
      return {
        ...prev,
        total_lines: resp.total_lines,
        file_size: resp.file_size,
        indexing_complete: indexingComplete,
      };
    });
    if (resp.kind === 'unchanged' && !pausedRange.current) return;
    if ((resp.kind === 'appended' || resp.kind === 'unchanged') &&
        (tailPaused || window.getSelection()?.toString().trim())) {
      setTailPaused(true);
      const start = indexingComplete ? resp.total_lines - resp.added_lines : totalLines;
      const range = pausedRange.current ??= { start, cursor: start, end: start, busy: false };
      if (indexingComplete) {
        range.end = Math.max(range.end, resp.total_lines);
        setPendingTailLines(range.end - range.start);
        void countErrors(range);
      }
    }
    if (resp.kind === 'unchanged') return;
    const filteredTotal = resp.filtered_total_lines;
    if (filteredTotal !== null) {
      // Ask for a fresh summary even if the previous scan had finished. Poll
      // only reports a count, without the new facets, truncation or error state.
      setFilterSummary((prev) => prev && { ...prev, matched_lines: filteredTotal, scanning: true });
    }
    const rowCount = isFilterActive ? filteredTotal ?? resp.total_lines : resp.total_lines;
    if (resp.kind === 'truncated' || resp.kind === 'rotated') {
      setDrawerCacheEpoch((e) => e + 1);
      setTailNotice(resp.kind === 'truncated'
        ? t('text_viewer.tail_truncated_notice')
        : t('text_viewer.tail_rotated_notice'));
      resetCounts();
      actionsRef.current.scrollToTailEnd(rowCount);
      const start = Math.max(0, rowCount - visibleRowsRef.current);
      if (isFilterActive) void actionsRef.current.loadFilteredViewport(start, 0);
      else void actionsRef.current.loadViewport(start, 0);
      return;
    }

    if (tailPaused || window.getSelection()?.toString().trim()) return;

    actionsRef.current.scrollToTailEnd(rowCount);
    const nextStart = Math.max(0, rowCount - visibleRowsRef.current);
    if (isFilterActive) {
      void actionsRef.current.loadFilteredViewport(nextStart, 0);
    } else {
      void actionsRef.current.loadViewport(nextStart, 0);
    }
  });

  const handlePollError = useEffectEvent((polledDocId: number) => {
    if (!tailEnabled || polledDocId !== docId) return;
    pollErrorActiveRef.current = true;
    setTailNotice(t('text_viewer.tail_poll_error'));
  });

  useEffect(() => {
    if (!tailEnabled) return;
    const unregisterOwner = registerExternalChangeOwner(docId, 'tail');
    const origin = Symbol('tail');
    const unsubscribePoll = subscribeTextTailPoll((pollDocId, resp, pollOrigin) => {
      if (pollDocId === docId && pollOrigin !== origin) applyPoll(docId, resp);
    });
    let active = true;
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      void engineClient
        .textPollTail(docId)
        .then((resp) => {
          if (active) {
            applyPoll(docId, resp);
            publishTextTailPoll(docId, resp, origin);
          }
        })
        .catch(() => {
          if (active) handlePollError(docId);
        })
        .finally(() => {
          inFlight = false;
        });
    }, 250);
    return () => {
      active = false;
      window.clearInterval(timer);
      unsubscribePoll();
      unregisterOwner();
    };
  }, [docId, tailEnabled]);

  return {
    tailEnabled,
    tailPaused,
    setTailPaused,
    pendingTailLines,
    pendingErrors,
    countIncomplete,
    tailNotice,
    setTailNotice,
    resetTailForDocSwitch,
    restoreTailState,
    handleToggleTail,
    handleResumeTail,
  };
}
