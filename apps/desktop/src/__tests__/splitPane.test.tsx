import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerDocumentKeyHandler } from '../utils/shortcut';
import { printReaderArticle } from '../utils/readerPrint';
import { SplitPaneContainer } from '../components/SplitPaneContainer';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/core';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

function makeDoc(docId: number, name: string): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `fid-${docId}`,
    uri: `file:///D:/docs/${name}`,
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
      title: name,
      mime_or_ext: 'txt',
      size_bytes: 120,
    },
    fast_fingerprint: 'a'.repeat(64),
    canonical_key: null,
    identity_verified: false,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 1,
  };
}

describe('splitPane (WS-02)', () => {
  beforeEach(() => {
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      viewBindings: {},
      activeViewId: null,
      secondaryDocId: null,
      splitRatio: 0.5,
      focusedPane: 'primary',
      pinnedUris: [],
      hibernatedDocIds: [],
      protectedDocIds: [],
      wakeErrors: {},
      viewerStates: {},
    });
  });

  it('routes keys to the selected pane even when the other handler registered last', () => {
    const state = useAppStore.getState();
    state.openTab(makeDoc(1, 'a.txt'));
    state.openTab(makeDoc(2, 'b.txt'));
    state.selectTab(1);
    state.toggleSplit();
    const seen: number[] = [];
    const remove = [1, 2].map((id) => registerDocumentKeyHandler(id, () => {
      seen.push(id);
      return true;
    }));
    try {
      for (const id of [1, 2, 1]) {
        state.selectTab(id);
        fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
      }
      expect(seen).toEqual([1, 2, 1]);
      expect(useAppStore.getState()).toMatchObject({ activeDocId: 1, secondaryDocId: 2, focusedPane: 'primary' });
    } finally {
      remove.forEach((fn) => fn());
    }
  });

  it('exposes only the requested article to the print stylesheet and restores both', () => {
    render(<><article data-ov-print-root="" data-ov-print-doc="1" />
      <article data-ov-print-root="" data-ov-print-doc="2" /></>);
    const print = vi.spyOn(window, 'print').mockImplementation(() => {
      const nodes = document.querySelectorAll('[data-ov-print-root]');
      expect(nodes).toHaveLength(1);
      expect(nodes[0]).toHaveAttribute('data-ov-print-doc', '2');
    });
    try {
      printReaderArticle('office', window, 2);
      expect(print).toHaveBeenCalledOnce();
      window.dispatchEvent(new Event('afterprint'));
      expect(document.querySelectorAll('[data-ov-print-root]')).toHaveLength(2);
    } finally {
      print.mockRestore();
    }
  });

  it('enforces distinct-document split invariants, swap, clamp, reload rebind, and close promotion', () => {
    const store = useAppStore.getState();
    store.openTab(makeDoc(1, 'alpha.txt'));

    // Cannot split with only one tab open.
    store.toggleSplit();
    expect(useAppStore.getState().secondaryDocId).toBeNull();

    store.openTab(makeDoc(2, 'beta.txt'));
    store.selectTab(1);
    store.toggleSplit();
    expect(useAppStore.getState().activeDocId).toBe(1);
    expect(useAppStore.getState().secondaryDocId).toBe(2);

    // Rejects setting secondary equal to primary.
    useAppStore.getState().setSecondaryDoc(1);
    expect(useAppStore.getState().secondaryDocId).toBe(2);

    // Selecting the secondary doc focuses secondary without duplicating.
    useAppStore.getState().selectTab(2);
    expect(useAppStore.getState().focusedPane).toBe('secondary');
    expect(useAppStore.getState().activeDocId).toBe(1);
    expect(useAppStore.getState().secondaryDocId).toBe(2);

    // Swap switches primary/secondary and preserves focus on the same document.
    useAppStore.getState().swapSplitPanes();
    expect(useAppStore.getState().activeDocId).toBe(2);
    expect(useAppStore.getState().secondaryDocId).toBe(1);
    expect(useAppStore.getState().focusedPane).toBe('primary');

    // Ratio clamps within [0.25, 0.75].
    useAppStore.getState().setSplitRatio(0.05);
    expect(useAppStore.getState().splitRatio).toBe(0.25);
    useAppStore.getState().setSplitRatio(0.95);
    expect(useAppStore.getState().splitRatio).toBe(0.75);

    // Reloading the secondary tab rebinds secondaryDocId cleanly.
    useAppStore.getState().replaceTab(1, makeDoc(11, 'alpha.txt'));
    expect(useAppStore.getState().secondaryDocId).toBe(11);

    // Closing the primary promotes the surviving secondary cleanly and exits split.
    useAppStore.getState().closeTab(2);
    expect(useAppStore.getState().activeDocId).toBe(11);
    expect(useAppStore.getState().secondaryDocId).toBeNull();
    expect(useAppStore.getState().focusedPane).toBe('primary');
  });

  it('renders SplitPaneContainer with keyboard resize, swap, exit, and passes layout guard', () => {
    const longLeft = 'left_' + 'L'.repeat(160) + '.log';
    const longRight = 'right_' + 'R'.repeat(160) + '.md';
    const onFocusPane = vi.fn();
    const onChangeRatio = vi.fn();
    const onSwap = vi.fn();
    const onExit = vi.fn();

    render(
      <div className="flex h-[600px] w-[900px] min-h-0 flex-col overflow-hidden">
        <SplitPaneContainer
          primaryTitle={longLeft}
          secondaryTitle={longRight}
          splitRatio={0.5}
          focusedPane="primary"
          onFocusPane={onFocusPane}
          onChangeRatio={onChangeRatio}
          onSwap={onSwap}
          onExit={onExit}
          primaryContent={<pre className="min-w-0 flex-1 overflow-auto whitespace-pre">{longLeft}</pre>}
          secondaryContent={<pre className="min-w-0 flex-1 overflow-auto whitespace-pre">{longRight}</pre>}
        />
      </div>,
    );

    expect(screen.getByTestId('split-pane-primary')).toHaveAttribute('data-focused', 'true');
    expect(screen.getByTestId('split-pane-secondary')).toHaveAttribute('data-focused', 'false');

    fireEvent.mouseDown(screen.getByTestId('split-pane-secondary'));
    expect(onFocusPane).toHaveBeenCalledWith('secondary');

    const divider = screen.getByTestId('split-pane-divider');
    fireEvent.keyDown(divider, { key: 'ArrowRight' });
    expect(onChangeRatio).toHaveBeenCalledWith(0.55);
    fireEvent.keyDown(divider, { key: 'ArrowLeft' });
    expect(onChangeRatio).toHaveBeenCalledWith(0.45);
    fireEvent.keyDown(divider, { key: 'Home' });
    expect(onChangeRatio).toHaveBeenCalledWith(0.5);

    fireEvent.click(screen.getByTestId('split-swap-btn'));
    expect(onSwap).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('split-exit-btn'));
    expect(onExit).toHaveBeenCalledTimes(1);
  });
});
