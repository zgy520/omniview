import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import { applyLocaleToDocument, defaultManifest, initI18nWithManifest } from '../i18n';
import { isBlockLocked, withBlockLocked } from '../components/canvas/blockSchemas';
import { NotesSidebarTree } from '../components/canvas/NotesSidebarTree';
import { RichTextBlock } from '../components/canvas/blocks/RichTextBlock';
import type { NotesTreeSnapshot } from '../generated/core';
import { pointerDrag } from './support/pointerDrag';

async function renderWithI18n(ui: React.ReactElement, locale = 'en') {
  const instance = await initI18nWithManifest(undefined, undefined, locale);
  applyLocaleToDocument(defaultManifest, locale);
  return render(<I18nextProvider i18n={instance}>{ui}</I18nextProvider>);
}

describe('P2-22 block lock helpers', () => {
  it('toggles locked losslessly and preserves unknown plugin payload fields', () => {
    const raw = JSON.stringify({
      text: 'keep me',
      customPluginField: { nested: [1, 2, 3] },
    });
    expect(isBlockLocked(raw)).toBe(false);

    const locked = withBlockLocked(raw, true);
    expect(isBlockLocked(locked)).toBe(true);
    expect(JSON.parse(locked)).toMatchObject({
      text: 'keep me',
      customPluginField: { nested: [1, 2, 3] },
      locked: true,
    });

    const unlocked = withBlockLocked(locked, false);
    expect(isBlockLocked(unlocked)).toBe(false);
    expect(JSON.parse(unlocked)).toEqual({
      text: 'keep me',
      customPluginField: { nested: [1, 2, 3] },
    });
  });

  it('handles malformed JSON safely', () => {
    expect(isBlockLocked('not-json')).toBe(false);
    expect(isBlockLocked(withBlockLocked('not-json', true))).toBe(true);
  });
});

describe('P2-22 NotesSidebarTree organization, search, and trash', () => {
  const tree: NotesTreeSnapshot = {
    notebooks: [
      { id: 'nb-1', title: 'Work', sort_order: 0, updated_at: 1700000000000 },
      { id: 'nb-2', title: 'Personal', sort_order: 1, updated_at: 1700000000000 },
    ],
    sections: [
      { id: 'sec-1', notebook_id: 'nb-1', title: 'Alpha', sort_order: 0, updated_at: 1700000000000 },
      { id: 'sec-2', notebook_id: 'nb-1', title: 'Beta', sort_order: 1, updated_at: 1700000000000 },
    ],
    pages: [
      { id: 'pg-1', section_id: 'sec-1', title: 'First Page', sort_order: 0, updated_at: 1700000000000 },
      { id: 'pg-2', section_id: 'sec-1', title: 'Second Page', sort_order: 1, updated_at: 1700000000000 },
    ],
  };

  it('searches across the active notebook and forwards clicked hits', async () => {
    const onSearchNotebook = vi.fn(async () => [
      {
        notebook_id: 'nb-1',
        notebook_title: 'Notebook',
        page_id: 'pg-2',
        section_id: 'sec-1',
        section_title: 'Alpha',
        page_title: 'Second Page',
        block_id: 'blk-42',
        snippet: 'Quarterly milestone target',
      },
    ]);
    const onSelectSearchHit = vi.fn();

    await renderWithI18n(
      <NotesSidebarTree
        tree={tree}
        activePageId="pg-1"
        onSelectPage={vi.fn()}
        onCreateNotebook={vi.fn()}
        onRenameNotebook={vi.fn()}
        onDeleteNotebook={vi.fn()}
        onCreateSection={vi.fn()}
        onRenameSection={vi.fn()}
        onDeleteSection={vi.fn()}
        onCreatePage={vi.fn()}
        onRenamePage={vi.fn()}
        onDeletePage={vi.fn()}
        onSearchNotebook={onSearchNotebook}
        onSelectSearchHit={onSelectSearchHit}
      />,
    );

    const input = screen.getByTestId('notes-notebook-search-input');
    fireEvent.change(input, { target: { value: 'milestone' } });

    await waitFor(() => {
      expect(onSearchNotebook).toHaveBeenCalledWith('nb-1', 'milestone');
    });
    const hit = await screen.findByTestId('notes-notebook-search-hit');
    fireEvent.click(hit);
    expect(onSelectSearchHit).toHaveBeenCalledWith(
      expect.objectContaining({ page_id: 'pg-2', block_id: 'blk-42' }),
    );
  });

  it('opens recycle bin modal and restores soft-deleted items', async () => {
    const onLoadTrash = vi.fn(async () => [
      {
        kind: 'page' as const,
        id: 'pg-trash',
        title: 'Deleted Note',
        parent_title: 'Alpha',
        deleted_at_hlc: '0009:0:dev-1',
        updated_at: 1700000000000,
      },
    ]);
    const onRestoreTrashItem = vi.fn(async () => {});

    await renderWithI18n(
      <NotesSidebarTree
        tree={tree}
        activePageId="pg-1"
        onSelectPage={vi.fn()}
        onCreateNotebook={vi.fn()}
        onRenameNotebook={vi.fn()}
        onDeleteNotebook={vi.fn()}
        onCreateSection={vi.fn()}
        onRenameSection={vi.fn()}
        onDeleteSection={vi.fn()}
        onCreatePage={vi.fn()}
        onRenamePage={vi.fn()}
        onDeletePage={vi.fn()}
        onLoadTrash={onLoadTrash}
        onRestoreTrashItem={onRestoreTrashItem}
      />,
    );

    fireEvent.click(screen.getByTestId('notes-trash-open-btn'));
    expect(await screen.findByTestId('notes-trash-modal')).toBeInTheDocument();
    const restoreBtn = await screen.findByTestId('notes-trash-restore-pg-trash');
    fireEvent.click(restoreBtn);

    await waitFor(() => {
      expect(onRestoreTrashItem).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'pg-trash', kind: 'page' }),
      );
    });
  });

  describe('recently deleted tells a failure from an empty list (D6)', () => {
    const item = (id: string) => ({
      kind: 'page' as const, id, title: id, parent_title: null, deleted_at_hlc: '1', updated_at: 1,
    });
    type Items = ReturnType<typeof item>[];
    const mountTrash = (props: Partial<React.ComponentProps<typeof NotesSidebarTree>>) =>
      renderWithI18n(
        <NotesSidebarTree
          tree={tree}
          activePageId="pg-1"
          onSelectPage={vi.fn()}
          onCreateNotebook={vi.fn()}
          onRenameNotebook={vi.fn()}
          onDeleteNotebook={vi.fn()}
          onCreateSection={vi.fn()}
          onRenameSection={vi.fn()}
          onDeleteSection={vi.fn()}
          onCreatePage={vi.fn()}
          onRenamePage={vi.fn()}
          onDeletePage={vi.fn()}
          onEmptyTrash={vi.fn()}
          {...props}
        />,
      );
    const openTrash = () => fireEvent.click(screen.getByTestId('notes-trash-open-btn'));

    it('offers a retry after a failed read, which can then turn out empty', async () => {
      const onLoadTrash = vi.fn<() => Promise<Items>>()
        .mockRejectedValueOnce(new Error('db'))
        .mockResolvedValueOnce([item('kept')])
        .mockResolvedValueOnce([]);
      await mountTrash({ onLoadTrash });
      openTrash();
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not read');
      expect(screen.queryByText('Recycle bin is empty')).not.toBeInTheDocument();
      expect(screen.queryByTestId('notes-trash-empty-btn')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('notes-trash-retry'));
      expect(await screen.findByTestId('notes-trash-item-kept')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      fireEvent.keyDown(screen.getByTestId('notes-trash-modal'), { key: 'Escape' });
      openTrash();
      expect(await screen.findByText('Recycle bin is empty')).toBeInTheDocument();
    });

    it('ignores the answer to an earlier opening', async () => {
      const answers: { give: (items: Items) => void; fail: () => void }[] = [];
      await mountTrash({
        onLoadTrash: () => new Promise((resolve, reject) => {
          answers.push({ give: resolve, fail: () => reject(new Error('late')) });
        }),
      });
      for (let i = 0; i < 3; i += 1) {
        openTrash();
        if (i < 2) fireEvent.keyDown(screen.getByTestId('notes-trash-modal'), { key: 'Escape' });
      }
      await act(async () => answers[0]!.give([item('old')]));
      expect(screen.queryByTestId('notes-trash-item-old')).not.toBeInTheDocument();
      await act(async () => answers[2]!.give([item('new')]));
      await act(async () => answers[1]!.fail());
      expect(screen.getAllByTestId(/^notes-trash-item-/)).toHaveLength(1);
      expect(screen.getByTestId('notes-trash-item-new')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('keeps an entry that could not be restored', async () => {
      const onRestoreTrashItem = vi.fn().mockRejectedValueOnce(new Error('db')).mockResolvedValueOnce(undefined);
      await mountTrash({ onLoadTrash: async () => [item('one')], onRestoreTrashItem });
      openTrash();
      fireEvent.click(await screen.findByTestId('notes-trash-restore-one'));
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not restore');
      expect(screen.getByTestId('notes-trash-item-one')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('notes-trash-restore-one'));
      await waitFor(() => expect(screen.queryByTestId('notes-trash-item-one')).not.toBeInTheDocument());
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  it('exposes duplicate, reorder, and move actions in page context menu', async () => {
    const onDuplicatePage = vi.fn();
    const onReorderPages = vi.fn();
    const onReorderSections = vi.fn();
    const onMovePage = vi.fn();

    await renderWithI18n(
      <NotesSidebarTree
        tree={tree}
        activePageId="pg-1"
        onSelectPage={vi.fn()}
        onCreateNotebook={vi.fn()}
        onRenameNotebook={vi.fn()}
        onDeleteNotebook={vi.fn()}
        onCreateSection={vi.fn()}
        onRenameSection={vi.fn()}
        onDeleteSection={vi.fn()}
        onCreatePage={vi.fn()}
        onRenamePage={vi.fn()}
        onDeletePage={vi.fn()}
        onDuplicatePage={onDuplicatePage}
        onReorderSections={onReorderSections}
        onReorderPages={onReorderPages}
        onMovePage={onMovePage}
      />,
    );

    const pageBtn = screen.getByTestId('notes-page-item-pg-1');
    fireEvent.contextMenu(pageBtn);
    fireEvent.click(screen.getByTestId('notes-ctx-duplicate-page'));
    expect(onDuplicatePage).toHaveBeenCalledWith(expect.objectContaining({ id: 'pg-1' }));

    fireEvent.contextMenu(pageBtn);
    fireEvent.click(screen.getByText('Move down'));
    expect(onReorderPages).toHaveBeenCalledWith('sec-1', ['pg-2', 'pg-1']);
    onReorderPages.mockClear();
    const second = screen.getByTestId('notes-page-item-pg-2');
    pointerDrag(pageBtn, second, 'escape');
    expect(onReorderPages).not.toHaveBeenCalled();
    pointerDrag(pageBtn, second);
    expect(onReorderPages).toHaveBeenCalledExactlyOnceWith('sec-1', ['pg-2', 'pg-1']);
    pointerDrag(pageBtn, screen.getByText('Beta'));
    expect(onMovePage).toHaveBeenCalledExactlyOnceWith('pg-1', 'sec-2');
    pointerDrag(screen.getByText('Alpha'), screen.getByText('Beta'));
    expect(onReorderSections).toHaveBeenCalledExactlyOnceWith('nb-1', ['sec-2', 'sec-1']);
  });
});

describe('P2-22 RichTextBlock Ctrl+K inline link popover', () => {
  it('opens on Ctrl+K, rejects unsafe schemes, and inserts safe https links', async () => {
    const onChangePayload = vi.fn();

    await renderWithI18n(
      <RichTextBlock
        pageId="pg-1"
        payloadJson={JSON.stringify({ text: 'Hello ' })}
        editing
        onChangePayload={onChangePayload}
        onExitEdit={vi.fn()}
      />,
    );

    const editor = screen.getByTestId('canvas-block-textarea');
    fireEvent.keyDown(editor, { key: 'k', ctrlKey: true });

    const popover = await screen.findByTestId('canvas-inline-link-popover');
    expect(popover).toBeInTheDocument();

    const urlInput = screen.getByTestId('canvas-inline-link-url');
    const labelInput = screen.getByTestId('canvas-inline-link-label');
    const applyBtn = screen.getByTestId('canvas-inline-link-apply');

    // Reject javascript: XSS scheme
    fireEvent.change(urlInput, { target: { value: 'javascript:alert(1)' } });
    fireEvent.click(applyBtn);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(onChangePayload).not.toHaveBeenCalled();

    // Accept safe https URL
    fireEvent.change(urlInput, { target: { value: 'https://example.com' } });
    fireEvent.change(labelInput, { target: { value: 'Example' } });
    fireEvent.click(applyBtn);

    await waitFor(() => {
      expect(screen.queryByTestId('canvas-inline-link-popover')).not.toBeInTheDocument();
    });
    expect(onChangePayload).toHaveBeenCalled();
    const lastPayload = JSON.parse(
      String(onChangePayload.mock.calls[onChangePayload.mock.calls.length - 1]?.[0]),
    ) as { text: string };
    expect(lastPayload.text).toContain('[Example](https://example.com)');
  });
});

describe('Package C sidebar search scope and focus', () => {
  it('supports toggling all-notebooks search scope passing null notebookId', async () => {
    const onSearchNotebook = vi.fn().mockResolvedValue([]);
    await renderWithI18n(
      <NotesSidebarTree
        tree={{
          notebooks: [
            { id: 'nb-1', title: 'Work', sort_order: 0, updated_at: 10 },
            { id: 'nb-2', title: 'Personal', sort_order: 1, updated_at: 20 },
          ],
          sections: [
            { id: 'sec-1', notebook_id: 'nb-1', title: 'Projects', sort_order: 0, updated_at: 10 },
          ],
          pages: [
            { id: 'pg-1', section_id: 'sec-1', title: 'Alpha', sort_order: 0, updated_at: 10 },
          ],
        }}
        activePageId="pg-1"
        onSelectPage={vi.fn()}
        onCreateNotebook={vi.fn()}
        onRenameNotebook={vi.fn()}
        onDeleteNotebook={vi.fn()}
        onCreateSection={vi.fn()}
        onRenameSection={vi.fn()}
        onDeleteSection={vi.fn()}
        onCreatePage={vi.fn()}
        onRenamePage={vi.fn()}
        onDeletePage={vi.fn()}
        onSearchNotebook={onSearchNotebook}
      />,
    );

    const searchInput = screen.getByTestId('notes-notebook-search-input');
    fireEvent.change(searchInput, { target: { value: 'hello' } });
    await waitFor(() => {
      expect(onSearchNotebook).toHaveBeenLastCalledWith('nb-1', 'hello');
    });

    const toggle = await screen.findByTestId('notes-search-scope-toggle');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => {
      expect(onSearchNotebook).toHaveBeenLastCalledWith(null, 'hello');
    });
  });
});
