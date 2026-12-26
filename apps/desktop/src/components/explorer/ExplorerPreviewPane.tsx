import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { ExplorerItem } from '../../generated/core';
import type { DocOpenResponse } from '../../types/core';
import { contributeContextMenuItems, takeContextMenuContributions } from '../../utils/contextMenuContributions';
import { getViewerComponent } from '../../viewers/registry';
import {
  setPreviewBodyFocused,
  ViewerHostModeProvider,
} from '../../viewers/ViewerHostModeContext';
import {
  FileTypeBadgeIcon,
  IconArrowLeft,
  IconClose,
  IconExternalLink,
  IconFolderFilled,
  IconInfo,
  IconMaximize,
  IconMinimize,
  IconPin,
  IconPreview,
} from '../Icons';
import { formatModified, formatSize } from './formatters';

export interface ExplorerPreviewPaneProps {
  locale: string;
  widthPct: number;
  /** null keeps the pane in place, so selecting a file never moves the list. */
  previewItem: ExplorerItem | null;
  previewDoc: DocOpenResponse | null;
  previewStatus: 'idle' | 'loading' | 'ready' | 'error' | 'large' | 'placeholder';
  previewMs: number | null;
  previewZoomed: boolean;
  pinnedPreviewName: string | null;
  pinnedNotice: boolean;
  /** Links followed inside the pane; back returns to the file before. */
  canGoBack: boolean;
  onGoBack: () => void;
  onFollowUri: (uri: string, options: { fragment?: string | null; newTab: boolean }) => void;
  onStepUri: (uri: string) => void;
  onReload: () => void;
  onRevealUri: (uri: string) => void;
  onOpenWithDefaultApp: (uri: string) => void;
  onTogglePin: () => void;
  onToggleZoom: () => void;
  onOpenItem: (item: ExplorerItem) => void;
  onDismissPinnedNotice: () => void;
  onLoadAnyway: (item: ExplorerItem) => void;
  onClosePreviewDoc: () => void;
  onHidePreview: () => void;
}

// The list keeps a readable width even when a split leaves little room.
const paneWidth = (pct: number) => `min(${pct}%, calc(100% - 15rem))`;

export function ExplorerPreviewPane({
  locale,
  widthPct,
  previewItem,
  previewDoc,
  previewStatus,
  previewMs,
  previewZoomed,
  pinnedPreviewName,
  pinnedNotice,
  canGoBack,
  onGoBack,
  onFollowUri,
  onStepUri,
  onReload,
  onRevealUri,
  onOpenWithDefaultApp,
  onTogglePin,
  onToggleZoom,
  onOpenItem,
  onDismissPinnedNotice,
  onLoadAnyway,
  onClosePreviewDoc,
  onHidePreview,
}: ExplorerPreviewPaneProps) {
  const { t } = useTranslation('common');
  // Viewers report a link without its modifier keys; remember them from the click.
  const newTabRef = useRef(false);
  if (!previewItem) {
    return (
      <aside
        data-testid="explorer-preview-empty"
        aria-label={t('explorer.preview')}
        style={{ width: paneWidth(widthPct) }}
        className="flex min-h-0 min-w-0 shrink-0 flex-col items-center justify-center gap-2 overflow-hidden border-s border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] p-6 text-center text-xs text-[var(--ov-muted)]"
      >
        <IconPreview size={26} className="opacity-40" />
        <span>{t('explorer.preview_empty')}</span>
      </aside>
    );
  }
  const isPinned = pinnedPreviewName === previewItem.name;
  const isDir = previewItem.kind === 'directory' || previewItem.kind === 'volume';
  const ext = !isDir && previewItem.name.includes('.')
    ? previewItem.name.split('.').pop()?.toLowerCase() ?? ''
    : '';
  const metaParts = [
    isDir ? t('explorer.folder_kind') : (ext ? ext.toUpperCase() : t('explorer.file_kind')),
    formatSize(previewItem.size_bytes, locale),
    formatModified(previewItem.modified_at, locale),
  ].filter(Boolean);

  return (
    <aside
      data-testid="explorer-preview"
      data-explorer-preview="true"
      data-preview-uri={previewDoc?.uri}
      data-preview-ms={previewMs ?? undefined}
      aria-label={t('explorer.preview')}
      onClickCapture={(e) => { newTabRef.current = e.ctrlKey || e.metaKey; }}
      onContextMenu={(e) => {
        // The shell shows one menu for files everywhere; add what only a preview needs.
        if (e.defaultPrevented || !previewDoc) return;
        const fromViewer = takeContextMenuContributions();
        if (fromViewer.some(action => action.objectOnly)) {
          contributeContextMenuItems(fromViewer);
          return;
        }
        contributeContextMenuItems([
          { id: 'preview-open', label: t('explorer.preview_open'), run: () => onOpenItem(previewItem) },
          { id: 'preview-reload', label: t('app_shell.reload_file'), run: onReload },
          ...fromViewer,
        ]);
      }}
      onFocus={() => {
        if (previewDoc) setPreviewBodyFocused(previewDoc.doc_id, true);
      }}
      onBlur={() => {
        if (previewDoc) setPreviewBodyFocused(previewDoc.doc_id, false);
      }}
      style={previewZoomed ? undefined : { width: paneWidth(widthPct) }}
      className={
        previewZoomed
          ? 'absolute inset-0 z-10 flex min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--ov-bg)]'
          : 'flex min-h-0 min-w-0 shrink-0 flex-col overflow-hidden border-s border-[var(--ov-border-subtle)] bg-[var(--ov-bg)]'
      }
    >
      <div className="flex min-w-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-3 py-2 text-xs">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          {canGoBack && (
            <button
              type="button"
              data-testid="explorer-preview-back"
              aria-label={t('explorer.preview_back')}
              title={t('explorer.preview_back')}
              onClick={onGoBack}
              className="ov-btn-ghost h-6 w-6 shrink-0 px-0"
            >
              <IconArrowLeft size={12} />
            </button>
          )}
          {isDir ? (
            <IconFolderFilled size={18} className="text-[var(--ov-syn-number)]" />
          ) : (
            <FileTypeBadgeIcon ext={ext} size={18} />
          )}
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 truncate text-[12px] font-semibold text-[var(--ov-fg)]" title={previewItem.name}>
                {previewItem.name}
              </span>
              {isPinned && (
                <span className="shrink-0 rounded-full bg-[var(--ov-accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--ov-fg)]">
                  {t('explorer.preview_pinned')}
                </span>
              )}
            </div>
            {metaParts.length > 0 && (
              <span className="ov-num min-w-0 truncate text-[10px] text-[var(--ov-muted)]">
                {metaParts.join(' · ')}
              </span>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            aria-pressed={isPinned}
            aria-label={t(isPinned ? 'explorer.preview_unpin' : 'explorer.preview_pin')}
            title={t(isPinned ? 'explorer.preview_unpin' : 'explorer.preview_pin')}
            data-testid="explorer-pin-preview"
            onClick={onTogglePin}
            className={`ov-btn-ghost h-6 w-6 px-0 ${isPinned ? 'ov-btn-ghost-active' : 'text-[var(--ov-muted)]'}`}
          >
            <IconPin size={12} />
          </button>
          <button
            type="button"
            aria-label={t(previewZoomed ? 'explorer.preview_restore' : 'explorer.preview_zoom')}
            title={t(previewZoomed ? 'explorer.preview_restore' : 'explorer.preview_zoom')}
            onClick={onToggleZoom}
            className="ov-btn-ghost h-6 w-6 px-0 text-[var(--ov-muted)]"
          >
            {previewZoomed ? <IconMinimize size={12} /> : <IconMaximize size={12} />}
          </button>
          <button
            type="button"
            onClick={() => onOpenItem(previewItem)}
            className="ov-btn-ghost h-6 gap-1 px-2 text-[11px]"
          >
            <IconExternalLink size={12} />
            <span>{t('explorer.preview_open')}</span>
          </button>
          <button
            type="button"
            aria-label={t('explorer.split_cancel')}
            title={t('explorer.split_cancel')}
            onClick={onHidePreview}
            className="ov-btn-ghost h-6 w-6 px-0 text-[var(--ov-muted)]"
          >
            <IconClose size={12} />
          </button>
        </div>
      </div>

      {pinnedNotice && (
        <div role="status" className="flex items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-[11px] text-[var(--ov-muted)]">
          <span>{t('explorer.preview_pinned_changed')}</span>
          <button type="button" onClick={onDismissPinnedNotice} className="ov-btn-ghost h-5 px-2 text-[11px]">
            {t('explorer.split_cancel')}
          </button>
        </div>
      )}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {previewStatus === 'placeholder' ? (
          <div role="status" className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-[var(--ov-muted)]">
            <IconInfo size={24} className="opacity-50" />
            <span>{t('explorer.preview_placeholder')}</span>
          </div>
        ) : previewStatus === 'large' ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-xs text-[var(--ov-muted)]">
            <IconInfo size={24} className="opacity-50" />
            <span>{t('explorer.preview_large')}</span>
            <button
              type="button"
              onClick={() => onLoadAnyway(previewItem)}
              className="ov-btn-ghost ov-btn-ghost-active px-3"
            >
              {t('explorer.preview_load_anyway')}
            </button>
          </div>
        ) : previewStatus === 'error' ? (
          <div role="status" className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-[var(--ov-muted)]">
            <IconInfo size={24} className="opacity-50" />
            <span>{t('explorer.preview_unavailable')}</span>
          </div>
        ) : previewStatus === 'loading' || !previewDoc ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2.5 p-6 text-center text-xs text-[var(--ov-muted)]">
            {isDir ? (
              <IconFolderFilled size={40} className="text-[var(--ov-syn-number)] opacity-80" />
            ) : (
              <FileTypeBadgeIcon ext={ext} size={32} />
            )}
            {previewStatus === 'loading' && <span>{t('explorer.preview_loading')}</span>}
          </div>
        ) : (
          (() => {
            const Viewer = getViewerComponent(previewDoc.viewer_kind);
            if (!Viewer) {
              return (
                <div role="status" className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-[var(--ov-muted)]">
                  <IconInfo size={24} className="opacity-50" />
                  <span>{t('explorer.preview_unavailable')}</span>
                </div>
              );
            }
            return (
              <ViewerHostModeProvider mode="preview" docId={previewDoc.doc_id}>
                <Viewer
                  key={previewDoc.doc_id}
                  tab={previewDoc}
                  onOpenUri={(docUri, options) => onFollowUri(docUri, { ...options, newTab: newTabRef.current })}
                  onReplaceTabUri={(_docId, docUri) => onStepUri(docUri)}
                  onReloadTab={onReload}
                  onRevealUri={onRevealUri}
                  onOpenWithDefaultApp={onOpenWithDefaultApp}
                  onCloseTab={onClosePreviewDoc}
                />
              </ViewerHostModeProvider>
            );
          })()
        )}
      </div>
    </aside>
  );
}
