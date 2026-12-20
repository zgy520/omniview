import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TextDiffPicker, TextDiffView } from '../components/text/TextDiffView';
import type { DiffRow } from '../generated/text';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';

type Page = Awaited<ReturnType<typeof engineClient.textDiffWindow>>;

function row(patch: Partial<DiffRow> = {}): DiffRow {
  return {
    kind: 'equal',
    left_line_no: 0,
    right_line_no: 0,
    left_text: 'same',
    right_text: 'same',
    left_truncated: false,
    right_truncated: false,
    ...patch,
  };
}

function page(patch: Partial<Page> = {}): Page {
  return {
    status: 'ok',
    start: 0,
    total_rows: 3,
    left_lines: 3,
    right_lines: 3,
    edit_distance: 2,
    added: 1,
    removed: 1,
    unchanged: 2,
    truncated_left: false,
    truncated_right: false,
    partial_fallback: false,
    asset_id: '1',
    change_starts: [1],
    inline_spans: [{ row: 1, left: [{ start: 3, end: 4 }], right: [{ start: 3, end: 4 }] }],
    rows: [
      row(),
      row({
        kind: 'change',
        left_line_no: 1,
        right_line_no: 1,
        left_text: 'a😀bXc',
        right_text: 'a😀bYc',
      }),
      row({ left_line_no: 2, right_line_no: 2, left_text: 'tail', right_text: 'tail' }),
    ],
    ...patch,
  };
}

async function renderWithI18n(ui: ReactElement) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  return render(<I18nextProvider i18n={i18n}>{ui}</I18nextProvider>);
}

function mockDiff(answer: (start: number) => Page) {
  return vi.spyOn(engineClient, 'textDiffWindow').mockImplementation(async (_docId, args) => {
    if (args.close) return page({ total_rows: 0, rows: [], asset_id: '' });
    return answer(args.start ?? 0);
  });
}

describe('TXT-04 read-only text diff view', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
  });

  it('renders side-by-side rows, inline highlights and stats with no write-back controls', async () => {
    mockDiff(() => page());
    await renderWithI18n(
      <TextDiffView docId={7} leftTitle="a.txt" rightUri="file:///b.txt" rightTitle="b.txt" onExit={() => {}} />,
    );
    await waitFor(() => expect(screen.getAllByTestId('diff-row')).toHaveLength(3));
    expect(screen.getByTestId('diff-stats').textContent).toContain('+1');
    expect(screen.getAllByTestId('diff-inline-span').map((el) => el.textContent)).toEqual(['X', 'Y']);
    // Read-only bottom line: no merge/edit/save/apply affordance anywhere.
    const labels = screen.getAllByRole('button').map((b) => b.textContent ?? '');
    expect(labels.join(' ')).not.toMatch(/merge|apply|save|edit|overwrite/i);
    // Unified mode splits the change row into - / + lines.
    fireEvent.click(screen.getByTestId('diff-mode-unified-btn'));
    expect(screen.getAllByTestId('diff-row')).toHaveLength(4);
  });

  it('shows too_large, partial and binary banners', async () => {
    mockDiff(() =>
      page({ status: 'too_large', truncated_left: true, partial_fallback: true }),
    );
    const { unmount } = await renderWithI18n(
      <TextDiffView docId={7} leftTitle="a" rightUri="file:///b" rightTitle="b" onExit={() => {}} />,
    );
    await waitFor(() => expect(screen.getByTestId('diff-too-large-banner')).toBeTruthy());
    expect(screen.getByTestId('diff-partial-banner')).toBeTruthy();
    unmount();

    mockDiff(() => page({ status: 'binary_rejected', total_rows: 0, rows: [], change_starts: [] }));
    await renderWithI18n(
      <TextDiffView docId={7} leftTitle="a" rightUri="file:///b" rightTitle="b" onExit={() => {}} />,
    );
    await waitFor(() => expect(screen.getByTestId('diff-binary-banner')).toBeTruthy());
  });

  it('navigates to the next change window and releases the index on unmount', async () => {
    const spy = mockDiff((start) =>
      page({ start, total_rows: 900, change_starts: [250, 700] }),
    );
    const { unmount } = await renderWithI18n(
      <TextDiffView docId={7} leftTitle="a" rightUri="file:///b" rightTitle="b" onExit={() => {}} />,
    );
    await waitFor(() => expect(screen.getAllByTestId('diff-row')).toHaveLength(3));
    fireEvent.click(screen.getByTestId('diff-next-change-btn'));
    await waitFor(() =>
      expect(spy.mock.calls.some(([, args]) => args.start === 250)).toBe(true),
    );
    unmount();
    await waitFor(() =>
      expect(spy.mock.calls.some(([, args]) => args.close === true)).toBe(true),
    );
  });

  it('cancellable loading state', async () => {
    vi.spyOn(engineClient, 'textDiffWindow').mockImplementation(
      (_docId, args, _id, signal) =>
        new Promise<Page>((_resolve, reject) => {
          if (args.close) {
            reject(new Error('closed'));
            return;
          }
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    await renderWithI18n(
      <TextDiffView docId={7} leftTitle="a" rightUri="file:///b" rightTitle="b" onExit={() => {}} />,
    );
    await waitFor(() => expect(screen.getByTestId('diff-loading-banner')).toBeTruthy());
    fireEvent.click(screen.getByTestId('diff-cancel-btn'));
    await waitFor(() => expect(screen.getByTestId('diff-cancelled-banner')).toBeTruthy());
    expect(engineClient.requestCancel).toHaveBeenCalled();
  });

  it('long lines truncate inside a min-w-0 cell (layout guard)', async () => {
    const long = 'x'.repeat(5000);
    mockDiff(() =>
      page({
        rows: [
          row({
            kind: 'change',
            left_text: long,
            right_text: long,
            left_truncated: true,
            right_truncated: true,
          }),
        ],
        total_rows: 1,
        inline_spans: [],
      }),
    );
    await renderWithI18n(
      <TextDiffView docId={7} leftTitle="a" rightUri="file:///b" rightTitle="b" onExit={() => {}} />,
    );
    await waitFor(() => expect(screen.getAllByTestId('diff-row')).toHaveLength(1));
    const cell = screen.getByTestId('diff-row').firstElementChild as HTMLElement;
    expect(cell.className).toContain('min-w-0');
  });

  it('picker lists open tabs and the file choice', async () => {
    const onPick = vi.fn();
    await renderWithI18n(
      <TextDiffPicker
        tabs={[{ uri: 'memory://ephemeral/clip/clipboard.txt', title: 'clipboard.txt' }]}
        onPick={onPick}
        onPickFile={() => {}}
        onClose={() => {}}
      />,
    );
    expect(screen.getByTestId('diff-pick-file-btn')).toBeTruthy();
    fireEvent.click(screen.getByTestId('diff-pick-tab-btn'));
    expect(onPick).toHaveBeenCalledWith({
      uri: 'memory://ephemeral/clip/clipboard.txt',
      title: 'clipboard.txt',
    });
  });
});
