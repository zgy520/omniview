import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HomeFavorites } from '../components/home/HomeFavorites';
import { HomeRecentFiles } from '../components/home/HomeRecentFiles';
import { useAppStore } from '../store/appStore';
import {
  HOME_FAVORITES_PREF_KEY,
  MAX_HOME_FAVORITES,
  type HomeFavoriteEntry,
  parseHomeFavorites,
  removeHomeFavorite,
  syncHomeFavorites,
  toggleHomeFavorite,
  toggleHomeFavoritePinned,
} from '../utils/favorites';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

describe('homeFavorites (HOME-02)', () => {
  beforeEach(() => {
    useAppStore.setState({
      pinnedUris: [],
      favorites: [],
      unavailableFavoriteUris: [],
      recentFiles: [],
    });
  });

  it('defensively parses persisted entries, rejects bare paths, deduplicates, and caps at 50', () => {
    const raw = [
      null,
      { uri: 'D:\\bare\\path.txt', displayName: 'bad.txt' },
      { uri: 'file:///D:/docs/b.pdf', displayName: 'b.pdf', ext: 'pdf', pinned: false, addedAt: 10 },
      { uri: 'file:///D:/docs/b.pdf', displayName: 'dup.pdf', ext: 'pdf', pinned: true, addedAt: 99 },
      { uri: 'file:///D:/docs/a.md', displayName: 'a.md', ext: 'md', pinned: true, addedAt: 5 },
      ...Array.from({ length: 60 }, (_, i) => ({
        uri: `file:///D:/docs/item-${i}.txt`,
        displayName: `item-${i}.txt`,
        pinned: false,
        addedAt: 100 + i,
      })),
    ];

    const parsed = parseHomeFavorites(raw);
    expect(parsed).toHaveLength(MAX_HOME_FAVORITES);
    // Pinned item always sorts first even with an older addedAt.
    expect(parsed[0].uri).toBe('file:///D:/docs/a.md');
    expect(parsed[0].pinned).toBe(true);
    expect(parsed.some((f) => f.uri.includes('\\bare\\'))).toBe(false);
    expect(parsed.filter((f) => f.uri === 'file:///D:/docs/b.pdf')).toHaveLength(1);
    expect(parseHomeFavorites('corrupt')).toEqual([]);
  });

  it('sorts pinned items first, preserves pinned items under cap, and removes cleanly', () => {
    let list = toggleHomeFavorite([], { uri: 'file:///D:/a.txt', displayName: 'a.txt' }, 10);
    list = toggleHomeFavorite(list, { uri: 'file:///D:/b.txt', displayName: 'b.txt' }, 20);
    expect(list.map((f) => f.displayName)).toEqual(['b.txt', 'a.txt']);

    list = toggleHomeFavoritePinned(list, 'file:///D:/a.txt');
    expect(list.map((f) => f.displayName)).toEqual(['a.txt', 'b.txt']);

    // Add 55 more unpinned items — pinned `a.txt` must stay preserved.
    for (let i = 0; i < 55; i += 1) {
      list = toggleHomeFavorite(
        list,
        { uri: `file:///D:/f-${i}.txt`, displayName: `f-${i}.txt` },
        100 + i,
      );
    }
    expect(list).toHaveLength(MAX_HOME_FAVORITES);
    expect(list[0].uri).toBe('file:///D:/a.txt');
    expect(list[0].pinned).toBe(true);

    list = removeHomeFavorite(list, 'file:///D:/a.txt');
    expect(list.some((f) => f.uri === 'file:///D:/a.txt')).toBe(false);
  });

  it('keeps directory names out of favorite labels on add and restore', () => {
    const input = { uri: 'file:///D:/docs/a.txt', displayName: 'D:\\docs\\a.txt' };
    expect(toggleHomeFavorite([], input)[0].displayName).toBe('a.txt');
    expect(parseHomeFavorites([input])[0].displayName).toBe('a.txt');
    expect(parseHomeFavorites([{ uri: 'file:///D:/b.txt' }])[0].displayName).toBe('b.txt');
  });

  it('serializes windows and applies explicit actions to the latest saved list', async () => {
    let saved: HomeFavoriteEntry[] = [];
    const prefs = {
      prefsGet: vi.fn(async () => saved),
      prefsSet: vi.fn(async (_key: string, items: HomeFavoriteEntry[]) => { saved = items; }),
    };
    let tail = Promise.resolve();
    const request = vi.fn((_key: string, run: () => Promise<void>) => {
      tail = tail.then(run);
      return tail;
    });
    const main = vi.fn();
    const other = vi.fn();
    const a = 'file:///D:/a.txt';
    const b = 'file:///D:/b.txt';
    vi.stubGlobal('navigator', { locks: { request } });
    try {
      await Promise.all([
        syncHomeFavorites(prefs, main, { kind: 'add', uri: a }),
        syncHomeFavorites(prefs, other, { kind: 'add', uri: b }),
      ]);
      expect(saved.map((f) => f.uri).sort()).toEqual([a, b]);
      await syncHomeFavorites(prefs, main, { kind: 'add', uri: b });
      await syncHomeFavorites(prefs, other, { kind: 'pin', uri: a, pinned: true });
      await syncHomeFavorites(prefs, main, { kind: 'pin', uri: a, pinned: true });
      expect(saved[0]).toMatchObject({ uri: a, pinned: true });
      await syncHomeFavorites(prefs, other, { kind: 'remove', uri: b });
      await syncHomeFavorites(prefs, main);
      expect(main).toHaveBeenLastCalledWith([expect.objectContaining({ uri: a, pinned: true })]);
      expect(prefs.prefsSet).toHaveBeenCalledTimes(4);
      expect(request).toHaveBeenCalledTimes(7);
      expect(request.mock.calls.every(([key]) => key === HOME_FAVORITES_PREF_KEY)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not publish failed writes or overwrite after failed reads, and can retry', async () => {
    const failure = new Error('storage');
    const prefs = {
      prefsGet: vi.fn().mockRejectedValueOnce(failure).mockResolvedValue([]),
      prefsSet: vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined),
    };
    const apply = vi.fn();
    const add = () => syncHomeFavorites(prefs, apply, { kind: 'add', uri: 'file:///D:/a.txt' });
    await expect(add()).rejects.toBe(failure);
    expect(prefs.prefsSet).not.toHaveBeenCalled();
    await expect(add()).rejects.toBe(failure);
    expect(apply).not.toHaveBeenCalled();
    await add();
    expect(apply).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ displayName: 'a.txt' })]);
  });

  it('keeps favorites independent from pinnedUris and recentFiles clearing', () => {
    const store = useAppStore.getState();
    useAppStore.setState({ pinnedUris: ['file:///D:/tab-only.txt'] });
    store.toggleFavorite({ uri: 'file:///D:/fav-only.pdf', displayName: 'fav-only.pdf' });
    store.setRecentFiles([
      {
        file_id: 'f1',
        display_name: 'recent.txt',
        local_uri: 'file:///D:/recent.txt',
        mime_or_ext: 'txt',
        file_size: 100,
        last_opened_at: 1,
      },
    ]);

    // Clearing recent history does not wipe explicit favorites or tab pins.
    useAppStore.getState().setRecentFiles([]);
    expect(useAppStore.getState().favorites.map((f) => f.uri)).toEqual(['file:///D:/fav-only.pdf']);
    expect(useAppStore.getState().pinnedUris).toEqual(['file:///D:/tab-only.txt']);

    // Marking a favorite unavailable keeps it visible until explicitly removed.
    useAppStore.getState().markFavoriteUnavailable('file:///D:/fav-only.pdf', true);
    expect(useAppStore.getState().unavailableFavoriteUris).toEqual(['file:///D:/fav-only.pdf']);
    useAppStore.getState().removeFavorite('file:///D:/fav-only.pdf');
    expect(useAppStore.getState().favorites).toEqual([]);
    expect(useAppStore.getState().unavailableFavoriteUris).toEqual([]);
  });

  it('renders HomeFavorites with leaf names, unavailable badge, actions, and passes layout guard', () => {
    const longName = 'fav_' + 'LongSegment'.repeat(14) + '.pdf';
    const onOpen = vi.fn();
    const onTogglePin = vi.fn();
    const onReveal = vi.fn();
    const onRemove = vi.fn();

    render(
      <div className="flex min-h-0 flex-1 flex-col">
        <HomeFavorites
          favorites={[
            {
              uri: `file:///C:/secret/dir/${longName}`,
              displayName: longName,
              ext: 'pdf',
              pinned: true,
              addedAt: 20,
            },
            {
              uri: 'file:///C:/secret/dir/gone.txt',
              displayName: 'gone.txt',
              ext: 'txt',
              pinned: false,
              addedAt: 10,
            },
          ]}
          unavailableUris={new Set(['file:///C:/secret/dir/gone.txt'])}
          onOpen={onOpen}
          onTogglePin={onTogglePin}
          onReveal={onReveal}
          onRemove={onRemove}
          onContextMenu={vi.fn()}
        />
      </div>,
    );

    const section = screen.getByTestId('home-favorites-section');
    expect(section.textContent).toContain(longName);
    expect(section.textContent).not.toContain('secret');
    expect(screen.getByTestId('home-favorite-unavailable')).toBeInTheDocument();

    const rows = screen.getAllByTestId('home-favorite-row');
    expect(rows[0]).toHaveAttribute('data-pinned', 'true');
    expect(rows[1]).toHaveAttribute('data-unavailable', 'true');

    fireEvent.click(screen.getAllByTestId('home-favorite-pin-btn')[0]);
    expect(onTogglePin).toHaveBeenCalledWith(`file:///C:/secret/dir/${longName}`);
    fireEvent.click(screen.getAllByTestId('home-favorite-remove-btn')[1]);
    expect(onRemove).toHaveBeenCalledWith('file:///C:/secret/dir/gone.txt');
  });

  it('wires favorite star button in HomeRecentFiles', () => {
    const onToggleFavorite = vi.fn();
    render(
      <HomeRecentFiles
        files={[
          {
            file_id: 'f1',
            display_name: 'report.docx',
            local_uri: 'file:///D:/docs/report.docx',
            mime_or_ext: 'docx',
            file_size: 2048,
            last_opened_at: 10,
          },
        ]}
        favoriteUris={new Set(['file:///D:/docs/report.docx'])}
        locale="en"
        onOpen={vi.fn()}
        onReveal={vi.fn()}
        onToggleFavorite={onToggleFavorite}
        onContextMenu={vi.fn()}
        onRemove={vi.fn()}
        onClear={vi.fn()}
      />,
    );

    const starBtn = screen.getByTestId('recent-favorite-btn');
    expect(starBtn).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(starBtn);
    expect(onToggleFavorite).toHaveBeenCalledTimes(1);
  });
});
