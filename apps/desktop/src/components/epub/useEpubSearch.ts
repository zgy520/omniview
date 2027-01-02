import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { useDocumentFind } from '../../features/find/useDocumentFind';
import type { FindCapability } from '../../viewers/findCapability';
import { engineClient, nextEngineRequestId } from '../../services/engineClient';
import type {
  DocOpenResponse,
  EpubChapterContent,
  EpubFootnoteDisplay,
  EpubSearchHit,
  EpubWritingMode,
} from '../../types/engine';
import { rectOfElement, type EpubFootnoteData } from './EpubFootnotePopover';
import { findNoteReference, findPopupFootnoteContainer } from './epubFootnotes';
import { COLUMN_GAP } from './epubPagination';
import {
  applyEpubSearchHighlights,
  applyEpubSearchMarks,
  clearEpubSearchHighlights,
} from './epubSearchHighlight';

const EPUB_SEARCH_PREFS_KEY = 'epub_search_prefs';
const MAX_SEARCH_HISTORY = 10;

interface PersistedEpubSearchPrefs {
  caseSensitive: boolean;
  wholeWord: boolean;
  useRegex: boolean;
  scope: 'book' | 'chapter';
  recentQueries: string[];
}

/** Full-book search state. State only; `useEpubSearchSync` runs the requests and highlights. */
export function useEpubSearchState() {
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchReqIdRef = useRef<number>(0);
  const pendingSearchTargetRef = useRef<{
    spineIndex: number;
    blockIndex: number;
    occurrenceInBlock: number;
  } | null>(null);
  const searchFootnoteKeyRef = useRef<string | null>(null);

  const [searchOpen, setSearchOpen] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [searchCaseSensitive, setSearchCaseSensitive] = useState<boolean>(false);
  const [searchWholeWord, setSearchWholeWord] = useState<boolean>(false);
  const [searchUseRegex, setSearchUseRegex] = useState<boolean>(false);
  const [searchRegexInvalid, setSearchRegexInvalid] = useState<boolean>(false);
  const [searchMaxHits, setSearchMaxHits] = useState<number>(200);
  const [searchScope, setSearchScope] = useState<'book' | 'chapter'>('book');
  const [searchHistory, setSearchHistory] = useState<string[]>([]);
  const [searching, setSearching] = useState<boolean>(false);
  /** Progressive scan progress (EPUB-07): chapters scanned / total. */
  const [searchProgress, setSearchProgress] = useState<{ scanned: number; total: number } | null>(
    null,
  );
  const [searchHits, setSearchHits] = useState<EpubSearchHit[]>([]);
  const [searchTruncated, setSearchTruncated] = useState<boolean>(false);
  const [searchTotalHits, setSearchTotalHits] = useState<number>(0);
  const [activeSearchHitIndex, setActiveSearchHitIndex] = useState<number>(0);

  const dirtyPrefsRef = useRef({
    caseSensitive: false,
    wholeWord: false,
    useRegex: false,
    scope: false,
    history: false,
  });
  const prefsRef = useRef<PersistedEpubSearchPrefs>({
    caseSensitive: searchCaseSensitive,
    wholeWord: searchWholeWord,
    useRegex: searchUseRegex,
    scope: searchScope,
    recentQueries: searchHistory,
  });
  prefsRef.current = {
    caseSensitive: searchCaseSensitive,
    wholeWord: searchWholeWord,
    useRegex: searchUseRegex,
    scope: searchScope,
    recentQueries: searchHistory,
  };

  useEffect(() => {
    let cancelled = false;
    const maybePromise = engineClient.prefsGet?.(EPUB_SEARCH_PREFS_KEY);
    if (!maybePromise || typeof maybePromise.then !== 'function') return undefined;
    void maybePromise
      .then((raw) => {
        if (cancelled || !raw || typeof raw !== 'object' || Array.isArray(raw)) return;
        const obj = raw as Record<string, unknown>;
        if (!dirtyPrefsRef.current.caseSensitive && typeof obj.caseSensitive === 'boolean') {
          setSearchCaseSensitive(obj.caseSensitive);
        }
        if (!dirtyPrefsRef.current.wholeWord && typeof obj.wholeWord === 'boolean') {
          setSearchWholeWord(obj.wholeWord);
        }
        if (!dirtyPrefsRef.current.useRegex && typeof obj.useRegex === 'boolean') {
          setSearchUseRegex(obj.useRegex);
        }
        if (
          !dirtyPrefsRef.current.scope &&
          (obj.scope === 'book' || obj.scope === 'chapter')
        ) {
          setSearchScope(obj.scope);
        }
        if (!dirtyPrefsRef.current.history && Array.isArray(obj.recentQueries)) {
          const clean = obj.recentQueries
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .slice(0, MAX_SEARCH_HISTORY);
          setSearchHistory(clean);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const persistSearchPrefs = useCallback(
    (patch: Partial<PersistedEpubSearchPrefs>) => {
      const next: PersistedEpubSearchPrefs = {
        ...prefsRef.current,
        ...patch,
      };
      if (patch.caseSensitive !== undefined) dirtyPrefsRef.current.caseSensitive = true;
      if (patch.wholeWord !== undefined) dirtyPrefsRef.current.wholeWord = true;
      if (patch.useRegex !== undefined) dirtyPrefsRef.current.useRegex = true;
      if (patch.scope !== undefined) dirtyPrefsRef.current.scope = true;
      if (patch.recentQueries !== undefined) dirtyPrefsRef.current.history = true;
      prefsRef.current = next;
      const maybeSet = engineClient.prefsSet?.(EPUB_SEARCH_PREFS_KEY, next);
      if (maybeSet && typeof maybeSet.catch === 'function') {
        void maybeSet.catch(() => {});
      }
    },
    [],
  );

  const recordSearchQuery = useCallback(
    (rawQuery: string) => {
      const q = rawQuery.trim();
      if (!q) return;
      const prev = prefsRef.current.recentQueries;
      if (prev[0] === q) return;
      const nextHistory = [q, ...prev.filter((item) => item !== q)].slice(0, MAX_SEARCH_HISTORY);
      dirtyPrefsRef.current.history = true;
      setSearchHistory(nextHistory);
      persistSearchPrefs({ recentQueries: nextHistory });
    },
    [persistSearchPrefs],
  );

  return {
    searchInputRef,
    searchReqIdRef,
    pendingSearchTargetRef,
    searchFootnoteKeyRef,
    searchOpen,
    setSearchOpen,
    searchQuery,
    setSearchQuery,
    searchCaseSensitive,
    setSearchCaseSensitive,
    searchWholeWord,
    setSearchWholeWord,
    searchUseRegex,
    setSearchUseRegex,
    searchRegexInvalid,
    setSearchRegexInvalid,
    searchMaxHits,
    setSearchMaxHits,
    searchScope,
    setSearchScope,
    searchHistory,
    searching,
    setSearching,
    searchProgress,
    setSearchProgress,
    searchHits,
    setSearchHits,
    searchTruncated,
    setSearchTruncated,
    searchTotalHits,
    setSearchTotalHits,
    activeSearchHitIndex,
    setActiveSearchHitIndex,
    persistSearchPrefs,
    recordSearchQuery,
  };
}

export type EpubSearchState = ReturnType<typeof useEpubSearchState>;

interface EpubSearchSyncOptions {
  progress: import('../../utils/readingProgress').ReadingProgress;
  tab: DocOpenResponse;
  search: EpubSearchState;
  spineIndex: number;
  chapter: EpubChapterContent | null;
  processedHtml: string;
  /** Publisher stylesheet of `chapter` (empty in clean mode), for notes shown in pop-ups. */
  processedCss: string;
  stageRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLElement | null>;
  stageWidth: number;
  totalPages: number;
  writingMode: EpubWritingMode;
  footnoteDisplay: EpubFootnoteDisplay;
  focusElementInStage: (
    el: HTMLElement,
    totalPageCount: number,
    pageStride: number,
    preserveStableAnchor?: boolean,
    charOffset?: number | null,
    rangeOverride?: Range | null,
  ) => void;
  openFootnote: (data: EpubFootnoteData, reference: HTMLElement | null) => void;
  loadChapter: (
    targetSpine: number,
    targetBlock?: number,
    targetFragment?: string | null,
    targetPageEdge?: 'start' | 'end' | null,
    targetCharOffset?: number,
  ) => Promise<EpubChapterContent | null>;
  navigateWithHistory?: (
    targetSpine: number,
    targetBlock?: number,
    targetFragment?: string | null,
    targetCharOffset?: number,
    action?: number,
  ) => void;
  pushNavLocation?: () => void;
  /** Changes when a book frame of the stage becomes ready (see EpubViewer). */
  frameEpoch: number;
  /** Total spine items, for progressive chunked search (EPUB-07). */
  spineCount: number;
  /** Stable view ID for CAP-01 `FindCapability` registration. */
  viewId?: string | null;
  /** Optional `FindCapability` handlers exposed for shell entry points. */
  capability?: FindCapability | null;
}

/** Runs searches in the core (debounced, cancellable) and highlights hits in the chapter. */
export function useEpubSearchSync({
  progress,
  tab,
  search,
  spineIndex,
  chapter,
  processedHtml,
  processedCss,
  stageRef,
  contentRef,
  stageWidth,
  totalPages,
  writingMode,
  footnoteDisplay,
  focusElementInStage,
  openFootnote,
  loadChapter,
  navigateWithHistory,
  pushNavLocation,
  frameEpoch,
  spineCount,
  viewId,
  capability,
}: EpubSearchSyncOptions) {
  // Read when a note pop-up opens; a style change alone must not re-run the highlighting.
  const noteCssRef = useRef(processedCss);
  noteCssRef.current = processedCss;
  const { session: findSession } = useDocumentFind<EpubSearchHit>({
    docId: tab.doc_id,
    viewId,
    capability,
  });
  const {
    searchReqIdRef,
    pendingSearchTargetRef,
    searchFootnoteKeyRef,
    searchOpen,
    searchQuery,
    searchCaseSensitive,
    searchWholeWord,
    searchUseRegex,
    searchRegexInvalid,
    searchMaxHits,
    setSearchMaxHits,
    setSearchQuery,
    searchScope,
    setSearching,
    setSearchProgress,
    searchHits,
    setSearchHits,
    setSearchTruncated,
    setSearchTotalHits,
    setSearchRegexInvalid,
    activeSearchHitIndex,
    setActiveSearchHitIndex,
    recordSearchQuery,
  } = search;

  const effectiveSearchSpine = searchScope === 'chapter' ? spineIndex : null;

  // Execute full-book (or chapter-scoped) search via the shared FindSession
  // (debounced + cancellable + stale-response suppressed). Book scope scans
  // progressively in spine chunks (EPUB-07).
  useEffect(() => {
    if (!searchOpen) {
      findSession.cancel();
      return undefined;
    }
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      findSession.reset();
      setSearchHits([]);
      setSearchTruncated(false);
      setSearchTotalHits(0);
      setSearchRegexInvalid(false);
      setActiveSearchHitIndex(0);
      setSearching(false);
      setSearchProgress(null);
      return undefined;
    }

    const action = progress.reserve();
    setSearching(true);
    findSession.run(
      async (ctx) => {
        const CHUNK_CHAPTERS = 16;
        const totalChapters =
          effectiveSearchSpine !== null ? 1 : Math.max(1, spineCount || 1);
        const chunks: Array<{ start: number | null; end: number | null }> =
          effectiveSearchSpine !== null || totalChapters <= CHUNK_CHAPTERS
            ? [{ start: null, end: null }]
            : Array.from(
                { length: Math.ceil(totalChapters / CHUNK_CHAPTERS) },
                (_, i) => ({
                  start: i * CHUNK_CHAPTERS,
                  end: Math.min(totalChapters, (i + 1) * CHUNK_CHAPTERS),
                }),
              );
        let accumulated: EpubSearchHit[] = [];
        let totalHits = 0;
        let engineTruncated = false;
        let scanned = 0;
        let jumpedToFirst = false;
        try {
          for (const chunk of chunks) {
            if (!ctx.isCurrent()) return;
            if (searchReqIdRef.current > 0) {
              void engineClient.requestCancel(searchReqIdRef.current);
            }
            const reqId = nextEngineRequestId();
            searchReqIdRef.current = reqId;
            ctx.onCancel(() => {
              if (searchReqIdRef.current === reqId) {
                searchReqIdRef.current = 0;
              }
              void engineClient.requestCancel(reqId);
            });
            // Keep counting past the cap: request at least 1 hit so the
            // chunk total stays exact, keep only what fits.
            const remaining = Math.max(1, searchMaxHits - accumulated.length);
            const res = await engineClient.epubSearch(
              tab.doc_id,
              trimmed,
              searchCaseSensitive,
              remaining,
              reqId,
              searchWholeWord,
              effectiveSearchSpine,
              searchUseRegex,
              chunk.start,
              chunk.end,
            );
            if (!ctx.isCurrent() || res.cancelled) return;
            if (res.regex_invalid) {
              ctx.finish();
              setSearchRegexInvalid(true);
              setSearchHits([]);
              setSearchTruncated(false);
              setSearchTotalHits(0);
              setActiveSearchHitIndex(0);
              return;
            }
            setSearchRegexInvalid(false);
            totalHits += res.total_hits ?? res.hits.length;
            scanned += res.scanned_chapters;
            engineTruncated = engineTruncated || res.truncated;
            const added =
              chunks.length > 1
                ? res.hits.slice(0, Math.max(0, searchMaxHits - accumulated.length))
                : res.hits;
            accumulated = accumulated.concat(added);
            const truncatedNow = engineTruncated || totalHits > accumulated.length;
            ctx.appendHits(added, { truncated: truncatedNow, totalHits });
            setSearchHits(accumulated);
            setSearchTotalHits(totalHits);
            setSearchTruncated(truncatedNow);
            if (chunks.length > 1) {
              const prog = { scanned: Math.min(scanned, totalChapters), total: totalChapters };
              ctx.setProgress(prog);
              setSearchProgress(prog);
            }
            if (!jumpedToFirst && accumulated.length > 0) {
              jumpedToFirst = true;
              findSession.select(0, false);
              setActiveSearchHitIndex(0);
              if (progress.current() < action) {
                const first = accumulated[0];
                pendingSearchTargetRef.current = {
                  spineIndex: first.spine_index,
                  blockIndex: first.block_index,
                  occurrenceInBlock: first.occurrence_in_block,
                };
                if (first.spine_index !== spineIndex) {
                  if (navigateWithHistory) {
                    navigateWithHistory(first.spine_index, first.block_index, null, first.char_offset, action);
                  } else {
                    void loadChapter(
                      first.spine_index,
                      first.block_index,
                      null,
                      'start',
                      first.char_offset,
                    );
                  }
                } else {
                  progress.accept(action);
                }
              }
            }
          }
          if (ctx.isCurrent()) {
            const truncatedFinal = engineTruncated || totalHits > accumulated.length;
            ctx.finish({ truncated: truncatedFinal, totalHits });
            setActiveSearchHitIndex((prev) =>
              accumulated.length === 0 ? 0 : Math.min(prev, accumulated.length - 1),
            );
            recordSearchQuery(trimmed);
          }
        } catch {
          // Search failures keep the previous results; cancellation is silent.
          if (ctx.isCurrent()) ctx.finish({ error: true });
        } finally {
          if (!ctx.signal.aborted) {
            setSearching(false);
            setSearchProgress(null);
          }
        }
      },
      { debounceMs: 180 },
    );

    return () => {
      findSession.cancel();
      if (searchReqIdRef.current > 0) {
        void engineClient.requestCancel(searchReqIdRef.current);
        searchReqIdRef.current = 0;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    findSession,
    tab.doc_id,
    searchOpen,
    searchQuery,
    searchCaseSensitive,
    searchWholeWord,
    searchUseRegex,
    searchMaxHits,
    effectiveSearchSpine,
    spineCount,
  ]);

  // Apply live search highlights inside active chapter (CSS.highlights preferred) & focus active hit
  useEffect(() => {
    const article = contentRef.current;
    const stage = stageRef.current;
    if (!article || !chapter) return;

    clearEpubSearchHighlights(article);
    if (!searchOpen || !searchQuery.trim() || searchRegexInvalid) {
      searchFootnoteKeyRef.current = null;
      return;
    }

    const activeHit = searchHits[activeSearchHitIndex];
    const activeHitForChapter =
      activeHit && activeHit.spine_index === chapter.spine_index
        ? {
            blockIndex: activeHit.block_index,
            occurrenceInBlock: activeHit.occurrence_in_block,
          }
        : null;

    const result = applyEpubSearchHighlights(
      article,
      searchQuery,
      searchCaseSensitive,
      searchWholeWord,
      searchUseRegex,
      activeHitForChapter,
    );
    if (result.matchCount === 0 && !activeHitForChapter) {
      return () => clearEpubSearchHighlights(article);
    }
    // Active hit beyond the highlight cap, spanning blocks, or in image
    // alt text (DOM-mark fallback): land on its block + char offset
    // instead of silently staying put (EPUB-07, >500-hit accuracy).
    if (activeHitForChapter && activeHit && !result.activeFound) {
      const blockEl = article.querySelector<HTMLElement>(
        `[data-ov-block="${activeHit.block_index}"]`,
      );
      if (stage && blockEl) {
        const innerW = Math.max(240, stage.clientWidth || stageWidth);
        const pageStride =
          writingMode === 'horizontal' ? innerW + COLUMN_GAP : Math.max(200, innerW);
        focusElementInStage(blockEl, totalPages, pageStride, false, activeHit.char_offset);
      }
      pendingSearchTargetRef.current = null;
      return () => clearEpubSearchHighlights(article);
    }
    if (result.matchCount === 0) return () => clearEpubSearchHighlights(article);

    const activeEl = result.activeElement;
    const innerW = stage ? Math.max(240, stage.clientWidth || stageWidth) : 0;
    const pageStride = writingMode === 'horizontal' ? innerW + COLUMN_GAP : Math.max(200, innerW);
    // A hit inside a footnote that pop-up mode hides: show its reference and the note itself.
    const hiddenNote =
      footnoteDisplay === 'popup' && activeEl ? findPopupFootnoteContainer(activeEl) : null;
    if (hiddenNote) {
      const reference = findNoteReference(article, hiddenNote);
      if (stage && reference) {
        focusElementInStage(reference, totalPages, pageStride);
      }
      const key = `${chapter.spine_index}\u0000${searchQuery}\u0000${activeSearchHitIndex}`;
      if (searchFootnoteKeyRef.current !== key) {
        searchFootnoteKeyRef.current = key;
        let popupHtml = hiddenNote.innerHTML;
        if (result.mode === 'css-highlight') {
          const clone = hiddenNote.cloneNode(true) as HTMLElement;
          const cloneMarks = applyEpubSearchMarks(
            clone,
            searchQuery,
            searchCaseSensitive,
            searchWholeWord,
            searchUseRegex,
          );
          for (const cm of cloneMarks) {
            cm.classList.add('ov-epub-hit-active');
          }
          popupHtml = clone.innerHTML;
        }
        openFootnote(
          {
            label: reference?.textContent?.trim() ?? '',
            html: popupHtml,
            targetSpine: chapter.spine_index,
            targetFragment: hiddenNote.id || null,
            mode: 'footnote',
            trigger: 'search',
            anchorRect: reference ? rectOfElement(reference) : null,
            targetHidden: true,
            root: chapter.root,
            css: noteCssRef.current,
          },
          null,
        );
      }
    } else if (stage && (activeEl || result.activeRange)) {
      focusElementInStage(
        activeEl ?? article,
        totalPages,
        pageStride,
        false,
        undefined,
        result.activeRange,
      );
    }
    pendingSearchTargetRef.current = null;
    return () => {
      clearEpubSearchHighlights(article);
    };
  }, [
    processedHtml,
    chapter,
    searchOpen,
    searchQuery,
    searchCaseSensitive,
    searchWholeWord,
    searchUseRegex,
    searchRegexInvalid,
    searchHits,
    activeSearchHitIndex,
    totalPages,
    stageWidth,
    writingMode,
    focusElementInStage,
    footnoteDisplay,
    openFootnote,
    contentRef,
    stageRef,
    searchFootnoteKeyRef,
    pendingSearchTargetRef,
    frameEpoch,
  ]);

  const jumpToSearchHit = (nextIndex: number) => {
    if (searchHits.length === 0) return;
    const wrapped = ((nextIndex % searchHits.length) + searchHits.length) % searchHits.length;
    setActiveSearchHitIndex(wrapped);
    const hit = searchHits[wrapped];
    pendingSearchTargetRef.current = {
      spineIndex: hit.spine_index,
      blockIndex: hit.block_index,
      occurrenceInBlock: hit.occurrence_in_block,
    };
    if (hit.spine_index !== spineIndex) {
      if (navigateWithHistory) {
        navigateWithHistory(hit.spine_index, hit.block_index, null, hit.char_offset);
      } else {
        void loadChapter(hit.spine_index, hit.block_index, null, 'start', hit.char_offset);
      }
    } else {
      progress.accept();
      pushNavLocation?.();
    }
  };

  const handleLoadMoreSearch = () => {
    setSearchMaxHits((prev) => (prev < 1000 ? 1000 : 5000));
  };

  const resetSearchCapAndQuery = (nextQ: string) => {
    setSearchMaxHits(200);
    setSearchQuery(nextQ);
  };

  return { jumpToSearchHit, handleLoadMoreSearch, resetSearchCapAndQuery };
}
