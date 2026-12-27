import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buildNotesAssetUrl } from '../../../services/assets';
import { IconMaximize, IconRotateCw } from '../../Icons';
import {
  isBlockLocked,
  parseImagePayload,
  shownImageAspect,
  type ImageCrop,
} from '../blockSchemas';
import { CroppedImage, ImageCropper } from './ImageCropper';

export interface ImageBlockProps {
  pageId: string;
  payloadJson: string;
  width: number;
  height: number;
  selected: boolean;
  sourceMissing?: boolean;
  onChangePayload: (nextJson: string, coalesceKey?: string) => void;
  onOpenLightbox: (url: string, caption: string, rotation?: number) => void;
  onNaturalSize?: (naturalW: number, naturalH: number) => void;
  /** Sets the height of the block, as part of the change just made to its payload. */
  onSetHeight?: (height: number) => void;
}

export function ImageBlock({
  pageId,
  payloadJson,
  width,
  height,
  selected,
  sourceMissing,
  onChangePayload,
  onOpenLightbox,
  onNaturalSize,
  onSetHeight,
}: ImageBlockProps) {
  const { t } = useTranslation('common');
  const [cropping, setCropping] = useState(false);
  useEffect(() => {
    if (!selected) setCropping(false);
  }, [selected]);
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
  const quarterTurn = rotation === 90 || rotation === 270;
  const showCaption =
    !cropping && (selected || Boolean(payload.caption && payload.caption.length > 0));
  const { naturalWidth: fullW, naturalHeight: fullH } = payload;
  const canCrop = Boolean(fullW && fullH) && !isBlockLocked(payloadJson);

  const applyCrop = (crop: ImageCrop | null) => {
    const { crop: _previous, ...rest } = payload;
    const next = crop ? { ...rest, crop } : rest;
    setCropping(false);
    onChangePayload(JSON.stringify(next));
    const aspect = shownImageAspect(next);
    if (aspect) onSetHeight?.(Math.round(width / aspect));
  };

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
          if (!sourceMissing) {
            onOpenLightbox(src, payload.caption ?? '', rotation);
          }
        }}
        className="relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden rounded-xl bg-transparent"
      >
        {sourceMissing ? (
          <div
            data-testid="canvas-image-missing-badge"
            className="flex min-w-0 items-center justify-center rounded-lg bg-[var(--ov-log-error-bg)] px-2.5 py-1.5 text-center text-[11px] text-[var(--ov-danger)] wrap-anywhere"
          >
            {t('notes.docref_missing')}
          </div>
        ) : cropping && fullW && fullH ? (
          <ImageCropper
            src={src}
            naturalWidth={fullW}
            naturalHeight={fullH}
            width={width}
            height={height}
            crop={payload.crop ?? null}
            onApply={applyCrop}
            onCancel={() => setCropping(false)}
          />
        ) : payload.crop && fullW && fullH ? (
          <CroppedImage
            src={src}
            alt={payload.caption ?? ''}
            crop={payload.crop}
            naturalWidth={fullW}
            naturalHeight={fullH}
            rotation={rotation}
          />
        ) : (
          <img
            src={src}
            alt={payload.caption || ''}
            loading="lazy"
            draggable={false}
            onLoad={(ev) => {
              const { naturalWidth, naturalHeight } = ev.currentTarget;
              if (
                naturalWidth > 0 &&
                naturalHeight > 0 &&
                (payload.autoSizePending || !payload.naturalWidth || !payload.naturalHeight)
              ) {
                onNaturalSize?.(naturalWidth, naturalHeight);
              }
            }}
            style={{ transform: `rotate(${rotation}deg)` }}
            className={`${
              quarterTurn ? 'max-h-full max-w-full' : 'h-full w-full'
            } rounded-xl object-contain transition-transform`}
          />
        )}
        {selected && !sourceMissing && !cropping && (
          <div
            onMouseDown={(ev) => ev.stopPropagation()}
            className="absolute end-2 top-2 flex items-center gap-0.5 rounded-lg border border-[var(--ov-border)]/70 bg-[var(--ov-popover-bg)]/90 px-1 py-0.5 shadow-md backdrop-blur-md"
          >
            {canCrop && (
              <button
                type="button"
                data-testid="canvas-image-crop-btn"
                aria-label={t('notes.image_crop')}
                title={t('notes.image_crop')}
                onClick={() => setCropping(true)}
                className="ov-btn-ghost inline-flex h-6 w-6 items-center justify-center px-0!"
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M4.5 1.5v10h10M1.5 4.5h10v10" />
                </svg>
              </button>
            )}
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
      {showCaption && (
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
      )}
    </div>
  );
}
