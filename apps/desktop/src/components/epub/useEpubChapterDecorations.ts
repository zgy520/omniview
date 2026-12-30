import { useEffect, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import type { ThemeId } from '../../store/appStore';
import type { EpubChapterAnchorItem, EpubChapterContent } from '../../types/engine';
import { writeClipboardText } from '../../utils/clipboardText';
import { applyEpubThemeContrastGuard } from './epubContrast';
import { ownerDocumentOf } from './epubDom';
import { scheduleEpubOrphanTightening } from './epubOrphanTighten';
import type { EpubViewState } from './useEpubViewState';

function extractCodeLanguage(pre: HTMLElement): string | null {
  const code = pre.querySelector('code');
  const candidates = [
    pre.getAttribute('data-code-language'),
    pre.getAttribute('data-lang'),
    code?.getAttribute('data-code-language'),
    code?.getAttribute('data-lang'),
  ];
  for (const cand of candidates) {
    const trimmed = cand?.trim();
    if (trimmed) return trimmed;
  }
  const classList = `${pre.className} ${code?.className ?? ''}`;
  const m = classList.match(/\b(?:language|lang)-([a-z0-9_+#.-]+)/i);
  return m ? m[1] : null;
}

function extractChapterAnchors(article: HTMLElement): EpubChapterAnchorItem[] {
  const out: EpubChapterAnchorItem[] = [];
  let idx = 0;
  for (const el of Array.from(article.querySelectorAll<HTMLElement>('figure, table'))) {
    if (el.tagName.toUpperCase() === 'TABLE' && el.closest('table') !== el) continue;
    const isFig = el.tagName.toUpperCase() === 'FIGURE';
    const caption = el.querySelector(isFig ? 'figcaption' : 'caption')?.textContent?.trim();
    const alt = isFig ? el.querySelector('img')?.getAttribute('alt')?.trim() : undefined;
    const rawLabel = caption || alt || el.textContent?.trim().slice(0, 48) || '';
    if (!rawLabel) continue;
    const blockEl = el.hasAttribute('data-ov-block') ? el : el.closest('[data-ov-block]');
    const blockIdx = Number(blockEl?.getAttribute('data-ov-block') ?? '0');
    out.push({
      id: el.id || `anc-${idx}`,
      label: rawLabel.replace(/\s+/g, ' ').slice(0, 72),
      kind: isFig ? 'figure' : 'table',
      blockIndex: Number.isNaN(blockIdx) ? 0 : blockIdx,
    });
    idx += 1;
    if (out.length >= 120) break;
  }
  return out;
}

interface EpubChapterDecorationsOptions {
  view: EpubViewState;
  contentRef: RefObject<HTMLElement | null>;
  chapter: EpubChapterContent | null;
  processedHtml: string;
  isFixedLayout: boolean;
  isPaginated: boolean;
  stageSize: { w: number; h: number };
  theme: ThemeId;
  missingAnchorToast: boolean;
  setMissingAnchorToast: Dispatch<SetStateAction<boolean>>;
  staleAnchorToast: boolean;
  setStaleAnchorToast: Dispatch<SetStateAction<boolean>>;
  setLayoutTick: Dispatch<SetStateAction<number>>;
  /** Changes when a book frame of the stage becomes ready (see EpubViewer). */
  frameEpoch: number;
}

/**
 * Enhancements applied to the rendered chapter DOM: orphan tightening, the theme contrast guard,
 * the figure/table list for the sidebar, media fallbacks and code-block toolbars. The chapter
 * lives in a book frame, so new nodes are created by the chapter's own document.
 */
export function useEpubChapterDecorations({
  view,
  contentRef,
  chapter,
  processedHtml,
  isFixedLayout,
  isPaginated,
  stageSize,
  theme,
  missingAnchorToast,
  setMissingAnchorToast,
  staleAnchorToast,
  setStaleAnchorToast,
  setLayoutTick,
  frameEpoch,
}: EpubChapterDecorationsOptions) {
  const { t } = useTranslation('common');
  const {
    orphanTighten,
    fontSize,
    lineHeight,
    fontFamily,
    styleMode,
    textAlign,
    hyphens,
    measureWidth,
    writingMode,
    codeLineNumbers,
  } = view;
  const [chapterAnchors, setChapterAnchors] = useState<EpubChapterAnchorItem[]>([]);

  // Non-destructive orphan tightening (pulls 1-2 lonely trailing chars back onto previous line)
  useEffect(() => {
    const article = contentRef.current;
    if (!article || !processedHtml || !chapter) return;
    return scheduleEpubOrphanTightening(article, orphanTighten && !isFixedLayout, () => {
      if (isPaginated) setLayoutTick((n) => n + 1);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    processedHtml,
    chapter,
    orphanTighten,
    isFixedLayout,
    isPaginated,
    fontSize,
    lineHeight,
    fontFamily,
    styleMode,
    textAlign,
    hyphens,
    measureWidth,
    writingMode,
    stageSize.w,
    stageSize.h,
    frameEpoch,
  ]);

  // Theme-adaptive publisher color/callout contrast guard. Switching between paged and scrolled
  // layouts or writing modes renders a new article, so it is applied again.
  useEffect(() => {
    const article = contentRef.current;
    if (!article || !processedHtml) return;
    applyEpubThemeContrastGuard(article, theme, styleMode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [processedHtml, theme, styleMode, isPaginated, writingMode, frameEpoch]);

  // Extract figures & tables quick anchors for the TOC sidebar
  useEffect(() => {
    const article = contentRef.current;
    if (!article || !processedHtml) {
      setChapterAnchors([]);
      return;
    }
    setChapterAnchors(extractChapterAnchors(article));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [processedHtml, chapter?.spine_index, frameEpoch]);

  // Auto-dismiss missing/stale anchor hint toasts
  useEffect(() => {
    if (!missingAnchorToast) return;
    const id = window.setTimeout(() => setMissingAnchorToast(false), 2400);
    return () => window.clearTimeout(id);
  }, [missingAnchorToast, setMissingAnchorToast]);

  useEffect(() => {
    if (!staleAnchorToast) return;
    const id = window.setTimeout(() => setStaleAnchorToast(false), 3000);
    return () => window.clearTimeout(id);
  }, [staleAnchorToast, setStaleAnchorToast]);

  // Attach graceful offline/unsupported media fallback notice for <audio>/<video>
  useEffect(() => {
    const article = contentRef.current;
    if (!article || !processedHtml) return;
    const doc = ownerDocumentOf(article);
    const msg = t('epub_viewer.media_unavailable');
    const cleanups: Array<() => void> = [];

    const showFallback = (mediaEl: HTMLElement) => {
      if (mediaEl.dataset.ovMediaFallback === '1') return;
      mediaEl.dataset.ovMediaFallback = '1';
      if (!mediaEl.parentNode) return;
      const box = doc.createElement('div');
      box.className = 'ov-epub-media-fallback';
      box.setAttribute('data-testid', 'epub-media-fallback');
      box.textContent = msg;
      mediaEl.parentNode.insertBefore(box, mediaEl.nextSibling);
    };

    for (const media of Array.from(article.querySelectorAll<HTMLMediaElement>('audio, video'))) {
      const hasSrc =
        Boolean(media.getAttribute('src')?.trim()) ||
        media.querySelectorAll('source[src]').length > 0;
      if (!hasSrc) {
        showFallback(media);
        continue;
      }
      const onErr = () => showFallback(media);
      media.addEventListener('error', onErr);
      for (const srcEl of Array.from(media.querySelectorAll('source'))) {
        srcEl.addEventListener('error', onErr);
        cleanups.push(() => srcEl.removeEventListener('error', onErr));
      }
      cleanups.push(() => media.removeEventListener('error', onErr));
    }

    return () => {
      for (const fn of cleanups) fn();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [processedHtml, t, isPaginated, writingMode, frameEpoch]);

  // Enhance <pre> code blocks with language badge, wrap/scroll toggle, optional line numbers & copy
  useEffect(() => {
    const article = contentRef.current;
    if (!article || !processedHtml) return;
    const doc = ownerDocumentOf(article);
    const copyLabel = t('epub_viewer.copy_code');
    const copiedLabel = t('epub_viewer.copied_code');
    const copyFailedLabel = t('text_viewer.inspector_copy_failed');
    const wrapLabel = t('epub_viewer.code_wrap');
    const scrollLabel = t('epub_viewer.code_scroll');
    const cleanups: Array<() => void> = [];
    let cancelled = false;
    let rafHandle: number | null = null;

    // Wires a block's wrap / copy buttons for this run (labels in the current language). A later
    // run on the same article (line numbers, language, writing mode) wires them again, since this
    // run's cleanup removes its listeners.
    const bindToolbar = (wrap: Element, pre: HTMLPreElement, rawCode: string) => {
      const wrapBtn = wrap.querySelector<HTMLButtonElement>('[data-testid="epub-code-wrap-btn"]');
      const btn = wrap.querySelector<HTMLButtonElement>('[data-testid="epub-code-copy-btn"]');
      if (!wrapBtn || !btn) return;
      const syncWrapBtn = () => {
        const isNowrap = pre.classList.contains('ov-epub-code-nowrap');
        wrapBtn.textContent = isNowrap ? wrapLabel : scrollLabel;
        wrapBtn.setAttribute('aria-pressed', isNowrap ? 'true' : 'false');
      };
      syncWrapBtn();
      const onToggleWrap = (ev: globalThis.MouseEvent) => {
        ev.stopPropagation();
        pre.classList.toggle('ov-epub-code-nowrap');
        syncWrapBtn();
      };
      wrapBtn.addEventListener('click', onToggleWrap);

      btn.textContent = copyLabel;
      let timer: number | null = null;
      let active = true;
      const onCopy = (ev: globalThis.MouseEvent) => {
        ev.stopPropagation();
        void writeClipboardText(rawCode).then((ok) => {
          if (!active) return;
          btn.textContent = ok ? copiedLabel : copyFailedLabel;
          if (timer !== null) window.clearTimeout(timer);
          timer = window.setTimeout(() => {
            btn.textContent = copyLabel;
            timer = null;
          }, 1200);
        });
      };
      btn.addEventListener('click', onCopy);

      cleanups.push(() => {
        active = false;
        if (timer !== null) window.clearTimeout(timer);
        btn.removeEventListener('click', onCopy);
        wrapBtn.removeEventListener('click', onToggleWrap);
      });
    };

    const decoratePre = (pre: HTMLPreElement) => {
      const existingWrap = pre.closest('.ov-epub-code-wrap');
      if (existingWrap) {
        // Sync line-number gutter state when toggling setting on already-wrapped blocks
        const body = existingWrap.querySelector<HTMLElement>('.ov-epub-code-body');
        const oldGutter = existingWrap.querySelector('.ov-epub-code-gutter');
        if (codeLineNumbers && body && !oldGutter) {
          const lineCount = Math.max(1, (pre.textContent ?? '').split('\n').length);
          const gutter = doc.createElement('div');
          gutter.className = 'ov-epub-code-gutter';
          gutter.setAttribute('data-testid', 'epub-code-gutter');
          gutter.setAttribute('aria-hidden', 'true');
          gutter.textContent = Array.from({ length: lineCount }, (_, i) => String(i + 1)).join('\n');
          gutter.style.whiteSpace = 'pre';
          body.insertBefore(gutter, pre);
        } else if (!codeLineNumbers && oldGutter) {
          oldGutter.remove();
        }
        bindToolbar(existingWrap, pre, pre.textContent ?? '');
        return;
      }
      const rawCode = pre.textContent ?? '';
      if (!rawCode.trim() || !pre.parentNode) return;

      const wrap = doc.createElement('div');
      wrap.className = 'ov-epub-code-wrap';

      const body = doc.createElement('div');
      body.className = 'ov-epub-code-body';
      pre.classList.add('min-w-0');

      const toolbar = doc.createElement('div');
      toolbar.className = 'ov-epub-code-toolbar';

      const lang = extractCodeLanguage(pre);
      if (lang) {
        const badge = doc.createElement('span');
        badge.className = 'ov-epub-code-lang';
        badge.setAttribute('data-testid', 'epub-code-lang-badge');
        badge.textContent = lang;
        toolbar.appendChild(badge);
      }

      const isWideCode = rawCode.split('\n').some((l) => l.length > 84);
      if (!isPaginated && isWideCode) {
        pre.classList.add('ov-epub-code-nowrap');
      }

      const wrapBtn = doc.createElement('button');
      wrapBtn.type = 'button';
      wrapBtn.setAttribute('data-testid', 'epub-code-wrap-btn');
      wrapBtn.className = 'ov-epub-code-btn';
      toolbar.appendChild(wrapBtn);

      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.setAttribute('data-testid', 'epub-code-copy-btn');
      btn.className = 'ov-epub-code-btn ov-epub-code-copy';
      toolbar.appendChild(btn);

      pre.parentNode.insertBefore(wrap, pre);
      if (codeLineNumbers) {
        const lineCount = Math.max(1, rawCode.replace(/\n$/, '').split('\n').length);
        const gutter = doc.createElement('div');
        gutter.className = 'ov-epub-code-gutter';
        gutter.setAttribute('data-testid', 'epub-code-gutter');
        gutter.setAttribute('aria-hidden', 'true');
        gutter.style.whiteSpace = 'pre';
        gutter.textContent = Array.from({ length: lineCount }, (_, i) => String(i + 1)).join('\n');
        body.appendChild(gutter);
      }
      body.appendChild(pre);
      wrap.appendChild(body);
      wrap.appendChild(toolbar);
      bindToolbar(wrap, pre, rawCode);
    };

    const pres = Array.from(article.querySelectorAll('pre'));
    if (pres.length <= 16 || typeof window.requestAnimationFrame !== 'function') {
      for (const pre of pres) decoratePre(pre);
    } else {
      let idx = 0;
      const runBatch = () => {
        if (cancelled) return;
        const limit = Math.min(pres.length, idx + 12);
        for (; idx < limit; idx += 1) {
          decoratePre(pres[idx]);
        }
        if (idx < pres.length) {
          rafHandle = window.requestAnimationFrame(runBatch);
        }
      };
      runBatch();
    }

    return () => {
      cancelled = true;
      if (rafHandle !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafHandle);
      }
      for (const fn of cleanups) fn();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [processedHtml, isPaginated, writingMode, codeLineNumbers, t, frameEpoch]);

  return { chapterAnchors };
}
