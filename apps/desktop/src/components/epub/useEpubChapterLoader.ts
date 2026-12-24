import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient, nextEngineRequestId } from '../../services/engineClient';
import { getViewerState } from '../../store/appStore';
import type {
  DocOpenResponse,
  EpubBookInfo,
  EpubChapterContent,
  EpubTabViewState,
} from '../../types/engine';
import type { EpubFootnoteData } from './EpubFootnotePopover';
import { EpubChapterCache, epubChapterPrefetchable } from './epubChapterCache';
import { resolveFxlSpread } from './epubFxlSpread';
import { parsePersistedEpubState } from './epubPagination';
import { reconcileSavedWritingMode, resolveBookLayout } from './epubWritingMode';
import type { EpubPositionState } from './useEpubPositionState';
import type { EpubViewState } from './useEpubViewState';
import { appErrorI18nKey, isAppError, normalizeAppError } from '../../utils/appError';


export interface EpubLoadError {
  message: string;
  retry: () => void;
}

interface EpubChapterLoaderOptions {
  tab: DocOpenResponse;
  view: EpubViewState;
  pos: EpubPositionState;
  setFootnote: Dispatch<SetStateAction<EpubFootnoteData | null>>;
}

/**
 * Book metadata, the current chapter and how chapters get there: the initial load (saved state
 * or CFI), `loadChapter` with its pending intents, a small chapter cache, adjacent-chapter
 * prefetch and the fixed-layout partner page.
 */
export function useEpubChapterLoader({ tab, view, pos, setFootnote }: EpubChapterLoaderOptions) {
  const { t, i18n } = useTranslation('common');
  const {
    initialMetaRef,
    writingModeSourceRef,
    setTextDirection,
    setVerticalDirection,
    setWritingMode,
    setLayout,
    setVerticalStepMode,
    fxlSpreadEnabled,
    setFxlSpreadEnabled,
  } = view;
  const {
    spineIndex,
    setSpineIndex,
    setBlockIndex,
    setCharOffset,
    setPageIndex,
    setScrollRatio,
    setActiveFragment,
    setStaleAnchorToast,
    setLayoutTick,
    pendingTargetSpineRef,
    pendingBlockRef,
    pendingCharOffsetRef,
    pendingFragmentRef,
    pendingPageEdgeRef,
    pendingRatioRef,
    preservedVerticalAnchorRef,
    pendingVerticalRestoreRef,
    scrollAtBottomSinceRef,
    stableAnchorRef,
  } = pos;

  const [book, setBook] = useState<EpubBookInfo | null>(null);
  const [chapter, setChapter] = useState<EpubChapterContent | null>(null);
  const [loadError, setLoadError] = useState<EpubLoadError | null>(null);
  const [initRetryTick, setInitRetryTick] = useState(0);
  const [fxlPartnerChapter, setFxlPartnerChapter] = useState<EpubChapterContent | null>(null);
  const chapterLoadSeqRef = useRef<number>(0);
  const chapterRequestIdRef = useRef<number>(0);
  const chapterAbortRef = useRef<AbortController | null>(null);

  const currentSpineProps = chapter
    ? (book?.spine[chapter.spine_index]?.properties ?? '')
    : '';
  const itemOverridesReflowable = currentSpineProps
    .split(/\s+/)
    .includes('rendition:layout-reflowable');
  const isFixedLayout =
    Boolean(chapter?.is_fixed_layout) ||
    (!itemOverridesReflowable && book?.rendition_layout === 'pre-paginated');

  const fxlSpreadSlot = useMemo(() => {
    if (!isFixedLayout || !book || !chapter) return null;
    return resolveFxlSpread(book, chapter.spine_index, fxlSpreadEnabled);
  }, [isFixedLayout, book, chapter, fxlSpreadEnabled]);

  const chapterCacheRef = useRef<{ docId: number; map: EpubChapterCache }>({
    docId: tab.doc_id,
    map: new EpubChapterCache(),
  });
  if (chapterCacheRef.current.docId !== tab.doc_id) {
    chapterCacheRef.current = { docId: tab.doc_id, map: new EpubChapterCache() };
  }

  const cacheChapter = useCallback((ch: EpubChapterContent) => {
    chapterCacheRef.current.map.set(ch);
  }, []);

  const formatEpubLoadError = useCallback(
    (err: unknown): string => {
      if (isAppError(err)) {
        const normalized = normalizeAppError(err);
        const key = appErrorI18nKey(normalized);
        if (i18n.exists(key)) {
          return t(key, normalized.params);
        }
      }
      return t('errors.CORRUPTED_DOCUMENT');
    },
    [i18n, t],
  );

  const loadChapter = useCallback(
    async (
      targetSpine: number,
      targetBlock = 0,
      targetFragment: string | null = null,
      targetPageEdge: 'start' | 'end' | null = null,
      targetCharOffset = 0,
      action = view.progress.reserve(),
      targetRatio: number | null = null,
      stillWanted?: () => boolean,
    ) => {
      if (action && action <= view.progress.current()) return null;
      const seq = ++chapterLoadSeqRef.current;
      // True cancellation: superseding a load cancels the in-flight core
      // request, not just discards its result when it eventually returns.
      // The body/CSS protocol fetches carry no request id, so abort them
      // too (EPUB-09) instead of letting a superseded huge chapter finish
      // processing in the background.
      if (chapterRequestIdRef.current > 0) {
        void engineClient.requestCancel(chapterRequestIdRef.current);
        chapterRequestIdRef.current = 0;
      }
      chapterAbortRef.current?.abort();
      chapterAbortRef.current = null;
      const safeCharOffset =
        typeof targetCharOffset === 'number' && Number.isFinite(targetCharOffset)
          ? Math.max(0, Math.floor(targetCharOffset))
          : 0;
      const clampedRatio =
        typeof targetRatio === 'number' && Number.isFinite(targetRatio)
          ? Math.min(1, Math.max(0, targetRatio))
          : null;
      const applyTarget = () => {
        pendingTargetSpineRef.current = targetSpine;
        pendingBlockRef.current = clampedRatio !== null ? null : targetBlock;
        pendingCharOffsetRef.current = clampedRatio !== null ? null : safeCharOffset > 0 ? safeCharOffset : null;
        pendingFragmentRef.current = clampedRatio !== null ? null : targetFragment;
        pendingPageEdgeRef.current = clampedRatio !== null ? null : targetPageEdge;
        pendingRatioRef.current = clampedRatio;
        preservedVerticalAnchorRef.current = null;
        pendingVerticalRestoreRef.current = null;
        scrollAtBottomSinceRef.current = null;
        stableAnchorRef.current = {spineIndex: targetSpine, blockIndex: targetBlock, charOffset: safeCharOffset};
        setLoadError(null);
        setFootnote(null);
        setFxlPartnerChapter(null);
        setActiveFragment(targetFragment);
      };
      // Bookmark resolution can lose its view while a new chapter is read. Do not
      // publish pending layout targets or change history for an abandoned jump.
      if (!stillWanted) applyTarget();
      if (
        targetSpine === spineIndex &&
        chapter &&
        (targetFragment || targetBlock >= 0 || safeCharOffset > 0 || clampedRatio !== null)
      ) {
        // Same-chapter target jump
        if (stillWanted) { if (!stillWanted()) return null; applyTarget(); }
        if (action) view.progress.accept(action);
        setBlockIndex(targetBlock);
        setCharOffset(safeCharOffset);
        setLayoutTick((n) => n + 1);
        return chapter;
      }
      const cached = chapterCacheRef.current.map.get(targetSpine);
      if (cached) {
        if (stillWanted) { if (!stillWanted()) return null; applyTarget(); }
        if (action) view.progress.accept(action);
        cacheChapter(cached);
        setSpineIndex(cached.spine_index);
        setBlockIndex(targetBlock);
        setCharOffset(safeCharOffset);
        setPageIndex(0);
        setScrollRatio(0);
        setChapter(cached);
        return cached;
      }
      const requestId = nextEngineRequestId();
      chapterRequestIdRef.current = requestId;
      const abort = new AbortController();
      chapterAbortRef.current = abort;
      try {
        const nextChapter = await engineClient.epubReadChapter(
          tab.doc_id,
          targetSpine,
          requestId,
          abort.signal,
        );
        if (seq !== chapterLoadSeqRef.current || (stillWanted && !stillWanted())) return null;
        if (stillWanted) applyTarget();
        if (action && !view.progress.accept(action)) {
          pendingTargetSpineRef.current = null;
          pendingBlockRef.current = null;
          pendingCharOffsetRef.current = null;
          pendingPageEdgeRef.current = null;
          pendingRatioRef.current = null;
          pendingFragmentRef.current = null;
          return null;
        }
        cacheChapter(nextChapter);
        setSpineIndex(nextChapter.spine_index);
        setBlockIndex(targetBlock);
        setCharOffset(safeCharOffset);
        setPageIndex(0);
        setScrollRatio(0);
        setChapter(nextChapter);
        return nextChapter;
      } catch (err) {
        if (seq !== chapterLoadSeqRef.current) return null;
        if (stillWanted) { if (!stillWanted()) return null; throw err; }
        pendingTargetSpineRef.current = null;
        pendingBlockRef.current = null;
        pendingCharOffsetRef.current = null;
        pendingFragmentRef.current = null;
        pendingPageEdgeRef.current = null;
        pendingRatioRef.current = null;
        setLoadError({
          message: formatEpubLoadError(err),
          retry: () => {
            void loadChapter(
              targetSpine,
              targetBlock,
              targetFragment,
              targetPageEdge,
              safeCharOffset,
            );
          },
        });
        return null;
      }
    },
    // Refs and state setters are stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tab.doc_id, spineIndex, chapter, cacheChapter, formatEpubLoadError, view.progress],
  );

  // Background prefetch adjacent chapters/spreads into bounded LRU cache
  useEffect(() => {
    if (!chapter || !book || view.continuousChapters) return;
    const rawTargets = isFixedLayout && fxlSpreadSlot
      ? [
          fxlSpreadSlot.nextSpreadIndex,
          fxlSpreadSlot.nextSpreadIndex !== null
            ? resolveFxlSpread(book, fxlSpreadSlot.nextSpreadIndex, fxlSpreadEnabled).partnerIndex
            : null,
          fxlSpreadSlot.prevSpreadIndex,
        ]
      : [chapter.next_index, chapter.prev_index];
    const targets = rawTargets.filter(
      (idx): idx is number =>
        idx !== null &&
        idx !== undefined &&
        !chapterCacheRef.current.map.has(idx) &&
        // A chapter too large for either cache is never retained, so
        // prefetching it only contends with the visible chapter (EPUB-09).
        epubChapterPrefetchable(book.spine[idx]?.byte_len),
    );
    if (targets.length === 0) return;
    let cancelled = false;
    const inFlight: Array<{ requestId: number; abort: AbortController }> = [];
    const timer = window.setTimeout(() => {
      for (const targetIdx of targets) {
        if (cancelled) break;
        const requestId = nextEngineRequestId();
        const abort = new AbortController();
        inFlight.push({ requestId, abort });
        void engineClient
          .epubReadChapter(tab.doc_id, targetIdx, requestId, abort.signal)
          .then((ch) => {
            if (!cancelled) cacheChapter(ch);
          })
          .catch(() => {});
      }
    }, 80);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      // True cancellation, not just result discard: stop the backend
      // processing and the body/CSS protocol fetches (EPUB-09).
      for (const { requestId, abort } of inFlight) {
        abort.abort();
        void engineClient.requestCancel(requestId);
      }
    };
  }, [tab.doc_id, book, chapter, isFixedLayout, fxlSpreadSlot, fxlSpreadEnabled, cacheChapter, view.continuousChapters]);

  // Load FXL partner page honoring page progression & spine `page-spread-*` properties
  useEffect(() => {
    if (!isFixedLayout || !fxlSpreadEnabled || !chapter || !book || !fxlSpreadSlot) {
      setFxlPartnerChapter(null);
      return;
    }
    const partnerIdx = fxlSpreadSlot.partnerIndex;
    if (partnerIdx === null) {
      setFxlPartnerChapter(null);
      return;
    }
    const cached = chapterCacheRef.current.map.get(partnerIdx);
    if (cached) {
      setFxlPartnerChapter(cached);
      return;
    }
    let cancelled = false;
    const requestId = nextEngineRequestId();
    const abort = new AbortController();
    void engineClient
      .epubReadChapter(tab.doc_id, partnerIdx, requestId, abort.signal)
      .then((ch) => {
        if (cancelled) return;
        cacheChapter(ch);
        setFxlPartnerChapter(ch);
      })
      .catch(() => {
        if (!cancelled) setFxlPartnerChapter(null);
      });
    return () => {
      cancelled = true;
      abort.abort();
      void engineClient.requestCancel(requestId);
    };
  }, [tab.doc_id, isFixedLayout, fxlSpreadEnabled, chapter, book, fxlSpreadSlot, cacheChapter]);

  // Initial load: book metadata + CFI resolution
  useEffect(() => {
    let cancelled = false;
    async function initBook() {
      setLoadError(null);
      try {
        const info = await engineClient.epubGetBookInfo(tab.doc_id);
        if (cancelled) return;
        setBook(info);

        const curSaved =
          getViewerState<EpubTabViewState>(tab.doc_id) ??
          parsePersistedEpubState(initialMetaRef.current.viewState);
        // `rendition:spread` only defaults spread on for fixed-layout books
        // and never overrides a saved reader preference.
        if (
          info.rendition_layout === 'pre-paginated' &&
          curSaved?.fxlSpreadEnabled === undefined &&
          (info.rendition_spread === 'both' ||
            info.rendition_spread === 'landscape' ||
            (info.rendition_orientation === 'landscape' &&
              info.rendition_spread !== 'none' &&
              info.rendition_spread !== 'portrait'))
        ) {
          setFxlSpreadEnabled(true);
        }
        const autoLayout = resolveBookLayout(info);
        setTextDirection(autoLayout.direction);
        setVerticalDirection(autoLayout.verticalDirection);
        if (!curSaved) {
          writingModeSourceRef.current.source = 'auto';
          if (autoLayout.writingMode === 'vertical') {
            setWritingMode('vertical');
            setLayout('single');
            setVerticalStepMode('page');
          }
        } else {
          const corrected = reconcileSavedWritingMode(curSaved, autoLayout);
          if (corrected) {
            writingModeSourceRef.current.source = 'auto';
            setWritingMode(corrected);
          }
        }

        let startSpine = curSaved?.spineIndex ?? 0;
        let startBlock = curSaved?.blockIndex ?? 0;
        let startCharOffset = curSaved?.charOffset ?? 0;
        let startFragment: string | null = null;
        const initialAnchor = initialMetaRef.current.anchor;
        if (!curSaved && initialAnchor?.kind === 'epub_cfi') {
          const resolved = await engineClient.epubResolveCfi(tab.doc_id, initialAnchor.cfi);
          if (cancelled) return;
          if (resolved.stale) {
            setStaleAnchorToast(true);
            startSpine = 0;
            startBlock = 0;
            startCharOffset = 0;
            startFragment = null;
          } else {
            startSpine = resolved.spine_index;
            startBlock = resolved.block_index;
            startCharOffset = resolved.char_offset ?? 0;
            startFragment = resolved.fragment ?? null;
            // A new standard CFI is saved on the next active reading action.
          }
        } else if (curSaved && curSaved.charOffset === undefined && initialAnchor?.kind === 'epub_cfi') {
          const resolved = await engineClient.epubResolveCfi(tab.doc_id, initialAnchor.cfi);
          if (cancelled) return;
          if (
            !resolved.stale &&
            resolved.spine_index === startSpine &&
            resolved.block_index === startBlock &&
            typeof resolved.char_offset === 'number' &&
            resolved.char_offset > 0
          ) {
            startCharOffset = resolved.char_offset;
          }
        }
        if (info.spine.length > 0) {
          view.setSplitSpineIndex((prev) =>
            Math.min(Math.max(0, prev), info.spine.length - 1),
          );
        }
        if (info.spine.length > 0 && startSpine >= info.spine.length) {
          setStaleAnchorToast(true);
          startSpine = info.spine.length - 1;
          startBlock = 0;
          startCharOffset = 0;
          startFragment = null;
        }
        await loadChapter(startSpine, startBlock, startFragment, null, startCharOffset, 0);
      } catch (err) {
        if (cancelled) return;
        setLoadError({
          message: formatEpubLoadError(err),
          retry: () => {
            setInitRetryTick((n) => n + 1);
          },
        });
      }
    }
    void initBook();
    return () => {
      cancelled = true;
      if (chapterRequestIdRef.current > 0) {
        void engineClient.requestCancel(chapterRequestIdRef.current);
        chapterRequestIdRef.current = 0;
      }
      chapterAbortRef.current?.abort();
      chapterAbortRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.doc_id, initRetryTick]);

  const loadChapterForSplit = useCallback(
    async (targetIdx: number): Promise<EpubChapterContent | null> => {
      const cached = chapterCacheRef.current.map.get(targetIdx);
      if (cached) return cached;
      try {
        const ch = await engineClient.epubReadChapter(tab.doc_id, targetIdx);
        cacheChapter(ch);
        return ch;
      } catch {
        return null;
      }
    },
    [tab.doc_id, cacheChapter],
  );

  // Continuous mode: the stage owns chapter bodies; passive cross-chapter scrolling only
  // syncs metadata here (no reload, no request cancellation, no position reset).
  const syncContinuousChapter = useCallback((ch: EpubChapterContent) => {
    cacheChapter(ch);
    setChapter((prev) => (prev?.spine_index === ch.spine_index ? prev : ch));
  }, [cacheChapter]);

  return {
    book,
    navigationVersion: () => chapterLoadSeqRef.current,
    chapter,
    syncContinuousChapter,
    loadError,
    setLoadError,
    fxlPartnerChapter,
    fxlSpreadSlot,
    isFixedLayout,
    chapterCacheRef,
    cacheChapter,
    loadChapter,
    loadChapterForSplit,
  };
}

export type EpubChapterLoader = ReturnType<typeof useEpubChapterLoader>;
export type EpubLoadChapter = EpubChapterLoader['loadChapter'];
