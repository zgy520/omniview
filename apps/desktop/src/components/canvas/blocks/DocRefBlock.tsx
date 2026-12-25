import { useTranslation } from 'react-i18next';
import { isLightweightEditableExt } from '../../explorer/fileOps';
import { parseDocRefPayload } from '../blockSchemas';

export interface DocRefBlockProps {
  payloadJson: string;
  anchorJson?: string | null;
  onJumpToRef?: (uri: string, anchorJson?: string | null) => void;
  onLocateInExplorer?: (uri: string) => void;
  onEditUri?: (uri: string, line?: number) => void;
}

/**
 * Cross-format document excerpt & anchor reference card (`doc_ref`).
 * Preserves the excerpt snapshot even when the source file is moved or deleted.
 */
export function DocRefBlock({
  payloadJson,
  anchorJson,
  onJumpToRef,
  onLocateInExplorer,
  onEditUri,
}: DocRefBlockProps) {
  const { t } = useTranslation('common');
  const payload = parseDocRefPayload(payloadJson);
  if (!payload) {
    return (
      <div className="flex flex-1 items-center justify-center p-2 text-xs text-[var(--ov-muted)]">
        {t('notes.unknown_block_desc')}
      </div>
    );
  }

  const canEdit = Boolean(onEditUri && isLightweightEditableExt(payload.title));

  return (
    <div
      data-testid="canvas-block-docref-inner"
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5 overflow-hidden p-2.5 text-xs"
    >
      <div className="flex min-w-0 shrink-0 items-center gap-1.5">
        <span className="shrink-0 rounded bg-[var(--ov-chrome)] px-1.5 py-0.5 font-mono text-[10px] uppercase text-[var(--ov-muted)]">
          {payload.viewerKind || t('notes.docref_badge_fallback')}
        </span>
        <span className="min-w-0 flex-1 truncate font-semibold text-[var(--ov-fg)]" title={payload.title}>
          {payload.title}
        </span>
        {typeof payload.lineHint === 'number' && payload.lineHint > 0 && (
          <span className="ov-num shrink-0 font-mono text-[10px] text-[var(--ov-muted)]">
            {payload.viewerKind === 'pdf'
              ? `P.${payload.lineHint}`
              : payload.viewerKind === 'epub'
                ? `§${payload.lineHint}`
                : payload.viewerKind === 'office'
                  ? `#${payload.lineHint}`
                  : `L${payload.lineHint}`}
          </span>
        )}
      </div>

      {payload.sourceMissing && (
        <div
          data-testid="canvas-docref-missing-badge"
          className="shrink-0 rounded bg-[var(--ov-log-error-bg)] px-1.5 py-0.5 text-[10px] text-[var(--ov-danger)]"
        >
          {t('notes.docref_missing')}
        </div>
      )}

      <blockquote className="min-h-0 flex-1 overflow-auto border-s-2 border-[var(--ov-border)] ps-2 text-[11px] leading-relaxed whitespace-pre-wrap wrap-anywhere text-[var(--ov-fg)]">
        {payload.excerpt}
      </blockquote>

      <div className="flex shrink-0 flex-wrap items-center gap-1">
        {onJumpToRef && (
          <button
            type="button"
            disabled={Boolean(payload.sourceMissing)}
            data-testid="canvas-docref-jump-btn"
            onMouseDown={(ev) => ev.stopPropagation()}
            onClick={() => onJumpToRef(payload.sourceUri, anchorJson ?? null)}
            className="ov-btn-ghost h-5 px-1.5 text-[10px] disabled:opacity-40"
          >
            {t('notes.docref_jump')}
          </button>
        )}
        {onLocateInExplorer && (
          <button
            type="button"
            disabled={Boolean(payload.sourceMissing)}
            data-testid="canvas-docref-locate-btn"
            onMouseDown={(ev) => ev.stopPropagation()}
            onClick={() => onLocateInExplorer(payload.sourceUri)}
            className="ov-btn-ghost h-5 px-1.5 text-[10px] disabled:opacity-40"
          >
            {t('notes.docref_locate')}
          </button>
        )}
        {canEdit && (
          <button
            type="button"
            disabled={Boolean(payload.sourceMissing)}
            data-testid="canvas-docref-edit-btn"
            onMouseDown={(ev) => ev.stopPropagation()}
            onClick={() => onEditUri?.(payload.sourceUri, payload.lineHint ?? undefined)}
            className="ov-btn-ghost h-5 px-1.5 text-[10px] disabled:opacity-40"
          >
            {t('notes.docref_edit')}
          </button>
        )}
      </div>
    </div>
  );
}
