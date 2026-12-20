import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { ExplorerSnapshotMeta } from '../../generated/core';
import { parentDirectoryUri } from './directoryUri';
import type { ExplorerDensity } from './ExplorerView';

export interface BreadcrumbItem {
  uri: string;
  label: string;
}

export interface DirLinkItem {
  name: string;
  uri: string;
}

export interface SiblingMenuState {
  crumbUri: string;
  items: DirLinkItem[];
}

export interface ExplorerToolbarProps {
  uri: string;
  parent: string | null;
  crumbs: BreadcrumbItem[];
  canBack: boolean;
  canForward: boolean;
  onGoBack: () => void;
  onGoForward: () => void;
  onNavigate: (uri: string) => void;
  siblingMenu: SiblingMenuState | null;
  onToggleSiblingMenu: (crumbUri: string) => void;
  sortState: 'stable' | 'temporary';
  onRefresh: () => void;
  density: ExplorerDensity;
  onSetDensity: (density: ExplorerDensity) => void;
  viewMode: 'list' | 'columns' | 'grid';
  onSelectList: () => void;
  onSelectColumns: () => void;
  onSelectGrid: () => void;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  previewHidden: boolean;
  onTogglePreview: () => void;
  onOpenInSplit?: (uri: string) => void;
  canCompareSelected: boolean;
  onCompareSelected: () => void;
  collectionOpen: boolean;
  collectionCount: number;
  onToggleCollection: () => void;
  meta: ExplorerSnapshotMeta | null;
  viewTotal: number;
  addressOpen: boolean;
  addressInputRef: RefObject<HTMLInputElement | null>;
  addressText: string;
  addressInvalid: boolean;
  addressSuggestions: DirLinkItem[];
  onAddressChange: (value: string) => void;
  onAddressSubmit: () => void;
  onAddressClose: () => void;
}

export function ExplorerToolbar({
  uri,
  parent,
  crumbs,
  canBack,
  canForward,
  onGoBack,
  onGoForward,
  onNavigate,
  siblingMenu,
  onToggleSiblingMenu,
  sortState,
  onRefresh,
  density,
  onSetDensity,
  viewMode,
  onSelectList,
  onSelectColumns,
  onSelectGrid,
  sidebarOpen,
  onToggleSidebar,
  previewHidden,
  onTogglePreview,
  onOpenInSplit,
  canCompareSelected,
  onCompareSelected,
  collectionOpen,
  collectionCount,
  onToggleCollection,
  meta,
  viewTotal,
  addressOpen,
  addressInputRef,
  addressText,
  addressInvalid,
  addressSuggestions,
  onAddressChange,
  onAddressSubmit,
  onAddressClose,
}: ExplorerToolbarProps) {
  const { t } = useTranslation('common');

  return (
    <>
      <div className="relative flex min-w-0 items-center gap-1 border-b border-[var(--ov-border-subtle)] px-2 py-1.5 text-xs">
        <button
          type="button"
          aria-label={t('explorer.back')}
          title={t('explorer.back')}
          disabled={!canBack}
          onClick={onGoBack}
          className="ov-btn-ghost shrink-0 disabled:opacity-40"
        >
          ←
        </button>
        <button
          type="button"
          aria-label={t('explorer.forward')}
          title={t('explorer.forward')}
          disabled={!canForward}
          onClick={onGoForward}
          className="ov-btn-ghost shrink-0 disabled:opacity-40"
        >
          →
        </button>
        <button
          type="button"
          aria-label={t('explorer.up')}
          title={t('explorer.up')}
          disabled={!parent}
          onClick={() => parent && onNavigate(parent)}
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
                onClick={() => onNavigate(crumb.uri)}
                className="min-w-0 truncate rounded px-1 py-0.5 hover:bg-[var(--ov-surface-hover)]"
              >
                {crumb.label}
              </button>
              {parentDirectoryUri(crumb.uri) && (
                <button
                  type="button"
                  aria-label={t('explorer.siblings')}
                  aria-haspopup="menu"
                  aria-expanded={siblingMenu?.crumbUri === crumb.uri}
                  data-testid={`explorer-siblings-${crumb.uri}`}
                  onClick={() => onToggleSiblingMenu(crumb.uri)}
                  className="shrink-0 rounded px-0.5 text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)]"
                >
                  ▾
                </button>
              )}
            </span>
          ))}
        </div>
        {sortState === 'temporary' && (
          <span role="status" className="shrink-0 text-[var(--ov-muted)]">
            {t('explorer.sorting')}
          </span>
        )}
        <button
          type="button"
          aria-label={t('explorer.refresh')}
          title={t('explorer.refresh')}
          onClick={onRefresh}
          className="ov-btn-ghost shrink-0"
        >
          ↻
        </button>
        <button
          type="button"
          aria-pressed={density === 'detailed'}
          onClick={() => onSetDensity('detailed')}
          className="ov-btn-ghost shrink-0"
        >
          {t('explorer.view_detailed')}
        </button>
        <button
          type="button"
          aria-pressed={density === 'compact'}
          onClick={() => onSetDensity('compact')}
          className="ov-btn-ghost shrink-0"
        >
          {t('explorer.view_compact')}
        </button>
        <button
          type="button"
          aria-pressed={viewMode === 'list'}
          data-testid="explorer-view-list"
          onClick={onSelectList}
          className="ov-btn-ghost shrink-0"
        >
          {t('explorer.view_list')}
        </button>
        <button
          type="button"
          aria-pressed={viewMode === 'columns'}
          data-testid="explorer-view-columns"
          onClick={onSelectColumns}
          className="ov-btn-ghost shrink-0"
        >
          {t('explorer.view_columns')}
        </button>
        <button
          type="button"
          aria-pressed={sidebarOpen}
          data-testid="explorer-toggle-sidebar"
          onClick={onToggleSidebar}
          className="ov-btn-ghost shrink-0"
        >
          {t('explorer.locations')}
        </button>
        <button
          type="button"
          aria-pressed={!previewHidden}
          data-testid="explorer-toggle-preview"
          onClick={onTogglePreview}
          className="ov-btn-ghost shrink-0"
        >
          {t('explorer.preview')}
        </button>
        <button
          type="button"
          aria-pressed={viewMode === 'grid'}
          data-testid="explorer-view-grid"
          onClick={onSelectGrid}
          className="ov-btn-ghost shrink-0"
        >
          {t('explorer.view_grid')}
        </button>
        {onOpenInSplit && (
          <button
            type="button"
            data-testid="explorer-open-in-split"
            onClick={() => onOpenInSplit(uri)}
            className="ov-btn-ghost shrink-0"
          >
            {t('explorer.open_in_split')}
          </button>
        )}
        {canCompareSelected && (
          <button
            type="button"
            data-testid="explorer-compare-selected"
            onClick={onCompareSelected}
            className="ov-btn-ghost shrink-0"
          >
            {t('explorer.compare_selected')}
          </button>
        )}
        <button
          type="button"
          aria-pressed={collectionOpen}
          data-testid="explorer-collection-toggle"
          onClick={onToggleCollection}
          className="ov-btn-ghost shrink-0"
        >
          {t('explorer.collection', { count: collectionCount })}
        </button>
        {meta && (
          <span className="shrink-0 text-[var(--ov-muted)]">
            {t('explorer.showing', { shown: viewTotal, total: meta.total_known })}
          </span>
        )}
      </div>

      {siblingMenu && (
        <div
          role="menu"
          aria-label={t('explorer.siblings')}
          data-testid="explorer-sibling-menu"
          className="ov-popover absolute start-24 top-9 z-30 flex max-h-64 w-56 flex-col overflow-y-auto rounded-lg p-1 text-xs"
        >
          {siblingMenu.items.length === 0 ? (
            <span className="px-2 py-1 text-[var(--ov-muted)]">{t('explorer.empty')}</span>
          ) : (
            siblingMenu.items.map((item) => (
              <button
                key={item.uri}
                type="button"
                role="menuitem"
                title={item.name}
                onClick={() => onNavigate(item.uri)}
                className="min-w-0 truncate rounded px-2 py-1 text-start hover:bg-[var(--ov-surface-hover)]"
              >
                {item.name}
              </button>
            ))
          )}
        </div>
      )}
      {addressOpen && (
        <div className="relative flex min-w-0 items-center gap-1 border-b border-[var(--ov-border-subtle)] px-2 py-1 text-xs">
          <label className="flex min-w-0 flex-1 items-center gap-1">
            <span className="shrink-0 text-[var(--ov-muted)]">{t('explorer.address')}</span>
            <input
              ref={addressInputRef}
              data-testid="explorer-address-input"
              value={addressText}
              placeholder={t('explorer.address_placeholder')}
              aria-label={t('explorer.address')}
              aria-invalid={addressInvalid || undefined}
              onChange={(e) => onAddressChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') onAddressSubmit();
                else if (e.key === 'Escape') onAddressClose();
              }}
              className="min-w-0 flex-1 rounded border border-[var(--ov-border-subtle)] bg-transparent px-1.5 py-0.5 outline-none"
            />
          </label>
          {addressInvalid && (
            <span role="alert" className="shrink-0 text-[var(--ov-muted)]">
              {t('explorer.address_invalid')}
            </span>
          )}
          {addressSuggestions.length > 0 && (
            <div
              role="listbox"
              aria-label={t('explorer.address')}
              data-testid="explorer-address-suggestions"
              className="ov-popover absolute start-16 top-full z-30 flex w-56 flex-col rounded-lg p-1"
            >
              {addressSuggestions.map((item) => (
                <button
                  key={item.uri}
                  type="button"
                  role="option"
                  aria-selected="false"
                  title={item.name}
                  onClick={() => {
                    onAddressClose();
                    onNavigate(item.uri);
                  }}
                  className="min-w-0 truncate rounded px-2 py-1 text-start hover:bg-[var(--ov-surface-hover)]"
                >
                  {item.name}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );
}
