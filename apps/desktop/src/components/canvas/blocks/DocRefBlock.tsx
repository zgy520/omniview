import { useTranslation } from 'react-i18next';
import { buildNotesAssetUrl } from '../../../services/assets';
import { isLightweightEditableExt } from '../../../utils/lightweightEditing';
import { parseDocRefPayload } from '../blockSchemas';

export interface DocRefBlockProps {
  pageId: string;
  payloadJson: string;
  sourceUri?: string | null;
  sourceMissing?: boolean;
  anchorJson?: string | null;
  onJumpToRef?: (uri: string, anchorJson?: string | null) => void;
  onLocateInExplorer?: (uri: string) => void;
  onEditUri?: (uri: string, line?: number) => void;
}

function refBasenameFromUri(uri: string): string | null {
  const seg = uri.split(/[?#]/)[0]?.split(/[/\\]/).pop() ?? '';
  if (!seg) return null;
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

/**
 * Cross-format document excerpt & anchor reference card (`doc_ref`).
 * Preserves the excerpt snapshot even when the source file is moved or deleted.
 */
export function DocRefBlock({
  pageId,
  payloadJson,
  sourceUri,
  sourceMissing,
  anchorJson,
  onJumpToRef,
  onLocateInExplorer,
  onEditUri,
}: DocRefBlockProps) {
  const { t } = useTranslation('common');
  const payload = parseDocRefPayload(payloadJson, sourceUri);
  if (!payload) {
    return (
      <div className="flex flex-1 items-center justify-center p-2 text-xs text-[var(--ov-muted)]">
        {t('notes.unknown_block_desc')}
      </div>
    );
  }

  const effectiveUri = sourceUri ?? payload.sourceUri;
  const effectiveTitle = (sourceUri && refBasenameFromUri(sourceUri)) || payload.title;
  const missing = Boolean(sourceMissing) || !effectiveUri;
  const canEdit = Boolean(onEditUri && isLightweightEditableExt(effectiveTitle));
  const accentColor =
    payload.viewerKind === 'pdf'
      ? '#ef4444'
      : payload.viewerKind === 'epub'
        ? '#8b5cf6'
        : payload.viewerKind === 'office'
          ? '#10b981'
          : '#3b82f6';

  return (
    <div
      data-testid="canvas-block-docref-inner"
      className="relative flex min-h-0 min-w-0 flex-1 flex-col gap-1.5 overflow-hidden p-3 ps-3.5 text-xs"
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-2.5 start-0 w-[3px] rounded-full"
        style={{ backgroundColor: accentColor }}
      />
      <div className="flex min-w-0 shrink-0 items-center gap-1.5">
        <span className="shrink-0 rounded bg-[var(--ov-chrome)] px-1.5 py-0.5 font-mono text-[10px] uppercase text-[var(--ov-muted)]">
          {payload.viewerKind || t('notes.docref_badge_fallback')}
        </span>
        <span className="min-w-0 flex-1 truncate font-semibold text-[var(--ov-fg)]" title={effectiveTitle}>
          {effectiveTitle}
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

      {missing && (
        <div
          data-testid="canvas-docref-missing-badge"
          className="shrink-0 rounded bg-[var(--ov-log-error-bg)] px-1.5 py-0.5 text-[10px] text-[var(--ov-danger)]"
        >
          {t('notes.docref_missing')}
        </div>
      )}

      {payload.attachmentId && (
        <img
          src={buildNotesAssetUrl(pageId, payload.attachmentId)}
          alt=""
          loading="lazy"
          draggable={false}
          data-testid="canvas-docref-picture"
          className="min-h-0 min-w-0 flex-1 rounded object-contain"
        />
      )}
      <blockquote className={`${payload.attachmentId ? 'max-h-12 shrink-0' : 'min-h-0 flex-1'} overflow-auto border-s-2 border-[var(--ov-border)] ps-2 text-[11px] leading-relaxed whitespace-pre-wrap wrap-anywhere text-[var(--ov-fg)]`}>
        {payload.excerpt}
      </blockquote>

      <div className="flex shrink-0 flex-wrap items-center gap-1">
        {onJumpToRef && (
          <button
            type="button"
            disabled={missing}
            data-testid="canvas-docref-jump-btn"
            onMouseDown={(ev) => ev.stopPropagation()}
            onClick={() => onJumpToRef(effectiveUri, anchorJson ?? null)}
            className="ov-btn-ghost h-5 px-1.5 text-[10px] disabled:opacity-40"
          >
            {t('notes.docref_jump')}
          </button>
        )}
        {onLocateInExplorer && (
          <button
            type="button"
            disabled={missing}
            data-testid="canvas-docref-locate-btn"
            onMouseDown={(ev) => ev.stopPropagation()}
            onClick={() => onLocateInExplorer(effectiveUri)}
            className="ov-btn-ghost h-5 px-1.5 text-[10px] disabled:opacity-40"
          >
            {t('notes.docref_locate')}
          </button>
        )}
        {canEdit && (
          <button
            type="button"
            disabled={missing}
            data-testid="canvas-docref-edit-btn"
            onMouseDown={(ev) => ev.stopPropagation()}
            onClick={() => onEditUri?.(effectiveUri, payload.lineHint ?? undefined)}
            className="ov-btn-ghost h-5 px-1.5 text-[10px] disabled:opacity-40"
          >
            {t('notes.docref_edit')}
          </button>
        )}
      </div>
    </div>
  );
}
