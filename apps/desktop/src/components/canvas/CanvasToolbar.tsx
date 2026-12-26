import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { CanvasEdgeDto, CanvasViewport } from '../../generated/core';
import {
  IconAlignLeft,
  IconCheck,
  IconConnect,
  IconExport,
  IconGrid,
  IconImage,
  IconLink,
  IconMic,
  IconRedo,
  IconSearch,
  IconSidebar,
  IconTrash,
  IconUndo,
} from '../Icons';
import { ViewerMoreMenu } from '../ViewerMoreMenu';
import { ViewerZoomCapsule } from '../ViewerZoomCapsule';
import { parseEdgeStyle, type EdgeCurveKind } from './blockSchemas';

export interface CanvasToolbarProps {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onAddText: () => void;
  onAddMedia: () => void;
  onAddLink: () => void;
  recording: boolean;
  recordingElapsedSec: number;
  onToggleRecording: () => void;
  connectMode: boolean;
  onToggleConnectMode: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  canDelete: boolean;
  onDeleteSelection: () => void;
  selectedEdge: CanvasEdgeDto | null;
  onUpdateSelectedEdge: (patch: { curve?: EdgeCurveKind; label?: string }) => void;
  searchOpen: boolean;
  onToggleSearch: () => void;
  viewport: CanvasViewport;
  zoomWrapRef: RefObject<HTMLDivElement | null>;
  zoomMenuOpen: boolean;
  onToggleZoomMenu: () => void;
  onCloseZoomMenu: () => void;
  onZoomTo: (zoom: number) => void;
  onFitView: () => void;
  moreMenuWrapRef: RefObject<HTMLDivElement | null>;
  moreMenuOpen: boolean;
  onToggleMoreMenu: () => void;
  onCloseMoreMenu: () => void;
  showGrid: boolean;
  onToggleGrid: () => void;
  onExportOvnote: () => void;
  onExportMarkdownDir: () => void;
}

export function CanvasToolbar({
  sidebarOpen,
  onToggleSidebar,
  onAddText,
  onAddMedia,
  onAddLink,
  recording,
  recordingElapsedSec,
  onToggleRecording,
  connectMode,
  onToggleConnectMode,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  canDelete,
  onDeleteSelection,
  selectedEdge,
  onUpdateSelectedEdge,
  searchOpen,
  onToggleSearch,
  viewport,
  zoomWrapRef,
  zoomMenuOpen,
  onToggleZoomMenu,
  onCloseZoomMenu,
  onZoomTo,
  onFitView,
  moreMenuWrapRef,
  moreMenuOpen,
  onToggleMoreMenu,
  onCloseMoreMenu,
  showGrid,
  onToggleGrid,
  onExportOvnote,
  onExportMarkdownDir,
}: CanvasToolbarProps) {
  const { t } = useTranslation('common');

  return (
    <div
      role="toolbar"
      aria-label={t('shortcuts.group_canvas')}
      className="ov-docbar flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 px-2 py-1 text-xs"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-0.5">
        <button
          type="button"
          onClick={onToggleSidebar}
          aria-label={t('notes.sidebar_toggle')}
          aria-pressed={sidebarOpen}
          className={`ov-btn-ghost ov-md-tool ov-md-tool-start shrink-0 ${sidebarOpen ? 'ov-btn-ghost-active' : ''}`}
        >
          <IconSidebar size={14} />
        </button>
        <span className="ov-divider" aria-hidden="true" />
        <button
          type="button"
          data-testid="canvas-add-text-btn"
          aria-label={t('notes.new_text_block')}
          onClick={onAddText}
          className="ov-btn-ghost ov-md-tool ov-md-tool-start shrink-0"
        >
          <IconAlignLeft size={14} />
        </button>
        <button
          type="button"
          data-testid="canvas-add-media-btn"
          aria-label={t('notes.insert_media')}
          onClick={onAddMedia}
          className="ov-btn-ghost ov-md-tool ov-md-tool-start shrink-0"
        >
          <IconImage size={14} />
        </button>
        <button
          type="button"
          data-testid="canvas-add-link-btn"
          aria-label={t('notes.insert_link')}
          onClick={onAddLink}
          className="ov-btn-ghost ov-md-tool ov-md-tool-start shrink-0"
        >
          <IconLink size={14} />
        </button>
        <button
          type="button"
          data-testid="canvas-record-audio-btn"
          aria-label={
            recording
              ? t('notes.record_stop', { sec: recordingElapsedSec })
              : t('notes.record_start')
          }
          onClick={onToggleRecording}
          className={`ov-btn-ghost h-[26px] shrink-0 gap-1 ${
            recording
              ? 'bg-[var(--ov-log-error-bg)] px-2 text-[var(--ov-danger)] font-medium'
              : 'ov-md-tool ov-md-tool-start'
          }`}
        >
          <IconMic size={14} />
          {recording && (
            <span className="ov-num text-[11px]">
              {t('notes.recording_elapsed', { seconds: recordingElapsedSec })}
            </span>
          )}
        </button>
        <button
          type="button"
          data-testid="canvas-connect-toggle"
          aria-label={t('notes.connect_blocks')}
          aria-pressed={connectMode}
          onClick={onToggleConnectMode}
          className={`ov-btn-ghost ov-md-tool ov-md-tool-start shrink-0 ${connectMode ? 'ov-btn-ghost-active' : ''}`}
        >
          <IconConnect size={14} />
        </button>
        <span className="ov-divider" aria-hidden="true" />
        <button
          type="button"
          data-testid="canvas-undo-btn"
          aria-label={`${t('notes.undo')} (Ctrl+Z)`}
          disabled={!canUndo}
          onClick={onUndo}
          className="ov-btn-ghost ov-md-tool shrink-0 disabled:opacity-40"
        >
          <IconUndo size={14} />
        </button>
        <button
          type="button"
          data-testid="canvas-redo-btn"
          aria-label={`${t('notes.redo')} (Ctrl+Y)`}
          disabled={!canRedo}
          onClick={onRedo}
          className="ov-btn-ghost ov-md-tool shrink-0 disabled:opacity-40"
        >
          <IconRedo size={14} />
        </button>
        <button
          type="button"
          data-testid="canvas-delete-btn"
          aria-label={`${t('notes.delete_selected')} (Del)`}
          disabled={!canDelete}
          onClick={onDeleteSelection}
          className="ov-btn-ghost ov-md-tool shrink-0 text-[var(--ov-danger)] disabled:opacity-40"
        >
          <IconTrash size={14} />
        </button>
        {selectedEdge && (
          <div className="ms-1 flex shrink-0 items-center gap-1 rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-1.5 py-0.5">
            {(['bezier', 'straight', 'step'] as EdgeCurveKind[]).map((curve) => {
              const active = (parseEdgeStyle(selectedEdge.style_json).curve ?? 'bezier') === curve;
              return (
                <button
                  key={curve}
                  type="button"
                  data-testid={`canvas-edge-curve-${curve}`}
                  onClick={() => onUpdateSelectedEdge({ curve })}
                  className={`h-5 rounded px-1.5 text-[10px] ${
                    active ? 'bg-[var(--ov-accent-soft)] font-medium' : 'text-[var(--ov-muted)]'
                  }`}
                >
                  {t(`notes.edge_${curve}`)}
                </button>
              );
            })}
            <input
              type="text"
              aria-label={t('notes.edge_label_placeholder')}
              data-testid="canvas-edge-label-input"
              value={selectedEdge.label ?? ''}
              placeholder={t('notes.edge_label_placeholder')}
              onChange={(ev) => onUpdateSelectedEdge({ label: ev.target.value })}
              className="h-5 w-24 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-1 text-[10px] outline-none"
            />
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          data-testid="canvas-search-btn"
          aria-label={`${t('notes.search_canvas')} (Ctrl+F)`}
          aria-pressed={searchOpen}
          onClick={onToggleSearch}
          className={`ov-btn-ghost ov-md-tool shrink-0 ${searchOpen ? 'ov-btn-ghost-active' : ''}`}
        >
          <IconSearch size={14} />
        </button>
        <ViewerZoomCapsule
          wrapRef={zoomWrapRef}
          open={zoomMenuOpen}
          onToggle={onToggleZoomMenu}
          onClose={onCloseZoomMenu}
          zoomLabel={`${Math.round(viewport.zoom * 100)}%`}
          zoomInLabel={t('notes.zoom_in')}
          zoomOutLabel={t('notes.zoom_out')}
          zoomPresetsLabel={t('notes.zoom_reset')}
          onZoomIn={() => onZoomTo(viewport.zoom * 1.2)}
          onZoomOut={() => onZoomTo(viewport.zoom / 1.2)}
          triggerTestId="canvas-zoom-reset-btn"
          fitOptions={[
            {
              id: 'fit',
              label: t('notes.fit_view'),
              onSelect: onFitView,
            },
            {
              id: 'reset',
              label: t('notes.zoom_reset'),
              shortcut: 'Ctrl+0',
              onSelect: () => onZoomTo(1),
            },
          ]}
          presets={[0.5, 0.75, 1, 1.25, 1.5, 2].map((p) => ({
            key: p,
            label: `${Math.round(p * 100)}%`,
            active: Math.abs(viewport.zoom - p) < 0.01,
            onSelect: () => onZoomTo(p),
          }))}
        />
        <ViewerMoreMenu
          wrapRef={moreMenuWrapRef}
          open={moreMenuOpen}
          label={t('notes.more_actions')}
          onToggle={onToggleMoreMenu}
          buttonTestId="canvas-more-menu-btn"
          menuTestId="canvas-more-menu"
          menuClassName="w-56"
        >
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={showGrid}
            onClick={() => {
              onToggleGrid();
              onCloseMoreMenu();
            }}
            className={`ov-menu-item justify-between gap-2 ${showGrid ? 'ov-menu-item-active' : ''}`}
          >
            <span className="flex min-w-0 items-center gap-2">
              <IconGrid size={14} className="shrink-0 text-[var(--ov-muted)]" />
              <span className="truncate">{t('notes.toggle_grid')}</span>
            </span>
            {showGrid && <IconCheck size={12} className="shrink-0" />}
          </button>
          <div className="ov-menu-separator" />
          <button
            type="button"
            role="menuitem"
            data-testid="canvas-export-ovnote-btn"
            onClick={() => {
              onCloseMoreMenu();
              onExportOvnote();
            }}
            className="ov-menu-item gap-2"
          >
            <IconExport size={14} className="shrink-0 text-[var(--ov-muted)]" />
            <span className="truncate">{t('notes.export_ovnote')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="canvas-export-markdown-btn"
            onClick={() => {
              onCloseMoreMenu();
              onExportMarkdownDir();
            }}
            className="ov-menu-item gap-2"
          >
            <IconExport size={14} className="shrink-0 text-[var(--ov-muted)]" />
            <span className="truncate">{t('notes.export_markdown')}</span>
          </button>
        </ViewerMoreMenu>
      </div>
    </div>
  );
}
