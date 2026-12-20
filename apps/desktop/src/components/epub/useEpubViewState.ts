import { useEffect, useRef, useState } from 'react';
import { engineClient } from '../../services/engineClient';
import { getViewerState } from '../../store/appStore';
import { useReadingProgress } from '../../utils/readingProgress';
import type {
  AnchorCoordinate,
  DocOpenResponse,
  EpubFontFamily,
  EpubFontWeight,
  EpubFootnoteDisplay,
  EpubLayoutMode,
  EpubMeasureWidth,
  EpubParagraphIndent,
  EpubParagraphSpacing,
  EpubStyleMode,
  EpubTabViewState,
  EpubTextAlign,
  EpubTextDirection,
  EpubVerticalDirection,
  EpubVerticalStepMode,
  EpubWritingMode,
  EpubWritingModeSource,
} from '../../types/engine';
import {
  clampLineHeight,
  clampMarginPx,
  DEFAULT_EPUB_FONT_SIZE,
  marginLevelForPx,
  parsePersistedEpubState,
} from './epubPagination';

const FXL_ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5];
const EPUB_TYPOGRAPHY_DEFAULTS_KEY = 'epub_typography_defaults';

/**
 * Reader settings of one open book: layout, writing mode, typography, panels and the saved
 * state they start from. State only; persistence lives in `useEpubPersistence`.
 */
export function useEpubViewState(tab: DocOpenResponse) {
  const progress = useReadingProgress(tab.doc_id);
  const initialMetaRef = useRef<{
    docId: number;
    anchor: AnchorCoordinate | null;
    viewState: Record<string, unknown> | null;
  }>({
    docId: tab.doc_id,
    anchor: tab.last_anchor,
    viewState: tab.view_state ?? null,
  });
  if (initialMetaRef.current.docId !== tab.doc_id) {
    initialMetaRef.current = {
      docId: tab.doc_id,
      anchor: tab.last_anchor,
      viewState: tab.view_state ?? null,
    };
  }

  const savedView =
    getViewerState<EpubTabViewState>(tab.doc_id) ?? parsePersistedEpubState(tab.view_state);
  const initialAnchorSpine =
    tab.last_anchor?.kind === 'epub_cfi' ? tab.last_anchor.spine_index : 0;

  const [layout, setLayout] = useState<EpubLayoutMode>(savedView?.layout ?? 'scroll');
  const [writingMode, setWritingMode] = useState<EpubWritingMode>(
    savedView?.writingMode ?? 'horizontal',
  );
  const [verticalStepMode, setVerticalStepMode] = useState<EpubVerticalStepMode>(
    savedView?.verticalStepMode ?? 'page',
  );
  const [fontSize, setFontSize] = useState<number>(savedView?.fontSize ?? DEFAULT_EPUB_FONT_SIZE);
  const fontSizeRef = useRef<number>(fontSize);
  fontSizeRef.current = fontSize;
  const [lineHeight, setLineHeight] = useState<number>(
    clampLineHeight(savedView?.lineHeight ?? 1.75),
  );
  const [marginPx, setMarginPx] = useState<number>(clampMarginPx(savedView?.marginPx ?? 40));
  const [letterSpacing, setLetterSpacing] = useState<number>(savedView?.letterSpacing ?? 0);
  const [wordSpacing, setWordSpacing] = useState<number>(savedView?.wordSpacing ?? 0);
  const [paragraphIndent, setParagraphIndent] = useState<EpubParagraphIndent>(
    savedView?.paragraphIndent ?? 'publisher',
  );
  const [fontFamily, setFontFamily] = useState<EpubFontFamily>(
    savedView?.fontFamily ?? 'publisher',
  );
  const [styleMode, setStyleMode] = useState<EpubStyleMode>(savedView?.styleMode ?? 'publisher');
  const [textAlign, setTextAlign] = useState<EpubTextAlign>(savedView?.textAlign ?? 'auto');
  const [hyphens, setHyphens] = useState<boolean>(savedView?.hyphens ?? false);
  const [orphanTighten, setOrphanTighten] = useState<boolean>(savedView?.orphanTighten ?? true);
  const [measureWidth, setMeasureWidth] = useState<EpubMeasureWidth>(
    savedView?.measureWidth ?? 'normal',
  );
  const [paragraphSpacing, setParagraphSpacing] = useState<EpubParagraphSpacing>(
    savedView?.paragraphSpacing ?? 'normal',
  );
  const [fontWeight, setFontWeight] = useState<EpubFontWeight>(savedView?.fontWeight ?? 'normal');
  const [codeLineNumbers, setCodeLineNumbers] = useState<boolean>(
    savedView?.codeLineNumbers ?? false,
  );
  const [footnoteDisplay, setFootnoteDisplay] = useState<EpubFootnoteDisplay>(
    savedView?.footnoteDisplay ?? 'popup',
  );
  const [showRuby, setShowRuby] = useState<boolean>(savedView?.showRuby ?? true);
  const [splitOpen, setSplitOpen] = useState<boolean>(
    savedView?.splitSpineIndex !== null && savedView?.splitSpineIndex !== undefined,
  );
  const [splitSpineIndex, setSplitSpineIndex] = useState<number>(
    savedView?.splitSpineIndex ?? initialAnchorSpine,
  );
  const [splitFragment, setSplitFragment] = useState<string | null>(null);
  const [tocOpen, setTocOpen] = useState<boolean>(savedView?.tocOpen ?? false);
  const [fxlZoom, setFxlZoom] = useState<'fit' | number>(savedView?.fxlZoom ?? 'fit');
  const fxlZoomRef = useRef<'fit' | number>(fxlZoom);
  fxlZoomRef.current = fxlZoom;
  const [fxlSpreadEnabled, setFxlSpreadEnabled] = useState<boolean>(
    savedView?.fxlSpreadEnabled ?? false,
  );
  const [continuousChapters, setContinuousChapters] = useState<boolean>(
    savedView?.continuousChapters ?? false,
  );
  const [defaultsSaved, setDefaultsSaved] = useState<boolean>(false);
  const savedFeedbackTimerRef = useRef<number | null>(null);
  const initialHasSavedViewRef = useRef<boolean>(Boolean(savedView));
  const userTouchedTypographyRef = useRef<boolean>(false);

  const markUserTouched = () => {
    progress.accept();
    userTouchedTypographyRef.current = true;
    setDefaultsSaved(false);
  };

  useEffect(() => {
    return () => {
      if (savedFeedbackTimerRef.current !== null) {
        window.clearTimeout(savedFeedbackTimerRef.current);
      }
    };
  }, []);

  // Only hydrate global typography defaults when opening a fresh book without per-book saved state.
  useEffect(() => {
    if (initialHasSavedViewRef.current) return undefined;
    let cancelled = false;
    const maybePromise = engineClient.prefsGet?.(EPUB_TYPOGRAPHY_DEFAULTS_KEY);
    if (!maybePromise || typeof maybePromise.then !== 'function') return undefined;
    void maybePromise
      .then((raw) => {
        if (cancelled || userTouchedTypographyRef.current || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
          return;
        }
        const def = parsePersistedEpubState(raw as Record<string, unknown>);
        if (!def) return;
        setLayout(def.layout);
        setFontSize(def.fontSize);
        setLineHeight(def.lineHeight);
        setMarginPx(def.marginPx ?? 40);
        setLetterSpacing(def.letterSpacing ?? 0);
        setWordSpacing(def.wordSpacing ?? 0);
        setParagraphIndent(def.paragraphIndent ?? 'publisher');
        setFontFamily(def.fontFamily);
        if (def.styleMode) setStyleMode(def.styleMode);
        if (def.textAlign) setTextAlign(def.textAlign);
        if (def.hyphens !== undefined) setHyphens(def.hyphens);
        if (def.orphanTighten !== undefined) setOrphanTighten(def.orphanTighten);
        if (def.measureWidth) setMeasureWidth(def.measureWidth);
        if (def.paragraphSpacing) setParagraphSpacing(def.paragraphSpacing);
        if (def.fontWeight) setFontWeight(def.fontWeight);
        if (def.codeLineNumbers !== undefined) setCodeLineNumbers(def.codeLineNumbers);
        if (def.footnoteDisplay) setFootnoteDisplay(def.footnoteDisplay);
        if (def.showRuby !== undefined) setShowRuby(def.showRuby);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const writingModeSourceRef = useRef<{ docId: number; source?: EpubWritingModeSource }>({
    docId: tab.doc_id,
    source: savedView?.writingModeSource,
  });
  if (writingModeSourceRef.current.docId !== tab.doc_id) {
    writingModeSourceRef.current = { docId: tab.doc_id, source: savedView?.writingModeSource };
  }
  // Inline direction of the book text for horizontal layouts (right-to-left scripts).
  const [textDirection, setTextDirection] = useState<EpubTextDirection>('ltr');
  // Block progression for vertical layouts: `'rl'` (CJK default) or `'lr'`.
  const [verticalDirection, setVerticalDirection] = useState<EpubVerticalDirection>('rl');

  const padPx = marginPx;
  const marginLevel = marginLevelForPx(marginPx);

  function computeNextFxlZoom(prev: 'fit' | number, deltaDir: number): number {
    if (prev === 'fit') {
      return deltaDir > 0 ? 1.25 : 0.75;
    }
    const curIdx = FXL_ZOOM_STEPS.findIndex((s) => s >= prev);
    const nextIdx =
      curIdx === -1
        ? deltaDir > 0
          ? FXL_ZOOM_STEPS.length - 1
          : 0
        : Math.max(0, Math.min(FXL_ZOOM_STEPS.length - 1, curIdx + deltaDir));
    return FXL_ZOOM_STEPS[nextIdx];
  }

  function stepFxlZoom(deltaDir: number): number {
    const next = computeNextFxlZoom(fxlZoomRef.current, deltaDir);
    if (next !== fxlZoomRef.current) progress.accept();
    fxlZoomRef.current = next;
    setFxlZoom(next);
    return next;
  }

  function applyFxlZoom(next: 'fit' | number): 'fit' | number {
    if (next !== fxlZoomRef.current) progress.accept();
    fxlZoomRef.current = next;
    setFxlZoom(next);
    return next;
  }

  function stepFontSize(delta: number): number {
    const next = Math.min(30, Math.max(12, fontSizeRef.current + delta));
    if (next !== fontSizeRef.current) progress.accept();
    fontSizeRef.current = next;
    setFontSize(next);
    return next;
  }

  function applyFontSize(next: number): number {
    const clamped = Math.min(30, Math.max(12, next));
    if (clamped !== fontSizeRef.current) progress.accept();
    fontSizeRef.current = clamped;
    setFontSize(clamped);
    return clamped;
  }

  function saveTypographyAsDefault(): void {
    const payload = {
      layout,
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
      typographyVersion: 2,
    };
    const maybeSet = engineClient.prefsSet?.(EPUB_TYPOGRAPHY_DEFAULTS_KEY, payload);
    if (maybeSet && typeof maybeSet.catch === 'function') {
      void maybeSet.catch(() => {});
    }
    setDefaultsSaved(true);
    if (savedFeedbackTimerRef.current !== null) {
      window.clearTimeout(savedFeedbackTimerRef.current);
    }
    savedFeedbackTimerRef.current = window.setTimeout(() => {
      setDefaultsSaved(false);
    }, 1800);
  }

  function resetTypographyDefaults(): void {
    markUserTouched();
    setLayout('scroll');
    applyFontSize(DEFAULT_EPUB_FONT_SIZE);
    setLineHeight(1.75);
    setMarginPx(40);
    setLetterSpacing(0);
    setWordSpacing(0);
    setParagraphIndent('publisher');
    setFontFamily('publisher');
    setStyleMode('publisher');
    setTextAlign('auto');
    setHyphens(false);
    setOrphanTighten(true);
    setMeasureWidth('normal');
    setParagraphSpacing('normal');
    setFontWeight('normal');
    setCodeLineNumbers(false);
    setFootnoteDisplay('popup');
    setShowRuby(true);
    applyFxlZoom('fit');
    setFxlSpreadEnabled(false);
  }

  return {
    progress,
    initialMetaRef,
    savedView,
    initialAnchorSpine,
    layout,
    setLayout,
    writingMode,
    setWritingMode,
    verticalStepMode,
    setVerticalStepMode,
    fontSize,
    fontSizeRef,
    setFontSize,
    stepFontSize,
    applyFontSize,
    lineHeight,
    setLineHeight,
    marginLevel,
    marginPx,
    setMarginPx,
    letterSpacing,
    setLetterSpacing,
    wordSpacing,
    setWordSpacing,
    paragraphIndent,
    setParagraphIndent,
    padPx,
    fontFamily,
    setFontFamily,
    styleMode,
    setStyleMode,
    textAlign,
    setTextAlign,
    hyphens,
    setHyphens,
    orphanTighten,
    setOrphanTighten,
    measureWidth,
    setMeasureWidth,
    paragraphSpacing,
    setParagraphSpacing,
    fontWeight,
    setFontWeight,
    codeLineNumbers,
    setCodeLineNumbers,
    footnoteDisplay,
    setFootnoteDisplay,
    showRuby,
    setShowRuby,
    splitOpen,
    setSplitOpen,
    splitSpineIndex,
    setSplitSpineIndex,
    splitFragment,
    setSplitFragment,
    tocOpen,
    setTocOpen,
    fxlZoom,
    fxlZoomRef,
    setFxlZoom,
    applyFxlZoom,
    stepFxlZoom,
    fxlSpreadEnabled,
    setFxlSpreadEnabled,
    continuousChapters,
    setContinuousChapters,
    writingModeSourceRef,
    textDirection,
    setTextDirection,
    verticalDirection,
    setVerticalDirection,
    defaultsSaved,
    markUserTouched,
    saveTypographyAsDefault,
    resetTypographyDefaults,
  };
}

export type EpubViewState = ReturnType<typeof useEpubViewState>;
