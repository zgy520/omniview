import { afterEach, describe, expect, it, vi } from 'vitest';
import { engineClient } from '../services/engineClient';
import { carryReadingProgress, createReadingProgress } from '../utils/readingProgress';

const spot = (page: number) => ({ anchor: null, zoom: 1, state: { page } });

describe('workspace reading progress', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('orders actions across documents before async resolution and coalesces the first epoch request', async () => {
    let ready!: (value: number) => void;
    const init = vi.spyOn(engineClient, 'docBeginReadingEpoch').mockReturnValue(new Promise((resolve) => { ready = resolve; }));
    const save = vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    const a = createReadingProgress(1);
    const b = createReadingProgress(2);
    await a.save(a.current(), spot(1));
    expect(init).not.toHaveBeenCalled();
    const slow = a.reserve();
    b.accept();
    const state = spot(85);
    const second = b.save(b.current(), state);
    state.state.page = 99;
    a.accept(slow);
    const first = a.save(a.current(), spot(15));
    expect(init).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
    ready(42);
    await Promise.all([first, second]);
    expect(save.mock.calls.map(([id]) => id)).toEqual([2, 1]);
    expect(save.mock.calls[0][3]).toEqual({ page: 85 });
    const [newer, older] = save.mock.calls.map((call) => call[4]);
    expect(older.writeEpoch).toBe(42);
    expect(newer.writeEpoch).toBe(42);
    expect(newer.actionSeq).toBeGreaterThan(older.actionSeq);
  });

  it('swallows a late unknown_doc_id save after close without an unhandled rejection', async () => {
    const closed = {
      code: 'INTERNAL_ERROR',
      params: { detail: 'unknown doc_id 22' },
      recoverable: false,
    };
    const save = vi.spyOn(engineClient, 'docSaveReadingState').mockRejectedValue(closed);
    const view = createReadingProgress(22);
    view.accept();
    await expect(view.save(view.current(), spot(7))).resolves.toBeUndefined();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('still rejects on a real write failure so the retry path stays intact', async () => {
    vi.spyOn(engineClient, 'docSaveReadingState').mockRejectedValue(new Error('disk_full'));
    const view = createReadingProgress(23);
    view.accept();
    await expect(view.save(view.current(), spot(9))).rejects.toThrow('disk_full');
  });

  it('keeps the last successful action across a failed navigation, retry, layout and reload', async () => {
    const save = vi.spyOn(engineClient, 'docSaveReadingState').mockRejectedValueOnce(new Error()).mockResolvedValue();
    const view = createReadingProgress(3);
    const superseded = view.reserve();
    view.accept();
    const original = view.current();
    view.reserve(); // cancelled before completion
    expect(view.accept(superseded)).toBe(false);
    expect(view.current()).toBe(original);
    await expect(view.save(original, spot(85))).rejects.toThrow();
    const layout = spot(15);
    await Promise.all([view.save(original, layout), view.save(original, layout)]);
    expect(save).toHaveBeenCalledTimes(2);
    await carryReadingProgress(4, layout.state);
    expect(save.mock.calls.map(([id, , , state, order]) => [id, state, order.actionSeq]))
      .toEqual([3, 3, 4].map((id) => [id, { page: 85 }, original]));
    await carryReadingProgress(5, spot(1).state);
    expect(save).toHaveBeenCalledTimes(3);
  });
});
