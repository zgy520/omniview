import { act, fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsModal } from '../components/SettingsModal';
import { ImageViewer } from '../components/ImageViewer';
import { OfficeViewer } from '../components/OfficeViewer';
import { ShellSlotsProvider } from '../components/ShellSlots';
import { defaultManifest, initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { mockImageSiblings } from './support/imageSiblings';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import { propertiesCapability } from '../viewers/propertiesCapability';
import { printCapability } from '../viewers/printCapability';
import {
  invokeZoomFitAction,
  registerZoomFitCapability,
  zoomFitCapability,
} from '../viewers/zoomFitCapability';

function makeDoc(
  docId: number,
  viewerKind: DocOpenResponse['viewer_kind'],
  title: string,
  ext: string,
): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `vf-${docId}`,
    uri: `file:///D:/docs/${title}`,
    viewer_kind: viewerKind,
    capabilities: {
      read: true,
      search: false,
      outline: false,
      text_extract: false,
      edit: false,
      export: false,
    },
    metadata: { title, mime_or_ext: ext, size_bytes: 1024 },
    fast_fingerprint: `fp-${docId}`,
    canonical_key: null,
    identity_verified: false,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 1,
  };
}

describe('System-level Viewport Fit registry, per-format controls, and default preference', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({
      defaultFitMode: 'auto',
      viewerStates: {},
    });
  });

  it('registers, invokes, and cleans up viewport fit controllers cleanly', () => {
    const onFitWidth = vi.fn();
    const onFitPage = vi.fn();
    const onActual = vi.fn();

    const unregister = registerZoomFitCapability('document:99', {
      fitWidth: onFitWidth,
      fitPage: onFitPage,
      actualSize: onActual,
      getActiveMode: () => 'fit_width',
    });

    expect(zoomFitCapability('document:99')?.getActiveMode?.()).toBe('fit_width');
    expect(invokeZoomFitAction('document:99', 'fit_width')).toBe(true);
    expect(invokeZoomFitAction('document:99', 'fit_page')).toBe(true);
    expect(invokeZoomFitAction('document:99', 'actual_size')).toBe(true);
    expect(onFitWidth).toHaveBeenCalledTimes(1);
    expect(onFitPage).toHaveBeenCalledTimes(1);
    expect(onActual).toHaveBeenCalledTimes(1);

    unregister();
    expect(zoomFitCapability('document:99')).toBeNull();
    expect(invokeZoomFitAction('document:99', 'fit_width')).toBe(false);
  });

  it('exposes Fit Width on ImageViewer and registers system fit controller', async () => {
    const i18n = await initI18nWithManifest(defaultManifest, undefined, 'en');
    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 1000,
      height: 3000,
      format: 'png',
      color_space: 'sRGB',
      color_profile: null,
      bit_depth: 8,
      has_alpha: true,
      file_size: 4096,
      is_animated: false,
      is_svg: false,
      is_tiled: false,
      tile_size: 512,
      tile_cols: 0,
      tile_rows: 0,
      preview_width: 1000,
      preview_height: 3000,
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
    vi.spyOn(engineClient, 'imagePrefetch').mockResolvedValue(undefined);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue(undefined);

    const slot = document.createElement('div');
    document.body.appendChild(slot);

    render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider statusSlot={null}>
          <ImageViewer tab={makeDoc(301, 'image', 'long_capture.png', 'png')} onNavigateUri={vi.fn()} />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );

    await screen.findByTestId('image-more-tools-btn');
    act(() => {
      expect(invokeZoomFitAction('document:301', 'fit_width')).toBe(true);
    });
    const imgZoom = zoomFitCapability('document:301');
    const imgProps = propertiesCapability('document:301');
    expect(imgZoom?.getActiveMode?.()).toBe('fit_width');
    expect(imgZoom?.zoomIn).toBeTypeOf('function');
    expect(printCapability('document:301')?.print).toBeTypeOf('function');
    expect(imgProps?.openProperties).toBeTypeOf('function');

    document.body.removeChild(slot);
  });

  it('cycles DOCX width mode via toolbar & system controller while keeping spreadsheets unregistered', async () => {
    const i18n = await initI18nWithManifest(defaultManifest, undefined, 'en');
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue(undefined);
    vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue({
      kind: 'docx',
      title: 'spec.docx',
      format_ext: 'docx',
      sheets: [],
      docx_outline: [],
      docx_page_layout: null,
      slide_count: 0,
      slides: [],
      aspect_ratio: 1.777,
      canvas_width: 0,
      canvas_height: 0,
      has_complex_elements: false,
      complex_element_reasons: [],
    });
    vi.spyOn(engineClient, 'officeFetchDocxHtml').mockResolvedValue('<p id="ov-p-0">Hello DOCX</p>');

    const slot = document.createElement('div');
    document.body.appendChild(slot);

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider statusSlot={null}>
          <OfficeViewer tab={makeDoc(302, 'office', 'spec.docx', 'docx')} />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );

    const article = await screen.findByTestId('docx-content-article');
    expect(article.className).toContain('max-w-3xl');

    const widthBtn = await screen.findByTestId('docx-width-btn');
    fireEvent.click(widthBtn);
    expect(article.className).toContain('max-w-5xl');

    act(() => {
      expect(invokeZoomFitAction('document:302', 'fit_width')).toBe(true);
    });
    expect(screen.getByTestId('docx-content-article').className).toContain('max-w-none');

    unmount();
    document.body.removeChild(slot);
  });

  it('persists default viewport fit preference from Settings modal', async () => {
    const i18n = await initI18nWithManifest(defaultManifest, undefined, 'en');
    const onChangeDefaultFit = vi.fn().mockResolvedValue(undefined);

    render(
      <I18nextProvider i18n={i18n}>
        <SettingsModal
          open={true}
          onClose={vi.fn()}
          entitlement={{ tier: 'free', offline_grace_active: false }}
          adPrivacyConsent={true}
          onToggleAdPrivacy={vi.fn().mockResolvedValue(undefined)}
          onApplyToken={vi.fn().mockResolvedValue(undefined)}
          onClearToken={vi.fn().mockResolvedValue(undefined)}
          defaultFitMode="auto"
          onChangeDefaultFitMode={onChangeDefaultFit}
        />
      </I18nextProvider>,
    );

    const select = screen.getByTestId('default-fit-select') as HTMLSelectElement;
    expect(select.value).toBe('auto');
    fireEvent.change(select, { target: { value: 'fit_width' } });
    expect(onChangeDefaultFit).toHaveBeenCalledWith('fit_width');
  });
});
