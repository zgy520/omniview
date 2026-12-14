import { create } from 'zustand';
import type {
  ImageCheckerMode,
  ImageSiblingSortMode,
  ImageSlideshowIntervalSec,
  ImageStageBackdrop,
  ImageWheelAction,
} from '../../types/image';

/**
 * Image viewer choices shared by every open image tab for the current session: stage
 * backdrop, transparency grid, filmstrip, sort order, wheel behavior, slideshow timing,
 * navigation direction, and info inspector visibility.
 *
 * They live in the image slice rather than in the global app store, which must stay
 * format-agnostic (enforced by `tests/scripts/check_architecture.py`).
 */
export interface ImageSessionPrefsState {
  stageBg: ImageStageBackdrop;
  checkerMode: ImageCheckerMode;
  filmstripOpen: boolean;
  infoOpen: boolean;
  sortMode: ImageSiblingSortMode;
  wheelAction: ImageWheelAction;
  wheelActionHydrated: boolean;
  slideshowIntervalSec: ImageSlideshowIntervalSec;
  lastNavDirection: 1 | -1;
  setStageBg: (bg: ImageStageBackdrop) => void;
  setCheckerMode: (mode: ImageCheckerMode) => void;
  setFilmstripOpen: (open: boolean) => void;
  setInfoOpen: (open: boolean) => void;
  setSortMode: (mode: ImageSiblingSortMode) => void;
  setWheelAction: (action: ImageWheelAction, hydrated?: boolean) => void;
  setSlideshowIntervalSec: (sec: ImageSlideshowIntervalSec) => void;
  setLastNavDirection: (dir: 1 | -1) => void;
}

export const useImageSessionPrefs = create<ImageSessionPrefsState>((set) => ({
  stageBg: 'auto',
  checkerMode: 'auto',
  filmstripOpen: false,
  infoOpen: false,
  sortMode: 'name',
  wheelAction: 'zoom',
  wheelActionHydrated: false,
  slideshowIntervalSec: 3,
  lastNavDirection: 1,
  setStageBg: (stageBg) => set({ stageBg }),
  setCheckerMode: (checkerMode) => set({ checkerMode }),
  setFilmstripOpen: (filmstripOpen) => set({ filmstripOpen }),
  setInfoOpen: (infoOpen) => set({ infoOpen }),
  setSortMode: (sortMode) => set({ sortMode }),
  setWheelAction: (wheelAction, hydrated = true) =>
    set({ wheelAction, wheelActionHydrated: hydrated }),
  setSlideshowIntervalSec: (slideshowIntervalSec) => set({ slideshowIntervalSec }),
  setLastNavDirection: (lastNavDirection) => set({ lastNavDirection }),
}));
