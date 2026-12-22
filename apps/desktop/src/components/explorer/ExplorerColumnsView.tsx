import { useTranslation } from 'react-i18next';
import type { ExplorerItem } from '../../generated/core';
import { FileTypeBadgeIcon, IconChevronRight, IconFolderFilled } from '../Icons';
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
        const title = directoryDisplayName(columnUri, t('explorer.location_this_pc')) || t('explorer.directory');
        return (
          <div
            key={columnUri}
            data-testid="explorer-column"
            data-column-uri={columnUri}
            role="listbox"
            aria-label={title}
            aria-activedescendant={
              columnSelection.get(columnUri)
                ? `${viewId}-col-${columnIndex}-${columnSelection.get(columnUri)}`
                : undefined
            }
            tabIndex={0}
            onFocus={() => onFocusColumn(columnIndex)}
            className={`flex min-h-0 w-60 shrink-0 flex-col overflow-hidden border-e border-[var(--ov-border-subtle)] text-xs outline-none ${
              columnIndex === columnFocus ? 'bg-[var(--ov-bg)]' : 'bg-[var(--ov-chrome)]/40'
            }`}
          >
            <div className="ov-explorer-header flex min-w-0 shrink-0 items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium text-[var(--ov-muted)]">
              <IconFolderFilled size={12} className="text-[var(--ov-syn-number)]" />
              <span className="min-w-0 truncate" title={title}>{title}</span>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-1">
              {items === undefined ? (
                <div className="px-2.5 py-2 text-[var(--ov-muted)]">{t('explorer.loading')}</div>
              ) : items.length === 0 ? (
                <div className="px-2.5 py-2 text-[var(--ov-muted)]">{t('explorer.empty')}</div>
              ) : (
                items.map((item) => {
                  const selected = columnSelection.get(columnUri) === item.name;
                  const isDir = item.kind === 'directory' || item.kind === 'volume';
                  const ext = !isDir && item.name.includes('.') ? item.name.split('.').pop()?.toLowerCase() ?? '' : '';
                  return (
                    <div
                      key={item.name}
                      id={`${viewId}-col-${columnIndex}-${item.name}`}
                      role="option"
                      aria-selected={selected}
                      data-testid="explorer-column-item"
                      onClick={() => onSelectColumnItem(columnUri, item, columnIndex)}
                      onDoubleClick={() => {
                        if (isDir) onNavigate(item.uri ?? columnChildUri(columnUri, item.name, true));
                        else onOpenItem({ ...item, uri: item.uri ?? columnChildUri(columnUri, item.name, false) });
                      }}
                      className={`ov-explorer-row flex min-w-0 cursor-default items-center gap-2 px-2 py-1.5 ${
                        selected ? 'bg-[var(--ov-accent-soft)] font-medium' : ''
                      }`}
                    >
                      {isDir ? (
                        <IconFolderFilled size={14} className="text-[var(--ov-syn-number)]" />
                      ) : (
                        <FileTypeBadgeIcon ext={ext} size={14} />
                      )}
                      <span className="min-w-0 flex-1 truncate" title={item.name}>
                        {item.name}
                      </span>
                      {isDir && (
                        <IconChevronRight size={11} className="ov-dir-glyph shrink-0 text-[var(--ov-muted)]" />
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
