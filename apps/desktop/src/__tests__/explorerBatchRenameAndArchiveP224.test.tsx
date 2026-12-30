import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import { applyLocaleToDocument, defaultManifest, initI18nWithManifest } from '../i18n';
import {
  buildCollisionSafeRenameSteps,
  runBatchRename,
  computeBatchRenamePlan,
  DEFAULT_BATCH_RENAME_RULE,
} from '../components/explorer/batchRename';
import { BatchRenameModal } from '../components/explorer/BatchRenameModal';
import { FileUndoStack } from '../components/explorer/fileUndoStack';
import { buildExplorerContextActions } from '../components/explorer/contextActions';

async function renderWithI18n(ui: React.ReactElement, locale = 'en') {
  const instance = await initI18nWithManifest(undefined, undefined, locale);
  applyLocaleToDocument(defaultManifest, locale);
  return render(<I18nextProvider i18n={instance}>{ui}</I18nextProvider>);
}

describe('P2-24 batchRename planner', () => {
  const items = [
    { uri: 'file:///D:/work/photo_a.jpg', name: 'photo_a.jpg', isDir: false },
    { uri: 'file:///D:/work/photo_b.jpg', name: 'photo_b.jpg', isDir: false },
  ];

  it('rolls back successful steps on a conflict and permits a retry', async () => {
    const names = new Set(['a-01', 'b-02', 'b']);
    const rename = async (from: string, to: string) => {
      if (names.has(to)) throw new Error('occupied');
      expect(names.delete(from)).toBe(true);
      names.add(to);
      return { uri: to };
    };
    const pairs = [
      { uri: 'a-01', oldName: 'a-01', newName: 'a' },
      { uri: 'b-02', oldName: 'b-02', newName: 'b' },
    ];
    await expect(runBatchRename(pairs, rename)).rejects.toThrow('occupied');
    expect(names).toEqual(new Set(['a-01', 'b-02', 'b']));
    names.delete('b');
    expect(await runBatchRename(pairs, rename)).toEqual(['a', 'b']);
  });

  it('applies prefix, suffix, and numbering while preserving file extension', () => {
    const plan = computeBatchRenamePlan(
      items,
      {
        ...DEFAULT_BATCH_RENAME_RULE,
        prefix: 'trip_',
        suffix: '_v1',
        numbering: {
          enabled: true,
          start: 1,
          step: 1,
          pad: 2,
          position: 'suffix',
          separator: '_',
        },
      },
      new Set(['photo_a.jpg', 'photo_b.jpg']),
    );
    expect(plan.hasErrors).toBe(false);
    expect(plan.changedCount).toBe(2);
    expect(plan.entries[0]?.newName).toBe('trip_photo_a_v1_01.jpg');
    expect(plan.entries[1]?.newName).toBe('trip_photo_b_v1_02.jpg');
  });

  it('supports regex replace and detects invalid regex', () => {
    const good = computeBatchRenamePlan(
      items,
      { ...DEFAULT_BATCH_RENAME_RULE, find: 'photo_([ab])', replace: 'img-$1', useRegex: true },
      new Set(['photo_a.jpg', 'photo_b.jpg']),
    );
    expect(good.hasErrors).toBe(false);
    expect(good.entries.map((e) => e.newName)).toEqual(['img-a.jpg', 'img-b.jpg']);

    const bad = computeBatchRenamePlan(
      items,
      { ...DEFAULT_BATCH_RENAME_RULE, find: '[unclosed', replace: 'x', useRegex: true },
      new Set(),
    );
    expect(bad.hasErrors).toBe(true);
    expect(bad.regexError).toBe(true);
  });

  it('detects case-insensitive duplicates and existing sibling collisions', () => {
    const dup = computeBatchRenamePlan(
      [
        { uri: 'file:///D:/a.txt', name: 'a.txt', isDir: false },
        { uri: 'file:///D:/b.txt', name: 'b.txt', isDir: false },
      ],
      { ...DEFAULT_BATCH_RENAME_RULE, find: 'a', replace: 'B' },
      new Set(['a.txt', 'b.txt']),
    );
    expect(dup.hasErrors).toBe(true);
    expect(dup.entries[0]?.error).toBe('duplicate');

    const exists = computeBatchRenamePlan(
      [{ uri: 'file:///D:/a.txt', name: 'a.txt', isDir: false }],
      { ...DEFAULT_BATCH_RENAME_RULE, find: 'a', replace: 'Taken' },
      new Set(['a.txt', 'taken.txt']),
    );
    expect(exists.hasErrors).toBe(true);
    expect(exists.entries[0]?.error).toBe('exists');
  });

  it('uses 2-phase temp names for swaps and chains', () => {
    const swapSteps = buildCollisionSafeRenameSteps([
      { uri: 'file:///D:/a.txt', oldName: 'a.txt', newName: 'b.txt' },
      { uri: 'file:///D:/b.txt', oldName: 'b.txt', newName: 'a.txt' },
    ]);
    expect(swapSteps.length).toBe(4);
    expect(swapSteps[0]?.isTemp).toBe(true);
    expect(swapSteps[1]?.isTemp).toBe(true);
    expect(swapSteps[2]?.isTemp).toBe(false);
    expect(swapSteps[2]?.toName).toBe('b.txt');
    expect(swapSteps[3]?.toName).toBe('a.txt');

    const chainSteps = buildCollisionSafeRenameSteps([
      { uri: 'file:///D:/1.txt', oldName: '1.txt', newName: '2.txt' },
      { uri: 'file:///D:/2.txt', oldName: '2.txt', newName: '3.txt' },
    ]);
    expect(chainSteps.length).toBe(4);
    expect(chainSteps[0]?.isTemp).toBe(true);
  });
});

describe('P2-24 BatchRenameModal, contextActions, and FileUndoStack', () => {
  it('pushes and pops batch_rename entries on FileUndoStack', () => {
    const stack = new FileUndoStack();
    stack.push({
      kind: 'batch_rename',
      pairs: [
        { currentUri: 'file:///D:/x1.txt', previousName: 'a.txt', newName: 'x1.txt' },
        { currentUri: 'file:///D:/x2.txt', previousName: 'b.txt', newName: 'x2.txt' },
      ],
      label: 'Batch rename (2)',
    });
    const popped = stack.pop();
    expect(popped?.kind).toBe('batch_rename');
  });

  it('exposes compress/extract/batch_rename context actions appropriately', () => {
    const multi = buildExplorerContextActions({
      selectedCount: 2,
      isFile: true,
      name: 'a.txt',
      writable: true,
    });
    expect(multi.some((a) => a.id === 'batch_rename')).toBe(true);
    expect(multi.some((a) => a.id === 'compress_zip')).toBe(true);
    expect(multi.some((a) => a.id === 'extract_here')).toBe(false);

    const singleZip = buildExplorerContextActions({
      selectedCount: 1,
      isFile: true,
      name: 'backup.ZIP',
      writable: true,
    });
    expect(singleZip.some((a) => a.id === 'batch_rename')).toBe(false);
    expect(singleZip.some((a) => a.id === 'compress_zip')).toBe(true);
    expect(singleZip.some((a) => a.id === 'extract_here')).toBe(true);
    expect(singleZip.some((a) => a.id === 'extract_to_folder')).toBe(true);
  });

  it('renders live preview and submits valid batch rename entries', async () => {
    const onApply = vi.fn();
    await renderWithI18n(
      <BatchRenameModal
        items={[
          { uri: 'file:///D:/doc1.txt', name: 'doc1.txt', isDir: false },
          { uri: 'file:///D:/doc2.txt', name: 'doc2.txt', isDir: false },
        ]}
        existingSiblingNames={new Set(['doc1.txt', 'doc2.txt'])}
        busy={false}
        onCancel={vi.fn()}
        onApply={onApply}
      />,
    );

    const applyBtn = screen.getByTestId('batch-rename-apply-btn');
    expect(applyBtn).toBeDisabled();

    fireEvent.change(screen.getByTestId('batch-rename-prefix'), { target: { value: 'new_' } });
    expect(applyBtn).not.toBeDisabled();
    fireEvent.click(applyBtn);

    expect(onApply).toHaveBeenCalledWith([
      expect.objectContaining({ oldName: 'doc1.txt', newName: 'new_doc1.txt' }),
      expect.objectContaining({ oldName: 'doc2.txt', newName: 'new_doc2.txt' }),
    ]);
  });
});
