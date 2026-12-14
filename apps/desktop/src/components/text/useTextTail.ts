import { useEffect, useState } from 'react';
import type { TFunction } from 'i18next';
import { engineClient } from '../../services/engineClient';
import type { TextViewMode } from '../../types/text';
import type { TextDocumentInfo, TextFilterSummary } from '../../types/engine';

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
  const [tailNotice, setTailNotice] = useState<string | null>(null);

  function resetTailForDocSwitch(restoredEnabled: boolean) {
    setTailEnabled(restoredEnabled);
    setTailPaused(false);
    setPendingTailLines(0);
    setTailNotice(null);
  }

  function handleToggleTail() {
    const next = !tailEnabled;
    setTailEnabled(next);
    setTailPaused(false);
    setPendingTailLines(0);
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
    setPendingTailLines(0);
    actionsRef.current.scrollToTailEnd(activeRowCount);
    if (isFilterActive) {
      const targetIdx = Math.max(0, (filterSummary?.matched_lines ?? 0) - visibleRows);
      void actionsRef.current.loadFilteredViewport(targetIdx, 0);
    } else {
      const targetLine = Math.max(0, totalLines - visibleRows);
      void actionsRef.current.loadViewport(targetLine, 0);
    }
  }

  useEffect(() => {
    if (!tailEnabled) return;
    let active = true;
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      void engineClient
        .textPollTail(docId)
        .then((resp) => {
          if (!active) return;
          if (resp.kind === 'unchanged') {
            // Polling also advances a catching-up index; reflect its progress.
            setInfo((prev) =>
              prev &&
              (prev.total_lines !== resp.total_lines ||
                prev.indexing_complete !== (resp.indexing_complete ?? true))
                ? {
                    ...prev,
                    total_lines: resp.total_lines,
                    file_size: resp.file_size,
                    indexing_complete: resp.indexing_complete ?? true,
                  }
                : prev,
            );
            return;
          }

          setInfo((prev) =>
            prev
              ? {
                  ...prev,
                  total_lines: resp.total_lines,
                  file_size: resp.file_size,
                  indexing_complete: resp.indexing_complete ?? true,
                }
              : prev,
          );

          if (resp.filtered_total_lines !== null) {
            setFilterSummary((prev) =>
              prev ? { ...prev, matched_lines: resp.filtered_total_lines! } : prev,
            );
          }

          if (resp.kind === 'truncated') {
            setDrawerCacheEpoch((e) => e + 1);
            setTailNotice(t('text_viewer.tail_truncated_notice'));
            setPendingTailLines(0);
            const rowCount =
              isFilterActive && resp.filtered_total_lines !== null
                ? resp.filtered_total_lines
                : resp.total_lines;
            actionsRef.current.scrollToTailEnd(rowCount);
            return;
          }

          if (resp.kind === 'rotated') {
            setDrawerCacheEpoch((e) => e + 1);
            setTailNotice(t('text_viewer.tail_rotated_notice'));
            setPendingTailLines(0);
            const rowCount =
              isFilterActive && resp.filtered_total_lines !== null
                ? resp.filtered_total_lines
                : resp.total_lines;
            actionsRef.current.scrollToTailEnd(rowCount);
            return;
          }

          const hasSelection =
            typeof window !== 'undefined' &&
            Boolean(window.getSelection()?.toString().trim());

          if (tailPaused || hasSelection) {
            setTailPaused(true);
            setPendingTailLines((n) => n + resp.added_lines);
            return;
          }

          const rowCount =
            isFilterActive && resp.filtered_total_lines !== null
              ? resp.filtered_total_lines
              : resp.total_lines;
          actionsRef.current.scrollToTailEnd(rowCount);
          const nextStart = Math.max(0, rowCount - visibleRowsRef.current);
          if (isFilterActive) {
            void actionsRef.current.loadFilteredViewport(nextStart, 0);
          } else {
            void actionsRef.current.loadViewport(nextStart, 0);
          }
        })
        .catch(() => {})
        .finally(() => {
          inFlight = false;
        });
    }, 250);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [
    tailEnabled,
    tailPaused,
    docId,
    isFilterActive,
    t,
    actionsRef,
    setInfo,
    setFilterSummary,
    setDrawerCacheEpoch,
    visibleRowsRef,
  ]);

  return {
    tailEnabled,
    tailPaused,
    setTailPaused,
    pendingTailLines,
    tailNotice,
    setTailNotice,
    resetTailForDocSwitch,
    handleToggleTail,
    handleResumeTail,
  };
}
