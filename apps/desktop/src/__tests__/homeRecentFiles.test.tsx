import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';
import { HomeRecentFiles } from '../components/home/HomeRecentFiles';
import { initI18nWithManifest } from '../i18n';
import type { RecentFileSummary } from '../types/core';

function recent(name: string, index: number): RecentFileSummary {
  return {
    file_id: `id-${index}`, local_uri: `file:///docs/${index}/${encodeURIComponent(name)}`,
    display_name: name, mime_or_ext: '', file_size: null, last_opened_at: 100 - index,
  };
}

async function renderRecent(names: string[]) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  const files = names.map(recent);
  const actions = { onOpen: vi.fn(), onClear: vi.fn(), onRemove: vi.fn(), onReveal: vi.fn(), onContextMenu: vi.fn() };
  const view = (rows: RecentFileSummary[]) => (
    <I18nextProvider i18n={i18n}>
      <HomeRecentFiles files={rows} locale="en" {...actions} />
    </I18nextProvider>
  );
  const { rerender } = render(view(files));
  const input = screen.getByRole('searchbox');
  const format = screen.getByRole('combobox');
  const list = within(screen.getByRole('list'));
  const search = (value: string) => fireEvent.change(input, { target: { value } });
  const select = (value: string) => fireEvent.change(format, { target: { value } });
  return { ...actions, files, input, format, list, search, select, update: (rows: RecentFileSummary[]) => rerender(view(rows)) };
}

describe('home recent files', () => {
  it('expands the preview and combines format and name over all loaded records', async () => {
    const names = Array.from({ length: 97 }, (_, n) => `preview-${n}.png`);
    const { list, format, select, search, onClear, input } = await renderRecent([
      ...names, 'budget.xlsx', 'notes.pdf', 'Budget 2026.pdf',
    ]);
    expect(list.getAllByRole('listitem')).toHaveLength(12);
    expect(within(format).getAllByRole('option')).toHaveLength(4);
    expect(within(format).getByText('PDF (2)')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Show all 100 recent files'));
    expect(list.getAllByRole('listitem')).toHaveLength(100);
    fireEvent.click(screen.getByText('Collapse list'));
    expect(list.queryByText('Budget 2026.pdf')).not.toBeInTheDocument();
    search('budget');
    expect(list.getAllByRole('listitem')).toHaveLength(2);
    select('pdf');
    expect(screen.getByRole('status')).toHaveTextContent('1 match in 100 recent files');
    expect(list.getByText('Budget 2026.pdf')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Clear search text'));
    expect(input).toHaveFocus();
    expect(format).toHaveValue('pdf');
    expect(list.getAllByRole('listitem')).toHaveLength(2);
    fireEvent.click(screen.getByText('Reset filters'));
    expect(format).toHaveValue('all');
    expect(list.getAllByRole('listitem')).toHaveLength(12);
    expect(onClear).not.toHaveBeenCalled();
  });

  it('keeps typing focus, ignores composition and opens the selected URI even for duplicate names', async () => {
    const { list, search, input, files, onOpen, select, format } = await renderRecent(['a.pdf', 'a.pdf', 'b.txt']);
    act(() => input.focus());
    search('a.');
    const rows = list.getAllByRole('listitem');
    const scroll = vi.fn();
    rows[1].scrollIntoView = scroll;
    fireEvent.keyDown(input, { key: 'ArrowDown', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    expect(input).toHaveValue('a.');
    expect(scroll).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onOpen).toHaveBeenLastCalledWith(files[0].local_uri);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input).toHaveFocus();
    expect(scroll).toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onOpen).toHaveBeenLastCalledWith(files[1].local_uri);
    select('pdf');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onOpen).toHaveBeenLastCalledWith(files[0].local_uri);
    const buttons = list.getAllByRole('button', { name: 'a.pdf' });
    fireEvent.keyDown(buttons[1], { key: 'ArrowUp' });
    expect(buttons[0]).toHaveFocus();
    fireEvent.keyDown(buttons[0], { key: 'Escape' });
    expect(input).toHaveValue('');
    expect(input).toHaveFocus();
    expect(format).toHaveValue('all');
  });

  it('keeps actions bound to filtered URIs and never opens a stale or unrelated result after removal', async () => {
    const { input, list, select, files, update, onOpen, onRemove, onReveal, onContextMenu } =
      await renderRecent(['note.txt', 'one.log', 'two.log.gz']);
    select('log');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    const last = within(list.getAllByRole('listitem')[1]);
    fireEvent.contextMenu(last.getByText('two.log.gz'));
    expect(onContextMenu).toHaveBeenCalledWith(expect.anything(), files[2].local_uri);
    fireEvent.click(last.getByTitle('Open Containing Folder'));
    expect(onReveal).toHaveBeenCalledWith(files[2].local_uri);
    fireEvent.click(last.getByLabelText('Remove from Recent'));
    expect(onRemove).toHaveBeenCalledWith(files[2].local_uri);
    update(files.slice(0, 2));
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onOpen).toHaveBeenCalledWith(files[1].local_uri);
    update(files.slice(0, 1));
    expect(screen.getByRole('status')).toHaveTextContent('No matches in 1 recent file');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(list.queryByRole('listitem')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Reset filters'));
    expect(list.getByText('note.txt')).toBeInTheDocument();
  });
});
