import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { ImageViewer } from '../components/ImageViewer';
import { TextViewer } from '../components/TextViewer';
import {
  computeImageFitTransform,
  imagePixelToScreenPoint,
} from '../components/image/imageGeometry';
import { initI18nWithManifest } from '../i18n';
import { docClient } from '../services/docClient';
import { useAppStore } from '../store/appStore';
import { collectViewerCommands } from '../utils/commandRegistry';
import { registerShellKeyHandlers } from '../utils/shortcut';
import { flushViewerState } from '../utils/viewerFlush';
import { getViewportFitController } from '../utils/viewportFitRegistry';
import { printCapability } from '../viewers/printCapability';
import { createD1E2eFixtures, type D1E2eFixtures } from './support/d1E2eFixtures.mjs';
import {
  activeReaderHitText,
  installHighlightApi,
  readerHitTexts,
  resetHighlights,
} from './support/highlightApi';
import { startRustContractBridge, type RustContractBridge } from './support/rustContractBridge.mjs';

interface AssetReply {
  matched: boolean;
  ok?: boolean;
  mime?: string;
  byteLen?: number;
  text?: string;
  pngSize?: [number, number] | null;
  error?: { code?: string; params?: Record<string, unknown> };
}

function isOmniviewAssetUrl(raw: string): boolean {
  return raw.includes('omniview-asset');
}

function splitAssetUrl(raw: string): { path: string; query: string | null } {
  const u = new URL(raw);
  return {
    path: u.pathname,
    query: u.search.length > 1 ? u.search.slice(1) : null,
  };
}

function dispatchStagePtr(
  stage: HTMLElement,
  type: 'pointerdown' | 'pointermove' | 'pointerup',
  clientX: number,
  clientY: number,
) {
  fireEvent(stage, new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY }));
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('D1 Batch 1 full-stack E2E (real React UI -> IPC -> Rust Engine -> VFS -> SQLite)', () => {
  let bridge: RustContractBridge;
  let fixtures: D1E2eFixtures;
  let i18n: Awaited<ReturnType<typeof initI18nWithManifest>>;
  let ipcInterceptor:
    | ((command: string, args: unknown, forward: () => Promise<unknown>) => Promise<unknown>)
    | null = null;
  let assetObserver: MutationObserver | null = null;
  let fetchSpy: { mockRestore(): void } | null = null;
  let unregisterShellKeys: (() => void) | null = null;
  const loadedImgUrls = new WeakMap<HTMLImageElement, string>();
  const assetRequests: Array<{ path: string; query: string | null; ok: boolean; mime?: string }> = [];

  async function resolveAssetImg(img: HTMLImageElement) {
    const src = img.getAttribute('src') ?? '';
    if (!src || !isOmniviewAssetUrl(src)) return;
    if (loadedImgUrls.get(img) === src) return;
    loadedImgUrls.set(img, src);
    try {
      const { path, query } = splitAssetUrl(src);
      const reply = (await bridge.request('contract.read_asset_uri', {
        path,
        query,
      })) as AssetReply;
      assetRequests.push({ path, query, ok: Boolean(reply.ok), mime: reply.mime });
      if (!img.isConnected || img.getAttribute('src') !== src) return;
      if (reply.ok) {
        if (reply.pngSize) {
          const [w, h] = reply.pngSize;
          Object.defineProperty(img, 'naturalWidth', { configurable: true, get: () => w });
          Object.defineProperty(img, 'naturalHeight', { configurable: true, get: () => h });
        }
        fireEvent.load(img);
      } else {
        fireEvent.error(img);
      }
    } catch {
      if (img.isConnected && img.getAttribute('src') === src) {
        fireEvent.error(img);
      }
    }
  }

  function scanAndLoadImgs(root: ParentNode) {
    if (root instanceof HTMLImageElement) {
      void resolveAssetImg(root);
    }
    if ('querySelectorAll' in root) {
      for (const img of Array.from(root.querySelectorAll('img'))) {
        void resolveAssetImg(img);
      }
    }
  }

  beforeAll(async () => {
    installHighlightApi();
    i18n = await initI18nWithManifest(undefined, undefined, 'en');
    fixtures = await createD1E2eFixtures();
    bridge = await startRustContractBridge('core');
  }, 180_000);

  beforeEach(() => {
    resetHighlights();
    ipcInterceptor = null;
    assetRequests.length = 0;

    mockIPC((command, args) => {
      const forward = () => bridge.request(command, args);
      return ipcInterceptor ? ipcInterceptor(command, args, forward) : forward();
    });

    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!isOmniviewAssetUrl(url)) {
        throw new Error(`Unexpected external fetch in E2E: ${url}`);
      }
      const { path, query } = splitAssetUrl(url);
      const reply = (await bridge.request('contract.read_asset_uri', {
        path,
        query,
      })) as AssetReply;
      assetRequests.push({ path, query, ok: Boolean(reply.ok), mime: reply.mime });
      if (!reply.matched || !reply.ok) {
        const headers = new Headers();
        const reason = reply.error?.params?.reason;
        if (typeof reason === 'string') headers.set('X-Omniview-Error-Reason', reason);
        return new Response(JSON.stringify(reply.error ?? { code: 'INTERNAL_ERROR' }), {
          status: reply.matched ? 409 : 404,
          headers,
        });
      }
      return new Response(reply.text ?? '', {
        status: 200,
        headers: { 'content-type': reply.mime ?? 'text/plain; charset=utf-8' },
      });
    });

    assetObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'attributes' && m.target instanceof HTMLImageElement) {
          void resolveAssetImg(m.target);
        } else if (m.type === 'childList') {
          for (const node of Array.from(m.addedNodes)) {
            if (node instanceof Element) scanAndLoadImgs(node);
          }
        }
      }
    });
    assetObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src'],
    });

    unregisterShellKeys = registerShellKeyHandlers({
      reserved: (e, ctx) => {
        if (ctx.mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'p') {
          const state = useAppStore.getState();
          const focused =
            state.secondaryDocId !== null && state.focusedPane === 'secondary'
              ? state.secondaryDocId
              : state.activeDocId;
          const focusedViewId =
            focused !== null
              ? (state.viewBindings[focused]?.viewId ?? `document:${focused}`)
              : null;
          const cap = printCapability(focusedViewId);
          if (cap) {
            e.preventDefault();
            cap.print();
            return true;
          }
        }
        return false;
      },
    });
  });

  afterEach(() => {
    unregisterShellKeys?.();
    unregisterShellKeys = null;
    assetObserver?.disconnect();
    assetObserver = null;
    fetchSpy?.mockRestore();
    fetchSpy = null;
    clearMocks();
    resetHighlights();
    delete document.documentElement.dataset.ovPrint;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await bridge?.close();
    await fixtures?.cleanup();
  });

  it('TXT-03: prints >5.2 MiB still-indexing text with split-pane isolation, selection, empty file, Esc cancel and real backend error', async () => {
    const primary = await docClient.docOpen(fixtures.largeTextUri);
    const peer = await docClient.docOpen(fixtures.peerTextUri);
    const empty = await docClient.docOpen(fixtures.emptyTextUri);
    const deletable = await docClient.docOpen(fixtures.deletableTextUri);
    const history = await docClient.historyGet();
    expect(history.recent_epoch).toBeGreaterThanOrEqual(1);

    useAppStore.setState({
      tabs: [primary, peer],
      activeDocId: primary.doc_id,
      secondaryDocId: peer.doc_id,
      focusedPane: 'primary',
      viewerStates: {},
    });

    const view = render(
      <I18nextProvider i18n={i18n}>
        <div className="flex h-[720px] w-[1024px] flex-row">
          <div className="flex min-w-0 flex-1 flex-col">
            <TextViewer tab={primary} />
          </div>
          <div className="flex min-w-0 flex-1 flex-col">
            <TextViewer tab={peer} />
          </div>
        </div>
      </I18nextProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getAllByTestId('text-virtual-scroller')).toHaveLength(2);
        expect(view.container.textContent).toContain('HEADER-LINE-1-你好');
      });

      // Track real text.read_viewport IPC batches emitted during full-document print.
      let printBatchCalls = 0;
      ipcInterceptor = async (command, args, forward) => {
        if (
          command === 'doc_invoke' &&
          (args as { docId?: number; action?: string }).docId === primary.doc_id &&
          (args as { action?: string }).action === 'text.read_viewport'
        ) {
          printBatchCalls += 1;
        }
        return forward();
      };

      let capturedPrint: {
        ovPrint?: string;
        rootCount: number;
        rootDoc?: string;
        lines: string[];
        hasLineTruncNote: boolean;
        hasDocTruncNote: boolean;
      } | null = null;
      const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {
        const roots = Array.from(document.querySelectorAll<HTMLElement>('[data-ov-print-root]'));
        const surface = roots[0];
        const rawText = surface?.textContent ?? '';
        capturedPrint = {
          ovPrint: document.documentElement.dataset.ovPrint,
          rootCount: roots.length,
          rootDoc: surface?.dataset.ovPrintDoc,
          lines: rawText.split('\n'),
          hasDocTruncNote: Boolean(document.querySelector('[data-testid="text-print-truncated-note"]')),
          hasLineTruncNote: Boolean(document.querySelector('[data-testid="text-print-line-truncated-note"]')),
        };
      });

      // Trigger Ctrl+P on focused primary pane in split view.
      act(() => {
        fireEvent.keyDown(window, { key: 'p', ctrlKey: true });
      });
      expect(await screen.findByTestId('text-print-modal')).toBeInTheDocument();
      expect(screen.queryByTestId('text-print-surface')).toBeNull();
      // Even while >4 MiB file might only report initial 2000 lines, confirm loads up to 5000!
      fireEvent.click(screen.getByTestId('text-print-confirm'));

      await waitFor(() => expect(printSpy).toHaveBeenCalledTimes(1), { timeout: 15_000 });
      expect(printBatchCalls).toBeGreaterThanOrEqual(10);
      expect(capturedPrint).not.toBeNull();
      expect(capturedPrint!.ovPrint).toBe('text');
      expect(capturedPrint!.rootCount).toBe(1);
      expect(capturedPrint!.rootDoc).toBe(String(primary.doc_id));
      expect(capturedPrint!.lines).toHaveLength(5000);
      expect(capturedPrint!.lines[0]).toContain('HEADER-LINE-1-你好');
      expect(capturedPrint!.lines.join('\n')).not.toContain('PEER-RIGHT-PANE-ONLY');
      // Line 3 has 5000 'L' chars; backend clips to 4096 chars (+ 7-char line number prefix).
      expect(capturedPrint!.lines[2].replace(/^\s*\d+\s\s/, '')).toHaveLength(4096);
      expect(capturedPrint!.hasDocTruncNote).toBe(true);
      expect(capturedPrint!.hasLineTruncNote).toBe(true);

      // Post-print cleanup closes modal and removes print marker.
      await waitFor(() => expect(screen.queryByTestId('text-print-modal')).not.toBeInTheDocument());
      expect(document.documentElement.dataset.ovPrint).toBeUndefined();

      // Re-open print modal to test line numbers off + wrap off classes.
      act(() => {
        fireEvent.keyDown(window, { key: 'p', ctrlKey: true });
      });
      expect(await screen.findByTestId('text-print-modal')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('text-print-line-numbers'));
      fireEvent.click(screen.getByTestId('text-print-wrap'));
      let rawUnwrapped = '';
      let surfaceClass = '';
      printSpy.mockImplementationOnce(() => {
        const surface = document.querySelector<HTMLElement>('[data-testid="text-print-surface"]');
        rawUnwrapped = surface?.textContent ?? '';
        surfaceClass = surface?.className ?? '';
      });
      fireEvent.click(screen.getByTestId('text-print-confirm'));
      await waitFor(() => expect(printSpy).toHaveBeenCalledTimes(2), { timeout: 15_000 });
      expect(rawUnwrapped.startsWith('HEADER-LINE-1-你好')).toBe(true);
      expect(surfaceClass).toContain('whitespace-pre');
      expect(surfaceClass).not.toContain('whitespace-pre-wrap');

      // Mid-flight Escape cancellation must suppress late window.print().
      await waitFor(() => expect(screen.queryByTestId('text-print-modal')).not.toBeInTheDocument());
      const gate = makeDeferred<unknown>();
      let pausedOnce = false;
      ipcInterceptor = async (command, args, forward) => {
        if (
          !pausedOnce &&
          command === 'doc_invoke' &&
          (args as { docId?: number; action?: string }).docId === primary.doc_id &&
          (args as { action?: string }).action === 'text.read_viewport'
        ) {
          pausedOnce = true;
          await gate.promise;
        }
        return forward();
      };
      act(() => {
        fireEvent.keyDown(window, { key: 'p', ctrlKey: true });
      });
      expect(await screen.findByTestId('text-print-modal')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('text-print-confirm'));
      await waitFor(() => expect(pausedOnce).toBe(true));
      act(() => {
        fireEvent.keyDown(window, { key: 'Escape' });
      });
      expect(screen.queryByTestId('text-print-modal')).not.toBeInTheDocument();
      gate.resolve(undefined);
      await new Promise((r) => setTimeout(r, 30));
      expect(printSpy).toHaveBeenCalledTimes(2);
      ipcInterceptor = null;

      // 0-byte empty file prints cleanly without calling invalid viewport ranges.
      view.rerender(
        <I18nextProvider i18n={i18n}>
          <div className="flex h-[720px] w-[1024px] flex-col">
            <TextViewer tab={empty} />
          </div>
        </I18nextProvider>,
      );
      useAppStore.setState({ tabs: [empty], activeDocId: empty.doc_id, secondaryDocId: null, focusedPane: 'primary' });
      await waitFor(() =>
        expect(
          printCapability(
            useAppStore.getState().viewBindings[empty.doc_id]?.viewId ?? `document:${empty.doc_id}`,
          )?.print,
        ).toBeDefined(),
      );
      // Let initial TextViewer mount settle.
      await new Promise((r) => setTimeout(r, 50));
      act(() => {
        fireEvent.keyDown(window, { key: 'p', ctrlKey: true });
      });
      expect(await screen.findByTestId('text-print-modal')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('text-print-confirm'));
      await waitFor(() => expect(printSpy).toHaveBeenCalledTimes(3));
      expect(screen.queryByTestId('text-print-error')).not.toBeInTheDocument();

      // Real backend error: close session behind the open UI and attempt print.
      view.rerender(
        <I18nextProvider i18n={i18n}>
          <div className="flex h-[720px] w-[1024px] flex-col">
            <TextViewer tab={deletable} />
          </div>
        </I18nextProvider>,
      );
      useAppStore.setState({ tabs: [deletable], activeDocId: deletable.doc_id, secondaryDocId: null, focusedPane: 'primary' });
      await waitFor(() => expect(view.container.textContent).toContain('deletable-line-1'));
      await docClient.docClose(deletable.doc_id);
      act(() => {
        fireEvent.keyDown(window, { key: 'p', ctrlKey: true });
      });
      expect(await screen.findByTestId('text-print-modal')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('text-print-confirm'));
      const errBox = await screen.findByTestId('text-print-error');
      expect(errBox.textContent?.trim().length).toBeGreaterThan(0);
      expect(errBox.textContent).not.toContain(fixtures.dir);
      expect(printSpy).toHaveBeenCalledTimes(3);
    } finally {
      view.unmount();
      await docClient.docClose(primary.doc_id).catch(() => {});
      await docClient.docClose(peer.doc_id).catch(() => {});
      await docClient.docClose(empty.doc_id).catch(() => {});
      await docClient.docClose(deletable.doc_id).catch(() => {});
    }
  }, 45_000);

  it('IMG-02: measures real heterogeneous 2-page TIFF (400x200 & 240x360), rotates/flips/zooms, isolates corrupt page and exits cleanly', async () => {
    const origRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function fakeRect(this: Element) {
      if (this.getAttribute('data-testid') === 'image-stage') {
        return { left: 0, top: 0, right: 900, bottom: 600, width: 900, height: 600, x: 0, y: 0 } as DOMRect;
      }
      return origRect.call(this);
    };
    const origCW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    const origCH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 900 });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 600 });

    const multiDoc = await docClient.docOpen(fixtures.multiPageTiffUri);
    const corruptDoc = await docClient.docOpen(fixtures.corruptMiddleTiffUri);

    useAppStore.setState({
      tabs: [multiDoc],
      activeDocId: multiDoc.doc_id,
      secondaryDocId: null,
      focusedPane: 'primary',
      viewerStates: {},
    });

    const view = render(
      <I18nextProvider i18n={i18n}>
        <div className="flex h-[600px] w-[900px] flex-col">
          <ImageViewer tab={multiDoc} onNavigateUri={vi.fn()} />
        </div>
      </I18nextProvider>,
    );

    try {
      // Wait for real Rust image.get_info + real page/0 asset decode (400x200).
      await waitFor(() => {
        expect(screen.getByTestId('image-tiff-page-indicator').textContent).toContain('1 / 2');
        expect(screen.getByTestId('image-ruler-toggle')).not.toBeDisabled();
      });
      await waitFor(() => {
        expect(assetRequests.some((r) => r.path === `/image/${multiDoc.doc_id}/page/0` && r.ok)).toBe(true);
      });

      // Verify command palette exposes image-ruler and activate it.
      const cmds = collectViewerCommands(multiDoc.doc_id);
      const rulerCmd = cmds.find((c) => c.id === 'image-ruler');
      expect(rulerCmd).toBeDefined();
      act(() => rulerCmd!.run());
      expect(screen.getByTestId('image-ruler-toggle')).toHaveAttribute('aria-pressed', 'true');

      const stage = screen.getByTestId('image-stage');
      const page0Info = { width: 400, height: 200 };
      const fit0 = computeImageFitTransform(page0Info, 0, 900, 600, 'window');
      const p0a = imagePixelToScreenPoint({ x: 0, y: 0 }, fit0.tx, fit0.ty, fit0.scale, 0, false, false, page0Info)!;
      const p0b = imagePixelToScreenPoint({ x: 399, y: 199 }, fit0.tx, fit0.ty, fit0.scale, 0, false, false, page0Info)!;

      // Two-click measurement across full 400x200 diagonal.
      dispatchStagePtr(stage, 'pointerdown', p0a.x, p0a.y);
      dispatchStagePtr(stage, 'pointerup', p0a.x, p0a.y);
      dispatchStagePtr(stage, 'pointermove', p0b.x, p0b.y);
      dispatchStagePtr(stage, 'pointerdown', p0b.x, p0b.y);
      dispatchStagePtr(stage, 'pointerup', p0b.x, p0b.y);

      const readout0 = screen.getByTestId('image-ruler-readout').textContent ?? '';
      expect(readout0).toContain('399');
      expect(readout0).toContain('199');
      expect(readout0).toContain('445.9');

      const line0 = screen.getByTestId('image-ruler-line');
      const x1Before = line0.getAttribute('x1');
      const y1Before = line0.getAttribute('y1');

      // Rotate 90 deg: readout stays invariant while SVG endpoints re-project.
      fireEvent.click(screen.getByTestId('image-rotate-cw'));
      await waitFor(() => {
        const rotatedLine = screen.getByTestId('image-ruler-line');
        expect(rotatedLine.getAttribute('x1') !== x1Before || rotatedLine.getAttribute('y1') !== y1Before).toBe(true);
      });
      expect(screen.getByTestId('image-ruler-readout').textContent).toBe(readout0);

      // Rotate back to 0 deg so Page 2 fit calculation is exact, then flip to Page 2 (240x360).
      fireEvent.click(screen.getByTestId('image-rotate-ccw'));
      fireEvent.keyDown(window, { key: 'PageDown' });

      await waitFor(() => {
        expect(screen.getByTestId('image-tiff-page-indicator').textContent).toContain('2 / 2');
        expect(assetRequests.some((r) => r.path === `/image/${multiDoc.doc_id}/page/1` && r.ok)).toBe(true);
        expect(screen.queryByTestId('image-ruler-overlay')).not.toBeInTheDocument();
      });

      // Measure corner-to-corner on Page 2 (240x360) -> must reflect 240x360, not Page 1's 400x200!
      const page1Info = { width: 240, height: 360 };
      const fit1 = computeImageFitTransform(page1Info, 0, 900, 600, 'window');
      const p1a = imagePixelToScreenPoint({ x: 0, y: 0 }, fit1.tx, fit1.ty, fit1.scale, 0, false, false, page1Info)!;
      const p1b = imagePixelToScreenPoint({ x: 239, y: 359 }, fit1.tx, fit1.ty, fit1.scale, 0, false, false, page1Info)!;
      dispatchStagePtr(stage, 'pointerdown', p1a.x, p1a.y);
      dispatchStagePtr(stage, 'pointermove', p1b.x, p1b.y);
      dispatchStagePtr(stage, 'pointerup', p1b.x, p1b.y);

      const readout1 = screen.getByTestId('image-ruler-readout').textContent ?? '';
      expect(readout1).toContain('239');
      expect(readout1).toContain('359');
      expect(readout1).toContain('431.3');

      // Mutual exclusion with eyedropper & Esc single-layer exit.
      fireEvent.click(screen.getByTestId('image-view-menu-btn'));
      fireEvent.click(screen.getByTestId('image-eyedropper-btn'));
      expect(screen.getByTestId('image-ruler-toggle')).toHaveAttribute('aria-pressed', 'false');
      act(() => rulerCmd!.run());
      expect(screen.getByTestId('image-ruler-toggle')).toHaveAttribute('aria-pressed', 'true');
      // First Escape closes the still-open View menu (single-layer dismiss); second exits ruler mode.
      act(() => fireEvent.keyDown(window, { key: 'Escape' }));
      expect(screen.getByTestId('image-ruler-toggle')).toHaveAttribute('aria-pressed', 'true');
      act(() => fireEvent.keyDown(window, { key: 'Escape' }));
      expect(screen.getByTestId('image-ruler-toggle')).toHaveAttribute('aria-pressed', 'false');

      // Corrupt middle TIFF page (120x80 -> corrupt -> 160x200).
      useAppStore.setState({ tabs: [corruptDoc], activeDocId: corruptDoc.doc_id });
      view.rerender(
        <I18nextProvider i18n={i18n}>
          <div className="flex h-[600px] w-[900px] flex-col">
            <ImageViewer tab={corruptDoc} onNavigateUri={vi.fn()} />
          </div>
        </I18nextProvider>,
      );
      await waitFor(() => {
        expect(screen.getByTestId('image-tiff-page-indicator').textContent).toContain('1 / 3');
        expect(assetRequests.some((r) => r.path === `/image/${corruptDoc.doc_id}/page/0` && r.ok)).toBe(true);
      });
      fireEvent.keyDown(window, { key: 'PageDown' });
      expect(await screen.findByTestId('image-tiff-page-error')).toBeInTheDocument();
      expect(screen.getByTestId('image-ruler-toggle')).toBeDisabled();

      fireEvent.keyDown(window, { key: 'PageDown' });
      await waitFor(() => {
        expect(screen.getByTestId('image-tiff-page-indicator').textContent).toContain('3 / 3');
        expect(screen.queryByTestId('image-tiff-page-error')).not.toBeInTheDocument();
        expect(screen.getByTestId('image-ruler-toggle')).not.toBeDisabled();
      });
    } finally {
      view.unmount();
      Element.prototype.getBoundingClientRect = origRect;
      if (origCW) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origCW);
      if (origCH) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origCH);
      await docClient.docClose(multiDoc.doc_id).catch(() => {});
      await docClient.docClose(corruptDoc.doc_id).catch(() => {});
    }
  }, 45_000);

  it('MD-03: verifies >6.4 MiB chunked TOC, cross-chunk eqref/author/footnote jumps, Alt+Left/Right, search, live edit, real SQLite restart & bounded print', async () => {
    const mdDoc = await docClient.docOpen(fixtures.largeMarkdownUri);
    useAppStore.setState({
      tabs: [mdDoc],
      activeDocId: mdDoc.doc_id,
      secondaryDocId: null,
      focusedPane: 'primary',
      viewerStates: {},
    });

    const view = render(
      <I18nextProvider i18n={i18n}>
        <div className="flex h-[720px] w-[1024px] flex-col">
          <TextViewer tab={mdDoc} />
        </div>
      </I18nextProvider>,
    );

    const hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true);

    try {
      // 1. Preview renders truncated banner + resolves local relative PNG asset via real md-img route.
      expect(await screen.findByTestId('md-truncated-banner')).toBeInTheDocument();
      await waitFor(() => {
        expect(
          assetRequests.some((r) => r.path.startsWith(`/md-img/${mdDoc.doc_id}/`) && r.ok),
        ).toBe(true);
      });

      // 2. Enter chunked mode -> real text.md_index indexes >6.4 MiB file -> tail heading appears in TOC.
      fireEvent.click(screen.getByTestId('md-open-chunked-btn'));
      expect(await screen.findByTestId('md-chunked-scroller')).toBeInTheDocument();
      await waitFor(() => {
        expect(screen.queryByTestId('md-chunk-loading')).not.toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId('md-toc-toggle-btn'));
      const tocPanel = await screen.findByTestId('markdown-toc-panel');
      const deepBtn = within(tocPanel).getAllByRole('button').find((b) =>
        b.textContent?.includes('Deep Section'),
      );
      expect(deepBtn).toBeDefined();
      fireEvent.click(deepBtn!);

      // Wait for tail chunk containing AuthorBox & \eqref{eq:ein} link to mount.
      await waitFor(
        () => expect(screen.getByTestId('md-chunked-scroller').textContent).toContain('AuthorBox'),
        { timeout: 15_000 },
      );
      const tailScrollTop = screen.getByTestId('md-chunked-scroller').scrollTop;
      expect(tailScrollTop).toBeGreaterThan(0);

      // 3. Cross-chunk \eqref{eq:ein} jump + Alt+Left / Alt+Right history.
      const eqLink = screen
        .getByTestId('md-chunked-scroller')
        .querySelector<HTMLAnchorElement>('a[href="#ov-md-math-eq:ein"]');
      expect(eqLink).not.toBeNull();
      fireEvent.click(eqLink!);

      await waitFor(
        () => expect(document.getElementById('ov-md-math-eq:ein')).not.toBeNull(),
        { timeout: 15_000 },
      );
      const eqScrollTop = screen.getByTestId('md-chunked-scroller').scrollTop;
      expect(eqScrollTop).toBeLessThan(tailScrollTop);

      // Alt+ArrowLeft jumps back to tail chunk.
      act(() => {
        fireEvent.keyDown(window, { key: 'ArrowLeft', altKey: true });
      });
      await waitFor(
        () => expect(screen.getByTestId('md-chunked-scroller').textContent).toContain('AuthorBox'),
        { timeout: 15_000 },
      );

      // Alt+ArrowRight jumps forward to equation chunk again.
      act(() => {
        fireEvent.keyDown(window, { key: 'ArrowRight', altKey: true });
      });
      await waitFor(
        () => expect(document.getElementById('ov-md-math-eq:ein')).not.toBeNull(),
        { timeout: 15_000 },
      );

      // Jump back to tail and verify raw HTML author-anchor link flashes target.
      act(() => {
        fireEvent.keyDown(window, { key: 'ArrowLeft', altKey: true });
      });
      await waitFor(() =>
        expect(screen.getByTestId('md-chunked-scroller').textContent).toContain('AuthorBox'),
      );
      const authorLink = screen
        .getByTestId('md-chunked-scroller')
        .querySelector<HTMLAnchorElement>('a[href="#author-anchor"]');
      expect(authorLink).not.toBeNull();
      fireEvent.click(authorLink!);
      await waitFor(() =>
        expect(document.getElementById('ov-md-user-author-anchor')?.classList.contains('ov-md-target-flash')).toBe(true),
      );

      // 4. Full-document cross-chunk search (skips math fence needle, avoids duplicate footnote hit).
      act(() => {
        fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
      });
      const searchBar = await screen.findByTestId('text-search-filter-bar');
      const searchInput = within(searchBar).getAllByRole('textbox')[0];
      fireEvent.change(searchInput, { target: { value: 'UniqueSearchNeedle' } });
      await waitFor(
        () => expect(screen.getByTestId('search-results-count-trigger').textContent).toContain('/ 2'),
        { timeout: 15_000 },
      );
      act(() => {
        fireEvent.keyDown(window, { key: 'F3' });
      });
      await waitFor(
        () => expect(activeReaderHitText()).toBe('UniqueSearchNeedle'),
        { timeout: 15_000 },
      );

      // Footnote needle must report exactly 1 hit (not duplicated in source + ref chunks).
      fireEvent.change(searchInput, { target: { value: 'UniqueFootnoteNeedle' } });
      await waitFor(
        () => expect(screen.getByTestId('search-results-count-trigger').textContent).toContain('/ 1'),
        { timeout: 15_000 },
      );
      await waitFor(
        () => expect(activeReaderHitText()).toBe('UniqueFootnoteNeedle'),
        { timeout: 15_000 },
      );

      // Clearing search removes active CSS highlights.
      fireEvent.change(searchInput, { target: { value: '' } });
      await waitFor(() => expect(readerHitTexts()).toHaveLength(0));
      act(() => {
        fireEvent.keyDown(window, { key: 'Escape' });
      });

      // 5. Font zoom & width reflow preserve deep reading anchor.
      fireEvent.click(deepBtn!);
      await waitFor(() =>
        expect(screen.getByTestId('md-chunked-scroller').textContent).toContain('AuthorBox'),
      );
      const beforeReflowTop = screen.getByTestId('md-chunked-scroller').scrollTop;
      act(() => {
        fireEvent.keyDown(window, { key: '=', ctrlKey: true });
        getViewportFitController(mdDoc.doc_id)?.fitWidth?.();
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(screen.getByTestId('md-chunked-scroller').scrollTop).toBeGreaterThan(beforeReflowTop * 0.5);

      // 6. Flush reading state -> close -> REAL Rust engine restart (SQLite) -> auto chunked reopen + banner!
      //    (Run before external mutation on disk so fast_fingerprint / BLAKE3 identity matches across restart.)
      await flushViewerState(mdDoc.doc_id);
      await docClient.docClose(mdDoc.doc_id);
      view.unmount();

      await bridge.request('contract.restart_engine', null);
      const reopened = await docClient.docOpen(fixtures.largeMarkdownUri);
      const savedState = reopened.view_state as {
        mdChunkedMode?: boolean;
        mdReaderAnchor?: { topLine?: number };
      } | null;
      expect(savedState?.mdChunkedMode).toBe(true);
      expect(savedState?.mdReaderAnchor?.topLine ?? 0).toBeGreaterThan(3000);

      useAppStore.setState({
        tabs: [reopened],
        activeDocId: reopened.doc_id,
        secondaryDocId: null,
        focusedPane: 'primary',
        viewerStates: {},
      });

      const reopenedView = render(
        <I18nextProvider i18n={i18n}>
          <div className="flex h-[720px] w-[1024px] flex-col">
            <TextViewer tab={reopened} />
          </div>
        </I18nextProvider>,
      );

      try {
        expect(await screen.findByTestId('md-chunked-scroller')).toBeInTheDocument();
        expect(await screen.findByTestId('md-truncated-banner')).toBeInTheDocument();
        await waitFor(
          () => expect(screen.getByTestId('md-chunked-scroller').textContent).toContain('AuthorBox'),
          { timeout: 15_000 },
        );

        // 6b. Live external edit on disk while in auto-restored chunked view re-indexes new heading.
        //     `mdTocOpen: true` itself persisted across restart, so only click toggle if closed.
        if (!screen.queryByTestId('markdown-toc-panel')) {
          fireEvent.click(screen.getByTestId('md-toc-toggle-btn'));
        }
        await fixtures.appendMarkdown('\n\n# Live Appended Tail\n\nAppended after index.\n');
        act(() => {
          window.dispatchEvent(new Event('focus'));
        });
        await waitFor(
          () => {
            const panel = screen.getByTestId('markdown-toc-panel');
            expect(panel.textContent).toContain('Live Appended Tail');
          },
          { timeout: 15_000 },
        );
      } finally {
        reopenedView.unmount();
        await docClient.docClose(reopened.doc_id).catch(() => {});
      }

      // 7. Bounded print (> 8 MiB MAX_MD_PRINT_HTML_BYTES): test Esc cancel + truncated banner.
      const overDoc = await docClient.docOpen(fixtures.overCapMarkdownUri);
      useAppStore.setState({
        tabs: [overDoc],
        activeDocId: overDoc.doc_id,
        secondaryDocId: null,
        focusedPane: 'primary',
        viewerStates: {},
      });
      const overView = render(
        <I18nextProvider i18n={i18n}>
          <div className="flex h-[720px] w-[1024px] flex-col">
            <TextViewer tab={overDoc} />
          </div>
        </I18nextProvider>,
      );

      try {
        expect(await screen.findByTestId('md-truncated-banner')).toBeInTheDocument();
        const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {});

        // Cancel during md-print-preparing via Escape.
        act(() => {
          fireEvent.keyDown(window, { key: 'p', ctrlKey: true });
        });
        expect(await screen.findByTestId('md-print-preparing')).toBeInTheDocument();
        act(() => {
          fireEvent.keyDown(window, { key: 'Escape' });
        });
        await waitFor(() => expect(screen.queryByTestId('md-print-preparing')).not.toBeInTheDocument());
        expect(printSpy).not.toHaveBeenCalled();

        // Run bounded print to completion and assert truncated banner inside print surface.
        let sawTruncBanner = false;
        let printKind: string | undefined;
        printSpy.mockImplementationOnce(() => {
          printKind = document.documentElement.dataset.ovPrint;
          sawTruncBanner = Boolean(
            document.querySelector('[data-testid="md-chunk-print-surface"] [data-testid="md-print-truncated-banner"]'),
          );
        });
        act(() => {
          fireEvent.keyDown(window, { key: 'p', ctrlKey: true });
        });
        await waitFor(() => expect(printSpy).toHaveBeenCalledTimes(1), { timeout: 60_000 });
        expect(printKind).toBe('markdown');
        expect(sawTruncBanner).toBe(true);
        await waitFor(() =>
          expect(screen.queryByTestId('md-chunk-print-surface')).not.toBeInTheDocument(),
        );
      } finally {
        overView.unmount();
        await docClient.docClose(overDoc.doc_id).catch(() => {});
      }
    } finally {
      hasFocusSpy.mockRestore();
      view.unmount();
      await docClient.docClose(mdDoc.doc_id).catch(() => {});
    }
  }, 120_000);
});
