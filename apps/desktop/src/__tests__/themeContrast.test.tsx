import { fireEvent, render, screen, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import { PRELOAD_TIMEOUT_MS, preloadViewers } from './support/preloadViewers';

function readIndexCssSource(): string {
  const proc = (
    globalThis as unknown as {
      process?: {
        cwd: () => string;
        getBuiltinModule?: (id: string) => unknown;
      };
    }
  ).process;
  const fsMod = proc?.getBuiltinModule?.('node:fs') as
    | { readFileSync: (filePath: string, encoding: string) => string }
    | undefined;
  const pathMod = proc?.getBuiltinModule?.('node:path') as
    | { resolve: (...segments: string[]) => string }
    | undefined;
  if (!fsMod || !pathMod) {
    throw new Error('Node builtin fs/path modules are required for CSS audit');
  }
  const css = fsMod.readFileSync(pathMod.resolve(proc!.cwd(), 'src', 'index.css'), 'utf8');
  // Follow index.css's local palette imports so the audit reads the shipped theme definitions.
  return css.replace(/@import\s+["'](\.[^"']+\.css)["']\s*;/g, (_rule, relativePath: string) =>
    fsMod.readFileSync(pathMod.resolve(proc!.cwd(), 'src', relativePath), 'utf8'),
  );
}

function parseHexRgb(hex: string): [number, number, number] {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) {
    throw new Error(`Expected 6-digit opaque hex color, got "${hex}"`);
  }
  const int = Number.parseInt(m[1], 16);
  return [(int >> 16) & 255, (int >> 8) & 255, int & 255];
}

function relativeLuminance(rgb: [number, number, number]): number {
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = rgb.map(toLinear) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(parseHexRgb(fgHex));
  const l2 = relativeLuminance(parseHexRgb(bgHex));
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function parseRgbaAlpha(val: string): number {
  const m = /^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([0-9.]+)\s*\)$/i.exec(val.trim());
  if (!m) {
    throw new Error(`Expected rgba(...) value, got "${val}"`);
  }
  return Number.parseFloat(m[1]);
}

function extractThemeBlock(css: string, selector: string): Record<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\}`, 'm');
  const match = re.exec(css);
  if (!match) {
    throw new Error(`Could not find theme block "${selector}" in index.css`);
  }
  const vars: Record<string, string> = {};
  for (const line of match[1].split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('/*')) continue;
    const kv = /^([a-zA-Z0-9-]+)\s*:\s*(.+?);$/.exec(trimmed);
    if (kv) {
      vars[kv[1]] = kv[2].trim();
    }
  }
  return vars;
}

const tabOne: DocOpenResponse = {
  doc_id: 201,
  file_id: 'f-1',
  uri: 'file:///D:/docs/alpha.txt',
  viewer_kind: 'text',
  capabilities: {
    read: true,
    search: true,
    outline: false,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'alpha.txt', mime_or_ext: 'txt', size_bytes: 512 },
  fast_fingerprint: 'fp-1',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 2,
};

const tabTwo: DocOpenResponse = {
  ...tabOne,
  doc_id: 202,
  file_id: 'f-2',
  uri: 'file:///D:/docs/beta.txt',
  metadata: { title: 'beta.txt', mime_or_ext: 'txt', size_bytes: 768 },
};

describe('Theme contrast, surface separation, and dropdown menu adaptation', () => {
  // The app loads viewers lazily; see preloadViewers.
  beforeAll(() => preloadViewers('text'), PRELOAD_TIMEOUT_MS);

  beforeEach(() => {
    vi.restoreAllMocks();
    document.documentElement.removeAttribute('data-theme');
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      theme: 'light',
      locale: 'en',
      recentFiles: [],
      lastError: null,
      shellErrors: [],
      wakeErrors: {},
    });
  });

  it('meets WCAG contrast and opaque popover surface separation across all 4 themes', () => {
    const css = readIndexCssSource();

    const themes: { name: string; selector: string; scheme: 'light' | 'dark' }[] = [
      { name: 'light', selector: ':root', scheme: 'light' },
      { name: 'paper', selector: '[data-theme="paper"]', scheme: 'light' },
      { name: 'sepia', selector: '[data-theme="sepia"]', scheme: 'light' },
      { name: 'dark', selector: '[data-theme="dark"]', scheme: 'dark' },
    ];

    for (const theme of themes) {
      const vars = extractThemeBlock(css, theme.selector);
      expect(vars['color-scheme'], `${theme.name} color-scheme`).toBe(theme.scheme);

      // Popover background must be 100% opaque hex and visually distinct from chrome/hover
      expect(vars['--ov-popover-bg'], `${theme.name} opaque popover`).toMatch(/^#[0-9a-f]{6}$/i);
      expect(vars['--ov-popover-bg'].toLowerCase()).not.toBe(vars['--ov-chrome'].toLowerCase());
      expect(vars['--ov-chrome'].toLowerCase()).not.toBe(vars['--ov-bg'].toLowerCase());
      expect(vars['--ov-popover-hover'].toLowerCase()).not.toBe(
        vars['--ov-popover-bg'].toLowerCase(),
      );

      expect(
        parseRgbaAlpha(vars['--ov-popover-border']),
        `${theme.name} popover border alpha`,
      ).toBeGreaterThanOrEqual(0.2);

      // WCAG AAA (>= 7.0) for primary text on canvas, chrome, surface, and popover surfaces
      expect(
        contrastRatio(vars['--ov-popover-fg'], vars['--ov-popover-bg']),
        `${theme.name} popover-fg/popover-bg`,
      ).toBeGreaterThanOrEqual(7);
      expect(
        contrastRatio(vars['--ov-popover-fg'], vars['--ov-popover-hover']),
        `${theme.name} popover-fg/popover-hover`,
      ).toBeGreaterThanOrEqual(7);
      expect(
        contrastRatio(vars['--ov-fg'], vars['--ov-bg']),
        `${theme.name} fg/bg`,
      ).toBeGreaterThanOrEqual(7);
      expect(
        contrastRatio(vars['--ov-fg'], vars['--ov-chrome']),
        `${theme.name} fg/chrome`,
      ).toBeGreaterThanOrEqual(7);
      expect(
        contrastRatio(vars['--ov-fg'], vars['--ov-surface']),
        `${theme.name} fg/surface`,
      ).toBeGreaterThanOrEqual(7);

      // WCAG AA (>= 4.5) for muted labels & destructive menu items
      expect(
        contrastRatio(vars['--ov-muted'], vars['--ov-bg']),
        `${theme.name} muted/bg`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(vars['--ov-muted'], vars['--ov-surface']),
        `${theme.name} muted/surface`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(vars['--ov-muted'], vars['--ov-popover-bg']),
        `${theme.name} muted/popover-bg`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(vars['--ov-danger'], vars['--ov-popover-bg']),
        `${theme.name} danger/popover-bg`,
      ).toBeGreaterThanOrEqual(4.5);

      // WCAG AA (>= 4.5) for log semantic colors against document background
      for (const token of [
        '--ov-log-error',
        '--ov-log-warn',
        '--ov-log-info',
        '--ov-log-debug',
        '--ov-log-ts',
      ] as const) {
        expect(
          contrastRatio(vars[token], vars['--ov-bg']),
          `${theme.name} ${token}/bg`,
        ).toBeGreaterThanOrEqual(4.5);
      }

      // WCAG AA (>= 4.5) for 5 multi-keyword persistent highlight token pairs
      for (let slot = 0; slot < 5; slot++) {
        expect(
          contrastRatio(vars[`--ov-hl-${slot}-fg`], vars[`--ov-hl-${slot}-bg`]),
          `${theme.name} hl-${slot}-fg/hl-${slot}-bg`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('cycles all 4 themes cleanly and maintains mutually exclusive opaque popover menus', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8', 'GB18030'],
      total_lines: 1,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 512,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 1,
      indexing_complete: true,
      lines: [{ line_number: 0, byte_offset: 0, text: 'hello', truncated: false, total_line_bytes: 5 }],
    });

    useAppStore.setState({
      tabs: [tabOne, tabTwo],
      activeDocId: tabOne.doc_id,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    const menubar = await screen.findByTestId('app-menubar');

    // 1. Open File menu -> verify .ov-popover and document items
    fireEvent.click(within(menubar).getByText('File'));
    const filePopover = await screen.findByTestId('file-menu-popover');
    expect(filePopover.className).toContain('ov-popover');
    expect(within(filePopover).getByTestId('file-menu-quit-btn').className).toContain(
      'ov-menu-item-danger',
    );

    // 2. Open View menu -> File menu closes automatically
    fireEvent.click(within(menubar).getByText('View'));
    const viewPopover = await screen.findByTestId('view-menu-popover');
    expect(viewPopover.className).toContain('ov-popover');
    expect(screen.queryByTestId('file-menu-popover')).not.toBeInTheDocument();

    // 3. Switch across all 4 themes via View menu
    fireEvent.click(within(viewPopover).getByTestId('view-menu-theme-btn'));
    const themes = within(viewPopover).getByTestId('view-menu-theme-submenu');
    for (const [label, expectedTheme] of [
      ['Paper', 'paper'],
      ['Sepia', 'sepia'],
      ['Dark', 'dark'],
      ['Light', 'light'],
    ] as const) {
      fireEvent.click(within(themes).getByText(label));
      expect(document.documentElement.getAttribute('data-theme')).toBe(expectedTheme);
    }

    // 4. Open Tab Overflow menu -> View menu closes automatically
    fireEvent.click(screen.getByTestId('tab-list-menu-btn'));
    const overflowPopover = await screen.findByTestId('tab-overflow-popover');
    expect(overflowPopover.className).toContain('ov-popover');
    expect(screen.queryByTestId('view-menu-popover')).not.toBeInTheDocument();

    // 5. Right-click tab -> Context menu opens and overflow closes; Escape clears all
    fireEvent.contextMenu(within(screen.getByTestId('tab-bar')).getByText('beta.txt'));
    const ctxMenu = await screen.findByTestId('file-context-menu');
    expect(within(ctxMenu).getByText('Close All Tabs')).toHaveClass('ov-menu-item-danger');
    expect(ctxMenu.className).toContain('ov-popover');
    expect(screen.queryByTestId('tab-overflow-popover')).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('file-context-menu')).not.toBeInTheDocument();
  });

  it('binds Tailwind dark: variant to [data-theme="dark"] and keeps ShellErrorBanner on semantic tokens', () => {
    const css = readIndexCssSource();
    expect(css).toContain('@custom-variant dark (&:where([data-theme="dark"], [data-theme="dark"] *));');

    const proc = (
      globalThis as unknown as {
        process?: {
          cwd: () => string;
          getBuiltinModule?: (id: string) => unknown;
        };
      }
    ).process;
    const fsMod = proc?.getBuiltinModule?.('node:fs') as { readFileSync: (p: string, e: string) => string };
    const pathMod = proc?.getBuiltinModule?.('node:path') as { resolve: (...s: string[]) => string };
    const bannerSrc = fsMod.readFileSync(
      pathMod.resolve(proc!.cwd(), 'src', 'components', 'ShellErrorBanner.tsx'),
      'utf8',
    );
    expect(bannerSrc).not.toContain('bg-red-50');
    expect(bannerSrc).not.toContain('text-red-800');
    expect(bannerSrc).not.toContain('border-red-300');
    expect(bannerSrc).toContain('var(--ov-danger)');
    expect(bannerSrc).toContain('var(--ov-log-error-bg)');
  });
});
