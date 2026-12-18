import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PickerEntry, PickerListing, PickerRoot } from '../generated/desktop/system';
import { engineClient, nextEngineRequestId } from '../services/engineClient';
import type { RecentFileSummary } from '../types/core';
import { useModalFocusTrap } from '../utils/focusTrap';
import { formatResourceUriLocation } from '../utils/resourceUri';
import { DISMISS_PRIORITY, registerDismissible } from '../utils/shortcut';
import { FileTypeBadgeIcon, IconChevronLeft, IconClose, IconFolderOpen, IconSearch } from './Icons';

interface Props {
  currentId: number | null;
  recent: RecentFileSummary[];
  onOpen: (uris: string[]) => void;
  onSystem: () => void;
  onClose: () => void;
}

type Place = 'recent' | 'current' | Extract<PickerRoot, string>;
const places: Place[] = ['recent', 'current', 'downloads', 'documents', 'desktop'];
const pageSize = 40;
const button = 'rounded-md px-3 py-1.5 hover:bg-[var(--ov-surface-hover)] disabled:opacity-40';

export function QuickPicker({ currentId, recent, onOpen, onSystem, onClose }: Props) {
  const { t, i18n } = useTranslation();
  const dialog = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<Place>(currentId ? 'current' : recent.length ? 'recent' : 'downloads');
  const [trail, setTrail] = useState<PickerEntry[]>([]);
  const folder = trail.at(-1);
  const [listing, setListing] = useState<PickerListing | 'error' | null>(null);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [limit, setLimit] = useState(pageSize);
  const [selected, setSelected] = useState<string[]>([]);
  useModalFocusTrap(true, dialog, input);
  useEffect(() => registerDismissible(DISMISS_PRIORITY.MODAL, () => {
    onClose();
    return true;
  }), [onClose]);

  useEffect(() => {
    if (place === 'recent') return;
    if (place === 'current' && currentId === null) {
      setPlace('downloads');
      return;
    }
    let expired = false;
    let pending = true;
    const requestId = nextEngineRequestId();
    const root = place === 'current' ? { current: currentId! } : place;
    engineClient.pickerList({ root, directory: folder?.uri ?? null, requestId }).then(
      (result) => { if (!expired) setListing(result); },
      () => { if (!expired) setListing('error'); },
    ).finally(() => { pending = false; });
    return () => {
      expired = true;
      if (pending) void engineClient.requestCancel(requestId).catch(() => {});
    };
  }, [currentId, place, folder]);

  const entries = useMemo(() => {
    if (place === 'recent') return recent.map((file) => ({
      name: file.display_name, uri: file.local_uri, directory: false,
    }));
    if (!listing || listing === 'error') return [];
    const order = new Intl.Collator(i18n.language, { numeric: true, sensitivity: 'base' });
    return [...listing.entries].sort((a, b) =>
      Number(b.directory) - Number(a.directory) || order.compare(a.name, b.name));
  }, [listing, place, recent, i18n.language]);

  const needle = query.trim().toLocaleLowerCase(i18n.language);
  const matches = needle
    ? entries.filter((entry) => entry.name.toLocaleLowerCase(i18n.language).includes(needle))
    : entries;
  const current = matches[active];
  const busy = place !== 'recent' && listing === null;
  const selectedSet = new Set(selected);

  function filter(value: string) {
    setQuery(value);
    setActive(0);
    setLimit(pageSize);
    if (list.current) list.current.scrollTop = 0;
  }

  function navigate(next: Place, path: PickerEntry[] = []) {
    if (next !== place || path.at(-1) !== folder) setListing(null);
    setPlace(next);
    setTrail(path);
    setSelected([]);
    filter('');
    input.current?.focus();
  }

  function toggle(entry: PickerEntry) {
    if (entry.directory) {
      navigate(place, [...trail, entry]);
      return;
    }
    setSelected((prev) => prev.includes(entry.uri)
      ? prev.filter((uri) => uri !== entry.uri) : [...prev, entry.uri]);
  }

  function confirm() {
    if (selected.length) onOpen(selected);
    else if (current?.directory) toggle(current);
    else if (current) onOpen([current.uri]);
  }

  useEffect(() => {
    list.current?.children[active]?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-black/40 p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-labelledby="picker-title" data-testid="quick-picker"
        ref={dialog} tabIndex={-1} onClick={(e) => e.stopPropagation()}
        className="ov-popover m-auto flex h-[min(32rem,85vh)] w-full min-w-0 max-w-2xl flex-col overflow-hidden rounded-xl text-xs text-[var(--ov-fg)]">
        <div className="flex items-center gap-2 px-4 py-2">
          <h2 id="picker-title" className="min-w-0 truncate text-sm font-semibold">{t('picker.title')}</h2>
          <button type="button" className={button + ' ms-auto'} onClick={onClose} aria-label={t('picker.cancel')}><IconClose /></button>
        </div>
        <div className="mx-4 flex items-center gap-2 rounded-md border border-[var(--ov-border)] bg-[var(--ov-bg)] px-3 focus-within:border-[var(--ov-accent)]">
          <IconSearch />
          <input ref={input} type="text" role="combobox" aria-controls="picker-items" aria-expanded="true"
            aria-activedescendant={current ? 'picker-row-' + active : undefined}
            className="min-w-0 flex-1 bg-transparent py-2.5 text-sm outline-none"
            placeholder={t('picker.filter')} aria-label={t('picker.filter')} value={query}
            onChange={(e) => filter(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const next = Math.max(0, Math.min(matches.length - 1, active + (e.key === 'ArrowDown' ? 1 : -1)));
                setActive(next);
                setLimit((n) => Math.max(n, next + 1));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                if (!e.repeat) confirm();
              } else if (e.key === ' ' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                if (!e.repeat && current) toggle(current);
              } else if (e.key === 'Backspace' && !query && folder) {
                e.preventDefault();
                navigate(place, trail.slice(0, -1));
              }
            }}
          />
        </div>
        <div className="flex flex-wrap gap-1 border-b border-[var(--ov-border-subtle)] px-3 py-2">
          {places.filter((key) => key !== 'current' || currentId).map((key) => (
            <button type="button" key={key} aria-pressed={key === place} onClick={() => navigate(key)}
              className={button + (key === place ? ' bg-[var(--ov-accent-soft)] font-semibold' : ' text-[var(--ov-muted)]')}>
              {t(`picker.${key}`)}
            </button>
          ))}
        </div>
        {folder && (
          <button type="button" className="flex items-center gap-2 px-4 py-2 hover:bg-[var(--ov-surface-hover)]"
            onClick={() => navigate(place, trail.slice(0, -1))} aria-label={t('picker.back')}>
            <IconChevronLeft /><span className="min-w-0 truncate">{folder.name}</span>
          </button>
        )}
        <div role="listbox" id="picker-items" aria-multiselectable="true" aria-busy={busy}
          aria-label={t('picker.title')} ref={list} className="min-h-0 flex-1 overflow-y-auto p-2"
          onScroll={(e) => {
            const el = e.currentTarget;
            if (limit < matches.length && el.scrollHeight - el.clientHeight - el.scrollTop < 120)
              setLimit((n) => n + pageSize);
          }}>
          {matches.slice(0, limit).map((entry, i) => (
            <div key={entry.uri} id={'picker-row-' + i} role="option" aria-selected={selectedSet.has(entry.uri)}
              title={formatResourceUriLocation(entry.uri).fullPath} className={'flex cursor-pointer select-none items-center gap-2 rounded-md px-3 py-2 ' +
                (i === active ? 'bg-[var(--ov-accent-soft)]' : 'hover:bg-[var(--ov-surface-hover)]')}
              onClick={() => {
                if (!entry.directory) setActive(i);
                toggle(entry);
                input.current?.focus();
              }}
              onDoubleClick={() => { if (!entry.directory) onOpen([entry.uri]); }}>
              {entry.directory ? <IconFolderOpen /> : <FileTypeBadgeIcon ext={entry.name.split('.').pop()} />}
              <span className="min-w-0 flex-1 truncate">{entry.name}</span>
              {place === 'recent' && <span dir="auto" className="min-w-0 max-w-[45%] truncate text-[var(--ov-muted)]">{formatResourceUriLocation(entry.uri).directory}</span>}
              {!entry.directory && <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center rounded border border-[var(--ov-border)]">{selectedSet.has(entry.uri) ? '✓' : ''}</span>}
            </div>
          ))}
          {!matches.length && (
            <div role="status" className="p-6 text-center text-[var(--ov-muted)]">
              {t(busy ? 'picker.loading' : listing === 'error' ? 'picker.error' : 'picker.empty')}
            </div>
          )}
        </div>
        {listing && listing !== 'error' && listing.truncated &&
          <p role="status" className="px-4 py-1 text-[var(--ov-muted)]">{t('picker.limited')}</p>}
        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--ov-border-subtle)] p-3">
          <button type="button" className={button + ' border border-[var(--ov-border)]'} onClick={onSystem}>{t('picker.system')}</button>
          <span className="min-w-0 flex-1 truncate text-[var(--ov-muted)]">{t('picker.hint')}</span>
          <button type="button" className={button} onClick={onClose}>{t('picker.cancel')}</button>
          <button type="button" disabled={!current && !selected.length} onClick={confirm}
            className="rounded-md bg-[var(--ov-fg)] px-4 py-1.5 font-medium text-[var(--ov-bg)] disabled:opacity-40">
            {selected.length ? t('picker.selected', { count: selected.length }) : t('picker.open')}
          </button>
        </div>
      </div>
    </div>
  );
}
