import { useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { stepPdfZoom } from './pdfGeometry';
import { useAppStore } from '../../store/appStore';
import type { PdfFitMode, PdfInteractionMode } from '../../types/pdf';
import type { ReadingProgress } from '../../utils/readingProgress';
import {
  isEditableTargetElement,
  isPropertiesShortcut,
  isZoomInShortcut,
  isZoomOutShortcut,
  isZoomResetShortcut,
  registerDocumentKeyHandler,
} from '../../utils/shortcut';
import { isAddBookmarkShortcut } from '../../viewers/bookmarkCapability';
import { emitZoomFeedback } from '../../viewers/zoomFitCapability';

function isInteractiveControlTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY') return true;
  const role = target.getAttribute('role');
  return (
    role === 'button' ||
    role === 'menuitem' ||
    role === 'tab' ||
    role === 'checkbox' ||
    role === 'switch' ||
    role === 'link'
  );
}

export interface UsePdfShortcutsOptions {
  docId: number;
  pageCount: number | undefined;
  isDocReady: boolean;
  overviewOpen: boolean;
  presentationOpen: boolean;
  isContinuousLayout: boolean;
  stageRef: MutableRefObject<HTMLDivElement | null>;
  latestRef: MutableRefObject<{ zoom: number; ready: boolean }>;
  fitHandlersRef: MutableRefObject<{ resetZoom: () => void }>;
  bookmarkRef: MutableRefObject<{ available: boolean; add: () => void }>;
  userScrollRef: MutableRefObject<number>;
  spaceHeldRef: MutableRefObject<boolean>;
  spaceDraggedRef: MutableRefObject<boolean>;
  spaceHoldTimerRef: MutableRefObject<number | null>;
  progress: ReadingProgress;
  setOverviewOpen: Dispatch<SetStateAction<boolean>>;
  setPropertiesOpen: Dispatch<SetStateAction<boolean>>;
  setGotoOpen: Dispatch<SetStateAction<boolean>>;
  setPresentationOpen: Dispatch<SetStateAction<boolean>>;
  setRegionCopyMode: Dispatch<SetStateAction<boolean>>;
  setInteractionMode: Dispatch<SetStateAction<PdfInteractionMode>>;
  setReadingGuideOpen: Dispatch<SetStateAction<boolean>>;
  setSpaceHandActive: Dispatch<SetStateAction<boolean>>;
  setZenMode: (zen: boolean) => void;
  toggleSidebar: () => void;
  openSearchAndFocus: () => void;
  handleF3Step: (delta: -1 | 1) => void;
  handlePrintPdf: () => Promise<void>;
  goBack: () => void;
  goForward: () => void;
  navigateWithHistory: (page: number) => void;
  stepPage: (delta: -1 | 1) => void;
  scrollOrStepPaged: (delta: -1 | 1) => void;
  applyZoom: (
    nextZoom: number,
    anchor?: { clientX: number; clientY: number },
    nextFit?: PdfFitMode,
    reservedAction?: number,
  ) => void;
  rotateBy: (deltaDeg: number) => void;
}

/** Registers PDF document keyboard shortcuts and Space-bar momentary hand-pan handling. */
export function usePdfShortcuts({
  docId,
  pageCount,
  isDocReady,
  overviewOpen,
  presentationOpen,
  isContinuousLayout,
  stageRef,
  latestRef,
  fitHandlersRef,
  bookmarkRef,
  userScrollRef,
  spaceHeldRef,
  spaceDraggedRef,
  spaceHoldTimerRef,
  progress,
  setOverviewOpen,
  setPropertiesOpen,
  setGotoOpen,
  setPresentationOpen,
  setRegionCopyMode,
  setInteractionMode,
  setReadingGuideOpen,
  setSpaceHandActive,
  setZenMode,
  toggleSidebar,
  openSearchAndFocus,
  handleF3Step,
  handlePrintPdf,
  goBack,
  goForward,
  navigateWithHistory,
  stepPage,
  scrollOrStepPaged,
  applyZoom,
  rotateBy,
}: UsePdfShortcutsOptions): void {
  useEffect(() => {
    const unregisterKeys = registerDocumentKeyHandler(docId, (e, ctx) => {
      const lower = e.key.toLowerCase();
      if (overviewOpen) return false;
      if (lower === 'o' && !ctx.mod && !e.altKey && !e.shiftKey && !ctx.isEditable && latestRef.current.ready) {
        if (presentationOpen || !pageCount) return false;
        e.preventDefault();
        if (!e.repeat) setOverviewOpen(true);
        return true;
      }

      if (ctx.mod && lower === 'f') {
        if (!latestRef.current.ready) return false;
        e.preventDefault();
        openSearchAndFocus();
        return true;
      }

      if (e.key === 'F3' && !ctx.mod && !e.altKey) {
        if (!latestRef.current.ready) return false;
        e.preventDefault();
        handleF3Step(e.shiftKey ? -1 : 1);
        return true;
      }

      if (isPropertiesShortcut(e, ctx)) {
        if (!latestRef.current.ready) return false;
        e.preventDefault();
        setPropertiesOpen((v) => !v);
        return true;
      }

      if (ctx.mod && !e.shiftKey && !e.altKey && lower === 'p') {
        if (!latestRef.current.ready) return false;
        e.preventDefault();
        void handlePrintPdf();
        return true;
      }

      if (!latestRef.current.ready || ctx.isEditable) return false;

      if (ctx.mod && !e.shiftKey && !e.altKey && lower === 'b') {
        e.preventDefault();
        toggleSidebar();
        return true;
      }

      if (ctx.mod && lower === 'g') {
        e.preventDefault();
        setGotoOpen((open) => !open);
        return true;
      }

      if (bookmarkRef.current.available && isAddBookmarkShortcut(e, ctx.mod)) {
        e.preventDefault();
        bookmarkRef.current.add();
        return true;
      }

      if (e.altKey && !ctx.mod && e.key === 'ArrowLeft') {
        e.preventDefault();
        goBack();
        return true;
      }

      if (e.altKey && !ctx.mod && e.key === 'ArrowRight') {
        e.preventDefault();
        goForward();
        return true;
      }

      if (e.key === 'F5' && !ctx.mod && !e.altKey) {
        e.preventDefault();
        setPresentationOpen((v) => !v);
        return true;
      }

      if (e.key === 'F11' && !ctx.mod && !e.altKey) {
        e.preventDefault();
        setZenMode(!useAppStore.getState().zenMode);
        return true;
      }

      if (isZoomInShortcut(e)) {
        e.preventDefault();
        applyZoom(stepPdfZoom(latestRef.current.zoom, 1));
        emitZoomFeedback(`${Math.round(latestRef.current.zoom * 100)}%`);
        return true;
      }
      if (isZoomOutShortcut(e)) {
        e.preventDefault();
        applyZoom(stepPdfZoom(latestRef.current.zoom, -1));
        emitZoomFeedback(`${Math.round(latestRef.current.zoom * 100)}%`);
        return true;
      }
      if (isZoomResetShortcut(e)) {
        e.preventDefault();
        fitHandlersRef.current.resetZoom();
        emitZoomFeedback(`${Math.round(latestRef.current.zoom * 100)}%`);
        return true;
      }

      if (ctx.mod || e.altKey) return false;

      const total = pageCount ?? 0;

      if (e.key === '[' || e.key === '【' || e.code === 'BracketLeft') {
        e.preventDefault();
        rotateBy(-90);
        return true;
      }
      if (e.key === ']' || e.key === '】' || e.code === 'BracketRight') {
        e.preventDefault();
        rotateBy(90);
        return true;
      }
      if (lower === 'h' || e.code === 'KeyH') {
        e.preventDefault();
        setRegionCopyMode(false);
        setInteractionMode('hand');
        return true;
      }
      if (lower === 'v' || e.code === 'KeyV') {
        e.preventDefault();
        setRegionCopyMode(false);
        setInteractionMode('select');
        return true;
      }
      if (lower === 'g' || e.code === 'KeyG') {
        e.preventDefault();
        setReadingGuideOpen((v) => !v);
        return true;
      }
      if (e.key === 'Home' && total > 0) {
        e.preventDefault();
        navigateWithHistory(0);
        return true;
      }
      if (e.key === 'End' && total > 0) {
        e.preventDefault();
        navigateWithHistory(total - 1);
        return true;
      }
      if (e.key === 'PageDown') {
        e.preventDefault();
        if (isContinuousLayout && stageRef.current) {
          userScrollRef.current = progress.reserve();
          stageRef.current.scrollTop += Math.max(
            200,
            Math.round(stageRef.current.clientHeight * 0.85),
          );
        } else {
          scrollOrStepPaged(1);
        }
        return true;
      }
      if (e.key === 'PageUp') {
        e.preventDefault();
        if (isContinuousLayout && stageRef.current) {
          userScrollRef.current = progress.reserve();
          stageRef.current.scrollTop -= Math.max(
            200,
            Math.round(stageRef.current.clientHeight * 0.85),
          );
        } else {
          scrollOrStepPaged(-1);
        }
        return true;
      }
      if (e.key === 'ArrowRight' && !isContinuousLayout) {
        e.preventDefault();
        stepPage(1);
        return true;
      }
      if (e.key === 'ArrowLeft' && !isContinuousLayout) {
        e.preventDefault();
        stepPage(-1);
        return true;
      }
      if (e.key === ' ' && !e.repeat && !isInteractiveControlTarget(ctx.originTarget)) {
        e.preventDefault();
        spaceHeldRef.current = true;
        spaceDraggedRef.current = false;
        if (spaceHoldTimerRef.current !== null) {
          window.clearTimeout(spaceHoldTimerRef.current);
        }
        spaceHoldTimerRef.current = window.setTimeout(() => {
          spaceHoldTimerRef.current = null;
          if (spaceHeldRef.current) {
            setSpaceHandActive(true);
          }
        }, 160);
        return true;
      }
      if (e.key === ' ' && e.repeat && !isInteractiveControlTarget(ctx.originTarget)) {
        e.preventDefault();
        return true;
      }
      return false;
    });

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === ' ' && spaceHeldRef.current) {
        spaceHeldRef.current = false;
        if (spaceHoldTimerRef.current !== null) {
          window.clearTimeout(spaceHoldTimerRef.current);
          spaceHoldTimerRef.current = null;
        }
        setSpaceHandActive(false);
        if (
          !spaceDraggedRef.current &&
          latestRef.current.ready &&
          !isEditableTargetElement(e.target) &&
          !isInteractiveControlTarget(e.target)
        ) {
          if (isContinuousLayout && stageRef.current) {
            userScrollRef.current = progress.reserve();
            const delta = Math.max(200, Math.round(stageRef.current.clientHeight * 0.85));
            stageRef.current.scrollTop += e.shiftKey ? -delta : delta;
          } else {
            scrollOrStepPaged(e.shiftKey ? -1 : 1);
          }
        }
        spaceDraggedRef.current = false;
      }
    };

    const onBlur = () => {
      if (spaceHeldRef.current) {
        spaceHeldRef.current = false;
        spaceDraggedRef.current = false;
        if (spaceHoldTimerRef.current !== null) {
          window.clearTimeout(spaceHoldTimerRef.current);
          spaceHoldTimerRef.current = null;
        }
        setSpaceHandActive(false);
      }
    };

    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      unregisterKeys();
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [
    docId,
    isDocReady,
    overviewOpen,
    presentationOpen,
    isContinuousLayout,
    openSearchAndFocus,
    handleF3Step,
    toggleSidebar,
    navigateWithHistory,
    goBack,
    goForward,
    stepPage,
    scrollOrStepPaged,
    pageCount,
    handlePrintPdf,
    applyZoom,
    rotateBy,
    setZenMode,
    stageRef,
    latestRef,
    fitHandlersRef,
    bookmarkRef,
    userScrollRef,
    spaceHeldRef,
    spaceDraggedRef,
    spaceHoldTimerRef,
    progress,
    setOverviewOpen,
    setPropertiesOpen,
    setGotoOpen,
    setPresentationOpen,
    setRegionCopyMode,
    setInteractionMode,
    setReadingGuideOpen,
    setSpaceHandActive,
  ]);
}
