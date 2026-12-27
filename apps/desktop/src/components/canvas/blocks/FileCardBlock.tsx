import { useTranslation } from 'react-i18next';
import { isLightweightEditableExt } from '../../../utils/lightweightEditing';
import { formatByteSize, parseFileCardPayload } from '../blockSchemas';

export interface FileCardBlockProps {
  payloadJson: string;
  sourceUri?: string | null;
  sourceMissing?: boolean;
  onOpenUri?: (uri: string) => void;
  onOpenWithDefaultApp?: (uri: string) => void;
  onLocateInExplorer?: (uri: string) => void;
  onEditUri?: (uri: string) => void;
}

function fileBasenameFromUri(uri: string): string | null {
  const seg = uri.split(/[?#]/)[0]?.split(/[/\\]/).pop() ?? '';
  if (!seg) return null;
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

export function FileCardBlock({
  payloadJson,
  sourceUri,
  sourceMissing,
  onOpenUri,
  onOpenWithDefaultApp,
  onLocateInExplorer,
  onEditUri,
}: FileCardBlockProps) {
  const { t } = useTranslation('common');
  const payload = parseFileCardPayload(payloadJson, sourceUri);
  if (!payload) {
    return (
      <div className="flex flex-1 items-center justify-center p-2 text-xs text-[var(--ov-muted)]">
        {t('notes.unknown_block_desc')}
      </div>
    );
  }
  const effectiveUri = sourceUri ?? payload.uri;
  const effectiveTitle = (sourceUri && fileBasenameFromUri(sourceUri)) || payload.title;
  const dot = effectiveTitle.lastIndexOf('.');
  const effectiveExt =
    dot > 0 && dot < effectiveTitle.length - 1
      ? effectiveTitle.slice(dot + 1).toLowerCase()
      : payload.ext;
  const missing = Boolean(sourceMissing) || !effectiveUri;
  const canEdit = Boolean(onEditUri && isLightweightEditableExt(effectiveTitle));

  return (
    <div
      data-testid="canvas-block-file-inner"
      onDoubleClick={(ev) => {
        ev.stopPropagation();
        if (!missing) onOpenUri?.(effectiveUri);
      }}
      className="flex min-h-0 min-w-0 flex-1 flex-col justify-between gap-1.5 overflow-hidden p-3 text-xs"
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="shrink-0 rounded bg-[var(--ov-chrome)] px-1.5 py-1 font-mono text-[10px] font-semibold uppercase text-[var(--ov-fg)]">
          {effectiveExt || t('notes.file_badge_fallback')}
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium text-[var(--ov-fg)]" title={effectiveTitle}>
            {effectiveTitle}
          </div>
          <div className="ov-num text-[10px] text-[var(--ov-muted)]">
            {formatByteSize(payload.sizeBytes)}
          </div>
        </div>
      </div>
      {missing && (
        <div
          data-testid="canvas-file-missing-badge"
          className="shrink-0 rounded bg-[var(--ov-log-error-bg)] px-1.5 py-0.5 text-[10px] text-[var(--ov-danger)]"
        >
          {t('notes.docref_missing')}
        </div>
      )}
      <div className="flex shrink-0 flex-wrap items-center gap-1">
        <button
          type="button"
          disabled={missing}
          data-testid="canvas-file-open-btn"
          onMouseDown={(ev) => ev.stopPropagation()}
          onClick={() => onOpenUri?.(effectiveUri)}
          className="ov-btn-ghost h-6 px-2 text-[11px] disabled:opacity-40"
        >
          {t('notes.file_open')}
        </button>
        {canEdit && (
          <button
            type="button"
            disabled={missing}
            data-testid="canvas-file-edit-btn"
            onMouseDown={(ev) => ev.stopPropagation()}
            onClick={() => onEditUri?.(effectiveUri)}
            className="ov-btn-ghost h-6 px-2 text-[11px] disabled:opacity-40"
          >
            {t('notes.docref_edit')}
          </button>
        )}
        {onLocateInExplorer && (
          <button
            type="button"
            disabled={missing}
            data-testid="canvas-file-locate-btn"
            onMouseDown={(ev) => ev.stopPropagation()}
            onClick={() => onLocateInExplorer(effectiveUri)}
            className="ov-btn-ghost h-6 px-2 text-[11px] disabled:opacity-40"
          >
            {t('notes.docref_locate')}
          </button>
        )}
        {onOpenWithDefaultApp && (
          <button
            type="button"
            disabled={missing}
            onMouseDown={(ev) => ev.stopPropagation()}
            onClick={() => onOpenWithDefaultApp(effectiveUri)}
            className="ov-btn-ghost h-6 px-2 text-[11px] disabled:opacity-40"
          >
            {t('notes.open_default_app')}
          </button>
        )}
      </div>
    </div>
  );
}
