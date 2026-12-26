import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { detectUiLogLevel } from '../components/text/utils/logHighlight';
import { parseStructuredLogLine, buildFieldFilterToken } from '../components/text/utils/logStructured';
import { TextViewer } from '../components/TextViewer';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';

const p1LogTab: DocOpenResponse = {
  doc_id: 401,
  file_id: 'log-p1',
  uri: 'file:///D:/logs/trace.log',
  viewer_kind: 'text',
  capabilities: {
    read: true,
    search: true,
    outline: false,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'trace.log', mime_or_ext: 'log', size_bytes: 4096 },
  fast_fingerprint: 'fp-p1',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 2,
};

describe('Slice P1: Multi-highlight, JSON/logfmt inspector, Ctrl+G jump, stack folding, and minimap', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
  });

  it('adds multi-keyword color highlight slots and triggers selection context-menu quick filter', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 2,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 256,
    });
    const viewportSpy = vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 2,
      indexing_complete: true,
      lines: [
        {
          line_number: 0,
          byte_offset: 0,
          text: '2026-12-04T10:00:00Z ERROR timeout trace=t-999 order=ord-7',
          truncated: false,
          total_line_bytes: 58,
        },
        {
          line_number: 1,
          byte_offset: 60,
          text: '2026-12-04T10:00:01Z INFO ok order=ord-8',
          truncated: false,
          total_line_bytes: 40,
        },
      ],
    });
    const findNextSpy = vi
      .spyOn(engineClient, 'textFindNext')
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(0);
    const filterApplySpy = vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true,
      matched_lines: 1,
      scanned_lines: 2,
      level_counts: { error: 1, warn: 0, info: 1, debug: 0, other: 0 },
      truncated: false,
      attached_stack_lines: 0, scanning: false,
    });
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0,
      total_matched: 1,
      total_lines: 2,
      lines: [
        {
          line_number: 0,
          byte_offset: 0,
          text: '2026-12-04T10:00:00Z ERROR timeout trace=t-999 order=ord-7',
          truncated: false,
          total_line_bytes: 58,
        },
      ],
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={p1LogTab} />
      </I18nextProvider>,
    );

    const lineRow = await screen.findByTestId('log-line-0');
    expect(lineRow).toBeInTheDocument();
    // Standalone menu bar button removed until user triggers highlight via selection/inspector
    expect(screen.queryByTestId('highlights-toggle-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('highlight-rules-bar')).not.toBeInTheDocument();

    // Right-click selected text to add first highlight rule (bar appears automatically)
    vi.spyOn(window, 'getSelection').mockReturnValue({
      toString: () => 't-999',
    } as Selection);
    fireEvent.contextMenu(lineRow, { clientX: 100, clientY: 100 });
    const hlCtxMenu = await screen.findByTestId('log-context-menu');
    fireEvent.click(within(hlCtxMenu).getByTestId('ctx-highlight-selection'));

    // Add second highlight rule via inline input inside the revealed bar
    const hlInput = await screen.findByTestId('highlight-add-input');
    fireEvent.change(hlInput, { target: { value: 'ord-7' } });
    fireEvent.click(screen.getByTestId('highlight-add-btn'));

    expect(screen.getByTestId('highlight-chip-0')).toHaveTextContent('t-999');
    expect(screen.getByTestId('highlight-chip-1')).toHaveTextContent('ord-7');
    expect(lineRow.querySelector('[data-highlight-slot="0"]')).toHaveTextContent('t-999');
    expect(lineRow.querySelector('[data-highlight-slot="1"]')).toHaveTextContent('ord-7');

    // Click chip keyword to jump to next/prev match across entire file
    viewportSpy.mockClear();
    fireEvent.click(screen.getByTestId('highlight-next-0'));
    await waitFor(() => {
      expect(findNextSpy).toHaveBeenCalledWith(
        p1LogTab.doc_id,
        't-999',
        0,
        false,
        false,
        expect.any(Number),
      );
      expect(screen.getByTestId('log-line-1')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('highlight-prev-0'));
    await waitFor(() => {
      expect(findNextSpy).toHaveBeenCalledWith(
        p1LogTab.doc_id,
        't-999',
        1,
        true,
        false,
        expect.any(Number),
      );
    });
    const firstReqId = findNextSpy.mock.calls.at(-2)?.[5] as number;
    const secondReqId = findNextSpy.mock.calls.at(-1)?.[5] as number;
    expect(secondReqId).toBeGreaterThan(firstReqId);

    // Click "Filter all highlighted" to OR-filter all active highlights via multi-include chips
    fireEvent.click(screen.getByTestId('highlight-filter-all-btn'));
    await waitFor(() => {
      expect(filterApplySpy).toHaveBeenCalledWith(
        p1LogTab.doc_id,
        {
          include: '',
          exclude: '',
          include_terms: ['t-999', 'ord-7'],
          include_mode: 'any',
          case_sensitive: false,
          use_regex: false,
          levels: [],
        },
        expect.any(Number),
      );
    });

    // Right-click selected text appends quick include chip without overwriting prior chips
    vi.spyOn(window, 'getSelection').mockReturnValue({
      toString: () => 'timeout',
    } as Selection);

    // Filter switch remounts rows; right-click the visible row.
    fireEvent.contextMenu(screen.getByTestId('log-line-0'), { clientX: 120, clientY: 120 });
    const ctxMenu = await screen.findByTestId('log-context-menu');
    fireEvent.click(await screen.findByTestId('ctx-filter'));
    fireEvent.click(within(ctxMenu).getByTestId('ctx-filter-include'));

    await waitFor(() => {
      expect(filterApplySpy).toHaveBeenLastCalledWith(
        p1LogTab.doc_id,
        {
          include: '',
          exclude: '',
          include_terms: ['t-999', 'ord-7', 'timeout'],
          include_mode: 'any',
          case_sensitive: false,
          use_regex: false,
          levels: [],
        },
        expect.any(Number),
      );
    });
    fireEvent.click(screen.getByTestId('search-regex-toggle'));
    vi.spyOn(window, 'getSelection').mockReturnValue({ toString: () => 'a.b[0]' } as Selection);
    fireEvent.contextMenu(screen.getByTestId('log-line-0'), { clientX: 120, clientY: 120 });
    fireEvent.click(await screen.findByTestId('ctx-filter'));
    fireEvent.click(await screen.findByTestId('ctx-filter-exclude'));
    await waitFor(() => expect(filterApplySpy).toHaveBeenLastCalledWith(
      p1LogTab.doc_id,
      expect.objectContaining({
        use_regex: true, exclude_terms: ['a\\.b\\[0\\]'],
        include_terms: ['t-999', 'ord-7', 'timeout'],
      }),
      expect.any(Number),
    ));
  });

  it('respects explicit levels and preserves nested field keys and escaped values', () => {
    expect(detectUiLogLevel('{"msg":"no error","level":"INFO"}')).toBe('info');
    expect(detectUiLogLevel('trace=req severity=ERROR')).toBe('error');
    const { fields } = parseStructuredLogLine('{"a.b":{"traceId": "a\\"b"}}');
    expect(buildFieldFilterToken('json', fields[0])).toBe('"a.b":{"traceId":"a\\"b"}');
  });

  it('inspects JSON Lines and logfmt entries in drawer and filters by clicked field', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 2,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 512,
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 2,
      indexing_complete: true,
      lines: [
        {
          line_number: 0,
          byte_offset: 0,
          text: '{"level":"error","trace_id":"req-88","status":502,"msg":"upstream fail"}',
          truncated: false,
          total_line_bytes: 72,
        },
        {
          line_number: 1,
          byte_offset: 73,
          text: 'level=info service=billing status=200 msg="settled"',
          truncated: false,
          total_line_bytes: 51,
        },
      ],
    });
    const filterApplySpy = vi.spyOn(engineClient, 'textFilterApply').mockResolvedValue({
      active: true,
      matched_lines: 1,
      scanned_lines: 2,
      level_counts: { error: 1, warn: 0, info: 1, debug: 0, other: 0 },
      truncated: false,
      attached_stack_lines: 0, scanning: false,
    });
    vi.spyOn(engineClient, 'textReadFilteredViewport').mockResolvedValue({
      start_index: 0,
      total_matched: 1,
      total_lines: 2,
      lines: [
        {
          line_number: 0,
          byte_offset: 0,
          text: '{"level":"error","trace_id":"req-88","status":502,"msg":"upstream fail"}',
          truncated: false,
          total_line_bytes: 72,
        },
      ],
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={p1LogTab} />
      </I18nextProvider>,
    );

    const jsonLine = await screen.findByTestId('log-line-0');
    fireEvent.doubleClick(jsonLine);
    expect(screen.queryByTestId('log-inspector-drawer')).not.toBeInTheDocument();
    fireEvent.contextMenu(jsonLine);
    fireEvent.click(await screen.findByTestId('ctx-inspect-line'));

    const drawer = await screen.findByTestId('log-inspector-drawer');
    expect(within(drawer).getByTestId('inspector-format-badge')).toHaveTextContent('JSON');
    expect(within(drawer).getByText('req-88')).toBeInTheDocument();

    fireEvent.click(within(drawer).getByTestId('inspector-include-trace_id'));
    await waitFor(() => {
      expect(filterApplySpy).toHaveBeenCalledWith(
        p1LogTab.doc_id,
        expect.objectContaining({ include: '', include_terms: ['"trace_id":"req-88"'], field_terms: ['"trace_id":"req-88"'] }),
        expect.any(Number),
      );
    });

    // Switch back to source and inspect logfmt line
    fireEvent.click(screen.getByTestId('search-mode-find'));
    const logfmtLine = await screen.findByTestId('log-line-1');
    fireEvent.click(logfmtLine);
    expect(within(await screen.findByTestId('log-inspector-drawer')).getByTestId('inspector-format-badge')).toHaveTextContent('logfmt');
    expect(within(screen.getByTestId('log-inspector-drawer')).getByText('billing')).toBeInTheDocument();
  });

  it('supports Ctrl+G jump by line/percentage/timestamp, minimap click, and stack trace folding', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      supported_encodings: ['UTF-8'],
      total_lines: 200,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      file_size: 16384,
    });
    const viewportSpy = vi
      .spyOn(engineClient, 'textReadViewport')
      .mockImplementation(async (_doc, start, count) => ({
        start_line: start,
        total_lines: 200,
        indexing_complete: true,
        lines: Array.from(
          { length: Math.min(count, Math.max(0, 200 - start)) },
          (_, i) => {
            const n = start + i;
            const text =
              n === 0
                ? '2026-12-04T10:00:00Z ERROR NullPointerException'
                : n === 1
                  ? '    at com.app.Worker.run(Worker.java:42)'
                  : n === 2
                    ? '    Caused by: java.io.IOException: reset'
                    : `2026-12-04T10:01:00Z INFO steady ${n}`;
            return {
              line_number: n,
              byte_offset: n * 48,
              text,
              truncated: false,
              total_line_bytes: text.length + 1,
            };
          },
        ),
      }));
    vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
      total_lines: 200,
      sampled: false,
      level_counts: { error: 1, warn: 1, info: 198, debug: 0, other: 0 },
      has_timestamps: true, has_stack_traces: false,
      buckets: Array.from({ length: 16 }, (_, idx) => ({
        start_line: idx * 12,
        error_count: idx === 0 ? 1 : 0,
        warn_count: idx === 4 ? 1 : 0,
        match_count: 0,
      })),
    });
    const tsJumpSpy = vi.spyOn(engineClient, 'textJumpTimestamp').mockResolvedValue({
      found: true,
      line_number: 140,
      matched_timestamp: '2026-12-04T10:30:00Z',
      exact: true,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={p1LogTab} />
      </I18nextProvider>,
    );

    expect(await screen.findByText(/NullPointerException/)).toBeInTheDocument();
    expect(screen.getByText(/Worker\.run/)).toBeInTheDocument();

    // Collapse stack trace frames (lines 1 and 2 folded under line 0)
    fireEvent.click(screen.getByTestId('stack-fold-toggle-0'));
    expect(screen.queryByText(/Worker\.run/)).not.toBeInTheDocument();
    expect(screen.getByTestId('stack-folded-badge-0')).toHaveTextContent('+2 stack lines hidden');

    // Double-clicking the folded head row expands the stack trace without opening the inspector drawer
    fireEvent.doubleClick(screen.getByTestId('log-line-0'));
    expect(screen.getByText(/Worker\.run/)).toBeInTheDocument();
    expect(screen.queryByTestId('log-inspector-drawer')).not.toBeInTheDocument();

    // Collapse again and expand by clicking the folded stack badge directly
    fireEvent.click(screen.getByTestId('stack-fold-toggle-0'));
    expect(screen.queryByText(/Worker\.run/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('stack-folded-badge-0'));
    expect(screen.getByText(/Worker\.run/)).toBeInTheDocument();

    // Open GoTo dialog via Ctrl+G and jump by timestamp
    fireEvent.keyDown(window, { key: 'g', ctrlKey: true });
    const gotoInput = await screen.findByTestId('goto-input');
    fireEvent.change(gotoInput, { target: { value: '10:30:00' } });
    fireEvent.click(screen.getByTestId('goto-submit-btn'));

    await waitFor(() => {
      expect(tsJumpSpy).toHaveBeenCalledWith(p1LogTab.doc_id, '10:30:00');
      expect(screen.getByTestId('log-line-140')).toBeInTheDocument();
    });

    // Open GoTo dialog again and jump by percentage (50% -> line 100 rounded of 199)
    viewportSpy.mockClear();
    fireEvent.keyDown(window, { key: 'g', ctrlKey: true });
    const gotoInput2 = await screen.findByTestId('goto-input');
    fireEvent.change(gotoInput2, { target: { value: '50%' } });
    fireEvent.click(screen.getByTestId('goto-submit-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('log-line-100')).toBeInTheDocument();
    });

    // Click minimap ruler near bottom
    viewportSpy.mockClear();
    const ruler = screen.getByTestId('log-minimap-ruler');
    vi.spyOn(ruler, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      height: 200,
      left: 0,
      right: 14,
      bottom: 200,
      width: 14,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    fireEvent.click(ruler, { clientY: 180 });
    await waitFor(() => {
      expect(screen.getByTestId('log-line-179')).toBeInTheDocument();
    });
  });

  it('keeps highlight jump target intact across quantized scroll echoes and unfolds hidden stack lines', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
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
      .mockImplementation(async (_docId, startLine) => {
        if (startLine === 0) {
          return {
            start_line: 0,
            total_lines: 10_000_000,
            indexing_complete: true,
            lines: [
              {
                line_number: 0,
                byte_offset: 0,
                text: '2026-12-04T10:00:00Z ERROR initial token=seed',
                truncated: false,
                total_line_bytes: 45,
              },
            ],
          };
        }
        return {
          start_line: startLine,
          total_lines: 10_000_000,
          indexing_complete: true,
          lines: [
            {
              line_number: 4_321_000,
              byte_offset: 400_000_000,
              text: '2026-12-04T10:15:00Z ERROR outer exception',
              truncated: false,
              total_line_bytes: 42,
            },
            {
              line_number: 4_321_001,
              byte_offset: 400_000_043,
              text: '    at service.Handler.call(Handler.java:88) token=seed',
              truncated: false,
              total_line_bytes: 55,
            },
          ],
        };
      });

    vi.spyOn(engineClient, 'textFindNext').mockResolvedValue(4_321_001);

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={p1LogTab} />
      </I18nextProvider>,
    );

    const row0 = await screen.findByTestId('log-line-0');
    vi.spyOn(window, 'getSelection').mockReturnValue({
      toString: () => 'seed',
    } as Selection);
    fireEvent.contextMenu(row0, { clientX: 80, clientY: 80 });
    fireEvent.click(await screen.findByTestId('ctx-highlight-selection'));

    // Enable foldAllStacks via Tools menu before jumping so we verify pinnedLine auto-unfolds the stack frame
    fireEvent.click(screen.getByTestId('log-tools-menu-btn'));
    fireEvent.click(screen.getByTestId('fold-stacks-toggle-btn'));

    viewportSpy.mockClear();
    fireEvent.click(screen.getByTestId('highlight-next-0'));

    await waitFor(() => {
      expect(viewportSpy).toHaveBeenCalledWith(p1LogTab.doc_id, 4_321_001, expect.any(Number), 0, 8192);
    });

    // Simulate WebView2 async scroll echo at the same scrollTop after programmatic scrollTop assignment
    const scroller = screen.getByTestId('text-virtual-scroller');
    viewportSpy.mockClear();
    fireEvent.scroll(scroller);
    expect(viewportSpy).not.toHaveBeenCalled();

    // Verify stack frame containing jumped-to match auto-unfolded and rendered its highlighted <mark>
    const targetRow = await screen.findByTestId('log-line-4321001');
    expect(targetRow.querySelector('[data-highlight-slot="0"]')).toHaveTextContent('seed');
  });
});
