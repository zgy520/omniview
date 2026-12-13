import { useRef, type PointerEvent, type RefObject } from 'react';
import type { ImageDocumentInfo } from '../../types/image';
import { getEffectiveImageSize } from './imageGeometry';

interface ImageMinimapProps {
  src: string;
  info: ImageDocumentInfo;
  scale: number;
  tx: number;
  ty: number;
  rotation: number;
  flipH: boolean;
  flipV: boolean;
  stageW: number;
  stageH: number;
  viewportRef?: RefObject<HTMLDivElement | null>;
  onPanToImagePoint: (nextTx: number, nextTy: number) => void;
}

const MINIMAP_MAX_W = 132;
const MINIMAP_MAX_H = 96;

export function computeMinimapMetrics(
  info: Pick<ImageDocumentInfo, 'width' | 'height'>,
  scale: number,
  tx: number,
  ty: number,
  rotation: number,
  stageW: number,
  stageH: number,
  flipH = false,
  flipV = false,
) {
  const { effW, effH } = getEffectiveImageSize(info, rotation);
  const scaledW = effW * scale;
  const scaledH = effH * scale;
  const overflows = scaledW > stageW + 6 || scaledH > stageH + 6;
  const miniScale = Math.min(MINIMAP_MAX_W / effW, MINIMAP_MAX_H / effH);
  const boxW = Math.max(24, Math.round(effW * miniScale));
  const boxH = Math.max(20, Math.round(effH * miniScale));

  const imgLeft = tx - scaledW / 2;
  const imgTop = ty - scaledH / 2;
  const viewLeftFrac = Math.max(0, Math.min(1, (0 - imgLeft) / scaledW));
  const viewTopFrac = Math.max(0, Math.min(1, (0 - imgTop) / scaledH));
  const viewRightFrac = Math.max(0, Math.min(1, (stageW - imgLeft) / scaledW));
  const viewBottomFrac = Math.max(0, Math.min(1, (stageH - imgTop) / scaledH));

  const rectW = Math.max(8, (viewRightFrac - viewLeftFrac) * boxW);
  const rectH = Math.max(8, (viewBottomFrac - viewTopFrac) * boxH);
  // Both the main stage and the minimap thumbnail apply the same CSS flip
  // transform (`scale(flipH ? -1 : 1, flipV ? -1 : 1)`), so viewport math
  // (`imgLeft = tx - scaledW / 2`) and minimap box coordinates stay in
  // post-flip visual space without inverting rectLeft/rectTop again.
  void flipH;
  void flipV;
  const rectLeft = viewLeftFrac * boxW;
  const rectTop = viewTopFrac * boxH;
  return {
    overflows,
    scaledW,
    scaledH,
    boxW,
    boxH,
    rectLeft,
    rectTop,
    rectW,
    rectH,
  };
}

export function ImageMinimap({
  src,
  info,
  scale,
  tx,
  ty,
  rotation,
  flipH,
  flipV,
  stageW,
  stageH,
  viewportRef,
  onPanToImagePoint,
}: ImageMinimapProps) {
  const dragActiveRef = useRef(false);
  const boxRef = useRef<HTMLDivElement | null>(null);

  const { overflows, scaledW, scaledH, boxW, boxH, rectLeft, rectTop, rectW, rectH } =
    computeMinimapMetrics(info, scale, tx, ty, rotation, stageW, stageH, flipH, flipV);
  if (!overflows) return null;

  const centerAtClientPoint = (clientX: number, clientY: number) => {
    const el = boxRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    // Both the main stage and the minimap thumbnail share the same CSS flip
    // transform, so viewport client coordinates already map directly into
    // `tx`/`ty` without re-inverting by `flipH`/`flipV`.
    const fracX = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    const fracY = Math.max(0, Math.min(1, (clientY - rect.top) / Math.max(1, rect.height)));
    const nextTx = stageW / 2 - (fracX - 0.5) * scaledW;
    const nextTy = stageH / 2 - (fracY - 0.5) * scaledH;
    onPanToImagePoint(nextTx, nextTy);
  };

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    dragActiveRef.current = true;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    centerAtClientPoint(e.clientX, e.clientY);
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragActiveRef.current) return;
    e.stopPropagation();
    centerAtClientPoint(e.clientX, e.clientY);
  };

  const handlePointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragActiveRef.current) return;
    e.stopPropagation();
    dragActiveRef.current = false;
  };

  const normalizedRot = ((rotation % 360) + 360) % 360;
  const rotatedSideways = normalizedRot === 90 || normalizedRot === 270;
  const innerW = rotatedSideways ? boxH : boxW;
  const innerH = rotatedSideways ? boxW : boxH;

  return (
    <div
      data-testid="image-minimap"
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      className="pointer-events-auto absolute bottom-3 end-3 z-20 rounded-lg border border-white/20 bg-black/55 p-1.5 shadow-lg backdrop-blur-md select-none"
    >
      <div
        ref={boxRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        style={{ width: `${boxW}px`, height: `${boxH}px` }}
        className="relative cursor-crosshair overflow-hidden rounded-sm bg-black/35"
      >
        <div
          style={{
            position: 'absolute',
            left: '50%',
            top: '50%',
            width: `${innerW}px`,
            height: `${innerH}px`,
            transform: `translate(-50%, -50%) scale(${flipH ? -1 : 1}, ${flipV ? -1 : 1}) rotate(${rotation}deg)`,
          }}
        >
          <img
            src={src}
            alt=""
            draggable={false}
            className="h-full w-full object-fill opacity-90"
          />
        </div>
        <div
          ref={viewportRef}
          data-testid="image-minimap-viewport"
          style={{
            left: `${rectLeft}px`,
            top: `${rectTop}px`,
            width: `${rectW}px`,
            height: `${rectH}px`,
          }}
          className="pointer-events-none absolute rounded-[2px] border border-white bg-white/15 shadow-[0_0_0_1px_rgba(0,0,0,0.45)]"
        />
      </div>
    </div>
  );
}
