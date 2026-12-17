import type { ImageSiblingSort } from '../generated/image';

export type ImageBgMode = 'checker' | 'light' | 'dark';
export type ImageStageBackdrop = 'auto' | 'neutral' | 'light' | 'dark' | 'black';
export type ImageCheckerMode = 'auto' | 'on' | 'off';
export type ImageFitKind = 'window' | 'width' | 'custom';
/** The orders the engine can put the images of a directory in. */
export type ImageSiblingSortMode = ImageSiblingSort;
export type ImageWheelAction = 'zoom' | 'navigate';
export type ImageSlideshowIntervalSec = 2 | 3 | 5 | 10;

export interface ImageTabViewState {
  scale: number;
  tx: number;
  ty: number;
  rotation: number;
  flipH?: boolean;
  flipV?: boolean;
  stageBg?: ImageStageBackdrop;
  checkerMode?: ImageCheckerMode;
  /** Legacy persisted field kept for seamless upgrade from earlier saved tab states. */
  bgMode?: ImageBgMode;
  pixelated?: boolean;
  showFilmstrip?: boolean;
  showInfo: boolean;
  fitMode: boolean;
  fitKind?: ImageFitKind;
}

export type {
  ImageDocumentInfo,
  ImageExifMetadata,
  ImageSiblingItem,
  ImageSiblingWindow,
  ImageSiblingWindowArgs,
  ImageSiblingWindowKey,
} from '../generated/image';
