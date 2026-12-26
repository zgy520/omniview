import { useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { trapModalFocusKeyDown } from '../../utils/focusTrap';
import { useExplorerPlacement, useExplorerPopover } from './useExplorerPopover';
import { useTranslation } from 'react-i18next';
import type { ExplorerSnapshotMeta } from '../../generated/core';
import {
  IconArrowLeft,
  IconArrowRight,
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconEye,
  IconEyeOff,
  IconFilePlus,
  IconFolderFilled,
  IconFolderPlus,
  IconPreview,
  IconRefresh,
  IconSidebar,
  IconSliders,
  IconStar,
  IconViewColumns,
  IconViewGrid,
  IconViewList,
} from '../Icons';
import { parentDirectoryUri, sameDirectoryUri } from './directoryUri';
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
  status: 'loading' | 'ready' | 'error';
  incomplete?: boolean;
}

export interface ExplorerToolbarProps {
  uri: string;
  parent: string | null;
  workRoot?: string | null;
  crumbs: BreadcrumbItem[];
  canBack: boolean;
  canForward: boolean;
  onGoBack: () => void;
  onGoForward: () => void;
  onNavigate: (uri: string) => void;
  isCurrentPinned: boolean;
  onTogglePinCurrent: () => void;
  siblingMenu: SiblingMenuState | null;
  onToggleSiblingMenu: (crumbUri: string) => void;
  sortState: 'stable' | 'temporary';
  onRefresh: () => void;
  density: ExplorerDensity;
  onSetDensity: (density: ExplorerDensity) => void;
  showHidden: boolean;
  onToggleShowHidden: () => void;
  prefScope: 'global' | 'directory';
  onSetPrefScope: (scope: 'global' | 'directory') => void;
  viewOptionsOpen: boolean;
  onToggleViewOptions: () => void;
  viewMode: 'list' | 'columns' | 'grid';
  onSelectList: () => void;
  /** Absent while the columns view is withheld. */
  onSelectColumns?: () => void;
  onSelectGrid: () => void;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  previewHidden: boolean;
  onTogglePreview: () => void;
  canCompareSelected: boolean;
  onCompareSelected: () => void;
  meta: ExplorerSnapshotMeta | null;
  addressOpen: boolean;
  addressInputRef: RefObject<HTMLInputElement | null>;
  addressInvalid: boolean;
  addressSuggestions: DirLinkItem[];
  onOpenAddress: () => void;
  onAddressChange: (value: string) => void;
  onAddressSubmit: () => void;
  onAddressClose: () => void;
  onPastePath: () => void;
  canWrite?: boolean;
  onNewFile?: () => void;
  onNewFolder?: () => void;
  dropTargetUri?: string | null;
  onCrumbDragOver?: (crumbUri: string, event: DragEvent) => void;
  onCrumbDragLeave?: () => void;
  onCrumbDrop?: (crumbUri: string, event: DragEvent) => void;
}

export function ExplorerToolbar({
  uri,
  parent,
  workRoot,
  crumbs,
  canBack,
  canForward,
  onGoBack,
  onGoForward,
  onNavigate,
  isCurrentPinned,
  onTogglePinCurrent,
  siblingMenu,
  onToggleSiblingMenu,
  sortState,
  onRefresh,
  density,
  onSetDensity,
  showHidden,
  onToggleShowHidden,
  prefScope,
  onSetPrefScope,
  viewOptionsOpen,
  onToggleViewOptions,
  viewMode,
  onSelectList,
  onSelectColumns,
  onSelectGrid,
  sidebarOpen,
  onToggleSidebar,
  previewHidden,
  onTogglePreview,
  canCompareSelected,
  onCompareSelected,
  addressOpen,
  addressInputRef,
  addressInvalid,
  addressSuggestions,
  onOpenAddress,
  onAddressChange,
  onAddressSubmit,
  onAddressClose,
  onPastePath,
  canWrite = false,
  onNewFile,
  onNewFolder,
  dropTargetUri,
  onCrumbDragOver,
  onCrumbDragLeave,
  onCrumbDrop,
}: ExplorerToolbarProps) {
  const { t } = useTranslation('common');
  const [picked, setPicked] = useState(-1);
  const suggestionId = useId();
  const suggestionPanel = useRef<HTMLDivElement>(null);
  const suggesting = addressOpen && addressSuggestions.length > 0;
  useExplorerPlacement(suggesting, addressInputRef, suggestionPanel);
  useEffect(() => {
    suggestionPanel.current?.querySelector('[aria-selected=true]')?.scrollIntoView?.({ block: 'nearest' });
  }, [picked]);
  const options = useExplorerPopover(viewOptionsOpen, onToggleViewOptions);
  const siblings = useExplorerPopover(siblingMenu?.crumbUri, () => {
    if (siblingMenu) onToggleSiblingMenu(siblingMenu.crumbUri);
  });
  useEffect(() => {
    const panel = siblings.panelRef.current;
    if (panel && document.activeElement === panel && siblingMenu?.status === 'ready') {
      panel.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
    }
  }, [siblingMenu, siblings.panelRef]);
  // Reset before the new list can receive its first arrow key.
  useLayoutEffect(() => setPicked(-1), [addressSuggestions]);
  // A deep path keeps the current folder in view; ancestors scroll off the start.
  const crumbStrip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const strip = crumbStrip.current;
    if (!strip) return;
    const showCurrent = () => {
      strip.scrollLeft = document.documentElement.dir === 'rtl' ? -strip.scrollWidth : strip.scrollWidth;
    };
    showCurrent();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(showCurrent);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [uri, addressOpen]);

  return (
    <>
      <div className="flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          aria-pressed={sidebarOpen}
          aria-label={t('explorer.locations')}
          title={t('explorer.locations')}
          data-testid="explorer-toggle-sidebar"
          onClick={onToggleSidebar}
          className={`ov-btn-ghost h-7 w-7 px-0! ${sidebarOpen ? 'ov-btn-ghost-active' : ''}`}
        >
          <IconSidebar size={16} />
        </button>
        <span className="ov-divider" aria-hidden="true" />
        <button
          type="button"
          aria-label={t('explorer.back')}
          title={t('explorer.back')}
          disabled={!canBack}
          onClick={onGoBack}
          className="ov-btn-ghost h-7 w-7 px-0!"
        >
          <IconArrowLeft size={16} />
        </button>
        <button
          type="button"
          aria-label={t('explorer.forward')}
          title={t('explorer.forward')}
          disabled={!canForward}
          onClick={onGoForward}
          className="ov-btn-ghost h-7 w-7 px-0!"
        >
          <IconArrowRight size={16} />
        </button>
        <button
          type="button"
          aria-label={t('explorer.up')}
          title={t('explorer.up')}
          disabled={!parent}
          onClick={() => parent && onNavigate(parent)}
          className="ov-btn-ghost h-7 w-7 px-0!"
        >
          <IconArrowUp size={16} />
        </button>
      </div>

      <div
        className="ov-explorer-pathbar relative flex h-7 min-w-0 flex-[1_1_12rem] items-center gap-0.5 px-1.5"
        onClick={(e) => {
          if (!addressOpen && e.target === e.currentTarget) {
            onOpenAddress();
          }
        }}
      >
        {addressOpen ? (
          <div className="flex min-w-0 flex-1 items-center gap-1.5 px-1">
            <IconFolderFilled size={13} className="text-[var(--ov-syn-number)]" />
            <input
              ref={addressInputRef}
              data-testid="explorer-address-input"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={suggesting}
              aria-controls={suggesting ? suggestionId : undefined}
              aria-activedescendant={addressSuggestions[picked] ? `${suggestionId}-${picked}` : undefined}
              placeholder={t('explorer.address_placeholder')}
              aria-label={t('explorer.address')}
              aria-invalid={addressInvalid || undefined}
              onChange={(e) => onAddressChange(e.target.value)}
              onPaste={(e) => {
                // A system path is resolved by the shell and never kept in the page.
                if (!/^\s*"?([a-z]:[\\/]|\\\\|file:)/i.test(e.clipboardData.getData('text'))) return;
                e.preventDefault();
                onPastePath();
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                const count = addressSuggestions.length;
                if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && count > 0) {
                  e.preventDefault();
                  setPicked((at) => (e.key === 'ArrowDown' ? (at + 1) % count : (at <= 0 ? count : at) - 1));
                } else if (e.key === 'Enter') {
                  const suggestion = addressSuggestions[picked];
                  if (!suggestion) { onAddressSubmit(); return; }
                  onAddressClose();
                  onNavigate(suggestion.uri);
                } else if (e.key === 'Escape') onAddressClose();
              }}
              className="min-w-0 flex-1 bg-transparent text-xs text-[var(--ov-fg)] outline-none placeholder:text-[var(--ov-muted)]"
            />
            {addressInvalid && (
              <span role="alert" className="min-w-0 max-w-[50%] truncate text-[11px] text-[var(--ov-danger)]" title={t('explorer.address_invalid')}>
                {t('explorer.address_invalid')}
              </span>
            )}
            <button
              type="button"
              aria-label={t('explorer.split_cancel')}
              title={t('explorer.split_cancel')}
              onClick={onAddressClose}
              className="ov-btn-ghost h-6 w-6 shrink-0 px-0! text-[var(--ov-muted)]"
            >
              <IconClose size={14} />
            </button>
          </div>
        ) : (
          <div
            ref={crumbStrip}
            data-testid="explorer-crumbs"
            onWheel={(e) => {
              if (e.deltaX) return;
              e.currentTarget.scrollLeft += document.documentElement.dir === 'rtl' ? -e.deltaY : e.deltaY;
            }}
            className="flex min-w-0 flex-1 items-center overflow-x-auto overflow-y-hidden px-0.5 [scrollbar-width:none]!"
            onClick={(e) => {
              if (e.target === e.currentTarget) {
                onOpenAddress();
              }
            }}
          >
            {crumbs.map((crumb, index) => (
              <span key={crumb.uri} className={`group/crumb flex min-w-0 shrink-0 items-center ${index === crumbs.length - 1 ? 'max-w-full' : 'max-w-40'}`}>
                {index > 0 && (
                  <IconChevronRight size={10} className="ov-dir-glyph shrink-0 text-[var(--ov-muted)]/70" />
                )}
                <button
                  type="button"
                  title={crumb.label}
                  data-drop-target={
                    dropTargetUri && dropTargetUri.toLowerCase() === crumb.uri.toLowerCase()
                      ? true
                      : undefined
                  }
                  onClick={() => onNavigate(crumb.uri)}
                  onDragOver={onCrumbDragOver ? (e) => onCrumbDragOver(crumb.uri, e) : undefined}
                  onDragLeave={onCrumbDragLeave ? () => onCrumbDragLeave() : undefined}
                  onDrop={onCrumbDrop ? (e) => onCrumbDrop(crumb.uri, e) : undefined}
                  className={`min-w-0 truncate rounded px-1 py-0.5 text-xs transition-colors hover:bg-[var(--ov-surface)] ${
                    index === crumbs.length - 1
                      ? 'font-medium text-[var(--ov-fg)]'
                      : 'text-[var(--ov-muted)] hover:text-[var(--ov-fg)]'
                  } ${
                    dropTargetUri && dropTargetUri.toLowerCase() === crumb.uri.toLowerCase()
                      ? 'ring-1 ring-[var(--ov-accent)] bg-[var(--ov-accent-soft)]'
                      : ''
                  }`}
                >
                  {crumb.label}
                </button>
                {(!workRoot || !sameDirectoryUri(workRoot, crumb.uri)) && parentDirectoryUri(crumb.uri) && (
                  <button
                    type="button"
                    aria-label={t('explorer.siblings')}
                    title={t('explorer.siblings')}
                    aria-haspopup="menu"
                    aria-expanded={siblingMenu?.crumbUri === crumb.uri}
                    aria-controls={siblingMenu?.crumbUri === crumb.uri ? siblings.panelId : undefined}
                    data-testid={`explorer-siblings-${crumb.uri}`}
                    onPointerDown={e => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      siblings.triggerRef.current = e.currentTarget;
                      onToggleSiblingMenu(crumb.uri);
                    }}
                    className={`flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded transition-colors hover:bg-[var(--ov-surface)] hover:text-[var(--ov-fg)] ${
                      siblingMenu?.crumbUri === crumb.uri
                        ? 'bg-[var(--ov-surface)] text-[var(--ov-fg)]'
                        : 'text-[var(--ov-muted)]'
                    }`}
                  >
                    <IconChevronDown size={14} />
                  </button>
                )}
              </span>
            ))}
          </div>
        )}

        <div className="flex shrink-0 items-center gap-0.5">
          {sortState === 'temporary' && (
            <span role="status" className="shrink-0 rounded-full bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ov-muted)]">
              {t('explorer.sorting')}
            </span>
          )}
          <button
            type="button"
            aria-pressed={isCurrentPinned}
            title={t(isCurrentPinned ? 'explorer.unpin_directory' : 'explorer.pin_directory')}
            aria-label={t(isCurrentPinned ? 'explorer.unpin_directory' : 'explorer.pin_directory')}
            data-testid="explorer-pin-current"
            onClick={onTogglePinCurrent}
            className={`ov-btn-ghost h-6 w-6 px-0! ${
              isCurrentPinned ? 'text-amber-500' : 'text-[var(--ov-muted)]'
            }`}
          >
            <IconStar size={16} />
          </button>
          <button
            type="button"
            data-testid="explorer-refresh-now"
            aria-label={t('explorer.refresh')}
            title={`${t('explorer.refresh')} (F5)`}
            onClick={onRefresh}
            className="ov-btn-ghost h-6 w-6 px-0! text-[var(--ov-muted)]"
          >
            <IconRefresh size={16} />
          </button>
        </div>

        {siblingMenu && createPortal(
          <div
            id={siblings.panelId}
            ref={siblings.panelRef}
            tabIndex={-1}
            role="menu"
            aria-label={t('explorer.siblings')}
            data-testid="explorer-sibling-menu"
            className="ov-popover fixed z-50 flex max-h-64 w-56 max-w-[calc(100%-1rem)] flex-col overflow-y-auto rounded-lg p-1 text-xs [&>*]:shrink-0"
            onPointerDown={(e) => e.stopPropagation()}
            onKeyDown={e => {
              trapModalFocusKeyDown(siblings.panelRef.current, e);
              const items = [...e.currentTarget.querySelectorAll('button')];
              if (!items.length) return;
              const index = items.indexOf(document.activeElement as HTMLButtonElement);
              const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 :
                e.key === 'ArrowDown' ? (index + 1) % items.length :
                e.key === 'ArrowUp' ? (index + items.length - 1) % items.length : null;
              if (next === null) return;
              e.preventDefault();
              items[next].focus();
            }}
          >
            {siblingMenu.status !== 'ready' ? (
              <span role="status" className="px-2.5 py-1.5 wrap-anywhere text-[var(--ov-muted)]">
                {t(siblingMenu.status === 'loading' ? 'explorer.loading' : 'explorer.error')}
              </span>
            ) : siblingMenu.items.length === 0 ? (
              <span className="px-2.5 py-1.5 text-[var(--ov-muted)]">{t('explorer.empty')}</span>
            ) : (
              siblingMenu.items.map((item) => (
                <button
                  key={item.uri}
                  type="button"
                  role="menuitem"
                  title={item.name}
                  onClick={() => onNavigate(item.uri)}
                  className="ov-menu-item min-w-0"
                >
                  <IconFolderFilled size={13} className="text-[var(--ov-syn-number)]" />
                  <span className="min-w-0 truncate">{item.name}</span>
                </button>
              ))
            )}
            {siblingMenu.incomplete && <span className="min-w-0 wrap-anywhere px-2 text-[var(--ov-muted)]">
              {t('explorer.search_incomplete')}
            </span>}
          </div>, document.body,
        )}

        {suggesting && createPortal(
          <div
            ref={suggestionPanel}
            id={suggestionId}
            role="listbox"
            aria-label={t('explorer.address')}
            data-testid="explorer-address-suggestions"
            className="ov-popover fixed z-50 flex max-h-60 w-64 max-w-[calc(100%-1rem)] flex-col overflow-y-auto rounded-lg p-1 text-xs [&>*]:shrink-0"
            onPointerDown={(e) => e.stopPropagation()}
          >
            {addressSuggestions.map((item, index) => (
              <button
                key={item.uri}
                type="button"
                role="option"
                tabIndex={-1}
                id={`${suggestionId}-${index}`}
                onMouseDown={e => e.preventDefault()}
                aria-selected={index === picked}
                title={item.name}
                onClick={() => {
                  onAddressClose();
                  onNavigate(item.uri);
                }}
                className={`ov-menu-item min-w-0 ${index === picked ? 'ov-menu-item-active' : ''}`}
              >
                <IconFolderFilled size={13} className="text-[var(--ov-syn-number)]" />
                <span className="min-w-0 truncate">{item.name}</span>
              </button>
            ))}
          </div>, document.body,
        )}
      </div>

      <div className="order-2 flex min-w-0 flex-wrap items-center gap-1">
        {canWrite && (
          <>
            <button
              type="button"
              aria-label={t('explorer.new_folder')}
              title={t('explorer.new_folder')}
              data-testid="explorer-new-folder"
              onClick={onNewFolder}
              className="ov-btn-ghost h-7 w-7 px-0!"
            >
              <IconFolderPlus size={16} />
            </button>
            <button
              type="button"
              aria-label={t('explorer.new_file')}
              title={t('explorer.new_file')}
              data-testid="explorer-new-file"
              onClick={onNewFile}
              className="ov-btn-ghost h-7 w-7 px-0!"
            >
              <IconFilePlus size={16} />
            </button>
            <span className="ov-divider" aria-hidden="true" />
          </>
        )}
        <div className="ov-segmented" role="group" aria-label={t('explorer.view_options')}>
          <button
            type="button"
            aria-pressed={viewMode === 'list'}
            aria-label={t('explorer.view_list')}
            title={t('explorer.view_list')}
            data-testid="explorer-view-list"
            onClick={onSelectList}
            className={`ov-seg-item px-2 ${viewMode === 'list' ? 'ov-seg-item-active' : ''}`}
          >
            <IconViewList size={16} />
          </button>
          <button
            type="button"
            aria-pressed={viewMode === 'grid'}
            aria-label={t('explorer.view_grid')}
            title={t('explorer.view_grid')}
            data-testid="explorer-view-grid"
            onClick={onSelectGrid}
            className={`ov-seg-item px-2 ${viewMode === 'grid' ? 'ov-seg-item-active' : ''}`}
          >
            <IconViewGrid size={16} />
          </button>
          {onSelectColumns && <button
            type="button"
            aria-pressed={viewMode === 'columns'}
            aria-label={t('explorer.view_columns')}
            title={t('explorer.view_columns')}
            data-testid="explorer-view-columns"
            onClick={onSelectColumns}
            className={`ov-seg-item px-2 ${viewMode === 'columns' ? 'ov-seg-item-active' : ''}`}
          >
            <IconViewColumns size={16} />
          </button>}
        </div>

        <span className="ov-divider" aria-hidden="true" />

        <div className="relative" onPointerDown={(e) => e.stopPropagation()}>
          <button
            type="button"
            ref={options.triggerRef}
            aria-haspopup="dialog"
            aria-controls={viewOptionsOpen ? options.panelId : undefined}
            aria-expanded={viewOptionsOpen}
            aria-label={t('explorer.view_options')}
            title={t('explorer.view_options')}
            data-testid="explorer-view-options-btn"
            onClick={onToggleViewOptions}
            className={`ov-btn-ghost h-7 px-2 ${viewOptionsOpen ? 'ov-btn-ghost-active' : ''}`}
          >
            <IconSliders size={16} />
            <IconChevronDown size={12} className="text-[var(--ov-muted)]" />
          </button>
          {viewOptionsOpen && createPortal(
            <div
              id={options.panelId}
              ref={options.panelRef}
              role="dialog"
              aria-label={t('explorer.view_options')}
              data-testid="explorer-view-options-menu"
              onKeyDown={e => trapModalFocusKeyDown(options.panelRef.current, e)}
              className="ov-popover fixed z-50 flex w-60 max-w-[calc(100%-1rem)] flex-col gap-2 overflow-auto rounded-xl p-2.5 text-xs [&>*]:shrink-0"
            >
              <div className="flex flex-col gap-1">
                <span className="ov-menu-section px-0.5 py-0">{t('explorer.view_options')}</span>
                <div className="ov-segmented w-full flex-wrap">
                  <button
                    type="button"
                    aria-pressed={density === 'detailed'}
                    onClick={() => onSetDensity('detailed')}
                    className={`ov-seg-item flex-1 ${density === 'detailed' ? 'ov-seg-item-active' : ''}`}
                  >
                    {t('explorer.view_detailed')}
                  </button>
                  <button
                    type="button"
                    aria-pressed={density === 'compact'}
                    onClick={() => onSetDensity('compact')}
                    className={`ov-seg-item flex-1 ${density === 'compact' ? 'ov-seg-item-active' : ''}`}
                  >
                    {t('explorer.view_compact')}
                  </button>
                </div>
              </div>
              <button
                type="button"
                role="checkbox"
                aria-checked={showHidden}
                data-testid="explorer-show-hidden"
                onClick={onToggleShowHidden}
                className={`ov-menu-item justify-between ${showHidden ? 'ov-menu-item-active' : ''}`}
              >
                <span className="flex min-w-0 items-center gap-2 whitespace-normal wrap-anywhere">
                  {showHidden ? <IconEye size={13} /> : <IconEyeOff size={13} />}
                  <span>{t('explorer.show_hidden')}</span>
                </span>
                {showHidden && <IconCheck size={12} className="shrink-0 text-[var(--ov-accent)]" />}
              </button>
              <div className="ov-menu-separator my-0" />
              <label className="flex flex-col gap-1 px-1">
                <span className="text-[11px] text-[var(--ov-muted)]">{t('explorer.pref_scope')}</span>
                <select
                  data-testid="explorer-pref-scope"
                  aria-label={t('explorer.pref_scope')}
                  value={prefScope}
                  onChange={(e) =>
                    onSetPrefScope(e.target.value === 'directory' ? 'directory' : 'global')
                  }
                  className="h-7 rounded-md border border-[var(--ov-border)] bg-[var(--ov-surface)] px-2 text-xs text-[var(--ov-fg)] outline-none"
                >
                  <option value="global">{t('explorer.pref_scope_global')}</option>
                  <option value="directory">{t('explorer.pref_scope_directory')}</option>
                </select>
              </label>
            </div>, document.body,
          )}
        </div>

        {canCompareSelected && (
          <button
            type="button"
            data-testid="explorer-compare-selected"
            onClick={onCompareSelected}
            className="ov-btn-ghost ov-btn-ghost-active h-7 px-2"
          >
            {t('explorer.compare_selected')}
          </button>
        )}

        <button
          type="button"
          aria-pressed={!previewHidden}
          aria-label={t('explorer.preview')}
          title={t('explorer.preview')}
          data-testid="explorer-toggle-preview"
          onClick={onTogglePreview}
          className={`ov-btn-ghost h-7 w-7 px-0! ${!previewHidden ? 'ov-btn-ghost-active' : ''}`}
        >
          <IconPreview size={16} />
        </button>
      </div>
    </>
  );
}
