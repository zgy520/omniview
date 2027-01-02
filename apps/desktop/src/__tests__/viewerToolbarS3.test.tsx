import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createRef } from 'react';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';
import { EpubViewer } from '../components/EpubViewer';
import { ImageViewer } from '../components/ImageViewer';
import { OfficeViewer } from '../components/OfficeViewer';
import { ShellSlotsProvider } from '../components/ShellSlots';
import { ViewerMoreMenu } from '../components/ViewerMoreMenu';
import { ViewerZoomCapsule } from '../components/ViewerZoomCapsule';
import { PdfViewerControls } from '../components/pdf/PdfViewerControls';
import { TextViewerControls } from '../components/text/TextViewerControls';
import { resolveTextAdaptiveCapabilities } from '../components/text/utils/textDocumentProfile';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import type { DocOpenResponse } from '../types/engine';
import { propertiesCapability } from '../viewers/propertiesCapability';
import { findCapability } from '../viewers/findCapability';
import { printCapability } from '../viewers/printCapability';
import { zoomFitCapability } from '../viewers/zoomFitCapability';
import { frameScreen } from './support/frames';
import { mockImageSiblings } from './support/imageSiblings';

describe('S3 shared ViewerZoomCapsule, ViewerMoreMenu, and PDF pilot', () => {
  it('ViewerZoomCapsule passes labelRef, triggers zoom steps, and renders fitOptions + presets inside .ov-popover', () => {
    const labelRef = createRef<HTMLSpanElement>();
    const onToggle = vi.fn();
    const onClose = vi.fn();
    const onZoomIn = vi.fn();
    const onZoomOut = vi.fn();
    const onFitWidth = vi.fn();
    const onPreset150 = vi.fn();

    const { rerender } = render(
      <ViewerZoomCapsule
        open={false}
        onToggle={onToggle}
        onClose={onClose}
        zoomLabel="100%"
        zoomLabelRef={labelRef}
        zoomInLabel="Zoom In"
        zoomOutLabel="Zoom Out"
        zoomPresetsLabel="Zoom Presets"
        onZoomIn={onZoomIn}
        onZoomOut={onZoomOut}
        triggerTestId="test-zoom-trigger"
        menuTestId="test-zoom-menu"
        fitOptions={[
          {
            id: 'fit_width',
            label: 'Fit Width',
            active: true,
            testId: 'fit-w',
            onSelect: onFitWidth,
          },
        ]}
        presets={[
          { key: 1.5, label: '150%', active: false, testId: 'preset-150', onSelect: onPreset150 },
        ]}
      />,
    );

    expect(labelRef.current).toBeInstanceOf(HTMLSpanElement);
    expect(labelRef.current?.textContent).toBe('100%');
    expect(screen.getByTestId('test-zoom-trigger')).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(screen.getByLabelText('Zoom In'));
    fireEvent.click(screen.getByLabelText('Zoom Out'));
    expect(onZoomIn).toHaveBeenCalledTimes(1);
    expect(onZoomOut).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('test-zoom-trigger'));
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(
      <ViewerZoomCapsule
        open
        onToggle={onToggle}
        onClose={onClose}
        zoomLabel="100%"
        zoomLabelRef={labelRef}
        zoomInLabel="Zoom In"
        zoomOutLabel="Zoom Out"
        zoomPresetsLabel="Zoom Presets"
        onZoomIn={onZoomIn}
        onZoomOut={onZoomOut}
        triggerTestId="test-zoom-trigger"
        menuTestId="test-zoom-menu"
        fitOptions={[
          {
            id: 'fit_width',
            label: 'Fit Width',
            active: true,
            testId: 'fit-w',
            onSelect: onFitWidth,
          },
        ]}
        presets={[
          { key: 1.5, label: '150%', active: false, testId: 'preset-150', onSelect: onPreset150 },
        ]}
      />,
    );

    const menu = screen.getByTestId('test-zoom-menu');
    expect(menu.className).toContain('ov-popover');
    expect(within(menu).getByTestId('fit-w')).toHaveAttribute('aria-checked', 'true');
    expect(within(menu).getByTestId('fit-w').querySelector('[data-icon="check"]')).not.toBeNull();

    fireEvent.click(within(menu).getByTestId('preset-150'));
    expect(onPreset150).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ViewerMoreMenu uses .ov-md-tool without native title, renders IconMore, and switches active styling', () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <ViewerMoreMenu
        open={false}
        active={false}
        label="More"
        onToggle={onToggle}
        buttonTestId="more-btn"
        menuTestId="more-menu"
      >
        <button type="button" role="menuitem">
          Item
        </button>
      </ViewerMoreMenu>,
    );

    const btn = screen.getByTestId('more-btn');
    expect(btn.className).toContain('ov-md-tool');
    expect(btn.className).not.toContain('ov-btn-ghost-active');
    expect(btn).not.toHaveAttribute('title');
    expect(btn).toHaveAttribute('aria-label', 'More');
    expect(btn).toHaveAttribute('aria-expanded', 'false');
    expect(btn.querySelector('svg')).not.toBeNull();
    expect(screen.queryByTestId('more-menu')).not.toBeInTheDocument();

    fireEvent.click(btn);
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(
      <ViewerMoreMenu
        open
        active={false}
        label="More"
        onToggle={onToggle}
        buttonTestId="more-btn"
        menuTestId="more-menu"
      >
        <button type="button" role="menuitem">
          Item
        </button>
      </ViewerMoreMenu>,
    );

    expect(screen.getByTestId('more-btn').className).toContain('ov-btn-ghost-active');
    const popover = screen.getByTestId('more-menu');
    expect(popover.className).toContain('ov-popover');
    expect(within(popover).getByText('Item')).toBeInTheDocument();
  });

  it('PdfViewerControls renders strictly PDF-specific document-toolbar controls with .ov-md-tool tooltips and .ov-popover', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider statusSlot={null}>
          <PdfViewerControls
            interactionMode="select"
            onSetInteractionMode={vi.fn()}
            layout="continuous"
            isSpreadLayout={false}
            onSetLayout={vi.fn()}
            coverPage={false}
            onToggleCoverPage={vi.fn()}
            paperTone="original"
            onSetPaperTone={vi.fn()}
            trimMargins={false}
            onToggleTrimMargins={vi.fn()}
            losslessRender={false}
            onToggleLosslessRender={vi.fn()}
            canGoBack={false}
            canGoForward={false}
            onGoBack={vi.fn()}
            onGoForward={vi.fn()}
            onRotateBy={vi.fn()}
            splitOpen={false}
            onToggleSplit={vi.fn()}
            readingGuideOpen={false}
            onToggleReadingGuide={vi.fn()}
            readingGuideBandPx={96}
            onCycleReadingGuideBand={vi.fn()}
            onOpenPresentation={vi.fn()}
            currentPage={0}
            pageCount={5}
            currentPageLabel="1"
            hasDistinctLabel={false}
            canStepPrev={false}
            canStepNext
            onStepPage={vi.fn()}
            onToggleGoto={vi.fn()}
            onOpenOutline={vi.fn()}
            onResetRotation={vi.fn()}
            activeChapterTitle={null}
            rotation={0}
          />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );

    const docSpecific = screen.getByTestId('docbar-specific-group');
    for (const tid of ['pdf-view-menu-btn', 'pdf-more-tools-btn']) {
      const el = within(docSpecific).getByTestId(tid);
      expect(el.className).toContain('ov-md-tool');
      expect(el).not.toHaveAttribute('title');
      expect(el.querySelector('svg')).not.toBeNull();
    }
    expect(within(docSpecific).queryByTestId('pdf-zoom-trigger')).not.toBeInTheDocument();
    expect(within(docSpecific).queryByTestId('pdf-search-toggle')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('pdf-view-menu-btn'));
    expect(screen.getByTestId('pdf-view-menu').className).toContain('ov-popover');

    fireEvent.click(screen.getByTestId('pdf-more-tools-btn'));
    const moreMenu = screen.getByTestId('pdf-more-tools-menu');
    expect(moreMenu.className).toContain('ov-popover');
    expect(within(moreMenu).queryByTestId('pdf-zen-btn')).not.toBeInTheDocument();
    expect(within(moreMenu).queryByTestId('pdf-print-btn')).not.toBeInTheDocument();
    expect(within(moreMenu).queryByTestId('pdf-properties-btn')).not.toBeInTheDocument();

    unmount();
  });

  it('enforces strict left-common vs right-format-specific separation across all viewers', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    const assertSingleSourceTooltips = (container: HTMLElement) => {
      const tools = container.querySelectorAll('.ov-md-tool');
      expect(tools.length).toBeGreaterThan(0);
      for (const el of tools) {
        expect(el.getAttribute('aria-label')?.trim().length ?? 0).toBeGreaterThan(0);
        expect(el).not.toHaveAttribute('title');
      }
    };

    const makeDoc = (
      docId: number,
      viewerKind: DocOpenResponse['viewer_kind'],
      title: string,
      ext: string,
    ): DocOpenResponse => ({
      doc_id: docId,
      file_id: `file-${docId}`,
      uri: `file:///D:/samples/${title}`,
      viewer_kind: viewerKind,
      capabilities: {
        read: true,
        search: true,
        outline: true,
        text_extract: true,
        edit: false,
        export: false,
      },
      fast_fingerprint: `fp-${docId}`,
      canonical_key: null,
      identity_verified: false,
      open_ms: 4,
      last_anchor: null,
      zoom_scale: 1,
      view_state: null,
      metadata: {
        title,
        mime_or_ext: ext,
        size_bytes: 2048,
      },
    });

    // 1. ImageViewer: no standalone image-fit-width-btn, uses shared zoom capsule + More menu
    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 1200,
      height: 800,
      format: 'PNG',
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
      preview_width: 0,
      preview_height: 0,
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
    // 1. ImageViewer: multi-image stepper moves to statusSlot, rotate moves into More menu, top bar keeps zoom capsule
    mockImageSiblings(
      [
        { uri: 'file:///D:/samples/photo.png', display_name: 'photo.png', size_bytes: 2048, modified_at: null },
        { uri: 'file:///D:/samples/photo2.png', display_name: 'photo2.png', size_bytes: 2048, modified_at: null },
      ],
      'file:///D:/samples/photo.png',
    );
    vi.spyOn(engineClient, 'imagePrefetch').mockResolvedValue();
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    const imgStatus = document.createElement('div');
    document.body.appendChild(imgStatus);
    const imgRender = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider statusSlot={imgStatus}>
          <ImageViewer tab={makeDoc(901, 'image', 'photo.png', 'png')} onNavigateUri={vi.fn()} />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );
    expect(await screen.findByTestId('image-more-tools-btn')).toBeInTheDocument();
    const imgDocBar = screen.getByTestId('viewer-document-bar');
    const imgSpecific = within(imgDocBar).getByTestId('docbar-specific-group');
    expect(within(imgDocBar).getByTestId('docbar-zoom-trigger')).toBeInTheDocument();
    expect(within(imgDocBar).getByTestId('docbar-print-btn')).toBeInTheDocument();
    expect(within(imgDocBar).getByTestId('docbar-properties-btn')).toBeInTheDocument();
    expect(within(imgSpecific).queryByTestId('image-zoom-preset-btn')).not.toBeInTheDocument();
    expect(within(imgSpecific).queryByTestId('image-fit-width-btn')).not.toBeInTheDocument();
    expect(within(imgSpecific).queryByTestId('image-prev-btn')).not.toBeInTheDocument();
    expect(within(imgStatus).getByTestId('image-prev-btn')).toBeInTheDocument();
    expect(within(imgStatus).getByTestId('image-next-btn')).toBeInTheDocument();
    fireEvent.click(within(imgSpecific).getByTestId('image-more-tools-btn'));
    expect(within(imgSpecific).getByTestId('image-rotate-ccw')).toBeInTheDocument();
    expect(within(imgSpecific).getByTestId('image-rotate-cw')).toBeInTheDocument();
    expect(within(imgSpecific).queryByTestId('image-info-btn')).not.toBeInTheDocument();
    expect(within(imgSpecific).queryByTestId('image-print-btn')).not.toBeInTheDocument();
    expect(within(imgSpecific).queryByTestId('image-zen-btn')).not.toBeInTheDocument();
    const imgZoom = zoomFitCapability('document:901');
    const imgProps = propertiesCapability('document:901');
    expect(imgZoom?.zoomIn).toBeTypeOf('function');
    expect(printCapability('document:901')?.print).toBeTypeOf('function');
    expect(imgProps?.openProperties).toBeTypeOf('function');
    assertSingleSourceTooltips(imgSpecific);
    imgRender.unmount();
    document.body.removeChild(imgStatus);

    // 2. Office (DOCX, PPTX, XLSX): no office-open-default-btn in toolbar, single-source tooltips
    vi.spyOn(engineClient, 'officeFetchDocxHtml').mockResolvedValue('<p id="ov-p-0">Docx</p>');
    vi.spyOn(engineClient, 'officeGetSlide').mockResolvedValue({
      slide_index: 0,
      title: 'Slide 1',
      html: '<p>Slide 1</p>',
      aspect_ratio: 16 / 9,
      canvas_width: 960,
      canvas_height: 540,
      notes: null,
    });
    vi.spyOn(engineClient, 'officeSheetRange').mockResolvedValue({
      sheet_index: 0,
      sheet_name: 'Sheet1',
      row_start: 0,
      col_start: 0,
      total_rows: 1,
      total_cols: 1,
      freeze_rows: 0,
      freeze_cols: 0,
      col_widths: [],
      row_heights: [],
      merges: [],
      rows: [],
      cell_types: [],
      cell_styles: [],
      styles: [],
      formulas: [],
    });

    for (const [kind, title, ext, expectedBtnId, forbiddenMoreBtnId] of [
      ['docx', 'doc.docx', 'docx', 'docx-width-btn', 'docx-more-tools-btn'],
      ['pptx', 'deck.pptx', 'pptx', 'pptx-present-btn', 'pptx-more-tools-btn'],
      ['spreadsheet', 'sheet.xlsx', 'xlsx', 'xlsx-copy-cell-btn', 'xlsx-more-tools-btn'],
    ] as const) {
      vi.spyOn(engineClient, 'officeGetInfo').mockResolvedValue({
        kind,
        title,
        format_ext: ext,
        sheets: kind === 'spreadsheet' ? [{ index: 0, name: 'Sheet1', row_count: 1, col_count: 1, hidden: false }] : [],
        docx_outline: [],
        docx_page_layout: null,
        slide_count: kind === 'pptx' ? 1 : 0,
        slides: kind === 'pptx' ? [{ slide_index: 0, title: 'Slide 1' }] : [],
        aspect_ratio: 16 / 9,
        canvas_width: 960,
        canvas_height: 540,
        has_complex_elements: false,
        complex_element_reasons: [],
      });
      const officeStatus = document.createElement('div');
      document.body.appendChild(officeStatus);
      const officeRender = render(
        <I18nextProvider i18n={i18n}>
          <ShellSlotsProvider statusSlot={officeStatus}>
            <OfficeViewer tab={makeDoc(902, 'office', title, ext)} />
          </ShellSlotsProvider>
        </I18nextProvider>,
      );
      const officeBar = await screen.findByTestId('viewer-document-bar');
      const officeSpecific = within(officeBar).getByTestId('docbar-specific-group');
      expect(await within(officeSpecific).findByTestId(expectedBtnId)).toBeInTheDocument();
      expect(within(officeSpecific).queryByTestId(forbiddenMoreBtnId)).not.toBeInTheDocument();
      expect(within(officeSpecific).queryByTestId('office-search-toggle-btn')).not.toBeInTheDocument();
      expect(within(officeSpecific).queryByTestId('office-open-default-btn')).not.toBeInTheDocument();
      expect(within(officeBar).getByTestId('docbar-find-btn')).toBeInTheDocument();
      const ctrl = zoomFitCapability('document:902');
      expect(findCapability('document:902')?.toggle).toBeTypeOf('function');
      if (kind === 'docx') {
        expect(within(officeSpecific).queryByTestId('docx-zoom-trigger')).not.toBeInTheDocument();
        expect(officeStatus.textContent).not.toContain('%');
        expect(ctrl?.zoomIn).toBeTypeOf('function');
        expect(printCapability('document:902')?.print).toBeTypeOf('function');
      }
      if (kind === 'pptx') {
        expect(within(officeSpecific).queryByTestId('pptx-zoom-trigger')).not.toBeInTheDocument();
        expect(within(officeSpecific).queryByTestId('pptx-prev-slide-btn')).not.toBeInTheDocument();
        expect(within(officeStatus).getByTestId('pptx-prev-slide-btn')).toBeInTheDocument();
        expect(within(officeStatus).getByTestId('pptx-next-slide-btn')).toBeInTheDocument();
        expect(ctrl?.zoomIn).toBeTypeOf('function');
      }
      if (kind === 'spreadsheet') {
        expect(ctrl?.zoomIn).toBeTypeOf('function');
        expect(ctrl?.zoomOut).toBeTypeOf('function');
        expect(ctrl?.resetZoom).toBeTypeOf('function');
      }
      assertSingleSourceTooltips(officeSpecific);
      officeRender.unmount();
      document.body.removeChild(officeStatus);
    }

    // 3. EPUB: no vertical-step-page/line in top bar, icon typography & search use .ov-md-tool
    vi.spyOn(engineClient, 'epubGetBookInfo').mockResolvedValue({
      title: 'Book',
      author: 'Author',
      publisher: '',
      language: 'zh',
      description: '',
      unique_identifier: 'id',
      cover_href: null,
      pub_date: '',
      rights: '',
      subjects: [],
      epub_version: '3.0',
      page_progression: 'rtl',
      rendition_layout: 'reflowable',
      rendition_spread: 'auto',
      total_spine_bytes: 100,
      spine_count: 1,
      spine: [{ index: 0, id: 'c0', href: 'c0.xhtml', media_type: 'application/xhtml+xml', linear: true, properties: '', byte_len: 100 }],
      toc: [],
      landmarks: [],
      page_list: [],
      writing_mode_hint: 'vertical-rl',
      direction_hint: 'rtl',
    });
    vi.spyOn(engineClient, 'epubReadChapter').mockResolvedValue({
      spine_index: 0,
      title: 'C1',
      href: 'c0.xhtml',
      linear: true,
      html: '<p data-ov-block="0">正文</p>',
      css: '',
      is_fixed_layout: false,
      fixed_viewport: null,
      root: { html: {}, body: {} },
      prev_index: null,
      next_index: null,
    });
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    const epubStatus = document.createElement('div');
    document.body.appendChild(epubStatus);
    const epubRender = render(
      <I18nextProvider i18n={i18n}>
        <ShellSlotsProvider statusSlot={epubStatus}>
          <EpubViewer tab={makeDoc(903, 'epub', 'book.epub', 'epub')} />
        </ShellSlotsProvider>
      </I18nextProvider>,
    );
    await waitFor(() => {
      expect(frameScreen.getByTestId('epub-split-toggle-btn')).toBeInTheDocument();
    });
    const epubBar = screen.getByTestId('viewer-document-bar');
    const epubSpecific = within(epubBar).getByTestId('docbar-specific-group');
    expect(within(epubBar).getByTestId('docbar-find-btn')).toBeInTheDocument();
    expect(within(epubBar).getByTestId('docbar-zoom-trigger')).toBeInTheDocument();
    expect(within(epubSpecific).queryByTestId('epub-font-zoom-trigger')).not.toBeInTheDocument();
    expect(within(epubSpecific).queryByTestId('epub-search-btn')).not.toBeInTheDocument();
    expect(within(epubSpecific).queryByTestId('epub-zen-btn')).not.toBeInTheDocument();
    expect(within(epubSpecific).queryByTestId('epub-print-btn')).not.toBeInTheDocument();
    expect(within(epubSpecific).queryByTestId('epub-properties-btn')).not.toBeInTheDocument();
    expect(within(epubSpecific).queryByTestId('epub-vertical-step-page')).not.toBeInTheDocument();
    expect(within(epubSpecific).queryByTestId('epub-vertical-step-line')).not.toBeInTheDocument();
    expect(within(epubSpecific).queryByTestId('epub-prev-page-btn')).not.toBeInTheDocument();
    expect(within(epubSpecific).queryByText('Scroll')).not.toBeInTheDocument();
    expect(within(epubStatus).getByTestId('epub-prev-page-btn')).toBeInTheDocument();
    expect(within(epubStatus).getByTestId('epub-next-page-btn')).toBeInTheDocument();
    const epubZoom = zoomFitCapability('document:903');
    const epubProps = propertiesCapability('document:903');
    expect(epubZoom?.zoomIn).toBeTypeOf('function');
    expect(findCapability('document:903')?.toggle).toBeTypeOf('function');
    expect(printCapability('document:903')?.print).toBeTypeOf('function');
    expect(epubProps?.openProperties).toBeTypeOf('function');
    assertSingleSourceTooltips(epubSpecific);
    epubRender.unmount();
    document.body.removeChild(epubStatus);

    // 4. TextViewerControls across Markdown Reader, Code Source, Log Source, and JSON Tree
    const textProfiles: Array<{
      label: string;
      ext: string;
      isMd: boolean;
      isJson: boolean;
      viewMode: 'markdown' | 'source' | 'json_tree';
      expectToolsPopover: boolean;
      expectWrapBtn: boolean;
      expectExport: boolean;
      expectLogToggle: boolean;
      expectGoto: boolean;
    }> = [
      {
        label: 'markdown-reader',
        ext: 'md',
        isMd: true,
        isJson: false,
        viewMode: 'markdown',
        expectToolsPopover: false,
        expectWrapBtn: false,
        expectExport: false,
        expectLogToggle: false,
        expectGoto: false,
      },
      {
        label: 'code-source',
        ext: 'ts',
        isMd: false,
        isJson: false,
        viewMode: 'source',
        expectToolsPopover: true,
        expectWrapBtn: true,
        expectExport: false,
        expectLogToggle: true,
        expectGoto: true,
      },
      {
        label: 'log-source',
        ext: 'log',
        isMd: false,
        isJson: false,
        viewMode: 'source',
        expectToolsPopover: true,
        expectWrapBtn: true,
        expectExport: true,
        expectLogToggle: false,
        expectGoto: true,
      },
      {
        label: 'json-tree',
        ext: 'json',
        isMd: false,
        isJson: true,
        viewMode: 'json_tree',
        expectToolsPopover: false,
        expectWrapBtn: false,
        expectExport: false,
        expectLogToggle: false,
        expectGoto: false,
      },
    ];

    for (const cfg of textProfiles) {
      const info = {
        encoding: 'UTF-8',
        detected_encoding: 'UTF-8',
        supported_encodings: ['UTF-8'],
        total_lines: 10,
        indexing_complete: true,
        is_markdown: cfg.isMd,
        is_csv: false,
        file_size: 512,
      };
      const caps = resolveTextAdaptiveCapabilities({
        mimeOrExt: cfg.ext,
        title: `sample.${cfg.ext}`,
        info,
        minimap: null,
        filterSummary: null,
        selectedLevels: [],
        forceLogMode: false,
        tailEnabled: false,
        foldAllStacks: false,
        includeStackTraces: true,
        histogramOpen: false,
        hasSelectedTimeRange: false,
        hasSearchHits: false,
      });
      const wrapRef = createRef<HTMLDivElement>();
      const textRender = render(
        <I18nextProvider i18n={i18n}>
          <ShellSlotsProvider statusSlot={null}>
            <TextViewerControls
              info={info}
              wrap={false}
              viewMode={cfg.viewMode}
              mdWidthMode="standard"
              isJsonFile={cfg.isJson}
              isIgnoreFile={false}
              isConfigFile={false}
              isXmlFile={false}
              isProseEligible={false}
              bookmarksOpen={false}
              bookmarkCount={0}
              tailEnabled={false}
              toolsMenuOpen
              toolsMenuWrapRef={wrapRef}
              foldAllStacks={false}
              histogramOpen={false}
              hasSelectedTimeRange={false}
              forceLogMode={false}
              gotoOpen={false}
              exportOpen={false}
              adaptiveCaps={caps}
              totalLines={10}
              formattedLineCount="10"
              startLine={0}
              encodingGroups={[]}
              encodingModified={false}
              detectedEncoding="UTF-8"
              onToggleWrap={vi.fn()}
              onToggleMarkdown={vi.fn()}
              onMdWidthChange={vi.fn()}
              onToggleCsvTable={vi.fn()}
              onToggleJsonTree={vi.fn()}
              onToggleIgnoreRules={vi.fn()}
              onToggleConfigView={vi.fn()}
              onToggleXmlTree={vi.fn()}
              onToggleProseReader={vi.fn()}
              onToggleBookmarks={vi.fn()}
              openLogEnd={false}
              onToggleLogEnd={vi.fn()}
              onLogWindow={vi.fn()}
              onToggleTail={vi.fn()}
              onToggleToolsMenu={vi.fn()}
              onOpenGoTo={vi.fn()}
              onToggleFoldAllStacks={vi.fn()}
              onToggleHistogram={vi.fn()}
              onOpenExport={vi.fn()}
              onToggleForceLogMode={vi.fn()}
              onEncodingChange={vi.fn()}
            />
          </ShellSlotsProvider>
        </I18nextProvider>,
      );

      const textSpecific = screen.getByTestId('docbar-specific-group');
      if (textSpecific.querySelectorAll('.ov-md-tool').length > 0) {
        assertSingleSourceTooltips(textSpecific);
      }
      expect(within(textSpecific).queryByTestId('text-zoom-trigger')).not.toBeInTheDocument();
      expect(within(textSpecific).queryByTestId('text-search-toggle-btn')).not.toBeInTheDocument();
      expect(within(textSpecific).queryByTestId('code-outline-toggle-btn')).not.toBeInTheDocument();
      if (cfg.expectWrapBtn) {
        expect(within(textSpecific).getByTestId('text-wrap-toggle-btn')).toBeInTheDocument();
      } else {
        expect(within(textSpecific).queryByTestId('text-wrap-toggle-btn')).not.toBeInTheDocument();
      }
      if (cfg.expectToolsPopover) {
        const popover = within(textSpecific).getByTestId('log-tools-popover');
        expect(within(popover).queryByTestId('md-font-stepper-row')).not.toBeInTheDocument();
        expect(within(popover).queryByTestId('text-zen-btn')).not.toBeInTheDocument();
        expect(within(popover).queryByTestId('md-print-btn')).not.toBeInTheDocument();
        if (cfg.expectGoto) {
          expect(within(popover).getByTestId('goto-toggle-btn')).toBeInTheDocument();
        } else {
          expect(within(popover).queryByTestId('goto-toggle-btn')).not.toBeInTheDocument();
        }
        if (cfg.expectExport) {
          expect(within(popover).getByTestId('export-toggle-btn')).toBeInTheDocument();
        } else {
          expect(within(popover).queryByTestId('export-toggle-btn')).not.toBeInTheDocument();
        }
        if (cfg.expectLogToggle) {
          expect(within(popover).getByTestId('log-mode-toggle-btn')).toBeInTheDocument();
        } else {
          expect(within(popover).queryByTestId('log-mode-toggle-btn')).not.toBeInTheDocument();
        }
      } else {
        expect(within(textSpecific).queryByTestId('log-tools-menu-btn')).not.toBeInTheDocument();
        expect(within(textSpecific).queryByTestId('log-tools-popover')).not.toBeInTheDocument();
      }

      textRender.unmount();
    }
  });
});
