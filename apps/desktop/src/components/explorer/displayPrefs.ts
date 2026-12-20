/**
 * Display preferences with explicit scope (EXP-20, design §3.2): a
 * global default plus optional per-directory overrides, persisted via
 * the engine prefs port. The scope the user is editing is always
 * visible in the toolbar; per-directory values never leak elsewhere.
 */

export interface ExplorerDisplayPrefs {
  viewMode: 'list' | 'columns' | 'grid';
  density: 'detailed' | 'compact';
  sortKey: string;
  sortDesc: boolean;
  showHidden: boolean;
}

export interface DisplayPrefsStore {
  global: ExplorerDisplayPrefs;
  perDirectory: Record<string, ExplorerDisplayPrefs>;
}

export const DISPLAY_PREFS_KEY = 'explorer.displayPrefs.v1';
export const DEFAULT_DISPLAY_PREFS: ExplorerDisplayPrefs = {
  viewMode: 'list',
  density: 'detailed',
  sortKey: 'name',
  sortDesc: false,
  showHidden: true,
};

const MAX_PER_DIRECTORY = 200;

export function parseDisplayPrefsStore(raw: unknown): DisplayPrefsStore {
  const fallback: DisplayPrefsStore = {
    global: { ...DEFAULT_DISPLAY_PREFS },
    perDirectory: {},
  };
  if (!raw || typeof raw !== 'object') return fallback;
  const value = raw as Partial<DisplayPrefsStore>;
  const sanitize = (prefs: unknown): ExplorerDisplayPrefs => {
    const p = (prefs ?? {}) as Partial<ExplorerDisplayPrefs>;
    return {
      viewMode: p.viewMode === 'columns' || p.viewMode === 'grid' ? p.viewMode : 'list',
      density: p.density === 'compact' ? 'compact' : 'detailed',
      sortKey: typeof p.sortKey === 'string' ? p.sortKey : 'name',
      sortDesc: p.sortDesc === true,
      showHidden: p.showHidden !== false,
    };
  };
  const perDirectory: Record<string, ExplorerDisplayPrefs> = {};
  if (value.perDirectory && typeof value.perDirectory === 'object') {
    for (const [uri, prefs] of Object.entries(value.perDirectory).slice(
      0,
      MAX_PER_DIRECTORY,
    )) {
      perDirectory[uri] = sanitize(prefs);
    }
  }
  return { global: sanitize(value.global), perDirectory };
}

/** Effective prefs for a directory and where they came from. */
export function resolveDisplayPrefs(
  store: DisplayPrefsStore,
  uri: string,
): { prefs: ExplorerDisplayPrefs; scope: 'global' | 'directory' } {
  const own = store.perDirectory[uri];
  return own
    ? { prefs: own, scope: 'directory' }
    : { prefs: store.global, scope: 'global' };
}

export function withDisplayPrefs(
  store: DisplayPrefsStore,
  scope: 'global' | 'directory',
  uri: string,
  prefs: ExplorerDisplayPrefs,
): DisplayPrefsStore {
  if (scope === 'global') return { ...store, global: prefs };
  const perDirectory = { ...store.perDirectory, [uri]: prefs };
  const keys = Object.keys(perDirectory);
  if (keys.length > MAX_PER_DIRECTORY) {
    delete perDirectory[keys[0]];
  }
  return { ...store, perDirectory };
}
