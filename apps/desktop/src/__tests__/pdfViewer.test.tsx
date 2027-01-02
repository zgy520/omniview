import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PdfViewer } from '../components/PdfViewer';
import { mockBookmarkClient } from './support/bookmarkClient';
import { PdfPageOverview } from '../components/pdf/PdfPageOverview';
import { collectViewerCommands } from '../utils/commandRegistry';
import { printCapability } from '../viewers/printCapability';
import {
  PdfLinkPeekCard,
  computePdfPeekCrop,
} from '../components/pdf/PdfLinkPeekCard';
import {
  buildOutlineTree,
  findActiveOutlineIndex,
} from '../components/pdf/PdfSidebarPanel';
import { PdfGoToPagePopover, resolvePageQuery } from '../components/pdf/PdfGoToPagePopover';
import { PdfSearchBar } from '../components/pdf/PdfSearchBar';
import {
  PDF_FAST_SCROLL_SETTLE_MS,
  computeCropRenderScale,
  computeFullPageRenderScale,
  computeNormalizedViewportCrop,
  createPdfScrollMotion,
  isPdfFastScrolling,
  recordPdfScrollSample,
  shouldReuseViewportCrop,
  shouldUseCropRendering,
  useDevicePixelRatio,
  stepPdfZoom,
  transformRectForRotation,
} from '../components/pdf/pdfGeometry';
import { PdfPageSurface } from '../components/pdf/PdfPageSurface';
import {
  buildSpreadRows,
  extractPdfSelectionText,
  findSpreadRowIndex,
  neighborPrefetchPages,
  resolvePdfPaperVisual,
  smartJoinPdfSelection,
  unifySpreadPairContentBoxes,
} from '../components/pdf/pdfReadingHelpers';
import { initI18nWithManifest } from '../i18n';
import { buildPdfPageAssetUrl, engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import { zoomFitCapability } from '../viewers/zoomFitCapability';
import { flushViewerState } from '../utils/viewerFlush';
import type {
  DocOpenResponse,
  PdfDocumentInfo,
  PdfDocumentMetadata,
  PdfOutlineItem,
  PdfPageMetric,
} from '../types/engine';

const emptyPdfMetadata: PdfDocumentMetadata = {
  title: null,
  author: null,
  subject: null,
  keywords: null,
  creator: null,
  producer: null,
  creation_date: null,
  mod_date: null,
  pdf_version: null,
  permissions: 0,
  encrypted: false,
};

function makePdfPages(count: number, width_pt = 612, height_pt = 792): PdfPageMetric[] {
  return Array.from({ length: count }, (_, i) => ({
    page_index: i,
    width_pt,
    height_pt,
    label: null,
  }));
}

function makePdfInfo(
  partial: Partial<PdfDocumentInfo> & Pick<PdfDocumentInfo, 'plugin_installed' | 'page_count' | 'title'>,
): PdfDocumentInfo {
  return {
    password_required: false,
    pages: [],
    outline: [],
    metadata: emptyPdfMetadata,
    attachments: [],
    ...partial,
  };
}

function makeOutline(title: string, level: number, page_index: number | null, target_y: number | null = null): PdfOutlineItem {
  return { title, level, page_index, target_y };
}

const basePdfTab: DocOpenResponse = {
  doc_id: 30,
  file_id: 'pdf-1',
  uri: 'file:///D:/pdfs/standard_5p.pdf',
  viewer_kind: 'pdf',
  capabilities: {
    read: true,
    search: true,
    outline: true,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'standard_5p.pdf', mime_or_ext: 'pdf', size_bytes: 3366 },
  fast_fingerprint: 'fp-pdf-1',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 2,
};

describe('pdfGeometry helpers', () => {
  it('maps normalized rects accurately across 90/180/270 clockwise rotations', () => {
    const r = { x: 0.1, y: 0.2, w: 0.3, h: 0.1 };
    const r90 = transformRectForRotation(r, 90);
    expect(r90.x).toBeCloseTo(0.7, 4);
    expect(r90.y).toBeCloseTo(0.1, 4);
    expect(r90.w).toBeCloseTo(0.1, 4);
    expect(r90.h).toBeCloseTo(0.3, 4);

    const r180 = transformRectForRotation(r, 180);
    expect(r180.x).toBeCloseTo(0.6, 4);
    expect(r180.y).toBeCloseTo(0.7, 4);

    const r270 = transformRectForRotation(r, 270);
    expect(r270.x).toBeCloseTo(0.2, 4);
    expect(r270.y).toBeCloseTo(0.6, 4);
  });

  it('computes overscanned normalized viewport crop for zoomed pages', () => {
    const crop = computeNormalizedViewportCrop(
      { left: 20, top: 20, width: 3200, height: 4200 },
      { scrollLeft: 620, scrollTop: 1020, width: 800, height: 600 },
    );
    expect(crop).not.toBeNull();
    expect(crop!.x).toBeGreaterThanOrEqual(0);
    expect(crop!.y).toBeGreaterThanOrEqual(0);
    expect(crop!.w).toBeLessThan(0.5);
    expect(crop!.h).toBeLessThan(0.4);
  });

  it('unwraps PDF hyphenations & CJK hard line breaks while keeping paragraphs and lists', () => {
    const raw =
      'Modern architec-\nture enables fast\nrendering.\n\n深度学习\n系统架构\n- item one\n- item two';
    expect(smartJoinPdfSelection(raw)).toBe(
      'Modern architecture enables fast rendering.\n\n深度学习系统架构\n- item one\n- item two',
    );
  });

  it('builds spread rows with solo cover page and resolves paper tones cleanly', () => {
    const withCover = buildSpreadRows(5, true);
    expect(withCover).toEqual([[0], [1, 2], [3, 4]]);
    expect(findSpreadRowIndex(withCover, 2)).toBe(1);
    expect(buildSpreadRows(5, false)).toEqual([[0, 1], [2, 3], [4]]);

    const darkAuto = resolvePdfPaperVisual('theme', 'dark');
    expect(darkAuto.isDarkSurface).toBe(true);
    expect(darkAuto.imageFilter).toContain('invert(');
    expect(resolvePdfPaperVisual('original', 'dark').imageFilter).toBe('none');
    expect(resolvePdfPaperVisual('theme', 'sepia').mixBlendMode).toBe('multiply');

    // Facing spread pages with unequal raw margins unify to identical height & width
    const [uL, uR] = unifySpreadPairContentBoxes(
      { x: 0.1, y: 0.08, w: 0.78, h: 0.72 },
      { x: 0.08, y: 0.05, w: 0.84, h: 0.86 },
    );
    expect(uL).not.toBeNull();
    expect(uR).not.toBeNull();
    expect(uL!.y).toBeCloseTo(0.05, 4);
    expect(uR!.y).toBeCloseTo(0.05, 4);
    expect(uL!.h).toBeCloseTo(uR!.h, 4);
    expect(uL!.w).toBeCloseTo(uR!.w, 4);
  });

  it('builds nested outline trees, tracks active chapter, and resolves page labels', () => {
    const flat = [
      makeOutline('Part I', 1, 0),
      makeOutline('Chapter 1', 2, 2),
      makeOutline('Part II (Header Only)', 1, null),
      makeOutline('Chapter 2', 2, 8),
    ];
    const tree = buildOutlineTree(flat);
    expect(tree).toHaveLength(2);
    expect(tree[0].children).toHaveLength(1);
    expect(tree[1].children).toHaveLength(1);
    // Container with null destination must NOT steal active highlight from Chapter 1
    expect(findActiveOutlineIndex(flat, 5)).toBe(1);
    expect(findActiveOutlineIndex(flat, 9)).toBe(3);

    const pages = [
      { page_index: 0, width_pt: 612, height_pt: 792, label: 'i' },
      { page_index: 1, width_pt: 612, height_pt: 792, label: 'ii' },
      { page_index: 2, width_pt: 612, height_pt: 792, label: '1' },
    ];
    expect(resolvePageQuery('ii', 3, pages)).toBe(1);
    expect(resolvePageQuery('3', 3, pages)).toBe(2);
    expect(resolvePageQuery('99', 3, pages)).toBeNull();
  });
});

describe('PdfViewer component', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
  });

  it('distinguishes middle click, drag, cancellation and unrelated pointers', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(makePdfInfo({
      plugin_installed: true, page_count: 2, title: 'scroll.pdf', pages: makePdfPages(2),
    }));
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    render(<I18nextProvider i18n={i18n}><PdfViewer tab={basePdfTab} /></I18nextProvider>);
    const stage = await screen.findByTestId('pdf-viewport-stage');
    const pointer = (type: string, y = 100, pointerId = 1) => {
      const event = new MouseEvent(type, { bubbles: true, button: 1, clientY: y });
      Object.defineProperty(event, 'pointerId', { value: pointerId });
      fireEvent(stage, event);
    };
    const anchor = () => screen.queryByTestId('pdf-autoscroll-anchor');
    pointer('pointerdown');
    pointer('pointerup', 100, 2);
    expect(anchor()).toBeNull();
    pointer('pointerup');
    expect(anchor()).toBeVisible();
    pointer('pointerdown');
    pointer('pointerup');
    expect(anchor()).toBeNull();
    pointer('pointerdown');
    pointer('pointermove', 90);
    pointer('pointerup', 90);
    expect(anchor()).toBeNull();
    pointer('pointerdown');
    pointer('pointercancel');
    expect(anchor()).toBeNull();
  });

  it('BM-B: a delayed list cannot overwrite a new PDF bookmark; failed add/delete are recoverable', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const apply = mockBookmarkClient();
    let resume!: () => void;
    vi.mocked(engineClient.docListBookmarks).mockImplementationOnce(() => new Promise(resolve => { resume = () => resolve([]); }));
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(makePdfInfo({plugin_installed:true, page_count:2,
      title:'bookmark.pdf', pages:makePdfPages(2)}));
    render(<I18nextProvider i18n={i18n}><PdfViewer tab={basePdfTab} /></I18nextProvider>);
    await screen.findByTestId('pdf-page-0');
    fireEvent.click(screen.getByTestId('pdf-toc-toggle-btn'));
    fireEvent.click(screen.getByTestId('pdf-sidebar-tab-bookmarks'));
    fireEvent.click(screen.getByTestId('pdf-bookmark-add-btn'));
    const item = await screen.findByTestId('pdf-bookmark-item-bm-test-1');
    await act(async () => resume());
    expect(item).toBeVisible();
    apply.mockRejectedValueOnce(new Error('test: add failed'));
    fireEvent.click(screen.getByTestId('pdf-bookmark-add-btn'));
    await waitFor(() => expect(screen.getByTestId('pdf-toast')).toHaveTextContent('Could not confirm the bookmark change'));
    fireEvent.click(screen.getByTestId('pdf-bookmark-add-btn'));
    await waitFor(() => expect(screen.getByTestId('pdf-toast')).toHaveTextContent('already exists'));
    apply.mockRejectedValueOnce(new Error('test: delete failed'));
    fireEvent.click(screen.getByTestId('pdf-bookmark-delete-bm-test-1'));
    await waitFor(() => expect(screen.getByTestId('pdf-toast')).toHaveTextContent('Could not confirm the bookmark change'));
    expect(screen.getByTestId('pdf-bookmark-item-bm-test-1')).toBeVisible();
    fireEvent.click(screen.getByTestId('pdf-bookmark-delete-bm-test-1'));
    await waitFor(() => expect(screen.queryByTestId('pdf-bookmark-item-bm-test-1')).toBeNull());
    expect(apply).toHaveBeenCalledTimes(5);
  });

  it('opens the 500-page overview from all entries and preserves the reading spot and history', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(makePdfInfo({
      plugin_installed: true, page_count: 500, title: 'book.pdf', pages: makePdfPages(500),
    }));
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    const tab = { ...basePdfTab, view_state: { currentPage: 250, layout: 'single', rotation: 90, trimMargins: true } };
    render(<I18nextProvider i18n={i18n}><PdfViewer tab={tab} /></I18nextProvider>);
    const page = await screen.findByTestId('pdf-page-250');
    const key = (key: string, altKey = false) => fireEvent.keyDown(window, { key, altKey });
    fireEvent.click(screen.getByTestId('pdf-overview-btn'));
    expect(screen.getByTestId('pdf-overview-page-250')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getAllByRole('option').length).toBeLessThan(40);
    key('Home'); key('ArrowRight');
    expect(screen.getByTestId('pdf-overview-page-1')).toHaveAttribute('aria-selected', 'true');
    key('PageDown'); key('PageUp'); key('Escape');
    expect(screen.queryByTestId('pdf-overview')).toBeNull();
    expect(screen.getByTestId('pdf-page-250')).toBe(page);
    key('o'); key('End'); key('Enter');
    expect(await screen.findByTestId('pdf-page-499')).toBeInTheDocument();
    key('ArrowLeft', true);
    expect(await screen.findByTestId('pdf-page-250')).toBeInTheDocument();
    act(() => collectViewerCommands(tab.doc_id).find(cmd => cmd.id === 'pdf-overview')!.run());
    key('Home');
    fireEvent.click(screen.getByTestId('pdf-overview-page-0'));
    expect(await screen.findByTestId('pdf-page-0')).toBeInTheDocument();
    key('F5'); key('o');
    expect(screen.getByTestId('pdf-presentation-overlay')).toBeInTheDocument();
    expect(screen.queryByTestId('pdf-overview')).toBeNull();
  });

  it('settles before loading low priority rotated thumbnails and cancels work when leaving the viewport', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const cancel = vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    const finish: Array<(value: Response) => void> = [];
    const fetcher = vi.fn((_url: string, { signal }: { signal: AbortSignal }) => new Promise<Response>((resolve, reject) => {
      finish.push(resolve);
      signal.addEventListener('abort', () => reject(new Error('cancelled')));
    }));
    const create = URL.createObjectURL;
    const revoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:thumb');
    URL.revokeObjectURL = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    vi.useFakeTimers();
    try {
      const jump = vi.fn();
      const view = render(<I18nextProvider i18n={i18n}><PdfPageOverview docId={8} pages={makePdfPages(500)} current={0}
        rotation={90} boxes={{ 0: { x: 0.1, y: 0.2, w: 0.6, h: 0.7 } }} onClose={vi.fn()} onJump={jump} /></I18nextProvider>);
      const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      await tick(119);
      expect(fetcher).not.toHaveBeenCalled();
      await tick(1);
      expect(fetcher).toHaveBeenCalledTimes(6);
      const params = new URL(fetcher.mock.calls[0][0]).searchParams;
      expect(params.get('pri')).toBe('low');
      expect(params.get('rot')).toBe('90');
      expect(Number(params.get('cw'))).toBeCloseTo(0.7);
      expect(Number(params.get('scale'))).toBeLessThanOrEqual(0.55);
      await act(async () => finish[0](new Response(new Uint8Array([1, 2, 3]))));
      expect(fetcher).toHaveBeenCalledTimes(7);
      const scroll = screen.getByTestId('pdf-overview-scroll');
      fireEvent.scroll(scroll, { target: { scrollTop: 8000 } });
      await tick(90);
      fireEvent.scroll(scroll, { target: { scrollTop: 9000 } });
      await tick(119);
      expect(cancel).toHaveBeenCalledTimes(6);
      expect(fetcher).toHaveBeenCalledTimes(7);
      await tick(1);
      expect(fetcher).toHaveBeenCalledTimes(13);
      expect(fetcher.mock.calls[7][0]).not.toContain('/page/7?');
      fireEvent.keyDown(window, { key: 'End' });
      fireEvent.keyDown(window, { key: ' ' });
      expect(jump).toHaveBeenCalledWith(499);
      view.unmount();
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:thumb');
      expect(cancel).toHaveBeenCalledTimes(12);
      await tick(200);
      expect(fetcher).toHaveBeenCalledTimes(13);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      URL.createObjectURL = create;
      URL.revokeObjectURL = revoke;
    }
  });

  it('keeps adjacent prefetch within the document and outside the current page or spread', () => {
    for (const pages of [1, 2, 7, 8]) {
      for (const spreads of [undefined, buildSpreadRows(pages, true), buildSpreadRows(pages, false)]) {
        for (let unit = 0; unit < (spreads?.length ?? pages); unit++) {
          for (const direction of [-1, 1] as const) {
            const result = neighborPrefetchPages(unit, direction, pages, spreads);
            expect(result.length).toBeLessThanOrEqual(spreads ? 4 : 3);
            expect(new Set(result).size).toBe(result.length);
            expect(result.every(i => i >= 0 && i < pages && !(spreads?.[unit] ?? [unit]).includes(i))).toBe(true);
          }
        }
      }
    }
    expect(neighborPrefetchPages(0, -1, 8)).toEqual([1]);
    expect(neighborPrefetchPages(7, -1, 8)).toEqual([6, 5]);
    expect(neighborPrefetchPages(2, -1, 8, buildSpreadRows(8, true))).toEqual([1, 2, 5, 6]);
  });

  it('prefetches in the reading direction after 180 ms and resets on jumps, layout and document changes', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(makePdfInfo({
      plugin_installed: true, page_count: 8, title: 'book.pdf', pages: makePdfPages(8),
    }));
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    const prefetch = vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    const viewer = (docId: number) => <I18nextProvider i18n={i18n}><PdfViewer tab={{
      ...basePdfTab, doc_id: docId, view_state: { currentPage: 5, layout: 'single' },
    }} /></I18nextProvider>;
    vi.useFakeTimers();
    try {
      const { rerender } = render(viewer(998));
      const tick = (ms = 180) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      const click = (id: string) => fireEvent.click(screen.getByTestId(id));
      const batch = (pages: number[], doc = 998) => {
        expect(prefetch).toHaveBeenCalledTimes(1);
        expect(prefetch.mock.lastCall?.slice(0, 2)).toEqual([doc, pages]);
        prefetch.mockClear();
      };
      await tick(0); await tick(); batch([6, 4, 7]); // restored page, zero-based indices
      click('pdf-prev-page-btn'); await tick(80); click('pdf-prev-page-btn');
      await tick(179); expect(prefetch).not.toHaveBeenCalled(); await tick(1); batch([2, 4, 1]);
      click('pdf-next-page-btn'); await tick(); batch([5, 3, 6]);
      click('pdf-prev-page-btn'); await tick(); batch([2, 4, 1]);
      click('pdf-page-jump-trigger');
      fireEvent.change(screen.getByTestId('pdf-goto-input'), { target: { value: '7' } });
      click('pdf-goto-submit'); await tick(); batch([7, 5]); // non-adjacent jump defaults forward
      click('pdf-prev-page-btn'); await tick(); batch([4, 6, 3]);
      click('pdf-view-menu-btn'); click('pdf-layout-spread'); await tick(); batch([7, 3, 4]);
      click('pdf-prev-page-btn'); await tick(); batch([1, 2, 5, 6]);
      click('pdf-prev-page-btn'); // switch away with a batch pending
      rerender(viewer(999)); await tick(0); await tick();
      expect(prefetch).toHaveBeenCalledTimes(1);
      expect(prefetch.mock.lastCall?.[0]).toBe(999);
      expect(prefetch.mock.lastCall?.[1][0]).toBe(3); // first page of next spread, not prior cover
    } finally { vi.useRealTimers(); }
  });

  it('keeps the 600% main crop anchored, reachable after rotation and restorable on reopen', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(makePdfInfo({
      plugin_installed: true, page_count: 1, title: 'sheet.pdf', pages: makePdfPages(1, 1440, 1008),
    }));
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    const save = vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    const tab = { ...basePdfTab, doc_id: 851, view_state: { layout: 'single', zoom: 5 } };
    const viewer = (doc: DocOpenResponse) => render(<I18nextProvider i18n={i18n}><PdfViewer tab={doc} /></I18nextProvider>);
    const mounted = viewer(tab);
    const page = await screen.findByTestId('pdf-page-0');
    const stage = screen.getByTestId('pdf-viewport-stage');
    const zoom = () => zoomFitCapability(`document:${tab.doc_id}`)?.getZoomLabel?.();
    expect(zoom()).toBe('500%');
    fireEvent.click(screen.getByTestId('docbar-zoom-in'));
    expect(page.style.width).toBe('11520px');
    fireEvent.keyDown(window, { key: '+', ctrlKey: true });
    expect(zoom()).toBe('600%');
    fireEvent.keyDown(window, { key: '-', ctrlKey: true });
    expect(zoom()).toBe('500%');

    stage.scrollLeft = 1200;
    stage.scrollTop = 800;
    fireEvent.wheel(stage, { ctrlKey: true, deltaY: -240, clientX: 300, clientY: 200 });
    await waitFor(() => expect(zoom()).toBe('600%'));
    expect(stage.scrollLeft).toBeCloseTo((1200 + 300) * 1.2 - 300);
    expect(stage.scrollTop).toBeCloseTo((800 + 200) * 1.2 - 200);
    fireEvent.keyDown(window, { key: ']' });
    expect(page).toHaveAttribute('data-rotation', '90');
    const w = 1008 * 8, h = 1440 * 8;
    for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      stage.scrollLeft = x * (w + 40 - 860);
      stage.scrollTop = y * (h + 40 - 640);
      fireEvent.scroll(stage);
      await waitFor(() => {
        const params = new URL(screen.getByTestId('pdf-page-crop-0').getAttribute('src')!).searchParams;
        const cx = Number(params.get('cx')), cy = Number(params.get('cy'));
        expect(params.get('scale')).toBe('8.00');
        expect(params.get('rot')).toBe('90');
        expect(x ? cx + Number(params.get('cw')) : cx).toBeCloseTo(x);
        expect(y ? cy + Number(params.get('ch')) : cy).toBeCloseTo(y);
      });
    }
    await flushViewerState(tab.doc_id);
    const call = save.mock.lastCall!;
    expect(call[2]).toBe(6);
    expect(call[3]).toMatchObject({ zoom: 6, rotation: 90 });
    mounted.unmount();
    viewer({ ...tab, doc_id: 852, view_state: call[3]!, zoom_scale: call[2]! });
    expect(await screen.findByTestId('pdf-page-0')).toHaveStyle({width: '8064px'});
    expect(zoomFitCapability('document:852')?.getZoomLabel?.()).toBe('600%');
  });

  it('caps split-pane and presentation fit at 500% even when the main document is at 600%', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(makePdfInfo({
      plugin_installed: true, page_count: 1, title: 'stamp.pdf', pages: makePdfPages(1, 48, 48),
    }));
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    render(<I18nextProvider i18n={i18n}><PdfViewer tab={{...basePdfTab, doc_id: 853, view_state: {zoom: 6}}} /></I18nextProvider>);
    expect(await screen.findByTestId('pdf-page-0')).toHaveStyle({width: '384px'});
    fireEvent.click(screen.getByTestId('pdf-split-toggle'));
    const split = await screen.findByTestId('pdf-split-pane');
    fireEvent.click(within(split).getByTestId('pdf-split-zoom-in'));
    expect(within(split).getByTestId('pdf-split-fit')).toHaveTextContent('500%');
    fireEvent.click(within(split).getByTestId('pdf-split-close'));
    fireEvent.keyDown(window, {key: 'F5'});
    const pres = await screen.findByTestId('pdf-presentation-overlay');
    expect(within(pres).getByTestId('pdf-page-0')).toHaveStyle({width: '320px'});
    expect(zoomFitCapability('document:853')?.getZoomLabel?.()).toBe('600%');
  });

  it('shows on-demand PDFium install card when missing and transitions cleanly after install', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    let installed = false;

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'pdfGetInfo').mockImplementation(async () =>
      installed
        ? makePdfInfo({
            plugin_installed: true,
            page_count: 2,
            title: 'standard_5p.pdf',
            pages: makePdfPages(2),
            outline: [makeOutline('Chapter 1', 1, 0)],
          })
        : makePdfInfo({
            plugin_installed: false,
            page_count: 0,
            title: 'standard_5p.pdf',
          }),
    );
    const installSpy = vi.spyOn(engineClient, 'pluginInstall').mockImplementation(async () => {
      installed = true;
      return {
        plugin_id: 'omniview.viewer.pdfium',
        installed: true,
        version: '1.0.0',
        abi_version: 1,
        policy: 'dynamic_download',
        entry_ready: true,
        sha256: 'abc',
      };
    });
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer tab={basePdfTab} />
      </I18nextProvider>,
    );

    expect(await screen.findByTestId('pdf-plugin-install-card')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Download & Install PDF Engine'));

    await waitFor(() => {
      expect(installSpy).toHaveBeenCalledWith('omniview.viewer.pdfium', null);
    });
    expect(await screen.findByTestId('pdf-page-0')).toBeInTheDocument();
    expect(screen.getByText('Page 1 / 2')).toBeInTheDocument();
  });

  it('renders two-stage 0.5x->1.5x bitmap, transparent text spans, outline jump, and anchor restore', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        page_count: 5,
        title: 'standard_5p.pdf',
        pages: makePdfPages(5),
        outline: [
          makeOutline('Section Page 1', 1, 0),
          makeOutline('Section Page 4', 1, 3),
        ],
      }),
    );
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([
      { text: 'Selectable PDF text', x: 0.1, y: 0.1, w: 0.4, h: 0.04, angle_deg: 0 },
    ]);
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer
          tab={{
            ...basePdfTab,
            doc_id: 31,
            last_anchor: { kind: 'pdf_page_rect', page_index: 3, x: 0, y: 0, w: 1, h: 1 },
          }}
        />
      </I18nextProvider>,
    );

    const page3 = await screen.findByTestId('pdf-page-3');
    expect(page3).toBeInTheDocument();
    expect(screen.getByText('Page 4 / 5')).toBeInTheDocument();
    expect(await within(page3).findByText('Selectable PDF text')).toBeInTheDocument();

    // Wait > 60ms for second-stage HiDPI image mount
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });
    const hiImg = await screen.findByTestId('pdf-page-hi-3');
    expect(hiImg.getAttribute('src')).toContain('/pdf/31/page/3?scale=1.50');

    // Open sidebar via edge arrow & click outline item for page 1
    fireEvent.click(screen.getByTestId('pdf-toc-toggle-btn'));
    fireEvent.click(screen.getByText('Section Page 1'));
    expect(screen.getByText('Page 1 / 5')).toBeInTheDocument();
  });

  it('unlocks password-protected PDF cleanly and surfaces error on wrong password', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        password_required: true,
        page_count: 0,
        title: 'secret.pdf',
      }),
    );
    const unlockSpy = vi.spyOn(engineClient, 'pdfUnlock').mockImplementation(async (_id, pw) => {
      if (pw !== 'omniview123') {
        throw new Error('PERMISSION_DENIED');
      }
      return makePdfInfo({
        plugin_installed: true,
        page_count: 1,
        title: 'secret.pdf',
        pages: makePdfPages(1),
      });
    });
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer tab={{ ...basePdfTab, doc_id: 32 }} />
      </I18nextProvider>,
    );

    expect(await screen.findByTestId('pdf-password-gate')).toBeInTheDocument();
    const input = screen.getByTestId('pdf-password-input');

    fireEvent.change(input, { target: { value: 'wrong' } });
    fireEvent.click(screen.getByTestId('pdf-password-submit'));
    expect(await screen.findByTestId('pdf-password-error')).toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'omniview123' } });
    fireEvent.click(screen.getByTestId('pdf-password-submit'));
    await waitFor(() => {
      expect(unlockSpy).toHaveBeenCalledWith(32, 'omniview123');
    });
    expect(await screen.findByTestId('pdf-page-0')).toBeInTheDocument();
  });

  it('supports rotation, Scheme A high-zoom crop overlay, hand mode, and GoTo page popover', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        page_count: 5,
        title: 'standard_5p.pdf',
        pages: makePdfPages(5),
      }),
    );
    const textSpy = vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer tab={{ ...basePdfTab, doc_id: 33 }} />
      </I18nextProvider>,
    );

    const page0 = await screen.findByTestId('pdf-page-0');
    const initW = Number.parseInt(page0.style.width, 10);
    const initH = Number.parseInt(page0.style.height, 10);
    expect(initH).toBeGreaterThan(initW);

    // Rotate 90° CW via keyboard shortcut ']'
    fireEvent.keyDown(window, { key: ']' });
    await waitFor(() => {
      expect(screen.getByTestId('pdf-rotation-badge')).toHaveTextContent('90°');
    });
    const rotW = Number.parseInt(screen.getByTestId('pdf-page-0').style.width, 10);
    const rotH = Number.parseInt(screen.getByTestId('pdf-page-0').style.height, 10);
    expect(rotW).toBeGreaterThan(rotH);

    // Switch to Hand tool via 'h'
    fireEvent.keyDown(window, { key: 'h' });
    expect(screen.getByTestId('pdf-viewport-stage').className).toContain('cursor-grab');

    // Zoom to 400% via shell zoom controller -> triggers Scheme A cropped overlay without refetching page text
    const textCallsBeforeZoom = textSpy.mock.calls.length;
    act(() => {
      const ctrl = zoomFitCapability('document:33');
      for (let i = 0; i < 8; i += 1) ctrl?.zoomIn?.();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 90));
    });
    const cropImg = await screen.findByTestId('pdf-page-crop-0');
    const cropSrc = cropImg.getAttribute('src') ?? '';
    expect(cropSrc).toContain('cx=');
    expect(cropSrc).toContain('rot=90');
    expect(textSpy.mock.calls.length).toBe(textCallsBeforeZoom);

    // Open GoTo page popover via status bar trigger and jump to page 4
    fireEvent.click(screen.getByTestId('pdf-page-jump-trigger'));
    const gotoInput = await screen.findByTestId('pdf-goto-input');
    fireEvent.change(gotoInput, { target: { value: '4' } });
    fireEvent.click(screen.getByTestId('pdf-goto-submit'));
    expect(screen.getByText('Page 4 / 5')).toBeInTheDocument();
  });

  it('supports eye-care paper tones, spread cover page, auto margin trim, and selection context menu', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    useAppStore.setState({ theme: 'dark', tabs: [], activeDocId: null, viewerStates: {} });

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        page_count: 5,
        title: 'paper.pdf',
        pages: makePdfPages(5),
      }),
    );
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([
      { text: 'architec-\nture', x: 0.15, y: 0.15, w: 0.5, h: 0.05, angle_deg: 0 },
    ]);
    const trimSpy = vi
      .spyOn(engineClient, 'pdfGetPageContentBox')
      .mockResolvedValue({ x: 0.1, y: 0.1, w: 0.8, h: 0.8 });
    const searchSpy = vi.spyOn(engineClient, 'pdfSearchDetailed').mockResolvedValue({
      total_matches: 1,
      truncated: false,
      scanned_no_text: false,
      matches: [
        {
          page_index: 0,
          rects: [{ x: 0.15, y: 0.15, w: 0.2, h: 0.04 }],
          snippet_before: 'Modern ',
          snippet_match: 'architecture',
          snippet_after: ' design',
        },
      ],
    });
    const bookmarkSpy = mockBookmarkClient();
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();

    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer tab={{ ...basePdfTab, doc_id: 34 }} />
      </I18nextProvider>,
    );

    const page0 = await screen.findByTestId('pdf-page-0');
    const visual0 = screen.getByTestId('pdf-page-visual-0');
    // Default paperTone='theme' under dark theme applies smart dark invert filter
    expect(visual0.style.filter).toContain('invert(');

    // Switch Paper Tone directly to Original via 3-way segmented control -> removes filter
    fireEvent.click(screen.getByTestId('pdf-view-menu-btn'));
    fireEvent.click(await screen.findByTestId('pdf-paper-tone-original'));
    expect(screen.getByTestId('pdf-page-visual-0').style.filter).toBe('none');

    // Toggle Auto Margin Trim (View menu stays open) -> shrinks outer page width by 0.8x
    const origW = Number.parseInt(page0.style.width, 10);
    fireEvent.click(screen.getByTestId('pdf-trim-margins-btn'));
    await waitFor(() => {
      expect(trimSpy).toHaveBeenCalledWith(34, 0);
      expect(screen.getByTestId('pdf-page-0').getAttribute('data-trimmed')).toBe('true');
    });
    const trimmedW = Number.parseInt(screen.getByTestId('pdf-page-0').style.width, 10);
    expect(trimmedW).toBeLessThan(origW);

    // Switch to Two Pages spread -> with Cover Page ON by default, page 0 renders solo
    fireEvent.click(screen.getByTestId('pdf-layout-spread'));
    fireEvent.click(screen.getByTestId('pdf-view-menu-btn'));
    expect(await screen.findByTestId('pdf-cover-page-toggle')).toBeInTheDocument();
    expect(screen.getByTestId('pdf-page-0')).toBeInTheDocument();
    expect(screen.queryByTestId('pdf-page-1')).toBeNull();
    // Toggle Cover Page OFF -> page 0 & page 1 pair together
    fireEvent.click(screen.getByTestId('pdf-cover-page-toggle'));
    expect(screen.getByTestId('pdf-page-1')).toBeInTheDocument();

    // Right-click with active text selection -> open context menu -> Smart Copy & Bookmark & Search
    vi.spyOn(window, 'getSelection').mockReturnValue({
      toString: () => 'architec-\nture',
    } as unknown as Selection);

    fireEvent.contextMenu(screen.getByTestId('pdf-page-0'), { clientX: 200, clientY: 200 });
    expect(await screen.findByTestId('pdf-selection-context-menu')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('pdf-ctx-copy-smart'));
    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledWith('architecture');
    });

    fireEvent.contextMenu(screen.getByTestId('pdf-page-0'), { clientX: 200, clientY: 200 });
    fireEvent.click(await screen.findByTestId('pdf-ctx-bookmark'));
    await waitFor(() => {
      expect(bookmarkSpy).toHaveBeenCalledWith(expect.objectContaining({docId: 34, intent: {
        kind: 'add', title: 'architecture', anchor: {kind:'pdf_page_rect', page_index:0, x:0, y:0, w:1, h:1},
      }}));
    });

    fireEvent.contextMenu(screen.getByTestId('pdf-page-0'), { clientX: 200, clientY: 200 });
    fireEvent.click(await screen.findByTestId('pdf-ctx-search'));
    await waitFor(() => {
      expect(searchSpy).toHaveBeenCalledWith(34, 'architecture', false, false, expect.any(Number));
    });
  });

  it('supports links, Back/Forward history, collapsible outline, virtualized thumbs, bookmarks, rich search, and properties', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    useAppStore.setState({ theme: 'light', tabs: [], activeDocId: null, viewerStates: {} });

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        page_count: 150,
        title: 'academic.pdf',
        pages: Array.from({ length: 150 }, (_, i) => ({
          page_index: i,
          width_pt: 595,
          height_pt: 842,
          label: i === 0 ? 'i' : i === 1 ? 'ii' : String(i - 1),
        })),
        outline: [
          makeOutline('Part I', 1, 0),
          makeOutline('Chapter 1', 2, 5),
        ],
        metadata: {
          ...emptyPdfMetadata,
          title: 'Academic Research',
          author: 'Dr. Ada',
          pdf_version: '1.7',
        },
      }),
    );
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockImplementation(async (_docId, pIdx) =>
      pIdx === 0
        ? [
            {
              x: 0.1,
              y: 0.1,
              w: 0.2,
              h: 0.05,
              target: { target_kind: 'internal_page', page_index: 12, target_y: null },
            },
            {
              x: 0.4,
              y: 0.1,
              w: 0.2,
              h: 0.05,
              target: { target_kind: 'external_uri', uri: 'https://example.com/ref' },
            },
          ]
        : [],
    );
    const openExtSpy = vi.spyOn(engineClient, 'openExternalUrl').mockResolvedValue();
    const applyBookmark = mockBookmarkClient();
    const richSearchSpy = vi.spyOn(engineClient, 'pdfSearchDetailed').mockResolvedValue({
      total_matches: 2,
      truncated: false,
      scanned_no_text: false,
      matches: [
        {
          page_index: 0,
          rects: [{ x: 0.1, y: 0.2, w: 0.2, h: 0.03 }],
          snippet_before: 'First ',
          snippet_match: 'Quantum',
          snippet_after: ' result',
        },
        {
          page_index: 12,
          rects: [
            { x: 0.7, y: 0.4, w: 0.2, h: 0.03 },
            { x: 0.1, y: 0.44, w: 0.15, h: 0.03 },
          ],
          snippet_before: 'Second ',
          snippet_match: 'Quantum',
          snippet_after: ' wrapped hit',
        },
      ],
    });
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer tab={{ ...basePdfTab, doc_id: 35 }} />
      </I18nextProvider>,
    );

    // Status bar displays Roman page label "i · Page 1 / 150"
    expect(await screen.findByTestId('pdf-page-jump-trigger')).toHaveTextContent('i · Page 1 / 150');

    // Click external link -> invokes validated openExternalUrl
    const extLink = await screen.findByTestId('pdf-link-0-1');
    fireEvent.click(extLink);
    expect(openExtSpy).toHaveBeenCalledWith('https://example.com/ref');

    // Click internal link -> jumps to page 13 (index 12) and enables Back button in More menu
    fireEvent.click(screen.getByTestId('pdf-link-0-0'));
    await waitFor(() => {
      expect(screen.getByTestId('pdf-page-jump-trigger')).toHaveTextContent('11 · Page 13 / 150');
    });
    fireEvent.click(screen.getByTestId('pdf-more-tools-btn'));
    expect(await screen.findByTestId('pdf-nav-back')).not.toBeDisabled();

    // Alt+Left navigates back to page 1 (index 0) and enables Forward button
    fireEvent.keyDown(window, { key: 'ArrowLeft', altKey: true });
    await waitFor(() => {
      expect(screen.getByTestId('pdf-page-jump-trigger')).toHaveTextContent('i · Page 1 / 150');
    });
    expect(screen.getByTestId('pdf-nav-forward')).not.toBeDisabled();
    fireEvent.click(screen.getByTestId('pdf-nav-forward'));
    await waitFor(() => {
      expect(screen.getByTestId('pdf-page-jump-trigger')).toHaveTextContent('11 · Page 13 / 150');
    });

    // Collapsible outline & filter (open via on-demand edge arrow)
    fireEvent.click(screen.getByTestId('pdf-toc-toggle-btn'));
    fireEvent.click(screen.getByTestId('pdf-outline-toggle-0'));
    expect(screen.queryByTestId('pdf-outline-item-1')).toBeNull();
    fireEvent.change(screen.getByTestId('pdf-outline-filter'), { target: { value: 'Chapter' } });
    expect(screen.getByTestId('pdf-outline-item-1')).toBeInTheDocument();

    // Switch to Bookmarks tab -> Ctrl+D adds bookmark -> delete removes it
    fireEvent.click(screen.getByTestId('pdf-sidebar-tab-bookmarks'));
    fireEvent.keyDown(window, { key: 'd', ctrlKey: true });
    await waitFor(() => {
      expect(applyBookmark).toHaveBeenCalledWith(expect.objectContaining({docId: 35, intent: {
        kind: 'add', title: 'Page 11', anchor: {kind:'pdf_page_rect', page_index:12, x:0, y:0, w:1, h:1},
      }}));
      expect(screen.getByTestId('pdf-bookmark-item-bm-test-1')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('pdf-bookmark-delete-bm-test-1'));
    await waitFor(() => {
      expect(applyBookmark).toHaveBeenCalledWith(expect.objectContaining({docId:35,intent:{kind:'remove',id:'bm-test-1'}}));
      expect(screen.queryByTestId('pdf-bookmark-item-bm-test-1')).not.toBeInTheDocument();
    });

    // Switch to Thumbnails tab -> shows all 150 pages virtualized (not capped at 100)
    fireEvent.click(screen.getByTestId('pdf-sidebar-tab-thumbs'));
    expect(screen.getByText('150 pages')).toBeInTheDocument();

    // Ctrl+F -> toggle Case + Whole Word -> run rich search -> sidebar grouped results
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchInput = await screen.findByTestId('pdf-search-input');
    fireEvent.change(searchInput, { target: { value: 'Quantum' } });
    fireEvent.click(screen.getByTestId('pdf-search-case'));
    fireEvent.click(screen.getByTestId('pdf-search-whole'));
    await waitFor(() => {
      expect(richSearchSpy).toHaveBeenCalledWith(35, 'Quantum', true, true, expect.any(Number));
    });
    fireEvent.click(screen.getByTestId('pdf-search-sidebar-btn'));
    expect(await screen.findByTestId('pdf-search-result-1')).toBeInTheDocument();

    // Open Document Properties modal via Alt+Enter (same handler as File -> Properties)
    fireEvent.keyDown(window, { key: 'Enter', altKey: true });
    const modal = await screen.findByTestId('pdf-properties-modal');
    expect(within(modal).getByText('Academic Research')).toBeInTheDocument();
    expect(within(modal).getByText('Dr. Ada')).toBeInTheDocument();
    expect(within(modal).getByText('PDF 1.7')).toBeInTheDocument();
  });

  it('supports P3 target_y landing flash, Split View comparison, Presentation Mode (F5), and Reading Guide (G)', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    useAppStore.setState({ theme: 'light', tabs: [], activeDocId: null, viewerStates: {} });
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});

    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        page_count: 6,
        title: 'p3-suite.pdf',
        pages: makePdfPages(6, 595, 842),
        outline: [
          makeOutline('Chapter 1', 1, 0, 0.1),
          makeOutline('Section 2.3 Deep Anchor', 1, 3, 0.55),
        ],
      }),
    );
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockImplementation(async (_docId, pIdx) =>
      pIdx === 0
        ? [
            {
              x: 0.1,
              y: 0.2,
              w: 0.3,
              h: 0.04,
              target: { target_kind: 'internal_page', page_index: 2, target_y: 0.48 },
            },
          ]
        : [],
    );
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer tab={{ ...basePdfTab, doc_id: 36 }} />
      </I18nextProvider>,
    );

    expect(await screen.findByTestId('pdf-page-jump-trigger')).toHaveTextContent('Page 1 / 6');

    // 1) Open sidebar via edge arrow & click outline item with target_y -> jumps to page 4 (idx 3) and flashes landing band
    fireEvent.click(screen.getByTestId('pdf-toc-toggle-btn'));
    fireEvent.click(screen.getByTestId('pdf-outline-item-1'));
    await waitFor(() => {
      expect(screen.getByTestId('pdf-page-jump-trigger')).toHaveTextContent('Page 4 / 6');
      expect(screen.getByTestId('pdf-landing-flash-3')).toBeInTheDocument();
    });

    // 2) Toggle Split View directly on layer 1 -> independent page stepping, outline send-to-split, and close
    fireEvent.click(await screen.findByTestId('pdf-split-toggle'));
    const splitPane = await screen.findByTestId('pdf-split-pane');
    expect(within(splitPane).getByTestId('pdf-split-page-indicator')).toHaveTextContent('4 / 6');
    fireEvent.click(screen.getByTestId('pdf-split-next'));
    expect(screen.getByTestId('pdf-split-page-indicator')).toHaveTextContent('5 / 6');
    // Main view stays independently on Page 4
    expect(screen.getByTestId('pdf-page-jump-trigger')).toHaveTextContent('Page 4 / 6');
    // Send outline item 0 to split pane
    fireEvent.click(screen.getByTestId('pdf-outline-split-0'));
    expect(screen.getByTestId('pdf-split-page-indicator')).toHaveTextContent('1 / 6');
    fireEvent.click(screen.getByTestId('pdf-split-close'));
    expect(screen.queryByTestId('pdf-split-pane')).toBeNull();

    // 3) Toggle Reading Guide via 'G' shortcut, cycle band height in More menu, toggle off
    fireEvent.keyDown(window, { key: 'g', code: 'KeyG' });
    const guide = await screen.findByTestId('pdf-reading-guide-overlay');
    expect(guide).toHaveAttribute('data-band-height', '64');
    fireEvent.click(screen.getByTestId('pdf-more-tools-btn'));
    fireEvent.click(await screen.findByTestId('pdf-reading-guide-size'));
    expect(screen.getByTestId('pdf-reading-guide-overlay')).toHaveAttribute('data-band-height', '96');
    fireEvent.click(screen.getByTestId('pdf-reading-guide-toggle'));
    expect(screen.queryByTestId('pdf-reading-guide-overlay')).toBeNull();

    // 4) Enter Presentation Mode via F5, advance with ArrowRight, exit via Escape
    fireEvent.keyDown(window, { key: 'F5' });
    const pres = await screen.findByTestId('pdf-presentation-overlay');
    expect(within(pres).getByTestId('pdf-presentation-page')).toHaveTextContent('4 / 6');
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(screen.getByTestId('pdf-presentation-page')).toHaveTextContent('5 / 6');
    });
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('pdf-presentation-overlay')).toBeNull();
    });
  });

  it('extracts multi-line PDF selections with accurate line and paragraph breaks', () => {
    const container = document.createElement('div');
    container.innerHTML = [
      '<span data-pdf-span="1" data-pdf-page="0" data-pdf-y="0.100" data-pdf-h="0.015">First line of paragraph</span>',
      '<span data-pdf-span="1" data-pdf-page="0" data-pdf-y="0.118" data-pdf-h="0.015">Second line of paragraph</span>',
      '<span data-pdf-span="1" data-pdf-page="0" data-pdf-y="0.160" data-pdf-h="0.015">Next paragraph line</span>',
      '<span data-pdf-span="1" data-pdf-page="1" data-pdf-y="0.100" data-pdf-h="0.015">Page two text</span>',
    ].join('');
    document.body.appendChild(container);
    try {
      const spans = container.querySelectorAll('span');
      const range = document.createRange();
      range.setStart(spans[0].firstChild!, 6); // "line of paragraph"
      range.setEnd(spans[3].firstChild!, 8); // "Page two"
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);

      const extracted = extractPdfSelectionText(sel, container);
      expect(extracted).toBe(
        'line of paragraph\nSecond line of paragraph\n\nNext paragraph line\n\nPage two',
      );
    } finally {
      window.getSelection()?.removeAllRanges();
      container.remove();
    }
  });

  it('keeps Presentation Mode alive across slide turns with real async fullscreen, click-to-advance, Shift+Space, and clickable links', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        page_count: 5,
        title: 'slides.pdf',
        pages: makePdfPages(5),
      }),
    );
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockImplementation(async (_docId, pIdx) =>
      pIdx === 0
        ? [
            {
              x: 0.1,
              y: 0.1,
              w: 0.3,
              h: 0.05,
              target: { target_kind: 'internal_page', page_index: 3, target_y: null },
            },
          ]
        : [],
    );
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();

    let fsEl: Element | null = null;
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => fsEl });
    const exitFsSpy = vi.fn(async () => {
      await Promise.resolve();
      fsEl = null;
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exitFsSpy });
    HTMLElement.prototype.requestFullscreen = vi.fn(async function (this: Element) {
      fsEl = this;
    });

    render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer tab={{ ...basePdfTab, doc_id: 37 }} />
      </I18nextProvider>,
    );
    await screen.findByTestId('pdf-page-0');

    fireEvent.keyDown(window, { key: 'F5' });
    const pres = await screen.findByTestId('pdf-presentation-overlay');

    // Links remain rendered & clickable inside Presentation Mode
    const link = await within(pres).findByTestId('pdf-link-0-0');
    expect(link).toBeInTheDocument();

    // Advancing via ArrowRight must NOT exit fullscreen or close presentation
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.getByTestId('pdf-presentation-overlay')).toBeInTheDocument();
    expect(screen.getByTestId('pdf-presentation-page')).toHaveTextContent('2 / 5');
    expect(exitFsSpy).not.toHaveBeenCalled();

    // Shift+Space navigates backward cleanly
    fireEvent.keyDown(window, { key: ' ', shiftKey: true });
    expect(screen.getByTestId('pdf-presentation-page')).toHaveTextContent('1 / 5');

    // Clicking the right two-thirds of the actual slide surface advances to page 2
    vi.spyOn(pres, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 1000,
      height: 800,
      right: 1000,
      bottom: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const slideSurface = within(pres).getByTestId('pdf-page-0');
    fireEvent.click(slideSurface, { clientX: 800, clientY: 400 });
    expect(screen.getByTestId('pdf-presentation-page')).toHaveTextContent('2 / 5');
  });

  it('preserves deep zoom anchor, zoom-independent Back history, layout switch scroll, low-zoom last page, and 2-page spread stepping', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        page_count: 200,
        title: 'deep-200p.pdf',
        pages: makePdfPages(200),
      }),
    );
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer tab={{ ...basePdfTab, doc_id: 38 }} />
      </I18nextProvider>,
    );
    await screen.findByTestId('pdf-page-0');
    const stage = screen.getByTestId('pdf-viewport-stage');
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 800 });
    Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 900 });

    // Jump to Page 101 (index 100) and zoom 100% -> 200%: viewport-center pixel stays pinned (zero gap drift)
    fireEvent.click(screen.getByTestId('pdf-page-jump-trigger'));
    fireEvent.change(await screen.findByTestId('pdf-goto-input'), { target: { value: '101' } });
    fireEvent.click(screen.getByTestId('pdf-goto-submit'));
    act(() => {
      const ctrl = zoomFitCapability('document:38');
      for (let i = 0; i < 5; i += 1) ctrl?.zoomIn?.();
    });
    // Before zoom, viewport center (y=400) was 384px into Page 101 (1056px tall).
    // At 200% (2112px tall), keeping that exact line at viewport center places scrollTop at pageTop + 768 - 400 + 16 = pageTop + 384.
    const expectedPage100TopAt200 = 20 + 100 * (2112 + 16);
    expect(Math.abs(stage.scrollTop - (expectedPage100TopAt200 + 384))).toBeLessThan(4);
    fireEvent.scroll(stage);
    expect(screen.getByTestId('pdf-page-jump-trigger')).toHaveTextContent('Page 101 / 200');

    // Navigate to Page 150, change zoom to 50%, press Back -> lands accurately on Page 101 at 50%
    fireEvent.click(screen.getByTestId('pdf-page-jump-trigger'));
    fireEvent.change(await screen.findByTestId('pdf-goto-input'), { target: { value: '150' } });
    fireEvent.click(screen.getByTestId('pdf-goto-submit'));
    act(() => {
      const ctrl = zoomFitCapability('document:38');
      ctrl?.actualSize?.();
      for (let i = 0; i < 5; i += 1) ctrl?.zoomOut?.();
    });
    fireEvent.click(screen.getByTestId('pdf-more-tools-btn'));
    fireEvent.click(await screen.findByTestId('pdf-nav-back'));
    const expectedPage100TopAt50 = 20 + 100 * (528 + 16);
    expect(Math.abs(stage.scrollTop - expectedPage100TopAt50)).toBeLessThan(120);
    expect(screen.getByTestId('pdf-page-jump-trigger')).toHaveTextContent('Page 101 / 200');

    // Low-zoom (25%) End key jump + browser clamped bottom scroll preserves last page (Page 200 / 200)
    for (let i = 0; i < 3; i += 1) {
      fireEvent.keyDown(window, { key: '-', ctrlKey: true });
    }
    fireEvent.keyDown(window, { key: 'End' });
    Object.defineProperty(stage, 'scrollHeight', { configurable: true, value: 56040 });
    stage.scrollTop = 55240; // clamped max scrollTop at bottom
    fireEvent.scroll(stage);
    expect(screen.getByTestId('pdf-page-jump-trigger')).toHaveTextContent('Page 200 / 200');

    // Switch to Single -> back to Continuous via View menu: scrollTop aligns back to Page 200 instead of 0
    fireEvent.click(screen.getByTestId('pdf-view-menu-btn'));
    fireEvent.click(await screen.findByTestId('pdf-layout-single'));
    expect(stage.scrollTop).toBe(0);
    fireEvent.click(screen.getByTestId('pdf-view-menu-btn'));
    fireEvent.click(await screen.findByTestId('pdf-layout-continuous'));
    expect(stage.scrollTop).toBeGreaterThan(50000);
    unmount();

    // 2-page PDF in continuous_spread with Cover Page ON -> status-bar Next Page button is enabled
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        page_count: 2,
        title: 'two-page.pdf',
        pages: makePdfPages(2),
      }),
    );
    render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer tab={{ ...basePdfTab, doc_id: 39 }} />
      </I18nextProvider>,
    );
    await screen.findByTestId('pdf-page-0');
    fireEvent.click(screen.getByTestId('pdf-view-menu-btn'));
    fireEvent.click(await screen.findByTestId('pdf-layout-continuous_spread'));
    const nextBtn = screen.getByTestId('pdf-next-page-btn') as HTMLButtonElement;
    expect(nextBtn.disabled).toBe(false);
    fireEvent.click(nextBtn);
    expect(screen.getByTestId('pdf-page-jump-trigger')).toHaveTextContent('Page 2 / 2');
  });

  it('rotates text spans cleanly at 90°, scrolls single-page search hits, fetches split-pane trim box, and handles search/error/modal isolation', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();

    // 1) Load failure shows error + Retry button and recovers cleanly
    const infoSpy = vi
      .spyOn(engineClient, 'pdfGetInfo')
      .mockRejectedValueOnce(new Error('IO_ERR'))
      .mockResolvedValue(
        makePdfInfo({
          plugin_installed: true,
          page_count: 6,
          title: 'slice-b.pdf',
          pages: makePdfPages(6),
        }),
      );
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([
      { text: 'Rotated Span Text', x: 0.1, y: 0.1, w: 0.4, h: 0.03, angle_deg: 0 },
    ]);
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockResolvedValue([]);
    const trimSpy = vi
      .spyOn(engineClient, 'pdfGetPageContentBox')
      .mockResolvedValue({ x: 0.1, y: 0.1, w: 0.8, h: 0.8 });
    const searchSpy = vi.spyOn(engineClient, 'pdfSearchDetailed').mockImplementation(async (_id, q) => ({
      total_matches: 2,
      truncated: false,
      scanned_no_text: false,
      matches: [
        { page_index: 2, rects: [{ x: 0.1, y: 0.85, w: 0.2, h: 0.03 }], snippet_before: '', snippet_match: q, snippet_after: ' 1' },
        { page_index: 4, rects: [{ x: 0.1, y: 0.2, w: 0.2, h: 0.03 }], snippet_before: '', snippet_match: q, snippet_after: ' 2' },
      ],
    }));

    render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer tab={{ ...basePdfTab, doc_id: 40 }} />
      </I18nextProvider>,
    );
    expect(await screen.findByTestId('pdf-load-error')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('pdf-load-retry'));
    expect(await screen.findByTestId('pdf-page-0')).toBeInTheDocument();
    expect(infoSpy).toHaveBeenCalledTimes(2);

    // 2) Rotate 90° CW -> text span carries CSS rotate(90deg)
    const span = await screen.findByText('Rotated Span Text');
    fireEvent.keyDown(window, { key: ']' });
    await waitFor(() => expect(span.style.transform).toContain('rotate(90deg)'));
    fireEvent.keyDown(window, { key: '[' });

    // 3) Single mode 200% zoom -> Sidebar Search tab has direct input -> search scrolls to y=0.85
    fireEvent.click(screen.getByTestId('pdf-view-menu-btn'));
    fireEvent.click(await screen.findByTestId('pdf-layout-single'));
    act(() => {
      const ctrl = zoomFitCapability('document:40');
      for (let i = 0; i < 5; i += 1) ctrl?.zoomIn?.();
    });
    const stage = screen.getByTestId('pdf-viewport-stage');
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 600 });
    stage.scrollTop = 0;

    fireEvent.click(screen.getByTestId('pdf-toc-toggle-btn'));
    fireEvent.click(await screen.findByTestId('pdf-sidebar-tab-search'));
    const sideInput = await screen.findByTestId('pdf-sidebar-search-input');
    fireEvent.change(sideInput, { target: { value: 'Alpha' } });
    fireEvent.keyDown(sideInput, { key: 'Enter' });
    await waitFor(() => expect(searchSpy).toHaveBeenCalledWith(40, 'Alpha', false, false, expect.any(Number)));
    expect(stage.scrollTop).toBeGreaterThan(1000);

    // Immediately change query to "Beta" and press Enter BEFORE debounce -> runs Beta, not stale Alpha step!
    searchSpy.mockClear();
    fireEvent.change(sideInput, { target: { value: 'Beta' } });
    fireEvent.keyDown(sideInput, { key: 'Enter' });
    await waitFor(() => expect(searchSpy).toHaveBeenCalledWith(40, 'Beta', false, false, expect.any(Number)));

    // 4) Split pane + Trim Margins fetches contentBox for off-screen splitPage (page 3)
    fireEvent.click(screen.getByTestId('pdf-view-menu-btn'));
    fireEvent.click(await screen.findByTestId('pdf-trim-margins-btn'));
    fireEvent.click(await screen.findByTestId('pdf-split-toggle'));
    await screen.findByTestId('pdf-split-pane');
    fireEvent.click(screen.getByTestId('pdf-split-next'));
    await waitFor(() => {
      expect(trimSpy).toHaveBeenCalledWith(40, 3);
    });

    // 5) Foreign modal dialog isolates PdfViewer shortcuts (Ctrl+G & F5 blocked)
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    document.body.appendChild(modal);
    try {
      fireEvent.keyDown(window, { key: 'g', ctrlKey: true });
      fireEvent.keyDown(window, { key: 'F5' });
      expect(screen.queryByTestId('pdf-goto-dialog')).toBeNull();
      expect(screen.queryByTestId('pdf-presentation-overlay')).toBeNull();
    } finally {
      modal.remove();
    }
  });

  it('uses cacheable HiDPI URLs, adaptive low-zoom scale, CSS-var Reading Guide, intra-page normY restore, full properties, and password error clear', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    // 1) Adaptive low-zoom render scale avoids 1.5x oversampling at 25% zoom while keeping 1.5x at 100%
    expect(computeFullPageRenderScale(0.25, 1)).toBe(0.75);
    expect(computeFullPageRenderScale(1.0, 1)).toBe(1.5);

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        page_count: 4,
        title: 'slice-c.pdf',
        pages: makePdfPages(4),
        metadata: {
          ...emptyPdfMetadata,
          title: 'Slice C Doc',
          author: 'QA',
          creation_date: 'D:20260115103000Z',
          mod_date: 'D:20260620144500Z',
          pdf_version: '1.7',
          permissions: 0x04, // Print only
          encrypted: true,
        },
      }),
    );

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer
          tab={{
            ...basePdfTab,
            doc_id: 41,
            view_state: { currentPage: 1, scrollNormY: 0.5, zoom: 1.0, layout: 'continuous' },
          }}
        />
      </I18nextProvider>,
    );
    await screen.findByTestId('pdf-page-1');

    // 2) Intra-page scrollNormY restored (page 1 starts at 20 + 1088 = 1108; +0.5*1056 ≈ 1636)
    const stage = screen.getByTestId('pdf-viewport-stage');
    expect(stage.scrollTop).toBeGreaterThan(1500);

    // 3) HiDPI URL is deterministic & cacheable (NO &req= query param), and onError cleans up cleanly
    await act(async () => {
      await new Promise((r) => setTimeout(r, 70));
    });
    const hiImg = await screen.findByTestId('pdf-page-hi-1');
    const hiSrc = hiImg.getAttribute('src') ?? '';
    expect(hiSrc).toContain('/pdf/41/page/1?scale=1.50');
    expect(hiSrc).not.toContain('req=');
    fireEvent.error(hiImg);
    expect(screen.queryByTestId('pdf-page-hi-1')).toBeNull();
    // Bounded retry: the same deterministic URL is re-requested after a
    // short backoff (transient worker crash), at most twice.
    const retriedHiImg = await screen.findByTestId(
      'pdf-page-hi-1',
      {},
      { timeout: 2000 },
    );
    expect(retriedHiImg.getAttribute('src')).toBe(hiSrc);
    fireEvent.error(retriedHiImg);
    const retriedHiImg2 = await screen.findByTestId(
      'pdf-page-hi-1',
      {},
      { timeout: 3000 },
    );
    fireEvent.error(retriedHiImg2);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 1200));
    });
    expect(screen.queryByTestId('pdf-page-hi-1')).toBeNull();

    // 4) Reading Guide updates DOM CSS variable directly via pointerMove
    fireEvent.keyDown(window, { key: 'g', code: 'KeyG' });
    const guide = await screen.findByTestId('pdf-reading-guide-overlay');
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 50,
      width: 900,
      height: 700,
      right: 900,
      bottom: 750,
      x: 0,
      y: 50,
      toJSON: () => ({}),
    });
    const moveEvt = new MouseEvent('pointermove', { bubbles: true, clientX: 200, clientY: 350 });
    stage.dispatchEvent(moveEvt);
    expect(guide).toHaveAttribute('data-center-y', '300');
    expect(guide.style.getPropertyValue('--ov-guide-y')).toBe('300px');

    // 5) Properties modal displays formatted dates & decoded permissions (via Alt+Enter / File menu)
    fireEvent.keyDown(window, { key: 'Enter', altKey: true });
    const propModal = await screen.findByTestId('pdf-properties-modal');
    expect(within(propModal).getAllByText(/2026/)).toHaveLength(2);
    expect(within(propModal).getByText('Print')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('pdf-properties-close'));
    unmount();

    // 6) PasswordGate clears error immediately upon re-typing
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        password_required: true,
        page_count: 0,
        title: 'locked-c.pdf',
      }),
    );
    vi.spyOn(engineClient, 'pdfUnlock').mockRejectedValue(new Error('PERMISSION_DENIED'));
    render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer tab={{ ...basePdfTab, doc_id: 42 }} />
      </I18nextProvider>,
    );
    const pwInput = await screen.findByTestId('pdf-password-input');
    fireEvent.change(pwInput, { target: { value: 'bad' } });
    fireEvent.click(screen.getByTestId('pdf-password-submit'));
    expect(await screen.findByTestId('pdf-password-error')).toBeInTheDocument();
    fireEvent.change(pwInput, { target: { value: 'better' } });
    expect(screen.queryByTestId('pdf-password-error')).toBeNull();
  });

  it('combines intrinsic /Rotate span angle with manual rotation, supports single-mode scroll-first + edge wheel, stepped zoom, and dblclick smart zoom', async () => {
    // 1) Logarithmic zoom step helper progression
    expect(stepPdfZoom(0.25, 1)).toBe(0.33);
    expect(stepPdfZoom(1.0, 1)).toBe(1.1);
    expect(stepPdfZoom(1.1, 1)).toBe(1.25);
    expect(stepPdfZoom(1.0, -1)).toBe(0.9);
    expect(stepPdfZoom(0.25, -1)).toBe(0.25);
    expect(stepPdfZoom(5.0, 1)).toBe(6.0);
    expect(stepPdfZoom(6.0, 1)).toBe(6.0);
    expect(stepPdfZoom(6.0, -1)).toBe(5.0);

    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        page_count: 4,
        title: 'slice_e_test.pdf',
        pages: makePdfPages(4),
      }),
    );
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([
      { text: 'Intrinsic90Line', x: 0.72, y: 0.12, w: 0.04, h: 0.32, angle_deg: 90 },
    ]);

    render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer
          tab={{
            ...basePdfTab,
            doc_id: 43,
            view_state: { currentPage: 0, zoom: 1.0, layout: 'single' },
          }}
        />
      </I18nextProvider>,
    );

    // 2) Intrinsic /Rotate 90 text span rotates 90deg at user rotation=0, then cancels to 0deg at user rotation=270
    const span = await screen.findByText('Intrinsic90Line');
    expect(span).toHaveAttribute('data-pdf-angle', '90');
    expect(span.style.transform).toContain('rotate(90deg)');

    fireEvent.keyDown(window, { key: '[', code: 'BracketLeft' });
    await waitFor(() => {
      expect(screen.getByText('Intrinsic90Line')).toHaveAttribute('data-pdf-angle', '0');
    });
    expect(screen.getByText('Intrinsic90Line').style.transform).not.toContain('rotate(');

    // Reset rotation back to 0° for layout & zoom tests
    fireEvent.keyDown(window, { key: ']', code: 'BracketRight' });
    await waitFor(() => {
      expect(screen.getByText('Intrinsic90Line')).toHaveAttribute('data-pdf-angle', '90');
    });

    // 3) Single mode zoomed-in: PageDown/Space scrolls first before turning page; edge wheel turns with cooldown
    const stage = screen.getByTestId('pdf-viewport-stage');
    Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 900 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 600 });
    Object.defineProperty(stage, 'scrollHeight', { configurable: true, value: 1600 });
    stage.scrollTop = 0;

    fireEvent.keyDown(window, { key: 'PageDown' });
    expect(stage.scrollTop).toBeGreaterThan(0);
    expect(screen.getByText('Page 1 / 4')).toBeInTheDocument();

    // Jump to bottom edge -> PageDown advances to Page 2
    stage.scrollTop = 1000;
    fireEvent.keyDown(window, { key: 'PageDown' });
    await waitFor(() => {
      expect(screen.getByText('Page 2 / 4')).toBeInTheDocument();
    });

    // Page 2 bottom edge -> wheel down turns to Page 3, immediate second wheel within cooldown stays on Page 3
    stage.scrollTop = 1000;
    fireEvent.wheel(stage, { deltaY: 120 });
    await waitFor(() => {
      expect(screen.getByText('Page 3 / 4')).toBeInTheDocument();
    });
    stage.scrollTop = 1000;
    fireEvent.wheel(stage, { deltaY: 120 });
    expect(screen.getByText('Page 3 / 4')).toBeInTheDocument();

    // 4) Shell zoom +/- uses logarithmic ZOOM_STEPS (100% -> 110% -> 125% -> 110%)
    const pdfCtrl43 = zoomFitCapability('document:43')!;
    act(() => {
      pdfCtrl43.zoomIn?.();
    });
    expect(pdfCtrl43.getZoomLabel?.()).toBe('110%');
    act(() => {
      pdfCtrl43.zoomIn?.();
    });
    expect(pdfCtrl43.getZoomLabel?.()).toBe('125%');
    act(() => {
      pdfCtrl43.zoomOut?.();
    });
    expect(pdfCtrl43.getZoomLabel?.()).toBe('110%');

    // 5) Double-clicking a text span in Select mode does NOT zoom; double-clicking empty stage zooms to 200% then back to Fit Width
    fireEvent.doubleClick(screen.getByText('Intrinsic90Line'));
    expect(pdfCtrl43.getZoomLabel?.()).toBe('110%');

    fireEvent.doubleClick(stage, { clientX: 400, clientY: 300 });
    await waitFor(() => {
      expect(pdfCtrl43.getZoomLabel?.()).toBe('200%');
    });

    fireEvent.doubleClick(stage, { clientX: 400, clientY: 300 });
    await waitFor(() => {
      expect(pdfCtrl43.getZoomLabel?.()).not.toBe('200%');
    });
  });

  it('renders read-only annotation popovers, resizable sidebar, outline expand/collapse all, and narrow-window overflow menu', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageAnnotations').mockResolvedValue([
      {
        x: 0.15,
        y: 0.2,
        w: 0.04,
        h: 0.04,
        kind: 'note',
        author: 'Dr. Ada',
        contents: 'Verify equation (4) boundary condition.',
        modified_date: 'D:20260501120000Z',
      },
    ]);
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        page_count: 3,
        title: 'slice_g_test.pdf',
        pages: makePdfPages(3),
        outline: [
          makeOutline('Part 1', 1, 0),
          makeOutline('Section 1.1', 2, 1),
          makeOutline('Part 2', 1, 2),
        ],
      }),
    );

    const origWidth = window.innerWidth;
    try {
      render(
        <I18nextProvider i18n={i18n}>
          <PdfViewer
            tab={{
              ...basePdfTab,
              doc_id: 44,
              view_state: { currentPage: 0, zoom: 1.0, layout: 'single', sidebar: 'outline' },
            }}
          />
        </I18nextProvider>,
      );

      // 1) Read-only annotation badge opens popover with author & contents, closes cleanly
      const annotBtn = await screen.findByTestId('pdf-annot-0-0');
      fireEvent.click(annotBtn);
      const popover = await screen.findByTestId('pdf-annot-popover');
      expect(within(popover).getByText('Dr. Ada')).toBeInTheDocument();
      expect(
        within(popover).getByText('Verify equation (4) boundary condition.'),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('pdf-annot-close'));
      expect(screen.queryByTestId('pdf-annot-popover')).toBeNull();

      // 2) Outline Collapse All / Expand All
      expect(screen.getByText('Section 1.1')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('pdf-outline-collapse-all'));
      expect(screen.queryByText('Section 1.1')).toBeNull();
      fireEvent.click(screen.getByTestId('pdf-outline-expand-all'));
      expect(screen.getByText('Section 1.1')).toBeInTheDocument();

      // 3) Resizable sidebar drag & double-click reset to 256px
      const sidebar = screen.getByTestId('pdf-sidebar');
      const resizer = screen.getByTestId('pdf-sidebar-resizer');
      expect(sidebar.style.width).toBe('256px');
      await act(async () => {
        resizer.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 256 }));
        window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 336 }));
        window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      });
      await waitFor(() => {
        expect(sidebar.style.width).toBe('336px');
      });
      fireEvent.doubleClick(resizer);
      expect(sidebar.style.width).toBe('256px');

      // 4) Compact toolbar dropdowns are mutually exclusive and dismiss on Escape
      // Split & Presentation are promoted to layer 1 of the document bar (R1-D)
      expect(screen.getByTestId('pdf-split-toggle')).toBeInTheDocument();
      expect(screen.getByTestId('pdf-presentation-btn')).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('pdf-view-menu-btn'));
      const viewMenu = await screen.findByTestId('pdf-view-menu');
      expect(within(viewMenu).getByTestId('pdf-trim-margins-btn')).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('pdf-more-tools-btn'));
      expect(screen.queryByTestId('pdf-view-menu')).toBeNull();
      const moreMenu = await screen.findByTestId('pdf-more-tools-menu');
      expect(within(moreMenu).getByTestId('pdf-reading-guide-toggle')).toBeInTheDocument();

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByTestId('pdf-more-tools-menu')).toBeNull();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origWidth });
      fireEvent(window, new Event('resize'));
    }
  });

  it('supports cross-reference hover Peek, streaming search + highlight mute, Zen Mode + chapter breadcrumb, and Area Snapshot copy', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {}, zenMode: false });

    let capturedEventHandler: ((evt: import('../types/engine').EngineEventPayload) => void) | null =
      null;
    vi.spyOn(engineClient, 'onEngineEvent').mockImplementation(async (handler) => {
      capturedEventHandler = handler;
      return () => {};
    });
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    const cancelSpy = vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageAnnotations').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockImplementation(async (_id, pIdx) =>
      pIdx === 0
        ? [
            {
              x: 0.2,
              y: 0.2,
              w: 0.25,
              h: 0.04,
              target: { target_kind: 'internal_page', page_index: 2, target_y: 0.4 },
            },
          ]
        : [],
    );
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        page_count: 4,
        title: 'phase15_trio.pdf',
        pages: makePdfPages(4),
        outline: [
          makeOutline('1. Introduction', 1, 0),
          makeOutline('2. Architecture', 1, 2),
        ],
      }),
    );

    let resolveSearch!: (val: import('../types/engine').PdfSearchResponse) => void;
    let lastSearchReqId = 0;
    vi.spyOn(engineClient, 'pdfSearchDetailed').mockImplementation(
      (_docId, _q, _cs, _ww, reqId) => {
        lastSearchReqId = reqId;
        return new Promise((resolve) => {
          resolveSearch = resolve;
        });
      },
    );

    render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer
          tab={{
            ...basePdfTab,
            doc_id: 45,
            view_state: { currentPage: 0, zoom: 1.0, layout: 'single', sidebar: 'outline' },
          }}
        />
      </I18nextProvider>,
    );

    // 1) Bottom reading progress bar (physically separated from top tab strip) & active chapter breadcrumb
    const progressBar = await screen.findByTestId('pdf-progress-bar');
    expect(progressBar).toHaveAttribute('aria-valuenow', '25');
    expect(progressBar.previousElementSibling).not.toBeNull();
    expect(screen.getByTestId('pdf-chapter-breadcrumb')).toHaveTextContent('1. Introduction');

    // 2) Cross-reference hover Peek preview card -> Open in Split
    const linkBtn = await screen.findByTestId('pdf-link-0-0');
    fireEvent.mouseEnter(linkBtn, { clientX: 300, clientY: 200 });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 270));
    });
    const peekCard = await screen.findByTestId('pdf-link-peek');
    expect(within(peekCard).getByTestId('pdf-peek-img').getAttribute('src')).toContain(
      '/pdf/45/page/2?scale=1.50',
    );
    fireEvent.click(within(peekCard).getByTestId('pdf-peek-split'));
    expect(await screen.findByTestId('pdf-split-pane')).toBeInTheDocument();
    expect(screen.getByTestId('pdf-split-page-indicator')).toHaveTextContent('3 / 4');
    fireEvent.click(screen.getByTestId('pdf-split-close'));

    // 3) Streaming search progress + Stop + Highlight Mute / Unmute
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchInput = await screen.findByTestId('pdf-search-input');
    fireEvent.change(searchInput, { target: { value: 'Theorem' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    await waitFor(() => {
      expect(lastSearchReqId).toBeGreaterThan(0);
    });

    // Simulate incremental streaming batch before search completes
    await act(async () => {
      capturedEventHandler?.({
        event: 'viewer_event',
        viewer_kind: 'pdf',
        topic: 'search_progress',
        request_id: lastSearchReqId,
        doc_id: 45,
        payload: {
          scanned_pages: 2,
          total_pages: 4,
          truncated: false,
          done: false,
          matches: [
            {
              page_index: 0,
              rects: [{ x: 0.1, y: 0.3, w: 0.2, h: 0.03 }],
              snippet_before: 'See ',
              snippet_match: 'Theorem',
              snippet_after: ' 1',
            },
          ],
        },
      });
    });
    expect(screen.getByTestId('pdf-search-status')).toHaveTextContent('Scanning 2 / 4 (1)');
    expect(screen.getByTestId('pdf-search-stop')).toBeInTheDocument();

    // Complete search -> active highlight appears -> Mute hides it -> Next unmutes it
    await act(async () => {
      resolveSearch({
        total_matches: 1,
        truncated: false,
        scanned_no_text: false,
        matches: [
          {
            page_index: 0,
            rects: [{ x: 0.1, y: 0.3, w: 0.2, h: 0.03 }],
            snippet_before: 'See ',
            snippet_match: 'Theorem',
            snippet_after: ' 1',
          },
        ],
      });
    });
    expect(await screen.findByTestId('pdf-active-hit-0')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('pdf-search-mute-highlights'));
    expect(screen.queryByTestId('pdf-active-hit-0')).toBeNull();
    fireEvent.click(screen.getByText('Next'));
    expect(await screen.findByTestId('pdf-active-hit-0')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(cancelSpy).toHaveBeenCalled();

    // 4) Zen Mode (F11) hides sidebar & sets global zenMode; Escape exits cleanly
    expect(screen.getByTestId('pdf-sidebar')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'F11' });
    expect(useAppStore.getState().zenMode).toBe(true);
    expect(screen.queryByTestId('pdf-sidebar')).toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useAppStore.getState().zenMode).toBe(false);
    expect(screen.getByTestId('pdf-sidebar')).toBeInTheDocument();

    // UI-01: Escape then closes only the sidebar layer and refocuses its handle
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('pdf-sidebar')).toBeNull();
    expect(screen.getByTestId('pdf-toc-toggle-btn')).toHaveFocus();
    fireEvent.click(screen.getByTestId('pdf-toc-toggle-btn'));
    expect(await screen.findByTestId('pdf-sidebar')).toBeInTheDocument();

    // 5) Redundant PDF-only snapshot button is removed (top-level global Snapshot Studio owns it)
    fireEvent.click(screen.getByTestId('pdf-more-tools-btn'));
    expect(screen.queryByTestId('pdf-snapshot-btn')).toBeNull();
  });

  it('supports native Print (Ctrl+P & restricted), embedded Attachments open/save, Document Annotations overview, and Scanned PDF search hint', async () => {
    const i18n = await initI18nWithManifest();
    await i18n.changeLanguage('en');
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        page_count: 3,
        title: 'combo-a.pdf',
        pages: makePdfPages(3),
        attachments: [
          { index: 0, name: 'invoice.csv', size_bytes: 2048, modified_date: null },
        ],
      }),
    );
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageAnnotations').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();

    const listAnnotsSpy = vi.spyOn(engineClient, 'pdfListAllAnnotations').mockResolvedValue([
      {
        page_index: 2,
        annot_index: 0,
        x: 0.1,
        y: 0.4,
        w: 0.1,
        h: 0.05,
        kind: 'note',
        contents: 'Verify clause 4.2',
        author: 'Alice',
        modified_date: null,
      },
    ]);
    const openAttSpy = vi
      .spyOn(engineClient, 'pdfOpenAttachment')
      .mockResolvedValue('file:///C:/temp/invoice.csv');
    const saveAttSpy = vi.spyOn(engineClient, 'pdfSaveAttachment').mockResolvedValue(true);
    const printSpy = vi
      .spyOn(engineClient, 'pdfPrintDocument')
      .mockResolvedValueOnce({ printed: true, pages_printed: 3, restricted: false })
      .mockResolvedValueOnce({ printed: false, pages_printed: 0, restricted: true });
    vi.spyOn(engineClient, 'pdfSearchDetailed').mockResolvedValue({
      total_matches: 0,
      truncated: false,
      matches: [],
      scanned_no_text: true,
    });

    const onOpenUri = vi.fn();

    render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer
          tab={{ ...basePdfTab, doc_id: 46, view_state: { sidebar: 'outline' } }}
          onOpenUri={onOpenUri}
        />
      </I18nextProvider>,
    );
    await screen.findByTestId('pdf-page-0');

    // 1. Annotations tab lazy-loads all document annotations, filters & jumps to page 3
    fireEvent.click(await screen.findByTestId('pdf-sidebar-tab-annotations'));
    expect(await screen.findByTestId('pdf-doc-annot-0')).toHaveTextContent('Verify clause 4.2');
    expect(listAnnotsSpy).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('pdf-doc-annot-0'));
    expect(screen.getByTestId('pdf-page-jump-trigger')).toHaveTextContent('Page 3 / 3');

    // 2. Attachments tab appears because attachments.length > 0 -> Open & Save work cleanly
    fireEvent.click(screen.getByTestId('pdf-sidebar-tab-attachments'));
    expect(await screen.findByTestId('pdf-attachment-item-0')).toHaveTextContent('invoice.csv');
    fireEvent.click(screen.getByTestId('pdf-attachment-open-0'));
    await waitFor(() => {
      expect(openAttSpy).toHaveBeenCalledWith(46, 0);
      expect(onOpenUri).toHaveBeenCalledWith('file:///C:/temp/invoice.csv');
    });
    fireEvent.click(screen.getByTestId('pdf-attachment-save-0'));
    await waitFor(() => {
      expect(saveAttSpy).toHaveBeenCalledWith(46, 0);
    });

    // 3. Scanned image-only PDF search displays gentle no-text-layer hint in searchbar & sidebar
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchInput = await screen.findByTestId('pdf-search-input');
    fireEvent.change(searchInput, { target: { value: 'clause' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByTestId('pdf-search-status')).toHaveTextContent(
        'No searchable text layer detected',
      );
    });
    fireEvent.click(screen.getByTestId('pdf-sidebar-tab-search'));
    expect(await screen.findByTestId('pdf-search-scanned-hint')).toBeInTheDocument();

    // 4. Ctrl+P triggers native Print & File-menu Print shows permission restriction toast
    fireEvent.keyDown(window, { key: 'p', ctrlKey: true });
    await waitFor(() => {
      expect(printSpy).toHaveBeenCalledWith(46, 2);
      expect(screen.getByTestId('pdf-toast')).toHaveTextContent('Sent 3 page(s) to printer');
    });
    act(() => {
      printCapability('document:46')?.print();
    });
    await waitFor(() => {
      expect(screen.getByTestId('pdf-toast')).toHaveTextContent('Printing is disabled');
    });
  });

  it('frames figure peek upward around bottom-captioned figures, supports wheel pan and full-page toggle', async () => {
    // 1) Pure geometry: bottom-anchored Figure 1.4 (targetY=0.601, image 0.186..0.651, caption 0.667)
    const figCrop = computePdfPeekCrop(0.601, 'Figure 1.4:');
    expect(figCrop.h).toBeCloseTo(0.72, 2);
    expect(figCrop.y).toBeLessThan(0.1);
    expect(figCrop.y + figCrop.h).toBeGreaterThanOrEqual(0.7);

    // Non-figure section link keeps heading near top of focused crop
    const secCrop = computePdfPeekCrop(0.672, '(Section 5.1.2)');
    expect(secCrop.h).toBeCloseTo(0.52, 2);
    expect(secCrop.y).toBeCloseTo(0.48, 2);

    // 2) Component behavior: wheel panning and Full Page <-> Focus toggle
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <PdfLinkPeekCard
          docId={77}
          peek={{
            targetPage: 29,
            targetY: 0.601,
            clientX: 200,
            clientY: 200,
            linkLabel: 'Figure 1.4:',
          }}
          rotation={0}
          paperTone="original"
          theme="light"
          onMouseEnter={vi.fn()}
          onMouseLeave={vi.fn()}
          onJump={vi.fn()}
          onOpenSplit={vi.fn()}
        />
      </I18nextProvider>,
    );

    const img = screen.getByTestId('pdf-peek-img') as HTMLImageElement;
    const initialSrc = img.getAttribute('src') ?? '';
    expect(initialSrc).toContain('/pdf/77/page/29?scale=1.50');
    expect(initialSrc).toContain('ch=0.7200');

    // Wheel down pans crop window downward
    fireEvent.wheel(img.parentElement!, { deltaY: 120 });
    const pannedSrc = img.getAttribute('src') ?? '';
    expect(pannedSrc).not.toBe(initialSrc);

    // Toggle to Full page drops crop params; toggle back restores focused crop
    const modeToggle = screen.getByTestId('pdf-peek-mode-toggle');
    fireEvent.click(modeToggle);
    expect(img.getAttribute('src')).not.toContain('ch=');
    fireEvent.click(modeToggle);
    expect(img.getAttribute('src')).toContain('ch=0.7200');
  });

  it('keeps PDF text layer pointer-events-auto with text cursor, vertical hit-padding, selecting stabilizer, drag-safe link hover, and dblclick guard', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        page_count: 2,
        title: 'selection.pdf',
        pages: makePdfPages(2, 600, 800),
      }),
    );
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([
      { text: 'First selectable line', x: 0.1, y: 0.2, w: 0.4, h: 0.02, angle_deg: 0 },
      { text: 'LinkSpan', x: 0.1, y: 0.3, w: 0.2, h: 0.02, angle_deg: 0 },
    ]);
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockResolvedValue([
      {
        x: 0.1,
        y: 0.3,
        w: 0.2,
        h: 0.025,
        target: { target_kind: 'internal_page', page_index: 1, target_y: 0.1 },
        label: 'See p.2',
      },
    ]);
    vi.spyOn(engineClient, 'pdfGetPageAnnotations').mockResolvedValue([]);

    render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer tab={{ ...basePdfTab, doc_id: 99 }} />
      </I18nextProvider>,
    );

    const firstSpan = await screen.findByText('First selectable line');
    const textLayer = screen.getByTestId('pdf-text-layer-0');
    expect(textLayer).toHaveClass('pointer-events-auto', 'cursor-text', 'select-none');
    expect(firstSpan).toHaveClass('pointer-events-auto', 'select-text', 'cursor-text');
    expect(firstSpan.style.paddingBlock).toBeTruthy();
    expect(firstSpan.style.marginTop).toBeTruthy();

    // Starting drag selection on a span activates data-selecting="true" until mouseup
    fireEvent.mouseDown(firstSpan, { button: 0 });
    expect(textLayer).toHaveAttribute('data-selecting', 'true');
    fireEvent.mouseUp(window);
    expect(textLayer).not.toHaveAttribute('data-selecting');

    // Dragging across an internal link (buttons: 1) must NOT open a link peek popover
    const linkSpan = screen.getByText('LinkSpan');
    fireEvent.mouseEnter(linkSpan, { buttons: 1, clientX: 150, clientY: 250 });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 260));
    });
    expect(screen.queryByTestId('pdf-link-peek')).not.toBeInTheDocument();

    // Double-clicking a gap inside the text layer in Select mode must NOT trigger 200% zoom
    const ctrl99 = zoomFitCapability('document:99')!;
    expect(ctrl99.getZoomLabel?.()).toBe('100%');
    fireEvent.doubleClick(textLayer);
    expect(ctrl99.getZoomLabel?.()).toBe('100%');
  });

  it('keeps scroll hot-path stable, defers mid-scroll metadata IPC, and cleans up async event listener', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const unlistenSpy = vi.fn();
    let resolveEventListener!: (fn: () => void) => void;
    vi.spyOn(engineClient, 'onEngineEvent').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveEventListener = resolve;
        }),
    );
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        page_count: 10,
        title: 'scroll-perf.pdf',
        pages: makePdfPages(10),
      }),
    );
    const textSpy = vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageAnnotations').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();

    const addWinListenerSpy = vi.spyOn(window, 'addEventListener');
    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer tab={{ ...basePdfTab, doc_id: 101 }} />
      </I18nextProvider>,
    );

    await screen.findByTestId('pdf-page-0');
    const stage = screen.getByTestId('pdf-viewport-stage');
    const keydownBindsBefore = addWinListenerSpy.mock.calls.filter(
      (c) => c[0] === 'keydown',
    ).length;

    // One animation frame per scroll, even when the runner is busy. Start at
    // a nonzero performance.now() so the first scroll is a real sample.
    vi.useFakeTimers();
    try {
      const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      await tick(16);
      stage.scrollTop = 3200;
      fireEvent.scroll(stage);
      await tick(16);
      expect(screen.getByTestId('pdf-page-3')).toBeInTheDocument();
      expect(textSpy.mock.calls.some((c) => c[1] === 3)).toBe(false);

      stage.scrollTop = 7600;
      fireEvent.scroll(stage);
      await tick(16);
      expect(screen.getByTestId('pdf-page-7')).toBeInTheDocument();
      expect(screen.queryByTestId('pdf-page-3')).not.toBeInTheDocument();
      await tick(PDF_FAST_SCROLL_SETTLE_MS);
      expect(textSpy.mock.calls.some((c) => c[1] === 3)).toBe(false);
      expect(textSpy.mock.calls.some((c) => c[1] === 7)).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    // Scrolling must NOT rebind window keydown listeners
    const keydownBindsAfter = addWinListenerSpy.mock.calls.filter(
      (c) => c[0] === 'keydown',
    ).length;
    expect(keydownBindsAfter).toBe(keydownBindsBefore);
    addWinListenerSpy.mockRestore();

    // Unmounting before onEngineEvent resolves still invokes the returned unlisten callback
    unmount();
    await act(async () => {
      resolveEventListener(unlistenSpy);
      await Promise.resolve();
    });
    expect(unlistenSpy).toHaveBeenCalledTimes(1);
  });

  it('fixes Select-mode link hover highlight, non-passive peek wheel, rotated Back history, CJK copy, Escape layering, spread prefetch, streaming search, and GoTo input', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    // 1) CJK adjacent same-line spans copy without unwanted ASCII spaces
    const cjkContainer = document.createElement('div');
    cjkContainer.innerHTML = [
      '<span data-pdf-span="1" data-pdf-page="0" data-pdf-y="0.100" data-pdf-h="0.015">中文</span>',
      '<span data-pdf-span="1" data-pdf-page="0" data-pdf-y="0.100" data-pdf-h="0.015">测试</span>',
      '<span data-pdf-span="1" data-pdf-page="0" data-pdf-y="0.140" data-pdf-h="0.015">Hello</span>',
      '<span data-pdf-span="1" data-pdf-page="0" data-pdf-y="0.140" data-pdf-h="0.015">World</span>',
    ].join('');
    document.body.appendChild(cjkContainer);
    try {
      const spans = cjkContainer.querySelectorAll('span');
      const range = document.createRange();
      range.setStart(spans[0].firstChild!, 0);
      range.setEnd(spans[3].firstChild!, 5);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      expect(extractPdfSelectionText(sel, cjkContainer)).toBe('中文测试\n\nHello World');
    } finally {
      window.getSelection()?.removeAllRanges();
      cjkContainer.remove();
    }

    // 2) GoTo popover preserves typed input if currentPage updates while open
    const { rerender: rerenderGoto, unmount: unmountGoto } = render(
      <I18nextProvider i18n={i18n}>
        <PdfGoToPagePopover
          open={true}
          currentPage={0}
          pageCount={10}
          onJump={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nextProvider>,
    );
    const gotoInput = screen.getByTestId('pdf-goto-input') as HTMLInputElement;
    fireEvent.change(gotoInput, { target: { value: '8' } });
    rerenderGoto(
      <I18nextProvider i18n={i18n}>
        <PdfGoToPagePopover
          open={true}
          currentPage={2}
          pageCount={10}
          onJump={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nextProvider>,
    );
    expect(gotoInput.value).toBe('8');
    unmountGoto();

    // 3) Full viewer checks: link hover highlight without span title leak, non-passive peek wheel,
    //    Escape layering, streaming search Enter & selection retention, rotated Back, spread prefetch
    let capturedEventHandler: ((evt: import('../types/engine').EngineEventPayload) => void) | null =
      null;
    vi.spyOn(engineClient, 'onEngineEvent').mockImplementation(async (handler) => {
      capturedEventHandler = handler;
      return () => {};
    });
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        page_count: 8,
        title: 'p1-regressions.pdf',
        pages: makePdfPages(8, 600, 800),
      }),
    );
    vi.spyOn(engineClient, 'pdfGetPageText').mockImplementation(async (_docId, pIdx) =>
      pIdx === 0
        ? [
            { text: 'Normal span', x: 0.1, y: 0.1, w: 0.3, h: 0.02, angle_deg: 0 },
            { text: 'Figure 2', x: 0.1, y: 0.3, w: 0.2, h: 0.02, angle_deg: 0 },
          ]
        : [],
    );
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockImplementation(async (_docId, pIdx) =>
      pIdx === 0
        ? [
            {
              x: 0.1,
              y: 0.3,
              w: 0.2,
              h: 0.025,
              target: { target_kind: 'internal_page', page_index: 3, target_y: 0.6 },
              label: 'Figure 2',
            },
          ]
        : [],
    );
    vi.spyOn(engineClient, 'pdfGetPageAnnotations').mockResolvedValue([]);
    const prefetchSpy = vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();

    let resolveSearch!: (val: import('../types/engine').PdfSearchResponse) => void;
    const searchSpy = vi.spyOn(engineClient, 'pdfSearchDetailed').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSearch = resolve;
        }),
    );

    render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer tab={{ ...basePdfTab, doc_id: 102 }} />
      </I18nextProvider>,
    );

    const normalSpan = await screen.findByText('Normal span');
    const linkSpan = screen.getByText('Figure 2');
    const linkBtn = await screen.findByTestId('pdf-link-0-0');

    // Hovering link span highlights pdf-link-0-0 without polluting Normal span's title
    fireEvent.mouseEnter(linkSpan, { buttons: 0, clientX: 120, clientY: 200 });
    expect(linkBtn.className).toContain('border-sky-500/60');
    expect(normalSpan.getAttribute('title')).toBeNull();

    // Peek opens -> cancelable wheel inside peek viewport calls preventDefault() and does NOT dismiss peek
    await act(async () => {
      await new Promise((r) => setTimeout(r, 260));
    });
    const peekCard = await screen.findByTestId('pdf-link-peek');
    const peekImg = within(peekCard).getByTestId('pdf-peek-img');
    const beforePeekSrc = peekImg.getAttribute('src') ?? '';
    const wheelEvt = new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true });
    act(() => {
      peekImg.parentElement!.dispatchEvent(wheelEvt);
    });
    expect(wheelEvt.defaultPrevented).toBe(true);
    expect(screen.getByTestId('pdf-link-peek')).toBeInTheDocument();
    expect(peekImg.getAttribute('src')).not.toBe(beforePeekSrc);

    // Dismiss peek via Escape first, then test toolbar Escape layering with SearchBar
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('pdf-link-peek')).toBeNull();

    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchInput = await screen.findByTestId('pdf-search-input');
    fireEvent.click(screen.getByTestId('pdf-view-menu-btn'));
    expect(screen.getByTestId('pdf-view-menu')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('pdf-view-menu')).toBeNull();
    expect(screen.getByTestId('pdf-search-input')).toBeInTheDocument();

    // Streaming search: Enter mid-stream steps hits without restarting; completion keeps user selection
    fireEvent.change(searchInput, { target: { value: 'alpha' } });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 210));
    });
    expect(searchSpy).toHaveBeenCalledTimes(1);
    const matches = [
      {
        page_index: 0,
        rects: [{ x: 0.1, y: 0.1, w: 0.1, h: 0.02 }],
        snippet_before: 'a ',
        snippet_match: 'alpha',
        snippet_after: ' 1',
      },
      {
        page_index: 2,
        rects: [{ x: 0.1, y: 0.2, w: 0.1, h: 0.02 }],
        snippet_before: 'b ',
        snippet_match: 'alpha',
        snippet_after: ' 2',
      },
    ];
    await act(async () => {
      const reqId = (searchSpy.mock.calls[0]?.[4] as number | undefined) ?? 0;
      capturedEventHandler?.({
        event: 'viewer_event',
        viewer_kind: 'pdf',
        doc_id: 102,
        request_id: reqId,
        topic: 'search_progress',
        payload: {
          scanned_pages: 4,
          total_pages: 8,
          matches,
          truncated: false,
          done: false,
        },
      });
    });
    // Pressing Enter while still streaming steps to match 2 (on page 2) without re-invoking pdfSearchDetailed
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    expect(searchSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('pdf-active-hit-2')).toBeInTheDocument();

    // Resolving streaming search preserves user-selected activeMatchIdx (index 1 -> 2 / 2)
    await act(async () => {
      resolveSearch({
        total_matches: 2,
        truncated: false,
        matches,
        scanned_no_text: false,
      });
      await Promise.resolve();
    });
    expect(screen.getByTestId('pdf-search-status')).toHaveTextContent('2 / 2');
    // The event channel can deliver a last batch after the complete response.
    await act(async () => {
      capturedEventHandler?.({
        event: 'viewer_event', viewer_kind: 'pdf', doc_id: 102,
        request_id: searchSpy.mock.calls[0]?.[4] ?? 0, topic: 'search_progress',
        payload: { scanned_pages: 8, total_pages: 8, matches, truncated: false, done: true },
      });
    });
    expect(screen.getByTestId('pdf-search-status')).toHaveTextContent('2 / 2');
    fireEvent.keyDown(window, { key: 'Escape' });

    // Rotated 90° Back history must NOT double-rotate normY
    fireEvent.keyDown(window, { key: ']' });
    const stage = screen.getByTestId('pdf-viewport-stage');
    stage.scrollTop = 450;
    fireEvent.scroll(stage);
    fireEvent.click(screen.getByTestId('pdf-page-jump-trigger'));
    fireEvent.change(await screen.findByTestId('pdf-goto-input'), { target: { value: '5' } });
    fireEvent.click(screen.getByTestId('pdf-goto-submit'));
    const beforeBackTop = stage.scrollTop;
    fireEvent.keyDown(window, { key: 'ArrowLeft', altKey: true });
    expect(screen.getByTestId('pdf-page-jump-trigger')).toHaveTextContent('Page 1 / 8');
    expect(stage.scrollTop).not.toBe(beforeBackTop);
    expect(Math.abs(stage.scrollTop - 450)).toBeLessThan(35);

    // Spread mode prefetch includes next spread's left page (+2) instead of skipping it
    fireEvent.click(screen.getByTestId('pdf-view-menu-btn'));
    fireEvent.click(await screen.findByTestId('pdf-layout-continuous_spread'));
    fireEvent.click(screen.getByTestId('pdf-next-page-btn')); // moves to row [1, 2] -> currentPage = 1
    prefetchSpy.mockClear();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 210));
    });
    expect(prefetchSpy).toHaveBeenCalled();
    const prefetchedPages = prefetchSpy.mock.calls[0]?.[1] ?? [];
    expect(prefetchedPages).toContain(3); // next spread left page (currentPage=1 -> +2 = index 3)
  });

  it('Slice P3: defaults sidebar collapsed, supports edge-arrow & right-docked resize, 5-group minimal bar, floating search & nav pills, clickable status badges, shortcuts, and 2-click bookmark clear', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    await i18n.changeLanguage('en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageAnnotations').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageContentBox').mockResolvedValue({ x: 0.1, y: 0.1, w: 0.8, h: 0.8 });
    const clearBmSpy = mockBookmarkClient([
      {
        id: 'bm-1',
        title: 'Chapter 1',
        anchor: { kind: 'pdf_page_rect', page_index: 0, x: 0, y: 0, w: 1, h: 1 },
        preview: null,
        stale: false,
        needs_review: false,
        created_at: 1000,
      },
    ]);
    vi.spyOn(engineClient, 'pdfSearchDetailed').mockResolvedValue({
      total_matches: 2,
      truncated: false,
      scanned_no_text: false,
      matches: [
        {
          page_index: 0,
          rects: [{ x: 0.1, y: 0.2, w: 0.2, h: 0.03 }],
          snippet_before: 'Intro ',
          snippet_match: 'Signal',
          snippet_after: ' A',
        },
        {
          page_index: 3,
          rects: [{ x: 0.1, y: 0.4, w: 0.2, h: 0.03 }],
          snippet_before: 'Late ',
          snippet_match: 'Signal',
          snippet_after: ' B',
        },
      ],
    });

    // Part A: No outline -> edge arrow hidden, sidebar collapsed by default, Ctrl+B falls back to thumbs
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        page_count: 5,
        title: 'no-outline.pdf',
        pages: makePdfPages(5),
        outline: [],
      }),
    );
    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer tab={{ ...basePdfTab, doc_id: 49 }} />
      </I18nextProvider>,
    );
    await screen.findByTestId('pdf-page-0');
    expect(screen.queryByTestId('pdf-sidebar')).toBeNull();
    expect(screen.getByTestId('pdf-toc-toggle-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('pdf-sidebar-toggle')).toBeNull();
    expect(screen.queryByTestId('pdf-tool-select')).toBeNull();
    expect(screen.queryByTestId('pdf-tool-hand')).toBeNull();
    expect(screen.queryByTestId('pdf-quick-fit-btn')).toBeNull();
    expect(screen.queryByTestId('pdf-nav-pill')).toBeNull();

    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    expect(await screen.findByTestId('pdf-sidebar')).toBeInTheDocument();
    expect(screen.getByTestId('pdf-sidebar-tab-thumbs')).toHaveAttribute('aria-selected', 'true');
    unmount();

    // Part B: With outline -> right-docked sidebar, edge arrow, zoom menu, 3-way tone, floating search/nav, clickable badges, shortcuts, 2-click clear
    useAppStore.getState().setTocSide('right');
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        page_count: 5,
        title: 'with-outline.pdf',
        pages: makePdfPages(5),
        outline: [
          makeOutline('Part I', 1, 0),
          makeOutline('Part II', 1, 2),
        ],
      }),
    );

    try {
      render(
        <I18nextProvider i18n={i18n}>
          <PdfViewer tab={{ ...basePdfTab, doc_id: 50 }} />
        </I18nextProvider>,
      );

      await screen.findByTestId('pdf-page-0');
      expect(screen.queryByTestId('pdf-sidebar')).toBeNull();
      const tocToggle = screen.getByTestId('pdf-toc-toggle-btn');
      fireEvent.click(tocToggle);

      const sidebar = await screen.findByTestId('pdf-sidebar');
      const resizer = screen.getByTestId('pdf-sidebar-resizer');
      expect(resizer.className).toContain('start-0');
      expect(sidebar.style.width).toBe('256px');

      // Right-docked resizer grows when dragged left (decreasing clientX)
      await act(async () => {
        resizer.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 600 }));
        window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 520 }));
        window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      });
      expect(sidebar.style.width).toBe('336px');

      // 2-click Clear Bookmarks guard
      fireEvent.click(screen.getByTestId('pdf-sidebar-tab-bookmarks'));
      const clearBtn = await screen.findByTestId('pdf-bookmark-clear-btn');
      expect(clearBtn).toHaveTextContent('Clear');
      fireEvent.click(clearBtn);
      expect(clearBmSpy).not.toHaveBeenCalled();
      expect(clearBtn).toHaveTextContent('Confirm Clear?');
      fireEvent.click(clearBtn);
      await waitFor(() => {
        expect(clearBmSpy).toHaveBeenCalledWith(expect.objectContaining({docId: 50, intent:{kind:'clear'}}));
      });

      // Click chapter breadcrumb in status bar -> switches sidebar to Outline
      fireEvent.click(screen.getByTestId('pdf-chapter-breadcrumb'));
      expect(screen.getByTestId('pdf-sidebar-tab-outline')).toHaveAttribute('aria-selected', 'true');

      // Click outline Part II -> pushes nav history & shows contextual floating nav pill
      fireEvent.click(screen.getByTestId('pdf-outline-item-1'));
      expect(screen.getByTestId('pdf-page-jump-trigger')).toHaveTextContent('Page 3 / 5');
      const navPill = await screen.findByTestId('pdf-nav-pill');
      fireEvent.click(within(navPill).getByTestId('pdf-nav-pill-back'));
      expect(screen.getByTestId('pdf-page-jump-trigger')).toHaveTextContent('Page 1 / 5');
      expect(within(navPill).getByTestId('pdf-nav-pill-forward')).not.toBeDisabled();

      // Rotate + Trim Margins -> status bar badges appear and click-to-toggle/reset works
      fireEvent.keyDown(window, { key: ']' });
      const rotBadge = await screen.findByTestId('pdf-rotation-badge');
      expect(rotBadge).toHaveTextContent('90°');
      fireEvent.click(rotBadge);
      expect(screen.queryByTestId('pdf-rotation-badge')).toBeNull();

      fireEvent.click(screen.getByTestId('pdf-view-menu-btn'));
      fireEvent.click(await screen.findByTestId('pdf-trim-margins-btn'));
      // Switch paper tone directly via Dark Soft button
      fireEvent.click(screen.getByTestId('pdf-paper-tone-dark_soft'));
      expect(screen.getByTestId('pdf-page-visual-0').style.filter).toContain('invert(');
      const trimBadge = await screen.findByTestId('pdf-trim-badge');
      fireEvent.click(trimBadge);
      expect(screen.queryByTestId('pdf-trim-badge')).toBeNull();

      // Reserves Ctrl+1 / Ctrl+2 for shell tab switching; pointer tool & fit actions remain intact
      const ctrl50 = zoomFitCapability('document:50')!;
      expect(ctrl50.fitWidth).toBeTypeOf('function');
      expect(ctrl50.fitPage).toBeTypeOf('function');
      expect(ctrl50.actualSize).toBeTypeOf('function');

      // Pointer tool (Select / Hand) moved cleanly into More Tools popover
      fireEvent.click(screen.getByTestId('pdf-more-tools-btn'));
      const moreMenu = await screen.findByTestId('pdf-more-tools-menu');
      fireEvent.click(within(moreMenu).getByTestId('pdf-tool-hand'));
      expect(screen.getByTestId('pdf-viewport-stage').className).toContain('cursor-grab');

      // Ctrl+1 & Ctrl+2 do not hijack zoom in PdfViewer; shell Fit Page action still updates zoom
      const stageEl = screen.getByTestId('pdf-viewport-stage');
      Object.defineProperty(stageEl, 'clientWidth', { configurable: true, value: 900 });
      Object.defineProperty(stageEl, 'clientHeight', { configurable: true, value: 500 });
      fireEvent(window, new Event('resize'));
      const ctrl1 = new KeyboardEvent('keydown', { key: '1', ctrlKey: true, cancelable: true });
      const ctrl2 = new KeyboardEvent('keydown', { key: '2', ctrlKey: true, cancelable: true });
      window.dispatchEvent(ctrl1);
      window.dispatchEvent(ctrl2);
      expect(ctrl1.defaultPrevented).toBe(false);
      expect(ctrl2.defaultPrevented).toBe(false);
      expect(ctrl50.getZoomLabel?.()).toBe('100%');
      act(() => {
        ctrl50.fitPage?.();
      });
      expect(ctrl50.getZoomLabel?.()).not.toBe('100%');

      // Floating search pill disables Prev/Next when 0 matches, and F3 / Shift+F3 steps matches
      fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
      expect(await screen.findByTestId('pdf-search-bar')).toBeInTheDocument();
      expect(screen.getByTestId('pdf-search-prev')).toBeDisabled();
      expect(screen.getByTestId('pdf-search-next')).toBeDisabled();

      fireEvent.change(screen.getByTestId('pdf-search-input'), { target: { value: 'Signal' } });
      fireEvent.keyDown(screen.getByTestId('pdf-search-input'), { key: 'Enter' });
      await waitFor(() => {
        expect(screen.getByTestId('pdf-search-status')).toHaveTextContent('1 / 2');
      });
      fireEvent.keyDown(window, { key: 'F3' });
      expect(screen.getByTestId('pdf-search-status')).toHaveTextContent('2 / 2');
      fireEvent.keyDown(window, { key: 'F3', shiftKey: true });
      expect(screen.getByTestId('pdf-search-status')).toHaveTextContent('1 / 2');
    } finally {
      useAppStore.getState().setTocSide('left');
    }
  });

  it('PDF-05: DPR-adaptive scales cover physical pixels without crop-floor oversampling, and DPR changes re-render', () => {
    const a1 = { page_index: 0, width_pt: 2384, height_pt: 1684, label: null } as PdfPageMetric;
    // Oversized engineering page enters crop mode at low zoom...
    expect(shouldUseCropRendering(a1, 1, 0, 1)).toBe(true);
    expect(shouldUseCropRendering(a1, 0.5, 0, 2)).toBe(true);
    // ...but the crop scale now tracks physical pixels (target 1.33 -> 1.5),
    // not the old 2.5 floor (1.88x linear / 3.5x pixel oversampling).
    expect(computeCropRenderScale(1, 1)).toBe(1.5);
    expect(computeCropRenderScale(0.5, 2)).toBe(1.5);
    expect(computeCropRenderScale(1.5, 1)).toBe(2);
    // DPR 1 vs 2 at 100% zoom: distinct quantized scales (distinct cache keys).
    expect(computeFullPageRenderScale(1, 1)).toBe(1.5);
    expect(computeFullPageRenderScale(1, 2)).toBe(2.75);
    // 600% is capped at 8x even on DPR 2 (target 16x): bounded tile memory.
    expect(computeCropRenderScale(6, 1)).toBe(8);
    expect(computeCropRenderScale(6, 2)).toBe(8);

    // Cross-monitor DPR change must re-render even at unchanged CSS size.
    const listeners = new Set<() => void>();
    const originalDpr = window.devicePixelRatio;
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true });
    window.matchMedia = ((query: string) => ({
      matches: true,
      media: query,
      addEventListener: (_: string, cb: () => void) => listeners.add(cb),
      removeEventListener: (_: string, cb: () => void) => listeners.delete(cb),
    })) as unknown as typeof window.matchMedia;
    function DprProbe() {
      return <div data-testid="dpr-probe">{useDevicePixelRatio()}</div>;
    }
    try {
      render(<DprProbe />);
      expect(screen.getByTestId('dpr-probe')).toHaveTextContent('1');
      Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true });
      act(() => {
        [...listeners].forEach((cb) => cb());
      });
      expect(screen.getByTestId('dpr-probe')).toHaveTextContent('2');
    } finally {
      Object.defineProperty(window, 'devicePixelRatio', {
        value: originalDpr,
        configurable: true,
      });
      window.matchMedia = originalMatchMedia;
    }
  });

  it('Slice P4: quantizes render scales, previews Ctrl+Wheel via GPU scale before committing once, and reuses high-zoom crops via hysteresis', async () => {
    // 1) Pure geometry: 0.25-step quantization + crop hysteresis
    expect(computeFullPageRenderScale(0.25, 1)).toBe(0.75);
    expect(computeFullPageRenderScale(1.0, 1)).toBe(1.5);
    expect(computeFullPageRenderScale(1.37, 1)).toBe(2.0);
    expect(computeFullPageRenderScale(1.41, 1)).toBe(2.0);
    expect(computeCropRenderScale(2.6, 1)).toBe(3.5);
    expect(computeCropRenderScale(2.61, 1)).toBe(3.5);

    const pageBounds = { left: 20, top: 20, width: 2448, height: 3168 };
    const cachedCrop = computeNormalizedViewportCrop(pageBounds, {
      scrollLeft: 0,
      scrollTop: 500,
      width: 800,
      height: 600,
    });
    expect(cachedCrop).not.toBeNull();
    // Tiny pan within overscan safety band reuses previous crop
    expect(
      shouldReuseViewportCrop(cachedCrop!, pageBounds, {
        scrollLeft: 0,
        scrollTop: 525,
        width: 800,
        height: 600,
      }),
    ).toBe(true);
    // Large scroll past overscan boundary requires fresh crop
    expect(
      shouldReuseViewportCrop(cachedCrop!, pageBounds, {
        scrollLeft: 0,
        scrollTop: 1100,
        width: 800,
        height: 600,
      }),
    ).toBe(false);

    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    await i18n.changeLanguage('en');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageAnnotations').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        page_count: 3,
        title: 'gpu-zoom.pdf',
        pages: makePdfPages(3),
      }),
    );

    render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer tab={{ ...basePdfTab, doc_id: 51 }} />
      </I18nextProvider>,
    );

    const page0 = await screen.findByTestId('pdf-page-0');
    const origWidthPx = Number.parseInt(page0.style.width, 10);
    const stage = screen.getByTestId('pdf-viewport-stage');
    Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 800 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 600 });
    fireEvent(window, new Event('resize'));

    // 2) Rapid Ctrl+Wheel applies GPU composite transform without mutating page width immediately
    act(() => {
      stage.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: -120,
          clientX: 400,
          clientY: 300,
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      stage.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: -120,
          clientX: 400,
          clientY: 300,
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    const zoomCanvas = screen.getByTestId('pdf-zoom-canvas');
    expect(zoomCanvas.style.transform).toContain('scale(');
    expect(Number.parseInt(screen.getByTestId('pdf-page-0').style.width, 10)).toBe(origWidthPx);

    // Wait >120ms settle -> GPU transform clears and page commits once at zoomed width
    await act(async () => {
      await new Promise((r) => setTimeout(r, 160));
    });
    expect(zoomCanvas.style.transform).toBe('');
    const settledWidthPx = Number.parseInt(screen.getByTestId('pdf-page-0').style.width, 10);
    expect(settledWidthPx).toBeGreaterThan(origWidthPx);

    // 3) Interrupting an active wheel preview with Ctrl+0 cancels timer & clears transform cleanly
    const ctrl51 = zoomFitCapability('document:51')!;
    act(() => {
      stage.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: -120,
          clientX: 400,
          clientY: 300,
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(screen.getByTestId('pdf-zoom-canvas').style.transform).toContain('scale(');
    fireEvent.keyDown(window, { key: '0', ctrlKey: true });
    expect(screen.getByTestId('pdf-zoom-canvas').style.transform).toBe('');
    expect(ctrl51.getZoomLabel?.()).toBe('100%');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 160));
    });
    expect(ctrl51.getZoomLabel?.()).toBe('100%');

    // 4) High-zoom (400%) hysteresis reuses crop on micro-scroll and updates on large scroll
    act(() => {
      for (let i = 0; i < 8; i += 1) ctrl51.zoomIn?.();
    });
    stage.scrollTop = 500;
    fireEvent.scroll(stage);
    await waitFor(() => {
      expect(screen.getByTestId('pdf-page-crop-0').getAttribute('src')).toContain('cy=0.0600');
    });
    const cropSrc1 = screen.getByTestId('pdf-page-crop-0').getAttribute('src');

    // Micro-scroll (+20px): hysteresis preserves exact same crop URL
    stage.scrollTop = 520;
    fireEvent.scroll(stage);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });
    expect(screen.getByTestId('pdf-page-crop-0').getAttribute('src')).toBe(cropSrc1);

    // Large scroll (+1200px): crosses overscan guard and triggers updated crop URL
    stage.scrollTop = 1720;
    fireEvent.scroll(stage);
    await waitFor(() => {
      expect(screen.getByTestId('pdf-page-crop-0').getAttribute('src')).not.toBe(cropSrc1);
    });
  });

  it('shows truncated badge in PdfSearchBar and persists Lossless PNG render toggle', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    // 1) buildPdfPageAssetUrl emits lossless=1 only when enabled
    expect(buildPdfPageAssetUrl(7, 0, 1.5, 0, { lossless: false })).not.toContain('lossless=1');
    expect(buildPdfPageAssetUrl(7, 0, 1.5, 0, { lossless: true })).toContain('lossless=1');

    // 2) PdfSearchBar renders pdf-search-truncated when searchTruncated is true
    const inputRef = { current: null };
    const { unmount: unmountBar } = render(
      <I18nextProvider i18n={i18n}>
        <PdfSearchBar
          searchInputRef={inputRef}
          searchQuery="alpha"
          searchCaseSensitive={false}
          searchWholeWord={false}
          searching={false}
          searchProgress={null}
          searchMatchesCount={1000}
          searchTruncated={true}
          searchScannedNoText={false}
          activeMatchIdx={0}
          highlightsMuted={false}
          sidebar="none"
          onQueryChange={vi.fn()}
          onEnter={vi.fn()}
          onToggleCaseSensitive={vi.fn()}
          onToggleWholeWord={vi.fn()}
          onStopSearch={vi.fn()}
          onStepHit={vi.fn()}
          onToggleMuteHighlights={vi.fn()}
          onOpenSearchSidebar={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('pdf-search-truncated')).toHaveTextContent('1000+ capped');
    unmountBar();

    // 3) Toggling pdf-lossless-render-btn persists pdf.lossless_render and appends lossless=1 to page URLs
    useAppStore.getState().setPdfLosslessRender(false);
    vi.spyOn(engineClient, 'pdfGetInfo').mockResolvedValue(
      makePdfInfo({
        plugin_installed: true,
        page_count: 1,
        title: 'lossless.pdf',
        pages: makePdfPages(1),
      }),
    );
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageAnnotations').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    const prefsSetSpy = vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer tab={{ ...basePdfTab, doc_id: 109 }} />
      </I18nextProvider>,
    );

    const visual = await screen.findByTestId('pdf-page-visual-0');
    expect(visual.querySelector('img')?.getAttribute('src')).not.toContain('lossless=1');

    fireEvent.click(screen.getByTestId('pdf-view-menu-btn'));
    fireEvent.click(await screen.findByTestId('pdf-lossless-render-btn'));

    expect(prefsSetSpy).toHaveBeenCalledWith('pdf.lossless_render', true);
    await waitFor(() => {
      const imgs = screen.getByTestId('pdf-page-visual-0').querySelectorAll('img');
      expect(imgs[0]?.getAttribute('src')).toContain('lossless=1');
    });
    useAppStore.getState().setPdfLosslessRender(false);
  });

  it('renders first page immediately via progressive info and cancels pending details on unmount', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    let rejectDetails!: (reason?: unknown) => void;
    let detailsReqId = 0;
    const initSpy = vi.spyOn(engineClient, 'pdfGetInitialInfo').mockResolvedValue({
      plugin_installed: true,
      password_required: false,
      page_count: 50,
      title: 'huge.pdf',
      initial_pages: makePdfPages(2),
      encrypted: false,
      details_complete: false,
    });
    const detailsSpy = vi
      .spyOn(engineClient, 'pdfGetDocumentDetails')
      .mockImplementation((_docId, reqId) => {
        detailsReqId = reqId;
        return new Promise((_, reject) => {
          rejectDetails = reject;
        });
      });
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageAnnotations').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    const cancelSpy = vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer tab={{ ...basePdfTab, doc_id: 110 }} />
      </I18nextProvider>,
    );

    const visual = await screen.findByTestId('pdf-page-visual-0');
    expect(visual).toBeInTheDocument();
    expect(initSpy).toHaveBeenCalledWith(110);
    await waitFor(() => expect(detailsSpy).toHaveBeenCalledTimes(1));

    unmount();
    expect(detailsReqId).toBeGreaterThan(0);
    expect(cancelSpy).toHaveBeenCalledWith(detailsReqId);
    rejectDetails(new Error('cancelled'));
  });

  it('skips eager 0.5x low-res render on settled initial paint and falls back to low-priority preview only when slow', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'pdfGetInitialInfo').mockResolvedValue({
      plugin_installed: true,
      password_required: false,
      page_count: 1,
      title: 'single-render.pdf',
      initial_pages: makePdfPages(1),
      encrypted: false,
      details_complete: true,
    });
    vi.spyOn(engineClient, 'pdfGetDocumentDetails').mockResolvedValue({
      page_count: 1,
      pages: makePdfPages(1),
      outline: [],
      metadata: {
        title: 'single-render.pdf',
        author: null,
        subject: null,
        keywords: null,
        creator: null,
        producer: null,
        creation_date: null,
        mod_date: null,
        pdf_version: '1.7',
        permissions: 0,
        encrypted: false,
      },
      attachments: [],
    });
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageAnnotations').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer tab={{ ...basePdfTab, doc_id: 111 }} />
      </I18nextProvider>,
    );

    const visual = await screen.findByTestId('pdf-page-visual-0');
    // On settled initial paint, only the HiDPI image is issued immediately (no competing 0.5x render).
    const initialImgs = Array.from(visual.querySelectorAll('img'));
    expect(initialImgs).toHaveLength(1);
    expect(initialImgs[0].getAttribute('data-testid')).toBe('pdf-page-hi-0');
    expect(initialImgs[0].getAttribute('src')).not.toContain('scale=0.50');
    expect(initialImgs[0].getAttribute('src')).not.toContain('pri=low');
    expect(initialImgs[0].getAttribute('src')).not.toContain('pri=normal');
    expect(screen.queryByTestId('pdf-page-low-0')).not.toBeInTheDocument();

    // If the HiDPI frame hasn't landed within the fallback delay (140ms), a low-priority 0.5x placeholder mounts.
    const lowImg = await screen.findByTestId('pdf-page-low-0', undefined, { timeout: 500 });
    expect(lowImg.getAttribute('src')).toContain('scale=0.50');
    expect(lowImg.getAttribute('src')).toContain('pri=low');

    // Once HiDPI finishes loading, the low-res fallback unmounts cleanly.
    const hiImg = screen.getByTestId('pdf-page-hi-0');
    fireEvent.load(hiImg);
    await waitFor(() => {
      expect(screen.queryByTestId('pdf-page-low-0')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('pdf-page-hi-0').getAttribute('alt')).toBeTruthy();

    unmount();
  });

  it('R1-D: renders clickable scrollbar search hit markers and promotes split/presentation buttons to layer 1', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'pdfGetInitialInfo').mockResolvedValue({
      plugin_installed: true,
      password_required: false,
      page_count: 4,
      title: 'Search Markers PDF',
      initial_pages: makePdfPages(4),
      encrypted: false,
      details_complete: true,
    });
    vi.spyOn(engineClient, 'pdfGetDocumentDetails').mockResolvedValue({
      page_count: 4,
      pages: makePdfPages(4),
      outline: [],
      metadata: {
        title: 'Search Markers PDF',
        author: null,
        subject: null,
        keywords: null,
        creator: null,
        producer: null,
        creation_date: null,
        mod_date: null,
        pdf_version: '1.7',
        permissions: 0,
        encrypted: false,
      },
      attachments: [],
    });
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageAnnotations').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfSearchDetailed').mockResolvedValue({
      total_matches: 2,
      truncated: false,
      scanned_no_text: false,
      matches: [
        {
          page_index: 0,
          snippet_before: 'First ',
          snippet_match: 'hit',
          snippet_after: ' on page 1',
          rects: [{ x: 0.1, y: 0.2, w: 0.2, h: 0.05 }],
        },
        {
          page_index: 3,
          snippet_before: 'Second ',
          snippet_match: 'hit',
          snippet_after: ' on page 4',
          rects: [{ x: 0.1, y: 0.8, w: 0.2, h: 0.05 }],
        },
      ],
    });

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <PdfViewer tab={{ ...basePdfTab, doc_id: 112 }} />
      </I18nextProvider>,
    );

    await screen.findByTestId('pdf-page-visual-0');

    // Promoted Split & Presentation buttons live on layer 1 without opening More Tools
    expect(screen.getByTestId('pdf-split-toggle')).toBeInTheDocument();
    expect(screen.getByTestId('pdf-presentation-btn')).toBeInTheDocument();

    // Open search and submit query -> scrollbar markers appear
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchInput = await screen.findByTestId('pdf-search-input');
    fireEvent.change(searchInput, { target: { value: 'hit' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });

    const markerTrack = await screen.findByTestId('pdf-search-scrollbar-markers');
    const activeMarker = within(markerTrack).getByTestId('pdf-search-marker-active');
    const inactiveMarker = within(markerTrack).getByTestId('pdf-search-marker');
    expect(activeMarker).toBeInTheDocument();
    expect(inactiveMarker).toBeInTheDocument();

    // Clicking the page-4 marker jumps focus to that hit
    fireEvent.click(inactiveMarker);
    await waitFor(() => {
      expect(within(markerTrack).getByTestId('pdf-search-marker-active')).toHaveAttribute(
        'title',
        expect.stringContaining('4'),
      );
    });

    unmount();
  });

  it('W3: distinguishes slow reading scroll (1 HiDPI render) from fast fling (low-res first, settled HiDPI) and aligns lossless/crop prefetch', async () => {
    // 1. Scroll velocity tracker unit check
    const motion = createPdfScrollMotion();
    recordPdfScrollSample(motion, 0, 100);
    // Calm reading scroll: 20px per 40ms = 500 px/s -> not fast
    recordPdfScrollSample(motion, 20, 140);
    recordPdfScrollSample(motion, 40, 180);
    expect(isPdfFastScrolling(motion, 190)).toBe(false);

    // Fast fling: 120px per 16ms = 7500 px/s -> fast, decays after idle window (>160ms)
    recordPdfScrollSample(motion, 160, 196);
    recordPdfScrollSample(motion, 280, 212);
    expect(isPdfFastScrolling(motion, 220)).toBe(true);
    expect(isPdfFastScrolling(motion, 400)).toBe(false);

    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'pdfGetPageText').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageLinks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'pdfGetPageAnnotations').mockResolvedValue([]);

    // 2. Slow-scroll single page fires HiDPI immediately and does NOT mount low-res at 140ms (queueDepth=1)
    vi.useFakeTimers();
    try {
      const slowHint = () => ({ fastScroll: false, metadataDelayMs: 0, hiQueueDepth: 1 });
      const slowMount = render(
        <I18nextProvider i18n={i18n}>
          <PdfPageSurface
            docId={310}
            metric={{ page_index: 0, width_pt: 595, height_pt: 842, label: null }}
            zoom={1}
            rotation={0}
            handMode={false}
            paperTone="original"
            theme="light"
            contentBox={null}
            viewportCrop={null}
            getScrollRenderHint={slowHint}
            highlights={[]}
            pageLabel="Page 1"
          />
        </I18nextProvider>,
      );
      expect(screen.getByTestId('pdf-page-hi-0')).toBeInTheDocument();
      expect(screen.queryByTestId('pdf-page-low-0')).not.toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      // Queue depth < 2 keeps slow-scrolling page at 1 render past 140ms.
      expect(screen.queryByTestId('pdf-page-low-0')).not.toBeInTheDocument();
      slowMount.unmount();

      // 3. Fast-fling mount shows low-res placeholder immediately and defers HiDPI until velocity settles
      let fastFlag = true;
      const fastHint = () => ({
        fastScroll: fastFlag,
        metadataDelayMs: fastFlag ? 120 : 0,
        hiQueueDepth: 2,
      });
      const fastMount = render(
        <I18nextProvider i18n={i18n}>
          <PdfPageSurface
            docId={311}
            metric={{ page_index: 2, width_pt: 595, height_pt: 842, label: null }}
            zoom={1}
            rotation={0}
            handMode={false}
            paperTone="original"
            theme="light"
            contentBox={null}
            viewportCrop={null}
            getScrollRenderHint={fastHint}
            highlights={[]}
            pageLabel="Page 3"
          />
        </I18nextProvider>,
      );
      expect(screen.getByTestId('pdf-page-low-2')).toBeInTheDocument();
      expect(screen.queryByTestId('pdf-page-hi-2')).not.toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(PDF_FAST_SCROLL_SETTLE_MS);
      });
      // Still fast-scrolling -> HiDPI stays deferred.
      expect(screen.queryByTestId('pdf-page-hi-2')).not.toBeInTheDocument();

      fastFlag = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(PDF_FAST_SCROLL_SETTLE_MS);
      });
      expect(screen.getByTestId('pdf-page-hi-2')).toBeInTheDocument();
      fastMount.unmount();
    } finally {
      vi.useRealTimers();
    }

    // 4. Lossless mode + high-zoom crop aligns prefetch with lossless=true and caps to 1 page
    const prevLossless = useAppStore.getState().pdfLosslessRender;
    useAppStore.getState().setPdfLosslessRender(true);
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'pdfGetInitialInfo').mockResolvedValue({
      plugin_installed: true,
      password_required: false,
      page_count: 8,
      title: 'Lossless Crop PDF',
      initial_pages: makePdfPages(8),
      encrypted: false,
      details_complete: true,
    });
    vi.spyOn(engineClient, 'pdfGetDocumentDetails').mockResolvedValue({
      page_count: 8,
      pages: makePdfPages(8),
      outline: [],
      metadata: {
        title: 'Lossless Crop PDF',
        author: null,
        subject: null,
        keywords: null,
        creator: null,
        producer: null,
        creation_date: null,
        mod_date: null,
        pdf_version: '1.7',
        permissions: 0,
        encrypted: false,
      },
      attachments: [],
    });
    const prefetchSpy = vi.spyOn(engineClient, 'pdfPrefetchPages').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);

    vi.useFakeTimers();
    try {
      const { unmount: unmountViewer } = render(
        <I18nextProvider i18n={i18n}>
          <PdfViewer
            tab={{
              ...basePdfTab,
              doc_id: 312,
              view_state: { currentPage: 2, layout: 'single', zoom: 3.0 },
            }}
          />
        </I18nextProvider>,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(prefetchSpy).toHaveBeenCalledTimes(1);
      expect(prefetchSpy.mock.lastCall?.[0]).toBe(312);
      // High-zoom crop caps speculative prefetch to 1 immediate neighbor and carries lossless=true.
      expect(prefetchSpy.mock.lastCall?.[1]).toHaveLength(1);
      expect(prefetchSpy.mock.lastCall?.[4]).toBe(true);
      unmountViewer();
    } finally {
      vi.useRealTimers();
      useAppStore.getState().setPdfLosslessRender(prevLossless);
    }
  });
});
