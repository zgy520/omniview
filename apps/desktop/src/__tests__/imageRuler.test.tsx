import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ImageViewer } from '../components/ImageViewer';
import {
  computeRulerMetrics,
  imagePixelToScreenPoint,
  screenPointToClampedImagePixel,
  screenPointToImagePixel,
} from '../components/image/imageGeometry';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse, ImageDocumentInfo } from '../types/engine';
import { collectViewerCommands } from '../utils/commandRegistry';
import { mockImageSiblings } from './support/imageSiblings';

function makeImageTab(docId: number, uri = 'file:///D:/photos/sample.tif'): DocOpenResponse {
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
    metadata: {
      title: 'sample.tif',
      mime_or_ext: 'tiff',
      size_bytes: 2048,
    },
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
    width: 1000,
    height: 800,
    format: 'TIFF',
    color_space: 'Rgb8',
    color_profile: null,
    bit_depth: 8,
    has_alpha: false,
    file_size: 2048,
    is_animated: false,
    is_svg: false,
    is_tiled: false,
    tile_size: 512,
    tile_cols: 0,
    tile_rows: 0,
    preview_width: 1000,
    preview_height: 800,
    page_count: 2,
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
    ...overrides,
  };
}

async function renderImageViewer(docId = 301) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  const tab = makeImageTab(docId);
  useAppStore.setState({
    tabs: [tab],
    activeDocId: docId,
    viewerStates: {},
  });
  return render(
    <I18nextProvider i18n={i18n}>
      <div className="flex h-[600px] w-[900px] flex-col">
        <ImageViewer tab={tab} onNavigateUri={vi.fn()} />
      </div>
    </I18nextProvider>,
  );
}

describe('IMG-02 pixel ruler geometry and overlay', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue(makeInfo());
    vi.spyOn(engineClient, 'imagePrefetch').mockResolvedValue();
    mockImageSiblings([]);
  });

  it('round-trips imagePixelToScreenPoint and screenPointToImagePixel across all rotations, flips, and scales', () => {
    const info = { width: 1000, height: 600 };
    const sample = { x: 234, y: 412 };
    for (const rotation of [0, 90, 180, 270]) {
      for (const flipH of [false, true]) {
        for (const flipV of [false, true]) {
          for (const scale of [0.25, 1, 2, 4, 8]) {
            const screenPt = imagePixelToScreenPoint(sample, 450, 310, scale, rotation, flipH, flipV, info);
            expect(screenPt).not.toBeNull();
            const back = screenPointToImagePixel(
              screenPt!.x,
              screenPt!.y,
              450,
              310,
              scale,
              rotation,
              flipH,
              flipV,
              info,
            );
            expect(back).toEqual(sample);
          }
        }
      }
    }
    const clamped = screenPointToClampedImagePixel(99999, -99999, 450, 310, 1, 0, false, false, info);
    expect(clamped).toEqual({ x: 999, y: 0 });
    expect(computeRulerMetrics({ x: 0, y: 0 }, { x: 3, y: 4 })).toEqual({ dx: 3, dy: 4, distance: 5 });
  });

  it('supports two-click and drag-to-measure gestures, renders SVG overlay, and clears on TIFF page switch / Esc / eyedropper', async () => {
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

    try {
      await renderImageViewer(301);
      await waitFor(() => expect(screen.getByTestId('image-ruler-toggle')).not.toBeDisabled());

      // Command palette includes ruler toggle.
      const paletteCmds = collectViewerCommands(301);
      expect(paletteCmds.some((c) => c.id === 'image-ruler')).toBe(true);

      // Enable ruler mode.
      fireEvent.click(screen.getByTestId('image-ruler-toggle'));
      expect(screen.getByTestId('image-ruler-toggle')).toHaveAttribute('aria-pressed', 'true');
      const stage = screen.getByTestId('image-stage');

      const dispatchPtr = (type: 'pointerdown' | 'pointermove' | 'pointerup', clientX: number, clientY: number) => {
        fireEvent(stage, new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY }));
      };

      // Two-click measurement (short click -> move -> second click).
      dispatchPtr('pointerdown', 450, 300);
      dispatchPtr('pointerup', 450, 300);
      expect(screen.getByTestId('image-ruler-overlay')).toBeInTheDocument();

      dispatchPtr('pointermove', 550, 300);
      expect(screen.getByTestId('image-ruler-readout')).toBeInTheDocument();
      const liveText = screen.getByTestId('image-ruler-readout').textContent ?? '';

      dispatchPtr('pointerdown', 550, 300);
      dispatchPtr('pointerup', 550, 300);
      expect(screen.getByTestId('image-ruler-line')).toBeInTheDocument();
      expect(screen.getByTestId('image-ruler-readout').textContent).toBe(liveText);

      // Clear button removes overlay and readout without exiting ruler mode.
      fireEvent.click(screen.getByTestId('image-ruler-clear'));
      expect(screen.queryByTestId('image-ruler-overlay')).not.toBeInTheDocument();
      expect(screen.queryByTestId('image-ruler-readout')).not.toBeInTheDocument();
      expect(screen.getByTestId('image-ruler-toggle')).toHaveAttribute('aria-pressed', 'true');

      // Press-drag-release gesture commits measurement in a single drag.
      dispatchPtr('pointerdown', 450, 300);
      dispatchPtr('pointermove', 450, 380);
      dispatchPtr('pointerup', 450, 380);
      expect(screen.getByTestId('image-ruler-line')).toBeInTheDocument();
      const lineBeforeRotate = screen.getByTestId('image-ruler-line');
      const x1Before = lineBeforeRotate.getAttribute('x1');
      const y2Before = lineBeforeRotate.getAttribute('y2');
      const readoutBeforeRotate = screen.getByTestId('image-ruler-readout').textContent;

      // Rotating 90 deg keeps exact original pixel distance while re-projecting SVG endpoints.
      fireEvent.click(screen.getByTestId('image-rotate-cw'));
      await waitFor(() => {
        const lineAfter = screen.getByTestId('image-ruler-line');
        expect(lineAfter.getAttribute('x1') !== x1Before || lineAfter.getAttribute('y2') !== y2Before).toBe(true);
      });
      expect(screen.getByTestId('image-ruler-readout').textContent).toBe(readoutBeforeRotate);

      // Switching TIFF page clears ruler points so stale coords never bleed across pages.
      fireEvent.keyDown(window, { key: 'PageDown' });
      await waitFor(() => expect(screen.queryByTestId('image-ruler-overlay')).not.toBeInTheDocument());

      // Pressing Esc exits ruler mode and clears points.
      dispatchPtr('pointerdown', 450, 300);
      dispatchPtr('pointermove', 520, 300);
      dispatchPtr('pointerup', 520, 300);
      expect(screen.getByTestId('image-ruler-overlay')).toBeInTheDocument();
      act(() => {
        fireEvent.keyDown(window, { key: 'Escape' });
      });
      expect(screen.getByTestId('image-ruler-toggle')).toHaveAttribute('aria-pressed', 'false');
      expect(screen.queryByTestId('image-ruler-overlay')).not.toBeInTheDocument();

      // Re-enable via command palette, then toggle eyedropper to verify mutual exclusion.
      act(() => {
        collectViewerCommands(301).find((c) => c.id === 'image-ruler')!.run();
      });
      expect(screen.getByTestId('image-ruler-toggle')).toHaveAttribute('aria-pressed', 'true');
      fireEvent.click(screen.getByTestId('image-view-menu-btn'));
      fireEvent.click(screen.getByTestId('image-eyedropper-btn'));
      expect(screen.getByTestId('image-ruler-toggle')).toHaveAttribute('aria-pressed', 'false');
    } finally {
      Element.prototype.getBoundingClientRect = origRect;
      if (origCW) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origCW);
      if (origCH) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origCH);
    }
  });
});
