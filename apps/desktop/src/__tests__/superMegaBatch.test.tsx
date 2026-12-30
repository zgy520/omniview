import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ImageViewer } from '../components/ImageViewer';
import { PptxOverviewModal } from '../components/office/PptxOverviewModal';
import {
  MAX_HANDOUT_PRINT_SLIDES,
  PptxHandoutPrintModal,
} from '../components/office/PptxHandoutPrintModal';
import {
  MAX_SHEET_PRINT_ROWS,
  SheetPrintModal,
} from '../components/office/SheetPrintModal';
import { SettingsModal } from '../components/SettingsModal';
import { WindowHandoffGuard } from '../utils/windowHandoff';
import { engineClient } from '../services/engineClient';
import type { DocOpenResponse, OfficeDocumentInfo } from '../types/engine';

const SAMPLE_OFFICE_INFO: OfficeDocumentInfo = {
  kind: 'pptx',
  format_ext: 'pptx',
  title: 'Quarterly Deck',
  has_complex_elements: false,
  complex_element_reasons: [],
  sheets: [{ index: 0, name: 'Summary', row_count: 600, col_count: 5, hidden: false }],
  docx_outline: [],
  docx_page_layout: null,
  slide_count: 3,
  slides: [
    { slide_index: 0, title: 'Intro' },
    { slide_index: 1, title: 'Architecture' },
    { slide_index: 2, title: 'Roadmap' },
  ],
  aspect_ratio: 16 / 9,
  canvas_width: 960,
  canvas_height: 540,
};

describe('Super Mega-Batch (IMG-04, WS-03, OPEN-03, PPT-02/05, XLS-04)', () => {
  it('WS-03 WindowHandoffGuard enforces owner, epoch, and monotonic seq', () => {
    const guard = new WindowHandoffGuard('main');
    const epoch1 = guard.claim('view-a', 'main');
    const s1 = guard.nextWriteStamp('view-a');
    expect(guard.canWrite(s1)).toBe(true);

    // Transfer ownership to win-1 at epoch 2.
    expect(guard.acceptRemoteHandoff('view-a', 'win-1', epoch1 + 1)).toBe(true);
    expect(guard.canWrite(s1)).toBe(false); // stale owner + epoch rejected
    expect(guard.acceptRemoteHandoff('view-a', 'win-2', epoch1)).toBe(false); // older epoch rejected
  });

  it('OPEN-03 SettingsModal exposes default-OFF Explorer preview opt-in toggle', async () => {
    vi.spyOn(engineClient, 'prefsGet').mockResolvedValue(null);
    const setSpy = vi.spyOn(engineClient, 'prefsSet').mockResolvedValue(undefined);

    render(
      <SettingsModal
        open
        onClose={() => {}}
        entitlement={{
          tier: 'free',
          ads_enabled: false,
          expires_at_epoch: null,
          features: [],
          edition_label: 'Free',
          ad_privacy_consent: false,
          offline_token_active: false,
        } as unknown as Parameters<typeof SettingsModal>[0]['entitlement']}
        adPrivacyConsent={false}
        onToggleAdPrivacy={async () => {}}
        onApplyToken={async () => {}}
        onClearToken={async () => {}}
      />,
    );

    fireEvent.click(await screen.findByTestId('settings-category-desktop'));
    const toggle = (await screen.findByTestId('explorer-preview-toggle')) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(setSpy).toHaveBeenCalledWith('explorer_space_preview_enabled', true);
    });
  });

  it('PPT-02 PptxOverviewModal filters slides and navigates with keyboard', () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(
      <PptxOverviewModal
        open
        info={SAMPLE_OFFICE_INFO}
        activeSlideIndex={0}
        onSelectSlide={onSelect}
        onClose={onClose}
      />,
    );

    expect(screen.getByTestId('pptx-overview-card-0')).toBeTruthy();
    expect(screen.getByTestId('pptx-overview-card-2')).toBeTruthy();

    fireEvent.change(screen.getByTestId('pptx-overview-filter'), {
      target: { value: 'Arch' },
    });
    expect(screen.queryByTestId('pptx-overview-card-0')).toBeNull();
    fireEvent.click(screen.getByTestId('pptx-overview-card-1'));
    expect(onSelect).toHaveBeenCalledWith(1);
    expect(onClose).toHaveBeenCalled();
  });

  it('PPT-05 PptxHandoutPrintModal loads slides, toggles notes, and flags >60 cap', async () => {
    const bigDeck: OfficeDocumentInfo = {
      ...SAMPLE_OFFICE_INFO,
      slide_count: MAX_HANDOUT_PRINT_SLIDES + 2,
    };
    const slideSpy = vi.spyOn(engineClient, 'officeGetSlide').mockImplementation(
      async (_docId, idx) => ({
        slide_index: idx,
        title: `Slide ${idx + 1}`,
        html: `<p>Body ${idx + 1}</p>`,
        aspect_ratio: 16 / 9,
        canvas_width: 960,
        canvas_height: 540,
        notes: idx === 0 ? 'Speaker note 1' : null,
      }),
    );

    render(
      <PptxHandoutPrintModal open docId={55} info={bigDeck} onClose={() => {}} />,
    );

    expect(await screen.findByTestId('pptx-handout-truncated')).toBeTruthy();
    await waitFor(() => {
      expect(slideSpy).toHaveBeenCalledTimes(MAX_HANDOUT_PRINT_SLIDES);
    });
    expect(screen.getByText('Speaker note 1')).toBeTruthy();

    fireEvent.click(screen.getByTestId('pptx-handout-notes-toggle'));
    expect(screen.queryByText('Speaker note 1')).toBeNull();

    fireEvent.change(screen.getByTestId('pptx-handout-per-page'), {
      target: { value: '6' },
    });
    expect((screen.getByTestId('pptx-handout-per-page') as HTMLSelectElement).value).toBe('6');
  });

  it('XLS-04 SheetPrintModal loads bounded range, toggles gridlines/header, and flags >500 rows', async () => {
    vi.spyOn(engineClient, 'officeSheetRange').mockImplementation(
      async (_docId, _sh, rStart) => ({
        sheet_index: 0,
        sheet_name: 'Summary',
        total_rows: MAX_SHEET_PRINT_ROWS + 20,
        total_cols: 2,
        row_start: rStart,
        col_start: 0,
        rows: rStart === 0 ? [['Name', 'Role'], ['Alice', 'Dev']] : [],
        cell_types: [],
        cell_styles: [],
        styles: [],
        formulas: [],
        merges: [],
        col_widths: [],
        row_heights: [],
        freeze_rows: 0,
        freeze_cols: 0,
      }),
    );

    render(
      <SheetPrintModal
        open
        docId={66}
        sheetIndex={0}
        sheetName="Summary"
        totalRows={MAX_SHEET_PRINT_ROWS + 20}
        totalCols={2}
        selection={{ r0: 0, c0: 0, r1: 1, c1: 1 }}
        onClose={() => {}}
      />,
    );

    expect(await screen.findByTestId('sheet-print-truncated')).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByText('Name')).toBeTruthy();
      expect(screen.getByText('Alice')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('sheet-print-grid-toggle'));
    fireEvent.click(screen.getByTestId('sheet-print-header-toggle'));
    fireEvent.change(screen.getByTestId('sheet-print-scope'), {
      target: { value: 'selection' },
    });
    expect((screen.getByTestId('sheet-print-scope') as HTMLSelectElement).value).toBe('selection');
  });

  it('IMG-04 ImageViewer shows multi-page TIFF pager and isolates corrupt page error', async () => {
    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 640,
      height: 480,
      format: 'TIFF',
      color_space: 'RGB',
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
      preview_width: 640,
      preview_height: 480,
      page_count: 3,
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
    vi.spyOn(engineClient, 'imageListSiblings').mockResolvedValue([]);
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue(undefined);

    const tab: DocOpenResponse = {
      doc_id: 88,
      file_id: 'tiff-doc',
      canonical_key: null,
      identity_verified: true,
      uri: 'file:///D:/multi.tif',
      viewer_kind: 'image',
      capabilities: {
        read: true,
        search: false,
        outline: false,
        text_extract: false,
        edit: false,
        export: false,
      },
      metadata: { title: 'multi.tif', mime_or_ext: 'tiff', size_bytes: 4096 },
      fast_fingerprint: 'fp-tiff',
      zoom_scale: 1,
      last_anchor: null,
      view_state: null,
      open_ms: 10,
    };

    render(<ImageViewer tab={tab} onNavigateUri={() => {}} />);
    const indicator = await screen.findByTestId('image-tiff-page-indicator');
    expect(indicator.textContent).toContain('1 / 3');

    // Page 0 of a non-tiled multipage TIFF goes through page/0 so a damaged
    // first page surfaces the isolated error instead of a placeholder.
    const firstImg = document.querySelector('img[alt="multi.tif"]') as HTMLImageElement;
    expect(firstImg.getAttribute('src')).toContain('page/0');
    fireEvent.error(firstImg);
    expect(await screen.findByTestId('image-tiff-page-error')).toBeTruthy();

    fireEvent.click(screen.getByTestId('image-tiff-next'));
    expect(screen.getByTestId('image-tiff-page-indicator').textContent).toContain('2 / 3');

    const img = document.querySelector('img[alt="multi.tif"]') as HTMLImageElement;
    expect(img).toBeTruthy();
    fireEvent.error(img);
    expect(await screen.findByTestId('image-tiff-page-error')).toBeTruthy();

    // Stepping to page 3 clears isolated error banner.
    fireEvent.click(screen.getByTestId('image-tiff-next'));
    expect(screen.getByTestId('image-tiff-page-indicator').textContent).toContain('3 / 3');
    expect(screen.queryByTestId('image-tiff-page-error')).toBeNull();

    // Keyboard paging: PageUp/PageDown step TIFF pages, clamped at the ends.
    fireEvent.keyDown(window, { key: 'PageUp' });
    expect(screen.getByTestId('image-tiff-page-indicator').textContent).toContain('2 / 3');
    fireEvent.keyDown(window, { key: 'PageDown' });
    expect(screen.getByTestId('image-tiff-page-indicator').textContent).toContain('3 / 3');
    fireEvent.keyDown(window, { key: 'PageDown' });
    expect(screen.getByTestId('image-tiff-page-indicator').textContent).toContain('3 / 3');
  });
});
