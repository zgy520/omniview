import type { TFunction } from 'i18next';
import { buildOfficeMediaAssetUrl } from '../../services/engineClient';
import type { OfficeDocumentInfo, OfficeTabViewState } from '../../types/engine';

const REASON_KEYS: Readonly<Record<string, string>> = {
  charts: 'office_viewer.reason_charts',
  comments: 'office_viewer.reason_comments',
  tracked_changes: 'office_viewer.reason_tracked_changes',
  conditional_formatting: 'office_viewer.reason_conditional_formatting',
  pivot_tables: 'office_viewer.reason_pivot_tables',
  text_boxes: 'office_viewer.reason_text_boxes',
  math: 'office_viewer.reason_math',
  smartart: 'office_viewer.reason_smartart',
  ole_objects: 'office_viewer.reason_ole_objects',
  large_media: 'office_viewer.reason_large_media',
  styles_truncated: 'office_viewer.reason_styles_truncated',
};

export function formatOfficeComplexNotice(
  info: Pick<OfficeDocumentInfo, 'complex_element_reasons'>,
  t: TFunction<'common'>,
): string {
  const codes = info.complex_element_reasons ?? [];
  const labels = codes
    .map((code) => REASON_KEYS[code])
    .filter((key): key is string => Boolean(key))
    .map((key) => t(key));
  if (labels.length === 0) {
    return t('office_viewer.complex_notice');
  }
  return t('office_viewer.complex_notice_with_reasons', {
    reasons: labels.join(', '),
  });
}

export function colIndexToLetters(col: number): string {
  let n = col + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function rewriteOfficeMediaHtml(rawHtml: string, docId: number): string {
  return rawHtml.replace(/data-ov-media="([A-Za-z0-9_.-]+)"/g, (_match, mediaId: string) => {
    const url = buildOfficeMediaAssetUrl(docId, mediaId);
    return `src="${url}"`;
  });
}

export function readCssVar(el: HTMLElement | null, name: string, fallback: string): string {
  if (!el || typeof getComputedStyle === 'undefined') return fallback;
  const val = getComputedStyle(el).getPropertyValue(name).trim();
  return val || fallback;
}

export function parsePersistedOfficeState(
  raw: Record<string, unknown> | null | undefined,
): OfficeTabViewState | null {
  if (!raw || typeof raw !== 'object') return null;
  const nonNegInt = (v: unknown, def: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : def;
  const optNonNegInt = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;
  return {
    sheetIndex: nonNegInt(raw.sheetIndex, 0),
    selectedRow: nonNegInt(raw.selectedRow, 0),
    selectedCol: nonNegInt(raw.selectedCol, 0),
    scrollRowStart: optNonNegInt(raw.scrollRowStart),
    scrollColStart: optNonNegInt(raw.scrollColStart),
    freezeHeader: typeof raw.freezeHeader === 'boolean' ? raw.freezeHeader : true,
    slideIndex: nonNegInt(raw.slideIndex, 0),
    outlineOpen: typeof raw.outlineOpen === 'boolean' ? raw.outlineOpen : true,
    paragraphIndex: nonNegInt(raw.paragraphIndex, 0),
    docxScrollTop: optNonNegInt(raw.docxScrollTop),
    docxWidthMode:
      raw.docxWidthMode === 'standard' ||
      raw.docxWidthMode === 'wide' ||
      raw.docxWidthMode === 'full'
        ? raw.docxWidthMode
        : undefined,
    docxZoom:
      typeof raw.docxZoom === 'number' && Number.isFinite(raw.docxZoom) && raw.docxZoom >= 0.7 && raw.docxZoom <= 2.0
        ? raw.docxZoom
        : undefined,
  };
}
