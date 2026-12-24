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

export type ExplorerColumn = 'modified' | 'kind' | 'size';
export type ExplorerColumnWidths = Record<ExplorerColumn, number>;

const DEFAULT_COLUMN_WIDTHS: ExplorerColumnWidths = { modified: 144, kind: 80, size: 96 };

export function clampColumnWidth(width: number): number {
  return Math.max(48, Math.min(320, Math.round(width)));
}

/** Pane layout shared by every folder (EXP-34). */
export interface ExplorerLayoutPrefs {
  columnWidths: ExplorerColumnWidths;
  previewWidthPct: number;
  previewHidden: boolean;
  /** EXP-35: keep the folder on screen current without being asked. */
  autoRefresh: boolean;
}

export const PREVIEW_WIDTH = { min: 26, max: 75, default: 60 } as const;
export const DEFAULT_LAYOUT_PREFS: ExplorerLayoutPrefs = {
  columnWidths: DEFAULT_COLUMN_WIDTHS,
  previewWidthPct: PREVIEW_WIDTH.default,
  previewHidden: false,
  autoRefresh: true,
};

export function clampPreviewWidth(pct: number): number {
  return Math.max(PREVIEW_WIDTH.min, Math.min(PREVIEW_WIDTH.max, Math.round(pct)));
}

export interface DisplayPrefsStore {
  global: ExplorerDisplayPrefs;
  perDirectory: Record<string, ExplorerDisplayPrefs>;
  layout: ExplorerLayoutPrefs;
}

export const DISPLAY_PREFS_KEY = 'explorer.display_prefs';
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
    layout: { ...DEFAULT_LAYOUT_PREFS },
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
  const width = value.layout?.previewWidthPct;
  const columnWidth = (column: ExplorerColumn) => {
    const saved = value.layout?.columnWidths?.[column];
    return typeof saved === 'number' && Number.isFinite(saved)
      ? clampColumnWidth(saved) : DEFAULT_COLUMN_WIDTHS[column];
  };
  return {
    global: sanitize(value.global),
    perDirectory,
    layout: {
      columnWidths: {
        modified: columnWidth('modified'), kind: columnWidth('kind'), size: columnWidth('size'),
      },
      previewWidthPct: typeof width === 'number' && Number.isFinite(width)
        ? clampPreviewWidth(width) : PREVIEW_WIDTH.default,
      previewHidden: value.layout?.previewHidden === true,
      autoRefresh: value.layout?.autoRefresh !== false,
    },
  };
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
  if (scope === 'global') {
    // An override left behind would win again on the next visit.
    const { [uri]: _dropped, ...perDirectory } = store.perDirectory;
    return { ...store, global: prefs, perDirectory };
  }
  const perDirectory = { ...store.perDirectory, [uri]: prefs };
  const keys = Object.keys(perDirectory);
  if (keys.length > MAX_PER_DIRECTORY) {
    delete perDirectory[keys[0]];
  }
  return { ...store, perDirectory };
}
