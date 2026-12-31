import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buildNotesAssetUrl } from '../../../services/assets';
import { IconMaximize, IconRotateCw } from '../../Icons';
import {
  isBlockLocked,
  parseImagePayload,
  patchJson,
  shownImageAspect,
  type ImageCrop,
} from '../blockSchemas';
import { CroppedImage, ImageCropper } from './ImageCropper';
import { MissingSource } from './MissingSource';

export interface ImageBlockProps {
  pageId: string;
  payloadJson: string;
  width: number;
  height: number;
  selected: boolean;
  sourceMissing?: boolean;
  onChangePayload: (nextJson: string, coalesceKey?: string) => void;
  onOpenLightbox: (
    url: string,
    caption: string,
    rotation?: number,
    crop?: ImageCrop,
    naturalWidth?: number,
    naturalHeight?: number,
  ) => void;
  onNaturalSize?: (naturalW: number, naturalH: number) => void;
  /** Sets the height of the block, as part of the change just made to its payload. */
  onSetHeight?: (height: number) => void;
  /** Sets width and height of the block (optionally keeping its center anchored). */
  onSetSize?: (width: number, height: number, anchorCenter?: boolean) => void;
  onRelink?: () => void;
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
  onSetSize,
  onRelink,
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
  const rawW = fullW ? fullW * (payload.crop?.w ?? 1) : 0;
  const rawH = fullH ? fullH * (payload.crop?.h ?? 1) : 0;
  const visualAspect =
    rawW > 0 && rawH > 0 ? (quarterTurn ? rawH / rawW : rawW / rawH) : null;
  const locked = isBlockLocked(payloadJson);
  const canCrop = Boolean(fullW && fullH) && !locked;

  const applyCrop = (crop: ImageCrop | null) => {
    if (locked) return;
    const next = crop ? { ...payload, crop } : { ...payload, crop: undefined };
    setCropping(false);
    onChangePayload(patchJson(payloadJson, { crop: crop ?? undefined }));
    const aspect = shownImageAspect(next);
    if (aspect) onSetHeight?.(Math.min(1200, Math.max(80, Math.round(width / aspect))));
  };

  const rotate90 = () => {
    if (locked) return;
    const next = (((rotation + 90) % 360) as 0 | 90 | 180 | 270);
    onChangePayload(patchJson(payloadJson, { rotation: next }));
    if (fullW && fullH) {
      const nextPayload = { ...payload, rotation: next };
      const cropW = payload.crop?.w ?? 1;
      const cropH = payload.crop?.h ?? 1;
      const baseAspect = (fullW * cropW) / (fullH * cropH);
      const nextQuarter = next === 90 || next === 270;
      const effectiveAspect = nextQuarter ? 1 / baseAspect : baseAspect;
      if (effectiveAspect > 0 && Number.isFinite(effectiveAspect)) {
        const shownAspect = payload.crop ? shownImageAspect(nextPayload) : null;
        const targetAspect = shownAspect ?? effectiveAspect;
        if (onSetSize) {
          let targetW = Math.min(1200, Math.max(80, Math.round(height)));
          let targetH = Math.round(targetW / targetAspect);
          if (targetH > 1200 || targetH < 80) {
            targetH = Math.min(1200, Math.max(80, targetH));
            targetW = Math.min(1200, Math.max(80, Math.round(targetH * targetAspect)));
          }
          onSetSize(targetW, targetH, true);
        } else {
          onSetHeight?.(Math.min(1200, Math.max(80, Math.round(width / targetAspect))));
        }
      }
    }
  };

  const openLightbox = (ev: React.MouseEvent) => {
    ev.stopPropagation();
    if (!sourceMissing) {
      onOpenLightbox(src, payload.caption ?? '', rotation, payload.crop, fullW, fullH);
    }
  };

  return (
    <div
      data-testid="canvas-block-image-inner"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <div
        style={{ containerType: 'size' }}
        className="relative flex min-h-0 min-w-0 flex-1 select-none items-center justify-center overflow-hidden rounded-xl bg-transparent"
      >
        {sourceMissing ? (
          <div className="pointer-events-auto flex h-full w-full items-center justify-center">
            <MissingSource testId="canvas-image-missing-badge" onRelink={onRelink} />
          </div>
        ) : cropping && fullW && fullH ? (
          <div className="pointer-events-auto absolute inset-0">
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
          </div>
        ) : visualAspect !== null ? (
          <div
            data-testid="canvas-image-hit-box"
            onDoubleClick={openLightbox}
            style={{
              width: `min(100cqw, calc(100cqh * ${visualAspect}))`,
              height: `min(100cqh, calc(100cqw / ${visualAspect}))`,
              containerType: quarterTurn && !payload.crop ? 'size' : undefined,
            }}
            className={`pointer-events-auto relative flex items-center justify-center overflow-hidden rounded-xl ${!locked ? 'cursor-grab active:cursor-grabbing' : ''}`}
          >
            {payload.crop && fullW && fullH ? (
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
                style={
                  quarterTurn
                    ? {
                        width: '100cqh',
                        height: '100cqw',
                        maxWidth: 'none',
                        maxHeight: 'none',
                        transform: `rotate(${rotation}deg)`,
                      }
                    : rotation
                      ? { transform: `rotate(${rotation}deg)` }
                      : undefined
                }
                className={`${
                  quarterTurn ? 'shrink-0' : 'h-full w-full'
                } rounded-xl object-contain transition-transform`}
              />
            )}
          </div>
        ) : (
          <div
            data-testid="canvas-image-hit-box"
            onDoubleClick={openLightbox}
            className={`pointer-events-auto relative flex max-h-full max-w-full items-center justify-center overflow-hidden rounded-xl ${!locked ? 'cursor-grab active:cursor-grabbing' : ''}`}
          >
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
              style={rotation ? { transform: `rotate(${rotation}deg)` } : undefined}
              className="max-h-full max-w-full rounded-xl object-contain transition-transform"
            />
          </div>
        )}
        {selected && !sourceMissing && !cropping && (
          <div
            onMouseDown={(ev) => ev.stopPropagation()}
            className="pointer-events-auto absolute end-2 top-2 flex items-center gap-0.5 rounded-lg border border-[var(--ov-border)]/70 bg-[var(--ov-popover-bg)]/90 px-1 py-0.5 shadow-md backdrop-blur-md"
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
            {!locked && (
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
            )}
            <button
              type="button"
              data-testid="canvas-image-open-btn"
              aria-label={t('notes.image_open_full')}
              title={t('notes.image_open_full')}
              onClick={() =>
                onOpenLightbox(src, payload.caption ?? '', rotation, payload.crop, fullW, fullH)
              }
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
          readOnly={locked}
          disabled={locked}
          placeholder={t('notes.image_caption_placeholder')}
          onMouseDown={(ev) => ev.stopPropagation()}
          onChange={(ev) => {
            if (locked) return;
            onChangePayload(patchJson(payloadJson, { caption: ev.target.value }), 'caption');
          }}
          onKeyDown={(ev) => {
            if (ev.nativeEvent.isComposing || ev.nativeEvent.keyCode === 229 || ev.key === 'Process') {
              return;
            }
            if (ev.key === 'Enter' || ev.key === 'Escape') {
              ev.preventDefault();
              ev.stopPropagation();
              const stageRoot = ev.currentTarget.closest<HTMLElement>(
                '[data-testid="notes-canvas-stage-root"]',
              );
              ev.currentTarget.blur();
              stageRoot?.focus({ preventScroll: true });
            }
          }}
          className="pointer-events-auto w-full shrink-0 select-text border-t border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)]/60 px-2 py-1 text-[11px] text-[var(--ov-fg)] outline-none placeholder:text-[var(--ov-muted)]"
        />
      )}
    </div>
  );
}
