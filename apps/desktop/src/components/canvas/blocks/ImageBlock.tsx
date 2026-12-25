import { useTranslation } from 'react-i18next';
import { buildNotesAssetUrl } from '../../../services/assets';
import { IconMaximize, IconRotateCw } from '../../Icons';
import { parseImagePayload } from '../blockSchemas';

export interface ImageBlockProps {
  pageId: string;
  payloadJson: string;
  selected: boolean;
  onChangePayload: (nextJson: string, coalesceKey?: string) => void;
  onOpenLightbox: (url: string, caption: string, rotation?: number) => void;
}

export function ImageBlock({
  pageId,
  payloadJson,
  selected,
  onChangePayload,
  onOpenLightbox,
}: ImageBlockProps) {
  const { t } = useTranslation('common');
  const payload = parseImagePayload(payloadJson);
  if (!payload) {
    return (
      <div className="flex flex-1 items-center justify-center p-2 text-xs text-[var(--ov-muted)]">
        {t('notes.unknown_block_desc')}
      </div>
    );
  }
  const src = buildNotesAssetUrl(pageId, payload.attachmentId);
  const rotation = payload.rotation ?? 0;

  const rotate90 = () => {
    const next = (((rotation + 90) % 360) as 0 | 90 | 180 | 270);
    onChangePayload(JSON.stringify({ ...payload, rotation: next }));
  };

  return (
    <div
      data-testid="canvas-block-image-inner"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <div
        onDoubleClick={(ev) => {
          ev.stopPropagation();
          onOpenLightbox(src, payload.caption ?? '', rotation);
        }}
        className="relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden bg-[var(--ov-img-stage-bg)]"
      >
        <img
          src={src}
          alt={payload.caption || ''}
          loading="lazy"
          draggable={false}
          style={{ transform: `rotate(${rotation}deg)` }}
          className="max-h-full max-w-full object-contain transition-transform"
        />
        {selected && (
          <div
            onMouseDown={(ev) => ev.stopPropagation()}
            className="absolute end-1.5 top-1.5 flex items-center gap-1 rounded bg-[var(--ov-popover-bg)]/90 px-1 py-0.5 shadow-sm"
          >
            <button
              type="button"
              data-testid="canvas-image-rotate-btn"
              aria-label={t('notes.image_rotate')}
              title={t('notes.image_rotate')}
              onClick={rotate90}
              className="ov-btn-ghost inline-flex h-6 w-6 items-center justify-center px-0!"
            >
              <IconRotateCw size={14} />
            </button>
            <button
              type="button"
              data-testid="canvas-image-open-btn"
              aria-label={t('notes.image_open_full')}
              title={t('notes.image_open_full')}
              onClick={() => onOpenLightbox(src, payload.caption ?? '', rotation)}
              className="ov-btn-ghost inline-flex h-6 w-6 items-center justify-center px-0!"
            >
              <IconMaximize size={14} />
            </button>
          </div>
        )}
      </div>
      <input
        type="text"
        aria-label={t('notes.image_caption_placeholder')}
        data-testid="canvas-image-caption-input"
        value={payload.caption ?? ''}
        placeholder={t('notes.image_caption_placeholder')}
        onMouseDown={(ev) => ev.stopPropagation()}
        onChange={(ev) =>
          onChangePayload(
            JSON.stringify({ ...payload, caption: ev.target.value }),
            'caption',
          )
        }
        className="w-full shrink-0 border-t border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)]/60 px-2 py-1 text-[11px] text-[var(--ov-fg)] outline-none placeholder:text-[var(--ov-muted)]"
      />
    </div>
  );
}
