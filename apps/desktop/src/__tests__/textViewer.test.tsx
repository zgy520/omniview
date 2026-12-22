import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TextViewer } from '../components/TextViewer';
import { computeVirtualScrollMetrics } from '../components/text/utils/textViewerHelpers';
import { createLatestTaskCoalescer } from '../components/text/utils/viewportCoalescer';
import { initI18nWithManifest } from '../i18n';
import { docClient } from '../services/docClient';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse, EngineEventPayload } from '../types/engine';
import { getViewportFitController } from '../utils/viewportFitRegistry';

const baseTab: DocOpenResponse = {
  doc_id: 1,
  file_id: 'file-1',
  uri: 'file:///D:/demo.md',
  viewer_kind: 'text',
  capabilities: {
    read: true,
    search: true,
    outline: false,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'demo.md', mime_or_ext: 'md', size_bytes: 128 },
  fast_fingerprint: 'fp123',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 4,
};

describe('TextViewer component', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
  });

  it('FILE-03: Alt+Enter and document bar open generic properties, respecting IME/editable', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 1,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 128,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 1,
      indexing_complete: true,
      lines: [
        { line_number: 0, byte_offset: 0, text: 'hello', truncated: false, total_line_bytes: 5 },
      ],
    });
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    const statusSpy = vi.spyOn(docClient, 'docGetResourceStatus').mockResolvedValue({
      doc_id: 1,
      content_generation: 1,
      availability: 'available',
      read_access: 'available',
      size_bytes: 128,
      modified_at: null,
      created_at: null,
      capabilities: {
        live_stat: true,
        immutable_snapshot: false,
        bounded_sampling: true,
        object_identity: true,
        source_revision: false,
      },
      change: 'no_change_observed',
      continuity_verified: true,
    });
    vi.spyOn(docClient, 'requestCancel').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={baseTab} />
      </I18nextProvider>,
    );
    expect(await screen.findByText('hello')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Enter', altKey: true, isComposing: true });
    expect(screen.queryByTestId('doc-properties-modal')).not.toBeInTheDocument();

    const input = document.createElement('input');
    document.body.appendChild(input);
    fireEvent.keyDown(input, { key: 'Enter', altKey: true, bubbles: true });
    expect(screen.queryByTestId('doc-properties-modal')).not.toBeInTheDocument();
    input.remove();

    fireEvent.keyDown(window, { key: 'Enter', altKey: true });
    expect(await screen.findByTestId('doc-properties-modal')).toBeInTheDocument();
    await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByTestId('doc-properties-modal')).not.toBeInTheDocument(),
    );

    fireEvent.click(screen.getByTestId('docbar-properties-btn'));
    expect(await screen.findByTestId('doc-properties-modal')).toBeInTheDocument();
  });

  it('renders decoded viewport lines, switches encoding, and toggles markdown reader view', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8', 'GB18030'],
      total_lines: 2,
      indexing_complete: true,
      is_markdown: true,
      is_csv: false,
      file_size: 128,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 2,
      indexing_complete: true,
      lines: [
        { line_number: 0, byte_offset: 0, text: '# Hello OmniView', truncated: false, total_line_bytes: 16 },
        { line_number: 1, byte_offset: 17, text: 'Second line', truncated: false, total_line_bytes: 11 },
      ],
    });
    vi.spyOn(engineClient, 'textSetEncoding').mockResolvedValue({
      encoding: 'GB18030',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8', 'GB18030'],
      total_lines: 2,
      indexing_complete: true,
      is_markdown: true,
      is_csv: false,
      file_size: 128,
    });
    vi.spyOn(engineClient, 'textRenderMarkdown').mockResolvedValue('<h1>Hello OmniView</h1>');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={baseTab} />
      </I18nextProvider>,
    );

    // Markdown files open directly in Reader View by default
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Hello OmniView' }),
    ).toBeInTheDocument();
    expect(engineClient.textRenderMarkdown).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ requestId: expect.any(Number) }),
    );

    const article = screen.getByTestId('md-article');
    const fontWheel = { ctrlKey: true, cancelable: true, deltaY: -120 };
    expect(fireEvent.wheel(article, { ...fontWheel, ctrlKey: false })).toBe(true);
    expect(article.style.fontSize).toBe('14px');
    // The reader attaches its wheel listener in an effect, which may not have run yet right
    // after the article appears. An unhandled Ctrl+wheel changes nothing, so retry until handled.
    await waitFor(() => expect(fireEvent.wheel(article, fontWheel)).toBe(false));
    expect(article.style.fontSize).toBe('15px');
    expect(fireEvent.wheel(article, fontWheel)).toBe(false);
    expect(article.style.fontSize).toBe('16px');

    // Ctrl+0 resets enlarged Markdown reader font size back to 14px and prevents WebView2 zoom
    const ctrlZero = new KeyboardEvent('keydown', {
      key: '0',
      code: 'Digit0',
      ctrlKey: true,
      cancelable: true,
    });
    window.dispatchEvent(ctrlZero);
    expect(ctrlZero.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(article.style.fontSize).toBe('14px');
    });

    // Ctrl+= / Ctrl+Shift+= (+) / Ctrl+NumpadAdd increase font size; Ctrl+- / NumpadSubtract decrease it
    const ctrlEqual = new KeyboardEvent('keydown', {
      key: '=',
      code: 'Equal',
      ctrlKey: true,
      cancelable: true,
    });
    window.dispatchEvent(ctrlEqual);
    expect(ctrlEqual.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(article.style.fontSize).toBe('15px');
    });

    const ctrlShiftPlus = new KeyboardEvent('keydown', {
      key: '+',
      code: 'Equal',
      ctrlKey: true,
      shiftKey: true,
      cancelable: true,
    });
    window.dispatchEvent(ctrlShiftPlus);
    expect(ctrlShiftPlus.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(article.style.fontSize).toBe('16px');
    });

    const ctrlNumpadAdd = new KeyboardEvent('keydown', {
      key: '+',
      code: 'NumpadAdd',
      ctrlKey: true,
      cancelable: true,
    });
    window.dispatchEvent(ctrlNumpadAdd);
    expect(ctrlNumpadAdd.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(article.style.fontSize).toBe('17px');
    });

    const ctrlMinus = new KeyboardEvent('keydown', {
      key: '-',
      code: 'Minus',
      ctrlKey: true,
      cancelable: true,
    });
    window.dispatchEvent(ctrlMinus);
    expect(ctrlMinus.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(article.style.fontSize).toBe('16px');
    });

    const ctrlNumpadSub = new KeyboardEvent('keydown', {
      key: '-',
      code: 'NumpadSubtract',
      ctrlKey: true,
      cancelable: true,
    });
    window.dispatchEvent(ctrlNumpadSub);
    expect(ctrlNumpadSub.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(article.style.fontSize).toBe('15px');
    });

    // Reset back to 14px before testing shrinking below default
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: '0', code: 'Digit0', ctrlKey: true, cancelable: true }),
    );
    await waitFor(() => {
      expect(article.style.fontSize).toBe('14px');
    });

    // System shell registry handles Increase/Decrease Font and 100% (14px) reset cleanly
    // while Markdown Reader exposes no More menu at all.
    expect(screen.queryByRole('button', { name: 'More' })).not.toBeInTheDocument();
    expect(screen.getByTestId('bookmarks-toggle-btn')).toBeInTheDocument();

    const ctrl = getViewportFitController(baseTab.doc_id);
    expect(ctrl?.getZoomLabel?.()).toBe('100%');

    act(() => {
      ctrl?.zoomIn?.();
      ctrl?.zoomIn?.();
    });
    expect(article.style.fontSize).toBe('16px');
    expect(ctrl?.getZoomLabel?.()).toBe('114%');

    act(() => {
      ctrl?.zoomOut?.();
    });
    expect(article.style.fontSize).toBe('15px');
    expect(ctrl?.getZoomLabel?.()).toBe('107%');

    act(() => {
      ctrl?.resetZoom?.();
    });
    expect(article.style.fontSize).toBe('14px');
    expect(ctrl?.getZoomLabel?.()).toBe('100%');

    fireEvent.keyDown(window, { key: 'Escape' });

    // Shrink below default, then reset via Ctrl+Numpad0
    expect(fireEvent.wheel(article, { ...fontWheel, deltaY: 120 })).toBe(false);
    expect(article.style.fontSize).toBe('13px');
    const ctrlNumpadZero = new KeyboardEvent('keydown', {
      key: '0',
      code: 'Numpad0',
      ctrlKey: true,
      cancelable: true,
    });
    window.dispatchEvent(ctrlNumpadZero);
    expect(ctrlNumpadZero.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(article.style.fontSize).toBe('14px');
    });

    // Raise again before toggling to Source view to verify shared font size + Source Ctrl+0 reset
    expect(fireEvent.wheel(article, fontWheel)).toBe(false);
    expect(article.style.fontSize).toBe('15px');

    // Toggle to Source view and verify raw decoded viewport lines
    fireEvent.click(screen.getByRole('button', { name: 'Switch to source view' }));
    expect(await screen.findByText('# Hello OmniView')).toBeInTheDocument();
    expect(fireEvent.wheel(screen.getByTestId('text-virtual-scroller'), fontWheel)).toBe(true);
    expect(screen.getByText('Second line')).toBeInTheDocument();

    // Ctrl+0 inside an editable input or foreign modal must NOT hijack/reset fontSize
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchInput = await screen.findByPlaceholderText('Find in document...');
    const inputCtrlZero = new KeyboardEvent('keydown', {
      key: '0',
      code: 'Digit0',
      ctrlKey: true,
      cancelable: true,
      bubbles: true,
    });
    searchInput.dispatchEvent(inputCtrlZero);
    expect(inputCtrlZero.defaultPrevented).toBe(false);
    fireEvent.keyDown(window, { key: 'Escape' });

    const foreignModal = document.createElement('div');
    foreignModal.setAttribute('role', 'dialog');
    foreignModal.setAttribute('aria-modal', 'true');
    document.body.appendChild(foreignModal);
    const modalCtrlZero = new KeyboardEvent('keydown', {
      key: '0',
      code: 'Digit0',
      ctrlKey: true,
      cancelable: true,
    });
    window.dispatchEvent(modalCtrlZero);
    expect(modalCtrlZero.defaultPrevented).toBe(false);
    document.body.removeChild(foreignModal);

    // Ctrl+0 in Source view resets shared font size back to 14px
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: '0', code: 'Digit0', ctrlKey: true, cancelable: true }),
    );

    const select = screen.getByLabelText('Encoding');
    fireEvent.change(select, { target: { value: 'GB18030' } });
    await waitFor(() => {
      expect(engineClient.textSetEncoding).toHaveBeenCalledWith(1, 'GB18030');
    });

    const readerBtn = screen.getByRole('button', { name: 'Switch to reader view' });
    fireEvent.click(readerBtn);
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1, name: 'Hello OmniView' })).toBeInTheDocument();
    });
    const reopened = screen.getByTestId('md-article');
    expect(reopened.style.fontSize).toBe('14px');
    // Same as above: the remounted reader attaches its wheel listener in an effect.
    await waitFor(() => expect(fireEvent.wheel(reopened, fontWheel)).toBe(false));
    expect(reopened.style.fontSize).toBe('15px');
    expect(fireEvent.wheel(reopened, { ...fontWheel, deltaY: 120 })).toBe(false);
    expect(reopened.style.fontSize).toBe('14px');
  });

  it('aligns scrollTop with rendered viewport immediately when opening a restored anchor line', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'Shift_JIS',
      detected_encoding: 'Shift_JIS',
      supported_encodings: ['UTF-8', 'Shift_JIS'],
      total_lines: 200,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 13600,
    });
    const viewportSpy = vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 90,
      total_lines: 200,
      indexing_complete: true,
      lines: [
        { line_number: 90, byte_offset: 6120, text: '0091: Restored line', truncated: false, total_line_bytes: 20 },
      ],
    });
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer
          tab={{
            ...baseTab,
            doc_id: 2,
            uri: 'file:///D:/shift_jis_ja.txt',
            metadata: { title: 'shift_jis_ja.txt', mime_or_ext: 'txt', size_bytes: 13600 },
            last_anchor: { kind: 'text_byte_range', start_byte: 6120, end_byte: 6120, line_hint: 90 },
          }}
        />
      </I18nextProvider>,
    );

    expect(await screen.findByText('0091: Restored line')).toBeInTheDocument();
    expect(viewportSpy).toHaveBeenCalledWith(2, 90, expect.any(Number), 0, 8192);

    const scroller = screen.getByTestId('text-virtual-scroller');
    const contentBox = scroller.firstElementChild?.firstElementChild as HTMLElement | null;
    expect(scroller.scrollTop).toBeGreaterThan(0);
    expect(contentBox).not.toBeNull();
    expect(contentBox!.style.position).toBe('sticky');
    expect(contentBox!.style.top).toBe('0px');
  });

  it('preserves scrolled line and view position across unmount/remount tab switches', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    const tabB: DocOpenResponse = {
      ...baseTab,
      doc_id: 3,
      file_id: 'file-b',
      uri: 'file:///D:/file_b.txt',
      metadata: { title: 'file_b.txt', mime_or_ext: 'txt', size_bytes: 10400 },
      last_anchor: null,
    };

    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 200,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 10400,
    });
    const viewportSpy = vi
      .spyOn(engineClient, 'textReadViewport')
      .mockImplementation(async (_docId, startLine) => ({
        start_line: startLine,
        total_lines: 200,
        indexing_complete: true,
        lines: [
          {
            line_number: startLine,
            byte_offset: startLine * 52,
            text: `Line ${startLine + 1}`,
            truncated: false,
            total_line_bytes: 52,
          },
        ],
      }));
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <TextViewer key={3} tab={tabB} />
      </I18nextProvider>,
    );

    expect(await screen.findByText('Line 1')).toBeInTheDocument();

    const scroller1 = screen.getByTestId('text-virtual-scroller');
    scroller1.scrollTop = 2000;
    fireEvent.scroll(scroller1);

    await waitFor(() => {
      const scrolledCalls = viewportSpy.mock.calls.filter((c) => c[1] > 0);
      expect(scrolledCalls.length).toBeGreaterThan(0);
    });
    const targetScrolledLine = viewportSpy.mock.calls[viewportSpy.mock.calls.length - 1][1];
    expect(targetScrolledLine).toBeGreaterThan(0);
    expect(await screen.findByText(`Line ${targetScrolledLine + 1}`)).toBeInTheDocument();

    // Switch away to File A (unmount File B)
    unmount();
    viewportSpy.mockClear();

    // Switch back to File B (remount File B)
    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer key={3} tab={tabB} />
      </I18nextProvider>,
    );

    expect(await screen.findByText(`Line ${targetScrolledLine + 1}`)).toBeInTheDocument();
    expect(viewportSpy).toHaveBeenCalledWith(3, targetScrolledLine, expect.any(Number), 0, 8192);
    const scroller2 = screen.getByTestId('text-virtual-scroller');
    expect(scroller2.scrollTop).toBeGreaterThan(0);
  });

  it('renders initial lines immediately in sticky viewport on 1GB+ multi-million-line logs and survives background index completion without blanking', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    let emitEvent: ((evt: EngineEventPayload) => void) | undefined;

    const largeTab: DocOpenResponse = {
      ...baseTab,
      doc_id: 99,
      file_id: 'large-log-1gb',
      uri: 'file:///D:/logs/production_service_1gb.log',
      metadata: { title: 'production_service_1gb.log', mime_or_ext: 'log', size_bytes: 1153439142 },
    };

    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 2000,
      indexing_complete: false,
      is_markdown: false,
      is_csv: false,
      file_size: 1153439142,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockImplementation(async (_docId, startLine) => ({
      start_line: startLine,
      total_lines: 2000,
      indexing_complete: false,
      lines: [
        {
          line_number: startLine,
          byte_offset: startLine * 180,
          text: `2026-12-03 00:00:00.002 INFO [api-gateway] line-${startLine + 1}`,
          truncated: false,
          total_line_bytes: 64,
        },
      ],
    }));
    vi.spyOn(engineClient, 'onEngineEvent').mockImplementation(async (cb) => {
      emitEvent = cb;
      return () => {};
    });
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer key={99} tab={largeTab} />
      </I18nextProvider>,
    );

    expect(
      await screen.findByText('2026-12-03 00:00:00.002 INFO [api-gateway] line-1'),
    ).toBeInTheDocument();

    const viewportLayer = screen.getByTestId('text-viewport-layer');
    expect(viewportLayer.style.position).toBe('sticky');
    expect(viewportLayer.style.top).toBe('0px');

    const scroller = screen.getByTestId('text-virtual-scroller');
    // Scroll slightly so startLine becomes non-zero before indexing finishes
    scroller.scrollTop = 10000;
    fireEvent.scroll(scroller);

    await waitFor(() => {
      expect(emitEvent).toBeDefined();
    });

    act(() => {
      emitEvent?.({
        event: 'viewer_event',
        viewer_kind: 'text',
        topic: 'index_completed',
        request_id: null,
        doc_id: 99,
        payload: {
          total_lines: 6097048,
        },
      });
    });

    expect(await screen.findByText('6,097,048 lines')).toBeInTheDocument();
    const spacer = scroller.firstElementChild as HTMLElement;
    expect(spacer.style.height).toBe('4000000px');
    // LOG-16 regression: the in-flight viewport read dispatched by the
    // scroll above resolves with the stale pre-completion snapshot
    // (total 2000, indexing incomplete). Let it settle and assert the
    // completed total/spacer never regress.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.getByText('6,097,048 lines')).toBeInTheDocument();
    expect(spacer.style.height).toBe('4000000px');
    expect(viewportLayer.style.position).toBe('sticky');
    expect(viewportLayer.style.top).toBe('0px');
  });

  it('re-renders markdown preview when changing encoding while in markdown reader mode', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8', 'GB18030', 'Shift_JIS'],
      total_lines: 1,
      indexing_complete: true,
      is_markdown: true,
      is_csv: false,
      file_size: 64,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 1,
      indexing_complete: true,
      lines: [
        { line_number: 0, byte_offset: 0, text: '# Raw', truncated: false, total_line_bytes: 5 },
      ],
    });
    vi.spyOn(engineClient, 'textSetEncoding').mockResolvedValue({
      encoding: 'GB18030',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8', 'GB18030', 'Shift_JIS'],
      total_lines: 1,
      indexing_complete: true,
      is_markdown: true,
      is_csv: false,
      file_size: 64,
    });
    const renderMdSpy = vi
      .spyOn(engineClient, 'textRenderMarkdown')
      .mockResolvedValueOnce('<h1>Initial Heading</h1>')
      .mockResolvedValueOnce('<h1>Decoded GB18030 Heading</h1>');
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={baseTab} />
      </I18nextProvider>,
    );

    // Markdown opens directly in Reader View and re-renders when encoding changes
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Initial Heading' }),
    ).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Encoding'), { target: { value: 'GB18030' } });
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Decoded GB18030 Heading' }),
    ).toBeInTheDocument();
    expect(renderMdSpy).toHaveBeenCalledTimes(2);
  });

  it('shows subtle inline ellipsis without Prev/Next Cols banner when an extreme line exceeds cap', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 1,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 131072,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 1,
      indexing_complete: true,
      lines: [
        {
          line_number: 0,
          byte_offset: 0,
          text: '{"huge":"minified-prefix"}',
          truncated: true,
          total_line_bytes: 131072,
        },
      ],
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer
          tab={{
            ...baseTab,
            doc_id: 77,
            metadata: { title: 'minified.json', mime_or_ext: 'json', size_bytes: 131072 },
          }}
        />
      </I18nextProvider>,
    );

    expect(await screen.findByTestId('log-line-0')).toHaveTextContent(
      '{"huge":"minified-prefix"}',
    );
    expect(screen.getByTestId('line-truncated-ellipsis-0')).toHaveTextContent('…');
    expect(screen.queryByText('Prev Cols')).not.toBeInTheDocument();
    expect(screen.queryByText('Next Cols')).not.toBeInTheDocument();
  });

  it('scrolls by fixed line steps on mouse wheel even on 10M-line compressed virtual scrollbars', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 10_000_000,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 1_200_000_000,
    });
    const viewportSpy = vi
      .spyOn(engineClient, 'textReadViewport')
      .mockImplementation(async (_docId, startLine) => ({
        start_line: startLine,
        total_lines: 10_000_000,
        indexing_complete: true,
        lines: [
          {
            line_number: startLine,
            byte_offset: startLine * 80,
            text: `2026-12-04T10:00:00Z INFO row-${startLine}`,
            truncated: false,
            total_line_bytes: 36,
          },
        ],
      }));

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={{ ...baseTab, doc_id: 88, metadata: { title: 'huge.log', mime_or_ext: 'log', size_bytes: 1_200_000_000 } }} />
      </I18nextProvider>,
    );

    expect(await screen.findByText('2026-12-04T10:00:00Z INFO row-0')).toBeInTheDocument();
    viewportSpy.mockClear();

    const scroller = screen.getByTestId('text-virtual-scroller');
    // Standard Windows mouse wheel notch (deltaY=100px) moves by 3 lines, not thousands
    fireEvent.wheel(scroller, { deltaY: 100, deltaMode: 0 });
    await waitFor(() => {
      expect(viewportSpy).toHaveBeenCalledWith(88, 3, expect.any(Number), 0, 8192);
    });
    expect(await screen.findByText('2026-12-04T10:00:00Z INFO row-3')).toBeInTheDocument();

    // Rolling back 1 notch returns cleanly to line 0
    viewportSpy.mockClear();
    fireEvent.wheel(scroller, { deltaY: -100, deltaMode: 0 });
    await waitFor(() => {
      expect(viewportSpy).toHaveBeenCalledWith(88, 0, expect.any(Number), 0, 8192);
    });

    // ArrowDown / ArrowUp move by exact 1-line steps even on 10M lines
    viewportSpy.mockClear();
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    await waitFor(() => {
      expect(viewportSpy).toHaveBeenCalledWith(88, 1, expect.any(Number), 0, 8192);
    });

    viewportSpy.mockClear();
    fireEvent.keyDown(window, { key: 'ArrowUp' });
    await waitFor(() => {
      expect(viewportSpy).toHaveBeenCalledWith(88, 0, expect.any(Number), 0, 8192);
    });

    // PageDown moves by 1 viewport page (visibleRows - 2 = 25), not thousands of lines
    viewportSpy.mockClear();
    fireEvent.keyDown(window, { key: 'PageDown' });
    await waitFor(() => {
      const lastCall = viewportSpy.mock.calls[viewportSpy.mock.calls.length - 1];
      expect(lastCall[1]).toBeGreaterThan(0);
      expect(lastCall[1]).toBeLessThan(60);
    });

    // Arrow keys inside search input are never hijacked
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchInput = await screen.findByPlaceholderText('Find in document...');
    viewportSpy.mockClear();
    fireEvent.keyDown(searchInput, { key: 'ArrowDown' });
    expect(viewportSpy).not.toHaveBeenCalled();
  });

  it('never clips trailing lines of TOML/XML files across unwrap, wrap, horizontal scrollbar, and small viewports', () => {
    // 1. Typical 63-line Cargo.toml in 602px viewport (lineHeight=22px):
    // fittingRows = floor(602/22) = 27, 3-row bottom cushion keeps rendered tail (24*22=528px) well above 17px h-scrollbar
    const tomlUnwrapped = computeVirtualScrollMetrics({
      activeRowCount: 63,
      viewportHeight: 602,
      lineHeight: 22,
      wrap: false,
      overscanRows: 15,
      maxVirtualPx: 4_000_000,
    });
    expect(tomlUnwrapped.fittingRows).toBe(27);
    expect(tomlUnwrapped.needsVirtualScroll).toBe(true);
    const tailRowsRendered = 63 - tomlUnwrapped.maxStartLine;
    expect(tailRowsRendered * 22).toBeLessThanOrEqual(602 - 22);

    // 2. Small viewport / large font where < 20 lines fit (previously broken by Math.max(20, ...)):
    // 380 / 29 = 13.1 -> fittingRows = 13; 25-line XML file must scroll so all lines 14..25 are reachable!
    const smallViewport = computeVirtualScrollMetrics({
      activeRowCount: 25,
      viewportHeight: 380,
      lineHeight: 29,
      wrap: false,
      overscanRows: 15,
      maxVirtualPx: 4_000_000,
    });
    expect(smallViewport.fittingRows).toBe(13);
    expect(smallViewport.needsVirtualScroll).toBe(true);
    expect(25 - smallViewport.maxStartLine).toBeLessThanOrEqual(10);

    // 3. Wrap mode on XML/TOML with multi-line wrapped trailing rows:
    // allows scrolling down until the last 2 logical lines reach the top of the viewport
    const wrappedXml = computeVirtualScrollMetrics({
      activeRowCount: 63,
      viewportHeight: 602,
      lineHeight: 22,
      wrap: true,
      overscanRows: 15,
      maxVirtualPx: 4_000_000,
    });
    expect(wrappedXml.maxStartLine).toBe(61);

    // 4. Short file (10 lines in 27-row viewport) needs no spurious virtual scroll
    const shortFile = computeVirtualScrollMetrics({
      activeRowCount: 10,
      viewportHeight: 602,
      lineHeight: 22,
      wrap: false,
      overscanRows: 15,
      maxVirtualPx: 4_000_000,
    });
    expect(shortFile.needsVirtualScroll).toBe(false);
    expect(shortFile.maxStartLine).toBe(0);
  });

  it('keeps over-long JSONL rows inside a min-w-0 flex row so the scroller and line inspector stay in view', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    // Regression: without `min-w-0` on the flex rows wrapping the scroller, a `whitespace-pre`
    // line of ~8192 chars inflated the row's `min-width: auto` to ~57,000 px. The scroller then
    // had no horizontal overflow (no scrollbar) and the inspector drawer rendered off-screen.
    const longJsonlRow = `{"type":"response_item","payload":{"text":"${'a'.repeat(8150)}`;

    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 2,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 60_000,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 2,
      indexing_complete: true,
      lines: [
        {
          line_number: 0,
          byte_offset: 0,
          text: longJsonlRow,
          truncated: true,
          total_line_bytes: 59_000,
        },
        {
          line_number: 1,
          byte_offset: 59_001,
          text: '{"type":"event_msg"}',
          truncated: false,
          total_line_bytes: 20,
        },
      ],
    });
    const fullLineSpy = vi.spyOn(engineClient, 'textReadFullLine').mockResolvedValue({
      line_number: 0,
      byte_offset: 0,
      text: '{"type":"response_item","payload":{"role":"assistant"}}',
      truncated: false,
      total_line_bytes: 59_000,
    });
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer
          tab={{
            ...baseTab,
            doc_id: 7,
            uri: 'file:///D:/sessions/rollout.jsonl',
            metadata: { title: 'rollout.jsonl', mime_or_ext: 'jsonl', size_bytes: 60_000 },
          }}
        />
      </I18nextProvider>,
    );

    await screen.findByTestId('log-line-0');

    // 1. Both flex rows between the column layout and the scroller opt out of `min-width: auto`
    const mainRow = screen.getByTestId('text-main-row');
    const sourceRow = screen.getByTestId('text-source-row');
    expect(sourceRow.parentElement).toBe(mainRow);
    for (const row of [mainRow, sourceRow]) {
      expect(row).toHaveClass('flex', 'flex-1', 'min-w-0', 'overflow-hidden');
    }
    const scroller = screen.getByTestId('text-virtual-scroller');
    expect(scroller.parentElement).toBe(sourceRow);
    expect(scroller).toHaveClass('flex-1', 'overflow-auto');

    // 2. "Inspect line" from the context menu mounts the drawer as a sibling of the scroller
    fireEvent.contextMenu(screen.getByTestId('log-line-0'), { clientX: 40, clientY: 40 });
    fireEvent.click(await screen.findByTestId('ctx-inspect-line'));
    await waitFor(() => {
      expect(fullLineSpy).toHaveBeenCalledWith(7, 0);
    });
    const inspector = await screen.findByTestId('log-inspector-drawer');
    expect(inspector.parentElement).toBe(sourceRow);
    expect(inspector).toHaveClass('shrink-0');
    expect(within(inspector).getByTestId('inspector-format-badge')).toHaveTextContent('JSON');
    expect(within(inspector).getByText('payload.role')).toBeInTheDocument();
    expect(within(inspector).getByText('assistant')).toBeInTheDocument();
  });

  it('loads additional columns inline in main viewport when clicking load-more on a truncated line', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const prefix = 'PREFIX_PART_';

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 1,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 20000,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 1,
      indexing_complete: true,
      lines: [
        {
          line_number: 0,
          byte_offset: 0,
          text: prefix,
          truncated: true,
          total_line_bytes: 20000,
        },
      ],
    });
    const readLinesSpy = vi.spyOn(engineClient, 'textReadLines').mockResolvedValue([
      {
        line_number: 0,
        byte_offset: 0,
        text: 'TAIL_CHUNK_REACHED',
        truncated: false,
        total_line_bytes: 20000,
      },
    ]);

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer
          tab={{
            ...baseTab,
            doc_id: 79,
            metadata: { title: 'wide.log', mime_or_ext: 'log', size_bytes: 20000 },
          }}
        />
      </I18nextProvider>,
    );

    const loadMoreBtn = await screen.findByTestId('line-load-more-0');
    fireEvent.click(loadMoreBtn);

    await waitFor(() => {
      expect(readLinesSpy).toHaveBeenCalledWith(79, [0], Array.from(prefix).length, 8192);
    });
    expect(await screen.findByTestId('log-line-0')).toHaveTextContent(
      'PREFIX_PART_TAIL_CHUNK_REACHED',
    );
    expect(screen.queryByTestId('line-load-more-0')).not.toBeInTheDocument();
  });

  it('S4: createLatestTaskCoalescer enforces single-flight latest-wins and supports cancel', async () => {
    const seqRef = { current: 0 };
    const coalescer = createLatestTaskCoalescer(seqRef);
    let activeCount = 0;
    let maxConcurrent = 0;
    const ranIds: number[] = [];
    const staleMismatches: number[] = [];
    let releaseFirst!: () => void;

    const p1 = coalescer.schedule(async (seq) => {
      activeCount += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      ranIds.push(1);
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      if (seq !== seqRef.current) staleMismatches.push(1);
      activeCount -= 1;
    });

    const pOthers: Promise<void>[] = [];
    for (let i = 2; i <= 20; i += 1) {
      pOthers.push(
        coalescer.schedule(async (seq) => {
          activeCount += 1;
          maxConcurrent = Math.max(maxConcurrent, activeCount);
          ranIds.push(i);
          expect(seq).toBe(seqRef.current);
          activeCount -= 1;
        }),
      );
    }

    expect(coalescer.isInFlight()).toBe(true);
    expect(ranIds).toEqual([1]);

    releaseFirst();
    await Promise.all([p1, ...pOthers]);

    expect(maxConcurrent).toBe(1);
    expect(ranIds).toEqual([1, 20]);
    expect(staleMismatches).toEqual([1]);
    expect(coalescer.isInFlight()).toBe(false);

    // Stuck task + cancel unblocks future generation immediately
    let stuckResolved = false;
    const stuck = coalescer.schedule(
      () =>
        new Promise<void>(() => {
          // Intentionally never settles
        }),
    );
    expect(coalescer.isInFlight()).toBe(true);
    coalescer.cancel();
    expect(coalescer.isInFlight()).toBe(false);
    await stuck;
    expect(stuckResolved).toBe(false);

    await coalescer.schedule(async (seq) => {
      expect(seq).toBe(seqRef.current);
      stuckResolved = true;
    });
    expect(stuckResolved).toBe(true);
  });

  it('S4: coalesces 20 rapid wheel events, reverse scroll, and jump-while-scrolling into single-flight IPC', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const TOTAL_LINES = 1_000_000;

    const makeViewportResp = (startLine: number, count: number) => ({
      start_line: startLine,
      total_lines: TOTAL_LINES,
      indexing_complete: true,
      lines: Array.from({ length: Math.min(count, TOTAL_LINES - startLine) }, (_, idx) => {
        const ln = startLine + idx;
        return {
          line_number: ln,
          byte_offset: ln * 24,
          text: `INFO line-${ln}`,
          truncated: false,
          total_line_bytes: 16,
        };
      }),
    });

    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: TOTAL_LINES,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: TOTAL_LINES * 24,
    });
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    const pendingQueue: Array<{
      startLine: number;
      resolve: (resp: ReturnType<typeof makeViewportResp>) => void;
    }> = [];
    let isInitialLoad = true;
    const readViewportSpy = vi
      .spyOn(engineClient, 'textReadViewport')
      .mockImplementation((_docId, startLine, rowCount) => {
        if (isInitialLoad && startLine === 0) {
          isInitialLoad = false;
          return Promise.resolve(makeViewportResp(0, rowCount));
        }
        return new Promise((resolve) => {
          pendingQueue.push({
            startLine,
            resolve: (r) => resolve(r),
          });
        });
      });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer
          tab={{
            ...baseTab,
            doc_id: 80,
            uri: 'file:///D:/huge.log',
            metadata: { title: 'huge.log', mime_or_ext: 'log', size_bytes: TOTAL_LINES * 24 },
          }}
        />
      </I18nextProvider>,
    );

    expect(await screen.findByTestId('log-line-0')).toHaveTextContent('INFO line-0');
    const scroller = screen.getByTestId('text-virtual-scroller');
    readViewportSpy.mockClear();

    // LOG-10/16 semantics: 20 rapid wheel events (3 lines each -> target
    // line 60). Steps inside the seeded window (lines 0..59, fetch height
    // 42) slice locally with zero IPC; the first request is the single
    // coalesced window fetch at the cache edge (line 21), and later steps
    // coalesce into one latest-wins follow-up instead of 20 requests.
    for (let i = 0; i < 20; i += 1) {
      fireEvent.wheel(scroller, { deltaY: 3, deltaMode: 1 });
    }
    await waitFor(() => expect(readViewportSpy).toHaveBeenCalledTimes(1));
    expect(pendingQueue).toHaveLength(1);
    expect(pendingQueue[0].startLine).toBe(21);

    // Resolve first scroll IPC -> exactly 1 follow-up IPC for latest target line 60
    const first = pendingQueue.shift()!;
    await act(async () => {
      first.resolve(makeViewportResp(first.startLine, 60));
    });
    await waitFor(() => expect(readViewportSpy).toHaveBeenCalledTimes(2));
    expect(pendingQueue).toHaveLength(1);
    expect(pendingQueue[0].startLine).toBe(60);

    const second = pendingQueue.shift()!;
    await act(async () => {
      second.resolve(makeViewportResp(second.startLine, 60));
    });
    expect(await screen.findByTestId('log-line-60')).toHaveTextContent('INFO line-60');

    // Reverse scroll inside the cached window (60..119): 3 down (+9 -> 69)
    // then 2 up (-6 -> 63) is served locally with zero IPC.
    readViewportSpy.mockClear();
    for (let i = 0; i < 3; i += 1) {
      fireEvent.wheel(scroller, { deltaY: 3, deltaMode: 1 });
    }
    for (let i = 0; i < 2; i += 1) {
      fireEvent.wheel(scroller, { deltaY: -3, deltaMode: 1 });
    }
    expect(await screen.findByTestId('log-line-63')).toHaveTextContent('INFO line-63');
    expect(readViewportSpy).not.toHaveBeenCalled();
    expect(pendingQueue).toHaveLength(0);

    // Jump while scrolling: wheel past the cache edge so a coalesced read
    // is in flight, then Ctrl+G jump to line 500001 (0-based 500000). The
    // jump replaces the pending scroll target (latest wins).
    readViewportSpy.mockClear();
    for (let i = 0; i < 10; i += 1) {
      fireEvent.wheel(scroller, { deltaY: 3, deltaMode: 1 });
    }
    await waitFor(() => expect(readViewportSpy).toHaveBeenCalledTimes(1));
    expect(pendingQueue).toHaveLength(1);
    expect(pendingQueue[0].startLine).toBe(81);
    fireEvent.keyDown(window, { key: 'g', ctrlKey: true });
    const gotoInput = await screen.findByTestId('goto-input');
    fireEvent.change(gotoInput, { target: { value: '500001' } });
    fireEvent.click(screen.getByTestId('goto-submit-btn'));

    const jumpFirst = pendingQueue.shift()!;
    await act(async () => {
      jumpFirst.resolve(makeViewportResp(jumpFirst.startLine, 60));
    });
    await waitFor(() => expect(pendingQueue.some((p) => p.startLine === 500000)).toBe(true));
    const jumpFinal = pendingQueue.shift()!;
    await act(async () => {
      jumpFinal.resolve(makeViewportResp(jumpFinal.startLine, 60));
    });
    expect(await screen.findByTestId('log-line-500000')).toHaveTextContent('INFO line-500000');
  });

  it('S4: unmounting before onEngineEvent resolves calls unlisten immediately with zero leaked listeners', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'textGetInfo').mockReturnValue(new Promise(() => {}));
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    let activeListeners = 0;
    const unlistenSpies: Array<ReturnType<typeof vi.fn>> = [];
    const pendingListeners: Array<(fn: () => void) => void> = [];

    vi.spyOn(engineClient, 'onEngineEvent').mockImplementation(
      () =>
        new Promise<() => void>((resolve) => {
          pendingListeners.push(resolve);
        }),
    );

    for (let i = 0; i < 5; i += 1) {
      const { unmount } = render(
        <I18nextProvider i18n={i18n}>
          <TextViewer
            tab={{
              ...baseTab,
              doc_id: 90 + i,
              uri: `file:///D:/leak-${i}.log`,
              metadata: { title: `leak-${i}.log`, mime_or_ext: 'log', size_bytes: 128 },
            }}
          />
        </I18nextProvider>,
      );
      unmount();
    }

    expect(pendingListeners).toHaveLength(5);
    await act(async () => {
      for (const resolve of pendingListeners) {
        activeListeners += 1;
        const unlisten = vi.fn(() => {
          activeListeners -= 1;
        });
        unlistenSpies.push(unlisten);
        resolve(unlisten);
      }
    });

    for (const spy of unlistenSpies) {
      expect(spy).toHaveBeenCalledTimes(1);
    }
    expect(activeListeners).toBe(0);
  });

  it('R1-D: handles Alt+Z (wrap), Alt+T (tail at 250ms), and Alt+H (time histogram) shortcuts in log view', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 3,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 256,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 3,
      indexing_complete: true,
      lines: [
        { line_number: 0, byte_offset: 0, text: '2026-12-14 10:00:00 INFO boot', truncated: false, total_line_bytes: 29 },
        { line_number: 1, byte_offset: 30, text: '2026-12-14 10:00:01 WARN retry', truncated: false, total_line_bytes: 30 },
        { line_number: 2, byte_offset: 61, text: '2026-12-14 10:00:02 ERROR failed', truncated: false, total_line_bytes: 32 },
      ],
    });
    const tailPollSpy = vi.spyOn(engineClient, 'textPollTail').mockResolvedValue({
      kind: 'unchanged',
      added_lines: 0,
      total_lines: 3,
      file_size: 256,
      indexing_complete: true,
      filtered_total_lines: null,
    });
    const histSpy = vi.spyOn(engineClient, 'textGetTimeHistogram').mockResolvedValue({
      has_timestamps: true,
      min_ms: 1700000000000,
      max_ms: 1700000002000,
      sampled: false,
      total_matched: 3,
      total_errors: 1,
      total_warns: 1,
      filtered: false,
      peak_error_bucket_idx: 1,
      peak_total_bucket_idx: 0,
      largest_gap_start_idx: null,
      largest_gap_end_idx: null,
      buckets: [
        {
          start_ms: 1700000000000,
          end_ms: 1700000001000,
          label: '10:00:00',
          start_line: 0,
          total_count: 2,
          error_count: 0,
          warn_count: 1,
        },
        {
          start_ms: 1700000001000,
          end_ms: 1700000002000,
          label: '10:00:01',
          start_line: 2,
          total_count: 1,
          error_count: 1,
          warn_count: 0,
        },
      ],
    });
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer
          tab={{
            ...baseTab,
            doc_id: 99,
            uri: 'file:///D:/logs/service.log',
            metadata: { title: 'service.log', mime_or_ext: 'log', size_bytes: 256 },
          }}
        />
      </I18nextProvider>,
    );

    await screen.findByText(/2026-12-14 10:00:00 INFO boot/);

    // Alt+Z toggles word wrap
    const wrapBtn = screen.getByTestId('text-wrap-toggle-btn');
    expect(wrapBtn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.keyDown(window, { key: 'z', altKey: true });
    expect(wrapBtn).toHaveAttribute('aria-pressed', 'true');

    // Alt+H opens time histogram
    fireEvent.keyDown(window, { key: 'h', altKey: true });
    await waitFor(() => {
      expect(histSpy).toHaveBeenCalled();
    });

    // Alt+T enables tail follow and polls within ~250ms
    fireEvent.keyDown(window, { key: 't', altKey: true });
    expect(screen.getByTestId('tail-toggle-btn')).toHaveClass('ov-btn-ghost-active');
    await waitFor(
      () => {
        expect(tailPollSpy).toHaveBeenCalledWith(99);
      },
      { timeout: 600 },
    );
  });

  it('TXT-06: closing while initial text info is pending swallows the late unknown_doc_id rejection', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    let rejectInfo!: (reason?: unknown) => void;
    const infoSpy = vi.spyOn(engineClient, 'textGetInfo').mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectInfo = reject;
      }),
    );
    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(docClient, 'requestCancel').mockResolvedValue();
    const closedTab: DocOpenResponse = {
      ...baseTab,
      doc_id: 77,
      uri: 'file:///D:/closed-during-init.txt',
      metadata: { title: 'closed-during-init.txt', mime_or_ext: 'txt', size_bytes: 128 },
    };
    const view = render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={closedTab} />
      </I18nextProvider>,
    );
    await waitFor(() => expect(infoSpy).toHaveBeenCalledWith(77));
    view.unmount();
    rejectInfo({
      code: 'INTERNAL_ERROR',
      params: { detail: 'unknown doc_id 77' },
      recoverable: false,
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  });
});
