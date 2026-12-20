import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { ImageViewer } from '../components/ImageViewer';
import { ImageCompareBar } from '../components/image/ImageCompareBar';
import { clearImageDirectoryCache } from '../components/image/imageDirectoryCache';
import {
  normalizedCenterFromTransform,
  transformFromNormalizedCenter,
} from '../components/image/imageGeometry';
import { useImageSessionPrefs } from '../components/image/imageSessionPrefs';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import {
  clampNorm,
  pickedUris,
  useImageCompareStore,
} from '../store/imageCompareStore';
import type { DocOpenResponse, ImageDocumentInfo } from '../types/engine';
import { mockImageSiblings } from './support/imageSiblings';

const URI_A = 'file:///D:/photos/a.jpg';
const URI_B = 'file:///D:/photos/b.jpg';
const URI_C = 'file:///D:/photos/c.jpg';
const LONG_TITLE = `${'very_long_photo_name_'.repeat(8)}a.jpg`;

function makeTab(docId: number, uri: string, title: string): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `f-${docId}`,
    uri,
    viewer_kind: 'image',
    capabilities: {
      read: true,
      search: false,
      outline: false,
      text_extract: false,
      edit: false,
      export: false,
    },
    metadata: { title, mime_or_ext: 'jpeg', size_bytes: 4096 },
    fast_fingerprint: `fp-${docId}`,
    canonical_key: null,
    identity_verified: true,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 2,
  };
}

function makeInfo(overrides: Partial<ImageDocumentInfo> = {}): ImageDocumentInfo {
  return {
    width: 2000,
    height: 1000,
    format: 'JPEG',
    color_space: 'Rgb8',
    color_profile: 'sRGB IEC61966-2.1',
    bit_depth: 8,
    has_alpha: false,
    file_size: 4096,
    is_animated: false,
    is_svg: false,
    is_tiled: false,
    tile_size: 512,
    tile_cols: 0,
    tile_rows: 0,
    preview_width: 2000,
    preview_height: 1000,
    page_count: 1,
    exif: {
      orientation: 1,
      camera_make: null,
      camera_model: null,
      lens_model: null,
      date_time: null,
      exposure_time: '1/250',
      f_number: 'f/2.8',
      iso: '100',
      focal_length: '35 mm',
      gps_coords: null,
    },
    ...overrides,
  };
}

function infoB(): ImageDocumentInfo {
  const base = makeInfo({
    width: 1000,
    height: 1000,
    preview_width: 1000,
    preview_height: 1000,
    color_profile: `Adobe RGB (1998) ${'long-profile-name-'.repeat(6)}`,
  });
  return {
    ...base,
    exif: { ...base.exif, focal_length: '50 mm', exposure_time: '1/125' },
  };
}

function resetCompareStore() {
  useImageCompareStore.setState({
    enabled: true,
    zoomMode: 'fit',
    viewport: null,
    cursor: null,
    cullMarks: {},
    lockedPane: null,
    panes: {},
  });
}

function parseTransform(el: HTMLElement, width: number, height: number) {
  const transform = el.style.transform;
  const translate = /translate3d\((-?[\d.]+)px, (-?[\d.]+)px/.exec(transform);
  const scale = /scale\((-?[\d.]+)\)/.exec(transform);
  if (!translate || !scale) throw new Error(`unparsed transform: ${transform}`);
  return {
    tx: Number(translate[1]) + width / 2,
    ty: Number(translate[2]) + height / 2,
    scale: Number(scale[1]),
  };
}

describe('IMG-03 image compare store', () => {
  beforeEach(() => {
    resetCompareStore();
  });

  it('clamps normalized centres, dedups same-origin publishes and stays silent while disabled', () => {
    expect(clampNorm(-2)).toBe(0);
    expect(clampNorm(2)).toBe(1);
    expect(clampNorm(Number.NaN)).toBe(0.5);
    const store = useImageCompareStore.getState();
    store.publishViewport({ normX: 1.4, normY: -0.2, zoomFactor: 2, originDocId: 1 });
    expect(useImageCompareStore.getState().viewport).toMatchObject({
      normX: 1,
      normY: 0,
      zoomFactor: 2,
      originDocId: 1,
      seq: 1,
    });
    // Same origin, same viewport: no new seq for subscribers to echo.
    store.publishViewport({ normX: 1, normY: 0, zoomFactor: 2, originDocId: 1 });
    expect(useImageCompareStore.getState().viewport?.seq).toBe(1);
    store.setEnabled(false);
    store.publishViewport({ normX: 0.5, normY: 0.5, zoomFactor: 1, originDocId: 2 });
    expect(useImageCompareStore.getState().viewport?.seq).toBe(1);
    // Re-enabling publishes one canonical align (origin null) for both panes.
    store.setEnabled(true);
    expect(useImageCompareStore.getState().viewport).toMatchObject({
      normX: 0.5,
      normY: 0.5,
      zoomFactor: 1,
      originDocId: null,
      seq: 2,
    });
  });

  it('keeps the shared centre when switching to 1:1 and recentres on fit', () => {
    const store = useImageCompareStore.getState();
    store.publishViewport({ normX: 0.25, normY: 0.75, zoomFactor: 3, originDocId: 1 });
    store.setZoomMode('actual');
    expect(useImageCompareStore.getState().viewport).toMatchObject({
      normX: 0.25,
      normY: 0.75,
      zoomFactor: 1,
      originDocId: null,
    });
    store.setZoomMode('fit');
    expect(useImageCompareStore.getState().viewport).toMatchObject({
      normX: 0.5,
      normY: 0.5,
      zoomFactor: 1,
    });
  });

  it('toggles in-memory cull marks and lists picks in mark order', () => {
    const store = useImageCompareStore.getState();
    store.toggleCullMark(URI_B, 'pick');
    store.toggleCullMark(URI_A, 'pick');
    store.toggleCullMark(URI_C, 'reject');
    expect(pickedUris(useImageCompareStore.getState().cullMarks)).toEqual([URI_B, URI_A]);
    store.toggleCullMark(URI_B, 'reject');
    expect(useImageCompareStore.getState().cullMarks[URI_B]).toBe('reject');
    store.toggleCullMark(URI_B, 'reject');
    expect(useImageCompareStore.getState().cullMarks[URI_B]).toBeUndefined();
  });

  it('only unregisters the pane instance that registered', () => {
    const store = useImageCompareStore.getState();
    const pane = {
      docId: 1,
      uri: URI_A,
      title: 'a.jpg',
      width: 10,
      height: 10,
      focalLength: null,
      fNumber: null,
      exposureTime: null,
      iso: null,
      colorGamut: null,
      hasSiblings: false,
      onStep: vi.fn(),
    };
    store.registerPane('primary', pane);
    store.unregisterPane('primary', 999);
    expect(useImageCompareStore.getState().panes.primary?.docId).toBe(1);
    store.unregisterPane('primary', 1);
    expect(useImageCompareStore.getState().panes.primary).toBeUndefined();
  });

  it('round-trips normalized centres across sizes, rotations and flips', () => {
    for (const info of [{ width: 2000, height: 1000 }, { width: 800, height: 2400 }]) {
      for (const rotation of [0, 90, 180, 270]) {
        for (const flipH of [false, true]) {
          const target = transformFromNormalizedCenter(
            0.3, 0.7, 1.5, rotation, flipH, false, info, 900, 600,
          );
          expect(target).not.toBeNull();
          const back = normalizedCenterFromTransform(
            target!.tx, target!.ty, 1.5, rotation, flipH, false, info, 900, 600,
          );
          expect(back!.normX).toBeCloseTo(0.3, 9);
          expect(back!.normY).toBeCloseTo(0.7, 9);
        }
      }
    }
    // A centre pushed past the edge clamps into [0, 1]².
    const clamped = normalizedCenterFromTransform(
      -100000, 100000, 1, 0, false, false, { width: 100, height: 100 }, 900, 600,
    );
    expect(clamped).toEqual({ normX: 1, normY: 0 });
  });
});

describe('IMG-03 dual-image compare integration', () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  let restoreStageSize: () => void = () => {};

  beforeEach(() => {
    vi.restoreAllMocks();
    writeText.mockReset().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    resetCompareStore();
    clearImageDirectoryCache();
    useImageSessionPrefs.setState({
      infoOpen: false,
      filmstripOpen: false,
      stageBg: 'auto',
      checkerMode: 'auto',
    });
    vi.spyOn(engineClient, 'imageGetInfo').mockImplementation(async (docId) =>
      docId === 402 ? infoB() : makeInfo(),
    );
    vi.spyOn(engineClient, 'imagePrefetch').mockResolvedValue();
    vi.spyOn(engineClient, 'prefsGet').mockResolvedValue(null);
    vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    mockImageSiblings(
      [URI_A, URI_B, URI_C].map((uri, i) => ({
        uri,
        display_name: `${'abc'[i]}.jpg`,
        size_bytes: 4096,
        modified_at: i,
      })),
    );
    const origCW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    const origCH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    const origRect = Element.prototype.getBoundingClientRect;
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get: () => 900,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get: () => 600,
    });
    Element.prototype.getBoundingClientRect = function fakeRect(this: Element) {
      if (this.getAttribute('data-testid') === 'image-stage') {
        return {
          left: 0, top: 0, right: 900, bottom: 600, width: 900, height: 600, x: 0, y: 0,
        } as DOMRect;
      }
      return origRect.call(this);
    };
    restoreStageSize = () => {
      if (origCW) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origCW);
      if (origCH) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origCH);
      Element.prototype.getBoundingClientRect = origRect;
    };
  });

  afterEach(() => {
    restoreStageSize();
    vi.restoreAllMocks();
  });

  async function renderDual() {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const tabA = makeTab(401, URI_A, LONG_TITLE);
    const tabB = makeTab(402, URI_B, 'b.jpg');
    useAppStore.setState({
      tabs: [tabA, tabB],
      activeDocId: 401,
      secondaryDocId: 402,
      focusedPane: 'primary',
      viewerStates: {},
      zenMode: false,
    });
    const onNavigateA = vi.fn();
    const onNavigateB = vi.fn();
    const view = render(
      <I18nextProvider i18n={i18n}>
        <div className="flex h-[700px] w-[1200px] min-h-0 flex-col overflow-hidden">
          <div className="flex min-h-0 flex-1">
            <ImageViewer tab={tabA} onNavigateUri={onNavigateA} />
            <ImageViewer tab={tabB} onNavigateUri={onNavigateB} />
          </div>
          <ImageCompareBar
            primaryTitle={tabA.metadata.title}
            secondaryTitle={tabB.metadata.title}
            primaryUri={URI_A}
            secondaryUri={URI_B}
          />
        </div>
      </I18nextProvider>,
    );
    await waitFor(() =>
      expect(screen.getByTestId('image-compare-field-primary-dimensions')).toHaveTextContent(
        '2000 × 1000',
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId('image-compare-field-secondary-dimensions')).toHaveTextContent(
        '1000 × 1000',
      ),
    );
    return { view, onNavigateA, onNavigateB };
  }

  it('syncs relative-fit zoom and pan across different sizes, highlights EXIF diffs, marks, copies and steps the unlocked pane', async () => {
    const { onNavigateA, onNavigateB } = await renderDual();

    // EXIF summary: differing fields highlighted, identical ones not.
    expect(screen.getByTestId('image-compare-field-primary-focal')).toHaveAttribute(
      'data-diff', 'true',
    );
    expect(screen.getByTestId('image-compare-field-secondary-shutter')).toHaveAttribute(
      'data-diff', 'true',
    );
    expect(screen.getByTestId('image-compare-field-primary-color')).toHaveAttribute(
      'data-diff', 'true',
    );
    expect(screen.getByTestId('image-compare-field-primary-aperture')).toHaveAttribute(
      'data-diff', 'false',
    );
    expect(screen.getByTestId('image-compare-field-secondary-iso')).toHaveAttribute(
      'data-diff', 'false',
    );

    const stages = screen.getAllByTestId('image-stage');
    const layers = () => screen.getAllByTestId('image-transform-layer');

    // Cursor original-image coordinates from the secondary pane centre.
    fireEvent(stages[1], new MouseEvent('pointermove', { bubbles: true, clientX: 450, clientY: 300 }));
    expect(screen.getByTestId('image-compare-cursor')).toHaveTextContent('X 500 · Y 500');

    // Relative-fit zoom: zooming A scales B by the same factor over its own fit.
    const fitA = parseTransform(layers()[0], 2000, 1000).scale;
    const fitB = parseTransform(layers()[1], 1000, 1000).scale;
    fireEvent.wheel(stages[0], { deltaY: -120, ctrlKey: true, clientX: 450, clientY: 300 });
    await waitFor(() => {
      const a = parseTransform(layers()[0], 2000, 1000);
      const b = parseTransform(layers()[1], 1000, 1000);
      expect(a.scale / fitA).toBeGreaterThan(2);
      expect(b.scale / fitB).toBeCloseTo(a.scale / fitA, 5);
    });

    // Pan A: B follows to the same normalized centre.
    const ptr = (type: string, x: number, y: number) =>
      fireEvent(stages[0], new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y }));
    ptr('pointerdown', 450, 300);
    ptr('pointermove', 350, 250);
    ptr('pointermove', 349, 250);
    ptr('pointerup', 349, 250);
    await waitFor(() => {
      const a = parseTransform(layers()[0], 2000, 1000);
      const b = parseTransform(layers()[1], 1000, 1000);
      const centerA = normalizedCenterFromTransform(
        a.tx, a.ty, a.scale, 0, false, false, { width: 2000, height: 1000 }, 900, 600,
      );
      const centerB = normalizedCenterFromTransform(
        b.tx, b.ty, b.scale, 0, false, false, { width: 1000, height: 1000 }, 900, 600,
      );
      expect(centerA!.normX).toBeGreaterThan(0.5);
      expect(centerB!.normX).toBeCloseTo(centerA!.normX, 4);
      expect(centerB!.normY).toBeCloseTo(centerA!.normY, 4);
    });

    // Y picks the focused (primary) image; buttons mark the other pane.
    fireEvent.keyDown(window, { key: 'y' });
    expect(screen.getByTestId('image-compare-mark-primary')).toHaveTextContent('Pick');
    fireEvent.click(screen.getByTestId('image-compare-pick-secondary'));
    fireEvent.click(screen.getByTestId('image-compare-copy-picked'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('a.jpg\nb.jpg'));
    // N rejects the focused image, replacing its pick.
    fireEvent.keyDown(window, { key: 'n' });
    expect(screen.getByTestId('image-compare-mark-primary')).toHaveTextContent('Reject');
    expect(useImageCompareStore.getState().cullMarks).toEqual({
      [URI_A]: 'reject',
      [URI_B]: 'pick',
    });

    // Lock the primary as base: stepping moves only the secondary pane.
    expect(screen.getByTestId('image-compare-step-next')).toBeDisabled();
    fireEvent.click(screen.getByTestId('image-compare-lock-primary'));
    await waitFor(() =>
      expect(screen.getByTestId('image-compare-step-next')).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByTestId('image-compare-step-next'));
    await waitFor(() => expect(onNavigateB).toHaveBeenCalled());
    expect(onNavigateB.mock.calls[0][0]).toBe(URI_C);
    expect(onNavigateA).not.toHaveBeenCalled();
  });

  it('stops syncing when disabled and aligns both panes at 1:1 in actual mode', async () => {
    await renderDual();
    const stages = screen.getAllByTestId('image-stage');
    const layers = () => screen.getAllByTestId('image-transform-layer');

    fireEvent.click(screen.getByTestId('image-compare-sync-toggle'));
    const beforeB = layers()[1].style.transform;
    fireEvent.wheel(stages[0], { deltaY: -120, ctrlKey: true, clientX: 450, clientY: 300 });
    await waitFor(() =>
      expect(parseTransform(layers()[0], 2000, 1000).scale).toBeGreaterThan(0.5),
    );
    expect(layers()[1].style.transform).toBe(beforeB);

    // Switching mode while sync is off moves nothing; re-enabling aligns at 1:1.
    fireEvent.click(screen.getByTestId('image-compare-zoom-actual'));
    expect(layers()[1].style.transform).toBe(beforeB);
    fireEvent.click(screen.getByTestId('image-compare-sync-toggle'));
    await waitFor(() => {
      expect(parseTransform(layers()[0], 2000, 1000).scale).toBeCloseTo(1, 6);
      expect(parseTransform(layers()[1], 1000, 1000).scale).toBeCloseTo(1, 6);
    });

    // Fit mode re-aligns both to their own fit scales.
    fireEvent.click(screen.getByTestId('image-compare-zoom-fit'));
    await waitFor(() => {
      expect(parseTransform(layers()[0], 2000, 1000).scale).toBeCloseTo(0.432, 3);
      expect(parseTransform(layers()[1], 1000, 1000).scale).toBeCloseTo(0.564, 3);
    });
  });

  it('shows the compare bar only for a two-image split in the app shell', async () => {
    vi.spyOn(engineClient, 'docListRecent').mockResolvedValue([]);
    vi.spyOn(engineClient, 'takeLaunchFileUris').mockResolvedValue([]);
    vi.spyOn(engineClient, 'workspaceSave').mockResolvedValue(true);
    const tabA = makeTab(401, URI_A, 'a.jpg');
    const tabB = makeTab(402, URI_B, 'b.jpg');
    useAppStore.setState(useAppStore.getInitialState(), true);
    useAppStore.setState({
      tabs: [tabA, tabB],
      activeDocId: 401,
      secondaryDocId: null,
      focusedPane: 'primary',
    });
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );
    await screen.findByTestId('image-stage');
    expect(screen.queryByTestId('image-compare-bar')).not.toBeInTheDocument();

    act(() => {
      useAppStore.setState({ secondaryDocId: 402 });
    });
    expect(await screen.findByTestId('image-compare-bar')).toBeInTheDocument();
    expect(screen.getAllByTestId('image-stage')).toHaveLength(2);

    act(() => {
      useAppStore.setState({ secondaryDocId: null });
    });
    await waitFor(() =>
      expect(screen.queryByTestId('image-compare-bar')).not.toBeInTheDocument(),
    );
  });
});
