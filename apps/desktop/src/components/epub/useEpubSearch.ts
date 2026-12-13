import { useEffect, useRef, useState, type RefObject } from 'react';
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
import { applyEpubSearchMarks, unwrapEpubSearchMarks } from './epubSearchHighlight';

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
  const [searching, setSearching] = useState<boolean>(false);
  const [searchHits, setSearchHits] = useState<EpubSearchHit[]>([]);
  const [searchTruncated, setSearchTruncated] = useState<boolean>(false);
  const [activeSearchHitIndex, setActiveSearchHitIndex] = useState<number>(0);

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
    searching,
    setSearching,
    searchHits,
    setSearchHits,
    searchTruncated,
    setSearchTruncated,
    activeSearchHitIndex,
    setActiveSearchHitIndex,
  };
}

export type EpubSearchState = ReturnType<typeof useEpubSearchState>;

interface EpubSearchSyncOptions {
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
  ) => void;
  pushNavLocation?: () => void;
  /** Changes when a book frame of the stage becomes ready (see EpubViewer). */
  frameEpoch: number;
}

/** Runs searches in the core (debounced, cancellable) and highlights hits in the chapter. */
export function useEpubSearchSync({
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
}: EpubSearchSyncOptions) {
  // Read when a note pop-up opens; a style change alone must not re-run the highlighting.
  const noteCssRef = useRef(processedCss);
  noteCssRef.current = processedCss;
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
    searchHits,
    setSearchHits,
    setSearchTruncated,
    setSearchRegexInvalid,
    activeSearchHitIndex,
    setActiveSearchHitIndex,
  } = search;

  useEffect(() => {
    return () => {
      if (searchReqIdRef.current > 0) {
        void engineClient.requestCancel(searchReqIdRef.current);
      }
    };
  }, [searchReqIdRef]);

  const effectiveSearchSpine = searchScope === 'chapter' ? spineIndex : null;

  // Execute full-book (or chapter-scoped) search via Rust engine (debounced + cancellable)
  useEffect(() => {
    if (!searchOpen) return;
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setSearchHits([]);
      setSearchTruncated(false);
      setSearchRegexInvalid(false);
      setActiveSearchHitIndex(0);
      setSearching(false);
      return;
    }

    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      if (searchReqIdRef.current > 0) {
        void engineClient.requestCancel(searchReqIdRef.current);
      }
      const reqId = nextEngineRequestId();
      searchReqIdRef.current = reqId;
      const callPromise = searchUseRegex
        ? engineClient.epubSearch(
            tab.doc_id,
            trimmed,
            searchCaseSensitive,
            searchMaxHits,
            reqId,
            searchWholeWord,
            effectiveSearchSpine,
            true,
          )
        : engineClient.epubSearch(
            tab.doc_id,
            trimmed,
            searchCaseSensitive,
            searchMaxHits,
            reqId,
            searchWholeWord,
            effectiveSearchSpine,
          );
      void callPromise
        .then((res) => {
          if (cancelled || res.cancelled) return;
          setSearchRegexInvalid(Boolean(res.regex_invalid));
          setSearchHits(res.hits);
          setSearchTruncated(res.truncated);
          setActiveSearchHitIndex(0);
          if (res.hits.length > 0) {
            const first = res.hits[0];
            pendingSearchTargetRef.current = {
              spineIndex: first.spine_index,
              blockIndex: first.block_index,
              occurrenceInBlock: first.occurrence_in_block,
            };
            if (first.spine_index !== spineIndex) {
              if (navigateWithHistory) {
                navigateWithHistory(first.spine_index, first.block_index, null, first.char_offset);
              } else {
                void loadChapter(
                  first.spine_index,
                  first.block_index,
                  null,
                  'start',
                  first.char_offset,
                );
              }
            }
          }
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    tab.doc_id,
    searchOpen,
    searchQuery,
    searchCaseSensitive,
    searchWholeWord,
    searchUseRegex,
    searchMaxHits,
    effectiveSearchSpine,
  ]);

  // Apply live search highlights inside active chapter & jump to active hit mark
  useEffect(() => {
    const article = contentRef.current;
    const stage = stageRef.current;
    if (!article || !chapter) return;

    unwrapEpubSearchMarks(article);
    if (!searchOpen || !searchQuery.trim() || searchRegexInvalid) {
      searchFootnoteKeyRef.current = null;
      return;
    }

    const marks = applyEpubSearchMarks(
      article,
      searchQuery,
      searchCaseSensitive,
      searchWholeWord,
      searchUseRegex,
    );
    if (marks.length === 0) return;

    const activeHit = searchHits[activeSearchHitIndex];
    let targetMarks: HTMLElement[] = [];
    if (activeHit && activeHit.spine_index === chapter.spine_index) {
      const blockEl = article.querySelector<HTMLElement>(
        `[data-ov-block="${activeHit.block_index}"]`,
      );
      if (blockEl) {
        const occMarks = Array.from(
          blockEl.querySelectorAll<HTMLElement>(
            `mark.ov-epub-hit[data-ov-hit-occ="${activeHit.occurrence_in_block}"]`,
          ),
        );
        if (occMarks.length > 0) {
          targetMarks = occMarks;
        } else {
          const fallback = blockEl.querySelector<HTMLElement>('mark.ov-epub-hit');
          if (fallback) targetMarks = [fallback];
        }
      }
    }
    if (targetMarks.length === 0) {
      targetMarks = [marks[0]];
    }

    for (const tm of targetMarks) {
      tm.classList.add('ov-epub-hit-active');
    }
    const firstMark = targetMarks[0];
    const innerW = stage ? Math.max(240, stage.clientWidth || stageWidth) : 0;
    const pageStride = writingMode === 'horizontal' ? innerW + COLUMN_GAP : Math.max(200, innerW);
    // A hit inside a footnote that pop-up mode hides: show its reference and the note itself.
    const hiddenNote =
      footnoteDisplay === 'popup' && firstMark ? findPopupFootnoteContainer(firstMark) : null;
    if (hiddenNote) {
      const reference = findNoteReference(article, hiddenNote);
      if (stage && reference) {
        focusElementInStage(reference, totalPages, pageStride);
      }
      const key = `${chapter.spine_index}\u0000${searchQuery}\u0000${activeSearchHitIndex}`;
      if (searchFootnoteKeyRef.current !== key) {
        searchFootnoteKeyRef.current = key;
        openFootnote(
          {
            label: reference?.textContent?.trim() ?? '',
            html: hiddenNote.innerHTML,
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
    } else if (stage && firstMark) {
      focusElementInStage(firstMark, totalPages, pageStride);
    }
    pendingSearchTargetRef.current = null;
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
