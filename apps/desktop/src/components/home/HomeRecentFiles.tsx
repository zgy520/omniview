import { useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { RecentFileSummary } from '../../types/core';
import {
  filterRecentFiles,
  indexRecentFile,
  RECENT_PREVIEW_LIMIT,
  recentFormats,
  type RecentFormat,
} from '../../utils/recentFiles';
import { FileTypeBadgeIcon, IconClose, IconFolderOpen, IconSearch, IconStar } from '../Icons';

interface Props {
  files: RecentFileSummary[];
  favoriteUris?: ReadonlySet<string>;
  locale: string;
  onOpen: (uri: string) => void;
  onReveal: (uri: string) => void;
  onToggleFavorite?: (file: RecentFileSummary) => void;
  onContextMenu: (event: MouseEvent, uri: string) => void;
  onRemove: (uri: string) => void;
  onClear: () => void;
}

function formatHumanFileSize(bytes: number | null, whole: Intl.NumberFormat, decimal: Intl.NumberFormat): string {
  if (bytes === null) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${(bytes < 10 ? decimal : whole).format(bytes)} ${units[unit]}`;
}

const actionClass = 'min-w-0 cursor-pointer rounded px-1.5 py-0.5 text-[11px] wrap-anywhere text-[var(--ov-muted)] hover:bg-[var(--ov-surface)] hover:text-[var(--ov-fg)]';
const rowActionClass = 'shrink-0 cursor-pointer rounded p-1 text-[var(--ov-muted)] opacity-0 transition-opacity hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100';

export function HomeRecentFiles({
  files,
  favoriteUris,
  locale,
  onOpen,
  onReveal,
  onToggleFavorite,
  onContextMenu,
  onRemove,
  onClear,
}: Props) {
  const { t } = useTranslation('common');
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [query, setQuery] = useState('');
  const [format, setFormat] = useState<RecentFormat | 'all'>('all');
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState(0);
  const [searchFocused, setSearchFocused] = useState(false);

  const whole = useMemo(() => new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }), [locale]);
  const { entries, counts } = useMemo(() => {
    const decimal = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
    const counts = new Map<RecentFormat, number>();
    const entries = files.map((file) => {
      const entry = indexRecentFile(file);
      counts.set(entry.format, (counts.get(entry.format) ?? 0) + 1);
      return { ...entry, size: formatHumanFileSize(file.file_size, whole, decimal) };
    });
    return { entries, counts };
  }, [files, locale, whole]);

  const filtering = !!query.trim() || format !== 'all';
  const visible = useMemo(() => {
    if (filtering) return filterRecentFiles(entries, query, format);
    return expanded ? entries : entries.slice(0, RECENT_PREVIEW_LIMIT);
  }, [entries, expanded, filtering, format, query]);
  const active = Math.min(selected, visible.length - 1);

  function changeFilters(nextQuery: string, nextFormat: typeof format) {
    setQuery(nextQuery);
    setFormat(nextFormat);
    setExpanded(false);
    setSelected(0);
    if (list.current) list.current.scrollTop = 0;
  }

  function reset() {
    changeFilters('', 'all');
    input.current?.focus();
  }

  // Keep typing focus in the search field. When navigating from a row, move real
  // focus instead so native Enter/Space and the row's other actions still work.
  function navigate(event: KeyboardEvent, row?: number) {
    if (
      event.nativeEvent.isComposing || event.keyCode === 229 || event.defaultPrevented ||
      event.ctrlKey || event.metaKey || event.altKey || event.shiftKey
    ) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      reset();
    } else if (event.key === 'Enter' && row === undefined) {
      event.preventDefault();
      if (!event.repeat && active >= 0) onOpen(visible[active].file.local_uri);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!visible.length) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = Math.min(visible.length - 1, Math.max(0, (row ?? active) + step));
      setSelected(next);
      const target = list.current?.children[next];
      if (row !== undefined) target?.querySelector('button')?.focus({ preventScroll: true });
      target?.scrollIntoView?.({ block: 'nearest' });
    }
  }

  return (
    <div className="min-w-0">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-2">
        <h2 className="min-w-0 wrap-anywhere text-[11px] font-medium text-[var(--ov-muted)]">
          {t('home.recent_heading')}
        </h2>
        <button type="button" data-testid="recent-clear-btn" className={actionClass} onClick={onClear}>
          {t(filtering ? 'home.clear_all_history' : 'home.recent_clear_all')}
        </button>
      </div>
      <div className="mb-2 flex flex-wrap gap-2 text-xs">
        <div className="flex min-w-0 flex-[1_1_14em] items-center gap-2 rounded-md bg-[var(--ov-surface)] px-2 text-[var(--ov-muted)] focus-within:ring-1 focus-within:ring-[var(--ov-accent)]">
          <IconSearch size={14} className="shrink-0" />
          <input
            ref={input}
            role="searchbox"
            autoComplete="off"
            spellCheck={false}
            aria-label={t('home.search')}
            aria-controls={listId}
            placeholder={t('home.search')}
            value={query}
            className="h-8 min-w-0 flex-1 bg-transparent text-[var(--ov-fg)] outline-none"
            onFocus={() => setSearchFocused(true)}
            onBlur={() => setSearchFocused(false)}
            onChange={(event) => changeFilters(event.target.value, format)}
            onKeyDown={(event) => navigate(event)}
          />
          {query && (
            <button
              type="button" className="shrink-0 cursor-pointer p-1" aria-label={t('home.clear_query')}
              onClick={() => { changeFilters('', format); input.current?.focus(); }}
            >
              <IconClose size={12} />
            </button>
          )}
        </div>
        <select
          className="h-8 min-w-0 max-w-full cursor-pointer rounded-md bg-[var(--ov-surface)] px-2 text-[var(--ov-fg)]"
          aria-label={t('home.format')}
          value={format}
          onChange={(event) => changeFilters(query, event.target.value as typeof format)}
        >
          <option value="all">{t('home.formats.all')} ({whole.format(files.length)})</option>
          {recentFormats.map((key) => (counts.has(key) || key === format) && (
            <option key={key} value={key}>
              {t(`home.formats.${key}`)} ({whole.format(counts.get(key) ?? 0)})
            </option>
          ))}
        </select>
      </div>
      {filtering && (
        <div className="mb-1 flex flex-wrap items-center justify-between gap-1 px-2 text-[11px] text-[var(--ov-muted)]">
          <span role="status" className="min-w-0 wrap-anywhere">
            {t('home.matches', { count: visible.length, total: files.length })}
          </span>
          <button type="button" className={actionClass} onClick={reset}>{t('home.reset')}</button>
        </div>
      )}
      <span className="sr-only" aria-live="polite">
        {searchFocused && visible[active]?.file.display_name}
      </span>
      <ul id={listId} ref={list} className="flex max-h-[48vh] flex-col gap-0.5 overflow-y-auto">
        {visible.map(({ file, ext, size }, index) => (
          <li
            key={file.local_uri}
            className={`group flex shrink-0 items-center rounded-md transition-colors hover:bg-[var(--ov-surface)] ${
              index === active && (searchFocused || filtering) ? 'bg-[var(--ov-accent-soft)]' : ''
            }`}
          >
            <button
              type="button"
              onClick={() => onOpen(file.local_uri)}
              onFocus={() => setSelected(index)}
              onKeyDown={(event) => navigate(event, index)}
              onContextMenu={(event) => onContextMenu(event, file.local_uri)}
              className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2.5 px-2 py-1.5 text-start"
            >
              <span className="flex min-w-0 items-center gap-2.5">
                <FileTypeBadgeIcon ext={ext} size={15} />
                <span className="truncate text-[13px] text-[var(--ov-fg)]">{file.display_name}</span>
              </span>
              {size && <span className="ov-num shrink-0 text-[11px] text-[var(--ov-muted)]">{size}</span>}
            </button>
            {onToggleFavorite && (
              <button
                type="button"
                data-testid="recent-favorite-btn"
                aria-pressed={favoriteUris?.has(file.local_uri) ?? false}
                title={t(
                  favoriteUris?.has(file.local_uri)
                    ? 'home.favorite_remove'
                    : 'home.favorite_add',
                )}
                aria-label={t(
                  favoriteUris?.has(file.local_uri)
                    ? 'home.favorite_remove'
                    : 'home.favorite_add',
                )}
                onClick={() => onToggleFavorite(file)}
                className={`${rowActionClass} ${
                  favoriteUris?.has(file.local_uri)
                    ? 'text-amber-500 opacity-100'
                    : ''
                }`}
              >
                <IconStar size={12} />
              </button>
            )}
            <button
              type="button" className={rowActionClass}
              title={t('app_shell.reveal_in_folder')} aria-label={t('app_shell.reveal_in_folder')}
              onClick={() => onReveal(file.local_uri)}
            >
              <IconFolderOpen size={12} />
            </button>
            <button
              type="button" className={`${rowActionClass} me-1.5`} data-testid="recent-remove-btn"
              title={t('home.recent_remove_item')} aria-label={t('home.recent_remove_item')}
              onClick={() => onRemove(file.local_uri)}
            >
              <IconClose size={12} />
            </button>
          </li>
        ))}
      </ul>
      {!filtering && files.length > RECENT_PREVIEW_LIMIT && (
        <div className="mt-2 text-center">
          <button
            type="button" className={actionClass} aria-controls={listId} aria-expanded={expanded}
            onClick={() => { if (expanded) reset(); else setExpanded(true); }}
          >
            {t(expanded ? 'home.show_less' : 'home.show_more', { total: files.length })}
          </button>
        </div>
      )}
    </div>
  );
}
