import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  confirmCloseViews,
  getDirtyViews,
  hasDirtyViews,
  registerDirtyGuard,
  resetDirtyGuardRegistryForTests,
  setDirtyPromptResolver,
} from '../utils/dirtyGuardRegistry';
import {
  emptyPreviousLocation,
  noteActivation,
  previousTarget,
  type LocationRef,
} from '../components/explorer/previousLocation';

afterEach(() => {
  resetDirtyGuardRegistryForTests();
});

describe('dirtyGuardRegistry', () => {
  it('fast-paths cleanly without invoking prompt resolver when no view is dirty', async () => {
    const resolver = vi.fn(async () => 'cancel' as const);
    setDirtyPromptResolver(resolver);
    registerDirtyGuard({
      viewId: 'v-clean',
      isDirty: () => false,
      getTitle: () => 'clean.txt',
    });

    expect(hasDirtyViews(['v-clean'])).toBe(false);
    expect(hasDirtyViews('all')).toBe(false);
    await expect(confirmCloseViews(['v-clean'], 'tab')).resolves.toBe(true);
    expect(resolver).not.toHaveBeenCalled();
  });

  it('intercepts dirty tab close with cancel, discard, save-ok, and save-fail', async () => {
    let dirty = true;
    const discard = vi.fn();
    const save = vi.fn(async () => true);

    registerDirtyGuard({
      viewId: 'v-1',
      isDirty: () => dirty,
      getTitle: () => 'notes.md',
      save,
      discard,
    });

    expect(hasDirtyViews(['v-1'])).toBe(true);
    expect(getDirtyViews(['v-1'])).toEqual([{ viewId: 'v-1', title: 'notes.md' }]);

    // Default resolver cancels safely.
    await expect(confirmCloseViews(['v-1'], 'tab')).resolves.toBe(false);

    // Explicit cancel keeps dirty state.
    const resolver = vi.fn(async () => 'cancel' as const);
    setDirtyPromptResolver(resolver);
    await expect(confirmCloseViews(['v-1'], 'tab')).resolves.toBe(false);
    expect(resolver).toHaveBeenCalledWith([{ viewId: 'v-1', title: 'notes.md' }], 'tab');

    // Save success allows closing.
    setDirtyPromptResolver(async () => 'save');
    await expect(confirmCloseViews(['v-1'], 'tab')).resolves.toBe(true);
    expect(save).toHaveBeenCalledTimes(1);

    // Save returning false blocks closing.
    save.mockResolvedValueOnce(false);
    await expect(confirmCloseViews(['v-1'], 'tab')).resolves.toBe(false);

    // Save throwing blocks closing.
    save.mockRejectedValueOnce(new Error('disk full'));
    await expect(confirmCloseViews(['v-1'], 'tab')).resolves.toBe(false);

    // Discard runs hook and allows closing.
    setDirtyPromptResolver(async () => 'discard');
    await expect(confirmCloseViews(['v-1'], 'tab')).resolves.toBe(true);
    expect(discard).toHaveBeenCalledTimes(1);

    dirty = false;
    expect(hasDirtyViews(['v-1'])).toBe(false);
  });

  it('handles multi-view window and quit interception sequentially', async () => {
    const order: string[] = [];
    registerDirtyGuard({
      viewId: 'v-a',
      isDirty: () => true,
      getTitle: () => 'a.ts',
      save: async () => {
        order.push('a');
        return true;
      },
    });
    registerDirtyGuard({
      viewId: 'v-b',
      isDirty: () => true,
      getTitle: () => 'Canvas 1',
      save: async () => {
        order.push('b');
        return false;
      },
    });

    const resolver = vi.fn(async () => 'save' as const);
    setDirtyPromptResolver(resolver);

    await expect(confirmCloseViews('all', 'window')).resolves.toBe(false);
    expect(resolver).toHaveBeenCalledWith(
      [
        { viewId: 'v-a', title: 'a.ts' },
        { viewId: 'v-b', title: 'Canvas 1' },
      ],
      'window',
    );
    expect(order).toEqual(['a', 'b']);

    order.length = 0;
    await expect(confirmCloseViews('all', 'quit')).resolves.toBe(false);
    expect(resolver).toHaveBeenLastCalledWith(
      [
        { viewId: 'v-a', title: 'a.ts' },
        { viewId: 'v-b', title: 'Canvas 1' },
      ],
      'quit',
    );
  });

  it('ignores stale unregister closures after a newer guard replaces the same viewId', () => {
    const unregOld = registerDirtyGuard({
      viewId: 'v-same',
      isDirty: () => false,
      getTitle: () => 'old',
    });
    const unregNew = registerDirtyGuard({
      viewId: 'v-same',
      isDirty: () => true,
      getTitle: () => 'new',
    });

    unregOld();
    expect(hasDirtyViews(['v-same'])).toBe(true);
    expect(getDirtyViews(['v-same'])).toEqual([{ viewId: 'v-same', title: 'new' }]);

    unregNew();
    expect(hasDirtyViews(['v-same'])).toBe(false);
  });

  it('supports editor_draft and canvas_page in LocationRef round-trip state', () => {
    const draft: LocationRef = { kind: 'editor_draft', viewId: 'win-1-draft-1' };
    const canvas: LocationRef = { kind: 'canvas_page', viewId: 'win-1-canvas-1' };
    let state = noteActivation(emptyPreviousLocation, draft);
    state = noteActivation(state, canvas);

    const target = previousTarget(state, () => true);
    expect(target).toEqual(draft);
  });
});
