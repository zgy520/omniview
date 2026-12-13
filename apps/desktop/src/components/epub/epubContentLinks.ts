import { computeCharOffsetInBlock } from './epubPagination';

/**
 * Recognising and extracting footnote / cross-reference targets in rendered chapter content,
 * and locating a selection by block. Pure DOM helpers, no React.
 */

export function isFootnoteAnchor(anchorEl: HTMLAnchorElement, href: string): boolean {
  const epubType = anchorEl.getAttribute('epub:type') ?? '';
  if (epubType.split(/\s+/).some((t) => t === 'noteref')) {
    return true;
  }
  const role = anchorEl.getAttribute('role') ?? '';
  if (role === 'doc-noteref') {
    return true;
  }
  const frag = href.includes('#') ? href.slice(href.lastIndexOf('#') + 1).toLowerCase() : '';
  if (!frag) return false;
  if (anchorEl.closest('sup') !== null) {
    return true;
  }
  return /^(fn|note|footnote|endnote)[-_:\d]/i.test(frag);
}

export function extractFootnoteHtml(root: ParentNode, fragment: string): string | null {
  const target = root.querySelector(`[id="${CSS.escape(fragment)}"]`);
  if (!target) return null;
  const semanticContainer = target.closest(
    'aside, [epub\\:type~="footnote"], [epub\\:type~="endnote"], [role="doc-footnote"], li, dd',
  );
  if (semanticContainer) {
    const html = semanticContainer.innerHTML?.trim();
    if (html) return html;
  }
  const parent = target.parentElement;
  // Never fall back to a root wrapper or the article: that would show the whole chapter.
  const usableParent = parent && !parent.matches('ov-body, ov-html, article') ? parent : null;
  const blockFallback =
    target.closest('p, div.footnote, div.note, section, figure') ?? usableParent ?? target;
  if (blockFallback.innerHTML?.trim()) {
    return blockFallback.innerHTML;
  }
  return blockFallback.textContent?.trim() ? blockFallback.textContent : null;
}

export function isXrefAnchor(anchorEl: HTMLAnchorElement, href: string): boolean {
  if (isFootnoteAnchor(anchorEl, href)) return false;
  if (anchorEl.getAttribute('data-type') === 'xref' || anchorEl.classList.contains('xref')) {
    return true;
  }
  const frag = href.includes('#') ? href.slice(href.lastIndexOf('#') + 1) : '';
  if (!frag) return false;
  return /^(fig|figure|tbl|table|tab|ex|exercise|sol|solution|ch|chap|chapter|sec|app|appendix|lst|listing|eq|equation)[-_:\d]/i.test(
    frag,
  );
}

export function extractXrefPeekHtml(root: ParentNode, fragment: string): string | null {
  const target = root.querySelector(`[id="${CSS.escape(fragment)}"]`);
  if (!target) return null;
  const richTarget = target.closest('figure, .ov-epub-table-wrap, table, aside, pre');
  if (richTarget) {
    return richTarget.outerHTML;
  }
  const section = target.closest('section, div.figure, div.table, p, li, dd');
  if (section) {
    const html = section.outerHTML;
    if (html.length <= 4000) return html;
    return section.innerHTML.slice(0, 3500);
  }
  const fragBlock = target.nextElementSibling;
  if (fragBlock && (target.textContent?.trim().length ?? 0) < 40) {
    return `${target.outerHTML}${fragBlock.outerHTML}`;
  }
  return target.outerHTML;
}

export function resolveSelectionBlockAndOffset(
  article: HTMLElement,
  range: Range,
): { blockIndex: number; charOffset: number } {
  const startNode = range.startContainer;
  const el = startNode.nodeType === 1 ? (startNode as Element) : startNode.parentElement;
  const blockEl = el?.closest('[data-ov-block]');
  if (!blockEl || !article.contains(blockEl)) {
    return { blockIndex: 0, charOffset: 0 };
  }
  const parsed = Number(blockEl.getAttribute('data-ov-block'));
  const blockIndex = Number.isNaN(parsed) ? 0 : parsed;
  const charOffset = computeCharOffsetInBlock(blockEl, range.startContainer, range.startOffset);
  return { blockIndex, charOffset };
}
