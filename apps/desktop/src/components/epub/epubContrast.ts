import { ownerWindowOf } from './epubDom';

function parseRgb(str: string | null | undefined): [number, number, number, number] | null {
  if (!str || str === 'transparent') return null;
  const m = str.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
  if (!m) return null;
  const a = m[4] !== undefined ? Number.parseFloat(m[4]) : 1;
  return [Number.parseInt(m[1], 10), Number.parseInt(m[2], 10), Number.parseInt(m[3], 10), a];
}

function relativeLuminance(r: number, g: number, b: number): number {
  const lin = [r, g, b].map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrastRatio(l1: number, l2: number): number {
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h / 6, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const hue2rgb = (p: number, q: number, t: number) => {
    let tn = t;
    if (tn < 0) tn += 1;
    if (tn > 1) tn -= 1;
    if (tn < 1 / 6) return p + (q - p) * 6 * tn;
    if (tn < 1 / 2) return q;
    if (tn < 2 / 3) return p + (q - p) * (2 / 3 - tn) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [
    Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
    Math.round(hue2rgb(p, q, h) * 255),
    Math.round(hue2rgb(p, q, h - 1 / 3) * 255),
  ];
}

function clampColorForBackground(
  fg: [number, number, number],
  bgLum: number,
  targetContrast: number,
  isDarkBg: boolean,
): string {
  const [h, s, origL] = rgbToHsl(fg[0], fg[1], fg[2]);
  let lo = isDarkBg ? origL : 0.04;
  let hi = isDarkBg ? 0.96 : origL;
  const sat = s > 0.12 ? Math.min(s, isDarkBg ? 0.78 : 0.85) : s;
  let best: [number, number, number] = isDarkBg ? [229, 231, 235] : [31, 41, 55];

  for (let i = 0; i < 10; i += 1) {
    const mid = (lo + hi) / 2;
    const cand = hslToRgb(h, sat, mid);
    const ratio = contrastRatio(relativeLuminance(cand[0], cand[1], cand[2]), bgLum);
    if (ratio >= targetContrast) {
      best = cand;
      if (isDarkBg) hi = mid;
      else lo = mid;
    } else if (isDarkBg) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return `rgb(${best[0]}, ${best[1]}, ${best[2]})`;
}

/**
 * Effective background luminance with per-pass memoization (EPUB-09):
 * siblings share ancestors, so walking to the first opaque background
 * once per element instead of once per text node removes most
 * `getComputedStyle` calls on large chapters. The cache is only valid
 * while backgrounds are not being mutated (pass 2 changes colors only).
 */
function effectiveBackgroundLum(
  el: HTMLElement,
  defaultLum: number,
  view: Window,
  cache: Map<HTMLElement, number>,
): number {
  const chain: HTMLElement[] = [];
  let cur: HTMLElement | null = el;
  let lum: number | undefined;
  while (cur) {
    const hit = cache.get(cur);
    if (hit !== undefined) {
      lum = hit;
      break;
    }
    chain.push(cur);
    const bg = parseRgb(view.getComputedStyle(cur).backgroundColor);
    if (bg && bg[3] >= 0.2) {
      lum = relativeLuminance(bg[0], bg[1], bg[2]);
      break;
    }
    cur = cur.parentElement;
  }
  if (lum === undefined) lum = defaultLum;
  for (const node of chain) cache.set(node, lum);
  return lum;
}

const CONTRAST_SELECTOR =
  'p, li, td, th, dt, dd, span, a, strong, em, b, i, pre, code, blockquote, figcaption, caption, h1, h2, h3, h4, h5, h6, div, aside, section';

/** Hard cap on elements the contrast guard inspects per chapter. */
export const EPUB_CONTRAST_NODE_CAP = 3000;

/**
 * First `EPUB_CONTRAST_NODE_CAP` matching elements in document order.
 * Walks and stops at the cap instead of materializing every match in a
 * huge chapter only to slice the list down (EPUB-09).
 */
export function collectContrastNodes(root: HTMLElement): HTMLElement[] {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  const nodes: HTMLElement[] = [];
  let node = walker.nextNode();
  while (node && nodes.length < EPUB_CONTRAST_NODE_CAP) {
    const el = node as HTMLElement;
    if (el.matches(CONTRAST_SELECTOR)) nodes.push(el);
    node = walker.nextNode();
  }
  return nodes;
}

/**
 * Restores any previous inline theme overrides and clamps unreadable low-contrast publisher
 * colors/callout boxes in dark & sepia modes while preserving color hue and code blocks.
 */
export function applyEpubThemeContrastGuard(
  root: HTMLElement,
  theme: string,
  styleMode: 'publisher' | 'clean',
): void {
  for (const prev of Array.from(root.querySelectorAll<HTMLElement>('[data-ov-orig-color]'))) {
    const orig = prev.getAttribute('data-ov-orig-color');
    prev.style.color = orig ?? '';
    prev.removeAttribute('data-ov-orig-color');
  }
  for (const prev of Array.from(root.querySelectorAll<HTMLElement>('[data-ov-orig-bg]'))) {
    const orig = prev.getAttribute('data-ov-orig-bg');
    prev.style.backgroundColor = orig ?? '';
    prev.removeAttribute('data-ov-orig-bg');
  }

  if (theme !== 'dark' && theme !== 'sepia') {
    return;
  }

  // Styles are computed by the chapter's own document (its book frame).
  const view = ownerWindowOf(root);
  const rootBg = parseRgb(view.getComputedStyle(root).backgroundColor);
  const stageBg = root.parentElement
    ? parseRgb(view.getComputedStyle(root.parentElement).backgroundColor)
    : null;
  const fallbackBg =
    rootBg && rootBg[3] > 0.2
      ? rootBg
      : stageBg && stageBg[3] > 0.2
        ? stageBg
        : theme === 'dark'
          ? ([17, 18, 21, 1] as [number, number, number, number])
          : ([243, 232, 210, 1] as [number, number, number, number]);
  const defaultBgLum = relativeLuminance(fallbackBg[0], fallbackBg[1], fallbackBg[2]);
  const isDarkTheme = theme === 'dark';

  const nodes = collectContrastNodes(root);

  // Pass 1: soften blinding bright publisher callout boxes in Dark theme before fg checks.
  if (isDarkTheme && styleMode === 'publisher') {
    for (const el of nodes) {
      if (el.closest('mark, button, .ov-epub-code-toolbar')) continue;
      const bg = parseRgb(view.getComputedStyle(el).backgroundColor);
      if (!bg || bg[3] < 0.25) continue;
      const lum = relativeLuminance(bg[0], bg[1], bg[2]);
      if (lum > 0.45) {
        if (!el.hasAttribute('data-ov-orig-bg')) {
          el.setAttribute('data-ov-orig-bg', el.style.backgroundColor);
        }
        const [h, s] = rgbToHsl(bg[0], bg[1], bg[2]);
        const tinted = hslToRgb(h, Math.min(s, 0.35), 0.16);
        el.style.backgroundColor = `rgb(${tinted[0]}, ${tinted[1]}, ${tinted[2]})`;
      }
    }
  }

  // Pass 2: enforce WCAG AA minimum contrast (>= 4.5) on foreground text nodes.
  const minContrast = 4.55;
  const bgLumCache = new Map<HTMLElement, number>();
  for (const el of nodes) {
    if (el.closest('mark, button, .ov-epub-code-toolbar, svg, math')) continue;
    const cs = view.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const fg = parseRgb(cs.color);
    if (!fg || fg[3] < 0.15) continue;
    const bgLum = effectiveBackgroundLum(el, defaultBgLum, view, bgLumCache);
    const fgLum = relativeLuminance(fg[0], fg[1], fg[2]);
    if (contrastRatio(fgLum, bgLum) >= minContrast) continue;

    if (!el.hasAttribute('data-ov-orig-color')) {
      el.setAttribute('data-ov-orig-color', el.style.color);
    }
    const isDarkBg = bgLum < 0.25;
    el.style.color = clampColorForBackground([fg[0], fg[1], fg[2]], bgLum, minContrast, isDarkBg);
  }
}
