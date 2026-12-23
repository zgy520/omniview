import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CsvTableView } from '../components/text/CsvTableView';
import { useCsvWindow } from '../components/text/useCsvWindow';
import type { CsvColumnStats, CsvWindowArgs } from '../generated/text';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';

type Page = Awaited<ReturnType<typeof engineClient.textCsvWindow>>;

function row(record: number, cells: string[]) {
  return { record, line: record, byte_offset: record * 16, cells, incomplete: false };
}

function page(patch: Partial<Page> = {}): Page {
  return {
    start: 0,
    total_records: 5001,
    matched_records: 5001,
    header_matches: true,
    complete: true,
    partial: false,
    scanned_bytes: 100,
    asset_id: '1',
    skipped_oversized_records: 0,
    sort_status: 'none',
    col_stats: null,
    stats_status: 'none',
    collation: null,
    header: row(0, ['id', 'score']),
    rows: [row(1, ['1', '20'])],
    ...patch,
  };
}

function stats(patch: Partial<CsvColumnStats> = {}): CsvColumnStats {
  return {
    col_index: 1,
    non_empty: 5000,
    unique: 900,
    unique_capped: false,
    is_numeric: true,
    sum: 1000,
    avg: 0.2,
    min: 0,
    max: 999,
    number_format: 'dot_decimal',
    ambiguous: 0,
    mixed: false,
    ...patch,
  };
}

async function renderWithI18n(ui: ReactElement, locale = 'en') {
  const i18n = await initI18nWithManifest(undefined, undefined, locale);
  return render(<I18nextProvider i18n={i18n}>{ui}</I18nextProvider>);
}

describe('CSV window hook: sorts and statistics computed in the background', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
  });

  function mountHook(answer: (args: CsvWindowArgs) => Page, onSortedToTop = vi.fn()) {
    const spy = vi
      .spyOn(engineClient, 'textCsvWindow')
      .mockImplementation(async (_docId, args) => answer(args));
    const hook = renderHook(() =>
      useCsvWindow(7, true, 'UTF-8', ',', 0, 40, 'rev-1', { locale: 'zh-CN', onSortedToTop }),
    );
    return { spy, hook, onSortedToTop };
  }

  it('ignores a late bookmark window after the reader scrolls elsewhere', async () => {
    let release!: (value: Page) => void;
    const delayed = new Promise<Page>(resolve => { release = resolve; });
    const {hook, spy} = mountHook(args => page({start: args.start}));
    await waitFor(() => expect(hook.result.current.page?.start).toBe(0));
    spy.mockReturnValueOnce(delayed);
    let located!: Promise<number | false>;
    act(() => { located = hook.result.current.locate(900, () => true); });
    await waitFor(() => expect(spy.mock.calls.at(-1)?.[1].source_line).toBe(900));
    act(() => hook.result.current.setStart(300));
    await waitFor(() => expect(hook.result.current.page?.start).toBe(300));
    await act(async () => { release(page({start: 900, rows: [row(900, ['target'])]})); });
    expect(await located).toBe(false);
    expect(hook.result.current.page?.start).toBe(300);
  });

  it('keeps asking while a sort is pending and shows it from the first row once it arrives', async () => {
    let sorted = false;
    const { spy, hook, onSortedToTop } = mountHook((args) => {
      if (args.sort_col === undefined) return page();
      return sorted
        ? page({ start: args.start, sort_status: 'applied', collation: 'platform' })
        : page({ start: args.start, sort_status: 'pending' });
    });
    await waitFor(() => expect(hook.result.current.page).not.toBeNull());

    act(() => hook.result.current.changeSort({ colIndex: 1, dir: 'asc' }));
    await waitFor(() => expect(hook.result.current.page?.sort_status).toBe('pending'));
    const sortArgs = spy.mock.calls.at(-1)?.[1];
    expect(sortArgs).toMatchObject({ sort_col: 1, sort_dir: 'asc', collation_locale: 'zh-CN' });
    expect(sortArgs).not.toHaveProperty('number_format');

    // Requests go on without any change on the reader's side.
    const callsWhilePending = spy.mock.calls.length;
    await waitFor(() => expect(spy.mock.calls.length).toBeGreaterThan(callsWhilePending + 1));

    // The reader scrolls through the unsorted rows; the sort is still wanted at that position.
    act(() => hook.result.current.setStart(500));
    await waitFor(() => expect(hook.result.current.page?.start).toBe(500));
    expect(hook.result.current.page?.sort_status).toBe('pending');
    expect(onSortedToTop).not.toHaveBeenCalled();

    sorted = true;
    await waitFor(() => expect(hook.result.current.page?.sort_status).toBe('applied'));
    // Row 500 of the old order means nothing in the new one: the table starts over.
    expect(hook.result.current.start).toBe(0);
    expect(hook.result.current.page?.start).toBe(0);
    expect(onSortedToTop).toHaveBeenCalledTimes(1);

    // With the sort in place the requests stop.
    const settled = spy.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(spy.mock.calls.length).toBe(settled);

    // Scrolling a sorted table is ordinary scrolling.
    act(() => hook.result.current.setStart(300));
    await waitFor(() => expect(hook.result.current.page?.start).toBe(300));
    expect(onSortedToTop).toHaveBeenCalledTimes(1);
  });

  it('does not jump when the sort was ready at once or the reader did not scroll', async () => {
    let sorted = false;
    const { hook, onSortedToTop } = mountHook((args) => {
      if (args.sort_col === undefined) return page();
      return page({ start: args.start, sort_status: sorted ? 'applied' : 'pending' });
    });
    await waitFor(() => expect(hook.result.current.page).not.toBeNull());
    act(() => hook.result.current.changeSort({ colIndex: 1, dir: 'asc' }));
    await waitFor(() => expect(hook.result.current.page?.sort_status).toBe('pending'));
    sorted = true;
    await waitFor(() => expect(hook.result.current.page?.sort_status).toBe('applied'));
    expect(onSortedToTop).not.toHaveBeenCalled();

    // The other direction of a finished sort is ready immediately.
    act(() => hook.result.current.changeSort({ colIndex: 1, dir: 'desc' }));
    await waitFor(() => expect(hook.result.current.sort?.dir).toBe('desc'));
    act(() => hook.result.current.setStart(40));
    await waitFor(() => expect(hook.result.current.page?.start).toBe(40));
    expect(onSortedToTop).not.toHaveBeenCalled();
  });

  it('keeps asking while column statistics are pending and stops when they are ready', async () => {
    let ready = false;
    const { spy, hook } = mountHook((args) => {
      if (args.stats_col === undefined) return page();
      return ready
        ? page({ stats_status: 'ready', col_stats: stats() })
        : page({ stats_status: 'pending' });
    });
    await waitFor(() => expect(hook.result.current.page).not.toBeNull());
    act(() => hook.result.current.setStatsCol(1));
    await waitFor(() => expect(hook.result.current.page?.stats_status).toBe('pending'));
    const callsWhilePending = spy.mock.calls.length;
    await waitFor(() => expect(spy.mock.calls.length).toBeGreaterThan(callsWhilePending + 1));
    // Statistics alone say nothing about text order, so no locale is sent.
    expect(spy.mock.calls.at(-1)?.[1]).not.toHaveProperty('collation_locale');

    ready = true;
    await waitFor(() => expect(hook.result.current.page?.col_stats?.non_empty).toBe(5000));
    const settled = spy.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(spy.mock.calls.length).toBe(settled);
  });

  it('sends the chosen number format and restarts a sorted table only', async () => {
    const { spy, hook } = mountHook((args) =>
      page({
        start: args.start,
        sort_status: args.sort_col === undefined ? 'none' : 'applied',
      }),
    );
    await waitFor(() => expect(hook.result.current.page).not.toBeNull());

    act(() => hook.result.current.setStart(200));
    await waitFor(() => expect(hook.result.current.page?.start).toBe(200));
    act(() => hook.result.current.changeNumberFormat('comma_decimal'));
    await waitFor(() =>
      expect(spy.mock.calls.at(-1)?.[1]).toMatchObject({ number_format: 'comma_decimal', start: 200 }),
    );
    expect(hook.result.current.start).toBe(200);

    act(() => hook.result.current.changeSort({ colIndex: 1, dir: 'asc' }));
    act(() => hook.result.current.setStart(200));
    await waitFor(() => expect(hook.result.current.page?.start).toBe(200));
    act(() => hook.result.current.changeNumberFormat('dot_decimal'));
    await waitFor(() =>
      expect(spy.mock.calls.at(-1)?.[1]).toMatchObject({ number_format: 'dot_decimal', start: 0 }),
    );

    act(() => hook.result.current.changeNumberFormat('auto'));
    await waitFor(() => expect(spy.mock.calls.at(-1)?.[1]).not.toHaveProperty('number_format'));
  });
});

describe('CSV table: number formats and notices', () => {
  const header = row(0, ['item', 'amount']);
  const euro = [
    row(1, ['a', '1.234,56']),
    row(2, ['b', '2,5']),
    row(3, ['c', '10']),
    row(4, ['d', '1.000']),
  ];

  it('reads the rows on screen with the chosen format when no engine drives the table', async () => {
    await renderWithI18n(<CsvTableView records={{ header, rows: euro }} />);
    const order = () =>
      screen
        .getAllByTestId(/^csv-cell-\d+-0$/)
        .map((cell) => cell.textContent);
    const select = screen.getByTestId('csv-number-format-select') as HTMLSelectElement;
    expect(select.value).toBe('auto');
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual([
      'Auto',
      '1,234.56',
      '1.234,56',
    ]);

    // Auto: the decimal comma in `2,5` decides the column, so 1.000 is a thousand.
    fireEvent.click(screen.getByTestId('csv-th-1'));
    expect(order()).toEqual(['b', 'c', 'd', 'a']);
    expect(screen.getByTestId('csv-col-stats')).toHaveTextContent('Sum 2,247.06');
    expect(screen.queryByTestId('csv-number-format-notice')).not.toBeInTheDocument();

    // Read with a decimal point, 1.000 is one and the two comma values are text.
    fireEvent.change(select, { target: { value: 'dot_decimal' } });
    expect(order()).toEqual(['d', 'c', 'a', 'b']);
    expect(screen.getByTestId('csv-col-stats')).not.toHaveTextContent('Sum');

    fireEvent.change(select, { target: { value: 'comma_decimal' } });
    expect(order()).toEqual(['b', 'c', 'd', 'a']);
  });

  it('says how many values it would not guess, and why', async () => {
    const guess = [row(1, ['a', '1,234']), row(2, ['b', '5,678']), row(3, ['c', '12'])];
    const view = await renderWithI18n(<CsvTableView records={{ header, rows: guess }} />);
    fireEvent.click(screen.getByTestId('csv-th-1'));
    expect(screen.getByTestId('csv-number-format-notice')).toHaveTextContent(
      '2 value(s) such as 1,234 not counted as numbers. Choose a number format.',
    );
    // The reader's choice settles it.
    fireEvent.change(screen.getByTestId('csv-number-format-select'), {
      target: { value: 'dot_decimal' },
    });
    expect(screen.queryByTestId('csv-number-format-notice')).not.toBeInTheDocument();
    expect(screen.getByTestId('csv-col-stats')).toHaveTextContent('Sum 6,924');
    view.unmount();

    const mixed = [row(1, ['a', '1,234.5']), row(2, ['b', '1.234,5']), row(3, ['c', '1,234'])];
    await renderWithI18n(<CsvTableView records={{ header, rows: mixed }} />);
    fireEvent.click(screen.getByTestId('csv-th-1'));
    expect(screen.getByTestId('csv-number-format-notice')).toHaveTextContent(
      'This column mixes 1,234.56 and 1.234,56. 1 value(s) not counted. Choose a number format.',
    );
  });

  it('shows what the engine reports: pending statistics, its notices and the collation used', async () => {
    const onNumberFormatChange = vi.fn();
    const view = (props: Partial<Parameters<typeof CsvTableView>[0]>) => (
      <CsvTableView
        records={{ header, rows: euro }}
        totalLines={1_000_001}
        sortState={{ colIndex: 1, dir: 'asc' }}
        onSortChange={vi.fn()}
        onSelectStatsCol={vi.fn()}
        numberFormat="auto"
        onNumberFormatChange={onNumberFormatChange}
        {...props}
      />
    );
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>{view({ sortStatus: 'pending', statsStatus: 'pending' })}</I18nextProvider>,
    );
    const show = (props: Partial<Parameters<typeof CsvTableView>[0]>) =>
      rerender(<I18nextProvider i18n={i18n}>{view(props)}</I18nextProvider>);

    // Nothing is selected yet, so there are no statistics to wait for.
    expect(screen.queryByTestId('csv-stats-pending')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('csv-cell-1-1'));
    expect(screen.getByTestId('csv-stats-pending')).toHaveTextContent('Calculating column…');
    // Until they arrive the figures are those of the rows on screen, and say so.
    expect(screen.getByTestId('csv-col-stats-scope')).toBeInTheDocument();
    expect(screen.getByTestId('csv-sort-status-badge')).toHaveTextContent('Sorting full file…');
    expect(screen.queryByTestId('csv-sort-collation-badge')).not.toBeInTheDocument();

    show({
      sortStatus: 'applied',
      collation: 'fallback',
      statsStatus: 'ready',
      externalColStats: stats({ is_numeric: false, ambiguous: 37, non_empty: 1_000_000 }),
    });
    expect(screen.queryByTestId('csv-stats-pending')).not.toBeInTheDocument();
    expect(screen.queryByTestId('csv-col-stats-scope')).not.toBeInTheDocument();
    expect(screen.getByTestId('csv-number-format-notice')).toHaveTextContent('37 value(s) such as 1,234');
    expect(screen.getByTestId('csv-sort-collation-badge')).toHaveTextContent('Not in language order');

    show({
      sortStatus: 'applied',
      collation: 'platform',
      statsStatus: 'ready',
      externalColStats: stats({ mixed: true, ambiguous: 4, is_numeric: false }),
    });
    expect(screen.queryByTestId('csv-sort-collation-badge')).not.toBeInTheDocument();
    expect(screen.getByTestId('csv-number-format-notice')).toHaveTextContent('This column mixes');

    // A sort of numbers reports no collation at all.
    show({ sortStatus: 'applied', collation: null, statsStatus: 'ready', externalColStats: stats() });
    expect(screen.queryByTestId('csv-sort-collation-badge')).not.toBeInTheDocument();
    expect(screen.queryByTestId('csv-number-format-notice')).not.toBeInTheDocument();

    // The choice goes to whoever drives the table; the table does not keep one of its own.
    fireEvent.change(screen.getByTestId('csv-number-format-select'), {
      target: { value: 'comma_decimal' },
    });
    expect(onNumberFormatChange).toHaveBeenCalledWith('comma_decimal');
    expect((screen.getByTestId('csv-number-format-select') as HTMLSelectElement).value).toBe('auto');
  });
});
