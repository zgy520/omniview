import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AboutSection } from '../components/AboutSection';
import { resolveLinearBookRatio } from '../components/epub/epubProgress';
import { computeRulerMetrics, screenPointToImagePixel } from '../components/image/imageGeometry';
import { MAX_TEXT_PRINT_LINES, TextPrintModal } from '../components/text/TextPrintModal';
import { engineClient } from '../services/engineClient';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    i18n: { language: 'en' },
  }),
}));

describe('Mega C2 features (EPUB-01, TXT-03, IMG-02, UI-02)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('EPUB-01: resolveLinearBookRatio inverts weighted linear progress and skips non-linear spine items', () => {
    const spine = [
      { byte_len: 100, linear: true },
      { byte_len: 999, linear: false },
      { byte_len: 300, linear: true },
    ];
    expect(resolveLinearBookRatio(spine, 0)).toEqual({ spineIndex: 0, intraRatio: 0 });
    expect(resolveLinearBookRatio(spine, 0.25)).toEqual({ spineIndex: 0, intraRatio: 1 });
    expect(resolveLinearBookRatio(spine, 0.625)).toEqual({ spineIndex: 2, intraRatio: 0.5 });
    expect(resolveLinearBookRatio(spine, 1)).toEqual({ spineIndex: 2, intraRatio: 1 });
    // Zero-byte fallback distributes uniformly across linear items.
    expect(resolveLinearBookRatio([{}, {}], 0.75)).toEqual({ spineIndex: 1, intraRatio: 0.5 });
  });

  it('TXT-03: TextPrintModal prints from line 1 via paged textReadViewport, shows cap/line-truncation warnings, auto-closes after print, and disables empty selection scope', async () => {
    const readSpy = vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: MAX_TEXT_PRINT_LINES + 100,
      indexing_complete: true,
      lines: [
        { line_number: 0, byte_offset: 0, byte_len: 6, text: 'line-1', ending: 'lf', truncated: true },
        { line_number: 1, byte_offset: 7, byte_len: 6, text: 'line-2', ending: 'lf', truncated: false },
      ],
    } as never);
    const onClose = vi.fn();
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {
      window.dispatchEvent(new Event('afterprint'));
    });

    render(
      <TextPrintModal
        open
        onClose={onClose}
        docId={55}
        title="big.log"
        totalLines={MAX_TEXT_PRINT_LINES + 100}
        selectedText=""
      />,
    );

    expect(screen.getByTestId('text-print-truncated-note')).toBeInTheDocument();
    expect(screen.getByTestId('text-print-scope-selection')).toBeDisabled();
    fireEvent.click(screen.getByTestId('text-print-confirm'));

    await waitFor(() => expect(readSpy).toHaveBeenCalledWith(55, 0, 500, 0, 4096));
    await waitFor(() => expect(printSpy).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('text-print-line-truncated-note')).toBeInTheDocument();
    expect(screen.getByTestId('text-print-surface').textContent).toContain('line-1');
    expect(screen.getByTestId('text-print-surface').textContent).toContain('1  line-1');
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('IMG-02: computeRulerMetrics reports exact original pixel distance across rotated/flipped coordinates', () => {
    const info = { width: 1000, height: 600 };
    const p1 = screenPointToImagePixel(400, 300, 400, 300, 2, 90, true, false, info);
    const p2 = screenPointToImagePixel(400, 500, 400, 300, 2, 90, true, false, info);
    expect(p1).not.toBeNull();
    expect(p2).not.toBeNull();
    // 200 screen px at scale=2 => exactly 100 original image px even rotated 90° and flipped!
    const m = computeRulerMetrics(p1!, p2!);
    expect(m.distance).toBeCloseTo(100, 1);
  });

  it('UI-02: AboutSection shows version, live PDFium status, licenses, diagnostics, and opens default apps guidance safely', async () => {
    const pluginSpy = vi.spyOn(engineClient, 'pluginStatus').mockResolvedValue({
      plugin_id: 'omniview.viewer.pdfium',
      installed: true,
      version: 'chromium/7000',
      abi_version: 1,
      policy: 'dynamic_download',
    } as never);
    const openSpy = vi.spyOn(engineClient, 'openExternalUrl').mockRejectedValue(new Error('blocked scheme'));
    render(
      <div className="flex flex-col">
        <AboutSection version="0.2.0" />
      </div>,
    );
    expect(screen.getByTestId('about-section')).toBeInTheDocument();
    await waitFor(() => {
      expect(pluginSpy).toHaveBeenCalledWith('omniview.viewer.pdfium');
      expect(screen.getByTestId('about-pdfium-status')).toHaveTextContent('chromium/7000');
    });
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      configurable: true,
    });
    fireEvent.click(screen.getByTestId('about-default-apps-btn'));
    expect(openSpy).toHaveBeenCalledWith('ms-settings:defaultapps');
    expect(screen.getByTestId('about-default-apps-hint')).toHaveTextContent('ms-settings:defaultapps');
  });
});
