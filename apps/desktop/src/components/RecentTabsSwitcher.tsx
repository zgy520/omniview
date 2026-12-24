import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { displayViewOrder, duplicateInstanceIndex, useAppStore } from '../store/appStore';
import { recentViewKey } from '../hooks/useRecentTabSwitcher';
import { directoryTabLabel } from './explorer/directoryUri';
import { formatResourceUriLocation } from '../utils/resourceUri';
import { FileTypeBadgeIcon, IconFolderOpen, IconPin } from './Icons';

export function RecentTabsSwitcher({ keys, index, onSelect, showFilePaths }: {
  keys: readonly string[];
  index: number;
  onSelect: (index: number) => void;
  showFilePaths: boolean;
}) {
  const { t } = useTranslation('common');
  const state = useAppStore.getState();
  const refs = new Map(displayViewOrder(state).map(ref => [recentViewKey(state, ref), ref]));
  const selectedRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { selectedRef.current?.scrollIntoView?.({ block: 'nearest' }); }, [index]);
  return (
    <div data-testid="recent-tabs-switcher" role="dialog" aria-label={t('app_shell.tabs_recent')}
      className="ov-popover fixed inset-x-0 top-[18%] z-[90] mx-auto flex w-96 max-w-[calc(100vw-1rem)] min-w-0 flex-col rounded-lg p-2">
      <div className="min-w-0 wrap-anywhere px-2 text-xs font-semibold text-[var(--ov-muted)]">{t('app_shell.tabs_recent')}</div>
      <div className="min-w-0 max-h-[min(22rem,55vh)] overflow-y-auto">
        {keys.map((key, i) => {
          const ref = refs.get(key);
          if (!ref) return null;
          const tab = ref.kind === 'document' ? state.tabs.find(tab => tab.doc_id === ref.docId) : undefined;
          const dir = ref.kind === 'directory' ? state.directoryTabs.find(tab => tab.viewId === ref.viewId) : undefined;
          const title = tab?.metadata.title ?? (dir && directoryTabLabel(dir.uri,
            showFilePaths ? state.directoryTabs.map(d => d.uri) : [dir.uri], t('explorer.location_this_pc'))) ?? '';
          const loc = showFilePaths && (tab || dir) ? formatResourceUriLocation((tab ?? dir)!.uri).directory : '';
          const pinned = tab ? state.pinnedDocIds.includes(tab.doc_id) : dir?.pinned;
          const duplicate = tab ? duplicateInstanceIndex(state.tabs, tab.doc_id) : null;
          return <button key={key} type="button" ref={i === index ? selectedRef : undefined}
            data-testid={`recent-tab-choice-${i}`} aria-current={i === index ? 'true' : undefined}
            onClick={() => onSelect(i)}
            className={`flex w-full min-w-0 items-center gap-2 rounded px-2 py-1.5 text-start ${i === index ? 'bg-[var(--ov-accent-soft)]' : 'hover:bg-[var(--ov-surface-hover)]'}`}>
            {tab ? <FileTypeBadgeIcon ext={tab.metadata.mime_or_ext} viewerKind={tab.viewer_kind} size={14} /> : <IconFolderOpen size={14} className="shrink-0" />}
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-xs">{title}</span>
              {loc && <span className="truncate text-[10px] text-[var(--ov-muted)]">{loc}</span>}
            </span>
            {duplicate !== null && <span className="shrink-0 text-xs">#{duplicate}</span>}
            {pinned && <IconPin size={11} className="shrink-0 text-[var(--ov-accent)]" />}
          </button>;
        })}
      </div>
      <div className="wrap-anywhere px-2 text-[10px] text-[var(--ov-muted)]">{t('app_shell.tabs_recent_hint')}</div>
    </div>
  );
}
