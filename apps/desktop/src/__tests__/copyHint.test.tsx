import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigStructuredView } from '../components/text/ConfigStructuredView';
import { CsvTableView } from '../components/text/CsvTableView';
import { IgnoreRulesView } from '../components/text/IgnoreRulesView';
import { JsonArrayTable } from '../components/text/json/JsonArrayTable';
import { LargeJsonTreeView } from '../components/text/json/LargeJsonTreeView';
import { JsonTreeView } from '../components/text/JsonTreeView';
import { parseJsonLosslessTolerant } from '../components/text/utils/jsonAst';
import { XmlTreeView } from '../components/text/XmlTreeView';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';

const noop = () => {};
const rows = parseJsonLosslessTolerant('[{"id":1}]');
if (!rows.ok) throw new Error('fixture must parse');
const arrayNode = rows.root;
const text = { loading: false, tooLarge: false, fontSize: 13, onSwitchToSource: noop, onJumpToSourceLine: noop };
const click = (id: string) => fireEvent.click(screen.getByTestId(id));
const csvRow = (record: number, cell: string) =>
  ({ record, line: record, byte_offset: record * 100, cells: [cell], incomplete: false });

const views: [string, () => ReactElement, () => void][] = [
  ['JSON tree', () => <JsonTreeView docId={1} fileSize={9} rawJson={'{"id":1}'} {...text} />, () => {
    click('json-copy-menu-btn');
    click('json-copy-minify-btn');
  }],
  ['large JSON tree', () => <LargeJsonTreeView docId={2} fileSize={9_000_000} fontSize={13} onSwitchToSource={noop} />,
    () => click('lazy-copy-path-$.id')],
  ['JSON table', () => <JsonArrayTable arrayNode={arrayNode} titlePath="$" onBackToTree={noop} />, () => {
    click('json-table-cell-0-id');
    click('json-table-copy-cell-btn');
  }],
  ['config', () => <ConfigStructuredView format="ini" rawText={'name=demo\n'} {...text} />,
    () => click('cfg-copy-path-0')],
  ['ignore rules', () => <IgnoreRulesView rawText={'dist/\n'} {...text} />,
    () => fireEvent.click(screen.getAllByText(/^(Copy|Copied)/)[0])],
  ['XML tree', () => <XmlTreeView rawText="<a><b/></a>" {...text} />, () => click('xml-copy-xpath-btn')],
  ['CSV table', () => <CsvTableView records={{ header: csvRow(0, 'h'), rows: [csvRow(1, 'abc')] }} />, () => {
    click('csv-cell-1-0');
    click('csv-cell-copy-btn');
  }],
];

const hint = () => screen.queryAllByText(/Copied/).length > 0;
const failedHint = () => screen.queryAllByText('Copy failed').length > 0;
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const settle = () => act(async () => {});

describe('copy hint of the structured text views', () => {
  beforeEach(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    vi.spyOn(engineClient, 'textJsonInspectChildren').mockResolvedValue({
      container_kind: 'object', start_byte: 0, end_byte: 9, offset: 0, has_more: false, is_jsonl: false, error: null,
      children: [{ key: 'id', index: 0, kind: 'number', start_byte: 6, end_byte: 7, preview: '1' }],
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function mount(view: () => ReactElement) {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const result = render(<I18nextProvider i18n={i18n}>{view()}</I18nextProvider>);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    return result;
  }

  it.each(views)('%s: closing the view leaves no timer behind', async (_name, view, copy) => {
    const { unmount } = await mount(view);
    copy();
    await settle();
    expect(hint()).toBe(true);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(views)('%s: copying again restarts the hint, which then goes away', async (_name, view, copy) => {
    await mount(view);
    copy();
    await settle();
    wait(1000);
    copy();
    await settle();
    wait(1000); // Past the end of the first hint, not of the second.
    expect(hint()).toBe(true);
    wait(600);
    expect(hint()).toBe(false);
  });

  it.each(views)('%s: only a copy that happened is reported as one (D3)', async (_name, view, copy) => {
    const { unmount } = await mount(view);
    // Nothing is claimed while the clipboard has not answered.
    let refuse!: (reason: Error) => void;
    vi.mocked(navigator.clipboard.writeText).mockReturnValueOnce(
      new Promise((_resolve, reject) => { refuse = reject; }),
    );
    copy();
    await settle();
    expect([hint(), failedHint()]).toEqual([false, false]);
    refuse(new Error('denied'));
    await settle();
    expect([hint(), failedHint()]).toEqual([false, true]);

    // The same selection can be tried again.
    copy();
    await settle();
    expect([hint(), failedHint()]).toEqual([true, false]);

    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    copy();
    await settle();
    expect([hint(), failedHint()]).toEqual([false, true]);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a slow copy does not speak for the one after it, nor for a closed view', async () => {
    const { unmount } = await mount(views[5][1]);
    const answers: { ok: () => void; no: () => void }[] = [];
    vi.mocked(navigator.clipboard.writeText).mockImplementation(
      () => new Promise((resolve, reject) => { answers.push({ ok: resolve, no: () => reject(new Error()) }); }),
    );
    click('xml-copy-xpath-btn');
    await settle();
    click('xml-copy-xpath-btn');
    await settle();
    answers[1].no();
    await settle();
    answers[0].ok();
    await settle();
    expect([hint(), failedHint()]).toEqual([false, true]);
    click('xml-copy-xpath-btn');
    await settle();
    unmount();
    answers[2].ok();
    await settle();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['same view', 'other pane', 'closed view', 'changed document'] as const)(
    'a delayed JSON value cannot overwrite a newer copy or outlive its view (%s)', async (scenario) => {
      let resolveRead!: (slice: { content: string; truncated: boolean }) => void;
      vi.spyOn(engineClient, 'textJsonReadNode').mockReturnValue(
        new Promise((resolve) => { resolveRead = resolve as typeof resolveRead; }),
      );
      const panes = (revision: number) => <>
        <LargeJsonTreeView docId={2} fileSize={9_000_000} fontSize={13} onSwitchToSource={noop} contentRevision={revision} />
        <CsvTableView records={{ header: csvRow(0, 'h'), rows: [csvRow(1, 'new')] }} />
      </>;
      const i18n = await initI18nWithManifest(undefined, undefined, 'en');
      const ui = (revision: number) => <I18nextProvider i18n={i18n}>{panes(revision)}</I18nextProvider>;
      const { unmount, rerender } = render(ui(0));
      await settle();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      click('lazy-copy-val-$.id');
      expect(engineClient.textJsonReadNode).toHaveBeenCalledOnce();
      if (scenario === 'same view') click('lazy-copy-path-$.id');
      else if (scenario === 'other pane') {
        click('csv-cell-1-0');
        click('csv-cell-copy-btn');
      } else if (scenario === 'changed document') rerender(ui(1));
      else unmount();
      await settle();
      await act(async () => { resolveRead({ content: '1', truncated: false }); });
      if (scenario === 'closed view' || scenario === 'changed document') {
        expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      } else {
        expect(vi.mocked(navigator.clipboard.writeText).mock.calls).toEqual([[scenario === 'same view' ? '$.id' : 'new']]);
        expect([hint(), failedHint()]).toEqual([true, false]);
      }
    },
  );

  it('writes a delayed JSON value when the copy is still current', async () => {
    let settle!: (slice: { content: string; truncated: boolean }) => void;
    vi.spyOn(engineClient, 'textJsonReadNode').mockReturnValue(
      new Promise((resolve) => { settle = resolve as typeof settle; }),
    );
    const { unmount } = await mount(views[1][1]);
    click('lazy-copy-val-$.id');
    await act(async () => { settle({ content: '1', truncated: false }); });
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('1');
    expect(hint()).toBe(true);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
