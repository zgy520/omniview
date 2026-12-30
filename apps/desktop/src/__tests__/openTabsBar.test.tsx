import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { createRef, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { OpenTabsBar } from '../components/OpenTabsBar';
import { initI18nWithManifest } from '../i18n';
import type { DocOpenResponse } from '../types/engine';
import { pickerPath, planPinnedTabs, tabDirectoryHints } from '../utils/tabLayout';
import { computeEdgeScrollDelta, computeTabDropTarget } from '../utils/tabReorder';

function makeTab(id: number, title: string, dir = 'D:/docs'): DocOpenResponse {
  const ext = title.includes('.') ? title.slice(title.lastIndexOf('.') + 1) : 'txt';
  return {
    doc_id: id,
    file_id: `tab-${id}`,
    uri: `file:///${dir}/${title}`,
    viewer_kind: 'text',
    capabilities: {
      read: true,
      search: true,
      outline: false,
      text_extract: true,
      edit: false,
      export: false,
    },
    metadata: {
      title,
      mime_or_ext: ext,
      size_bytes: 256,
    },
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    fast_fingerprint: `fp-${id}`,
    canonical_key: `key-${id}`,
    identity_verified: true,
    open_ms: 1,
  };
}

describe('OpenTabsBar overflow scrolling, wheel support, and searchable All-Tabs switcher', () => {
  it('LOG-39 leaves modified Home/End for document commands', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const select = vi.fn();
    render(<I18nextProvider i18n={i18n}><OpenTabsBar
      tabs={[makeTab(1, 'first.log'), makeTab(2, 'second.log')]} activeDocId={1}
      tabMenuOpen={false} tabMenuWrapRef={createRef<HTMLDivElement>()}
      onSelectTab={select} onCloseTab={vi.fn()} onCloseOtherTabs={vi.fn()}
      onCloseAllTabs={vi.fn()} onToggleTabMenu={vi.fn()} onCloseTabMenu={vi.fn()}
      onOpenContextMenu={vi.fn()}
    /></I18nextProvider>);
    const first = screen.getAllByRole('tab')[0];
    first.focus();
    expect(fireEvent.keyDown(first, { key: 'End', ctrlKey: true })).toBe(true);
    expect(select).not.toHaveBeenCalled();
    fireEvent.keyDown(first, { key: 'End' });
    expect(select).toHaveBeenCalledWith(2);
  });

  it('pages without selecting, keeps both arrows at the edges and still supports the wheel', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const tabs = Array.from({ length: 12 }, (_, idx) =>
      makeTab(idx + 1, `document-${idx + 1}.toml`, idx % 2 === 0 ? 'D:/repo/a' : 'D:/repo/b'),
    );
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    const onSelectTab = vi.fn();
    const onCloseTab = vi.fn();
    const onToggleTabMenu = vi.fn();
    const onCloseTabMenu = vi.fn();

    render(
      <I18nextProvider i18n={i18n}>
        <OpenTabsBar
          tabs={tabs}
          activeDocId={12}
          tabMenuOpen={false}
          tabMenuWrapRef={createRef<HTMLDivElement>()}
          onSelectTab={onSelectTab}
          onCloseTab={onCloseTab}
          onCloseOtherTabs={vi.fn()}
          onCloseAllTabs={vi.fn()}
          onToggleTabMenu={onToggleTabMenu}
          onCloseTabMenu={onCloseTabMenu}
          onOpenContextMenu={vi.fn()}
        />
      </I18nextProvider>,
    );

    // No ancestor scrolling; regular viewport is aligned directly.
    expect(scrollIntoViewMock).not.toHaveBeenCalled();

    // Simulate horizontal overflow on the tab strip
    const strip = screen.getByTestId('tab-bar');
    expect(screen.queryByTestId('tab-scroll-left-btn')).toBeNull();
    expect(screen.queryByTestId('tab-scroll-right-btn')).toBeNull();
    Object.defineProperty(strip, 'clientWidth', { value: 400, configurable: true });
    Object.defineProperty(strip, 'scrollWidth', { value: 1600, configurable: true });
    fireEvent.scroll(strip);

    const left = screen.getByRole('button', { name: 'Scroll tabs left' });
    const right = screen.getByRole('button', { name: 'Scroll tabs right' });
    expect(left).toAppearBefore(strip);
    expect(right).toAppearAfter(strip);
    expect(right).toAppearBefore(screen.getByTestId('tab-list-menu-btn'));
    expect(left).toBeDisabled();
    expect(right).toBeEnabled();
    fireEvent.click(right);
    await waitFor(() => expect(strip.scrollLeft).toBe(267));
    expect(strip.scrollLeft).toBeLessThan(400);
    expect(left).toBeEnabled();
    strip.scrollLeft = 1150;
    fireEvent.click(right);
    await waitFor(() => expect(strip.scrollLeft).toBe(1200));
    expect(right).toBeDisabled();
    expect(left).toBeVisible();
    fireEvent.click(left);
    await waitFor(() => expect(strip.scrollLeft).toBe(933));
    expect(right).toBeEnabled();
    expect(onSelectTab).not.toHaveBeenCalled();
    const scrollIndicator = screen.getByTestId('tab-scroll-indicator');
    expect(scrollIndicator).toBeInTheDocument();
    expect(scrollIndicator.className).toContain('top-0');
    expect(scrollIndicator.className).not.toContain('bottom-0');

    // Active tab has clear active attributes and directory-aware tooltip
    const activeTabEl = screen.getByTestId('open-tab-12');
    const inactiveTabEl = screen.getByTestId('open-tab-1');
    expect(activeTabEl).toHaveAttribute('data-active', 'true');
    expect(activeTabEl.className).toContain('ov-tab-active');
    expect(inactiveTabEl).toHaveAttribute('data-active', 'false');
    expect(inactiveTabEl.className).not.toContain('ov-tab-active');
    const activeTabBtn = activeTabEl.querySelector('button');
    expect(activeTabBtn).toHaveAttribute('role', 'tab');
    expect(activeTabBtn).toHaveAttribute('aria-selected', 'true');
    expect(activeTabBtn?.getAttribute('title')).toContain('document-12.toml');
    expect(activeTabBtn?.getAttribute('title')).toMatch(/D:[\\/]repo[\\/]b/);

    // Vertical mouse wheel over tab bar scrolls horizontally
    strip.scrollLeft = 100;
    fireEvent.wheel(strip, { deltaY: 120, deltaX: 0 });
    await waitFor(() => expect(strip.scrollLeft).toBe(220));

    // Count trigger shows total open tabs count
    expect(screen.getByTestId('tab-list-menu-btn')).toHaveTextContent('12');

    // Full-height hitbox & edge click fallback: clicking inner button or outer tab edge switches tab; close button does not trigger switch
    expect(activeTabBtn).toHaveClass('h-full', 'ps-2.5');
    fireEvent.click(inactiveTabEl);
    expect(onSelectTab).toHaveBeenCalledWith(1);
    onSelectTab.mockClear();
    const closeBtn = inactiveTabEl.querySelectorAll('button')[1];
    fireEvent.click(closeBtn);
    expect(onCloseTab).toHaveBeenCalledWith(1);
    expect(onSelectTab).not.toHaveBeenCalled();
  });

  it('provides searchable All-Tabs popover with directory subtitles, instant selection, and per-tab close', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const tabs = [
      makeTab(1, 'Cargo.toml', 'D:/repo/core'),
      makeTab(2, 'pom.xml', 'D:/repo/java'),
      makeTab(3, '.gitignore', 'D:/repo/core'),
      makeTab(4, 'README.md', 'D:/repo/docs'),
      makeTab(5, 'config.yaml', 'D:/repo/deploy'),
      makeTab(6, 'notes.txt', 'D:/repo/notes'),
    ];
    const onSelectTab = vi.fn();
    const onCloseTab = vi.fn();
    const onCloseTabMenu = vi.fn();

    render(
      <I18nextProvider i18n={i18n}>
        <OpenTabsBar
          tabs={tabs}
          activeDocId={1}
          tabMenuOpen={true}
          tabMenuWrapRef={createRef<HTMLDivElement>()}
          onSelectTab={onSelectTab}
          onCloseTab={onCloseTab}
          onCloseOtherTabs={vi.fn()}
          onCloseAllTabs={vi.fn()}
          onToggleTabMenu={vi.fn()}
          onCloseTabMenu={onCloseTabMenu}
          onOpenContextMenu={vi.fn()}
        />
      </I18nextProvider>,
    );

    expect(screen.getByTestId('tab-overflow-popover')).toBeInTheDocument();
    const filterInput = screen.getByTestId('tab-list-filter-input');

    // Filter by directory name (`deploy`) -> narrows to config.yaml
    fireEvent.change(filterInput, { target: { value: 'deploy' } });
    expect(screen.getByTestId('tab-list-item-5')).toBeInTheDocument();
    expect(screen.queryByTestId('tab-list-item-1')).not.toBeInTheDocument();

    // Pressing Enter selects first matching tab and closes popover
    fireEvent.keyDown(filterInput, { key: 'Enter' });
    expect(onSelectTab).toHaveBeenCalledWith(5);
    expect(onCloseTabMenu).toHaveBeenCalled();

    // Clear filter and close a specific tab directly from the list
    fireEvent.change(filterInput, { target: { value: '' } });
    fireEvent.click(screen.getByTestId('tab-list-close-2'));
    expect(onCloseTab).toHaveBeenCalledWith(2);
  });

  it('re-aligns the selected regular tab if its measured right edge is clipped', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const tabs = Array.from({ length: 12 }, (_, idx) =>
      makeTab(idx + 1, idx === 11 ? 'media_av_sample.epub' : `doc-${idx + 1}.epub`),
    );

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <OpenTabsBar
          tabs={tabs.slice(0, 11)}
          activeDocId={11}
          tabMenuOpen={false}
          tabMenuWrapRef={createRef<HTMLDivElement>()}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onCloseOtherTabs={vi.fn()}
          onCloseAllTabs={vi.fn()}
          onToggleTabMenu={vi.fn()}
          onCloseTabMenu={vi.fn()}
          onOpenContextMenu={vi.fn()}
        />
      </I18nextProvider>,
    );

    const strip = screen.getByTestId('tab-bar');
    Object.defineProperty(strip, 'clientWidth', { value: 900, configurable: true });
    Object.defineProperty(strip, 'scrollWidth', { value: 1600, configurable: true });
    strip.scrollLeft = 670; // 30px short of max scroll (700)

    rerender(
      <I18nextProvider i18n={i18n}>
        <OpenTabsBar
          tabs={tabs}
          activeDocId={12}
          tabMenuOpen={false}
          tabMenuWrapRef={createRef<HTMLDivElement>()}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onCloseOtherTabs={vi.fn()}
          onCloseAllTabs={vi.fn()}
          onToggleTabMenu={vi.fn()}
          onCloseTabMenu={vi.fn()}
          onOpenContextMenu={vi.fn()}
        />
      </I18nextProvider>,
    );

    const activeTabEl = screen.getByTestId('open-tab-12');
    vi.spyOn(strip, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 900,
      top: 0,
      bottom: 36,
      width: 900,
      height: 36,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(activeTabEl, 'getBoundingClientRect').mockImplementation(() => {
      const shift = 700 - strip.scrollLeft;
      return {
        left: 720 + shift,
        right: 900 + shift,
        top: 0,
        bottom: 36,
        width: 180,
        height: 36,
        x: 720 + shift,
        y: 0,
        toJSON: () => ({}),
      };
    });

    fireEvent.scroll(strip);
    await new Promise((r) => setTimeout(r, 30));
    expect(strip.scrollLeft).toBe(700);
  });
});

function mockRect(left: number, right: number): DOMRect {
  return {
    left,
    right,
    top: 0,
    bottom: 36,
    width: right - left,
    height: 36,
    x: left,
    y: 0,
    toJSON: () => ({}),
  };
}

function dispatchPointer(
  target: Element | Node | Document | Window,
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
  clientX: number,
  clientY: number,
  button = 0,
) {
  fireEvent(
    target,
    new MouseEvent(type, { bubbles: true, cancelable: true, button, clientX, clientY }),
  );
}

describe('tabReorder geometry helpers and OpenTabsBar drag-to-reorder', () => {
  it('computes LTR and RTL drop slots, no-op zones, and edge scroll deltas', () => {
    const ltrRects = [
      { docId: 1, left: 0, right: 100 },
      { docId: 2, left: 100, right: 200 },
      { docId: 3, left: 200, right: 300 },
    ];

    // Dragging tab 0 onto right half of tab 1 -> insertSlot 2, targetIndex 1
    expect(
      computeTabDropTarget({
        rects: ltrRects,
        fromIndex: 0,
        clientX: 175,
        stripLeft: 0,
        stripRight: 400,
      }),
    ).toEqual({ insertSlot: 2, targetIndex: 1, indicatorOffsetPx: 199 });

    // Dragging tab 0 onto left half of tab 1 -> adjacent no-op (insertSlot === 1)
    expect(
      computeTabDropTarget({
        rects: ltrRects,
        fromIndex: 0,
        clientX: 120,
        stripLeft: 0,
        stripRight: 400,
      }),
    ).toBeNull();

    // Dragging tab 2 onto far left -> insertSlot 0, targetIndex 0, clamped at 0
    expect(
      computeTabDropTarget({
        rects: ltrRects,
        fromIndex: 2,
        clientX: -10,
        stripLeft: 0,
        stripRight: 400,
      }),
    ).toEqual({ insertSlot: 0, targetIndex: 0, indicatorOffsetPx: 0 });

    // RTL ordering: tab 0 is rightmost (300..400), tab 1 is 200..300, tab 2 is 100..200
    const rtlRects = [
      { docId: 1, left: 300, right: 400 },
      { docId: 2, left: 200, right: 300 },
      { docId: 3, left: 100, right: 200 },
    ];
    // Dragging tab 0 (rightmost) past midpoint of tab 1 toward left half (clientX=225) -> insertSlot 2, targetIndex 1
    expect(
      computeTabDropTarget({
        rects: rtlRects,
        fromIndex: 0,
        clientX: 225,
        stripLeft: 0,
        stripRight: 400,
        isRtl: true,
      }),
    ).toEqual({ insertSlot: 2, targetIndex: 1, indicatorOffsetPx: 199 });

    // Edge scroll zones
    expect(computeEdgeScrollDelta(180, 0, 400)).toBe(0);
    expect(computeEdgeScrollDelta(0, 0, 400)).toBe(-12);
    expect(computeEdgeScrollDelta(400, 0, 400)).toBe(12);
    expect(computeEdgeScrollDelta(10, 0, 50)).toBe(0);
  });

  it('reorders tabs after/before target, respects 5px threshold, preserves selection on drag, and cancels on Escape', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const tabs = [
      makeTab(1, 'A.txt'),
      makeTab(2, 'B.txt'),
      makeTab(3, 'C.txt'),
    ];
    const onSelectTab = vi.fn();
    const onReorderTab = vi.fn();

    render(
      <I18nextProvider i18n={i18n}>
        <OpenTabsBar
          tabs={tabs}
          activeDocId={2}
          tabMenuOpen={false}
          tabMenuWrapRef={createRef<HTMLDivElement>()}
          onSelectTab={onSelectTab}
          onCloseTab={vi.fn()}
          onReorderTab={onReorderTab}
          onCloseOtherTabs={vi.fn()}
          onCloseAllTabs={vi.fn()}
          onToggleTabMenu={vi.fn()}
          onCloseTabMenu={vi.fn()}
          onOpenContextMenu={vi.fn()}
        />
      </I18nextProvider>,
    );

    const strip = screen.getByTestId('tab-bar');
    const tabA = screen.getByTestId('open-tab-1');
    const tabB = screen.getByTestId('open-tab-2');
    const tabC = screen.getByTestId('open-tab-3');

    vi.spyOn(strip, 'getBoundingClientRect').mockReturnValue(mockRect(0, 400));
    vi.spyOn(tabA, 'getBoundingClientRect').mockReturnValue(mockRect(0, 100));
    vi.spyOn(tabB, 'getBoundingClientRect').mockReturnValue(mockRect(100, 200));
    vi.spyOn(tabC, 'getBoundingClientRect').mockReturnValue(mockRect(200, 300));

    // 1. Drag inactive tab A onto right half of tab B -> inserts after B (targetIndex 1)
    dispatchPointer(tabA, 'pointerdown', 40, 16);
    dispatchPointer(window, 'pointermove', 175, 16);
    expect(tabA).toHaveAttribute('data-dragging', 'true');
    const indicator1 = screen.getByTestId('tab-drop-indicator');
    expect(indicator1).toHaveAttribute('data-insert-slot', '2');
    dispatchPointer(window, 'pointerup', 175, 16);
    // Synthetic click immediately following drag is swallowed so activeDocId is not changed
    fireEvent.click(tabA);
    expect(onReorderTab).toHaveBeenCalledWith(1, 1);
    expect(onSelectTab).not.toHaveBeenCalled();
    expect(screen.queryByTestId('tab-drop-indicator')).not.toBeInTheDocument();

    // After the micro-tick expires, clicking tab A normally selects it
    await new Promise((r) => setTimeout(r, 10));
    fireEvent.click(tabA);
    expect(onSelectTab).toHaveBeenCalledWith(1);

    onReorderTab.mockClear();
    onSelectTab.mockClear();

    // 2. Drag tab C onto left half of tab B -> inserts before B (targetIndex 1)
    dispatchPointer(tabC, 'pointerdown', 240, 16);
    dispatchPointer(window, 'pointermove', 125, 16);
    expect(screen.getByTestId('tab-drop-indicator')).toHaveAttribute('data-insert-slot', '1');
    dispatchPointer(window, 'pointerup', 125, 16);
    expect(onReorderTab).toHaveBeenCalledWith(3, 1);

    onReorderTab.mockClear();

    // 3. Drag tab C to far left -> targetIndex 0; drag tab A to far right -> targetIndex 2
    dispatchPointer(tabC, 'pointerdown', 240, 16);
    dispatchPointer(window, 'pointermove', 10, 16);
    expect(screen.getByTestId('tab-drop-indicator')).toHaveAttribute('data-insert-slot', '0');
    dispatchPointer(window, 'pointerup', 10, 16);
    expect(onReorderTab).toHaveBeenCalledWith(3, 0);

    onReorderTab.mockClear();
    dispatchPointer(tabA, 'pointerdown', 40, 16);
    dispatchPointer(window, 'pointermove', 290, 16);
    expect(screen.getByTestId('tab-drop-indicator')).toHaveAttribute('data-insert-slot', '3');
    dispatchPointer(window, 'pointerup', 290, 16);
    expect(onReorderTab).toHaveBeenCalledWith(1, 2);

    onReorderTab.mockClear();

    // 4. Movement < 5px does not enter drag state; click selects normally
    dispatchPointer(tabA, 'pointerdown', 40, 16);
    dispatchPointer(window, 'pointermove', 43, 17);
    expect(tabA).not.toHaveAttribute('data-dragging');
    expect(screen.queryByTestId('tab-drop-indicator')).not.toBeInTheDocument();
    dispatchPointer(window, 'pointerup', 43, 17);
    fireEvent.click(tabA);
    expect(onReorderTab).not.toHaveBeenCalled();
    expect(onSelectTab).toHaveBeenCalledWith(1);

    onReorderTab.mockClear();

    // 5. Pointer down on close button does not initiate drag
    const closeBtn = tabA.querySelectorAll('button')[1];
    dispatchPointer(closeBtn, 'pointerdown', 90, 16);
    dispatchPointer(window, 'pointermove', 250, 16);
    expect(tabA).not.toHaveAttribute('data-dragging');
    dispatchPointer(window, 'pointerup', 250, 16);
    expect(onReorderTab).not.toHaveBeenCalled();

    // 6. Dropping on adjacent no-op half hides indicator and does not reorder
    dispatchPointer(tabA, 'pointerdown', 40, 16);
    dispatchPointer(window, 'pointermove', 120, 16);
    expect(tabA).toHaveAttribute('data-dragging', 'true');
    expect(screen.queryByTestId('tab-drop-indicator')).not.toBeInTheDocument();
    dispatchPointer(window, 'pointerup', 120, 16);
    expect(onReorderTab).not.toHaveBeenCalled();

    // 7. Escape cancels an active drag
    dispatchPointer(tabA, 'pointerdown', 40, 16);
    dispatchPointer(window, 'pointermove', 260, 16);
    expect(screen.getByTestId('tab-drop-indicator')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(tabA).not.toHaveAttribute('data-dragging');
    expect(screen.queryByTestId('tab-drop-indicator')).not.toBeInTheDocument();
    dispatchPointer(window, 'pointerup', 260, 16);
    expect(onReorderTab).not.toHaveBeenCalled();
  });

  it('does not initiate drag when only a single tab is open', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const onReorderTab = vi.fn();

    render(
      <I18nextProvider i18n={i18n}>
        <OpenTabsBar
          tabs={[makeTab(1, 'Solo.txt')]}
          activeDocId={1}
          tabMenuOpen={false}
          tabMenuWrapRef={createRef<HTMLDivElement>()}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onReorderTab={onReorderTab}
          onCloseOtherTabs={vi.fn()}
          onCloseAllTabs={vi.fn()}
          onToggleTabMenu={vi.fn()}
          onCloseTabMenu={vi.fn()}
          onOpenContextMenu={vi.fn()}
        />
      </I18nextProvider>,
    );

    const tab = screen.getByTestId('open-tab-1');
    dispatchPointer(tab, 'pointerdown', 20, 16);
    dispatchPointer(window, 'pointermove', 120, 16);
    expect(tab).not.toHaveAttribute('data-dragging');
    dispatchPointer(window, 'pointerup', 120, 16);
    expect(onReorderTab).not.toHaveBeenCalled();
  });
});


describe('TAB-01/02 pinned partition and searchable overflow', () => {
  const props = () => ({
    tabMenuWrapRef: createRef<HTMLDivElement>(), onSelectTab: vi.fn(), onCloseTab: vi.fn(),
    onCloseOtherTabs: vi.fn(), onCloseAllTabs: vi.fn(), onToggleTabMenu: vi.fn(),
    onCloseTabMenu: vi.fn(), onOpenContextMenu: vi.fn(),
  });
  it('five pinned files stay in a separate non-scrolling group while fifty ordinary files scroll', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const tabs = Array.from({ length: 55 }, (_, i) => makeTab(i + 1, `long-document-${i+1}.pdf`));
    const p = props();
    const node = (activeDocId: number) => <I18nextProvider i18n={i18n}><OpenTabsBar
      {...p} tabs={tabs} pinnedDocIds={[1,2,3,4,5]} activeDocId={activeDocId} tabMenuOpen={false} /></I18nextProvider>;
    const { rerender } = render(node(55));
    const pin = screen.getByTestId('pinned-tab-zone');
    const strip = screen.getByTestId('tab-bar');
    expect(within(pin).getAllByRole('tab')).toHaveLength(5);
    expect(within(strip).getAllByRole('tab')).toHaveLength(50);
    expect(strip.contains(screen.getByTestId('open-tab-1'))).toBe(false);
    Object.defineProperty(strip, 'clientWidth', { value: 700, configurable: true });
    Object.defineProperty(strip, 'scrollWidth', { value: 5000, configurable: true });
    strip.scrollLeft = 2700;
    fireEvent.wheel(strip, { deltaY: 100 });
    await waitFor(() => expect(strip.scrollLeft).toBe(2800));
    rerender(node(1));
    expect(strip.scrollLeft).toBe(2800);
    expect(screen.getByTestId('open-tab-1')).toHaveAttribute('data-active', 'true');
    expect(pin.scrollLeft).toBe(0);
    expect(pin).toAppearBefore(screen.getByTestId('tab-scroll-left-btn'));
    expect(screen.getByTestId('tab-scroll-left-btn')).toAppearBefore(strip);
    fireEvent.click(screen.getByTestId('tab-scroll-right-btn'));
    await waitFor(() => expect(strip.scrollLeft).toBeGreaterThan(2800));
    expect(pin.scrollLeft).toBe(0);
    expect(p.onSelectTab).not.toHaveBeenCalled();
  });
  it('keeps the distinguishing suffix, shortest unique parent and duplicate number without leaking private paths', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const title = 'payment-service-2026-12-25.log';
    const tabs = [makeTab(1, title, 'D:/work/dev/logs'), makeTab(2, title, 'D:/work/prod/logs'),
      makeTab(3, title, 'D:/work/dev/logs'), makeTab(4, title, 'D:/work/staging')];
    const node = (showFilePaths: boolean) => <I18nextProvider i18n={i18n}><OpenTabsBar {...props()}
      tabs={tabs} activeDocId={1} tabMenuOpen={false} showFilePaths={showFilePaths} /></I18nextProvider>;
    const { rerender } = render(node(true));
    const first = screen.getByTestId('open-tab-1');
    expect(first.querySelector('.ov-tab-suffix')).toHaveTextContent('25.log');
    expect(first.querySelector('.ov-tab-hint')).toHaveTextContent(/^dev\/logs$/);
    expect(screen.getByTestId('open-tab-2')).toHaveTextContent('prod/logs');
    expect(screen.getByTestId('open-tab-4').querySelector('.ov-tab-hint')).toHaveTextContent(/^staging$/);
    expect(screen.getByTestId('open-tab-duplicate-badge-3')).toHaveTextContent('#2');
    rerender(node(false));
    expect(screen.getByTestId('tab-bar').innerHTML).not.toMatch(/work|staging|dev\/logs|prod\/logs/);
    expect(within(first).getByRole('tab')).toHaveAttribute('title', title);
  });

  it('preserves distinguishing parents and search hits before optional path context', () => {
    const prefix = 'D:/workspace/benchmark/very-long-shared-prefix';
    const names = ['alpha', 'bravo'];
    const tabs = names.map((name, i) => makeTab(i + 1, 'README.md', `${prefix}/${name}/src/docs`));
    const hints = tabDirectoryHints(tabs);
    tabs.forEach((tab, i) => {
      const suffix = `${names[i]}\\src\\docs`;
      const path = `${prefix.replaceAll('/', '\\')}\\${suffix}`;
      const fit = (width: number, terms: string[]) => pickerPath(path, hints.get(tab.uri), terms, s => s.length <= width)
        .map(p => p.text).join('');
      expect(fit(100, [])).toBe(path);
      expect(fit(18, [])).toBe(`…\\${suffix}`);
      expect(fit(30, ['benchmark'])).toBe(`…\\benchmark\\…\\${suffix}`);
    });
    expect(pickerPath('/opt/reports', undefined, [], () => true).map(p => p.text).join('')).toBe('/opt/reports');
  });

  it('keeps an internal difference and query inside a long directory without splitting graphemes', () => {
    const names = ['👨‍💻', '👨‍🔬'].map(icon => `${'项目'.repeat(30)}${icon}${'迭代'.repeat(12)}beta${'归档'.repeat(20)}`);
    const tabs = names.map((name, i) => makeTab(i + 1, 'README.md', `D:/work/${name}/docs`));
    const hints = tabDirectoryHints(tabs);
    const rows = names.map((name, i) => pickerPath(`D:\\work\\${name}\\docs`, hints.get(tabs[i].uri), ['beta'],
      text => [...text].length <= 42).map(p => p.text).join(''));
    expect(rows[0]).toMatch(/👨‍💻.*beta.*档\\docs$/);
    expect(rows[1]).toMatch(/👨‍🔬.*beta.*档\\docs$/);
    for (const row of rows) expect([...row].length).toBeLessThanOrEqual(42);
  });

  it('distinguishes picker rows and removes paths, tooltips and matches in privacy mode', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const p = props();
    const tabs = ['项目甲', '项目乙', '项目乙'].map((name, i) => makeTab(i + 1, 'README.md', `D:/work/${name}/src/docs`));
    const node = (showFilePaths: boolean) => <I18nextProvider i18n={i18n}><OpenTabsBar {...p}
      tabs={tabs} activeDocId={1} tabMenuOpen showFilePaths={showFilePaths} /></I18nextProvider>;
    const { rerender } = render(node(true));
    const input = screen.getByTestId('tab-list-filter-input');
    fireEvent.change(input, { target: { value: 'READ' } });
    const second = screen.getByTestId('tab-list-item-2');
    expect(second.querySelector('.ov-picker-directory .font-semibold')).toHaveTextContent('项目乙');
    expect(second.querySelector('button')).toHaveAttribute('title', 'D:\\work\\项目乙\\src\\docs\\README.md');
    expect(second.querySelector('button')).toHaveAccessibleName(/README\.md.*D:\\work\\项目乙\\src\\docs/);
    expect(screen.getByTestId('tab-list-duplicate-badge-3')).toHaveTextContent('#2');
    fireEvent.change(input, { target: { value: 'work read' } });
    expect(second.querySelector('.ov-picker-directory .font-semibold')).toHaveTextContent('work');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(p.onSelectTab).toHaveBeenCalledWith(2);
    rerender(node(false));
    expect(screen.queryByTestId('tab-list-item-2')).toBeNull();
    fireEvent.change(input, { target: { value: 'read' } });
    expect(screen.getByTestId('tab-overflow-popover').innerHTML).not.toMatch(/work|项目|src\\docs/);
    expect(screen.getByTestId('tab-list-item-2').querySelector('button')).toHaveAttribute('title', 'README.md');
  });

  it('repeats only while held, with no extra page on release or continued scrolling after blur', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const p = props();
    const tabs = Array.from({ length: 20 }, (_, i) => makeTab(i + 1, `document-${i}.txt`));
    render(<I18nextProvider i18n={i18n}><OpenTabsBar {...p} tabs={tabs}
      activeDocId={1} tabMenuOpen={false} /></I18nextProvider>);
    const strip = screen.getByTestId('tab-bar');
    Object.defineProperties(strip, { clientWidth: { value: 400 }, scrollWidth: { value: 2000 } });
    fireEvent.scroll(strip);
    const right = screen.getByTestId('tab-scroll-right-btn');
    vi.useFakeTimers();
    try {
      const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
      dispatchPointer(right, 'pointerdown', 0, 0);
      advance(400);
      const first = strip.scrollLeft;
      expect(first).toBeGreaterThan(0);
      advance(250);
      const held = strip.scrollLeft;
      expect(held).toBeGreaterThan(first);
      dispatchPointer(right, 'pointerup', 0, 0);
      fireEvent.click(right, { detail: 1 });
      advance(500);
      expect(strip.scrollLeft).toBe(held);
      dispatchPointer(right, 'pointerdown', 0, 0);
      fireEvent.blur(window);
      advance(500);
      expect(strip.scrollLeft).toBe(held);
      dispatchPointer(right, 'pointerdown', 0, 0);
      dispatchPointer(right, 'pointercancel', 0, 0);
      advance(500);
      expect(strip.scrollLeft).toBe(held);
      expect(p.onSelectTab).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses physical arrow directions for a mixed RTL strip and reveals the selected folder', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const p = props(), selectDirectory = vi.fn();
    const tabs = Array.from({ length: 8 }, (_, i) => makeTab(i + 1, `file-${i}.txt`));
    const node = (folder: boolean) => <I18nextProvider i18n={i18n}><OpenTabsBar {...p} tabs={tabs}
      directoryTabs={[{ viewId: 'reports', uri: 'file:///D:/reports/' }]} tabMenuOpen={false}
      activeDocId={folder ? null : 1} activeDirectoryViewId={folder ? 'reports' : null}
      onSelectDirectoryTab={selectDirectory} /></I18nextProvider>;
    const previous = document.documentElement.dir;
    document.documentElement.dir = 'rtl';
    try {
      const { rerender } = render(node(false));
      const strip = screen.getByTestId('tab-bar');
      Object.defineProperties(strip, { clientWidth: { value: 400 }, scrollWidth: { value: 900 } });
      fireEvent.scroll(strip);
      const right = screen.getByTestId('tab-scroll-right-btn');
      const left = screen.getByTestId('tab-scroll-left-btn');
      // RTL flex flow puts the first child on the physical right.
      expect(right).toAppearBefore(strip);
      expect(left).toAppearAfter(strip);
      expect(right).toBeDisabled();
      fireEvent.click(left);
      await waitFor(() => expect(strip.scrollLeft).toBe(-300));
      fireEvent.click(right);
      await waitFor(() => expect(strip.scrollLeft).toBe(0));
      expect(selectDirectory).not.toHaveBeenCalled();
      expect(p.onSelectTab).not.toHaveBeenCalled();
      vi.spyOn(strip, 'getBoundingClientRect').mockReturnValue(mockRect(0, 400));
      vi.spyOn(screen.getByTestId('directory-tab-reports'), 'getBoundingClientRect')
        .mockImplementation(() => mockRect(-500 - strip.scrollLeft, -400 - strip.scrollLeft));
      rerender(node(true));
      expect(strip.scrollLeft).toBe(-500);
      expect(left).toBeDisabled();
      expect(right).toBeEnabled();
    } finally {
      document.documentElement.dir = previous;
    }
  });

  it('accumulates clicks, reverses from the visible position and yields to native trackpad input', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const tabs = Array.from({ length: 20 }, (_, i) => makeTab(i + 1, `document-${i}.txt`));
    render(<I18nextProvider i18n={i18n}><OpenTabsBar {...props()} tabs={tabs}
      activeDocId={1} tabMenuOpen={false} /></I18nextProvider>);
    const strip = screen.getByTestId('tab-bar');
    Object.defineProperties(strip, { clientWidth: { value: 400 }, scrollWidth: { value: 2000 } });
    fireEvent.scroll(strip);
    const right = screen.getByTestId('tab-scroll-right-btn');
    vi.useFakeTimers();
    try {
      const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
      fireEvent.click(right);
      advance(48);
      expect(strip.scrollLeft).toBeGreaterThan(0);
      expect(strip.scrollLeft).toBeLessThan(300);
      fireEvent.click(right);
      advance(200);
      expect(strip.scrollLeft).toBe(600);
      fireEvent.wheel(strip, { deltaY: 120 });
      advance(32);
      const atTurn = strip.scrollLeft;
      fireEvent.wheel(strip, { deltaY: -120 });
      advance(32);
      expect(strip.scrollLeft).toBeLessThan(atTurn);
      expect(fireEvent.wheel(strip, { deltaX: 10, deltaY: 1 })).toBe(true);
      const stopped = strip.scrollLeft;
      advance(250);
      expect(strip.scrollLeft).toBe(stopped);
      vi.stubGlobal('matchMedia', () => ({ matches: true }));
      fireEvent.click(right);
      expect(strip.scrollLeft).toBeCloseTo(stopped + 300);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('bounded pinned overflow keeps the selected pinned instance and exposes hidden pins', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const tabs = Array.from({ length: 20 }, (_, i) => makeTab(i + 1, `doc-${i+1}.pdf`));
    tabs[0] = makeTab(1, 'README.md', 'D:/work/dev/docs');
    tabs[1] = makeTab(2, 'README.md', 'D:/work/prod/docs');
    const p = props();
    const pinnedDocIds = Array.from({length:12},(_,i)=>i+1);
    function Harness() {
      const [open,setOpen] = useState(false);
      return <I18nextProvider i18n={i18n}><OpenTabsBar {...p} tabs={tabs}
        pinnedDocIds={pinnedDocIds} activeDocId={12} tabMenuOpen={open}
        onToggleTabMenu={()=>setOpen(v=>!v)} onCloseTabMenu={()=>setOpen(false)}/></I18nextProvider>;
    }
    render(<Harness/>);
    expect(within(screen.getByTestId('pinned-tab-zone')).getByRole('tab',{name:/doc-12/})).toBeVisible();
    const overflow = screen.getByTestId('pinned-tab-overflow-btn');
    expect(overflow.textContent).toMatch(/^\+\d+/);
    fireEvent.click(overflow);
    expect(screen.getByTestId('tab-overflow-popover')).toBeVisible();
    expect(screen.getByTestId('tab-list-item-12')).toBeVisible();
    expect(screen.getByTestId('tab-list-item-2').querySelector('.ov-picker-directory .font-semibold')).toHaveTextContent('prod');
    expect(screen.queryByTestId('tab-list-item-13')).toBeNull();
    const input = screen.getByTestId('tab-list-filter-input');
    fireEvent.change(input,{target:{value:'doc-11.pdf'}});
    fireEvent.keyDown(input,{key:'Enter'});
    expect(p.onSelectTab).toHaveBeenCalledWith(11);
    expect(screen.queryByTestId('tab-overflow-popover')).toBeNull();
  });

  it('one picker search and keyboard path works for directory and document matches', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const p = props(), selectDirectory = vi.fn();
    render(<I18nextProvider i18n={i18n}><OpenTabsBar {...p}
      tabs={[makeTab(1,'notes.pdf')]} directoryTabs={[{viewId:'folder',uri:'file:///D:/reports/'}]}
      activeDocId={1} tabMenuOpen onSelectDirectoryTab={selectDirectory}/></I18nextProvider>);
    const input=screen.getByTestId('tab-list-filter-input');
    fireEvent.change(input,{target:{value:'reports'}});
    expect(screen.getByTestId('tab-list-directory-folder')).toBeVisible();
    expect(screen.queryByText('No matching files')).toBeNull();
    fireEvent.keyDown(input,{key:'Enter'});
    expect(selectDirectory).toHaveBeenCalledWith('folder');
    expect(p.onSelectTab).not.toHaveBeenCalled();
  });

  it('groups each open view once, ranks direct matches ahead of initials and excludes private directories', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const p = props();
    const tabs = [makeTab(1, 'config.json', 'D:/secret'), makeTab(2, 'payment-service.log'),
      makeTab(3, 'psl'), makeTab(4, 'notes.md')];
    const node = (showFilePaths: boolean) => <I18nextProvider i18n={i18n}><OpenTabsBar {...p}
      tabs={tabs} pinnedDocIds={[1]} activeDocId={2} tabMenuOpen showFilePaths={showFilePaths}
      recentViews={[{kind:'document',docId:2},{kind:'document',docId:1},{kind:'directory',viewId:'d'}]}
      directoryTabs={[{viewId:'d',uri:'file:///D:/secret/reports/'}]} /></I18nextProvider>;
    const { rerender } = render(node(true));
    const input = screen.getByTestId('tab-list-filter-input');
    expect(input).toHaveFocus();
    expect(screen.getByTestId('tab-list-item-1')).toAppearBefore(screen.getByText('Recently used tabs'));
    expect(screen.queryByTestId('tab-list-close-1')).toBeNull();
    expect(screen.getByTestId('tab-list-item-2')).toHaveAttribute('data-highlighted','true');
    expect(screen.getByTestId('tab-list-directory-d')).toAppearBefore(screen.getByTestId('tab-list-item-3'));
    fireEvent.change(input, {target:{value:'PSL'}});
    expect(screen.getByTestId('tab-list-item-3')).toAppearBefore(screen.getByTestId('tab-list-item-2'));
    fireEvent.keyDown(input, {key:'Enter',isComposing:true});
    expect(p.onSelectTab).not.toHaveBeenCalled();
    fireEvent.keyDown(input, {key:'ArrowDown'});
    fireEvent.keyDown(input, {key:'Enter'});
    expect(p.onSelectTab).toHaveBeenCalledWith(2);
    fireEvent.change(input, {target:{value:'secret cfg'}});
    expect(screen.getByTestId('tab-list-item-1')).toBeInTheDocument();
    rerender(node(false));
    fireEvent.change(input, {target:{value:'secret'}});
    expect(screen.queryByTestId('tab-list-item-1')).toBeNull();
    expect(screen.queryByTestId('tab-list-directory-d')).toBeNull();
  });

  it('pin budget is bounded in a narrow viewport and active pin is preferentially reachable', () => {
    const refs=Array.from({length:25},(_,i)=>({kind:'document' as const,docId:i+1}));
    const plan=planPinnedTabs(refs,800,refs[24]);
    expect(plan.visible).toContainEqual(refs[24]);
    expect(plan.visible.length*(plan.width+2)+50).toBeLessThanOrEqual(800*.4);
    expect(plan.hidden.length+plan.visible.length).toBe(25);
    expect(planPinnedTabs(refs,220,refs[24]).hidden.length).toBe(25);
  });

  it('tab overflow popover exposes combobox/listbox ARIA and traps Tab focus inside', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const p = props();
    const tabs = [makeTab(1, 'alpha.txt'), makeTab(2, 'beta.txt'), makeTab(3, 'gamma.txt')];
    render(
      <I18nextProvider i18n={i18n}>
        <OpenTabsBar {...p} tabs={tabs} activeDocId={1} tabMenuOpen />
      </I18nextProvider>,
    );
    const popover = screen.getByTestId('tab-overflow-popover');
    expect(popover).toHaveAttribute('aria-modal', 'true');
    const input = screen.getByTestId('tab-list-filter-input');
    expect(input).toHaveAttribute('role', 'combobox');
    expect(input).toHaveAttribute('aria-expanded', 'true');
    expect(input).toHaveAttribute('aria-autocomplete', 'list');
    const listboxId = input.getAttribute('aria-controls');
    expect(listboxId).toBeTruthy();
    const listbox = document.getElementById(listboxId!);
    expect(listbox).toHaveAttribute('role', 'listbox');
    const options = within(listbox!).getAllByRole('option');
    expect(options).toHaveLength(3);
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0].id);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1].id);
    expect(options[1]).toHaveAttribute('aria-selected', 'true');

    // Shift+Tab from first focusable wraps to last focusable inside popover
    const buttons = Array.from(popover.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])'));
    const last = buttons[buttons.length - 1];
    input.focus();
    fireEvent.keyDown(input, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(input).toHaveFocus();
  });
});
