import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TextViewer } from '../components/TextViewer';
import { PdfSidebarPanel } from '../components/pdf/PdfSidebarPanel';
import { CodeOutlinePanel } from '../components/text/CodeOutlinePanel';
import {
  extractPlainTextOutlineWithMeta,
  plainHeadingDepth,
} from '../components/text/utils/codeOutline';
import { parsePersistedTextViewState } from '../components/text/utils/textViewerHelpers';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import { DISMISS_PRIORITY, registerDismissible } from '../utils/shortcut';
import { flushViewerState } from '../utils/viewerFlush';

/** UI-01 (D1 batch 2): consistency & accessibility gap fixes, one block per gap. */

function makeTab(docId: number, title: string, ext: string): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `ui01-${docId}`,
    uri: `file:///D:/samples/${title}`,
    viewer_kind: 'text',
    capabilities: {
      read: true,
      search: true,
      outline: false,
      text_extract: true,
      edit: false,
      export: false,
    },
    metadata: { title, mime_or_ext: ext, size_bytes: 4096 },
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    fast_fingerprint: `fp-${docId}`,
    canonical_key: `key-${docId}`,
    identity_verified: true,
    open_ms: 1,
  };
}

function mockTextEngine(lines: string[], fileSize?: number) {
  vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
  vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
  vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
  vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
  vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
    encoding: 'UTF-8',
    detected_encoding: 'UTF-8',
    total_lines: lines.length,
    file_size: fileSize ?? lines.join('\n').length,
    indexing_complete: true,
    is_markdown: false,
    is_csv: false,
    supported_encodings: ['UTF-8'],
  });
  const viewport = vi.spyOn(engineClient, 'textReadViewport').mockImplementation(
    async (_docId, startLine) => ({
      start_line: startLine,
      total_lines: lines.length,
      indexing_complete: true,
      lines: lines.map((text, idx) => ({
        line_number: idx,
        byte_offset: idx * 32,
        text,
        truncated: false,
        total_line_bytes: text.length,
      })),
    }),
  );
  vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
    total_lines: lines.length,
    buckets: [{ start_line: 0, error_count: 0, warn_count: 0, match_count: 0 }],
    sampled: false,
    level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: lines.length },
    has_timestamps: false,
    has_stack_traces: false,
  });
  return viewport;
}

const NOVEL = [
  '第一卷 风起',
  '第一章 少年',
  '他推开门，走了出去。',
  '第二章：远行',
  '第三章归途',
  '第一节 小节标题',
  'Chapter 4 The Return',
  'Part II',
  'Appendix A Notes',
  '1. 总则',
  '1.1 适用范围',
];

describe('UI-01 consistency & accessibility', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.dir = '';
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {}, zenMode: false });
  });

  it('gap 1: detects CJK/English/numbered plain-text headings with depths', () => {
    const { items, truncated } = extractPlainTextOutlineWithMeta(NOVEL.join('\n'));
    expect(truncated).toBe(false);
    expect(items.map((i) => [i.lineNumber, i.depth, i.name])).toEqual([
      [0, 0, '第一卷 风起'],
      [1, 1, '第一章 少年'],
      [3, 1, '第二章：远行'],
      [4, 1, '第三章归途'],
      [5, 2, '第一节 小节标题'],
      [6, 1, 'Chapter 4 The Return'],
      [7, 0, 'Part II'],
      [8, 1, 'Appendix A Notes'],
      [9, 0, '1. 总则'],
      [10, 1, '1.1 适用范围'],
    ]);
    expect(plainHeadingDepth('第十二回 大闹天宫')).toBe(1);
    expect(plainHeadingDepth('第三篇 总结')).toBe(0);
    expect(plainHeadingDepth('Section 2.1 Scope')).toBe(2);
    expect(plainHeadingDepth('Chapter One')).toBe(1);
    expect(plainHeadingDepth('Appendix')).toBe(1);
    expect(plainHeadingDepth('2、安装步骤')).toBe(0);
    // Body text is not a heading: sentences, long lines, bare lists, prose.
    expect(plainHeadingDepth('第一章的内容是关于少年成长的故事。')).toBeNull();
    expect(plainHeadingDepth('Part of the problem is scope')).toBeNull();
    expect(plainHeadingDepth('1 apple and 2 oranges')).toBeNull();
    expect(plainHeadingDepth(`第一章 ${'长'.repeat(90)}`)).toBeNull();
    expect(plainHeadingDepth('他推开门，走了出去。')).toBeNull();
  });

  it('gap 1: caps the plain outline at 600 items and reports truncation', () => {
    const many = Array.from({ length: 650 }, (_, i) => `第${i + 1}章 标题${i + 1}`).join('\n');
    const { items, truncated } = extractPlainTextOutlineWithMeta(many);
    expect(items).toHaveLength(600);
    expect(truncated).toBe(true);
    expect(items[599].lineNumber).toBe(599);
  });

  it('gap 1+3: panel renders the 4 plain states with a symmetric px-8 title', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const base = { items: [], activeLine: 0, onJumpLine: () => {}, onClose: () => {} };
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <CodeOutlinePanel {...base} variant="plain" status="loading" />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('code-outline-status-loading')).toHaveTextContent(
      'Scanning for chapters...',
    );
    expect(screen.getByText('Chapter Outline').closest('div')?.parentElement).toHaveClass('px-8');
    rerender(
      <I18nextProvider i18n={i18n}>
        <CodeOutlinePanel {...base} variant="plain" status="empty" />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('code-outline-status-empty')).toHaveTextContent(
      'No chapter headings found',
    );
    rerender(
      <I18nextProvider i18n={i18n}>
        <CodeOutlinePanel {...base} variant="plain" status="too_large" />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('code-outline-status-too_large')).toBeInTheDocument();
    rerender(
      <I18nextProvider i18n={i18n}>
        <CodeOutlinePanel
          {...base}
          variant="plain"
          status="ready"
          items={[{ id: 'a', lineNumber: 3, kind: 'section', name: '第一章 少年', depth: 1 }]}
        />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('code-outline-item-3')).toHaveTextContent('第一章 少年');
  });

  it('gap 1+2+3: plain text gets an on-demand outline; jump, Escape and focus return work', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const viewport = mockTextEngine(NOVEL);
    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(701, 'novel.txt', 'txt')} />
      </I18nextProvider>,
    );
    const toggle = await screen.findByTestId('code-outline-toggle-btn');
    expect(toggle).toHaveAccessibleName('Chapter Outline');
    expect(screen.queryByTestId('code-outline-panel')).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(await screen.findByTestId('code-outline-item-6')).toHaveTextContent(
      'Chapter 4 The Return',
    );

    // LOG-10 keeps this entire short document in the viewport cache. Verify
    // the rendered jump itself and that it costs no second viewport read.
    const firstRow = () => screen.getAllByTestId(/^log-line-\d+$/)[0];
    expect(firstRow()).toBe(screen.getByTestId('log-line-0'));
    viewport.mockClear();
    fireEvent.click(screen.getByTestId('code-outline-item-6'));
    await waitFor(() => {
      expect(firstRow()).toBe(screen.getByTestId('log-line-6'));
      expect(firstRow()).toHaveTextContent('Chapter 4 The Return');
    });
    expect(viewport).not.toHaveBeenCalled();

    // Escape closes only the outline (above a MODE/zen layer) and refocuses the handle.
    const modeDismiss = vi.fn(() => true);
    const unregister = registerDismissible(DISMISS_PRIORITY.MODE, modeDismiss);
    try {
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByTestId('code-outline-panel')).not.toBeInTheDocument();
      expect(modeDismiss).not.toHaveBeenCalled();
      expect(toggle).toHaveFocus();
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(modeDismiss).toHaveBeenCalledOnce();
    } finally {
      unregister();
    }

    // Persisted per document: flushing stores codeOutlineOpen for this tab.
    fireEvent.click(toggle);
    expect(await screen.findByTestId('code-outline-panel')).toBeInTheDocument();
    await flushViewerState(701);
    expect(useAppStore.getState().viewerStates[701]?.codeOutlineOpen).toBe(true);
  });

  it('gap 1: narrow overlay jump auto-collapses and returns focus to the handle', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    mockTextEngine(NOVEL);
    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(702, 'novel.txt', 'txt')} />
      </I18nextProvider>,
    );
    const toggle = await screen.findByTestId('code-outline-toggle-btn');
    fireEvent.click(toggle);
    const panel = await screen.findByTestId('code-outline-panel');
    const original = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation(((el: Element) =>
      el === panel
        ? ({ position: 'absolute' } as CSSStyleDeclaration)
        : original(el)) as typeof window.getComputedStyle);
    fireEvent.click(screen.getByTestId('code-outline-item-1'));
    expect(screen.queryByTestId('code-outline-panel')).not.toBeInTheDocument();
    expect(toggle).toHaveFocus();
  });

  it('gap 1: empty and too_large states come from the bounded rich-text path', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    mockTextEngine(['just some prose', 'without any headings']);
    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(703, 'notes.txt', 'txt')} />
      </I18nextProvider>,
    );
    fireEvent.click(await screen.findByTestId('code-outline-toggle-btn'));
    expect(await screen.findByTestId('code-outline-status-empty')).toBeInTheDocument();
    unmount();

    vi.restoreAllMocks();
    mockTextEngine(NOVEL, 8 * 1024 * 1024);
    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(704, 'huge.txt', 'txt')} />
      </I18nextProvider>,
    );
    fireEvent.click(await screen.findByTestId('code-outline-toggle-btn'));
    expect(await screen.findByTestId('code-outline-status-too_large')).toBeInTheDocument();
  });

  it('gap 2: codeOutlineOpen round-trips through persisted view state', async () => {
    const parsed = parsePersistedTextViewState({
      startLine: 0,
      codeOutlineOpen: true,
      mdTocOpen: false,
    });
    expect(parsed?.codeOutlineOpen).toBe(true);
    expect(
      parsePersistedTextViewState({ codeOutlineOpen: 'yes' })?.codeOutlineOpen,
    ).toBeUndefined();

    // A document saved with the outline open restores it without a click.
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    mockTextEngine(NOVEL);
    useAppStore.setState({
      viewerStates: {
        705: { startLine: 0, colStart: 0, wrap: false, fontSize: 14, viewMode: 'source', codeOutlineOpen: true },
      },
    });
    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeTab(705, 'novel.txt', 'txt')} />
      </I18nextProvider>,
    );
    expect(await screen.findByTestId('code-outline-item-1')).toBeInTheDocument();
    expect(screen.getByTestId('code-outline-toggle-btn')).toHaveAttribute('aria-expanded', 'true');
  });

  it('gap 4: PDF sidebar tabs follow Arrow/Home/End keys in LTR and RTL', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const onModeChange = vi.fn();
    const props = {
      docId: 706,
      mode: 'outline' as const,
      onModeChange,
      pages: [],
      outline: [],
      currentPage: 0,
      rotation: 0 as const,
      bookmarks: [],
      bookmarkAvailable: true, onRevealBookmark: () => {},
      searchQuery: '',
      searching: false,
      searchMatches: [],
      searchTruncated: false,
      activeMatchIdx: 0,
      onJumpPage: () => {},
      onAddCurrentBookmark: () => {},
      onDeleteBookmark: () => {},
      onClearBookmarks: () => {},
      bookmarkReview: { confirm: () => {}, clear: () => {} },
      onSelectSearchMatch: () => {},
    };
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <PdfSidebarPanel {...props} />
      </I18nextProvider>,
    );
    const outlineTab = screen.getByTestId('pdf-sidebar-tab-outline');
    expect(outlineTab).toHaveAttribute('tabindex', '0');
    expect(screen.getByTestId('pdf-sidebar-tab-thumbs')).toHaveAttribute('tabindex', '-1');
    outlineTab.focus();
    fireEvent.keyDown(outlineTab, { key: 'ArrowRight' });
    expect(onModeChange).toHaveBeenLastCalledWith('thumbs');
    expect(screen.getByTestId('pdf-sidebar-tab-thumbs')).toHaveFocus();
    fireEvent.keyDown(screen.getByTestId('pdf-sidebar-tab-thumbs'), { key: 'End' });
    expect(onModeChange).toHaveBeenLastCalledWith('search');
    fireEvent.keyDown(screen.getByTestId('pdf-sidebar-tab-search'), { key: 'Home' });
    expect(onModeChange).toHaveBeenLastCalledWith('outline');
    fireEvent.keyDown(outlineTab, { key: 'ArrowLeft' });
    expect(onModeChange).toHaveBeenLastCalledWith('search');

    // RTL: ArrowLeft advances visually, ArrowRight goes back.
    document.documentElement.dir = 'rtl';
    onModeChange.mockClear();
    rerender(
      <I18nextProvider i18n={i18n}>
        <PdfSidebarPanel {...props} />
      </I18nextProvider>,
    );
    screen.getByTestId('pdf-sidebar-tab-outline').focus();
    fireEvent.keyDown(screen.getByTestId('pdf-sidebar-tab-outline'), { key: 'ArrowLeft' });
    expect(onModeChange).toHaveBeenLastCalledWith('thumbs');
    fireEvent.keyDown(screen.getByTestId('pdf-sidebar-tab-thumbs'), { key: 'ArrowRight' });
    expect(onModeChange).toHaveBeenLastCalledWith('outline');
  });

  it('gap 4: sidebar drag direction accounts for tocSide and RTL (dirSign)', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const base = {
      docId: 707,
      mode: 'outline' as const,
      onModeChange: () => {},
      pages: [],
      outline: [],
      currentPage: 0,
      rotation: 0 as const,
      bookmarks: [],
      bookmarkAvailable: true, onRevealBookmark: () => {},
      searchQuery: '',
      searching: false,
      searchMatches: [],
      searchTruncated: false,
      activeMatchIdx: 0,
      onJumpPage: () => {},
      onAddCurrentBookmark: () => {},
      onDeleteBookmark: () => {},
      onClearBookmarks: () => {},
      bookmarkReview: { confirm: () => {}, clear: () => {} },
      onSelectSearchMatch: () => {},
      sidebarWidth: 256,
    };
    // Dragging +40px right: width grows only when the panel's free edge faces right.
    const cases: Array<['left' | 'right', string, number]> = [
      ['left', '', 296],
      ['right', '', 216],
      ['left', 'rtl', 296],
      ['right', 'rtl', 216],
    ];
    for (const [tocSide, dir, expected] of cases) {
      document.documentElement.dir = dir;
      const onSidebarWidthChange = vi.fn();
      const { unmount } = render(
        <I18nextProvider i18n={i18n}>
          <PdfSidebarPanel {...base} tocSide={tocSide} onSidebarWidthChange={onSidebarWidthChange} />
        </I18nextProvider>,
      );
      const resizer = screen.getByTestId('pdf-sidebar-resizer');
      await act(async () => {
        resizer.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 100 }));
        window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 140 }));
        window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      });
      expect(onSidebarWidthChange).toHaveBeenLastCalledWith(expected);
      unmount();
    }
  });

  it('gap 5+6: handle focus ring, coarse-pointer hit area and print hiding exist in CSS', () => {
    const proc = (
      globalThis as unknown as {
        process?: { cwd: () => string; getBuiltinModule?: (id: string) => unknown };
      }
    ).process;
    const fsMod = proc?.getBuiltinModule?.('node:fs') as
      | { readFileSync: (filePath: string, encoding: string) => string }
      | undefined;
    const pathMod = proc?.getBuiltinModule?.('node:path') as
      | { resolve: (...segments: string[]) => string }
      | undefined;
    if (!fsMod || !pathMod || !proc) throw new Error('node fs/path required for CSS audit');
    const css = fsMod.readFileSync(pathMod.resolve(proc.cwd(), 'src', 'index.css'), 'utf8');

    const focus = /\.ov-md-toc-handle:focus-visible\s*\{([^}]*)\}/.exec(css);
    expect(focus?.[1]).toMatch(/outline:\s*2px solid/);

    const coarseRules = /@media \(pointer: coarse\)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/.exec(css);
    const coarse = /(?:^|\})\s*\.ov-md-toc-handle\s*\{([^}]*)\}/.exec(coarseRules?.[1] ?? '');
    expect(coarse?.[1]).toMatch(/inline-size:\s*2\.25rem/);
    expect(coarse?.[1]).toMatch(/block-size:\s*2\.25rem/);

    const print = css.slice(css.indexOf('@media print'));
    for (const selector of [
      '[data-testid="code-outline-panel"]',
      '[data-testid="image-compare-bar"]',
      '[data-testid="text-diff-toolbar"]',
      '[data-testid="pdf-sidebar"]',
      '[data-testid="docx-outline-sidebar"]',
      '[data-testid="pptx-slide-sidebar"]',
      '.ov-md-toc-handle',
    ]) {
      expect(print).toContain(selector);
    }
    expect(print).toMatch(/display:\s*none !important/);
  });
});
