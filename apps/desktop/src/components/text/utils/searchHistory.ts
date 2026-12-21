import { compileUserRegex } from '../../../utils/userRegex';

export interface SearchHistoryItem {
  id: string;
  query: string;
  exclude: string;
  includeTerms?: string[];
  excludeTerms?: string[];
  fieldTerms?: string[];
  includeMode?: 'all' | 'any';
  mode: 'find' | 'filter';
  caseSensitive: boolean;
  useRegex: boolean;
  levels: string[];
  pinned: boolean;
  updatedAt: number;
}

export interface SearchPreset {
  id: string;
  labelKey: string;
  query: string;
  exclude: string;
  mode: 'filter';
  caseSensitive: boolean;
  useRegex: boolean;
  levels: string[];
}

export interface CenteredSnippet {
  prefixEllipsis: boolean;
  suffixEllipsis: boolean;
  snippet: string;
  matchStart: number;
  matchEnd: number;
}

const HISTORY_STORAGE_KEY = 'omniview.textSearchHistory.v1';
const MAX_UNPINNED_HISTORY = 20;
const MAX_PINNED_HISTORY = 10;

export const BUILT_IN_SEARCH_PRESETS: readonly SearchPreset[] = [
  {
    id: 'errors_only',
    labelKey: 'text_viewer.preset_errors_only',
    query: '',
    exclude: '',
    mode: 'filter',
    caseSensitive: false,
    useRegex: false,
    levels: ['error'],
  },
  {
    id: 'errors_and_warns',
    labelKey: 'text_viewer.preset_errors_warns',
    query: '',
    exclude: '',
    mode: 'filter',
    caseSensitive: false,
    useRegex: false,
    levels: ['error', 'warn'],
  },
  {
    id: 'http_5xx',
    labelKey: 'text_viewer.preset_http_5xx',
    query: '\\b5\\d{2}\\b',
    exclude: '',
    mode: 'filter',
    caseSensitive: false,
    useRegex: true,
    levels: [],
  },
  {
    id: 'timeouts_conn',
    labelKey: 'text_viewer.preset_timeouts',
    query: 'timeout|timed out|connection refused|ECONNRESET|deadline exceeded',
    exclude: '',
    mode: 'filter',
    caseSensitive: false,
    useRegex: true,
    levels: [],
  },
  {
    id: 'exceptions_panic',
    labelKey: 'text_viewer.preset_exceptions',
    query: 'exception|traceback|panic:|fatal|outofmemory',
    exclude: '',
    mode: 'filter',
    caseSensitive: false,
    useRegex: true,
    levels: [],
  },
];

function signatureOf(item: {
  query: string;
  exclude: string;
  includeTerms?: string[];
  excludeTerms?: string[];
  fieldTerms?: string[];
  includeMode?: 'all' | 'any';
  mode: 'find' | 'filter';
  caseSensitive: boolean;
  useRegex: boolean;
  levels: string[];
}): string {
  const sortedLevels = [...item.levels].sort().join(',');
  const incTerms = (item.includeTerms ?? []).map((t) => t.trim()).filter(Boolean).join('\x1f');
  const excTerms = (item.excludeTerms ?? []).map((t) => t.trim()).filter(Boolean).join('\x1f');
  const combine = item.includeMode ?? 'all';
  return `${item.mode}|${item.caseSensitive ? 1 : 0}|${item.useRegex ? 1 : 0}|${combine}|${item.query.trim()}|${item.exclude.trim()}|${incTerms}|${excTerms}|${JSON.stringify(item.fieldTerms ?? [])}|${sortedLevels}`;
}

export function loadSearchHistory(): SearchHistoryItem[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return [];
    const raw = window.localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (x): x is SearchHistoryItem =>
          typeof x === 'object' &&
          x !== null &&
          typeof x.id === 'string' &&
          typeof x.query === 'string' &&
          (x.mode === 'find' || x.mode === 'filter') &&
          Array.isArray(x.levels),
      )
      .slice(0, MAX_PINNED_HISTORY + MAX_UNPINNED_HISTORY);
  } catch {
    return [];
  }
}

export function saveSearchHistory(items: SearchHistoryItem[]): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(items));
  } catch {
    // Ignore storage quota or private mode failures
  }
}

function normalizeTrimmedHistoryList(items: SearchHistoryItem[]): SearchHistoryItem[] {
  const pinned = items
    .filter((i) => i.pinned)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_PINNED_HISTORY);
  const unpinned = items
    .filter((i) => !i.pinned)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_UNPINNED_HISTORY);
  return [...pinned, ...unpinned];
}

export function recordSearchHistory(
  items: SearchHistoryItem[],
  entry: Omit<SearchHistoryItem, 'id' | 'pinned' | 'updatedAt'> & { forcePinned?: boolean },
): SearchHistoryItem[] {
  const q = entry.query.trim();
  const ex = entry.exclude.trim();
  const incTerms = (entry.includeTerms ?? []).map((t) => t.trim()).filter(Boolean);
  const excTerms = (entry.excludeTerms ?? []).map((t) => t.trim()).filter(Boolean);
  const combine: 'all' | 'any' = entry.includeMode === 'any' ? 'any' : 'all';
  const lvls = [...entry.levels];
  if (!q && !ex && incTerms.length === 0 && excTerms.length === 0 && lvls.length === 0) return items;

  const sig = signatureOf({
    query: q,
    exclude: ex,
    includeTerms: incTerms,
    excludeTerms: excTerms,
    fieldTerms: entry.fieldTerms,
    includeMode: combine,
    mode: entry.mode,
    caseSensitive: entry.caseSensitive,
    useRegex: entry.useRegex,
    levels: lvls,
  });

  const existing = items.find((item) => signatureOf(item) === sig);
  const pinned = entry.forcePinned ?? existing?.pinned ?? false;
  const now = Date.now();
  const nextItem: SearchHistoryItem = {
    id: existing?.id ?? `${now}-${Math.random().toString(36).slice(2, 7)}`,
    query: q,
    exclude: ex,
    ...(incTerms.length > 0 ? { includeTerms: incTerms } : {}),
    ...(excTerms.length > 0 ? { excludeTerms: excTerms } : {}),
    ...(entry.fieldTerms?.length ? { fieldTerms: entry.fieldTerms } : {}),
    ...(combine === 'any' ? { includeMode: 'any' } : {}),
    mode: entry.mode,
    caseSensitive: entry.caseSensitive,
    useRegex: entry.useRegex,
    levels: lvls,
    pinned,
    updatedAt: now,
  };

  const remaining = items.filter((item) => signatureOf(item) !== sig);
  return normalizeTrimmedHistoryList([nextItem, ...remaining]);
}

export function togglePinHistoryItem(
  items: SearchHistoryItem[],
  id: string,
): SearchHistoryItem[] {
  const pinnedCount = items.filter((i) => i.pinned && i.id !== id).length;
  const updated = items.map((item) => {
    if (item.id !== id) return item;
    if (!item.pinned && pinnedCount >= MAX_PINNED_HISTORY) {
      return item;
    }
    return { ...item, pinned: !item.pinned, updatedAt: Date.now() };
  });
  return normalizeTrimmedHistoryList(updated);
}

export function removeHistoryItem(items: SearchHistoryItem[], id: string): SearchHistoryItem[] {
  return items.filter((item) => item.id !== id);
}

export function clearUnpinnedHistory(items: SearchHistoryItem[]): SearchHistoryItem[] {
  return items.filter((item) => item.pinned);
}

export function buildCenteredSnippet(
  text: string,
  query: string | string[],
  caseSensitive: boolean,
  useRegex: boolean,
  maxLen = 140,
): CenteredSnippet {
  if (!text) {
    return {
      prefixEllipsis: false,
      suffixEllipsis: false,
      snippet: '',
      matchStart: -1,
      matchEnd: -1,
    };
  }

  let matchStart = -1;
  let matchEnd = -1;

  const queries = (Array.isArray(query) ? query : [query]).filter((q) => q.length > 0);
  const textLower = !caseSensitive && !useRegex && queries.length > 0 ? text.toLowerCase() : '';
  for (const trimmed of queries) {
    let curStart = -1;
    let curEnd = -1;
    if (useRegex) {
      const re = compileUserRegex(trimmed, caseSensitive, false);
      const m = re?.exec(text);
      if (m && m[0].length > 0) {
        curStart = m.index;
        curEnd = m.index + m[0].length;
      }
    } else if (caseSensitive) {
      const idx = text.indexOf(trimmed);
      if (idx >= 0) {
        curStart = idx;
        curEnd = idx + trimmed.length;
      }
    } else {
      const idx = textLower.indexOf(trimmed.toLowerCase());
      if (idx >= 0) {
        curStart = idx;
        curEnd = idx + trimmed.length;
      }
    }
    if (curStart >= 0 && (matchStart < 0 || curStart < matchStart)) {
      matchStart = curStart;
      matchEnd = curEnd;
    }
  }

  if (text.length <= maxLen || matchStart < 0) {
    const slice = text.length > maxLen ? text.slice(0, maxLen) : text;
    return {
      prefixEllipsis: false,
      suffixEllipsis: text.length > maxLen,
      snippet: slice,
      matchStart: matchStart >= 0 && matchStart < slice.length ? matchStart : -1,
      matchEnd: matchEnd >= 0 ? Math.min(matchEnd, slice.length) : -1,
    };
  }

  const matchLen = matchEnd - matchStart;
  const leadContext = Math.max(20, Math.floor((maxLen - Math.min(matchLen, 40)) * 0.35));
  const winStart = Math.max(0, matchStart - leadContext);
  const winEnd = Math.min(text.length, Math.max(winStart + maxLen, matchEnd + 16));
  const snippet = text.slice(winStart, winEnd);

  return {
    prefixEllipsis: winStart > 0,
    suffixEllipsis: winEnd < text.length,
    snippet,
    matchStart: matchStart - winStart,
    matchEnd: Math.min(snippet.length, matchEnd - winStart),
  };
}
