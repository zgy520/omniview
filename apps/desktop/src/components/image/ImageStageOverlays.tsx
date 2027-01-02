import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ImageAnimationBar } from './ImageAnimationBar';
import {
  computeRulerMetrics,
  imagePixelToScreenPoint,
} from './imageGeometry';
import { IconChevronLeft, IconChevronRight, IconClose, IconPause, IconPlay } from '../Icons';
import type { ImageDocumentInfo } from '../../types/engine';
import type { ImageSlideshowIntervalSec } from '../../types/image';

const SLIDESHOW_INTERVALS: readonly ImageSlideshowIntervalSec[] = [2, 3, 5, 10];

export interface ImageProbeSample {
  x: number;
  y: number;
  hex: string | null;
  rgba: string | null;
}

export interface ImageStageOverlaysProps {
  info: ImageDocumentInfo | null;
  imageTitle: string;
  imageLoadError: boolean;
  tiffPageError: boolean;
  hudText: string | null;
  rulerActive: boolean;
  rulerStart: { x: number; y: number } | null;
  rulerEnd: { x: number; y: number } | null;
  rulerHover: { x: number; y: number } | null;
  rulerLineBgRef: RefObject<SVGLineElement | null>;
  rulerLineFgRef: RefObject<SVGLineElement | null>;
  rulerDotStartRef: RefObject<SVGCircleElement | null>;
  rulerDotEndRef: RefObject<SVGCircleElement | null>;
  onClearRulerPoints: () => void;
  tx: number;
  ty: number;
  scale: number;
  rotation: number;
  flipH: boolean;
  flipV: boolean;
  eyedropperActive: boolean;
  probeSample: ImageProbeSample | null;
  animSupported: boolean;
  animPaused: boolean;
  animFrameIndex: number;
  animFrameCount: number | null;
  onToggleAnimPause: () => void;
  onStepAnimFrame: (delta: number) => void;
  slideshowActive: boolean;
  slideshowPaused: boolean;
  slideshowIntervalSec: ImageSlideshowIntervalSec;
  hasSiblings: boolean;
  siblingCounterLabel: string;
  onToggleSlideshowPaused: () => void;
  onSetSlideshowIntervalSec: (sec: ImageSlideshowIntervalSec) => void;
  onStopSlideshow: () => void;
  onStepSibling: (delta: -1 | 1) => void;
  printImgSrc: string;
}

/** Floating HUD, pixel ruler, eyedropper, animation/slideshow bars, stage arrows, and print image surface. */
export function ImageStageOverlays({
  info,
  imageTitle,
  imageLoadError,
  tiffPageError,
  hudText,
  rulerActive,
  rulerStart,
  rulerEnd,
  rulerHover,
  rulerLineBgRef,
  rulerLineFgRef,
  rulerDotStartRef,
  rulerDotEndRef,
  onClearRulerPoints,
  tx,
  ty,
  scale,
  rotation,
  flipH,
  flipV,
  eyedropperActive,
  probeSample,
  animSupported,
  animPaused,
  animFrameIndex,
  animFrameCount,
  onToggleAnimPause,
  onStepAnimFrame,
  slideshowActive,
  slideshowPaused,
  slideshowIntervalSec,
  hasSiblings,
  siblingCounterLabel,
  onToggleSlideshowPaused,
  onSetSlideshowIntervalSec,
  onStopSlideshow,
  onStepSibling,
  printImgSrc,
}: ImageStageOverlaysProps) {
  const { t } = useTranslation('common');

  return (
    <>
      {hudText && (
        <div
          data-testid="image-hud-toast"
          className="pointer-events-none absolute inset-x-0 bottom-4 z-30 flex justify-center"
        >
          <span className="ov-num rounded-full border border-white/15 bg-black/70 px-3 py-1 font-mono text-xs font-medium text-white shadow-md backdrop-blur-sm">
            {hudText}
          </span>
        </div>
      )}

      {rulerActive && info && !tiffPageError && rulerStart && (() => {
        const activeEnd = rulerEnd ?? rulerHover;
        const p1 = imagePixelToScreenPoint(
          rulerStart,
          tx,
          ty,
          scale,
          rotation,
          flipH,
          flipV,
          info,
        );
        const p2 = activeEnd
          ? imagePixelToScreenPoint(
              activeEnd,
              tx,
              ty,
              scale,
              rotation,
              flipH,
              flipV,
              info,
            )
          : null;
        if (!p1) return null;
        const committed = Boolean(rulerEnd);
        return (
          <svg
            data-testid="image-ruler-overlay"
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-20 h-full w-full"
          >
            {p2 && (
              <>
                <line
                  ref={rulerLineBgRef}
                  x1={p1.x}
                  y1={p1.y}
                  x2={p2.x}
                  y2={p2.y}
                  stroke="rgba(0, 0, 0, 0.75)"
                  strokeWidth={3.5}
                  strokeLinecap="round"
                />
                <line
                  ref={rulerLineFgRef}
                  data-testid="image-ruler-line"
                  x1={p1.x}
                  y1={p1.y}
                  x2={p2.x}
                  y2={p2.y}
                  stroke="#38bdf8"
                  strokeWidth={1.75}
                  strokeDasharray={committed ? undefined : '5 4'}
                  strokeLinecap="round"
                />
              </>
            )}
            <circle
              ref={rulerDotStartRef}
              data-testid="image-ruler-dot-start"
              cx={p1.x}
              cy={p1.y}
              r={4}
              fill="#38bdf8"
              stroke="#000000"
              strokeWidth={1.5}
            />
            {p2 && (
              <circle
                ref={rulerDotEndRef}
                data-testid="image-ruler-dot-end"
                cx={p2.x}
                cy={p2.y}
                r={4}
                fill={committed ? '#facc15' : '#38bdf8'}
                stroke="#000000"
                strokeWidth={1.5}
              />
            )}
          </svg>
        );
      })()}

      {rulerActive && info && !tiffPageError && rulerStart && (rulerEnd ?? rulerHover) && (() => {
        const metrics = computeRulerMetrics(rulerStart, (rulerEnd ?? rulerHover)!);
        return (
          <div
            data-testid="image-ruler-readout"
            className="pointer-events-auto absolute end-3 top-3 z-30 flex items-center gap-2 rounded-full border border-white/15 bg-black/75 px-3 py-1 font-mono text-[11px] text-white shadow-lg backdrop-blur-md"
          >
            <span className="ov-num">
              {t('image_viewer.ruler_summary', {
                dx: metrics.dx,
                dy: metrics.dy,
                dist: metrics.distance,
              })}
            </span>
            <button
              type="button"
              data-testid="image-ruler-clear"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onClearRulerPoints();
              }}
              className="text-[10px] text-white/80 underline hover:text-white"
            >
              {t('image_viewer.ruler_clear')}
            </button>
          </div>
        );
      })()}

      {eyedropperActive && (
        <div
          data-testid="image-eyedropper-pill"
          className={`pointer-events-none absolute start-3 z-20 inline-flex items-center gap-2 rounded-full border border-white/15 bg-black/75 px-2.5 py-1 font-mono text-[11px] text-white shadow-lg backdrop-blur-md ${
            animSupported ? 'bottom-13' : 'bottom-3'
          }`}
        >
          {probeSample ? (
            <>
              {probeSample.hex && (
                <span
                  className="inline-block h-3 w-3 shrink-0 rounded-full border border-white/40"
                  style={{ backgroundColor: probeSample.hex }}
                  aria-hidden="true"
                />
              )}
              <span className="ov-num">
                X:{probeSample.x} Y:{probeSample.y}
              </span>
              {probeSample.hex && <span className="font-semibold">{probeSample.hex}</span>}
              {probeSample.rgba && (
                <span className="hidden text-white/75 sm:inline">{probeSample.rgba}</span>
              )}
            </>
          ) : (
            <span>{t('image_viewer.eyedropper_hint')}</span>
          )}
        </div>
      )}

      {animSupported && (
        <ImageAnimationBar
          paused={animPaused}
          frameIndex={animFrameIndex}
          frameCount={animFrameCount}
          onTogglePause={onToggleAnimPause}
          onStepFrame={onStepAnimFrame}
        />
      )}

      {slideshowActive && hasSiblings && (
        <div
          data-testid="image-slideshow-bar"
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          className="pointer-events-none absolute inset-x-0 bottom-4 z-30 flex justify-center"
        >
          <div className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-black/75 px-3 py-1 text-xs text-white shadow-lg backdrop-blur-md">
            <button
              type="button"
              data-testid="image-slideshow-pause-btn"
              aria-label={
                slideshowPaused
                  ? t('image_viewer.slideshow_resume')
                  : t('image_viewer.slideshow_pause')
              }
              onClick={onToggleSlideshowPaused}
              className="inline-flex h-6 w-6 items-center justify-center rounded-full hover:bg-white/15"
            >
              {slideshowPaused ? <IconPlay size={12} /> : <IconPause size={12} />}
            </button>
            <span className="ov-num px-1 font-mono text-[11px] text-white/90">
              {siblingCounterLabel}
            </span>
            <div className="flex items-center gap-0.5 border-s border-white/15 ps-1.5">
              {SLIDESHOW_INTERVALS.map((sec) => (
                <button
                  key={sec}
                  type="button"
                  data-testid={`image-slideshow-interval-${sec}`}
                  aria-pressed={slideshowIntervalSec === sec}
                  onClick={() => onSetSlideshowIntervalSec(sec)}
                  className={`ov-num rounded px-1.5 py-0.5 font-mono text-[10px] transition-colors ${
                    slideshowIntervalSec === sec
                      ? 'bg-white/25 font-semibold text-white'
                      : 'text-white/70 hover:bg-white/10 hover:text-white'
                  }`}
                >
                  {t('image_viewer.slideshow_interval_sec', { sec })}
                </button>
              ))}
            </div>
            <button
              type="button"
              data-testid="image-slideshow-stop-btn"
              aria-label={t('image_viewer.slideshow_stop')}
              onClick={onStopSlideshow}
              className="ms-1 inline-flex h-6 w-6 items-center justify-center rounded-full text-white/80 hover:bg-white/15 hover:text-white"
            >
              <IconClose size={11} />
            </button>
          </div>
        </div>
      )}

      {info && hasSiblings && (
        <>
          <button
            type="button"
            data-testid="image-stage-prev"
            aria-label={t('image_viewer.prev')}
            title={`${t('image_viewer.prev')} (←)`}
            onPointerDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            onClick={() => onStepSibling(-1)}
            className="absolute start-3 top-1/2 z-20 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full border border-white/15 bg-black/45 text-white opacity-0 shadow-md backdrop-blur-sm transition-opacity duration-150 hover:bg-black/65 focus-visible:opacity-100 group-hover:opacity-100"
          >
            <IconChevronLeft size={16} />
          </button>
          <button
            type="button"
            data-testid="image-stage-next"
            aria-label={t('image_viewer.next')}
            title={`${t('image_viewer.next')} (→)`}
            onPointerDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            onClick={() => onStepSibling(1)}
            className="absolute end-3 top-1/2 z-20 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full border border-white/15 bg-black/45 text-white opacity-0 shadow-md backdrop-blur-sm transition-opacity duration-150 hover:bg-black/65 focus-visible:opacity-100 group-hover:opacity-100"
          >
            <IconChevronRight size={16} />
          </button>
        </>
      )}

      {info && !imageLoadError && (
        <div data-testid="image-print-surface" className="hidden">
          <img
            src={printImgSrc}
            alt={imageTitle}
            style={{
              maxWidth: rotation === 90 || rotation === 270 ? '96vh' : '96vw',
              maxHeight: rotation === 90 || rotation === 270 ? '96vw' : '96vh',
              objectFit: 'contain',
              transform: `scale(${flipH ? -1 : 1}, ${flipV ? -1 : 1}) rotate(${rotation}deg)`,
              imageOrientation: 'from-image',
            }}
          />
        </div>
      )}
    </>
  );
}
