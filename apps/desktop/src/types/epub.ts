export type EpubLayoutMode = 'scroll' | 'single' | 'spread';
export type EpubWritingMode = 'horizontal' | 'vertical';
export type EpubVerticalDirection = 'rl' | 'lr';
/** Whether the saved writing mode came from detection or from the reader's own choice. */
export type EpubWritingModeSource = 'auto' | 'user';
export type EpubTextDirection = 'ltr' | 'rtl';
export type EpubVerticalStepMode = 'page' | 'line';
export type EpubBuiltInFontFamily = 'publisher' | 'serif' | 'sans' | 'system_sans' | 'mono';
export type EpubFontFamily = EpubBuiltInFontFamily | `system:${string}`;
export type EpubParagraphSpacing = 'compact' | 'normal' | 'relaxed';
/** First-line indent: publisher's own, forced none, or forced 2em. */
export type EpubParagraphIndent = 'publisher' | 'none' | 'indent';
export type EpubFontWeight = 'normal' | 'medium';
export type EpubStyleMode = 'publisher' | 'clean';
export type EpubTextAlign = 'auto' | 'justify' | 'start';
export type EpubMeasureWidth = 'narrow' | 'normal' | 'wide';
export type EpubSidebarTab = 'toc' | 'bookmarks' | 'search';
/** Whether footnotes the text links to are read in a pop-up (hidden in the flow) or in the text. */
export type EpubFootnoteDisplay = 'popup' | 'inline';

/**
 * Version of the persisted typography semantics. 2: the font family defaults to the book's own
 * (`publisher`) and other defaults respect publisher CSS.
 */
export const EPUB_TYPOGRAPHY_VERSION = 2;

export interface EpubNavLocation {
  spineIndex: number;
  blockIndex: number;
  charOffset: number;
  pageIndex: number;
  fragment: string | null;
}

export interface EpubTabViewState {
  spineIndex: number;
  blockIndex: number;
  charOffset?: number;
  layout: EpubLayoutMode;
  writingMode: EpubWritingMode;
  writingModeSource?: EpubWritingModeSource;
  verticalStepMode?: EpubVerticalStepMode;
  fontSize: number;
  lineHeight: number;
  marginLevel: number;
  /** Continuous page margin in px (EPUB-06); `marginLevel` is the legacy nearest tier. */
  marginPx?: number;
  /** Extra letter spacing in em (0 = publisher's own). */
  letterSpacing?: number;
  /** Extra word spacing in em (0 = publisher's own). */
  wordSpacing?: number;
  paragraphIndent?: EpubParagraphIndent;
  fontFamily: EpubFontFamily;
  styleMode?: EpubStyleMode;
  textAlign?: EpubTextAlign;
  hyphens?: boolean;
  orphanTighten?: boolean;
  measureWidth?: EpubMeasureWidth;
  paragraphSpacing?: EpubParagraphSpacing;
  fontWeight?: EpubFontWeight;
  codeLineNumbers?: boolean;
  footnoteDisplay?: EpubFootnoteDisplay;
  showRuby?: boolean;
  typographyVersion?: number;
  splitSpineIndex?: number | null;
  tocOpen: boolean;
  pageIndex: number;
  fxlZoom?: 'fit' | number;
  fxlSpreadEnabled?: boolean;
  continuousChapters?: boolean;
  navBackStack?: EpubNavLocation[];
  navForwardStack?: EpubNavLocation[];
}

import type { EpubChapterMeta } from '../generated/epub';

export type {
  EpubBookInfo,
  EpubChapterMeta,
  EpubChapterRoot,
  EpubMediaOverlaySegment,
  EpubMediaOverlayTimeline,
  EpubResolvedLocation,
  EpubRootElement,
  EpubSearchHit,
  EpubSearchResponse,
  EpubSpineItem,
  EpubTocItem,
} from '../generated/epub';

/**
 * Frontend chapter reading model combining `epub.read_chapter` IPC metadata with body HTML
 * and publisher CSS fetched over the `omniview-epub://` protocol (ADR-006).
 */
export type EpubChapterContent = EpubChapterMeta & {
  html: string;
  css: string;
};

export interface EpubChapterAnchorItem {
  id: string;
  label: string;
  kind: 'figure' | 'table';
  blockIndex: number;
}
