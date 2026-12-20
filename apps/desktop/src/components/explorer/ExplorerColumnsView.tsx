import { useTranslation } from 'react-i18next';
import type { ExplorerItem } from '../../generated/core';
import { IconFolderOpen } from '../Icons';
import { columnChildUri } from './columns';
import { directoryDisplayName } from './directoryUri';

export interface ExplorerColumnsViewProps {
  viewId: string;
  chain: string[];
  shownColumns: string[];
  columnItems: ReadonlyMap<string, ExplorerItem[]>;
  columnSelection: ReadonlyMap<string, string>;
  columnFocus: number;
  onFocusColumn: (columnIndex: number) => void;
  onSelectColumnItem: (columnUri: string, item: ExplorerItem, columnIndex: number) => void;
  onNavigate: (uri: string) => void;
  onOpenItem: (item: ExplorerItem) => void;
}

export function ExplorerColumnsView({
  viewId,
  chain,
  shownColumns,
  columnItems,
  columnSelection,
  columnFocus,
  onFocusColumn,
  onSelectColumnItem,
  onNavigate,
  onOpenItem,
}: ExplorerColumnsViewProps) {
  const { t } = useTranslation('common');

  return (
    <div
      data-testid="explorer-columns"
      className="flex min-h-0 min-w-0 flex-1 overflow-hidden"
    >
      {shownColumns.map((columnUri) => {
        const columnIndex = chain.indexOf(columnUri);
        const items = columnItems.get(columnUri);
        return (
          <div
            key={columnUri}
            data-testid="explorer-column"
            data-column-uri={columnUri}
            role="listbox"
            aria-label={directoryDisplayName(columnUri) || t('explorer.directory')}
            aria-activedescendant={
              columnSelection.get(columnUri)
                ? `${viewId}-col-${columnIndex}-${columnSelection.get(columnUri)}`
                : undefined
            }
            tabIndex={0}
            onFocus={() => onFocusColumn(columnIndex)}
            className={`flex min-h-0 w-56 shrink-0 flex-col overflow-y-auto border-e border-[var(--ov-border-subtle)] text-xs outline-none ${
              columnIndex === columnFocus
                ? 'outline outline-1 -outline-offset-1 outline-[var(--ov-accent)]'
                : ''
            }`}
          >
            {items === undefined ? (
              <div className="px-3 py-2 text-[var(--ov-muted)]">{t('explorer.loading')}</div>
            ) : items.length === 0 ? (
              <div className="px-3 py-2 text-[var(--ov-muted)]">{t('explorer.empty')}</div>
            ) : (
              items.map((item) => {
                const selected = columnSelection.get(columnUri) === item.name;
                const isDir = item.kind === 'directory' || item.kind === 'volume';
                return (
                  <div
                    key={item.name}
                    id={`${viewId}-col-${columnIndex}-${item.name}`}
                    role="option"
                    aria-selected={selected}
                    data-testid="explorer-column-item"
                    onClick={() => onSelectColumnItem(columnUri, item, columnIndex)}
                    onDoubleClick={() => {
                      if (isDir) onNavigate(columnChildUri(columnUri, item.name, true));
                      else onOpenItem(item);
                    }}
                    className={`flex min-w-0 cursor-default items-center gap-1.5 px-3 py-1 ${
                      selected ? 'bg-[var(--ov-accent-soft)]' : ''
                    }`}
                  >
                    {isDir && <IconFolderOpen size={13} className="shrink-0" />}
                    <span className="min-w-0 flex-1 truncate" title={item.name}>
                      {item.name}
                    </span>
                    {isDir && (
                      <span aria-hidden="true" className="shrink-0 text-[var(--ov-muted)]">
                        ›
                      </span>
                    )}
                  </div>
                );
              })
            )}
          </div>
        );
      })}
    </div>
  );
}
