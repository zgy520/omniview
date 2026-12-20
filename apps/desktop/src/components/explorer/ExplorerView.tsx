import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  ExplorerItem,
  ExplorerLocations,
  ExplorerSnapshotMeta,
} from '../../generated/core';
import { explorerClient } from '../../services/explorerClient';
import { registerViewCommandProvider } from '../../utils/commandRegistry';
import { registerModeKeyHandler, setActiveKeyMode } from '../../utils/shortcut';
import { IconFolderOpen } from '../Icons';
import { breadcrumbSegments, directoryDisplayName, parentDirectoryUri } from './directoryUri';

/** Minimal read-only list cap (EXP-02); virtualization replaces this in EXP-03. */
export const EXPLORER_RENDER_LIMIT = 500;

export interface ExplorerViewProps {
  viewId: string;
  uri: string;
  locale: string;
  onNavigate: (viewId: string, uri: string) => void;
  onOpenDocument: (uri: string) => void;
}

function formatSize(bytes: number | null, locale: string): string {
  if (bytes === null) return '';
  return new Intl.NumberFormat(locale, {
    style: 'unit',
    unit: bytes < 1024 ? 'byte' : bytes < 1024 ** 2 ? 'kilobyte' : bytes < 1024 ** 3 ? 'megabyte' : 'gigabyte',
    maximumFractionDigits: 1,
  }).format(bytes < 1024 ? bytes : bytes / 1024 ** (bytes < 1024 ** 2 ? 1 : bytes < 1024 ** 3 ? 2 : 3));
}

function formatModified(epochMs: number | null, locale: string): string {
  if (epochMs === null) return '';
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(epochMs),
  );
}

/**
 * Minimal read-only directory list over the engine snapshot (EXP-02).
 * Breadcrumbs + locations only: address text input stays closed per the
 * EXP-01 review until EXP-04 re-examines native input cost.
 */
export function ExplorerView({ viewId, uri, locale, onNavigate, onOpenDocument }: ExplorerViewProps) {
  const { t } = useTranslation('common');
  const [meta, setMeta] = useState<ExplorerSnapshotMeta | null>(null);
  const [items, setItems] = useState<ExplorerItem[]>([]);
  const [locations, setLocations] = useState<ExplorerLocations>({ locations: [], volumes: [] });
  const [selected, setSelected] = useState(0);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const generationRef = useRef(0);
  const snapshotIdRef = useRef(0);
  const requestIdRef = useRef(0);

  const load = useCallback(async () => {
    const generation = ++generationRef.current;
    setLoading(true);
    setError(false);
    if (requestIdRef.current) void explorerClient.cancel(requestIdRef.current).catch(() => {});
    try {
      const { meta: nextMeta, requestId } = await explorerClient.snapshotOpen({
        uri,
        viewId,
        generation,
        locale,
      });
      requestIdRef.current = requestId;
      if (generation !== generationRef.current) {
        void explorerClient.snapshotClose(nextMeta.snapshot_id).catch(() => {});
        return;
      }
      snapshotIdRef.current = nextMeta.snapshot_id;
      const window = await explorerClient.snapshotWindow(
        nextMeta.snapshot_id,
        0,
        EXPLORER_RENDER_LIMIT,
      );
      if (generation !== generationRef.current) return;
      setMeta(nextMeta);
      setItems(window.items);
      setSelected(0);
    } catch {
      if (generation === generationRef.current) {
        setError(true);
        setMeta(null);
        setItems([]);
      }
    } finally {
      if (generation === generationRef.current) setLoading(false);
    }
  }, [uri, viewId, locale]);

  useEffect(() => {
    void load();
    return () => {
      generationRef.current += 1;
      if (requestIdRef.current) void explorerClient.cancel(requestIdRef.current).catch(() => {});
      if (snapshotIdRef.current) {
        void explorerClient.snapshotClose(snapshotIdRef.current).catch(() => {});
        snapshotIdRef.current = 0;
      }
    };
  }, [load]);

  useEffect(() => {
    let cancelled = false;
    void explorerClient
      .locations()
      .then((next) => {
        if (!cancelled) setLocations(next);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const openItem = useCallback(
    (item: ExplorerItem) => {
      if (!item.uri) return;
      if (item.kind === 'directory' || item.kind === 'volume') onNavigate(viewId, item.uri);
      else onOpenDocument(item.uri);
    },
    [onNavigate, onOpenDocument, viewId],
  );

  // mode:explorer keyboard dimension: arrows move, Enter opens, Backspace goes up.
  useEffect(() => {
    setActiveKeyMode('mode:explorer', viewId);
    const unregister = registerModeKeyHandler('mode:explorer', viewId, (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return false;
      if (e.key === 'ArrowDown') {
        setSelected((s) => Math.min(s + 1, Math.max(0, items.length - 1)));
        return true;
      }
      if (e.key === 'ArrowUp') {
        setSelected((s) => Math.max(0, s - 1));
        return true;
      }
      if (e.key === 'Enter' && items[selected]) {
        openItem(items[selected]);
        return true;
      }
      if (e.key === 'Backspace') {
        const parent = parentDirectoryUri(uri);
        if (parent) onNavigate(viewId, parent);
        return true;
      }
      return false;
    });
    return () => {
      unregister();
      setActiveKeyMode(null);
    };
  }, [viewId, items, selected, openItem, uri, onNavigate]);

  useEffect(
    () =>
      registerViewCommandProvider(viewId, 'mode:explorer', () => [
        {
          id: 'explorer.open_folder',
          label: t('explorer.open_folder'),
          run: () => {},
        },
        {
          id: 'explorer.up',
          label: t('explorer.up'),
          run: () => {
            const parent = parentDirectoryUri(uri);
            if (parent) onNavigate(viewId, parent);
          },
        },
      ]),
    [viewId, uri, onNavigate, t],
  );

  const continueScan = useCallback(async () => {
    if (!snapshotIdRef.current) return;
    try {
      const nextMeta = await explorerClient.snapshotContinue(snapshotIdRef.current);
      if (!nextMeta) return;
      const window = await explorerClient.snapshotWindow(
        nextMeta.snapshot_id,
        0,
        EXPLORER_RENDER_LIMIT,
      );
      setMeta(nextMeta);
      setItems(window.items);
    } catch {
      setError(true);
    }
  }, []);

  const crumbs = breadcrumbSegments(uri);
  const parent = parentDirectoryUri(uri);

  return (
    <div data-testid="explorer-view" className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
      <nav
        aria-label={t('explorer.locations')}
        className="flex w-44 shrink-0 flex-col gap-0.5 overflow-y-auto border-e border-[var(--ov-border-subtle)] p-2 text-xs"
      >
        <div className="px-1 pb-1 font-medium text-[var(--ov-muted)]">{t('explorer.locations')}</div>
        {locations.locations.map((loc) => (
          <button
            key={`${loc.kind}:${loc.uri}`}
            type="button"
            onClick={() => onNavigate(viewId, loc.uri)}
            className="min-w-0 truncate rounded px-1.5 py-1 text-start hover:bg-[var(--ov-surface-hover)]"
          >
            {t(`explorer.location_${loc.kind}`)}
          </button>
        ))}
        {locations.volumes.length > 0 && (
          <div className="px-1 pb-1 pt-2 font-medium text-[var(--ov-muted)]">
            {t('explorer.volumes')}
          </div>
        )}
        {locations.volumes.map((vol) => (
          <button
            key={vol.uri}
            type="button"
            onClick={() => onNavigate(viewId, vol.uri)}
            className="min-w-0 truncate rounded px-1.5 py-1 text-start hover:bg-[var(--ov-surface-hover)]"
          >
            {vol.label || directoryDisplayName(vol.uri) || vol.uri}
          </button>
        ))}
      </nav>

      <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex min-w-0 items-center gap-1 border-b border-[var(--ov-border-subtle)] px-2 py-1.5 text-xs">
          <button
            type="button"
            aria-label={t('explorer.up')}
            title={t('explorer.up')}
            disabled={!parent}
            onClick={() => parent && onNavigate(viewId, parent)}
            className="ov-btn-ghost shrink-0 disabled:opacity-40"
          >
            ↑
          </button>
          <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden">
            {crumbs.map((crumb, index) => (
              <span key={crumb.uri} className="flex min-w-0 items-center gap-0.5">
                {index > 0 && <span className="shrink-0 text-[var(--ov-muted)]">/</span>}
                <button
                  type="button"
                  title={crumb.label}
                  onClick={() => onNavigate(viewId, crumb.uri)}
                  className="min-w-0 truncate rounded px-1 py-0.5 hover:bg-[var(--ov-surface-hover)]"
                >
                  {crumb.label}
                </button>
              </span>
            ))}
          </div>
          {meta && (
            <span className="shrink-0 text-[var(--ov-muted)]">
              {t('explorer.showing', { shown: items.length, total: meta.total_known })}
            </span>
          )}
        </div>

        {meta?.status === 'truncated' && (
          <div role="status" className="flex items-center gap-2 px-3 py-1 text-xs text-[var(--ov-muted)]">
            <span>{t('explorer.truncated', { count: meta.total_known })}</span>
            {meta.can_continue && (
              <button type="button" onClick={() => void continueScan()} className="ov-btn-ghost">
                {t('explorer.continue_scan')}
              </button>
            )}
          </div>
        )}
        {meta?.status === 'partial' && (
          <div role="status" className="px-3 py-1 text-xs text-[var(--ov-muted)]">
            {t('explorer.partial', { count: meta.skipped })}
          </div>
        )}

        {loading ? (
          <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
            {t('explorer.loading')}
          </div>
        ) : error ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-xs text-[var(--ov-muted)]">
            <span>{t('explorer.error')}</span>
            <button type="button" onClick={() => void load()} className="ov-btn-ghost">
              {t('explorer.retry')}
            </button>
          </div>
        ) : items.length === 0 ? (
          <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
            {t('explorer.empty')}
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-auto" role="listbox" aria-label={t('explorer.directory')}>
            <table className="w-full table-fixed text-xs">
              <thead>
                <tr className="text-start text-[var(--ov-muted)]">
                  <th className="px-3 py-1 text-start font-medium">{t('explorer.name')}</th>
                  <th className="w-36 px-2 py-1 text-start font-medium">{t('explorer.modified')}</th>
                  <th className="w-24 px-2 py-1 text-start font-medium">{t('explorer.kind')}</th>
                  <th className="w-24 px-2 py-1 text-end font-medium">{t('explorer.size')}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item, index) => (
                  <tr
                    key={`${item.name}:${index}`}
                    role="option"
                    aria-selected={index === selected}
                    data-testid="explorer-item"
                    onClick={() => setSelected(index)}
                    onDoubleClick={() => openItem(item)}
                    className={`cursor-default ${index === selected ? 'bg-[var(--ov-accent-soft)]' : ''} ${item.attrs.hidden ? 'opacity-60' : ''}`}
                  >
                    <td className="min-w-0 px-3 py-1">
                      <span className="flex min-w-0 items-center gap-1.5">
                        {(item.kind === 'directory' || item.kind === 'volume') && (
                          <IconFolderOpen size={13} className="shrink-0" />
                        )}
                        <span className="min-w-0 truncate" title={item.name}>
                          {item.name}
                        </span>
                        {item.is_link && (
                          <span className="shrink-0 text-[10px] text-[var(--ov-muted)]">
                            {t('explorer.link')}
                          </span>
                        )}
                        {item.attrs.cloud_placeholder && (
                          <span className="shrink-0 text-[10px] text-[var(--ov-muted)]">
                            {t('explorer.cloud_placeholder')}
                          </span>
                        )}
                        {item.attrs.hidden && (
                          <span className="shrink-0 text-[10px] text-[var(--ov-muted)]">
                            {t('explorer.hidden')}
                          </span>
                        )}
                      </span>
                    </td>
                    <td className="truncate px-2 py-1 text-[var(--ov-muted)]">
                      {formatModified(item.modified_at, locale)}
                    </td>
                    <td className="truncate px-2 py-1 text-[var(--ov-muted)]">
                      {item.kind === 'directory' || item.kind === 'volume'
                        ? t('explorer.folder_kind')
                        : t('explorer.file_kind')}
                    </td>
                    <td className="truncate px-2 py-1 text-end text-[var(--ov-muted)]">
                      {formatSize(item.size_bytes, locale)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
