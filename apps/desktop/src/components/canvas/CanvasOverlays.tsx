import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { CanvasBlockDto, CanvasEdgeDto } from '../../generated/core';
import { IconClose } from '../Icons';
import {
  parseEdgeStyle,
  parseFramePayload,
  parseShapePayload,
  patchJson,
  type EdgeStylePayload,
  type ImageCrop,
} from './blockSchemas';
import { isFrame } from './canvasFrames';
import { CanvasStyleBar } from './CanvasStyleBar';
import { effectiveTextBorderStyle, parseTextPayload } from './textPayload';
import { CroppedImage } from './blocks/ImageCropper';

export type CanvasAlignKind =
  | 'left'
  | 'center'
  | 'right'
  | 'top'
  | 'middle'
  | 'bottom'
  | 'dist_h'
  | 'dist_v';

export interface CanvasLightboxState {
  url: string;
  caption?: string;
  rotation?: number;
  crop?: ImageCrop | null;
  naturalWidth?: number;
  naturalHeight?: number;
}

export interface CanvasStyleOverlayProps {
  selectedEdge: CanvasEdgeDto | null;
  styledBlock: CanvasBlockDto | null;
  connectedBlockIds: ReadonlySet<string>;
  canFillBlock: (block: CanvasBlockDto) => boolean;
  onUpdateSelectedEdge: (patch: Partial<EdgeStylePayload> & { label?: string | null }) => void;
  onUpdateBlockPayload: (blockId: string, nextPayloadJson: string) => void;
}

export function CanvasStyleOverlay({
  selectedEdge,
  styledBlock,
  connectedBlockIds,
  canFillBlock,
  onUpdateSelectedEdge,
  onUpdateBlockPayload,
}: CanvasStyleOverlayProps) {
  if (selectedEdge) {
    return (
      <CanvasStyleBar
        color={parseEdgeStyle(selectedEdge.style_json).color ?? 'default'}
        onChangeColor={(color) => onUpdateSelectedEdge({ color })}
        edge={parseEdgeStyle(selectedEdge.style_json)}
        onChangeEdge={onUpdateSelectedEdge}
      />
    );
  }
  if (!styledBlock) return null;
  if (isFrame(styledBlock)) {
    const fp = parseFramePayload(styledBlock.payload_json);
    return (
      <CanvasStyleBar
        color={fp.color}
        onChangeColor={(color) =>
          onUpdateBlockPayload(styledBlock.id, patchJson(styledBlock.payload_json, { color }))
        }
        strokeStyle={fp.strokeStyle}
        onChangeStrokeStyle={(strokeStyle) =>
          onUpdateBlockPayload(styledBlock.id, patchJson(styledBlock.payload_json, { strokeStyle }))
        }
        strokeWidth={fp.strokeWidth}
        onChangeStrokeWidth={(strokeWidth) =>
          onUpdateBlockPayload(styledBlock.id, patchJson(styledBlock.payload_json, { strokeWidth }))
        }
        cornerStyle={fp.cornerStyle}
        onChangeCornerStyle={(cornerStyle) =>
          onUpdateBlockPayload(styledBlock.id, patchJson(styledBlock.payload_json, { cornerStyle }))
        }
        filled={fp.filled}
        onChangeFilled={(filled) =>
          onUpdateBlockPayload(styledBlock.id, patchJson(styledBlock.payload_json, { filled }))
        }
      />
    );
  }
  if (styledBlock.block_type === 'text') {
    const tp = parseTextPayload(styledBlock.payload_json);
    const curBorder = effectiveTextBorderStyle(tp, connectedBlockIds.has(styledBlock.id));
    return (
      <CanvasStyleBar
        color={tp.borderColor ?? 'default'}
        onChangeColor={(borderColor) =>
          onUpdateBlockPayload(
            styledBlock.id,
            patchJson(styledBlock.payload_json, {
              borderColor,
              ...(curBorder === 'none' || !tp.borderStyleExplicit ? { borderStyle: 'solid' } : {}),
            }),
          )
        }
        allowNoBorder
        strokeStyle={curBorder}
        onChangeStrokeStyle={(borderStyle) =>
          onUpdateBlockPayload(styledBlock.id, patchJson(styledBlock.payload_json, { borderStyle }))
        }
        strokeWidth={tp.borderWidth ?? 'thin'}
        onChangeStrokeWidth={(borderWidth) =>
          onUpdateBlockPayload(
            styledBlock.id,
            patchJson(styledBlock.payload_json, {
              borderWidth,
              ...(curBorder === 'none' || !tp.borderStyleExplicit ? { borderStyle: 'solid' } : {}),
            }),
          )
        }
        cornerStyle={tp.cornerStyle ?? 'rounded'}
        onChangeCornerStyle={(cornerStyle) =>
          onUpdateBlockPayload(styledBlock.id, patchJson(styledBlock.payload_json, { cornerStyle }))
        }
      />
    );
  }
  const sp = parseShapePayload(styledBlock.payload_json);
  return (
    <CanvasStyleBar
      color={sp.color}
      onChangeColor={(color) =>
        onUpdateBlockPayload(styledBlock.id, patchJson(styledBlock.payload_json, { color }))
      }
      strokeStyle={sp.strokeStyle}
      onChangeStrokeStyle={(strokeStyle) =>
        onUpdateBlockPayload(styledBlock.id, patchJson(styledBlock.payload_json, { strokeStyle }))
      }
      strokeWidth={sp.strokeWidth}
      onChangeStrokeWidth={(strokeWidth) =>
        onUpdateBlockPayload(styledBlock.id, patchJson(styledBlock.payload_json, { strokeWidth }))
      }
      {...(sp.kind === 'rect'
        ? {
            cornerStyle: sp.cornerStyle,
            onChangeCornerStyle: (cornerStyle: 'sharp' | 'rounded') =>
              onUpdateBlockPayload(
                styledBlock.id,
                patchJson(styledBlock.payload_json, { cornerStyle }),
              ),
          }
        : {})}
      {...(canFillBlock(styledBlock)
        ? {
            filled: sp.filled,
            onChangeFilled: (filled: boolean) =>
              onUpdateBlockPayload(
                styledBlock.id,
                patchJson(styledBlock.payload_json, { filled }),
              ),
          }
        : {})}
    />
  );
}

export interface CanvasMultiAlignBarProps {
  selectedCount: number;
  onAlign: (mode: CanvasAlignKind) => void;
}

export function CanvasMultiAlignBar({ selectedCount, onAlign }: CanvasMultiAlignBarProps) {
  const { t } = useTranslation('common');
  return (
    <div
      data-testid="canvas-multi-align-bar"
      data-canvas-ui-overlay="true"
      onMouseDown={(ev) => ev.stopPropagation()}
      onDoubleClick={(ev) => ev.stopPropagation()}
      className="pointer-events-auto absolute top-[var(--canvas-tools-top)] left-1/2 z-20 flex max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-0.5 overflow-x-auto rounded-xl border border-[var(--ov-border)]/80 bg-[var(--ov-popover-bg)]/95 px-1.5 py-1 text-[11px] shadow-lg backdrop-blur-md"
    >
      <button
        type="button"
        data-testid="canvas-align-left-btn"
        onClick={() => onAlign('left')}
        className="ov-btn-ghost h-6 shrink-0 px-2 text-[11px]"
      >
        {t('notes.align_left')}
      </button>
      <button
        type="button"
        data-testid="canvas-align-center-btn"
        onClick={() => onAlign('center')}
        className="ov-btn-ghost h-6 shrink-0 px-2 text-[11px]"
      >
        {t('notes.align_center')}
      </button>
      <button
        type="button"
        data-testid="canvas-align-right-btn"
        onClick={() => onAlign('right')}
        className="ov-btn-ghost h-6 shrink-0 px-2 text-[11px]"
      >
        {t('notes.align_right')}
      </button>
      <span className="mx-0.5 h-4 w-px shrink-0 bg-[var(--ov-border-subtle)]" aria-hidden="true" />
      <button
        type="button"
        data-testid="canvas-align-top-btn"
        onClick={() => onAlign('top')}
        className="ov-btn-ghost h-6 shrink-0 px-2 text-[11px]"
      >
        {t('notes.align_top')}
      </button>
      <button
        type="button"
        data-testid="canvas-align-middle-btn"
        onClick={() => onAlign('middle')}
        className="ov-btn-ghost h-6 shrink-0 px-2 text-[11px]"
      >
        {t('notes.align_middle')}
      </button>
      <button
        type="button"
        data-testid="canvas-align-bottom-btn"
        onClick={() => onAlign('bottom')}
        className="ov-btn-ghost h-6 shrink-0 px-2 text-[11px]"
      >
        {t('notes.align_bottom')}
      </button>
      {selectedCount >= 3 && (
        <>
          <span className="mx-0.5 h-4 w-px shrink-0 bg-[var(--ov-border-subtle)]" aria-hidden="true" />
          <button
            type="button"
            data-testid="canvas-dist-h-btn"
            onClick={() => onAlign('dist_h')}
            className="ov-btn-ghost h-6 shrink-0 px-2 text-[11px]"
          >
            {t('notes.distribute_h')}
          </button>
          <button
            type="button"
            data-testid="canvas-dist-v-btn"
            onClick={() => onAlign('dist_v')}
            className="ov-btn-ghost h-6 shrink-0 px-2 text-[11px]"
          >
            {t('notes.distribute_v')}
          </button>
        </>
      )}
    </div>
  );
}

export interface CanvasImageLightboxProps {
  lightbox: CanvasLightboxState;
  lightboxRef: RefObject<HTMLDivElement | null>;
  closeBtnRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}

export function CanvasImageLightbox({
  lightbox,
  lightboxRef,
  closeBtnRef,
  onClose,
}: CanvasImageLightboxProps) {
  const { t } = useTranslation('common');
  return (
    <div
      ref={lightboxRef}
      role="dialog"
      aria-modal="true"
      aria-label={lightbox.caption || t('notes.image_open_full')}
      tabIndex={-1}
      data-testid="canvas-image-lightbox"
      onClick={onClose}
      onKeyDown={(ev) => {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          onClose();
        }
      }}
      className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-3 bg-black/75 p-6"
    >
      <button
        ref={closeBtnRef}
        type="button"
        data-testid="canvas-lightbox-close-btn"
        aria-label={t('entitlement.close')}
        onClick={(ev) => {
          ev.stopPropagation();
          onClose();
        }}
        className="fixed end-5 top-5 inline-flex h-8 w-8 items-center justify-center rounded-full bg-black/60 text-white hover:bg-black/80"
      >
        <IconClose size={16} />
      </button>
      {lightbox.crop && lightbox.naturalWidth && lightbox.naturalHeight ? (
        <div
          onClick={(ev) => ev.stopPropagation()}
          className="flex h-[80vh] w-[90vw] items-center justify-center"
        >
          <CroppedImage
            src={lightbox.url}
            alt={lightbox.caption || t('notes.image_open_full')}
            crop={lightbox.crop}
            naturalWidth={lightbox.naturalWidth}
            naturalHeight={lightbox.naturalHeight}
            rotation={((lightbox.rotation ?? 0) % 360) as 0 | 90 | 180 | 270}
          />
        </div>
      ) : (
        <img
          src={lightbox.url}
          alt={lightbox.caption || t('notes.image_open_full')}
          onClick={(ev) => ev.stopPropagation()}
          style={
            lightbox.rotation ? { transform: `rotate(${lightbox.rotation}deg)` } : undefined
          }
          className={`${
            lightbox.rotation === 90 || lightbox.rotation === 270
              ? 'max-h-[80vw] max-w-[80vh]'
              : 'max-h-[80vh] max-w-[90vw]'
          } rounded object-contain shadow-xl`}
        />
      )}
      {lightbox.caption && (
        <div className="max-w-lg truncate rounded bg-black/60 px-3 py-1 text-xs text-white">
          {lightbox.caption}
        </div>
      )}
    </div>
  );
}
