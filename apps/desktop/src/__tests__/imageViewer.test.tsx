import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ImageViewer } from '../components/ImageViewer';
import {
  clearImageDirectoryCache,
  estimatePredecodedRasterBytes,
  getCachedThumbObjectUrl,
  getHeldSiblingWindow,
  getPredecodedViewUrl,
  holdSiblingWindow,
  loadCachedThumbObjectUrl,
  MAX_PREDECODED_VIEW_BYTES,
  MAX_PREDECODED_VIEW_ENTRIES,
  MAX_SINGLE_PREDECODED_VIEW_BYTES,
  MAX_THUMB_CACHE_BYTES,
  predecodedViewStats,
  storePredecodedViewEntry,
  thumbCacheKey,
  thumbCacheStats,
} from '../components/image/imageDirectoryCache';
import { computeMinimapMetrics } from '../components/image/ImageMinimap';
import {
  computeImageFitTransform,
  computeVisibleImageTiles,
  minImageScaleFor,
  pinchGeometry,
  screenPointToImagePixel,
} from '../components/image/imageGeometry';
import { useImageSessionPrefs } from '../components/image/imageSessionPrefs';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse, ImageDocumentInfo } from '../types/engine';
import { getViewportFitController, invokeViewportFitAction } from '../utils/viewportFitRegistry';
import { mockImageSiblings, wholeDirectory } from './support/imageSiblings';

const baseImageTab: DocOpenResponse = {
  doc_id: 10,
  file_id: 'img-1',
  uri: 'file:///D:/images/a.png',
  viewer_kind: 'image',
  capabilities: {
    read: true,
    search: false,
    outline: false,
    text_extract: false,
    edit: false,
    export: false,
  },
  metadata: { title: 'a.png', mime_or_ext: 'png', size_bytes: 102400 },
  fast_fingerprint: 'fp-img-1',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 2,
};

describe('ImageViewer component', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearImageDirectoryCache();
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      viewerStates: {},
    });
    useImageSessionPrefs.setState({
      filmstripOpen: false,
      infoOpen: false,
      stageBg: 'auto',
      checkerMode: 'auto',
      sortMode: 'name',
      wheelAction: 'zoom',
      wheelActionHydrated: true,
      slideshowIntervalSec: 3,
      lastNavDirection: 1,
    });
  });

  it('provides compact classic viewer controls, unified view menu, stage hover arrows, EXIF & ArrowRight nav', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const onNavigate = vi.fn();

    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 1600,
      height: 1200,
      format: 'JPEG',
      color_space: 'Rgb8',
      color_profile: null,
      bit_depth: 8,
      has_alpha: false,
      file_size: 102400,
      is_animated: false,
      is_svg: false,
      is_tiled: false,
      tile_size: 512,
      tile_cols: 0,
      tile_rows: 0,
      preview_width: 1600,
      preview_height: 1200,
      exif: {
        orientation: 6,
        camera_make: 'OmniCam',
        camera_model: 'OV-1',
        lens_model: null,
        date_time: '2026:12:01 12:00:00',
        exposure_time: '1/125 s',
        f_number: 'f/2.8',
        iso: '200',
        focal_length: '35 mm',
        gps_coords: null,
      },
    });
    mockImageSiblings(
      [
        { uri: 'file:///D:/images/b.png', display_name: 'b.png', size_bytes: 1024, modified_at: null },
        { uri: 'file:///D:/images/a.png', display_name: 'a.png', size_bytes: 1024, modified_at: null },
      ],
      baseImageTab.uri,
    );
    const prefetchSpy = vi.spyOn(engineClient, 'imagePrefetch').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <ImageViewer tab={baseImageTab} onNavigateUri={onNavigate} />
      </I18nextProvider>,
    );

    expect(await screen.findByText(/1600 × 1200 · JPEG/)).toBeInTheDocument();
    expect(screen.getByText('1 / 2')).toBeInTheDocument();
    expect(prefetchSpy).toHaveBeenCalledWith(['file:///D:/images/b.png']);
    expect(screen.getByTestId('image-stage-prev')).toBeInTheDocument();
    expect(screen.getByTestId('image-stage-next')).toBeInTheDocument();

    // Stage uses clean neutral backdrop; opaque JPEG image frame has no checkerboard
    const stage = screen.getByTestId('image-stage');
    expect(stage.className).not.toContain('ov-checkerboard');
    expect(stage.className).toContain('cursor-default');
    expect(stage.style.backgroundColor).toBe('var(--ov-img-stage-bg)');
    const layer = screen.getByTestId('image-transform-layer');
    expect(layer.className).not.toContain('ov-checkerboard');
    expect(layer.className).toContain('ov-image-frame');

    // Fitted image cannot be dragged out of center
    const initialTransform = layer.style.transform;
    fireEvent(
      stage,
      new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 200, clientY: 200 }),
    );
    fireEvent(
      stage,
      new MouseEvent('pointermove', { bubbles: true, button: 0, clientX: 320, clientY: 290 }),
    );
    fireEvent(stage, new MouseEvent('pointerup', { bubbles: true, button: 0 }));
    expect(layer.style.transform).toBe(initialTransform);

    // Rotate 90deg right via More menu icon button (then menu remains open for next click, or re-open)
    fireEvent.click(screen.getByTestId('image-more-tools-btn'));
    fireEvent.click(screen.getByTestId('image-rotate-cw'));
    expect(layer.style.transform).toContain('rotate(90deg)');

    // Toggle EXIF info drawer & histogram via Alt+Enter shortcut (same action as File menu Properties)
    fireEvent.keyDown(window, { key: 'Enter', altKey: true });
    const sidebar = await screen.findByTestId('image-exif-sidebar');
    expect(sidebar).toHaveTextContent('OmniCam OV-1');
    expect(sidebar).toHaveTextContent('1/125 s');
    expect(screen.getByTestId('image-histogram-canvas')).toBeInTheDocument();

    // Open unified View menu: toggle Flip H, Checkerboard, and Neutral Gray backdrop
    fireEvent.click(screen.getByTestId('image-view-menu-btn'));
    expect(screen.getByTestId('image-view-menu')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('image-flip-h-btn'));
    expect(layer.style.transform).toContain('scale(-1, 1)');

    fireEvent.click(screen.getByTestId('image-checker-on'));
    expect(screen.getByTestId('image-transform-layer').className).toContain('ov-checkerboard');
    expect(screen.getByTestId('image-stage').className).not.toContain('ov-checkerboard');

    fireEvent.click(screen.getByTestId('image-backdrop-neutral'));
    expect(screen.getByTestId('image-stage').style.backgroundColor).toBe('rgb(82, 85, 92)');

    // Toggle Filmstrip and verify sibling thumbnail buttons
    fireEvent.click(screen.getByTestId('image-filmstrip-toggle'));
    const filmstrip = await screen.findByTestId('image-filmstrip');
    expect(filmstrip).toBeInTheDocument();
    expect(screen.getByTestId('image-filmstrip-active')).toHaveAttribute('title', 'a.png');

    // Zoom to 1:1 via keyboard '1' (Actual Size) -> minimap appears and panning becomes enabled
    fireEvent.keyDown(window, { key: '1' });
    expect(screen.getByTestId('image-minimap')).toBeInTheDocument();
    expect(stage.className).toContain('cursor-grab');
    const zoomedTransform = layer.style.transform;
    fireEvent(
      stage,
      new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 300, clientY: 300 }),
    );
    fireEvent(
      stage,
      new MouseEvent('pointermove', { bubbles: true, button: 0, clientX: 240, clientY: 250 }),
    );
    fireEvent(stage, new MouseEvent('pointerup', { bubbles: true, button: 0 }));
    expect(layer.style.transform).not.toBe(zoomedTransform);

    // Navigate next with ArrowRight
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(onNavigate).toHaveBeenCalledWith('file:///D:/images/b.png');
    });
  });

  it('keeps filmstrip, backdrop, and info drawer open across sibling tab replacement, and toggles single quick-fit button', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const onNavigate = vi.fn();

    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 1200,
      height: 2400,
      format: 'PNG',
      color_space: 'Rgb8',
      color_profile: null,
      bit_depth: 8,
      has_alpha: false,
      file_size: 40960,
      is_animated: false,
      is_svg: false,
      is_tiled: false,
      tile_size: 512,
      tile_cols: 0,
      tile_rows: 0,
      preview_width: 1200,
      preview_height: 2400,
      exif: {
        orientation: 1,
        camera_make: null,
        camera_model: null,
        lens_model: null,
        date_time: null,
        exposure_time: null,
        f_number: null,
        iso: null,
        focal_length: null,
        gps_coords: null,
      },
    });
    mockImageSiblings(
      [
        { uri: 'file:///D:/images/a.png', display_name: 'a.png', size_bytes: 40960, modified_at: null },
        { uri: 'file:///D:/images/b.png', display_name: 'b.png', size_bytes: 40960, modified_at: null },
      ],
      { 10: 'file:///D:/images/a.png', 20: 'file:///D:/images/b.png' },
    );
    vi.spyOn(engineClient, 'imagePrefetch').mockResolvedValue();

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <ImageViewer tab={baseImageTab} onNavigateUri={onNavigate} />
      </I18nextProvider>,
    );

    await screen.findByText(/1200 × 2400 · PNG/);

    // Fit Width <-> Fit Window via shell ViewportFit registry
    act(() => {
      expect(invokeViewportFitAction(baseImageTab.doc_id, 'fit_width')).toBe(true);
    });
    expect(getViewportFitController(baseImageTab.doc_id)?.getActiveMode?.()).toBe('fit_width');
    act(() => {
      expect(invokeViewportFitAction(baseImageTab.doc_id, 'fit_page')).toBe(true);
    });
    expect(getViewportFitController(baseImageTab.doc_id)?.getActiveMode?.()).toBe('fit_page');

    // Open Filmstrip, Info sidebar (via Alt+Enter), and pick Dark backdrop
    fireEvent.click(screen.getByTestId('image-filmstrip-toggle'));
    fireEvent.keyDown(window, { key: 'Enter', altKey: true });
    fireEvent.click(screen.getByTestId('image-view-menu-btn'));
    fireEvent.click(screen.getByTestId('image-backdrop-dark'));

    const thumbB = screen.getByTitle('b.png');
    fireEvent.click(thumbB);
    expect(onNavigate).toHaveBeenCalledWith('file:///D:/images/b.png', []);

    // Simulate App.tsx replaceTab mounting new doc_id for b.png
    rerender(
      <I18nextProvider i18n={i18n}>
        <ImageViewer
          key={20}
          tab={{
            ...baseImageTab,
            doc_id: 20,
            uri: 'file:///D:/images/b.png',
            metadata: { title: 'b.png', mime_or_ext: 'png', size_bytes: 40960 },
            view_state: null,
          }}
          onNavigateUri={onNavigate}
        />
      </I18nextProvider>,
    );

    await screen.findByText('2 / 2');
    expect(screen.getByTestId('image-filmstrip')).toBeInTheDocument();
    expect(screen.getByTestId('image-filmstrip-active')).toHaveAttribute('title', 'b.png');
    expect(screen.getByTestId('image-exif-sidebar')).toBeInTheDocument();
    expect(screen.getByTestId('image-stage').style.backgroundColor).toBe('rgb(28, 30, 35)');
  });

  it('auto-enables clipped checkerboard on image bounds only when image has alpha channel', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 512,
      height: 512,
      format: 'PNG',
      color_space: 'Rgba8',
      color_profile: null,
      bit_depth: 8,
      has_alpha: true,
      file_size: 24576,
      is_animated: false,
      is_svg: false,
      is_tiled: false,
      tile_size: 512,
      tile_cols: 0,
      tile_rows: 0,
      preview_width: 512,
      preview_height: 512,
      exif: {
        orientation: 1,
        camera_make: null,
        camera_model: null,
        lens_model: null,
        date_time: null,
        exposure_time: null,
        f_number: null,
        iso: null,
        focal_length: null,
        gps_coords: null,
      },
    });
    mockImageSiblings([], baseImageTab.uri);

    render(
      <I18nextProvider i18n={i18n}>
        <ImageViewer tab={baseImageTab} onNavigateUri={vi.fn()} />
      </I18nextProvider>,
    );

    expect(await screen.findByText('Alpha')).toBeInTheDocument();
    expect(screen.getByTestId('image-stage').className).not.toContain('ov-checkerboard');
    expect(screen.getByTestId('image-transform-layer').className).toContain('ov-checkerboard');
    expect(screen.queryByTestId('image-stage-prev')).not.toBeInTheDocument();
  });

  it('requests visible 512x512 tiles when zoomed into a large tiled image', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 8000,
      height: 8000,
      format: 'PNG',
      color_space: 'Rgb8',
      color_profile: null,
      bit_depth: 8,
      has_alpha: false,
      file_size: 5543434,
      is_animated: false,
      is_svg: false,
      is_tiled: true,
      tile_size: 512,
      tile_cols: 16,
      tile_rows: 16,
      preview_width: 1600,
      preview_height: 1600,
      exif: {
        orientation: 1,
        camera_make: null,
        camera_model: null,
        lens_model: null,
        date_time: null,
        exposure_time: null,
        f_number: null,
        iso: null,
        focal_length: null,
        gps_coords: null,
      },
    });
    mockImageSiblings(
      [{ uri: 'file:///D:/images/huge.png', display_name: 'huge.png', size_bytes: 5543434, modified_at: null }],
      'file:///D:/images/huge.png',
    );

    render(
      <I18nextProvider i18n={i18n}>
        <ImageViewer
          tab={{ ...baseImageTab, doc_id: 11, uri: 'file:///D:/images/huge.png' }}
          onNavigateUri={vi.fn()}
        />
      </I18nextProvider>,
    );

    expect(await screen.findByText('Tiled')).toBeInTheDocument();

    // Mid-zoom (~51%) selects z=1 half-res tiles so intermediate zooms stay crisp without exceeding tile cap
    fireEvent.keyDown(window, { key: '1' });
    act(() => {
      const ctrl = getViewportFitController(11);
      ctrl?.zoomOut?.();
      ctrl?.zoomOut?.();
      ctrl?.zoomOut?.();
    });
    const halfTile = await screen.findByTestId('image-tile-z1-3-3');
    expect(halfTile.getAttribute('src')).toContain('/image/11/tile/1/3/3');

    // 100% zoom switches cleanly to z=0 full-resolution tiles
    fireEvent.keyDown(window, { key: '1' });

    const tile = await screen.findByTestId('image-tile-7-7');
    expect(tile.getAttribute('src')).toContain('/image/11/tile/0/7/7');
  });

  it('does not mount any full-res tile during initial fit-to-window open of a 24MP tiled JPEG', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const seenTileSrcs: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const rec of records) {
        for (const node of rec.addedNodes) {
          if (!(node instanceof Element)) continue;
          const imgs = node.matches('img')
            ? [node]
            : Array.from(node.querySelectorAll('img'));
          for (const img of imgs) {
            const src = img.getAttribute('src') ?? '';
            if (src.includes('/tile/')) seenTileSrcs.push(src);
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });

    try {
      vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
        width: 6000,
        height: 4000,
        format: 'JPEG',
        color_space: 'Rgb8',
        color_profile: null,
        bit_depth: 8,
        has_alpha: false,
        file_size: 281400,
        is_animated: false,
        is_svg: false,
        is_tiled: true,
        tile_size: 512,
        tile_cols: 12,
        tile_rows: 8,
        preview_width: 1600,
        preview_height: 1067,
        exif: {
          orientation: 1,
          camera_make: null,
          camera_model: null,
          lens_model: null,
          date_time: null,
          exposure_time: null,
          f_number: null,
          iso: null,
          focal_length: null,
          gps_coords: null,
        },
      });
      mockImageSiblings(
        [{ uri: 'file:///D:/images/cam.jpg', display_name: 'cam.jpg', size_bytes: 281400, modified_at: null }],
        'file:///D:/images/cam.jpg',
      );

      render(
        <I18nextProvider i18n={i18n}>
          <ImageViewer
            tab={{ ...baseImageTab, doc_id: 29, uri: 'file:///D:/images/cam.jpg' }}
            onNavigateUri={vi.fn()}
          />
        </I18nextProvider>,
      );

      expect(await screen.findByText('Tiled')).toBeInTheDocument();
      expect(seenTileSrcs).toEqual([]);
      expect(screen.queryAllByTestId(/^image-tile-/)).toHaveLength(0);
    } finally {
      observer.disconnect();
    }
  });

  it('normalizes rotation, applies screen-space flip before rotate, shows HUD, context menu, shortcuts & windowed filmstrip', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const onNavigate = vi.fn();

    const manySiblings = Array.from({ length: 55 }, (_, i) => ({
      uri: `file:///D:/images/img_${String(i + 1).padStart(2, '0')}.png`,
      display_name: `img_${String(i + 1).padStart(2, '0')}.png`,
      size_bytes: 20480,
      modified_at: null,
    }));

    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 1200,
      height: 800,
      format: 'PNG',
      color_space: 'Rgb8',
      color_profile: null,
      bit_depth: 8,
      has_alpha: false,
      file_size: 20480,
      is_animated: false,
      is_svg: false,
      is_tiled: false,
      tile_size: 512,
      tile_cols: 0,
      tile_rows: 0,
      preview_width: 1200,
      preview_height: 800,
      exif: {
        orientation: 1,
        camera_make: null,
        camera_model: null,
        lens_model: null,
        date_time: null,
        exposure_time: null,
        f_number: null,
        iso: null,
        focal_length: null,
        gps_coords: null,
      },
    });
    mockImageSiblings(manySiblings, manySiblings[5].uri);
    vi.spyOn(engineClient, 'imagePrefetch').mockResolvedValue();
    const revealSpy = vi.spyOn(engineClient, 'revealInFileManager').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <ImageViewer
          tab={{
            ...baseImageTab,
            doc_id: 30,
            uri: manySiblings[5].uri,
            metadata: { title: 'img_06.png', mime_or_ext: 'png', size_bytes: 20480 },
          }}
          onNavigateUri={onNavigate}
        />
      </I18nextProvider>,
    );

    expect(await screen.findByText('6 / 55')).toBeInTheDocument();

    // Flip then rotate 4 times: scale(-1, 1) precedes rotate(...) and wraps 360 -> 0deg
    fireEvent.keyDown(window, { key: 'h' });
    fireEvent.keyDown(window, { key: 'r' });
    const layer = screen.getByTestId('image-transform-layer');
    expect(layer.style.transform).toMatch(/scale\(-1, 1\) rotate\(90deg\)/);
    expect(screen.getByTestId('image-hud-toast')).toHaveTextContent('90°');

    fireEvent.keyDown(window, { key: 'r' });
    fireEvent.keyDown(window, { key: 'r' });
    fireEvent.keyDown(window, { key: 'r' });
    expect(layer.style.transform).toContain('rotate(0deg)');

    // Filmstrip windows DOM nodes when folder has > 40 images
    fireEvent.click(screen.getByTestId('image-filmstrip-toggle'));
    const filmstrip = await screen.findByTestId('image-filmstrip');
    expect(filmstrip.querySelectorAll('button').length).toBeLessThan(55);

    // Stage right-click opens image context menu with shared file actions
    const openDefaultSpy = vi
      .spyOn(engineClient, 'openWithDefaultApp')
      .mockResolvedValue(undefined);
    const stage = screen.getByTestId('image-stage');
    fireEvent.contextMenu(stage, { clientX: 200, clientY: 180 });
    expect(await screen.findByTestId('image-context-menu')).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('ctx-file-actions'));
    expect(screen.getByTestId('image-ctx-copy-path')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('image-ctx-open-default-app'));
    expect(openDefaultSpy).toHaveBeenCalledWith(manySiblings[5].uri);

    fireEvent.contextMenu(stage, { clientX: 200, clientY: 180 });
    expect(await screen.findByTestId('image-context-menu')).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('ctx-file-actions'));
    fireEvent.click(screen.getByTestId('image-ctx-reveal-folder'));
    expect(revealSpy).toHaveBeenCalledWith(manySiblings[5].uri);

    // Space -> next, Backspace -> prev, Home -> first, End -> last, F11 -> Zen Mode
    fireEvent.keyDown(window, { key: ' ', code: 'Space' });
    expect(onNavigate).toHaveBeenLastCalledWith(
      manySiblings[6].uri,
      expect.any(Array),
    );
    fireEvent.keyDown(window, { key: 'Backspace' });
    expect(onNavigate).toHaveBeenLastCalledWith(
      manySiblings[4].uri,
      expect.any(Array),
    );
    fireEvent.keyDown(window, { key: 'End' });
    expect(onNavigate).toHaveBeenLastCalledWith(
      manySiblings[54].uri,
      expect.any(Array),
    );
    fireEvent.keyDown(window, { key: 'Home' });
    expect(onNavigate).toHaveBeenLastCalledWith(
      manySiblings[0].uri,
      expect.any(Array),
    );

    const prevZen = useAppStore.getState().zenMode;
    fireEvent.keyDown(window, { key: 'F11' });
    expect(useAppStore.getState().zenMode).toBe(!prevZen);
    useAppStore.getState().setZenMode(prevZen);
  });

  it('computes inverse pixel coordinates across rotation/flip, sorts siblings, toggles eyedropper/EXIF/histogram, and controls animated frames', async () => {
    // 1. Verify exact inverse pixel transform (W=100, H=50, rot=90, flipH=true)
    // Pixel (99, 0) center (99.5, 0.5) -> rel (49.5, -24.5) -> rot90 (24.5, 49.5) -> flipH (-24.5, 49.5) -> (175.5, 249.5)
    const pt = screenPointToImagePixel(
      175.5,
      249.5,
      200,
      200,
      1,
      90,
      true,
      false,
      { width: 100, height: 50 },
    );
    expect(pt).toEqual({ x: 99, y: 0 });
    expect(
      screenPointToImagePixel(10, 10, 200, 200, 1, 0, false, false, { width: 100, height: 50 }),
    ).toBeNull();

    // 2. The engine orders the images; the viewer only says which order it wants.
    const unsorted = [
      { uri: 'file:///a.png', display_name: 'a.png', size_bytes: 100, modified_at: 10 },
      { uri: 'file:///b.png', display_name: 'b.png', size_bytes: 500, modified_at: 30 },
      { uri: 'file:///c.png', display_name: 'c.png', size_bytes: 200, modified_at: 20 },
    ];

    // 3. Render animated image with mock ImageDecoder + rich EXIF/ICC + multiple siblings
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const closeSpy = vi.fn();
    class MockImageDecoder {
      tracks = {
        ready: Promise.resolve(),
        selectedTrack: { frameCount: 4 },
      };
      // One hour per frame (microseconds). Playback runs on real timers, so with a short
      // frame the animation keeps advancing while the test works through the EXIF, sort and
      // eyedropper steps below, and the frame it pauses on then depends on machine speed.
      decode = vi.fn(async () => ({
        image: { close: closeSpy, duration: 3_600_000_000 } as unknown as CanvasImageSource & {
          close(): void;
        },
      }));
      close = vi.fn();
    }
    const origDecoder = (window as unknown as { ImageDecoder?: unknown }).ImageDecoder;
    const origFetch = globalThis.fetch;
    (window as unknown as { ImageDecoder?: unknown }).ImageDecoder = MockImageDecoder;
    globalThis.fetch = vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]))) as typeof fetch;

    try {
      vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
        width: 800,
        height: 600,
        format: 'GIF',
        color_space: 'Rgba8',
        color_profile: 'Display P3',
        bit_depth: 8,
        has_alpha: true,
        file_size: 8192,
        is_animated: true,
        is_svg: false,
        is_tiled: false,
        tile_size: 512,
        tile_cols: 0,
        tile_rows: 0,
        preview_width: 800,
        preview_height: 600,
        exif: {
          orientation: 1,
          camera_make: 'Fujifilm',
          camera_model: 'X-T5',
          lens_model: 'XF 23mm F1.4 R LM WR',
          date_time: '2026:12:05 18:30:00',
          exposure_time: '1/250 s',
          f_number: 'f/2',
          iso: '400',
          focal_length: '23 mm',
          gps_coords: '31.23042, 121.47370',
        },
      });
      const siblings = mockImageSiblings(unsorted, 'file:///a.png');
      vi.spyOn(engineClient, 'imagePrefetch').mockResolvedValue();

      render(
        <I18nextProvider i18n={i18n}>
          <ImageViewer
            tab={{
              ...baseImageTab,
              doc_id: 40,
              uri: 'file:///a.png',
              metadata: { title: 'a.png', mime_or_ext: 'gif', size_bytes: 8192 },
            }}
            onNavigateUri={vi.fn()}
          />
        </I18nextProvider>,
      );

      expect(await screen.findByText(/800 × 600 · GIF/)).toBeInTheDocument();

      // EXIF sidebar shows readable ICC/bit depth, lens, GPS, and histogram toggle
      fireEvent.keyDown(window, { key: 'Enter', altKey: true });
      const sidebar = await screen.findByTestId('image-exif-sidebar');
      expect(sidebar).toHaveTextContent('8-bit RGBA · Display P3');
      expect(sidebar).toHaveTextContent('XF 23mm F1.4 R LM WR');
      expect(sidebar).toHaveTextContent('31.23042, 121.47370');
      const histBtn = screen.getByTestId('image-histogram-toggle');
      expect(histBtn).toHaveTextContent('RGB + Luma');
      fireEvent.click(histBtn);
      expect(histBtn).toHaveTextContent('Luma Only');

      // Filmstrip sort button cycles Name -> Date: the engine is asked for that order, and in
      // it a.png, the oldest, is the last of three.
      fireEvent.click(screen.getByTestId('image-filmstrip-toggle'));
      const sortBtn = await screen.findByTestId('image-filmstrip-sort');
      expect(screen.getByText('1 / 3')).toBeInTheDocument();
      fireEvent.click(sortBtn);
      expect(sortBtn).toHaveTextContent('Date');
      expect(await screen.findByText('3 / 3')).toBeInTheDocument();
      expect(siblings.spy).toHaveBeenLastCalledWith(
        40,
        expect.objectContaining({ sort: 'mtime_desc', locale: 'en' }),
        expect.any(Number),
      );
      expect(
        Array.from(screen.getByTestId('image-filmstrip-track').querySelectorAll('button')).map(
          (button) => button.getAttribute('title'),
        ),
      ).toEqual(['b.png', 'c.png', 'a.png']);

      // Eyedropper via 'E' key activates crosshair and shows coordinate probe pill
      fireEvent.keyDown(window, { key: 'e' });
      expect(screen.getByTestId('image-stage').className).toContain('cursor-crosshair');
      expect(screen.getByTestId('image-eyedropper-pill')).toBeInTheDocument();
      fireEvent(
        screen.getByTestId('image-stage'),
        new MouseEvent('pointermove', { bubbles: true, clientX: 450, clientY: 310 }),
      );
      expect(screen.getByTestId('image-eyedropper-pill')).toHaveTextContent(/X:\d+ Y:\d+/);

      // Animation bar appears, pauses, and steps frames via ImageDecoder
      const animBar = screen.getByTestId('image-animation-bar');
      expect(animBar).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('image-anim-toggle-btn'));
      expect(await screen.findByTestId('image-anim-paused-canvas')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('image-anim-next-btn'));
      await waitFor(() => {
        expect(screen.getByTestId('image-animation-bar')).toHaveTextContent('2 / 4');
      });
      expect(closeSpy).toHaveBeenCalled();
    } finally {
      (window as unknown as { ImageDecoder?: unknown }).ImageDecoder = origDecoder;
      globalThis.fetch = origFetch;
    }
  });

  it('scrolls long images on wheel in Fit Width, exits eyedropper on Escape, resets view, prints & handles decode error', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 900,
      height: 4500,
      format: 'PNG',
      color_space: 'Rgb8',
      color_profile: null,
      bit_depth: 8,
      has_alpha: false,
      file_size: 40960,
      is_animated: false,
      is_svg: false,
      is_tiled: false,
      tile_size: 512,
      tile_cols: 0,
      tile_rows: 0,
      preview_width: 900,
      preview_height: 4500,
      exif: {
        orientation: 1,
        camera_make: null,
        camera_model: null,
        lens_model: null,
        date_time: null,
        exposure_time: null,
        f_number: null,
        iso: null,
        focal_length: null,
        gps_coords: null,
      },
    });
    mockImageSiblings([], baseImageTab.uri);

    const origPrint = window.print;
    let printAttrSeen: string | undefined;
    window.print = vi.fn(() => {
      printAttrSeen = document.documentElement.dataset.ovPrint;
    });

    try {
      render(
        <I18nextProvider i18n={i18n}>
          <ImageViewer tab={{ ...baseImageTab, doc_id: 50 }} onNavigateUri={vi.fn()} />
        </I18nextProvider>,
      );

      expect(await screen.findByText(/900 × 4500 · PNG/)).toBeInTheDocument();

      // Switch to Fit Width: plain wheel scrolls vertically without leaving Fit Width
      fireEvent.keyDown(window, { key: 'w' });
      const layer = screen.getByTestId('image-transform-layer');
      const beforeScrollTransform = layer.style.transform;
      fireEvent.wheel(screen.getByTestId('image-stage'), { deltaY: 120 });
      expect(layer.style.transform).not.toBe(beforeScrollTransform);
      expect(getViewportFitController(50)?.getActiveMode?.()).toBe('fit_width');

      // Rotate, flip, change backdrop, lock eyedropper -> Esc exits eyedropper
      fireEvent.keyDown(window, { key: 'r' });
      fireEvent.keyDown(window, { key: 'h' });
      fireEvent.keyDown(window, { key: 'e' });
      expect(screen.getByTestId('image-eyedropper-pill')).toBeInTheDocument();
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByTestId('image-eyedropper-pill')).not.toBeInTheDocument();

      // Ctrl+P prints cleanly with data-ov-print="image" and cleans up on afterprint
      fireEvent.keyDown(window, { key: 'p', ctrlKey: true });
      expect(window.print).toHaveBeenCalledTimes(1);
      expect(printAttrSeen).toBe('image');
      fireEvent(window, new Event('afterprint'));
      expect(document.documentElement.dataset.ovPrint).toBeUndefined();

      // Reset View restores rotation=0, flip=off, Fit Window
      fireEvent.click(screen.getByTestId('image-more-tools-btn'));
      fireEvent.click(screen.getByTestId('image-reset-view-btn'));
      expect(layer.style.transform).toContain('scale(1, 1) rotate(0deg)');
      expect(getViewportFitController(50)?.getActiveMode?.()).not.toBe('fit_width');

      // Image decode error displays clean fallback message
      const img = layer.querySelector('img');
      expect(img).not.toBeNull();
      fireEvent.error(img!);
      expect(await screen.findByTestId('image-load-error')).toBeInTheDocument();
    } finally {
      window.print = origPrint;
      delete document.documentElement.dataset.ovPrint;
    }
  });

  it('mounts new image immediately on imageGetInfo without waiting for its siblings or rendering previous-image ghost', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 8000,
      height: 8000,
      format: 'PNG',
      color_space: 'Rgb8',
      color_profile: null,
      bit_depth: 8,
      has_alpha: false,
      file_size: 5543434,
      is_animated: false,
      is_svg: false,
      is_tiled: true,
      tile_size: 512,
      tile_cols: 16,
      tile_rows: 16,
      preview_width: 1600,
      preview_height: 1600,
      exif: {
        orientation: 1,
        camera_make: null,
        camera_model: null,
        lens_model: null,
        date_time: null,
        exposure_time: null,
        f_number: null,
        iso: null,
        focal_length: null,
        gps_coords: null,
      },
    });
    // Keep the sibling window unresolved to prove base image renders immediately from imageGetInfo.
    vi.spyOn(engineClient, 'imageSiblingWindow').mockReturnValue(new Promise(() => {}));

    render(
      <I18nextProvider i18n={i18n}>
        <ImageViewer
          tab={{
            ...baseImageTab,
            doc_id: 99,
            uri: 'file:///D:/images/huge_8000x8000.png',
            metadata: { title: 'huge_8000x8000.png', mime_or_ext: 'png', size_bytes: 5543434 },
          }}
          onNavigateUri={vi.fn()}
        />
      </I18nextProvider>,
    );

    expect(await screen.findByText(/8000 × 8000 · PNG/)).toBeInTheDocument();
    const layer = screen.getByTestId('image-transform-layer');
    const img = layer.querySelector('img');
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toContain('/image/99/preview');
    expect(screen.queryByTestId('image-transition-hold')).not.toBeInTheDocument();
  });

  it('updates tab open_ms from docStartPerf through first-frame img onLoad', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const testTab: DocOpenResponse = {
      ...baseImageTab,
      doc_id: 108,
      uri: 'file:///D:/images/perf_test.png',
      open_ms: 0,
    };
    const perfSpy = vi.spyOn(performance, 'now').mockReturnValue(1200);
    useAppStore.setState({
      tabs: [testTab],
      activeDocId: 108,
      docStartPerf: { 108: 1050 },
    });

    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 1200,
      height: 800,
      format: 'PNG',
      color_space: 'Rgb8',
      color_profile: null,
      bit_depth: 8,
      has_alpha: false,
      file_size: 48000,
      is_animated: false,
      is_svg: false,
      is_tiled: false,
      tile_size: 512,
      tile_cols: 0,
      tile_rows: 0,
      preview_width: 1200,
      preview_height: 800,
      exif: {
        orientation: 1,
        camera_make: null,
        camera_model: null,
        lens_model: null,
        date_time: null,
        exposure_time: null,
        f_number: null,
        iso: null,
        focal_length: null,
        gps_coords: null,
      },
    });
    mockImageSiblings([]);

    try {
      render(
        <I18nextProvider i18n={i18n}>
          <ImageViewer tab={testTab} onNavigateUri={vi.fn()} />
        </I18nextProvider>,
      );

      expect(await screen.findByText(/1200 × 800 · PNG/)).toBeInTheDocument();
      const img = screen.getByTestId('image-transform-layer').querySelector('img');
      expect(img).not.toBeNull();
      fireEvent.load(img!);

      expect(useAppStore.getState().tabs[0]?.open_ms).toBe(150);
      expect(useAppStore.getState().docStartPerf[108]).toBeUndefined();
    } finally {
      perfSpy.mockRestore();
    }
  });

  it('holds one window of siblings per directory and order, and deduplicates thumbnail blob fetches across docId changes', async () => {
    const items = [
      { uri: 'file:///D:/album/01.jpg', display_name: '01.jpg', size_bytes: 1024, modified_at: null },
      { uri: 'file:///D:/album/02.jpg', display_name: '02.jpg', size_bytes: 1024, modified_at: null },
    ];
    const held = wholeDirectory(items);
    holdSiblingWindow('file:///D:/album/01.jpg', held);
    // Any image of the window finds it; an image it does not hold, or another order, does not.
    expect(getHeldSiblingWindow('file:///D:/album/02.jpg', 'name', 'en')).toBe(held);
    expect(getHeldSiblingWindow('file:///D:/album/99.jpg', 'name', 'en')).toBeNull();
    expect(getHeldSiblingWindow('file:///D:/other/02.jpg', 'name', 'en')).toBeNull();
    expect(getHeldSiblingWindow('file:///D:/album/02.jpg', 'size_desc', 'en')).toBeNull();
    expect(getHeldSiblingWindow('file:///D:/album/02.jpg', 'name', 'de')).toBeNull();

    const origFetch = globalThis.fetch;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    let fetchCalls = 0;
    globalThis.fetch = vi.fn(async () => {
      fetchCalls += 1;
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }) as typeof fetch;
    URL.createObjectURL = vi.fn(() => `blob:thumb-${fetchCalls}`);
    URL.revokeObjectURL = vi.fn();

    try {
      const first = await loadCachedThumbObjectUrl(
        'file:///D:/album/01.jpg',
        'http://omniview-asset.localhost/image/1/sibling-thumb?uri=01',
      );
      const second = await loadCachedThumbObjectUrl(
        'file:///D:/album/01.jpg',
        'http://omniview-asset.localhost/image/2/sibling-thumb?uri=01',
      );
      expect(first).toBe('blob:thumb-1');
      expect(second).toBe('blob:thumb-1');
      expect(getCachedThumbObjectUrl('file:///D:/album/01.jpg')).toBe('blob:thumb-1');
      expect(fetchCalls).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it('selects z=2/z=3 pyramid levels, caps large SVG raster size, copies tiled images via copy-image, and steps playing animations forward', async () => {
    // 1. 4-level pyramid selection on a 20000x20000 image
    const hugeInfo = {
      width: 20000,
      height: 20000,
      format: 'PNG',
      color_space: 'Rgb8',
      color_profile: null,
      bit_depth: 8,
      has_alpha: false,
      file_size: 16_000_000,
      is_animated: false,
      is_svg: false,
      is_tiled: true,
      tile_size: 512,
      tile_cols: 40,
      tile_rows: 40,
      preview_width: 1600,
      preview_height: 1600,
      exif: {
        orientation: 1,
        camera_make: null,
        camera_model: null,
        lens_model: null,
        date_time: null,
        exposure_time: null,
        f_number: null,
        iso: null,
        focal_length: null,
        gps_coords: null,
      },
    };
    const z2Tiles = computeVisibleImageTiles(hugeInfo, 0.22, 450, 310, 0, 900, 620);
    expect(z2Tiles.length).toBeGreaterThan(0);
    expect(z2Tiles[0].z).toBe(2);

    const z3Tiles = computeVisibleImageTiles(hugeInfo, 0.12, 450, 310, 0, 900, 620);
    expect(z3Tiles.length).toBeGreaterThan(0);
    expect(z3Tiles[0].z).toBe(3);

    // 2. Large SVG caps rasterization factor so edge stays <= 4096px
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      ...hugeInfo,
      width: 1920,
      height: 1080,
      format: 'SVG',
      is_svg: true,
      is_tiled: false,
      tile_cols: 0,
      tile_rows: 0,
      preview_width: 1920,
      preview_height: 1080,
    });
    mockImageSiblings([]);
    const svgView = render(
      <I18nextProvider i18n={i18n}>
        <ImageViewer
          tab={{ ...baseImageTab, doc_id: 201, uri: 'file:///D:/images/banner.svg' }}
          onNavigateUri={vi.fn()}
        />
      </I18nextProvider>,
    );
    expect(await screen.findByText(/1920 × 1080 · SVG/)).toBeInTheDocument();
    fireEvent.keyDown(window, { key: '1' });
    act(() => {
      const ctrl = getViewportFitController(201);
      for (let i = 0; i < 4; i += 1) ctrl?.zoomIn?.();
    });
    const svgLayer = screen.getByTestId('image-transform-layer');
    const rasterBox = svgLayer.firstElementChild as HTMLElement | null;
    expect(rasterBox).not.toBeNull();
    // 1920 * 2 = 3840 <= 4096 (must not multiply by 8 -> 15360px)
    expect(rasterBox!.style.width).toBe('3840px');
    svgView.unmount();

    // 3. Tiled image Ctrl+C fetches /image/{docId}/copy-image instead of upscaling preview
    const origImage = globalThis.Image;
    const requestedSrcs: string[] = [];
    class MockOffscreenImage {
      crossOrigin = '';
      complete = true;
      naturalWidth = 4096;
      naturalHeight = 4096;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(val: string) {
        requestedSrcs.push(val);
        queueMicrotask(() => this.onload?.());
      }
    }
    (globalThis as unknown as { Image: unknown }).Image = MockOffscreenImage;
    const origCreateEl = document.createElement.bind(document);
    const createElSpy = vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      const el = origCreateEl(tag);
      if (tag === 'canvas') {
        (el as unknown as { getContext: () => unknown }).getContext = () => ({
          save: vi.fn(),
          translate: vi.fn(),
          scale: vi.fn(),
          rotate: vi.fn(),
          drawImage: vi.fn(),
          restore: vi.fn(),
          getImageData: () => ({ data: new Uint8ClampedArray(16) }),
        });
      }
      return el;
    });
    const copySpy = vi.spyOn(engineClient, 'copySnapshotToClipboard').mockResolvedValue(true);

    try {
      vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue(hugeInfo);
      const tiledView = render(
        <I18nextProvider i18n={i18n}>
          <ImageViewer
            tab={{ ...baseImageTab, doc_id: 202, uri: 'file:///D:/images/huge20k.png' }}
            onNavigateUri={vi.fn()}
          />
        </I18nextProvider>,
      );
      expect(await screen.findByText(/20000 × 20000 · PNG/)).toBeInTheDocument();
      fireEvent.keyDown(window, { key: 'c', ctrlKey: true });
      await waitFor(() => {
        expect(requestedSrcs.some((s) => s.includes('/image/202/copy-image'))).toBe(true);
        expect(copySpy).toHaveBeenCalled();
      });
      tiledView.unmount();
    } finally {
      (globalThis as unknown as { Image: unknown }).Image = origImage;
      createElSpy.mockRestore();
    }

    // 4. Playing animation advances from frame 1 -> frame 2 on '.' without stopping on frame 1
    class MockAnimDecoder {
      tracks = { ready: Promise.resolve(), selectedTrack: { frameCount: 4 } };
      decode = vi.fn(async () => ({
        image: { close: vi.fn() } as unknown as CanvasImageSource & { close(): void },
      }));
      close = vi.fn();
    }
    const origDecoder = (window as unknown as { ImageDecoder?: unknown }).ImageDecoder;
    const origFetch = globalThis.fetch;
    (window as unknown as { ImageDecoder?: unknown }).ImageDecoder = MockAnimDecoder;
    globalThis.fetch = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))) as typeof fetch;
    try {
      vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
        ...hugeInfo,
        width: 400,
        height: 300,
        format: 'GIF',
        is_animated: true,
        is_tiled: false,
        tile_cols: 0,
        tile_rows: 0,
        preview_width: 400,
        preview_height: 300,
      });
      render(
        <I18nextProvider i18n={i18n}>
          <ImageViewer
            tab={{ ...baseImageTab, doc_id: 203, uri: 'file:///D:/images/anim.gif' }}
            onNavigateUri={vi.fn()}
          />
        </I18nextProvider>,
      );
      expect(await screen.findByText(/400 × 300 · GIF/)).toBeInTheDocument();
      const fetchSpy = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
      // The key handler learns about the animation in an effect after this render; let it run
      // first, as it would before a real key press.
      await act(async () => {});
      fireEvent.keyDown(window, { key: '.' });
      fireEvent.keyDown(window, { key: '.' });
      await waitFor(() => {
        expect(screen.getByTestId('image-animation-bar')).toHaveTextContent('2 / 4');
      });
      // Rapid double '.' before decoder resolves must deduplicate fetch(raw) to a single request
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // Pausing during active playback preserves the current advanced frame instead of resetting to 0
      fireEvent.click(screen.getByTestId('image-anim-toggle-btn')); // resume from frame 1 (2 / 4)
      await waitFor(() => {
        expect(screen.getByTestId('image-animation-bar')).toHaveTextContent('3 / 4');
      }, { timeout: 1000 });
      fireEvent.click(screen.getByTestId('image-anim-toggle-btn')); // pause at frame 2 (3 / 4)
      expect(screen.getByTestId('image-animation-bar')).toHaveTextContent('3 / 4');
      expect(screen.getByTestId('image-anim-paused-canvas')).toBeInTheDocument();
    } finally {
      (window as unknown as { ImageDecoder?: unknown }).ImageDecoder = origDecoder;
      globalThis.fetch = origFetch;
    }
  });
  it('tile z selection accounts for DPR and flip mirrors tile/minimap geometry', () => {
    const info = {
      width: 20000,
      height: 20000,
      format: 'PNG',
      color_space: 'Rgb8',
      color_profile: null,
      bit_depth: 8,
      has_alpha: false,
      file_size: 16_000_000,
      is_animated: false,
      is_svg: false,
      is_tiled: true,
      tile_size: 512,
      tile_cols: 40,
      tile_rows: 40,
      preview_width: 1600,
      preview_height: 1600,
      exif: {
        orientation: 1,
        camera_make: null,
        camera_model: null,
        lens_model: null,
        date_time: null,
        exposure_time: null,
        f_number: null,
        iso: null,
        focal_length: null,
        gps_coords: null,
      },
    };
    // scale 0.22 at DPR 1 -> z2; at DPR 2 physical scale 0.44 -> z1 (sharper).
    expect(computeVisibleImageTiles(info, 0.22, 450, 310, 0, 900, 620)[0].z).toBe(2);
    expect(
      computeVisibleImageTiles(info, 0.22, 450, 310, 0, 900, 620, { dpr: 2 })[0].z,
    ).toBe(1);

    // Panned to one side: flipH must mirror which tiles are requested.
    const plain = computeVisibleImageTiles(info, 1, 450, 310, 0, 900, 620);
    const flipped = computeVisibleImageTiles(info, 1, 450, 310, 0, 900, 620, {
      flipH: true,
    });
    expect(plain.length).toBeGreaterThan(0);
    expect(flipped.length).toBeGreaterThan(0);
    const plainXs = plain.map((t) => t.x);
    const flippedXs = flipped.map((t) => t.x);
    // At centre both cover the middle; shift pan so the sets must differ.
    const plainShift = computeVisibleImageTiles(info, 1, -8000, 310, 0, 900, 620);
    const flippedShift = computeVisibleImageTiles(info, 1, -8000, 310, 0, 900, 620, {
      flipH: true,
    });
    expect(plainShift.map((t) => t.x)).not.toEqual(flippedShift.map((t) => t.x));
    expect(Math.max(...plainXs)).toBeGreaterThanOrEqual(Math.min(...flippedXs));

    const mini = computeMinimapMetrics(info, 1, -8000, 310, 0, 900, 620, false, false);
    const miniFlip = computeMinimapMetrics(info, 1, -8000, 310, 0, 900, 620, true, false);
    expect(miniFlip.rectLeft).toBeCloseTo(mini.rectLeft, 5);

    const animatedTiled = computeVisibleImageTiles(
      { ...info, is_animated: true },
      1,
      450,
      310,
      0,
      900,
      620,
    );
    expect(animatedTiled).toEqual([]);
  });

  it('fit scale goes below 0.02 for ultra-wide images and pinch geometry is exact', () => {
    const wide = { width: 24000, height: 200 };
    const fit = computeImageFitTransform(wide, 0, 400, 300, 'window');
    expect(fit.scale).toBeLessThan(0.02);
    expect(fit.scale).toBeCloseTo((400 - 36) / 24000, 6);
    expect(minImageScaleFor(wide, 400, 300)).toBeLessThan(fit.scale);
    expect(pinchGeometry({ x: 0, y: 0 }, { x: 30, y: 40 })).toEqual({
      distance: 50,
      cx: 15,
      cy: 20,
    });
  });

  it('thumb blob cache is byte-bounded and stamp keys bust stale entries', async () => {
    const origFetch = globalThis.fetch;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    let n = 0;
    globalThis.fetch = vi.fn(async () => {
      n += 1;
      return new Response(new Uint8Array(6 * 1024 * 1024), { status: 200 });
    }) as typeof fetch;
    URL.createObjectURL = vi.fn(() => `blob:big-${n}`);
    URL.revokeObjectURL = vi.fn();
    try {
      for (let i = 0; i < 6; i += 1) {
        await loadCachedThumbObjectUrl(
          thumbCacheKey(`file:///D:/album/${i}.avif`, 100, 1),
          `http://omniview-asset.localhost/image/1/sibling-thumb?uri=${i}`,
        );
      }
      const stats = thumbCacheStats();
      expect(stats.bytes).toBeLessThanOrEqual(MAX_THUMB_CACHE_BYTES);
      expect(stats.entries).toBeLessThanOrEqual(4);
      // Same uri, new mtime -> different key -> refetch.
      const before = n;
      await loadCachedThumbObjectUrl(
        thumbCacheKey('file:///D:/album/5.avif', 100, 2),
        'http://omniview-asset.localhost/image/1/sibling-thumb?uri=5b',
      );
      expect(n).toBe(before + 1);
    } finally {
      globalThis.fetch = origFetch;
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it('shows retryable error instead of permanent loading when get_info fails', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const getInfo = vi
      .spyOn(engineClient, 'imageGetInfo')
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue({
        width: 800,
        height: 600,
        format: 'PNG',
        color_space: 'Rgb8',
        color_profile: null,
        bit_depth: 8,
        has_alpha: false,
        file_size: 1024,
        is_animated: false,
        is_svg: false,
        is_tiled: false,
        tile_size: 512,
        tile_cols: 0,
        tile_rows: 0,
        preview_width: 800,
        preview_height: 600,
        exif: {
          orientation: 1,
          camera_make: null,
          camera_model: null,
          lens_model: null,
          date_time: null,
          exposure_time: null,
          f_number: null,
          iso: null,
          focal_length: null,
          gps_coords: null,
        },
      });
    vi.spyOn(engineClient, 'imageSiblingWindow').mockRejectedValue(new Error('no siblings'));
    render(
      <I18nextProvider i18n={i18n}>
        <ImageViewer
          tab={{ ...baseImageTab, doc_id: 301, uri: 'file:///D:/images/retry.png' }}
          onNavigateUri={vi.fn()}
        />
      </I18nextProvider>,
    );
    const retry = await screen.findByTestId('image-info-retry');
    fireEvent.click(retry);
    expect(await screen.findByText(/800 × 600 · PNG/)).toBeInTheDocument();
    expect(getInfo).toHaveBeenCalledTimes(2);
  });

  it('S5: defers intermediate tiled image mounts during rapid wheel zoom and mounts only settled z=0 tiles', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 8000,
      height: 8000,
      format: 'PNG',
      color_space: 'Rgb8',
      color_profile: null,
      bit_depth: 8,
      has_alpha: false,
      file_size: 5543434,
      is_animated: false,
      is_svg: false,
      is_tiled: true,
      tile_size: 512,
      tile_cols: 16,
      tile_rows: 16,
      preview_width: 1600,
      preview_height: 1600,
      exif: {
        orientation: 1,
        camera_make: null,
        camera_model: null,
        lens_model: null,
        date_time: null,
        exposure_time: null,
        f_number: null,
        iso: null,
        focal_length: null,
        gps_coords: null,
      },
    });
    mockImageSiblings(
      [
        {
          uri: 'file:///D:/images/huge-s5.png',
          display_name: 'huge-s5.png',
          size_bytes: 5543434,
          modified_at: null,
        },
      ],
      'file:///D:/images/huge-s5.png',
    );

    render(
      <I18nextProvider i18n={i18n}>
        <ImageViewer
          tab={{ ...baseImageTab, doc_id: 302, uri: 'file:///D:/images/huge-s5.png' }}
          onNavigateUri={vi.fn()}
        />
      </I18nextProvider>,
    );

    expect(await screen.findByText('Tiled')).toBeInTheDocument();
    const stage = screen.getByTestId('image-stage');
    const layer = screen.getByTestId('image-transform-layer');
    const initialTransform = layer.style.transform;

    // Rapid wheel zoom burst across intermediate z=2 / z=1 levels all the way to >= 100% (z=0)
    for (let i = 0; i < 12; i += 1) {
      fireEvent.wheel(stage, { deltaY: -120 });
    }

    // CSS transform updates immediately at 60/120fps, while intermediate tiles do not mount mid-burst
    expect(layer.style.transform).not.toBe(initialTransform);
    expect(screen.queryAllByTestId(/^image-tile-z[123]-/)).toHaveLength(0);
    expect(screen.queryAllByTestId(/^image-tile-\d+-\d+$/)).toHaveLength(0);

    // After gesture settle window, only settled z=0 tiles mount (never intermediate z=2 / z=1)
    await waitFor(() => {
      expect(screen.queryAllByTestId(/^image-tile-\d+-\d+$/).length).toBeGreaterThan(0);
    });
    expect(screen.queryAllByTestId(/^image-tile-z[123]-/)).toHaveLength(0);
  });

  it('R1-A: fit-if-larger keeps small icons at 100% while shrinking oversized images', () => {
    const icon = { width: 32, height: 32 };
    const iconFit = computeImageFitTransform(icon, 0, 900, 620, 'window');
    expect(iconFit.scale).toBe(1);

    const photo = { width: 3000, height: 2000 };
    const photoFit = computeImageFitTransform(photo, 0, 900, 620, 'window');
    expect(photoFit.scale).toBeLessThan(1);
    expect(photoFit.scale).toBeCloseTo((900 - 36) / 3000, 5);
  });

  it.each(['opaque', 'alpha', 'network-error', 'decode-error', 'cancelled'])('I1: retains the preview while loading and commits the native original atomically (%s)', async (mode) => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const preview = new Image();
    Object.defineProperties(preview, {
      naturalWidth: { value: 1600 }, naturalHeight: { value: 1200 },
    });
    holdSiblingWindow(
      baseImageTab.uri,
      wholeDirectory([
        { uri: baseImageTab.uri, display_name: 'a.png', size_bytes: 102400, modified_at: 1 },
      ]),
    );
    storePredecodedViewEntry(thumbCacheKey(baseImageTab.uri, 102400, 1), 'blob:preview', 1024, preview);
    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 4032, height: 3024, format: 'PNG', has_alpha: mode !== 'opaque', is_tiled: false,
      is_svg: false, is_animated: false, preview_width: 4032, preview_height: 3024,
      exif: { orientation: 1 },
    } as ImageDocumentInfo);
    vi.spyOn(engineClient, 'imageSiblingWindow').mockRejectedValue(new Error('held window'));
    const cancelRequest = vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    let finish!: () => void;
    let fail!: (error: Error) => void;
    const beforeDecode = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'decode');
    Object.defineProperty(HTMLImageElement.prototype, 'decode', {
      configurable: true,
      value: () => new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; }),
    });
    const view = render(<I18nextProvider i18n={i18n}><ImageViewer tab={baseImageTab} onNavigateUri={vi.fn()} /></I18nextProvider>);
    try {
      if (mode === 'opaque') {
        const layer = await screen.findByTestId('image-transform-layer');
        const main = layer.querySelector('img')!;
        expect(main.getAttribute('src')).toContain('/image/10/raw');
        expect(main.style.backgroundImage).toContain('blob:preview');
        expect(layer.querySelectorAll('img')).toHaveLength(1);
        expect(screen.queryByTestId('image-original')).toBeNull();
        expect(screen.getByTestId('image-print-surface').querySelector('img')).toHaveAttribute('src', main.getAttribute('src'));
        return;
      }
      const original = await screen.findByTestId('image-original');
      const layer = screen.getByTestId('image-transform-layer');
      expect(layer.querySelector('img')).toHaveAttribute('src', 'blob:preview');
      fireEvent.load(layer.querySelector('img')!);
      expect(original).toHaveClass('invisible');
      expect(original).toHaveAttribute('decoding', 'async');
      const id = Number(new URL(original.getAttribute('src')!).searchParams.get('req'));
      expect(id).toBeGreaterThan(0);
      if (mode === 'network-error') {
        fireEvent.error(original);
        expect(await screen.findByTestId('image-load-error')).toBeInTheDocument();
        return;
      }
      Object.defineProperties(original, { naturalWidth: { value: 4032 }, naturalHeight: { value: 3024 } });
      fireEvent.load(original);
      expect(original).toHaveClass('invisible');
      expect(layer.querySelector('img')).toHaveAttribute('src', 'blob:preview');
      if (mode === 'cancelled') {
        view.unmount();
        expect(cancelRequest).toHaveBeenCalledWith(id);
        // Do not mutate src during unmount: Chromium's broken-image listener retains it.
        expect(original).toHaveAttribute('src');
        await act(async () => { finish(); });
        expect(screen.queryByTestId('image-transform-layer')).toBeNull();
        return;
      }
      if (mode === 'decode-error') {
        await act(async () => { fail(new Error('broken original')); });
        expect(await screen.findByTestId('image-load-error')).toBeInTheDocument();
        return;
      }
      await act(async () => { finish(); });
      await waitFor(() => expect(original).not.toHaveClass('invisible'));
      expect(original.getAttribute('src')).toContain('/image/10/raw');
      // One visible image: alpha is never composited twice and dimensions / transforms stay put.
      expect(layer.querySelectorAll('img')).toHaveLength(1);
      expect(layer.style.width).toBe('4032px');
      expect(layer.style.height).toBe('3024px');
      expect(screen.getByTestId('image-print-surface').querySelector('img')).toHaveAttribute('src', original.getAttribute('src'));
      view.unmount();
      expect(cancelRequest).toHaveBeenCalledWith(id);
    } finally {
      view.unmount();
      if (beforeDecode) Object.defineProperty(HTMLImageElement.prototype, 'decode', beforeDecode);
      else Reflect.deleteProperty(HTMLImageElement.prototype, 'decode');
      clearImageDirectoryCache();
    }
  });

  it('R1-A: predecoded neighbor LRU enforces entry & byte caps, revokes URLs, and ImageViewer serves cached blob URL directly', async () => {
    const origRevoke = URL.revokeObjectURL;
    const revokeSpy = vi.fn();
    URL.revokeObjectURL = revokeSpy;
    try {
      const k1 = thumbCacheKey('file:///D:/images/a.png', 100, 1);
      const k2 = thumbCacheKey('file:///D:/images/b.png', 100, 1);
      const k3 = thumbCacheKey('file:///D:/images/c.png', 100, 1);
      const k4 = thumbCacheKey('file:///D:/images/d.png', 100, 1);

      expect(storePredecodedViewEntry(k1, 'blob:pre-1', 10 * 1024 * 1024)).toBe(true);
      expect(storePredecodedViewEntry(k2, 'blob:pre-2', 10 * 1024 * 1024)).toBe(true);
      expect(storePredecodedViewEntry(k3, 'blob:pre-3', 10 * 1024 * 1024)).toBe(true);
      expect(predecodedViewStats().entries).toBe(MAX_PREDECODED_VIEW_ENTRIES);
      expect(predecodedViewStats().bytes).toBeLessThanOrEqual(MAX_PREDECODED_VIEW_BYTES);

      // Adding 4th entry evicts oldest (k1) and revokes its blob URL
      expect(storePredecodedViewEntry(k4, 'blob:pre-4', 10 * 1024 * 1024)).toBe(true);
      expect(getPredecodedViewUrl(k1)).toBeNull();
      expect(getPredecodedViewUrl(k2)).toBe('blob:pre-2');
      expect(revokeSpy).toHaveBeenCalledWith('blob:pre-1');

      // ImageViewer renders predecoded blob URL for b.png instead of raw asset URL
      const i18n = await initI18nWithManifest(undefined, undefined, 'en');
      vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
        width: 800,
        height: 600,
        format: 'PNG',
        color_space: 'Rgba8',
        color_profile: null,
        bit_depth: 8,
        has_alpha: true,
        file_size: 100,
        is_animated: false,
        is_svg: false,
        is_tiled: false,
        tile_size: 512,
        tile_cols: 0,
        tile_rows: 0,
        preview_width: 800,
        preview_height: 600,
        exif: {
          orientation: 1,
          camera_make: null,
          camera_model: null,
          lens_model: null,
          date_time: null,
          exposure_time: null,
          f_number: null,
          iso: null,
          focal_length: null,
          gps_coords: null,
        },
      });
      mockImageSiblings(
        [
          { uri: 'file:///D:/images/a.png', display_name: 'a.png', size_bytes: 100, modified_at: 1 },
          { uri: 'file:///D:/images/b.png', display_name: 'b.png', size_bytes: 100, modified_at: 1 },
        ],
        'file:///D:/images/b.png',
      );
      vi.spyOn(engineClient, 'imagePrefetch').mockResolvedValue();

      render(
        <I18nextProvider i18n={i18n}>
          <ImageViewer
            tab={{ ...baseImageTab, doc_id: 305, uri: 'file:///D:/images/b.png' }}
            onNavigateUri={vi.fn()}
          />
        </I18nextProvider>,
      );

      await waitFor(() => {
        const img = screen.getByTestId('image-transform-layer').querySelector('img');
        expect(img?.getAttribute('src')).toBe('blob:pre-2');
      });
    } finally {
      clearImageDirectoryCache();
      URL.revokeObjectURL = origRevoke;
    }
  });

  it('R1-A: supports 1-click toolbar stepper/rotate/copy, wheel navigate mode, fullscreen, and slideshow with Esc exit', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const onNavigate = vi.fn();
    const prefsSetSpy = vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 1200,
      height: 800,
      format: 'JPEG',
      color_space: 'Rgb8',
      color_profile: null,
      bit_depth: 8,
      has_alpha: false,
      file_size: 4096,
      is_animated: false,
      is_svg: false,
      is_tiled: false,
      tile_size: 512,
      tile_cols: 0,
      tile_rows: 0,
      preview_width: 1200,
      preview_height: 800,
      exif: {
        orientation: 1,
        camera_make: null,
        camera_model: null,
        lens_model: null,
        date_time: null,
        exposure_time: null,
        f_number: null,
        iso: null,
        focal_length: null,
        gps_coords: null,
      },
    });
    mockImageSiblings(
      [
        { uri: 'file:///D:/images/1.jpg', display_name: '1.jpg', size_bytes: 4096, modified_at: 10 },
        { uri: 'file:///D:/images/2.jpg', display_name: '2.jpg', size_bytes: 4096, modified_at: 20 },
        { uri: 'file:///D:/images/3.jpg', display_name: '3.jpg', size_bytes: 4096, modified_at: 30 },
      ],
      'file:///D:/images/1.jpg',
    );
    vi.spyOn(engineClient, 'imagePrefetch').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <ImageViewer
          tab={{ ...baseImageTab, doc_id: 306, uri: 'file:///D:/images/1.jpg' }}
          onNavigateUri={onNavigate}
        />
      </I18nextProvider>,
    );

    // Layer-1 toolbar stepper, counter, rotate and copy buttons are immediately accessible without opening More menu
    expect(await screen.findByTestId('image-sibling-counter')).toHaveTextContent('1 / 3');
    expect(screen.getByTestId('image-rotate-ccw')).toBeInTheDocument();
    expect(screen.getByTestId('image-rotate-cw')).toBeInTheDocument();
    expect(screen.getByTestId('image-copy-btn')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('image-next-btn'));
    expect(onNavigate).toHaveBeenCalledWith('file:///D:/images/2.jpg', ['file:///D:/images/3.jpg']);
    onNavigate.mockClear();

    // Switch wheel behavior to Navigate in View menu -> persists pref, plain wheel steps, Ctrl+wheel zooms
    fireEvent.click(screen.getByTestId('image-view-menu-btn'));
    fireEvent.click(screen.getByTestId('image-wheel-navigate'));
    expect(prefsSetSpy).toHaveBeenCalledWith('image.wheel_action', 'navigate');

    const stage = screen.getByTestId('image-stage');
    const layer = screen.getByTestId('image-transform-layer');
    const perfSpy = vi.spyOn(performance, 'now').mockReturnValue(1000);
    fireEvent.wheel(stage, { deltaY: 100 });
    expect(onNavigate).toHaveBeenCalledWith('file:///D:/images/2.jpg', ['file:///D:/images/3.jpg']);
    onNavigate.mockClear();

    const beforeZoom = layer.style.transform;
    fireEvent.wheel(stage, { deltaY: -120, ctrlKey: true });
    expect(onNavigate).not.toHaveBeenCalled();
    expect(layer.style.transform).not.toBe(beforeZoom);
    perfSpy.mockRestore();

    // Fullscreen button triggers Web Fullscreen API on the image stage
    const reqFs = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(stage, 'requestFullscreen', { configurable: true, value: reqFs });
    fireEvent.click(screen.getByTestId('image-more-tools-btn'));
    fireEvent.click(screen.getByTestId('image-fullscreen-btn'));
    expect(reqFs).toHaveBeenCalledTimes(1);

    // Slideshow starts, advances via timer, pauses, and exits cleanly on Stop button
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByTestId('image-more-tools-btn'));
      fireEvent.click(screen.getByTestId('image-slideshow-btn'));
      expect(screen.getByTestId('image-slideshow-bar')).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(3000);
      });
      expect(onNavigate).toHaveBeenCalledTimes(1);
      onNavigate.mockClear();

      fireEvent.click(screen.getByTestId('image-slideshow-pause-btn'));
      act(() => {
        vi.advanceTimersByTime(6000);
      });
      expect(onNavigate).not.toHaveBeenCalled();

      fireEvent.click(screen.getByTestId('image-slideshow-stop-btn'));
      expect(screen.queryByTestId('image-slideshow-bar')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('W2: accounts predecoded cache by decoded RGBA raster bytes, binds F5 to fullscreen, and wraps bottom prev/next', async () => {
    const origRevoke = URL.revokeObjectURL;
    const revokeSpy = vi.fn();
    URL.revokeObjectURL = revokeSpy;
    try {
      // 2000x2000 decoded raster = 16 MiB even when compressed JPEG blob is only 500 KiB.
      const fakeMediumImg = {
        naturalWidth: 2000,
        naturalHeight: 2000,
        src: 'blob:med-1',
      } as unknown as HTMLImageElement;
      expect(estimatePredecodedRasterBytes(500 * 1024, fakeMediumImg)).toBe(16 * 1000 * 1000);

      const k1 = thumbCacheKey('file:///D:/images/m1.jpg', 500 * 1024, 1);
      const k2 = thumbCacheKey('file:///D:/images/m2.jpg', 500 * 1024, 1);
      const k3 = thumbCacheKey('file:///D:/images/m3.jpg', 500 * 1024, 1);
      const k4 = thumbCacheKey('file:///D:/images/m4.jpg', 500 * 1024, 1);
      expect(storePredecodedViewEntry(k1, 'blob:med-1', 500 * 1024, fakeMediumImg)).toBe(true);
      expect(predecodedViewStats().bytes).toBe(16 * 1000 * 1000);
      expect(
        storePredecodedViewEntry(k2, 'blob:med-2', 500 * 1024, {
          naturalWidth: 2000,
          naturalHeight: 2000,
          src: 'blob:med-2',
        } as unknown as HTMLImageElement),
      ).toBe(true);
      expect(
        storePredecodedViewEntry(k3, 'blob:med-3', 500 * 1024, {
          naturalWidth: 2000,
          naturalHeight: 2000,
          src: 'blob:med-3',
        } as unknown as HTMLImageElement),
      ).toBe(true);
      expect(
        storePredecodedViewEntry(k4, 'blob:med-4', 500 * 1024, {
          naturalWidth: 2000,
          naturalHeight: 2000,
          src: 'blob:med-4',
        } as unknown as HTMLImageElement),
      ).toBe(true);
      expect(predecodedViewStats().bytes).toBeLessThanOrEqual(MAX_PREDECODED_VIEW_BYTES);

      // A 6000x4000 24MP photo (96 MB raster) exceeds single-entry decoded budget even if blob is 5 MB.
      const fake24Mp = {
        naturalWidth: 6000,
        naturalHeight: 4000,
        src: 'blob:huge-24mp',
      } as unknown as HTMLImageElement;
      expect(estimatePredecodedRasterBytes(5 * 1024 * 1024, fake24Mp)).toBeGreaterThan(
        MAX_SINGLE_PREDECODED_VIEW_BYTES,
      );
      const kHuge = thumbCacheKey('file:///D:/images/24mp.jpg', 5 * 1024 * 1024, 1);
      expect(storePredecodedViewEntry(kHuge, 'blob:huge-24mp', 5 * 1024 * 1024, fake24Mp)).toBe(
        false,
      );
      expect(fake24Mp.src).toBe('');
      expect(revokeSpy).toHaveBeenCalledWith('blob:huge-24mp');
    } finally {
      URL.revokeObjectURL = origRevoke;
    }

    // F5 enters Web Fullscreen on image stage; prev button on first sibling wraps to last sibling.
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 1200,
      height: 800,
      format: 'JPEG',
      color_space: 'Rgb8',
      color_profile: null,
      bit_depth: 8,
      has_alpha: false,
      file_size: 4096,
      is_animated: false,
      is_svg: false,
      is_tiled: false,
      tile_size: 512,
      tile_cols: 0,
      tile_rows: 0,
      preview_width: 1200,
      preview_height: 800,
      exif: {
        orientation: 1,
        camera_make: null,
        camera_model: null,
        lens_model: null,
        date_time: null,
        exposure_time: null,
        f_number: null,
        iso: null,
        focal_length: null,
        gps_coords: null,
      },
    });
    mockImageSiblings(
      [
        { uri: 'file:///D:/images/1.jpg', display_name: '1.jpg', size_bytes: 100, modified_at: 1 },
        { uri: 'file:///D:/images/2.jpg', display_name: '2.jpg', size_bytes: 100, modified_at: 2 },
        { uri: 'file:///D:/images/3.jpg', display_name: '3.jpg', size_bytes: 100, modified_at: 3 },
      ],
      'file:///D:/images/1.jpg',
    );
    vi.spyOn(engineClient, 'prefsGet').mockResolvedValue(null);
    const onNavigate = vi.fn();

    render(
      <I18nextProvider i18n={i18n}>
        <ImageViewer
          tab={{ ...baseImageTab, doc_id: 94, uri: 'file:///D:/images/1.jpg' }}
          onNavigateUri={onNavigate}
        />
      </I18nextProvider>,
    );

    const prevBtn = await screen.findByTestId('image-prev-btn');
    expect(prevBtn).not.toBeDisabled();
    fireEvent.click(prevBtn);
    expect(onNavigate).toHaveBeenCalledWith('file:///D:/images/3.jpg', ['file:///D:/images/2.jpg']);

    const stage = screen.getByTestId('image-stage');
    const reqFs = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(stage, 'requestFullscreen', { configurable: true, value: reqFs });
    fireEvent.keyDown(window, { key: 'F5' });
    expect(reqFs).toHaveBeenCalledTimes(1);
  });

});
