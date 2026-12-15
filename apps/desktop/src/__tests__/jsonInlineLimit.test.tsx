import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CsvTableView } from '../components/text/CsvTableView';
import { JsonTreeView } from '../components/text/JsonTreeView';
import { JsonArrayTable } from '../components/text/json/JsonArrayTable';
import { LargeJsonTreeView } from '../components/text/json/LargeJsonTreeView';
import {
  resetStructuredViewPrefsForTests,
  setInlineLimit,
  STRUCTURED_VIEW_PREFS_KEY,
} from '../components/text/structuredViewPrefs';
import { parseJsonLosslessTolerant, stringifyAst } from '../components/text/utils/jsonAst';
import { formatByteSize } from '../components/text/utils/jsonValueFormat';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import type { JsonLazyChild, JsonLazyKind, TextJsonChildrenResponse } from '../types/engine';
import { assertNoLayoutViolations } from './support/layoutInvariants';

const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

/**
 * Inline display rule (slice 1): a value is shown in full on its single row up to the chosen
 * character limit (the row scrolls horizontally), longer values are cut and flagged with their
 * size. These tests drive the views through a fake engine that implements the same
 * `preview_chars` contract as `text.json_inspect_children` on the Rust side.
 */

interface FakeNode {
  key: string | null;
  kind: JsonLazyKind;
  start: number;
  end: number;
  /** Unescaped text for strings, compact raw JSON for containers, literal otherwise. */
  full: string;
  children?: FakeNode[];
}

const OUTPUT_TEXT = `Exit code: 0\nWall time: 0.4 seconds\n${'o'.repeat(2964)}`;
const PAYLOAD_JSON = JSON.stringify({ output: OUTPUT_TEXT, short: 'ok' });
const RECORD_0_JSON = `{"type":"response_item","payload":${PAYLOAD_JSON}}`;
const RECORD_1_JSON = '{"type":"event_msg"}';
const RECORD_2_JSON = JSON.stringify({ type: 'note', text: 'n'.repeat(780) });

const RECORDS: FakeNode[] = [
  {
    key: null,
    kind: 'object',
    start: 0,
    end: 18_842,
    full: RECORD_0_JSON,
    children: [
      { key: 'type', kind: 'string', start: 8, end: 23, full: 'response_item' },
      {
        key: 'payload',
        kind: 'object',
        start: 34,
        end: 18_841,
        full: PAYLOAD_JSON,
        children: [
          { key: 'output', kind: 'string', start: 44, end: 18_820, full: OUTPUT_TEXT },
          { key: 'short', kind: 'string', start: 18_830, end: 18_834, full: 'ok' },
        ],
      },
    ],
  },
  { key: null, kind: 'object', start: 18_843, end: 18_863, full: RECORD_1_JSON, children: [] },
  { key: null, kind: 'object', start: 18_864, end: 19_700, full: RECORD_2_JSON, children: [] },
];

function findByRange(nodes: FakeNode[], start: number, end: number): FakeNode | null {
  for (const node of nodes) {
    if (node.start === start && node.end === end) return node;
    const nested = node.children ? findByRange(node.children, start, end) : null;
    if (nested) return nested;
  }
  return null;
}

function installFakeEngine() {
  return vi
    .spyOn(engineClient, 'textJsonInspectChildren')
    .mockImplementation(
      async (_docId, start = 0, end = 0, offset = 0, limit = 200, previewChars?: number) => {
        const isRoot = start === 0 && end === 0;
        const list = isRoot ? RECORDS : (findByRange(RECORDS, start, end)?.children ?? []);
        const page = list.slice(offset, offset + limit);
        const children: JsonLazyChild[] = page.map((node, i) => {
          const base = {
            key: node.key,
            index: offset + i,
            kind: node.kind,
            start_byte: node.start,
            end_byte: node.end,
          };
          if (previewChars === undefined) {
            // Legacy contract: fixed previews, no flag.
            const legacy =
              node.kind === 'object' ? '{…}' : node.kind === 'array' ? '[…]' : node.full.slice(0, 200);
            return { ...base, preview: legacy };
          }
          return {
            ...base,
            preview: node.full.slice(0, previewChars),
            preview_truncated: node.full.length > previewChars,
          };
        });
        const response: TextJsonChildrenResponse = {
          container_kind: isRoot ? 'array' : 'object',
          start_byte: start,
          end_byte: end,
          offset,
          children,
          has_more: offset + limit < list.length,
          is_jsonl: isRoot,
          error: null,
        };
        return response;
      },
    );
}

async function renderWithI18n(ui: ReactElement) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  return render(<I18nextProvider i18n={i18n}>{ui}</I18nextProvider>);
}

function valueText(path: string): string {
  return screen.getByTestId(`lazy-json-value-${path}`).textContent ?? '';
}

describe('inline limit: streaming tree for large JSON / JSONL', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetStructuredViewPrefsForTests();
  });

  afterEach(() => {
    resetStructuredViewPrefsForTests();
  });

  it('shows record content on single-line rows, full up to the limit, cut and size-marked beyond it', async () => {
    const inspect = installFakeEngine();
    await renderWithI18n(
      <LargeJsonTreeView docId={910} fileSize={50 * 1024 * 1024} fontSize={13} onSwitchToSource={() => {}} />,
    );
    await screen.findByTestId('lazy-json-node-$[0]');

    // The root page asks for previews up to the default limit (2,000 characters).
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(inspect).toHaveBeenLastCalledWith(910, 0, 0, 0, 200, 2000);

    // Record rows carry their content instead of `{…}`.
    expect(valueText('$[1]')).toBe(RECORD_1_JSON);
    expect(valueText('$[2]')).toBe(RECORD_2_JSON);
    expect(screen.queryByTestId('lazy-json-size-$[1]')).not.toBeInTheDocument();
    expect(screen.queryByTestId('lazy-json-size-$[2]')).not.toBeInTheDocument();

    // A record longer than the limit is cut after exactly 2,000 characters and marked with the
    // size it occupies in the file, right after its key.
    expect(RECORD_0_JSON.length).toBeGreaterThan(2000);
    expect(valueText('$[0]')).toBe(`${RECORD_0_JSON.slice(0, 2000)}…`);
    const badge = screen.getByTestId('lazy-json-size-$[0]');
    expect(badge).toHaveTextContent('18.4 KB');
    expect(badge).toHaveAttribute('title', 'Showing the first 2,000 characters · full value 18.4 KB');
    const row = screen.getByTestId('lazy-json-node-$[0]');
    expect(
      row.compareDocumentPosition(badge) & Node.DOCUMENT_POSITION_CONTAINED_BY,
    ).toBeTruthy();
    expect(
      badge.compareDocumentPosition(screen.getByTestId('lazy-json-value-$[0]')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Rows never wrap: long values scroll horizontally inside the tree body.
    for (const path of ['$[0]', '$[1]', '$[2]']) {
      const node = screen.getByTestId(`lazy-json-node-${path}`);
      expect(node).toHaveClass('whitespace-nowrap');
      expect(node.querySelector('.break-all')).toBeNull();
      // Copy actions are pinned to the visible right edge (verified in a real browser: on a
      // 2,000-character row they would otherwise sit ~17,000px to the right).
      expect(screen.getByTestId(`lazy-json-actions-${path}`)).toHaveClass('sticky', 'end-0', 'shrink-0');
    }
    const body = screen.getByTestId('large-json-tree-body');
    expect(body).toHaveClass('overflow-auto');
    // Row boxes span the whole horizontal scroll range (needed for the pinned actions and so
    // the hover highlight does not stop at the first screen width).
    const rowsBox = screen.getByTestId('large-json-tree-rows');
    expect(rowsBox).toHaveClass('w-max', 'min-w-full');
    expect(rowsBox.parentElement).toBe(body);
    expect(rowsBox).toContainElement(screen.getByTestId('lazy-json-node-$[0]'));

    // Expanding keeps requesting limit-sized previews for the children.
    fireEvent.click(screen.getByTestId('lazy-json-node-$[0]'));
    await screen.findByTestId('lazy-json-node-$[0].payload');
    expect(inspect).toHaveBeenLastCalledWith(910, 0, 18_842, 0, 200, 2000);
    expect(valueText('$[0].type')).toBe('"response_item"');
    // An expanded container shows its opening bracket, not a preview or a size badge.
    expect(valueText('$[0]')).toBe('{');
    expect(screen.queryByTestId('lazy-json-size-$[0]')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('lazy-json-node-$[0].payload'));
    await screen.findByTestId('lazy-json-node-$[0].payload.output');
    // A cut string is escaped onto one line and has no closing quote.
    const expectedOutput = JSON.stringify(OUTPUT_TEXT.slice(0, 2000)).slice(0, -1);
    expect(valueText('$[0].payload.output')).toBe(`${expectedOutput}…`);
    expect(valueText('$[0].payload.output')).not.toContain('\n');
    expect(screen.getByTestId('lazy-json-size-$[0].payload.output')).toHaveTextContent('18.3 KB');
    // A short string is complete, quoted, and unmarked.
    expect(valueText('$[0].payload.short')).toBe('"ok"');
    expect(screen.queryByTestId('lazy-json-size-$[0].payload.short')).not.toBeInTheDocument();
  });

  it('applies a lower limit without re-reading and re-reads loaded rows in place when it is raised', async () => {
    setInlineLimit(500);
    const savePref = vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    const inspect = installFakeEngine();
    await renderWithI18n(
      <LargeJsonTreeView docId={911} fileSize={50 * 1024 * 1024} fontSize={13} onSwitchToSource={() => {}} />,
    );
    await screen.findByTestId('lazy-json-node-$[0]');
    expect(inspect).toHaveBeenLastCalledWith(911, 0, 0, 0, 200, 500);
    expect(valueText('$[0]')).toBe(`${RECORD_0_JSON.slice(0, 500)}…`);
    // 780+ characters: cut at the 500 tier.
    expect(valueText('$[2]')).toBe(`${RECORD_2_JSON.slice(0, 500)}…`);
    expect(screen.getByTestId('lazy-json-size-$[2]')).toHaveAttribute(
      'title',
      'Showing the first 500 characters · full value 836 B',
    );

    fireEvent.click(screen.getByTestId('lazy-json-node-$[0]'));
    await screen.findByTestId('lazy-json-node-$[0].payload');
    fireEvent.click(screen.getByTestId('lazy-json-node-$[0].payload'));
    await screen.findByTestId('lazy-json-node-$[0].payload.output');
    expect(inspect).toHaveBeenCalledTimes(3);

    // Raise the limit: every loaded branch is re-read with the larger budget, expansion kept.
    const select = screen.getByTestId('inline-limit-select') as HTMLSelectElement;
    expect(select.value).toBe('500');
    fireEvent.change(select, { target: { value: '2000' } });
    await waitFor(() => {
      expect(valueText('$[2]')).toBe(RECORD_2_JSON);
    });
    await waitFor(() => {
      expect(valueText('$[0].payload.output')).toBe(
        `${JSON.stringify(OUTPUT_TEXT.slice(0, 2000)).slice(0, -1)}…`,
      );
    });
    expect(screen.queryByTestId('lazy-json-size-$[2]')).not.toBeInTheDocument();
    expect(screen.getByTestId('lazy-json-node-$[0].payload.short')).toBeInTheDocument();
    const upgradeCalls = inspect.mock.calls.slice(3);
    expect(upgradeCalls).toHaveLength(3);
    expect(upgradeCalls).toEqual(
      expect.arrayContaining([
        [911, 0, 0, 0, 3, 2000],
        [911, 0, 18_842, 0, 2, 2000],
        [911, 34, 18_841, 0, 2, 2000],
      ]),
    );
    await waitFor(() => {
      expect(savePref).toHaveBeenLastCalledWith(STRUCTURED_VIEW_PREFS_KEY, { inlineLimit: 2000 });
    });

    // Lower it again: rows are cut from the previews already loaded, no engine call.
    fireEvent.change(select, { target: { value: '500' } });
    await waitFor(() => {
      expect(valueText('$[2]')).toBe(`${RECORD_2_JSON.slice(0, 500)}…`);
    });
    expect(valueText('$[0].payload.output')).toBe(
      `${JSON.stringify(OUTPUT_TEXT.slice(0, 500)).slice(0, -1)}…`,
    );
    expect(inspect).toHaveBeenCalledTimes(6);

    // The 8,000 tier is capped at 2,000 in this non-virtualized tree, and says so.
    fireEvent.change(select, { target: { value: '8000' } });
    await waitFor(() => {
      expect(valueText('$[2]')).toBe(RECORD_2_JSON);
    });
    expect(valueText('$[0]')).toBe('{');
    expect(valueText('$[0].payload.output')).toBe(
      `${JSON.stringify(OUTPUT_TEXT.slice(0, 2000)).slice(0, -1)}…`,
    );
    expect(select.value).toBe('8000');
    expect(screen.getByTestId('inline-limit-capped')).toHaveTextContent(
      'Capped at 2,000 characters in this view',
    );
    expect(inspect).toHaveBeenCalledTimes(6);
    await waitFor(() => {
      expect(savePref).toHaveBeenLastCalledWith(STRUCTURED_VIEW_PREFS_KEY, { inlineLimit: 8000 });
    });
  });

  it('restores the saved limit and keeps sibling preference fields when saving', async () => {
    vi.spyOn(engineClient, 'prefsGet').mockImplementation(async (key) =>
      key === STRUCTURED_VIEW_PREFS_KEY ? { inlineLimit: 500, futureField: 'kept' } : null,
    );
    const savePref = vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    installFakeEngine();
    await renderWithI18n(
      <LargeJsonTreeView docId={912} fileSize={50 * 1024 * 1024} fontSize={13} onSwitchToSource={() => {}} />,
    );
    await screen.findByTestId('lazy-json-node-$[0]');

    const control = screen.getByTestId('inline-limit-control');
    const select = within(control).getByTestId('inline-limit-select') as HTMLSelectElement;
    await waitFor(() => {
      expect(select.value).toBe('500');
    });
    expect(within(control).getAllByRole('option').map((o) => o.textContent)).toEqual([
      '500',
      '2,000',
      '8,000',
    ]);
    expect(savePref).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(valueText('$[2]')).toBe(`${RECORD_2_JSON.slice(0, 500)}…`);
    });

    fireEvent.change(select, { target: { value: '2000' } });
    await waitFor(() => {
      expect(savePref).toHaveBeenCalledWith(STRUCTURED_VIEW_PREFS_KEY, {
        inlineLimit: 2000,
        futureField: 'kept',
      });
    });
  });

  it('still renders legacy previews from an engine that does not report truncation', async () => {
    vi.spyOn(engineClient, 'textJsonInspectChildren').mockResolvedValue({
      container_kind: 'object',
      start_byte: 0,
      end_byte: 900,
      offset: 0,
      is_jsonl: false,
      has_more: false,
      error: null,
      children: [
        { key: 'id', index: 0, kind: 'number', start_byte: 6, end_byte: 25, preview: '1844674407370955161' },
        { key: 'rows', index: 1, kind: 'array', start_byte: 30, end_byte: 800, preview: '[…]' },
        { key: 'note', index: 2, kind: 'string', start_byte: 810, end_byte: 890, preview: 'legacy cut…' },
      ],
    });
    await renderWithI18n(
      <LargeJsonTreeView docId={913} fileSize={50 * 1024 * 1024} fontSize={13} onSwitchToSource={() => {}} />,
    );
    await screen.findByTestId('lazy-json-node-$.id');
    expect(valueText('$.id')).toBe('1844674407370955161');
    expect(valueText('$.rows')).toBe('[…]');
    expect(valueText('$.note')).toBe('"legacy cut…"');
    expect(screen.queryByTestId('lazy-json-size-$.note')).not.toBeInTheDocument();
  });

  it('drops a late preview re-read that belongs to a previously shown document', async () => {
    setInlineLimit(500);
    const docText = (docId: number, i: number) => `{"doc":${docId},"row":${i},"pad":"${'z'.repeat(900)}"}`;
    const pendingUpgrades: Array<() => void> = [];
    vi.spyOn(engineClient, 'textJsonInspectChildren').mockImplementation(
      async (docId, _start = 0, _end = 0, offset = 0, limit = 200, previewChars = 500) => {
        const response: TextJsonChildrenResponse = {
          container_kind: 'array',
          start_byte: 0,
          end_byte: 0,
          offset,
          has_more: false,
          is_jsonl: true,
          error: null,
          children: [0, 1, 2].slice(offset, offset + limit).map((i) => ({
            key: null,
            index: i,
            kind: 'object' as const,
            start_byte: i * 1000,
            end_byte: i * 1000 + 950,
            preview: docText(docId, i).slice(0, previewChars),
            preview_truncated: docText(docId, i).length > previewChars,
          })),
        };
        // Only the re-read of document 930 with the raised budget is held back.
        if (docId === 930 && previewChars === 2000) {
          await new Promise<void>((resolve) => pendingUpgrades.push(resolve));
        }
        return response;
      },
    );

    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const view = (docId: number) => (
      <I18nextProvider i18n={i18n}>
        <LargeJsonTreeView docId={docId} fileSize={50 * 1024 * 1024} fontSize={13} onSwitchToSource={() => {}} />
      </I18nextProvider>
    );
    const { rerender } = render(view(930));
    await screen.findByTestId('lazy-json-node-$[0]');
    expect(valueText('$[0]')).toBe(`${docText(930, 0).slice(0, 500)}…`);

    // Raise the limit: the re-read for document 930 starts and stays in flight.
    fireEvent.change(screen.getByTestId('inline-limit-select'), { target: { value: '2000' } });
    await waitFor(() => {
      expect(pendingUpgrades).toHaveLength(1);
    });

    // The same view now shows another document with the same number of rows.
    rerender(view(931));
    await waitFor(() => {
      expect(valueText('$[0]')).toBe(docText(931, 0));
    });

    // The stale response arrives afterwards and must not replace document 931's rows.
    pendingUpgrades[0]();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(valueText('$[0]')).toBe(docText(931, 0));
    expect(valueText('$[2]')).toBe(docText(931, 2));
  });
});

describe('inline limit: small-file JSON tree, JSON array table and CSV table', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetStructuredViewPrefsForTests();
  });

  afterEach(() => {
    resetStructuredViewPrefsForTests();
  });

  const LONG_TEXT = `line one\n"quoted" \\ tab\t${'t'.repeat(2980)}`;
  const OUTPUT = 'o'.repeat(2500);
  const TREE_DOC = JSON.stringify({
    short: 'ok',
    long: LONG_TEXT,
    payload: { type: 'function_call_output', output: OUTPUT, big: 0 },
    small: { a: 1, b: [true, null] },
    empty: {},
  }).replace('"big":0', '"big":1844674407370955161234');

  function renderTree() {
    return renderWithI18n(
      <JsonTreeView
        docId={920}
        fileSize={TREE_DOC.length}
        rawJson={TREE_DOC}
        loading={false}
        tooLarge={false}
        fontSize={13}
        onSwitchToSource={() => {}}
      />,
    );
  }

  it('JSON tree: strings are full up to the limit and cut beyond it; collapsed containers preview their content', async () => {
    const parsed = parseJsonLosslessTolerant(TREE_DOC);
    if (!parsed.ok) throw new Error('fixture must parse');
    const payloadNode = parsed.root.entries!.find((e) => e.key === 'payload')!.value;
    const payloadCompact = stringifyAst(payloadNode, { indent: 0 });
    expect(LONG_TEXT.length).toBeGreaterThan(2000);
    expect(payloadCompact.length).toBeGreaterThan(2000);

    await renderTree();
    await screen.findByTestId('json-row-$.short');

    // Within the limit: complete, quoted, unmarked.
    expect(screen.getByTestId('json-value-$.short')).toHaveTextContent('"ok"');
    expect(screen.queryByTestId('json-size-$.short')).not.toBeInTheDocument();

    // Beyond the limit: first 2,000 characters, escaped onto one line, no closing quote,
    // and the re-serialized size right after the key.
    const longValue = screen.getByTestId('json-value-$.long');
    expect(longValue.textContent).toBe(`${JSON.stringify(LONG_TEXT.slice(0, 2000)).slice(0, -1)}…`);
    expect(longValue.textContent).not.toContain('\n');
    const longBadge = screen.getByTestId('json-size-$.long');
    const longSize = formatByteSize(utf8Bytes(JSON.stringify(LONG_TEXT)), 'en');
    expect(longBadge).toHaveTextContent(longSize);
    expect(longBadge).toHaveAttribute(
      'title',
      `Showing the first 2,000 characters · full value ${longSize}`,
    );
    expect(
      longBadge.compareDocumentPosition(longValue) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByTestId('json-row-$.long')).toHaveClass('whitespace-nowrap');
    // Full-width row boxes and copy actions pinned to the visible right edge.
    expect(screen.getByTestId('json-tree-rows')).toHaveClass('w-max', 'min-w-full');
    expect(screen.getByTestId('json-tree-rows')).toContainElement(screen.getByTestId('json-row-$.long'));
    expect(screen.getByTestId('json-actions-$.long')).toHaveClass('sticky', 'end-0', 'shrink-0');

    // Expanded containers show no preview; collapsing them reveals one line of content.
    expect(screen.queryByTestId('json-preview-$.small')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('json-row-$.small'));
    expect(screen.getByTestId('json-preview-$.small').textContent).toBe('"a":1,"b":[true,null]');
    expect(screen.getByTestId('json-row-$.small').textContent).toContain(
      '{2 keys"a":1,"b":[true,null]}',
    );
    expect(screen.queryByTestId('json-size-$.small')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('json-row-$.payload'));
    const payloadPreview = screen.getByTestId('json-preview-$.payload');
    // The opening bracket is its own element; the preview continues the compact JSON after it.
    expect(payloadPreview.textContent).toBe(`${payloadCompact.slice(1, 2000)}…`);
    expect(screen.getByTestId('json-row-$.payload').textContent).not.toContain('}');
    expect(screen.getByTestId('json-size-$.payload')).toHaveTextContent(
      formatByteSize(utf8Bytes(payloadCompact), 'en'),
    );
    // Empty containers stay `{}`.
    expect(screen.queryByTestId('json-preview-$.empty')).not.toBeInTheDocument();
    assertNoLayoutViolations();

    // 500 tier: shorter cut, same marking.
    const select = screen.getByTestId('inline-limit-select') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: '500' } });
    expect(screen.getByTestId('json-value-$.long').textContent).toBe(
      `${JSON.stringify(LONG_TEXT.slice(0, 500)).slice(0, -1)}…`,
    );
    expect(screen.getByTestId('json-preview-$.payload').textContent).toBe(
      `${payloadCompact.slice(1, 500)}…`,
    );
    expect(screen.getByTestId('json-size-$.long')).toHaveAttribute(
      'title',
      `Showing the first 500 characters · full value ${longSize}`,
    );

    // 8,000 tier (this tree is virtualized, so no cap): both values now fit and are complete.
    fireEvent.change(select, { target: { value: '8000' } });
    expect(screen.getByTestId('json-value-$.long').textContent).toBe(JSON.stringify(LONG_TEXT));
    expect(screen.queryByTestId('json-size-$.long')).not.toBeInTheDocument();
    expect(screen.getByTestId('json-preview-$.payload').textContent).toBe(payloadCompact.slice(1, -1));
    expect(screen.getByTestId('json-preview-$.payload').textContent).toContain(
      '"big":1844674407370955161234',
    );
    expect(screen.queryByTestId('json-size-$.payload')).not.toBeInTheDocument();
    expect(screen.queryByTestId('inline-limit-capped')).not.toBeInTheDocument();
    assertNoLayoutViolations();
  });

  it('JSON array table: cells are no longer capped at a fixed width and follow the limit (max 2,000)', async () => {
    const note = 'n'.repeat(2500);
    const payload = { type: 'message', text: 'p'.repeat(2600) };
    const src = JSON.stringify([
      { id: 1, payload, note },
      { id: 2, payload: { a: 1 }, note: 'short' },
    ]);
    const parsed = parseJsonLosslessTolerant(src);
    if (!parsed.ok) throw new Error('fixture must parse');
    const payloadCompact = JSON.stringify(payload);

    await renderWithI18n(<JsonArrayTable arrayNode={parsed.root} titlePath="$" onBackToTree={() => {}} />);
    const scroller = screen.getByTestId('json-table-scroller');
    expect(scroller).toHaveClass('overflow-auto');
    // No fixed-width truncation anywhere in the grid.
    expect(scroller.querySelector('.max-w-72')).toBeNull();
    expect(scroller.querySelector('.truncate')).toBeNull();

    const noteCell = screen.getByTestId('json-table-cell-0-note');
    expect(noteCell).toHaveClass('whitespace-nowrap');
    const noteSize = formatByteSize(utf8Bytes(JSON.stringify(note)), 'en');
    expect(noteCell.textContent).toBe(`${noteSize}${'n'.repeat(2000)}…`);
    expect(screen.getByTestId('json-table-size-0-note')).toHaveAttribute(
      'title',
      `Showing the first 2,000 characters · full value ${noteSize}`,
    );
    expect(screen.getByTestId('json-table-cell-0-payload').textContent).toBe(
      `${formatByteSize(utf8Bytes(payloadCompact), 'en')}${payloadCompact.slice(0, 2000)}…`,
    );
    // Values within the limit are complete and unmarked.
    expect(screen.getByTestId('json-table-cell-1-payload').textContent).toBe('{"a":1}');
    expect(screen.getByTestId('json-table-cell-1-note').textContent).toBe('short');
    expect(screen.getByTestId('json-table-cell-0-id').textContent).toBe('1');

    // Selecting a cut cell still exposes its complete value.
    fireEvent.click(noteCell);
    expect(screen.getByTestId('json-table-cell-value').textContent).toBe(note);
    // The toolbar value has a real flex basis so it wraps to its own line instead of being
    // squeezed to a few pixels on a nearly full toolbar line (measured in a real browser).
    expect(screen.getByTestId('json-table-cell-value')).toHaveClass('min-w-0', 'grow', 'basis-48', 'truncate');
    expect(screen.getByTestId('json-table-cell-value')).not.toHaveClass('flex-1');
    fireEvent.click(screen.getByTestId('json-table-cell-0-payload'));
    expect(screen.getByTestId('json-table-cell-value').textContent).toBe(payloadCompact);
    assertNoLayoutViolations();

    const select = screen.getByTestId('inline-limit-select') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: '500' } });
    expect(screen.getByTestId('json-table-cell-0-note').textContent).toBe(
      `${noteSize}${'n'.repeat(500)}…`,
    );

    // Every row is rendered here, so the 8,000 tier is capped at 2,000 and says so.
    fireEvent.change(select, { target: { value: '8000' } });
    expect(screen.getByTestId('json-table-cell-0-note').textContent).toBe(
      `${noteSize}${'n'.repeat(2000)}…`,
    );
    expect(screen.getByTestId('inline-limit-capped')).toHaveTextContent(
      'Capped at 2,000 characters in this view',
    );
    assertNoLayoutViolations();
  });

  it('CSV table: cells and headers follow the limit instead of a fixed 288px cap', async () => {
    const longCell = 'c'.repeat(700);
    const longHeader = `header_${'h'.repeat(600)}`;
    const lines = [`id,${longHeader}`, `1,${longCell}`, '2,short'].map((text, idx) => ({
      line_number: idx,
      byte_offset: idx * 1000,
      text,
      truncated: false,
      total_line_bytes: text.length,
    }));

    const rows = lines.map((l, i) => ({record:i,line:i,byte_offset:l.byte_offset,cells:l.text.split(','),incomplete:false}));
    await renderWithI18n(<CsvTableView records={{rows,header:rows[0]}} />);
    const table = screen.getByTestId('csv-table-view');
    expect(table.querySelector('td .max-w-72, th .max-w-72')).toBeNull();
    expect(table.querySelector('td.truncate, th.truncate, td .truncate, th .truncate')).toBeNull();

    // Default 2,000: a 700-character cell and a 600+ character header are shown in full.
    const cell = screen.getByTestId('csv-cell-1-1');
    expect(cell).toHaveClass('whitespace-nowrap');
    expect(cell.textContent).toBe(longCell);
    expect(screen.queryByTestId('csv-size-1-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('csv-th-1').textContent).toBe(longHeader);
    expect(screen.getByTestId('csv-th-1')).toHaveClass('whitespace-nowrap');
    assertNoLayoutViolations();

    // 500 tier: cut, with the cell's size in front.
    fireEvent.change(screen.getByTestId('inline-limit-select'), { target: { value: '500' } });
    expect(screen.getByTestId('csv-cell-1-1').textContent).toBe(`700 B${'c'.repeat(500)}…`);
    expect(screen.getByTestId('csv-size-1-1')).toHaveAttribute(
      'title',
      'Showing the first 500 characters · full value 700 B',
    );
    expect(screen.getByTestId('csv-th-1').textContent).toBe(`${longHeader.slice(0, 500)}…`);
    expect(screen.getByTestId('csv-cell-2-1').textContent).toBe('short');
    // Selecting the cut cell still shows / copies the complete value.
    fireEvent.click(screen.getByTestId('csv-cell-1-1'));
    expect(screen.getByTestId('csv-cell-full-value').textContent).toBe(longCell);
    // The cell bar has a real flex basis: it wraps to its own toolbar line instead of being
    // squeezed narrower than its copy button (which then left the visible area).
    expect(screen.getByTestId('csv-cell-bar')).toHaveClass('min-w-0', 'grow', 'basis-64');
    expect(screen.getByTestId('csv-cell-bar')).not.toHaveClass('flex-1');
    assertNoLayoutViolations();
  });
});
