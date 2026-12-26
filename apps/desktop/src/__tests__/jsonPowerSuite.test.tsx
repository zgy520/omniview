import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { JsonTreeView } from '../components/text/JsonTreeView';
import { TextViewer } from '../components/TextViewer';
import { findMatchingBracketInLines } from '../components/text/utils/bracketMatch';
import {
  formatJsonPointer,
  parseJsonLosslessTolerant,
  stringifyAst,
} from '../components/text/utils/jsonAst';
import { evaluateJsonPath } from '../components/text/utils/jsonPath';

afterEach(() => {
  vi.restoreAllMocks();
});

function mockClipboard() {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  });
  return writeText;
}

describe('JSON Power Suite (P0 Repair/Lossless/Folding/Copy + P1 JSONPath/Embedded/Table + P2 Streaming Lazy Tree)', () => {
  it('losslessly repairs JSONC/JSON5/truncated payloads while preserving 64-bit integer precision', () => {
    const dirty = `// comment\n{ unquoted: 'hello', order_id: 1844674407370955161, ok: True, empty: None, arr: [1, 2,], `;
    const res = parseJsonLosslessTolerant(dirty);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.repairs.length).toBeGreaterThanOrEqual(5);
    const pretty = stringifyAst(res.root, { indent: 2 });
    expect(pretty).toContain('"order_id": 1844674407370955161');
    expect(pretty).toContain('"unquoted": "hello"');
    expect(pretty).toContain('"ok": true');
    expect(pretty).toContain('"empty": null');

    const sorted = stringifyAst(res.root, { indent: 0, sortKeys: true });
    expect(sorted.indexOf('"arr"')).toBeLessThan(sorted.indexOf('"empty"'));
    expect(sorted.indexOf('"empty"')).toBeLessThan(sorted.indexOf('"order_id"'));

    expect(formatJsonPointer(['a/b', 'c~d', 0])).toBe('/a~1b/c~0d/0');

    // JSONPath query test
    const jp = evaluateJsonPath(res.root, '$..order_id');
    expect(jp.error).toBeUndefined();
    expect(jp.matches).toHaveLength(1);
    expect(jp.matches[0].node.rawNumber).toBe('1844674407370955161');
  });

  it('renders repair banner, semantic badges, embedded JSON expansion, JSONPath query, copy menu, and array table view', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const writeText = mockClipboard();
    const jumpSpy = vi.fn();

    const sample = `{
      // Config comment
      "order_id": 1844674407370955161,
      "theme_color": "#3b82f6",
      "created_at": 1764842400,
      "payload": "{\\"nested_ok\\":true,\\"code\\":200}",
      "users": [
        { "id": 1, "name": "Alice" },
        { "id": 2, "name": "Bob" },
      ],
    }`;

    render(
      <I18nextProvider i18n={i18n}>
        <JsonTreeView
          docId={901}
          fileSize={sample.length}
          rawJson={sample}
          loading={false}
          tooLarge={false}
          fontSize={13}
          onSwitchToSource={() => {}}
          onJumpToSourceLine={jumpSpy}
        />
      </I18nextProvider>,
    );

    // Repair banner + 64-bit integer fidelity + semantic badges
    expect(await screen.findByTestId('json-repair-banner')).toBeInTheDocument();
    expect(screen.getByText('1844674407370955161')).toBeInTheDocument();
    expect(screen.getByTestId('json-color-swatch')).toBeInTheDocument();
    expect(screen.getByTestId('json-ts-hint')).toHaveTextContent('2025-12-04T10:00:00.000Z');
    // Expanded root object and array render matching closing brackets
    expect(screen.getByTestId('json-close-$')).toHaveTextContent('}');
    expect(screen.getByTestId('json-close-$.users')).toHaveTextContent(']');

    // Hovering opening container row highlights BOTH opening and closing brackets
    fireEvent.mouseEnter(screen.getByTestId('json-row-$.users'));
    expect(screen.getByTestId('json-open-bracket-$.users').className).toContain('ov-bracket-match');
    expect(screen.getByTestId('json-close-bracket-$.users').className).toContain('ov-bracket-match');

    // Hovering closing bracket row highlights matching opening bracket bidirectionally
    fireEvent.mouseLeave(screen.getByTestId('json-row-$.users'));
    fireEvent.mouseEnter(screen.getByTestId('json-close-$'));
    expect(screen.getByTestId('json-open-bracket-$').className).toContain('ov-bracket-match');
    expect(screen.getByTestId('json-close-bracket-$').className).toContain('ov-bracket-match');
    fireEvent.mouseLeave(screen.getByTestId('json-close-$'));

    // Expand embedded JSON string inline
    fireEvent.click(screen.getByTestId('json-embedded-toggle-$.payload'));
    expect(await screen.findByText('"nested_ok"')).toBeInTheDocument();

    // Copy menu: Minify & Sorted Keys
    fireEvent.click(screen.getByTestId('json-copy-menu-btn'));
    fireEvent.click(screen.getByTestId('json-copy-minify-btn'));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('"order_id":1844674407370955161'));

    // Right-click node context menu: Copy Pointer & Jump to Source Line
    fireEvent.contextMenu(screen.getByTestId('json-row-$.users'));
    expect(screen.getByTestId('json-node-context-menu')).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('ctx-node-path'));
    fireEvent.click(screen.getByTestId('json-ctx-copy-pointer'));
    expect(writeText).toHaveBeenCalledWith('/users');

    // Right-click $.users -> View Array as Table
    fireEvent.contextMenu(screen.getByTestId('json-row-$.users'));
    fireEvent.click(screen.getByTestId('json-ctx-view-table'));
    expect(await screen.findByTestId('json-array-table')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('json-table-cell-0-name'));
    expect(screen.getByTestId('json-table-cell-value')).toHaveTextContent('Alice');
    fireEvent.click(screen.getByTestId('json-table-back-btn'));
    expect(await screen.findByTestId('json-tree-view')).toBeInTheDocument();

    // Live JSONPath query & Copy Result
    fireEvent.change(screen.getByTestId('json-tree-filter-input'), {
      target: { value: '$.users[*].name' },
    });
    expect(await screen.findByTestId('json-path-match-count')).toHaveTextContent('JSONPath · 2');
    fireEvent.click(screen.getByTestId('json-path-copy-btn'));
    expect(writeText).toHaveBeenCalledWith('[\n  "Alice",\n  "Bob"\n]');
  });

  it('reports exact line/col on invalid JSON and jumps straight to the error line in Source', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const jumpSpy = vi.fn();

    render(
      <I18nextProvider i18n={i18n}>
        <JsonTreeView
          docId={902}
          fileSize={32}
          rawJson={'{\n  "ok": @@@\n}'}
          loading={false}
          tooLarge={false}
          fontSize={13}
          onSwitchToSource={() => {}}
          onJumpToSourceLine={jumpSpy}
        />
      </I18nextProvider>,
    );

    expect(await screen.findByTestId('json-error-detail')).toHaveTextContent('Ln 2');
    fireEvent.click(screen.getByTestId('json-error-jump-btn'));
    expect(jumpSpy).toHaveBeenCalledWith(1);
  });

  it('uses Rust streaming lazy tree for >4 MB large JSON with on-demand expansion and node copy', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const writeText = mockClipboard();

    const inspectSpy = vi
      .spyOn(engineClient, 'textJsonInspectChildren')
      .mockResolvedValueOnce({
        container_kind: 'object',
        start_byte: 0,
        end_byte: 50_000_000,
        offset: 0,
        is_jsonl: false,
        has_more: false,
        error: null,
        children: [
          {
            key: 'big_id',
            index: 0,
            kind: 'number',
            start_byte: 12,
            end_byte: 31,
            preview: '1844674407370955161',
          },
          {
            key: 'records',
            index: 1,
            kind: 'array',
            start_byte: 44,
            end_byte: 49_999_990,
            preview: '[…]',
          },
        ],
      })
      .mockResolvedValueOnce({
        container_kind: 'array',
        start_byte: 44,
        end_byte: 49_999_990,
        offset: 0,
        is_jsonl: false,
        has_more: true,
        error: null,
        children: [
          {
            key: null,
            index: 0,
            kind: 'string',
            start_byte: 45,
            end_byte: 55,
            preview: 'row-zero',
          },
        ],
      });

    const readNodeSpy = vi.spyOn(engineClient, 'textJsonReadNode').mockResolvedValue({
      content: '1844674407370955161',
      byte_len: 19,
      truncated: false,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <JsonTreeView
          docId={903}
          fileSize={50 * 1024 * 1024}
          rawJson={null}
          loading={false}
          tooLarge={true}
          fontSize={13}
          onSwitchToSource={() => {}}
        />
      </I18nextProvider>,
    );

    expect(await screen.findByTestId('large-json-tree-view')).toBeInTheDocument();
    expect(screen.getByText('1844674407370955161')).toBeInTheDocument();
    expect(screen.getByTestId('lazy-json-close-$')).toHaveTextContent('}');

    // Expand nested array lazily via Rust IPC
    fireEvent.click(screen.getByTestId('lazy-json-node-$.records'));
    expect(await screen.findByText('"row-zero"')).toBeInTheDocument();
    expect(screen.getByTestId('lazy-json-close-$.records')).toHaveTextContent(']');
    // Rows request previews up to the inline limit (default 2,000 characters).
    expect(inspectSpy).toHaveBeenCalledWith(903, 0, 0, 0, 200, 2000);
    expect(inspectSpy).toHaveBeenCalledWith(903, 44, 49_999_990, 0, 200, 2000);
    expect(screen.getByTestId('lazy-load-more-$.records')).toBeInTheDocument();

    // Copy lossless 64-bit node via Rust byte-slice IPC
    fireEvent.click(screen.getByTestId('lazy-copy-val-$.big_id'));
    await waitFor(() => {
      expect(readNodeSpy).toHaveBeenCalledWith(903, 12, 31, 4 * 1024 * 1024);
      expect(writeText).toHaveBeenCalledWith('1844674407370955161');
    });
  });

  it('highlights matching bracket pairs on hover in JSON Source view while ignoring brackets inside strings', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const jsonLines = [
      '{',
      '  "note": "literal } inside string",',
      '  "items": [',
      '    1',
      '  ]',
      '}',
    ];

    const pair = findMatchingBracketInLines(
      jsonLines.map((text, idx) => ({ lineNumber: idx, text })),
      0,
      0,
    );
    expect(pair).toEqual({
      open: { lineNumber: 0, charIndex: 0 },
      close: { lineNumber: 5, charIndex: 0 },
    });

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      total_lines: jsonLines.length,
      file_size: jsonLines.join('\n').length,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      supported_encodings: ['UTF-8'],
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: jsonLines.length,
      indexing_complete: true,
      lines: jsonLines.map((text, idx) => ({
        line_number: idx,
        byte_offset: idx * 24,
        text,
        truncated: false,
        total_line_bytes: text.length,
      })),
    });
    vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
      total_lines: jsonLines.length,
      buckets: [{ start_line: 0, error_count: 0, warn_count: 0, match_count: 0 }],
      sampled: false,
      level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: jsonLines.length },
      has_timestamps: false,
      has_stack_traces: false,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer
          tab={{
            doc_id: 904,
            file_id: 'json-src-904',
            uri: 'file:///D:/samples/config.json',
            viewer_kind: 'text',
            capabilities: {
              read: true,
              search: true,
              outline: false,
              text_extract: true,
              edit: false,
              export: false,
            },
            metadata: { title: 'config.json', mime_or_ext: 'json', size_bytes: 120 },
            last_anchor: null,
            zoom_scale: 1,
            view_state: null,
            fast_fingerprint: 'fp-904',
            canonical_key: 'key-904',
            identity_verified: true,
            open_ms: 1,
          }}
        />
      </I18nextProvider>,
    );

    const openBrace = await waitFor(() => {
      const el = document.querySelector('[data-bracket-pos="0:0"]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });

    fireEvent.mouseEnter(openBrace);
    await waitFor(() => {
      const matched = screen.getAllByTestId('source-bracket-match');
      expect(matched.length).toBe(2);
      expect(matched[0].getAttribute('data-bracket-pos')).toBe('0:0');
      expect(matched[1].getAttribute('data-bracket-pos')).toBe('5:0');
    });

    fireEvent.mouseLeave(openBrace);
    expect(screen.queryByTestId('source-bracket-match')).not.toBeInTheDocument();
  });

  it('W1: shows an explicit truncation badge when JSON tree filter exceeds its traversal budget', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    // Build a single nested array with >2,000 primitive elements so filtering a missing needle
    // exhausts the 2,000-step astMatchesNeedle budget.
    const bigPayload = JSON.stringify({
      huge: Array.from({ length: 2100 }, (_, i) => i),
    });

    render(
      <I18nextProvider i18n={i18n}>
        <JsonTreeView
          docId={905}
          rawJson={bigPayload}
          fileSize={bigPayload.length}
          loading={false}
          tooLarge={false}
          fontSize={13}
          onSwitchToSource={() => {}}
        />
      </I18nextProvider>,
    );

    const filterInput = await screen.findByTestId('json-tree-filter-input');
    expect(screen.queryByTestId('json-tree-filter-truncated')).not.toBeInTheDocument();

    fireEvent.change(filterInput, { target: { value: 'definitely-not-present' } });
    expect(await screen.findByTestId('json-tree-filter-truncated')).toHaveTextContent(
      'Filter scan limit reached',
    );

    fireEvent.change(filterInput, { target: { value: '' } });
    expect(screen.queryByTestId('json-tree-filter-truncated')).not.toBeInTheDocument();
  });
});
