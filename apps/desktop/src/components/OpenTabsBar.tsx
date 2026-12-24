import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import { FileTypeBadgeIcon, IconClose, IconFolderOpen, IconPin } from './Icons';
import { normalizedViewOrder, type DirectoryTab, type ViewRef } from '../store/appStore';
import { DirectoryTabMenu } from './DirectoryTabMenu';
import { directoryTabLabel } from './explorer/directoryUri';
import type { DocOpenResponse } from '../types/engine';
import { formatResourceUriLocation } from '../utils/resourceUri';
import { duplicateInstanceIndex } from '../store/appStore';
import { DISMISS_PRIORITY, registerDismissible } from '../utils/shortcut';
import {
  computeEdgeScrollDelta,
  computeTabDropTarget,
  TAB_DRAG_THRESHOLD_PX,
  type TabDropTarget,
  type TabRect,
} from '../utils/tabReorder';
import { smoothScrollBehavior } from '../utils/motion';

interface OpenTabsBarProps {
  tabs: DocOpenResponse[];
  activeDocId: number | null;
  tabMenuOpen: boolean;
  tabMenuWrapRef: RefObject<HTMLDivElement | null>;
  onSelectTab: (docId: number) => void;
  onCloseTab: (docId: number) => void;
  onReorderTab?: (fromDocId: number, toIndex: number) => void;
  onCloseOtherTabs: () => void;
  onCloseAllTabs: () => void;
  onToggleTabMenu: () => void;
  onCloseTabMenu: () => void;
  onOpenContextMenu: (e: ReactMouseEvent, uri: string, docId: number) => void;
  /** False in privacy mode (recent recording off): directories are not shown. */
  showFilePaths?: boolean;
  /** Dormant tabs that failed to wake; marked so the failure is visible in the strip. */
  wakeErrorDocIds?: number[];
  /** Doc ids of pinned tab instances (kept at the start of the strip, close-protected). */
  pinnedDocIds?: number[];
  /** Directory tabs in the same strip, after document tabs (EXP-02 first cut;
   *  unified open-order rendering lands with EXP-03/05). */
  directoryTabs?: DirectoryTab[];
  activeDirectoryViewId?: string | null;
  onSelectDirectoryTab?: (viewId: string) => void;
  onCloseDirectoryTab?: (viewId: string) => void;
  /** EXP-05 unified open order across documents and directories. */
  viewOrder?: ViewRef[];
  onReorderView?: (ref: ViewRef, toIndex: number) => void;
  onTogglePinDirectoryTab?: (viewId: string) => void;
  onToggleLockDirectoryTab?: (viewId: string) => void;
  /** Both act on the whole bar: documents and folders, pinned ones excepted. */
  onCloseViewsToRight?: (viewId: string) => void;
  onCloseOtherViews?: (viewId: string) => void;
}

interface OverflowMetrics {
  canLeft: boolean;
  canRight: boolean;
  thumbWidthPct: number;
  thumbStartPct: number;
}

interface TabDragSession {
  view: ViewRef;
  startX: number;
  startY: number;
  lastX: number;
  active: boolean;
  dropTarget: TabDropTarget | null;
}

interface TabDragUiState {
  dragging: ViewRef;
  dropTarget: TabDropTarget | null;
}

const sameView = (a: ViewRef, b: ViewRef) => a.kind === 'document'
  ? b.kind === 'document' && a.docId === b.docId
  : b.kind === 'directory' && a.viewId === b.viewId;

export function OpenTabsBar({
  tabs,
  activeDocId,
  tabMenuOpen,
  tabMenuWrapRef,
  onSelectTab,
  onCloseTab,
  onReorderTab,
  onCloseOtherTabs,
  onCloseAllTabs,
  onToggleTabMenu,
  onCloseTabMenu,
  onOpenContextMenu,
  showFilePaths = true,
  wakeErrorDocIds = [],
  pinnedDocIds = [],
  directoryTabs = [],
  activeDirectoryViewId = null,
  onSelectDirectoryTab,
  onCloseDirectoryTab,
  viewOrder = [],
  onReorderView,
  onTogglePinDirectoryTab,
  onToggleLockDirectoryTab,
  onCloseViewsToRight,
  onCloseOtherViews,
}: OpenTabsBarProps) {
  const [dirMenu, setDirMenu] = useState<{ viewId: string; x: number; y: number } | null>(null);
  const dirMenuTriggerRef = useRef<HTMLElement | null>(null);
  const barOrder = normalizedViewOrder({ tabs, directoryTabs, viewOrder });
  const directoryTabById = useMemo(
    () => new Map(directoryTabs.map((d) => [d.viewId, d])),
    [directoryTabs],
  );
  const { t } = useTranslation('common');
  const stripRef = useRef<HTMLDivElement | null>(null);
  const tabElsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const dirElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const revealPendingRef = useRef<boolean>(false);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const onReorderTabRef = useRef(onReorderTab);
  onReorderTabRef.current = onReorderTab;
  const onReorderViewRef = useRef(onReorderView);
  onReorderViewRef.current = onReorderView;
  const barOrderRef = useRef(barOrder);
  barOrderRef.current = barOrder;
  const dragSessionRef = useRef<TabDragSession | null>(null);
  const suppressClickRef = useRef<boolean>(false);
  const suppressClickTimerRef = useRef<number | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const dragListenersCleanupRef = useRef<(() => void) | null>(null);
  const [dragUi, setDragUi] = useState<TabDragUiState | null>(null);
  const [filterText, setFilterText] = useState('');
  const [overflow, setOverflow] = useState<OverflowMetrics>({
    canLeft: false,
    canRight: false,
    thumbWidthPct: 100,
    thumbStartPct: 0,
  });

  const recomputeOverflow = useCallback(() => {
    const el = stripRef.current;
    if (!el) return;
    const { scrollLeft, scrollWidth, clientWidth } = el;
    const hasH = scrollWidth > clientWidth + 1;
    const canLeft = hasH && scrollLeft > 1;
    const canRight = hasH && scrollLeft + clientWidth < scrollWidth - 1;
    const thumbWidthPct = hasH ? Math.max(10, Math.min(100, (clientWidth / scrollWidth) * 100)) : 100;
    const maxScroll = Math.max(1, scrollWidth - clientWidth);
    const thumbStartPct = hasH ? (scrollLeft / maxScroll) * (100 - thumbWidthPct) : 0;
    setOverflow((prev) => {
      if (
        prev.canLeft === canLeft &&
        prev.canRight === canRight &&
        Math.abs(prev.thumbWidthPct - thumbWidthPct) < 0.5 &&
        Math.abs(prev.thumbStartPct - thumbStartPct) < 0.5
      ) {
        return prev;
      }
      return { canLeft, canRight, thumbWidthPct, thumbStartPct };
    });
  }, []);

  // Track strip resize & tab count changes
  useEffect(() => {
    recomputeOverflow();
    const el = stripRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(recomputeOverflow);
    ro.observe(el);
    return () => ro.disconnect();
  }, [tabs.length, directoryTabs.length, recomputeOverflow]);

  // Convert vertical mouse wheel over tab strip into smooth horizontal scrolling
  useEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth + 1) return;
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && e.deltaY !== 0) {
        e.preventDefault();
        el.scrollLeft += e.deltaY;
        recomputeOverflow();
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [recomputeOverflow]);

  const alignActiveTabInStrip = useCallback(() => {
    const el = stripRef.current;
    const target = activeDocId !== null
      ? tabElsRef.current.get(activeDocId)
      : activeDirectoryViewId !== null ? dirElsRef.current.get(activeDirectoryViewId) : undefined;
    if (!el || !target) return;
    const elRect = el.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    if (el.clientWidth > 0 && targetRect.width > 0 && elRect.width > 0) {
      if (targetRect.right > elRect.right + 0.5) {
        el.scrollLeft += Math.ceil(targetRect.right - elRect.right);
      } else if (targetRect.left < elRect.left - 0.5) {
        el.scrollLeft -= Math.ceil(elRect.left - targetRect.left);
      }
    }
    recomputeOverflow();
  }, [activeDocId, activeDirectoryViewId, recomputeOverflow]);

  // Auto-reveal the active tab, document or folder, whenever it or the bar changes
  useEffect(() => {
    if (activeDocId === null && activeDirectoryViewId === null) return;
    revealPendingRef.current = true;
    const target = activeDocId !== null
      ? tabElsRef.current.get(activeDocId)
      : dirElsRef.current.get(activeDirectoryViewId!);
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'auto', block: 'nearest', inline: 'nearest' });
    }
    alignActiveTabInStrip();
    const rafId = window.requestAnimationFrame(() => {
      alignActiveTabInStrip();
    });
    const timer = window.setTimeout(() => {
      alignActiveTabInStrip();
      revealPendingRef.current = false;
    }, 180);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(timer);
    };
  }, [activeDocId, activeDirectoryViewId, tabs.length, directoryTabs.length, alignActiveTabInStrip]);

  // Re-align active tab if mounting/unmounting `<` / `>` scroll buttons changed strip width
  useEffect(() => {
    if (!revealPendingRef.current) return;
    alignActiveTabInStrip();
  }, [overflow.canLeft, overflow.canRight, alignActiveTabInStrip]);

  // Reset & focus search input when All-Tabs popover opens
  useEffect(() => {
    if (!tabMenuOpen) {
      setFilterText('');
      return;
    }
    if (tabs.length + directoryTabs.length >= 5) {
      window.setTimeout(() => filterInputRef.current?.focus(), 0);
    }
  }, [tabMenuOpen, tabs.length, directoryTabs.length]);

  const handleTabListKeyDown = (e: ReactKeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End', 'Delete'].includes(e.key)) return;
    const strip = stripRef.current;
    if (!strip || barOrder.length === 0) return;
    const tabButtons = Array.from(strip.querySelectorAll<HTMLElement>('[role="tab"]'));
    const activeEl = document.activeElement as HTMLElement | null;
    const idx = activeEl ? tabButtons.indexOf(activeEl) : -1;
    if (idx < 0 || idx >= barOrder.length) return;
    e.preventDefault();
    if (e.key === 'Delete') {
      const ref = barOrder[idx];
      if (ref.kind === 'document') {
        if (!pinnedDocIds.includes(ref.docId)) {
          onCloseTab(ref.docId);
        }
      } else {
        const dirTab = directoryTabById.get(ref.viewId);
        if (dirTab && !dirTab.pinned) {
          onCloseDirectoryTab?.(dirTab.viewId);
        }
      }
      return;
    }
    const rtl = document.documentElement.dir === 'rtl';
    let nextIdx = idx;
    if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = barOrder.length - 1;
    else if (e.key === 'ArrowRight') nextIdx = (idx + (rtl ? -1 : 1) + barOrder.length) % barOrder.length;
    else nextIdx = (idx + (rtl ? 1 : -1) + barOrder.length) % barOrder.length;
    const nextRef = barOrder[nextIdx];
    if (nextRef.kind === 'document') {
      onSelectTab(nextRef.docId);
    } else {
      onSelectDirectoryTab?.(nextRef.viewId);
    }
    tabButtons[nextIdx]?.focus({ preventScroll: true });
  };

  const scrollStripBy = (direction: -1 | 1) => {
    const el = stripRef.current;
    if (!el) return;
    const step = Math.max(180, Math.round(el.clientWidth * 0.6));
    if (typeof el.scrollBy === 'function') {
      el.scrollBy({ left: direction * step, behavior: smoothScrollBehavior() });
    } else {
      el.scrollLeft += direction * step;
    }
    window.setTimeout(recomputeOverflow, 200);
  };

  const tabMetaList = useMemo(
    () =>
      tabs.map((tab) => ({
        tab,
        loc: formatResourceUriLocation(tab.uri, tab.metadata.title),
      })),
    [tabs],
  );

  const docMetaById = useMemo(
    () => new Map(tabMetaList.map((entry) => [entry.tab.doc_id, entry])),
    [tabMetaList],
  );

  const filteredTabs = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return tabMetaList;
    return tabMetaList.filter(
      ({ tab, loc }) =>
        tab.metadata.title.toLowerCase().includes(q) ||
        (showFilePaths && loc.directory.toLowerCase().includes(q)),
    );
  }, [tabMetaList, filterText, showFilePaths]);

  const hasOverflow = overflow.canLeft || overflow.canRight;
  const menuTab = dirMenu ? directoryTabById.get(dirMenu.viewId) : undefined;
  const menuIndex = barOrder.findIndex((ref) => ref.kind === 'directory' && ref.viewId === dirMenu?.viewId);
  const canClose = (refs: ViewRef[]) => refs.some((ref) => ref.kind === 'document'
    ? !pinnedDocIds.includes(ref.docId)
    : !directoryTabById.get(ref.viewId)?.pinned);

  const stopAutoScroll = useCallback(() => {
    if (autoScrollRafRef.current !== null) {
      window.cancelAnimationFrame(autoScrollRafRef.current);
      autoScrollRafRef.current = null;
    }
  }, []);

  const armSuppressClick = useCallback(() => {
    suppressClickRef.current = true;
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
    }
    suppressClickTimerRef.current = window.setTimeout(() => {
      suppressClickRef.current = false;
      suppressClickTimerRef.current = null;
    }, 0);
  }, []);

  const clearSuppressClick = useCallback(() => {
    suppressClickRef.current = false;
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
  }, []);

  const syncDragUi = useCallback((dragging: ViewRef, dropTarget: TabDropTarget | null) => {
    setDragUi((prev) => {
      if (
        prev &&
        sameView(prev.dragging, dragging) &&
        prev.dropTarget?.insertSlot === dropTarget?.insertSlot &&
        prev.dropTarget?.targetIndex === dropTarget?.targetIndex &&
        Math.round(prev.dropTarget?.indicatorOffsetPx ?? -1) ===
          Math.round(dropTarget?.indicatorOffsetPx ?? -1)
      ) {
        return prev;
      }
      return { dragging, dropTarget };
    });
  }, []);

  /** Documents trade places among documents, a folder with anything in the bar.
   *  Neither crosses the pinned entries leading its list. */
  const computeDropTargetAt = useCallback((view: ViewRef, clientX: number): TabDropTarget | null => {
    const strip = stripRef.current;
    if (!strip) return null;
    const views: ViewRef[] = view.kind === 'document'
      ? tabsRef.current.map((tab) => ({ kind: 'document', docId: tab.doc_id }))
      : barOrderRef.current;
    const fromIndex = views.findIndex((ref) => sameView(ref, view));
    if (fromIndex < 0) return null;
    let pinnedCount = pinnedDocIds.length;
    if (view.kind === 'directory') {
      const unpinned = views.findIndex(
        (ref) => ref.kind !== 'directory' || !directoryTabById.get(ref.viewId)?.pinned,
      );
      pinnedCount = unpinned < 0 ? views.length : unpinned;
    }
    const start = fromIndex < pinnedCount ? 0 : pinnedCount;
    const end = fromIndex < pinnedCount ? pinnedCount : views.length;
    const rects: TabRect[] = [];
    for (const ref of views.slice(start, end)) {
      const el = ref.kind === 'document' ? tabElsRef.current.get(ref.docId) : dirElsRef.current.get(ref.viewId);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      rects.push({ left: r.left, right: r.right });
    }
    const stripRect = strip.getBoundingClientRect();
    const isRtl =
      typeof window.getComputedStyle === 'function' &&
      window.getComputedStyle(strip).direction === 'rtl';
    const target = computeTabDropTarget({
      rects,
      fromIndex: fromIndex - start,
      clientX,
      stripLeft: stripRect.left,
      stripRight: stripRect.right,
      isRtl,
    });
    return target && { ...target, insertSlot: target.insertSlot + start, targetIndex: target.targetIndex + start };
  }, [pinnedDocIds.length, directoryTabById]);

  const cleanupDrag = useCallback(() => {
    dragListenersCleanupRef.current?.();
    dragListenersCleanupRef.current = null;
    stopAutoScroll();
    dragSessionRef.current = null;
    setDragUi(null);
  }, [stopAutoScroll]);

  const cancelDrag = useCallback(() => {
    if (dragSessionRef.current?.active) {
      armSuppressClick();
    }
    cleanupDrag();
  }, [armSuppressClick, cleanupDrag]);

  const finishDrag = useCallback(() => {
    const session = dragSessionRef.current;
    cleanupDrag();
    if (session?.active) {
      armSuppressClick();
      if (session.dropTarget) {
        const { view, dropTarget } = session;
        if (view.kind === 'document') onReorderTabRef.current?.(view.docId, dropTarget.targetIndex);
        else onReorderViewRef.current?.(view, dropTarget.targetIndex);
      }
    }
  }, [armSuppressClick, cleanupDrag]);

  const startAutoScrollLoop = useCallback(() => {
    if (autoScrollRafRef.current !== null) return;
    const step = () => {
      autoScrollRafRef.current = null;
      const session = dragSessionRef.current;
      const strip = stripRef.current;
      if (!session || !session.active || !strip || strip.scrollWidth <= strip.clientWidth + 1) {
        return;
      }
      const stripRect = strip.getBoundingClientRect();
      const delta = computeEdgeScrollDelta(session.lastX, stripRect.left, stripRect.right);
      if (delta === 0) return;
      const prevScrollLeft = strip.scrollLeft;
      strip.scrollLeft += delta;
      if (strip.scrollLeft !== prevScrollLeft) {
        recomputeOverflow();
      }
      const nextDrop = computeDropTargetAt(session.view, session.lastX);
      session.dropTarget = nextDrop;
      syncDragUi(session.view, nextDrop);
      autoScrollRafRef.current = window.requestAnimationFrame(step);
    };
    autoScrollRafRef.current = window.requestAnimationFrame(step);
  }, [computeDropTargetAt, recomputeOverflow, syncDragUi]);

  useEffect(() => {
    if (!dragUi) return;
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      cancelDrag();
      return true;
    });
  }, [dragUi, cancelDrag]);

  useEffect(() => {
    return () => {
      dragListenersCleanupRef.current?.();
      dragListenersCleanupRef.current = null;
      stopAutoScroll();
      clearSuppressClick();
      dragSessionRef.current = null;
    };
  }, [stopAutoScroll, clearSuppressClick]);

  const handleTabPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>, view: ViewRef) => {
      const movable = view.kind === 'document'
        ? onReorderTabRef.current && tabsRef.current.length > 1
        : onReorderViewRef.current && barOrderRef.current.length > 1;
      if (!movable) return;
      if (e.button !== 0 || e.isPrimary === false) return;
      const targetEl = e.target as HTMLElement | null;
      if (targetEl?.closest?.('[data-tab-no-drag="true"]')) return;

      clearSuppressClick();
      cleanupDrag();

      dragSessionRef.current = {
        view,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        active: false,
        dropTarget: null,
      };

      const onPointerMove = (moveEvent: PointerEvent) => {
        const session = dragSessionRef.current;
        if (!session) return;
        session.lastX = moveEvent.clientX;
        if (!session.active) {
          const dist = Math.hypot(
            moveEvent.clientX - session.startX,
            moveEvent.clientY - session.startY,
          );
          if (dist < TAB_DRAG_THRESHOLD_PX) return;
          session.active = true;
          window.getSelection?.()?.removeAllRanges?.();
        }
        const nextDrop = computeDropTargetAt(session.view, moveEvent.clientX);
        session.dropTarget = nextDrop;
        syncDragUi(session.view, nextDrop);

        const strip = stripRef.current;
        if (strip && strip.scrollWidth > strip.clientWidth + 1) {
          const stripRect = strip.getBoundingClientRect();
          if (computeEdgeScrollDelta(moveEvent.clientX, stripRect.left, stripRect.right) !== 0) {
            startAutoScrollLoop();
          } else {
            stopAutoScroll();
          }
        } else {
          stopAutoScroll();
        }
      };

      const onPointerUp = () => {
        finishDrag();
      };

      const onPointerCancel = () => {
        cancelDrag();
      };

      const onWindowBlur = () => {
        cancelDrag();
      };

      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerCancel);
      window.addEventListener('blur', onWindowBlur);

      dragListenersCleanupRef.current = () => {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerCancel);
        window.removeEventListener('blur', onWindowBlur);
      };
    },
    [
      cancelDrag,
      cleanupDrag,
      clearSuppressClick,
      computeDropTargetAt,
      finishDrag,
      startAutoScrollLoop,
      stopAutoScroll,
      syncDragUi,
    ],
  );

  return (
    <div
      data-testid="open-tabs-container"
      className="group/tabbar ov-tabbar"
    >
      {overflow.canLeft && (
        <button
          type="button"
          data-testid="tab-scroll-left-btn"
          aria-label={t('app_shell.tabs_scroll_left')}
          title={t('app_shell.tabs_scroll_left')}
          onClick={() => scrollStripBy(-1)}
          className="ov-btn-ghost my-auto h-6 w-6 shrink-0 justify-center px-0 text-sm leading-none"
        >
          ‹
        </button>
      )}

      <div className="relative flex h-full min-w-0 flex-1 items-end overflow-hidden pt-[4px]">
        {overflow.canLeft && (
          <div
            aria-hidden="true"
            className="ov-tab-fade-start pointer-events-none absolute inset-y-[1px] start-0 z-10 w-3"
          />
        )}

        <div
          ref={stripRef}
          role="tablist"
          data-testid="tab-bar"
          onKeyDown={handleTabListKeyDown}
          onScroll={recomputeOverflow}
          onClickCapture={(e) => {
            if (suppressClickRef.current) {
              e.preventDefault();
              e.stopPropagation();
              clearSuppressClick();
            }
          }}
          className={`ov-tab-strip flex h-full min-w-0 flex-1 items-end overflow-x-auto ${
            dragUi ? 'ov-tab-strip-dragging' : ''
          }`}
          aria-label={t('app_shell.tabs_all_open', { count: tabs.length + directoryTabs.length })}
        >
          {barOrder.map((ref, barIndex) => {
            const isDragging = dragUi !== null && sameView(dragUi.dragging, ref);
            if (ref.kind === 'document') {
              const entry = docMetaById.get(ref.docId);
              if (!entry) return null;
              const { tab, loc } = entry;
              const isActive = tab.doc_id === activeDocId;
              const isPinned = pinnedDocIds.includes(tab.doc_id);
              const duplicateBadge = duplicateInstanceIndex(tabs, tab.doc_id);
              const tooltip =
                showFilePaths && loc.directory
                  ? `${tab.metadata.title}\n${loc.directory}`
                  : tab.metadata.title;
              const hasWakeError = wakeErrorDocIds.includes(tab.doc_id);
              return (
                <div
                  key={`doc-${tab.doc_id}`}
                  ref={(node) => {
                    if (node) tabElsRef.current.set(tab.doc_id, node);
                    else tabElsRef.current.delete(tab.doc_id);
                  }}
                  data-testid={`open-tab-${tab.doc_id}`}
                  data-active={isActive ? 'true' : 'false'}
                  data-pinned={isPinned ? 'true' : undefined}
                  data-wake-error={hasWakeError ? 'true' : undefined}
                  data-dragging={isDragging ? 'true' : undefined}
                  onPointerDown={(e) => handleTabPointerDown(e, ref)}
                  onClick={(e) => {
                    if (e.target === e.currentTarget) {
                      onSelectTab(tab.doc_id);
                    }
                  }}
                  onContextMenu={(e) => onOpenContextMenu(e, tab.uri, tab.doc_id)}
                  onMouseDown={(e) => {
                    if (e.button === 1 && !isPinned) {
                      e.preventDefault();
                      onCloseTab(tab.doc_id);
                    }
                  }}
                  className={`group ov-tab ${isActive ? 'ov-tab-active' : ''} ${
                    isDragging ? 'ov-tab-dragging' : ''
                  }`}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    tabIndex={
                      isActive ||
                      (activeDocId === null && activeDirectoryViewId === null && barIndex === 0)
                        ? 0
                        : -1
                    }
                    onClick={() => onSelectTab(tab.doc_id)}
                    title={tooltip}
                    className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 ps-2.5 pe-1.5 text-start"
                  >
                    <span
                      className={`inline-flex shrink-0 transition-opacity ${
                        isActive ? 'opacity-100' : 'opacity-70 group-hover:opacity-100'
                      }`}
                    >
                      <FileTypeBadgeIcon
                        ext={tab.metadata.mime_or_ext}
                        viewerKind={tab.viewer_kind}
                        size={13}
                      />
                    </span>
                    <span className="truncate">{tab.metadata.title}</span>
                    {duplicateBadge !== null && (
                      <span
                        data-testid={`open-tab-duplicate-badge-${tab.doc_id}`}
                        aria-label={t('app_shell.duplicate_instance', { index: duplicateBadge })}
                        className="shrink-0 rounded bg-[var(--ov-accent-soft)] px-1 font-mono text-[10px] font-semibold text-[var(--ov-accent)]"
                      >
                        {`#${duplicateBadge}`}
                      </span>
                    )}
                    {hasWakeError && (
                      <span aria-hidden="true" className="shrink-0 font-semibold text-[var(--ov-danger)]">
                        !
                      </span>
                    )}
                  </button>
                  {isPinned ? (
                    <span
                      data-testid={`open-tab-pin-${tab.doc_id}`}
                      aria-label={t('app_shell.pinned_tab_badge')}
                      title={t('app_shell.pinned_tab_badge')}
                      className="me-1.5 inline-flex shrink-0 items-center justify-center p-1 text-[var(--ov-accent)]"
                    >
                      <IconPin size={10} />
                    </span>
                  ) : (
                    <button
                      type="button"
                      data-tab-no-drag="true"
                      aria-label={t('toolbar.close_tab')}
                      onClick={(e) => {
                        e.stopPropagation();
                        onCloseTab(tab.doc_id);
                      }}
                      className={`me-1.5 shrink-0 cursor-pointer rounded p-1 transition-opacity hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] focus-visible:opacity-100 group-focus-within:opacity-100 ${
                        isActive ? 'opacity-80' : 'opacity-0 group-hover:opacity-75'
                      }`}
                    >
                      <IconClose size={10} />
                    </button>
                  )}
                </div>
              );
            }

            const dirTab = directoryTabById.get(ref.viewId);
            if (!dirTab) return null;
            const isActive = dirTab.viewId === activeDirectoryViewId;
            const label =
              directoryTabLabel(dirTab.uri, directoryTabs.map((d) => d.uri), t('explorer.location_this_pc')) ||
              t('explorer.directory');
            return (
              <div
                key={`dir-${dirTab.viewId}`}
                ref={(node) => {
                  if (node) dirElsRef.current.set(dirTab.viewId, node);
                  else dirElsRef.current.delete(dirTab.viewId);
                }}
                data-testid={`directory-tab-${dirTab.viewId}`}
                data-active={isActive ? 'true' : 'false'}
                data-pinned={dirTab.pinned ? 'true' : undefined}
                data-locked={dirTab.lockedRootUri ? 'true' : undefined}
                data-dragging={isDragging ? 'true' : undefined}
                onPointerDown={(e) => handleTabPointerDown(e, ref)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onCloseTabMenu();
                  dirMenuTriggerRef.current = e.currentTarget.querySelector<HTMLElement>('[role="tab"]');
                  setDirMenu({ viewId: dirTab.viewId, x: e.clientX, y: e.clientY });
                }}
                onMouseDown={(e) => {
                  if (e.button === 1 && !dirTab.pinned) {
                    e.preventDefault();
                    onCloseDirectoryTab?.(dirTab.viewId);
                  }
                }}
                className={`group ov-tab relative ${isActive ? 'ov-tab-active' : ''} ${
                  isDragging ? 'ov-tab-dragging' : ''
                }`}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  tabIndex={
                    isActive ||
                    (activeDocId === null && activeDirectoryViewId === null && barIndex === 0)
                      ? 0
                      : -1
                  }
                  onClick={() => onSelectDirectoryTab?.(dirTab.viewId)}
                  title={label}
                  className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 ps-2.5 pe-1.5 text-start"
                >
                  <IconFolderOpen size={13} className="shrink-0" />
                  <span className="min-w-0 truncate">{label}</span>
                  {dirTab.lockedRootUri && (
                    <span aria-label={t('explorer.locked')} className="shrink-0 text-[10px]">
                      🔒
                    </span>
                  )}
                </button>
                {dirTab.pinned ? (
                  <span
                    data-testid={`directory-tab-pin-${dirTab.viewId}`}
                    aria-label={t('explorer.pinned')}
                    title={t('explorer.pinned')}
                    className="me-1.5 inline-flex shrink-0 items-center justify-center p-1 text-[var(--ov-accent)]"
                  >
                    <IconPin size={10} />
                  </span>
                ) : (
                  <button
                    type="button"
                    data-tab-no-drag="true"
                    aria-label={t('explorer.close_tab')}
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseDirectoryTab?.(dirTab.viewId);
                    }}
                    className={`me-1.5 shrink-0 cursor-pointer rounded p-1 transition-opacity hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] focus-visible:opacity-100 group-focus-within:opacity-100 ${
                      isActive ? 'opacity-80' : 'opacity-0 group-hover:opacity-75'
                    }`}
                  >
                    <IconClose size={10} />
                  </button>
                )}
              </div>
            );
          })}
        </div>

        {dragUi?.dropTarget && (
          <div
            aria-hidden="true"
            data-testid="tab-drop-indicator"
            data-insert-slot={dragUi.dropTarget.insertSlot}
            className="ov-tab-drop-indicator pointer-events-none"
            style={{ insetInlineStart: `${dragUi.dropTarget.indicatorOffsetPx}px` }}
          />
        )}

        {overflow.canRight && (
          <div
            aria-hidden="true"
            className="ov-tab-fade-end pointer-events-none absolute inset-y-[1px] end-0 z-10 w-3"
          />
        )}

        {/* Top-edge 2px hover scroll position indicator (zero collision with active tab or document edge) */}
        {hasOverflow && (
          <div
            aria-hidden="true"
            data-testid="tab-scroll-indicator"
            className="pointer-events-none absolute inset-x-0 top-0 z-20 h-[2px] opacity-0 transition-opacity duration-150 group-hover/tabbar:opacity-100"
          >
            <div
              className="h-full rounded-full bg-[var(--ov-muted)]/45"
              style={{
                width: `${overflow.thumbWidthPct}%`,
                marginInlineStart: `${overflow.thumbStartPct}%`,
              }}
            />
          </div>
        )}
      </div>

      {overflow.canRight && (
        <button
          type="button"
          data-testid="tab-scroll-right-btn"
          aria-label={t('app_shell.tabs_scroll_right')}
          title={t('app_shell.tabs_scroll_right')}
          onClick={() => scrollStripBy(1)}
          className="ov-btn-ghost my-auto h-6 w-6 shrink-0 justify-center px-0 text-sm leading-none"
        >
          ›
        </button>
      )}

      {tabs.length + directoryTabs.length > 1 && (
        <div ref={tabMenuWrapRef} className="relative my-auto shrink-0">
          <button
            type="button"
            data-testid="tab-list-menu-btn"
            aria-label={t('app_shell.tabs_all_open', { count: tabs.length + directoryTabs.length })}
            title={t('app_shell.tabs_all_open', { count: tabs.length + directoryTabs.length })}
            aria-expanded={tabMenuOpen}
            aria-haspopup="dialog"
            onClick={onToggleTabMenu}
            className={`ov-btn-ghost h-6 gap-1 px-1.5 font-mono text-[11px] ${
              tabMenuOpen || hasOverflow ? 'text-[var(--ov-fg)]' : ''
            }`}
          >
            <span className="ov-num">{tabs.length + directoryTabs.length}</span>
            <span className="text-[10px] opacity-75">▾</span>
          </button>

          {tabMenuOpen && (
            <div
              role="dialog"
              aria-label={t('app_shell.tabs_all_open', { count: tabs.length + directoryTabs.length })}
              data-testid="tab-overflow-popover"
              className="ov-popover absolute end-0 top-full z-40 mt-1 flex w-72 flex-col rounded-lg p-1.5 text-xs"
            >
              <div className="flex items-center justify-between px-2 pb-1 text-[11px] font-semibold text-[var(--ov-muted)]">
                <span>{t('app_shell.tabs_all_open', { count: tabs.length + directoryTabs.length })}</span>
              </div>

              {tabs.length + directoryTabs.length >= 5 && (
                <div className="px-1 pb-1.5">
                  <input
                    ref={filterInputRef}
                    type="text"
                    data-testid="tab-list-filter-input"
                    value={filterText}
                    onChange={(e) => setFilterText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && filteredTabs.length > 0) {
                        e.preventDefault();
                        onSelectTab(filteredTabs[0].tab.doc_id);
                        onCloseTabMenu();
                      } else if (e.key === 'Escape') {
                        onCloseTabMenu();
                      }
                    }}
                    placeholder={t('app_shell.tabs_filter_placeholder')}
                    className="ov-input h-6 w-full text-[11px]"
                  />
                </div>
              )}

              <div className="flex max-h-72 flex-col gap-0.5 overflow-y-auto">
                {directoryTabs
                  .filter((dirTab) =>
                    directoryTabLabel(dirTab.uri, directoryTabs.map((d) => d.uri), t('explorer.location_this_pc'))
                      .toLowerCase()
                      .includes(filterText.toLowerCase()),
                  )
                  .map((dirTab) => (
                    <div
                      key={dirTab.viewId}
                      data-testid={`tab-list-directory-${dirTab.viewId}`}
                      className="group flex items-center rounded transition-colors hover:bg-[var(--ov-popover-hover)]"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          onSelectDirectoryTab?.(dirTab.viewId);
                          onCloseTabMenu();
                        }}
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2 py-1 text-start"
                      >
                        <IconFolderOpen size={13} className="shrink-0" />
                        <span className="min-w-0 flex-1 truncate text-xs">
                          {directoryTabLabel(dirTab.uri, directoryTabs.map((d) => d.uri), t('explorer.location_this_pc')) ||
                            t('explorer.directory')}
                        </span>
                        {dirTab.viewId === activeDirectoryViewId && (
                          <span className="shrink-0 text-[11px] font-semibold opacity-80">✓</span>
                        )}
                      </button>
                      {!dirTab.pinned && (
                        <button
                          type="button"
                          aria-label={t('explorer.close_tab')}
                          onClick={(e) => {
                            e.stopPropagation();
                            onCloseDirectoryTab?.(dirTab.viewId);
                          }}
                          className="me-1.5 shrink-0 cursor-pointer rounded p-1 text-[var(--ov-muted)] opacity-0 transition-opacity hover:bg-[var(--ov-surface-hover)] focus-visible:opacity-100 group-hover:opacity-100"
                        >
                          <IconClose size={10} />
                        </button>
                      )}
                    </div>
                  ))}
                {filteredTabs.length === 0 ? (
                  <div className="px-2 py-3 text-center text-[11px] text-[var(--ov-muted)]">
                    {t('app_shell.tabs_no_match')}
                  </div>
                ) : (
                  filteredTabs.map(({ tab, loc }) => {
                    const isActive = tab.doc_id === activeDocId;
                    const isPinned = pinnedDocIds.includes(tab.doc_id);
                    const duplicateBadge = duplicateInstanceIndex(tabs, tab.doc_id);
                    return (
                      <div
                        key={tab.doc_id}
                        data-testid={`tab-list-item-${tab.doc_id}`}
                        className={`group flex items-center rounded transition-colors ${
                          isActive
                            ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]'
                            : 'hover:bg-[var(--ov-popover-hover)] text-[var(--ov-popover-fg)]'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            onSelectTab(tab.doc_id);
                            onCloseTabMenu();
                          }}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2 py-1 text-start"
                        >
                          <FileTypeBadgeIcon
                            ext={tab.metadata.mime_or_ext}
                            viewerKind={tab.viewer_kind}
                            size={13}
                          />
                          <span className="flex min-w-0 flex-1 flex-col">
                            <span
                              className={`truncate text-xs ${isActive ? 'font-semibold' : ''}`}
                            >
                              {tab.metadata.title}
                            </span>
                            {showFilePaths && loc.directory && (
                              <span className="truncate font-mono text-[10px] text-[var(--ov-muted)]">
                                {loc.directory}
                              </span>
                            )}
                          </span>
                          {duplicateBadge !== null && (
                            <span
                              data-testid={`tab-list-duplicate-badge-${tab.doc_id}`}
                              aria-label={t('app_shell.duplicate_instance', {
                                index: duplicateBadge,
                              })}
                              className="shrink-0 rounded bg-[var(--ov-accent-soft)] px-1 font-mono text-[10px] font-semibold text-[var(--ov-accent)]"
                            >
                              {`#${duplicateBadge}`}
                            </span>
                          )}
                          {isPinned && (
                            <IconPin size={10} className="shrink-0 text-[var(--ov-accent)]" />
                          )}
                          {isActive && (
                            <span className="shrink-0 text-[11px] font-semibold opacity-80">✓</span>
                          )}
                        </button>
                        {!isPinned && (
                          <button
                            type="button"
                            data-testid={`tab-list-close-${tab.doc_id}`}
                            aria-label={t('toolbar.close_tab')}
                            onClick={(e) => {
                              e.stopPropagation();
                              onCloseTab(tab.doc_id);
                            }}
                            className="me-1.5 shrink-0 cursor-pointer rounded p-1 text-[var(--ov-muted)] opacity-0 transition-opacity hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100"
                          >
                            <IconClose size={10} />
                          </button>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              <div className="my-1 border-t border-[var(--ov-border-subtle)]" />

              <button
                type="button"
                onClick={onCloseOtherTabs}
                className="ov-menu-item"
              >
                {t('app_shell.close_other_tabs')}
              </button>
              <button
                type="button"
                onClick={onCloseAllTabs}
                className="ov-menu-item ov-menu-item-danger"
              >
                {t('app_shell.close_all_tabs')}
              </button>
            </div>
          )}
        </div>
      )}
      {menuTab && dirMenu && (
        <DirectoryTabMenu
          key={dirMenu.viewId}
          tab={menuTab}
          x={dirMenu.x}
          y={dirMenu.y}
          returnFocusRef={dirMenuTriggerRef}
          onClose={() => setDirMenu(null)}
          onTogglePin={onTogglePinDirectoryTab}
          onToggleLock={onToggleLockDirectoryTab}
          onCloseTab={onCloseDirectoryTab}
          onCloseToRight={canClose(barOrder.slice(menuIndex + 1)) ? onCloseViewsToRight : undefined}
          onCloseOthers={canClose(barOrder.filter((_, i) => i !== menuIndex)) ? onCloseOtherViews : undefined}
        />
      )}
    </div>
  );
}
