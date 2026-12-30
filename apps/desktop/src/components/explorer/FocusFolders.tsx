import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ExplorerItem, ExplorerLocations, ExplorerSnapshotMeta } from '../../generated/core';
import { explorerClient } from '../../services/explorerClient';
import { nextEngineRequestId } from '../../services/transport';
import { IconArrowUp, IconChevronRight, IconFolderOpen, IconHardDrive, IconSearch, IconStar } from '../Icons';
import {
  breadcrumbSegments, directoryDisplayName, isAncestorDirectoryUri, logicalChildUri,
  normalizeDirectoryKey, parentDirectoryUri, sameDirectoryUri, VOLUMES_URI,
} from './directoryUri';
import type { QuickAccessState } from './quickAccess';
import { useExplorerSearch } from './useExplorerSearch';
import { stopAutomaticDescent, type ChildDirectory, type ChildListing, type useExplorerTree } from './useExplorerTree';
import type { ExplorerWindowCache } from './windowCache';

interface Props {
  uri: string;
  root: string | null;
  parent: string | null;
  locale: string;
  locations: ExplorerLocations;
  quickAccess: QuickAccessState;
  meta: ExplorerSnapshotMeta | null;
  cache: ExplorerWindowCache;
  showHidden: boolean;
  fetchFolders: ReturnType<typeof useExplorerTree>['fetchChildDirs'];
  onNavigate: (uri: string) => void;
}

function within(root: string | null, uri: string) {
  return !root || sameDirectoryUri(root, uri) || isAncestorDirectoryUri(root, uri);
}

function unique(items: ChildDirectory[]) {
  const seen = new Set<string>();
  return items.filter(item => {
    const key = normalizeDirectoryKey(item.uri);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function folder(parent: string, item: ExplorerItem): ChildDirectory {
  return { name: item.name, uri: item.uri ?? logicalChildUri(parent, item.name) };
}

// No look-ahead from a filtered or partial window, across links, or into
// offline placeholders. A branch is a shortcut only when it is unambiguous.
function firstStep(uri: string, meta: ExplorerSnapshotMeta, cache: ExplorerWindowCache) {
  if (meta.status !== 'complete' || meta.skipped || !parentDirectoryUri(uri)) return;
  const rows = [...cache.items()];
  if (rows.length !== meta.total_known) return;
  const dirs = rows.filter(item => item.kind === 'directory');
  if (dirs.length !== 1) return;
  const [item] = dirs;
  if (stopAutomaticDescent(item)) return;
  return folder(uri, item);
}

function useNearby({ uri, parent, meta, cache, fetchFolders, showHidden }: Props) {
  const [siblings, setSiblings] = useState<ChildListing | null>();
  const [chain, setChain] = useState<ChildDirectory[]>([]);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    setSiblings(undefined);
    setChain([]);
    if (!meta || uri === VOLUMES_URI) return;
    const pending = new Set<number>();
    let stopped = false;
    const read = async (target: string, purpose: 'chain' | 'siblings') => {
      const id = nextEngineRequestId();
      pending.add(id);
      try {
        const budget = purpose === 'chain' ? { limit: 2, maxExamined: 256 } : { limit: 2000, maxExamined: 8192 };
        return await fetchFolders(target, id, { ...budget, showHidden });
      } finally { pending.delete(id); }
    };
    const follow = async () => {
      const first = firstStep(uri, meta, cache);
      if (!first || !isAncestorDirectoryUri(uri, first.uri)) return;
      const path = [first];
      while (!stopped && path.length < 8) {
        const last = path[path.length - 1];
        const listing = await read(last.uri, 'chain').catch(() => null);
        if (stopped || !listing || listing.incomplete || listing.items.length !== 1) break;
        const [next] = listing.items;
        if (next.stopDescent || !isAncestorDirectoryUri(last.uri, next.uri)) break;
        path.push(next);
        setChain([...path]);
      }
    };
    // Wait for navigation to settle. One sibling read and one serial chain
    // share the same two-request budget as the inactive tree.
    const timer = window.setTimeout(() => {
      if (parent) void read(parent, 'siblings').catch(() => null).then(result => {
        if (!stopped) setSiblings(result);
      });
      void follow();
    }, 200);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      for (const id of pending) void explorerClient.cancel(id).catch(() => {});
    };
  }, [uri, parent, meta, cache, fetchFolders, showHidden, retry]);
  return { siblings: meta && parent ? siblings : undefined, chain: meta ? chain : [], retry: () => setRetry(n => n + 1) };
}

// Query the existing snapshot without publishing a new sort/filter to the file list.
function useFolderMatches(props: Props, term: string) {
  const { meta, uri, showHidden } = props;
  const [result, setResult] = useState<ChildListing>();
  useEffect(() => {
    setResult(undefined);
    if (!term || !meta || uri === VOLUMES_URI) return;
    let stale = false;
    const timer = window.setTimeout(() => {
      void explorerClient.snapshotWindow(meta.snapshot_id, 0, 2000, {
        filterKind: 'folders', filterQuery: term, showHidden, applySort: false,
      }).then(page => {
        if (!stale) setResult({
          items: page.items.filter(item => item.kind === 'directory').map(item => folder(uri, item)),
          incomplete: page.status !== 'complete' || page.items.length < page.view_total,
        });
      }).catch(() => { if (!stale) setResult({ items: [], incomplete: true }); });
    }, 140);
    return () => { stale = true; window.clearTimeout(timer); };
  }, [term, meta, uri, showHidden]);
  return result;
}

function FolderRows({ items, onNavigate, current, pin, showParent, limit = 8 }: {
  items: ChildDirectory[]; onNavigate: Props['onNavigate']; current?: string;
  pin?: boolean; showParent?: boolean; limit?: number;
}) {
  const { t } = useTranslation('common');
  const [count, setCount] = useState(limit);
  return <>
    {items.slice(0, count).map(item => {
      const active = !!current && sameDirectoryUri(current, item.uri);
      const parent = parentDirectoryUri(item.uri);
      const Icon = pin ? IconStar : parent ? IconFolderOpen : IconHardDrive;
      return (
        <button key={item.uri} type="button" aria-current={active ? 'page' : undefined}
          data-active={active || undefined} data-focus-folder={item.uri}
          title={breadcrumbSegments(item.uri).map(part => part.label).join(' › ') || item.name}
          onClick={() => onNavigate(item.uri)}
          className="ov-explorer-nav-item flex w-full min-w-0 items-center gap-2 px-2 py-1.5 text-start">
          <Icon size={13} className={pin ? 'shrink-0 text-amber-500' : 'shrink-0'} />
          <span className="min-w-0 flex-1 truncate">{item.name}</span>
          {showParent && parent && <span className="max-w-[38%] truncate text-[10px] text-[var(--ov-muted)]">
            {directoryDisplayName(parent)}
          </span>}
        </button>
      );
    })}
    {count < items.length && <button type="button" className="ov-btn-ghost max-w-full whitespace-normal! wrap-anywhere"
      onClick={() => setCount(n => n + 24)}>{t('explorer.search_more', { count: items.length - count })}</button>}
  </>;
}

function DeepResults({ uri, query, showHidden, onNavigate }: Pick<Props, 'uri' | 'showHidden' | 'onNavigate'> & { query: string }) {
  const { t } = useTranslation('common');
  const { hits, progress, stop } = useExplorerSearch({ uri, query, kind: 'folders', showHidden });
  const items = useMemo(() => unique(hits.filter(hit => hit.item.kind === 'directory')
    .map(hit => folder(hit.dir_uri, hit.item)).filter(item => within(uri, item.uri))), [uri, hits]);
  return <div className="min-w-0" data-testid="explorer-focus-deep">
    <div className="px-2 py-1 wrap-anywhere text-[var(--ov-muted)]">
      {t('explorer.search_scope', { dir: directoryDisplayName(uri) })}
    </div>
    <div role="status" className="px-2 py-1 wrap-anywhere text-[var(--ov-muted)]">
      {!progress.done ? <>{t('explorer.search_running')} <button type="button" className="ov-btn-ghost" onClick={stop}>{t('explorer.search_stop')}</button></>
        : progress.cancelled ? t('explorer.search_cancelled') : !progress.complete ? t('explorer.search_incomplete') : !items.length ? t('explorer.no_results') : null}
    </div>
    <FolderRows items={items} onNavigate={onNavigate} showParent />
  </div>;
}

export function FocusFolders(props: Props) {
  const { uri, root, parent, locale, quickAccess, locations, meta, cache, showHidden, onNavigate } = props;
  const { t } = useTranslation('common');
  const { siblings, chain, retry } = useNearby(props);
  const [query, setQuery] = useState('');
  const [recursive, setRecursive] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const term = query.trim().toLocaleLowerCase(locale);
  const snapshotMatches = useFolderMatches(props, term);
  const named = (target: string) => ({ uri: target, name: directoryDisplayName(target, t('explorer.location_this_pc')) || target });
  const places = [
    ...locations.locations.map(loc => ({ uri: loc.uri, name: t(`explorer.location_${loc.kind}`) })),
    ...locations.volumes.map(vol => ({ uri: vol.uri, name: vol.label ? `${vol.label} · ${directoryDisplayName(vol.uri)}` : directoryDisplayName(vol.uri) })),
  ];
  const pinned = useMemo(() => quickAccess.pinned
    .filter(target => within(root, target) && !sameDirectoryUri(uri, target))
    .map(target => ({ uri: target, name: directoryDisplayName(target) })), [quickAccess.pinned, root, uri]);
  const pinnedKeys = useMemo(() => new Set(pinned.map(item => normalizeDirectoryKey(item.uri))), [pinned]);
  const recent = quickAccess.recent.map(item => named(item.uri)).filter(item =>
    within(root, item.uri) && !sameDirectoryUri(item.uri, uri) && item.uri !== parent &&
    !pinnedKeys.has(normalizeDirectoryKey(item.uri)));
  const peers = useMemo(() => unique([named(uri), ...(siblings?.items ?? [])])
    .filter(item => within(root, item.uri)), [uri, root, siblings, t]);
  const matches = term && meta ? unique([
    ...pinned, ...recent, ...peers, ...chain, ...places, ...(snapshotMatches?.items ?? []),
    ...breadcrumbSegments(uri).map(part => named(part.uri)),
    ...[...cache.items()].filter(item => item.kind === 'directory').map(item => folder(uri, item)),
  ].filter(item => within(root, item.uri) && item.name.toLocaleLowerCase(locale).includes(term))) : [];
  const group = (label: string, body: ReactNode) => (
    <div className="mt-2 min-w-0 border-t border-[var(--ov-border-subtle)] pt-1.5">
      <div className="px-2 py-1 text-[11px] font-medium wrap-anywhere text-[var(--ov-muted)]">{label}</div>
      {body}
    </div>
  );
  const scope = root ?? uri;
  const visiblePeers = useMemo(() => peers.filter(item => !pinnedKeys.has(normalizeDirectoryKey(item.uri))),
    [peers, pinnedKeys]);
  const visibleRecent = recent.filter(item => !peers.slice(0, 8).some(peer => sameDirectoryUri(peer.uri, item.uri)));
  return <div ref={panel} className="min-w-0" data-testid="explorer-focus" onKeyDown={e => {
    if (e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Escape' && query) {
      e.preventDefault();
      e.stopPropagation();
      setQuery('');
      setRecursive(false);
      panel.current?.querySelector('input')?.focus();
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const links = [...e.currentTarget.querySelectorAll<HTMLElement>('input,button:not(:disabled)')];
    const index = links.indexOf(e.target as HTMLElement);
    e.preventDefault();
    e.stopPropagation();
    links[index + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
  }}>
    <label className="my-1 flex min-w-0 items-center gap-1.5 rounded-md border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-1.5 focus-within:border-[var(--ov-accent)]">
      <IconSearch size={13} className="shrink-0 text-[var(--ov-muted)]" />
      <input type="search" data-testid="explorer-focus-find" aria-label={t('explorer.focus_find')}
        placeholder={t('explorer.focus_find')} className="min-w-0 flex-1 bg-transparent outline-none"
        value={query} onChange={e => { setQuery(e.target.value); setRecursive(false); }}
        onKeyDown={e => {
          if (e.key !== 'Enter' || !term || e.nativeEvent.isComposing) return;
          e.preventDefault();
          e.stopPropagation();
          panel.current?.querySelector<HTMLButtonElement>('[data-focus-folder]')?.click();
        }} />
    </label>
    {term ? <>
      {!recursive && <FolderRows key={term} items={matches} onNavigate={onNavigate} showParent />}
      {!recursive && snapshotMatches?.incomplete && <div role="status" className="p-2 wrap-anywhere">{t('explorer.search_incomplete')}</div>}
      {!matches.length && !recursive && !snapshotMatches?.incomplete && <div role="status" className="p-2">
        {t(snapshotMatches || scope === VOLUMES_URI ? 'explorer.no_results' : 'explorer.loading')}
      </div>}
      {meta && scope !== VOLUMES_URI && (recursive
        ? <DeepResults key={scope + term} uri={scope} query={query.trim()} showHidden={showHidden} onNavigate={onNavigate} />
        : <button type="button" data-testid="explorer-focus-recursive" className="w-full px-2 py-2 text-start wrap-anywhere text-[var(--ov-log-info)]"
            onClick={() => setRecursive(true)}>{t('explorer.focus_deep', { dir: directoryDisplayName(scope) })}</button>)}
    </> : <>
      {!!pinned.length && group(t('explorer.quick_access'), <FolderRows items={pinned} onNavigate={onNavigate} pin showParent limit={4} />)}
      {group(t(parent ? 'explorer.peer_folders' : 'explorer.current_folder'), <>
        {parent && <button type="button" className="ov-explorer-nav-item flex w-full min-w-0 items-center gap-2 px-2 py-1.5"
          data-testid="explorer-focus-up" onClick={() => onNavigate(parent)} title={directoryDisplayName(parent)}>
          <IconArrowUp className="shrink-0" /><span className="truncate">{directoryDisplayName(parent)}</span>
        </button>}
        <FolderRows items={visiblePeers} current={uri} onNavigate={onNavigate} />
        {siblings === null && <div className="flex min-w-0 flex-wrap items-center gap-1 px-2 text-[var(--ov-muted)]">
          <span className="min-w-0 wrap-anywhere">{t('explorer.error')}</span>
          <button type="button" className="ov-btn-ghost" onClick={retry}>{t('explorer.retry')}</button>
        </div>}
        {siblings?.incomplete && <div role="status" className="p-2 wrap-anywhere">{t('explorer.search_incomplete')}</div>}
      </>)}
      {/* Async path discovery must not displace the sibling under the pointer. */}
      {chain.length > 1 && group(t('explorer.direct_path'), <div data-testid="explorer-direct" className="flex min-w-0 flex-wrap items-center px-1">
        {chain.map(item => <button type="button" key={item.uri} onClick={() => onNavigate(item.uri)}
          title={item.name} className="flex min-w-0 max-w-full items-center rounded px-1 py-1 text-[var(--ov-log-info)] hover:bg-[var(--ov-surface)]">
          <IconChevronRight size={10} className="ov-dir-glyph shrink-0" /><span className="truncate">{item.name}</span>
        </button>)}
      </div>)}
      {!!visibleRecent.length && group(t('explorer.recent_locations'), <FolderRows items={visibleRecent} onNavigate={onNavigate} showParent limit={4} />)}
      {!root && !!places.length && group(t('explorer.locations'), <FolderRows items={unique(places)} onNavigate={onNavigate} limit={12} />)}
    </>}
  </div>;
}
