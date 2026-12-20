import { useCallback, useEffect, useRef } from 'react';
import { useAppStore } from '../../store/appStore';
import {
  EPUB_TYPOGRAPHY_VERSION,
  type AnchorCoordinate,
  type EpubBookInfo,
  type EpubChapterContent,
  type EpubNavLocation,
  type EpubTabViewState,
} from '../../types/engine';
import { registerViewerFlusher } from '../../utils/viewerFlush';
import { formatStandardEpubCfi } from './epubPagination';
import type { EpubPositionState } from './useEpubPositionState';
import type { EpubViewState } from './useEpubViewState';

interface EpubPersistenceOptions {
  docId: number;
  view: EpubViewState;
  pos: EpubPositionState;
  book: EpubBookInfo | null;
  chapter: EpubChapterContent | null;
  navBackStack?: EpubNavLocation[];
  navForwardStack?: EpubNavLocation[];
}

/** Saves the reading position and settings: debounced while reading, and when the tab closes. */
export function useEpubPersistence({
  docId,
  view,
  pos,
  book,
  chapter,
  navBackStack = [],
  navForwardStack = [],
}: EpubPersistenceOptions) {
  const {
    layout,
    writingMode,
    verticalStepMode,
    fontSize,
    lineHeight,
    marginLevel,
    marginPx,
    letterSpacing,
    wordSpacing,
    paragraphIndent,
    fontFamily,
    styleMode,
    textAlign,
    hyphens,
    orphanTighten,
    measureWidth,
    paragraphSpacing,
    fontWeight,
    codeLineNumbers,
    footnoteDisplay,
    showRuby,
    splitOpen,
    splitSpineIndex,
    tocOpen,
    fxlZoom,
    fxlSpreadEnabled,
    continuousChapters,
    writingModeSourceRef,
  } = view;
  const { spineIndex, blockIndex, charOffset, pageIndex, contentRef } = pos;

  const latest = {
    spineIndex,
    blockIndex,
    charOffset,
    spineIdref: book?.spine[spineIndex]?.id ?? null,
    layout,
    writingMode,
    verticalStepMode,
    fontSize,
    lineHeight,
    marginLevel,
    marginPx,
    letterSpacing,
    wordSpacing,
    paragraphIndent,
    fontFamily,
    styleMode,
    textAlign,
    hyphens,
    orphanTighten,
    measureWidth,
    paragraphSpacing,
    fontWeight,
    codeLineNumbers,
    footnoteDisplay,
    showRuby,
    splitSpineIndex: splitOpen ? splitSpineIndex : null,
    tocOpen,
    pageIndex,
    fxlZoom,
    fxlSpreadEnabled,
    continuousChapters,
    navBackStack,
    navForwardStack,
    ready: book !== null && chapter !== null,
  };
  const latestRef = useRef(latest);
  latestRef.current = latest;

  const persistEpubState = useCallback(async () => {
    const s = latestRef.current;
    if (!s.ready) return;
    const store = useAppStore.getState();
    const viewSnapshot: EpubTabViewState = {
      spineIndex: s.spineIndex,
      blockIndex: s.blockIndex,
      charOffset: s.charOffset,
      layout: s.layout,
      writingMode: s.writingMode,
      ...(writingModeSourceRef.current.source
        ? { writingModeSource: writingModeSourceRef.current.source }
        : {}),
      verticalStepMode: s.verticalStepMode,
      fontSize: s.fontSize,
      lineHeight: s.lineHeight,
      marginLevel: s.marginLevel,
      marginPx: s.marginPx,
      letterSpacing: s.letterSpacing,
      wordSpacing: s.wordSpacing,
      paragraphIndent: s.paragraphIndent,
      fontFamily: s.fontFamily,
      styleMode: s.styleMode,
      textAlign: s.textAlign,
      hyphens: s.hyphens,
      orphanTighten: s.orphanTighten,
      measureWidth: s.measureWidth,
      paragraphSpacing: s.paragraphSpacing,
      fontWeight: s.fontWeight,
      codeLineNumbers: s.codeLineNumbers,
      footnoteDisplay: s.footnoteDisplay,
      showRuby: s.showRuby,
      typographyVersion: EPUB_TYPOGRAPHY_VERSION,
      splitSpineIndex: s.splitSpineIndex,
      tocOpen: s.tocOpen,
      pageIndex: s.pageIndex,
      fxlZoom: s.fxlZoom,
      fxlSpreadEnabled: s.fxlSpreadEnabled,
      continuousChapters: s.continuousChapters,
      ...(s.navBackStack.length > 0 ? { navBackStack: s.navBackStack } : {}),
      ...(s.navForwardStack.length > 0 ? { navForwardStack: s.navForwardStack } : {}),
    };
    store.setViewerState(docId, viewSnapshot as unknown as Record<string, unknown>);
    const anchor: AnchorCoordinate = {
      kind: 'epub_cfi',
      spine_index: s.spineIndex,
      cfi: formatStandardEpubCfi(
        s.spineIndex,
        s.spineIdref,
        contentRef.current,
        s.blockIndex,
        s.charOffset,
      ),
    };
    store.updateTabAnchor(docId, anchor);
    store.updateTabViewState(
      docId,
      viewSnapshot as unknown as Record<string, unknown>,
      s.fontSize / 16,
    );
    await view.progress.save(view.progress.current(), {
      anchor, zoom: s.fontSize / 16, state: viewSnapshot as unknown as Record<string, unknown>,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docId, view.progress]);

  // Register flusher & persist reading state and CFI on unmount
  useEffect(() => {
    const unregister = registerViewerFlusher(docId, persistEpubState);
    return () => {
      unregister();
      void persistEpubState().catch(() => {});
    };
  }, [docId, persistEpubState]);

  // Debounced CFI & full view state save
  useEffect(() => {
    if (!book || !chapter) return;
    const timer = window.setTimeout(() => {
      void persistEpubState().catch(() => {});
    }, 600);
    return () => window.clearTimeout(timer);
  }, [
    docId,
    book,
    chapter,
    spineIndex,
    blockIndex,
    charOffset,
    layout,
    writingMode,
    verticalStepMode,
    fontSize,
    lineHeight,
    marginLevel,
    marginPx,
    letterSpacing,
    wordSpacing,
    paragraphIndent,
    fontFamily,
    styleMode,
    textAlign,
    hyphens,
    orphanTighten,
    measureWidth,
    paragraphSpacing,
    fontWeight,
    codeLineNumbers,
    footnoteDisplay,
    showRuby,
    splitOpen,
    splitSpineIndex,
    tocOpen,
    pageIndex,
    fxlZoom,
    fxlSpreadEnabled,
    continuousChapters,
    navBackStack,
    navForwardStack,
    persistEpubState,
  ]);
}
