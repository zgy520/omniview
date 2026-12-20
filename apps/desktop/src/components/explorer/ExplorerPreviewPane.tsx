import { useTranslation } from 'react-i18next';
import type { ExplorerItem } from '../../generated/core';
import type { DocOpenResponse } from '../../types/core';
import { getViewerComponent } from '../../viewers/registry';
import {
  setPreviewBodyFocused,
  ViewerHostModeProvider,
} from '../../viewers/ViewerHostModeContext';

export interface ExplorerPreviewPaneProps {
  viewId: string;
  uri: string;
  previewItem: ExplorerItem;
  previewDoc: DocOpenResponse | null;
  previewStatus: 'idle' | 'loading' | 'ready' | 'error' | 'large' | 'placeholder';
  previewMs: number | null;
  previewZoomed: boolean;
  pinnedPreviewName: string | null;
  pinnedNotice: boolean;
  onTogglePin: () => void;
  onToggleZoom: () => void;
  onOpenItem: (item: ExplorerItem) => void;
  onDismissPinnedNotice: () => void;
  onLoadAnyway: (item: ExplorerItem) => void;
  onOpenDocument: (uri: string, source?: { viewId: string; uri: string }) => void;
  onClosePreviewDoc: () => void;
}

export function ExplorerPreviewPane({
  viewId,
  uri,
  previewItem,
  previewDoc,
  previewStatus,
  previewMs,
  previewZoomed,
  pinnedPreviewName,
  pinnedNotice,
  onTogglePin,
  onToggleZoom,
  onOpenItem,
  onDismissPinnedNotice,
  onLoadAnyway,
  onOpenDocument,
  onClosePreviewDoc,
}: ExplorerPreviewPaneProps) {
  const { t } = useTranslation('common');
  const isPinned = pinnedPreviewName === previewItem.name;

  return (
    <aside
      data-testid="explorer-preview"
      data-explorer-preview="true"
      data-preview-ms={previewMs ?? undefined}
      aria-label={t('explorer.preview')}
      onFocus={() => {
        if (previewDoc) setPreviewBodyFocused(previewDoc.doc_id, true);
      }}
      onBlur={() => {
        if (previewDoc) setPreviewBodyFocused(previewDoc.doc_id, false);
      }}
      className={
        previewZoomed
          ? 'absolute inset-0 z-10 flex min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--ov-bg)]'
          : 'flex min-h-0 w-[45%] min-w-0 shrink-0 flex-col overflow-hidden border-s border-[var(--ov-border-subtle)]'
      }
    >
      <div className="flex min-w-0 items-center gap-1 border-b border-[var(--ov-border-subtle)] px-2 py-1.5 text-xs">
        <span className="min-w-0 flex-1 truncate font-medium" title={previewItem.name}>
          {previewItem.name}
          {isPinned && ` · ${t('explorer.preview_pinned')}`}
        </span>
        <button
          type="button"
          aria-pressed={isPinned}
          data-testid="explorer-pin-preview"
          onClick={onTogglePin}
          className="ov-btn-ghost shrink-0"
        >
          {t(isPinned ? 'explorer.preview_unpin' : 'explorer.preview_pin')}
        </button>
        <button
          type="button"
          aria-label={t(previewZoomed ? 'explorer.preview_restore' : 'explorer.preview_zoom')}
          title={t(previewZoomed ? 'explorer.preview_restore' : 'explorer.preview_zoom')}
          onClick={onToggleZoom}
          className="ov-btn-ghost shrink-0"
        >
          {previewZoomed ? '⤡' : '⤢'}
        </button>
        <button
          type="button"
          onClick={() => onOpenItem(previewItem)}
          className="ov-btn-ghost shrink-0"
        >
          {t('explorer.preview_open')}
        </button>
      </div>
      {pinnedNotice && (
        <div role="status" className="flex items-center gap-2 px-3 py-1 text-xs text-[var(--ov-muted)]">
          <span>{t('explorer.preview_pinned_changed')}</span>
          <button type="button" onClick={onDismissPinnedNotice} className="ov-btn-ghost">
            {t('explorer.split_cancel')}
          </button>
        </div>
      )}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {previewStatus === 'placeholder' ? (
          <div role="status" className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
            {t('explorer.preview_placeholder')}
          </div>
        ) : previewStatus === 'large' ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-xs text-[var(--ov-muted)]">
            <span>{t('explorer.preview_large')}</span>
            <button
              type="button"
              onClick={() => onLoadAnyway(previewItem)}
              className="ov-btn-ghost"
            >
              {t('explorer.preview_load_anyway')}
            </button>
          </div>
        ) : previewStatus === 'error' ? (
          <div role="status" className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
            {t('explorer.preview_unavailable')}
          </div>
        ) : previewStatus === 'loading' || !previewDoc ? (
          <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
            {previewItem.kind === 'directory' || previewItem.kind === 'volume'
              ? t('explorer.folder_kind')
              : t('explorer.preview_loading')}
          </div>
        ) : (
          (() => {
            const Viewer = getViewerComponent(previewDoc.viewer_kind);
            if (!Viewer) {
              return (
                <div role="status" className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
                  {t('explorer.preview_unavailable')}
                </div>
              );
            }
            return (
              <ViewerHostModeProvider mode="preview" docId={previewDoc.doc_id}>
                <Viewer
                  key={previewDoc.doc_id}
                  tab={previewDoc}
                  onOpenUri={(docUri) => onOpenDocument(docUri, { viewId, uri })}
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
