import { useRef, useState, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { ImageCrop } from '../blockSchemas';
import { RESIZE_HANDLES, resizeRect, type ResizeHandle } from '../canvasTransform';

// Inside the picture, where neither its edge nor the grips of the block cut them off.
const HANDLE_POS: Record<ResizeHandle, string> = {
  n: 'left-1/2 top-0 -translate-x-1/2 cursor-ns-resize',
  s: 'left-1/2 bottom-0 -translate-x-1/2 cursor-ns-resize',
  e: 'right-0 top-1/2 -translate-y-1/2 cursor-ew-resize',
  w: 'left-0 top-1/2 -translate-y-1/2 cursor-ew-resize',
  ne: 'right-0 top-0 cursor-nesw-resize',
  sw: 'left-0 bottom-0 cursor-nesw-resize',
  nw: 'left-0 top-0 cursor-nwse-resize',
  se: 'right-0 bottom-0 cursor-nwse-resize',
};

export interface ImageCropperProps {
  src: string;
  naturalWidth: number;
  naturalHeight: number;
  /** Space available, in canvas units. */
  width: number;
  height: number;
  crop: ImageCrop | null;
  onApply: (crop: ImageCrop | null) => void;
  onCancel: () => void;
}

/** Shows the whole picture with a frame around the part to keep. The file is not changed. */
export function ImageCropper({
  src,
  naturalWidth,
  naturalHeight,
  width,
  height,
  crop,
  onApply,
  onCancel,
}: ImageCropperProps) {
  const { t } = useTranslation('common');
  const areaRef = useRef<HTMLDivElement | null>(null);
  const [rect, setShownRect] = useState({
    x: (crop?.x ?? 0) * naturalWidth,
    y: (crop?.y ?? 0) * naturalHeight,
    w: (crop?.w ?? 1) * naturalWidth,
    h: (crop?.h ?? 1) * naturalHeight,
  });
  // A click can arrive before the last move has been rendered, so it reads the area from here.
  const latest = useRef(rect);
  const setRect = (next: typeof rect) => {
    latest.current = next;
    setShownRect(next);
  };
  const drag = useRef<{ handle: ResizeHandle | null; x: number; y: number; orig: typeof rect } | null>(null);
  const fit = Math.min(width / naturalWidth, height / naturalHeight);
  const minSide = Math.min(16 / fit, naturalWidth, naturalHeight);

  const begin = (ev: PointerEvent<HTMLElement>, handle: ResizeHandle | null) => {
    ev.preventDefault();
    ev.stopPropagation();
    areaRef.current?.setPointerCapture?.(ev.pointerId);
    drag.current = { handle, x: ev.clientX, y: ev.clientY, orig: latest.current };
  };

  const move = (ev: PointerEvent<HTMLElement>) => {
    const d = drag.current;
    const shown = areaRef.current?.getBoundingClientRect().width;
    if (!d || !shown) return;
    const perPixel = naturalWidth / shown;
    const dx = (ev.clientX - d.x) * perPixel;
    const dy = (ev.clientY - d.y) * perPixel;
    const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
    if (!d.handle) {
      setRect({
        ...d.orig,
        x: clamp(d.orig.x + dx, 0, naturalWidth - d.orig.w),
        y: clamp(d.orig.y + dy, 0, naturalHeight - d.orig.h),
      });
      return;
    }
    const next = resizeRect(d.orig, d.handle, dx, dy, { minW: minSide, minH: minSide, grid: 0 });
    const x = Math.max(0, next.x);
    const y = Math.max(0, next.y);
    setRect({
      x,
      y,
      w: Math.min(naturalWidth, next.x + next.w) - x,
      h: Math.min(naturalHeight, next.y + next.h) - y,
    });
  };

  const apply = () => {
    const { x, y, w, h } = latest.current;
    const whole = w >= naturalWidth - 1 && h >= naturalHeight - 1;
    onApply(
      whole
        ? null
        : {
            x: x / naturalWidth,
            y: y / naturalHeight,
            w: w / naturalWidth,
            h: h / naturalHeight,
          },
    );
  };

  const percent = (v: number, of: number) => `${(v / of) * 100}%`;
  return (
    <div
      data-testid="canvas-image-cropper"
      tabIndex={-1}
      onMouseDown={(ev) => ev.stopPropagation()}
      onDoubleClick={(ev) => ev.stopPropagation()}
      onKeyDown={(ev) => {
        if (ev.nativeEvent.isComposing) return;
        if (ev.key === 'Enter') {
          ev.preventDefault();
          ev.stopPropagation();
          apply();
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          onCancel();
        }
      }}
      className="absolute inset-0 z-20 flex items-center justify-center outline-none"
    >
      <div
        ref={areaRef}
        onPointerMove={move}
        onPointerUp={() => (drag.current = null)}
        onPointerCancel={() => (drag.current = null)}
        style={{ width: naturalWidth * fit, height: naturalHeight * fit }}
        className="relative shrink-0 overflow-hidden"
      >
        <img src={src} alt="" draggable={false} className="h-full w-full" />
        <div
          data-testid="canvas-crop-area"
          onPointerDown={(ev) => begin(ev, null)}
          style={{
            left: percent(rect.x, naturalWidth),
            top: percent(rect.y, naturalHeight),
            width: percent(rect.w, naturalWidth),
            height: percent(rect.h, naturalHeight),
            boxShadow: '0 0 0 9999px rgb(0 0 0 / 0.55)',
          }}
          className="absolute cursor-move border border-white"
        >
          {RESIZE_HANDLES.map((handle) => (
            <span
              key={handle}
              data-testid={`canvas-crop-${handle}`}
              onPointerDown={(ev) => begin(ev, handle)}
              className={`absolute h-3 w-3 border border-black/50 bg-white ${HANDLE_POS[handle]}`}
            />
          ))}
        </div>
      </div>
      <div className="absolute left-1/2 top-2 flex max-w-full -translate-x-1/2 gap-1 rounded-lg border border-[var(--ov-border)]/70 bg-[var(--ov-popover-bg)] px-1 py-0.5 text-[11px] shadow-md">
        <button type="button" data-testid="canvas-crop-apply" onClick={apply} className="ov-btn-ghost h-6 min-w-0 px-1.5">
          {t('notes.image_crop_apply')}
        </button>
        {crop && (
          <button type="button" data-testid="canvas-crop-reset" onClick={() => onApply(null)} className="ov-btn-ghost h-6 min-w-0 px-1.5">
            {t('notes.image_crop_reset')}
          </button>
        )}
        <button type="button" data-testid="canvas-crop-cancel" onClick={onCancel} className="ov-btn-ghost h-6 min-w-0 px-1.5">
          {t('notes.image_crop_cancel')}
        </button>
      </div>
    </div>
  );
}

export interface CroppedImageProps {
  src: string;
  alt: string;
  crop: ImageCrop;
  naturalWidth: number;
  naturalHeight: number;
  rotation: 0 | 90 | 180 | 270;
}

/** The kept part of a picture, turned as asked and fitted into the space it is given. */
export function CroppedImage({ src, alt, crop, naturalWidth, naturalHeight, rotation }: CroppedImageProps) {
  const w = crop.w * naturalWidth;
  const h = crop.h * naturalHeight;
  const quarter = rotation === 90 || rotation === 270;
  const outerW = quarter ? h : w;
  const outerH = quarter ? w : h;
  const turn = {
    0: undefined,
    90: `translate(${h} 0) rotate(90)`,
    180: `translate(${w} ${h}) rotate(180)`,
    270: `translate(0 ${w}) rotate(270)`,
  }[rotation];
  return (
    <svg
      role="img"
      aria-label={alt || undefined}
      data-testid="canvas-image-cropped"
      viewBox={`0 0 ${outerW} ${outerH}`}
      className="h-full w-full"
    >
      <g transform={turn}>
        <svg
          width={w}
          height={h}
          viewBox={`${crop.x * naturalWidth} ${crop.y * naturalHeight} ${w} ${h}`}
          overflow="hidden"
        >
          <image href={src} width={naturalWidth} height={naturalHeight} />
        </svg>
      </g>
    </svg>
  );
}
