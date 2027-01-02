import { useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { useAppStore } from '../../store/appStore';
import { useImageCompareStore } from '../../store/imageCompareStore';
import type { ImageCheckerMode } from '../../types/engine';
import type { ReadingProgress } from '../../utils/readingProgress';
import {
  isPropertiesShortcut,
  isZoomInShortcut,
  isZoomOutShortcut,
  isZoomResetShortcut,
  registerDocumentKeyHandler,
} from '../../utils/shortcut';

function nextCheckerMode(cur: ImageCheckerMode): ImageCheckerMode {
  if (cur === 'auto') return 'on';
  if (cur === 'on') return 'off';
  return 'auto';
}

export interface UseImageKeyboardShortcutsOptions {
  docId: number;
  uri: string;
  compareActive: boolean;
  hasSiblings: boolean;
  siblingTotal: number;
  scale: number;
  stageSize: { w: number; h: number };
  animSupported: boolean;
  checkerMode: ImageCheckerMode;
  showFilmstrip: boolean;
  showInfo: boolean;
  tiffNavRef: MutableRefObject<((delta: number) => boolean) | null>;
  progress: ReadingProgress;
  setAltHeld: Dispatch<SetStateAction<boolean>>;
  setShowInfo: (next: boolean) => void;
  setShowFilmstrip: (next: boolean) => void;
  setEyedropperLocked: Dispatch<SetStateAction<boolean>>;
  setFlipH: Dispatch<SetStateAction<boolean>>;
  setFlipV: Dispatch<SetStateAction<boolean>>;
  setPixelated: Dispatch<SetStateAction<boolean>>;
  setCheckerMode: (next: ImageCheckerMode) => void;
  stepSibling: (delta: -1 | 1) => void;
  openSiblingAt: (index: number, navDirection: -1 | 0 | 1) => void;
  zoomAtPoint: (nextScale: number, cx: number, cy: number) => void;
  applyFit: () => void;
  applyFitWidth: () => void;
  applyActualSize: () => void;
  rotateBy: (deltaDeg: number) => void;
  handleCopyImage: () => Promise<void>;
  handlePrintImage: () => void;
  toggleFullscreen: () => void;
  toggleAnimPause: () => void;
  stepAnimFrame: (delta: number) => void;
}

/** Registers ImageViewer keyboard shortcuts and transient Alt eyedropper hold tracking. */
export function useImageKeyboardShortcuts({
  docId,
  uri,
  compareActive,
  hasSiblings,
  siblingTotal,
  scale,
  stageSize,
  animSupported,
  checkerMode,
  showFilmstrip,
  showInfo,
  tiffNavRef,
  progress,
  setAltHeld,
  setShowInfo,
  setShowFilmstrip,
  setEyedropperLocked,
  setFlipH,
  setFlipV,
  setPixelated,
  setCheckerMode,
  stepSibling,
  openSiblingAt,
  zoomAtPoint,
  applyFit,
  applyFitWidth,
  applyActualSize,
  rotateBy,
  handleCopyImage,
  handlePrintImage,
  toggleFullscreen,
  toggleAnimPause,
  stepAnimFrame,
}: UseImageKeyboardShortcutsOptions): void {
  useEffect(() => {
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Alt') {
        setAltHeld(false);
      }
    };
    const onBlur = () => setAltHeld(false);
    const unregisterKeys = registerDocumentKeyHandler(docId, (e, ctx) => {
      if (isPropertiesShortcut(e, ctx)) {
        e.preventDefault();
        setAltHeld(false);
        setShowInfo(!showInfo);
        return true;
      }
      if (ctx.isEditable) return false;
      if (e.key === 'Alt' && !e.ctrlKey && !e.metaKey) {
        setAltHeld(true);
        return false;
      }
      if (ctx.mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        handlePrintImage();
        return true;
      }
      if (ctx.mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'c') {
        if (!window.getSelection()?.toString()) {
          e.preventDefault();
          void handleCopyImage();
          return true;
        }
        return false;
      }
      if (isZoomInShortcut(e)) {
        e.preventDefault();
        zoomAtPoint(scale * 1.25, stageSize.w / 2, stageSize.h / 2);
        return true;
      }
      if (isZoomOutShortcut(e)) {
        e.preventDefault();
        zoomAtPoint(scale / 1.25, stageSize.w / 2, stageSize.h / 2);
        return true;
      }
      if (isZoomResetShortcut(e)) {
        e.preventDefault();
        const pref = useAppStore.getState().defaultFitMode;
        if (pref === 'fit_width') applyFitWidth();
        else if (pref === 'actual_size') applyActualSize();
        else applyFit();
        return true;
      }
      if (e.key === 'F5' && !ctx.mod && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        toggleFullscreen();
        return true;
      }
      if (e.key === 'F11' && !ctx.mod && !e.altKey) {
        e.preventDefault();
        const st = useAppStore.getState();
        st.setZenMode(!st.zenMode);
        return true;
      }
      if (ctx.mod || e.altKey) {
        return false;
      }
      if (compareActive && (e.key === 'y' || e.key === 'Y')) {
        e.preventDefault();
        useImageCompareStore.getState().toggleCullMark(uri, 'pick');
        return true;
      }
      if (compareActive && (e.key === 'n' || e.key === 'N')) {
        e.preventDefault();
        useImageCompareStore.getState().toggleCullMark(uri, 'reject');
        return true;
      }
      if (e.key === 'PageDown' || e.key === 'PageUp') {
        if (tiffNavRef.current?.(e.key === 'PageDown' ? 1 : -1)) {
          e.preventDefault();
          return true;
        }
        return false;
      }
      if (e.key === 'ArrowLeft' || e.key === 'Backspace') {
        e.preventDefault();
        stepSibling(-1);
        return true;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        stepSibling(1);
        return true;
      }
      if (e.key === ' ' || e.code === 'Space') {
        if (hasSiblings) {
          e.preventDefault();
          stepSibling(e.shiftKey ? -1 : 1);
          return true;
        }
        return false;
      }
      if (e.key === 'Home') {
        if (hasSiblings) {
          e.preventDefault();
          openSiblingAt(0, 0);
          return true;
        }
        return false;
      }
      if (e.key === 'End') {
        if (hasSiblings) {
          e.preventDefault();
          openSiblingAt(siblingTotal - 1, 0);
          return true;
        }
        return false;
      }
      if (e.key === 'k' || e.key === 'K') {
        if (animSupported) {
          e.preventDefault();
          toggleAnimPause();
          return true;
        }
        return false;
      }
      if (e.key === ',') {
        if (animSupported) {
          e.preventDefault();
          stepAnimFrame(-1);
          return true;
        }
        return false;
      }
      if (e.key === '.') {
        if (animSupported) {
          e.preventDefault();
          stepAnimFrame(1);
          return true;
        }
        return false;
      }
      if (e.key === 'e' || e.key === 'E') {
        e.preventDefault();
        setEyedropperLocked((v) => !v);
        return true;
      }
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        zoomAtPoint(scale * 1.25, stageSize.w / 2, stageSize.h / 2);
        return true;
      }
      if (e.key === '-') {
        e.preventDefault();
        zoomAtPoint(scale / 1.25, stageSize.w / 2, stageSize.h / 2);
        return true;
      }
      if (e.key === '0' || e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        applyFit();
        return true;
      }
      if (e.key === '1') {
        e.preventDefault();
        applyActualSize();
        return true;
      }
      if (e.key === 'w' || e.key === 'W') {
        e.preventDefault();
        applyFitWidth();
        return true;
      }
      if (e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        rotateBy(e.shiftKey ? -90 : 90);
        return true;
      }
      if (e.key === 'h' || e.key === 'H') {
        e.preventDefault();
        progress.accept();
        setFlipH((v) => !v);
        return true;
      }
      if (e.key === 'v' || e.key === 'V') {
        e.preventDefault();
        progress.accept();
        setFlipV((v) => !v);
        return true;
      }
      if (e.key === 't' || e.key === 'T') {
        e.preventDefault();
        setCheckerMode(nextCheckerMode(checkerMode));
        return true;
      }
      if (e.key === 'p' || e.key === 'P') {
        e.preventDefault();
        setPixelated((v) => !v);
        return true;
      }
      if (e.key === 'g' || e.key === 'G') {
        if (hasSiblings) {
          e.preventDefault();
          setShowFilmstrip(!showFilmstrip);
          return true;
        }
        return false;
      }
      if (e.key === 'i' || e.key === 'I') {
        e.preventDefault();
        setShowInfo(!showInfo);
        return true;
      }
      return false;
    });
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      unregisterKeys();
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [
    docId,
    compareActive,
    uri,
    stepSibling,
    openSiblingAt,
    hasSiblings,
    siblingTotal,
    zoomAtPoint,
    scale,
    stageSize.w,
    stageSize.h,
    applyFit,
    applyFitWidth,
    applyActualSize,
    rotateBy,
    handleCopyImage,
    handlePrintImage,
    animSupported,
    toggleAnimPause,
    stepAnimFrame,
    checkerMode,
    showFilmstrip,
    showInfo,
    toggleFullscreen,
    tiffNavRef,
    progress,
    setAltHeld,
    setEyedropperLocked,
    setFlipH,
    setFlipV,
    setPixelated,
    setCheckerMode,
    setShowFilmstrip,
    setShowInfo,
  ]);
}
