import { describe, expect, it } from 'vitest';
import {
  EPUB_CONTRAST_NODE_CAP,
  applyEpubThemeContrastGuard,
  collectContrastNodes,
} from '../components/epub/epubContrast';

describe('collectContrastNodes (EPUB-09)', () => {
  it('stops at the node cap in document order instead of scanning the whole chapter', () => {
    const root = document.createElement('div');
    const total = EPUB_CONTRAST_NODE_CAP + 500;
    root.innerHTML = Array.from({ length: total }, (_, i) => `<p data-i="${i}">x</p>`).join('');
    const nodes = collectContrastNodes(root);
    expect(nodes).toHaveLength(EPUB_CONTRAST_NODE_CAP);
    expect(nodes[0].getAttribute('data-i')).toBe('0');
    expect(nodes[EPUB_CONTRAST_NODE_CAP - 1].getAttribute('data-i')).toBe(
      String(EPUB_CONTRAST_NODE_CAP - 1),
    );
  });

  it('matches the same elements as the selector, skipping non-text tags', () => {
    const root = document.createElement('div');
    root.innerHTML = '<p>a</p><img alt="i"><span>b</span><table><tr><td>c</td></tr></table>';
    expect(collectContrastNodes(root).map((el) => el.tagName)).toEqual(['P', 'SPAN', 'TD']);
  });
});

describe('applyEpubThemeContrastGuard', () => {
  it('clamps unreadable dark-theme text and restores it on theme switch', () => {
    const root = document.createElement('div');
    root.innerHTML = '<p style="color: rgb(40, 40, 40)">dim</p>';
    document.body.appendChild(root);
    try {
      applyEpubThemeContrastGuard(root, 'dark', 'clean');
      const p = root.querySelector('p') as HTMLElement;
      expect(p.hasAttribute('data-ov-orig-color')).toBe(true);
      expect(p.style.color).not.toBe('rgb(40, 40, 40)');

      applyEpubThemeContrastGuard(root, 'light', 'clean');
      expect(p.hasAttribute('data-ov-orig-color')).toBe(false);
      expect(p.style.color).toBe('rgb(40, 40, 40)');
    } finally {
      root.remove();
    }
  });
});
