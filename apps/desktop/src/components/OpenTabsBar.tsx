import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import { FileTypeBadgeIcon, IconChevronLeft, IconChevronRight, IconClose, IconFolderOpen, IconPin, IconSearch } from './Icons';
import { displayViewOrder, normalizedViewOrder, tabViewKey, type DirectoryTab, type ViewRef } from '../store/appStore';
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
import { planPinnedTabs } from '../utils/tabLayout';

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
  canStart: boolean;
  canEnd: boolean;
  thumbWidthPct: number;
  thumbStartPct: number;
}

function TabScrollButton({ direction, disabled, onStep }: {
  direction: 'left' | 'right';
  disabled: boolean;
  onStep: (direction: 'left' | 'right', repeating: boolean) => void;
}) {
  const { t } = useTranslation('common');
  const label = t(direction === 'left' ? 'app_shell.tabs_scroll_left' : 'app_shell.tabs_scroll_right');
  const Icon = direction === 'left' ? IconChevronLeft : IconChevronRight;
  const timer = useRef<number | null>(null);
  const repeated = useRef(false);
  const stop = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    window.removeEventListener('blur', stop);
  }, []);

  // Reaching the edge can disable the button before pointerup is delivered.
  useLayoutEffect(() => stop, [disabled, stop]);

  const start = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (disabled || e.button !== 0 || e.isPrimary === false) return;
    stop();
    repeated.current = false;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    window.addEventListener('blur', stop);
    const repeat = () => {
      repeated.current = true;
      onStep(direction, true);
      timer.current = window.setTimeout(repeat, 80);
    };
    timer.current = window.setTimeout(repeat, 350);
  };

  return (
    <button type="button" data-testid={`tab-scroll-${direction}-btn`} disabled={disabled}
      aria-label={label} title={label} className="ov-btn-ghost ov-tab-scroll-btn my-auto shrink-0"
      onMouseDown={e => e.preventDefault()}
      onPointerDown={start} onPointerUp={stop} onPointerCancel={stop} onLostPointerCapture={stop}
      onClick={e => {
        // A hold also produces a click on release. Keyboard activation has detail 0.
        if (!repeated.current || e.detail === 0) onStep(direction, false);
      }}>
      <Icon size={16} />
    </button>
  );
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
  const logicalOrder = normalizedViewOrder({ tabs, directoryTabs, viewOrder });
  const barOrder = displayViewOrder({ tabs, directoryTabs, viewOrder, pinnedDocIds });
  const directoryTabById = useMemo(
    () => new Map(directoryTabs.map((d) => [d.viewId, d])),
    [directoryTabs],
  );
  const { t } = useTranslation('common');
  const stripRef = useRef<HTMLDivElement | null>(null);
  const regularZoneRef = useRef<HTMLDivElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const navRef = useRef<HTMLDivElement | null>(null);
  const pinnedStripRef = useRef<HTMLDivElement | null>(null);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  const pinnedButtonRef = useRef<HTMLButtonElement | null>(null);
  const containerWidth = useRef(0);
  const [barWidth, setBarWidth] = useState(0);
  const [menuScope, setMenuScope] = useState<'all' | 'pinned'>('all');
  const [menuIndexSelected, setMenuIndexSelected] = useState(0);
  const pinnedDocSet = new Set(pinnedDocIds);
  const isPinnedView = (ref: ViewRef) => ref.kind === 'document'
    ? pinnedDocSet.has(ref.docId) : Boolean(directoryTabById.get(ref.viewId)?.pinned);
  const activeRef: ViewRef | null = activeDocId !== null ? { kind: 'document', docId: activeDocId }
    : activeDirectoryViewId ? { kind: 'directory', viewId: activeDirectoryViewId } : null;
  const activeKey = activeRef ? tabViewKey(activeRef) : null;
  const pinnedPlan = planPinnedTabs(barOrder.filter(isPinnedView), barWidth, activeRef);
  const normalViews = barOrder.filter(ref => !isPinnedView(ref));
  const renderedViews = [...pinnedPlan.visible, ...normalViews];
  const renderIndexes = new Map(renderedViews.map((ref, i) => [tabViewKey(ref), i]));
  const hasRenderedActive = activeKey !== null && renderIndexes.has(activeKey);
  const dragOrderRef = useRef({ logicalOrder, normalViews, pinnedViews: pinnedPlan.visible });
  dragOrderRef.current = { logicalOrder, normalViews, pinnedViews: pinnedPlan.visible };
  const tabElsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const dirElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const menuListRef = useRef<HTMLDivElement | null>(null);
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
    canStart: false,
    canEnd: false,
    thumbWidthPct: 100,
    thumbStartPct: 0,
  });
  const hasOverflow = overflow.canStart || overflow.canEnd;
  const rtl = document.documentElement.dir === 'rtl';

  const recomputeOverflow = useCallback(() => {
    const el = stripRef.current;
    if (!el) return;
    const { scrollLeft, scrollWidth, clientWidth } = el;
    // The zone includes both arrows, so they cannot keep themselves visible when tabs fit.
    const availableWidth = regularZoneRef.current?.clientWidth || clientWidth;
    const hasH = scrollWidth > availableWidth + 1;
    const logicalScroll = Math.abs(scrollLeft);
    const canStart = hasH && logicalScroll > 1;
    const canEnd = hasH && logicalScroll + clientWidth < scrollWidth - 1;
    const thumbWidthPct = hasH ? Math.max(10, Math.min(100, (clientWidth / scrollWidth) * 100)) : 100;
    const maxScroll = Math.max(1, scrollWidth - clientWidth);
    const thumbStartPct = hasH ? (logicalScroll / maxScroll) * (100 - thumbWidthPct) : 0;
    setOverflow((prev) => {
      if (
        prev.canStart === canStart &&
        prev.canEnd === canEnd &&
        Math.abs(prev.thumbWidthPct - thumbWidthPct) < 0.5 &&
        Math.abs(prev.thumbStartPct - thumbStartPct) < 0.5
      ) {
        return prev;
      }
      return { canStart, canEnd, thumbWidthPct, thumbStartPct };
    });
  }, []);

  useLayoutEffect(() => {
    const bar = barRef.current;
    const strip = stripRef.current;
    const measure = () => {
      const width = bar?.clientWidth ?? 0;
      if (width > 0 && containerWidth.current !== width) {
        containerWidth.current = width;
        setBarWidth(width);
      }
      recomputeOverflow();
    };
    measure();
    if (!bar || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(bar);
    if (strip) ro.observe(strip);
    return () => ro.disconnect();
  }, [tabs.length, directoryTabs.length, normalViews.length, hasOverflow, recomputeOverflow]);

  const scrollTabs = (direction: 'left' | 'right', repeating: boolean) => {
    const strip = stripRef.current;
    if (!strip) return;
    const { clientWidth, scrollWidth, scrollLeft } = strip;
    // Leave some overlap between pages; use smaller steps for continuous browsing.
    const step = repeating ? Math.min(56, clientWidth / 3) : Math.round(clientWidth * 0.8);
    const limit = scrollWidth - clientWidth;
    const next = scrollLeft + (direction === 'left' ? -step : step);
    strip.scrollLeft = rtl ? Math.max(-limit, Math.min(0, next)) : Math.min(limit, Math.max(0, next));
    recomputeOverflow();
  };

  // Convert vertical mouse wheel over tab strip into smooth horizontal scrolling
  useEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth + 1) return;
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && e.deltaY !== 0) {
        e.preventDefault();
        const rtl = window.getComputedStyle(el).direction === 'rtl';
        const pixels = e.deltaY * (e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? el.clientWidth : 1);
        el.scrollLeft += rtl ? -pixels : pixels;
        recomputeOverflow();
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [recomputeOverflow]);

  const activeIsPinned = activeRef ? isPinnedView(activeRef) : false;
  const alignActiveTabInStrip = useCallback(() => {
    const el = stripRef.current;
    const target = activeDocId !== null
      ? tabElsRef.current.get(activeDocId)
      : activeDirectoryViewId !== null ? dirElsRef.current.get(activeDirectoryViewId) : undefined;
    if (!el || !target || !el.contains(target)) return;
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

  // Selecting a pinned view absolutely must not scroll the regular strip.
  useLayoutEffect(() => {
    if (activeIsPinned || !activeKey) return;
    alignActiveTabInStrip();
    const rafId = window.requestAnimationFrame(alignActiveTabInStrip);
    return () => window.cancelAnimationFrame(rafId);
  }, [activeKey, activeIsPinned, tabs.length, directoryTabs.length, barWidth,
    pinnedPlan.visible.length, pinnedPlan.width, hasOverflow, alignActiveTabInStrip]);

  useEffect(() => {
    if (!tabMenuOpen) {
      setFilterText('');
      setMenuIndexSelected(0);
      return;
    }
    const timer = window.setTimeout(() => filterInputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [tabMenuOpen, menuScope]);

  const selectView = (ref: ViewRef) => {
    if (ref.kind === 'document') onSelectTab(ref.docId);
    else onSelectDirectoryTab?.(ref.viewId);
  };

  const toggleMenu = (scope: 'all' | 'pinned') => {
    setMenuScope(scope);
    setFilterText('');
    setMenuIndexSelected(0);
    if (!tabMenuOpen || scope === menuScope) onToggleTabMenu();
  };
  const dismissPicker = () => {
    onCloseTabMenu();
    (menuScope === 'pinned' ? pinnedButtonRef.current : menuButtonRef.current)?.focus({ preventScroll: true });
  };

  useEffect(() => {
    if (!tabMenuOpen) return;
    return registerDismissible(DISMISS_PRIORITY.CONTEXT_MENU, () => {
      dismissPicker();
      return true;
    });
  }, [tabMenuOpen, menuScope, onCloseTabMenu]);

  const handleTabListKeyDown = (e: ReactKeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End', 'Delete'].includes(e.key)) return;
    const strip = navRef.current;
    if (!strip || renderedViews.length === 0) return;
    const tabButtons = Array.from(strip.querySelectorAll<HTMLElement>('[role="tab"]'));
    const activeEl = document.activeElement as HTMLElement | null;
    const idx = activeEl ? tabButtons.indexOf(activeEl) : -1;
    if (idx < 0 || idx >= renderedViews.length) return;
    e.preventDefault();
    if (e.key === 'Delete') {
      const ref = renderedViews[idx];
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
    let nextIdx = idx;
    if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = renderedViews.length - 1;
    else if (e.key === 'ArrowRight') nextIdx = (idx + (rtl ? -1 : 1) + renderedViews.length) % renderedViews.length;
    else nextIdx = (idx + (rtl ? 1 : -1) + renderedViews.length) % renderedViews.length;
    const nextRef = renderedViews[nextIdx];
    if (nextRef.kind === 'document') {
      onSelectTab(nextRef.docId);
    } else {
      onSelectDirectoryTab?.(nextRef.viewId);
    }
    tabButtons[nextIdx]?.focus({ preventScroll: true });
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

  const directoryLabel = (tab: DirectoryTab) => directoryTabLabel(
    tab.uri, showFilePaths ? directoryTabs.map(d => d.uri) : [tab.uri], t('explorer.location_this_pc'),
  ) || t('explorer.directory');
  const filteredViews = barOrder.filter(ref => {
    if (menuScope === 'pinned' && !isPinnedView(ref)) return false;
    const q = filterText.trim().toLowerCase();
    if (!q) return true;
    if (ref.kind === 'document') {
      const entry = docMetaById.get(ref.docId);
      return Boolean(entry && (entry.tab.metadata.title.toLowerCase().includes(q) ||
        (showFilePaths && entry.loc.directory.toLowerCase().includes(q))));
    }
    const tab = directoryTabById.get(ref.viewId);
    return Boolean(tab && (directoryLabel(tab).toLowerCase().includes(q) ||
      (showFilePaths && formatResourceUriLocation(tab.uri).directory.toLowerCase().includes(q))));
  });
  const selectedMenuIndex = Math.min(menuIndexSelected, Math.max(0, filteredViews.length - 1));
  const selectedMenuKey = filteredViews[selectedMenuIndex] && tabViewKey(filteredViews[selectedMenuIndex]);
  useEffect(() => {
    if (!tabMenuOpen || !selectedMenuKey) return;
    const row = document.getElementById(`tab-picker-${selectedMenuKey}`);
    const list = menuListRef.current;
    if (!row || !list) return;
    const item = row.getBoundingClientRect(), frame = list.getBoundingClientRect();
    if (item.top < frame.top) list.scrollTop += item.top - frame.top;
    else if (item.bottom > frame.bottom) list.scrollTop += item.bottom - frame.bottom;
  }, [selectedMenuKey, tabMenuOpen]);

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

  /** Reorder only within a pin partition; the underlying view identities and
   * document-only order remain authoritative for the existing store actions. */
  const computeDropTargetAt = useCallback((view: ViewRef, clientX: number): TabDropTarget | null => {
    const { logicalOrder, pinnedViews, normalViews } = dragOrderRef.current;
    const pinned = pinnedViews.some(ref => sameView(ref, view));
    const strip = pinned ? pinnedStripRef.current : stripRef.current;
    if (!strip) return null;
    const group = pinned ? pinnedViews : normalViews;
    const views = view.kind === 'document' ? group.filter(ref => ref.kind === 'document') : group;
    const fromIndex = views.findIndex(ref => sameView(ref, view));
    if (fromIndex < 0) return null;
    const rects: TabRect[] = [];
    for (const ref of views) {
      const el = ref.kind === 'document' ? tabElsRef.current.get(ref.docId) : dirElsRef.current.get(ref.viewId);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      rects.push({ left: r.left, right: r.right });
    }
    const stripRect = strip.getBoundingClientRect();
    const target = computeTabDropTarget({
      rects, fromIndex, clientX, stripLeft: stripRect.left, stripRight: stripRect.right,
      isRtl: window.getComputedStyle(strip).direction === 'rtl',
    });
    if (!target) return null;
    const targetRef = views[target.targetIndex];
    const targetIndex = view.kind === 'document'
      ? tabsRef.current.findIndex(tab => targetRef.kind === 'document' && tab.doc_id === targetRef.docId)
      : logicalOrder.findIndex(ref => sameView(ref, targetRef));
    return targetIndex < 0 ? null : { ...target, targetIndex };
  }, []);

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
      if (!session || !session.active || dragOrderRef.current.pinnedViews.some(ref => sameView(ref, session.view)) || !strip || strip.scrollWidth <= strip.clientWidth + 1) {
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
        if (strip && !dragOrderRef.current.pinnedViews.some(ref => sameView(ref, session.view)) && strip.scrollWidth > strip.clientWidth + 1) {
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

  const renderTab = (ref: ViewRef) => {
    const barIndex = renderIndexes.get(tabViewKey(ref)) ?? -1;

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
          style={isPinnedView(ref) ? { inlineSize: pinnedPlan.width } : undefined}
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
              (!hasRenderedActive && barIndex === 0)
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
    const label = directoryLabel(dirTab);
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
        style={isPinnedView(ref) ? { inlineSize: pinnedPlan.width } : undefined}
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
            (!hasRenderedActive && barIndex === 0)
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
  };

  const draggingPinned = dragUi && pinnedPlan.visible.some(ref => sameView(ref, dragUi.dragging));
  const dropIndicator = dragUi?.dropTarget && (
    <div aria-hidden="true" data-testid="tab-drop-indicator"
      data-insert-slot={dragUi.dropTarget.insertSlot}
      className="ov-tab-drop-indicator pointer-events-none"
      style={{ insetInlineStart: `${dragUi.dropTarget.indicatorOffsetPx}px` }} />
  );
  const captureTabClick = (event: ReactMouseEvent) => {
    if (suppressClickRef.current) {
      event.preventDefault();
      event.stopPropagation();
      clearSuppressClick();
    }
  };

  return (
    <div
      ref={barRef}
      data-testid="open-tabs-container"
      className="group/tabbar ov-tabbar"
    >
      <div ref={navRef} role="tablist"
        aria-label={t('app_shell.tabs_all_open', { count: tabs.length + directoryTabs.length })}
        onKeyDown={handleTabListKeyDown}
        className="flex h-full min-w-0 flex-1 items-stretch gap-0.5">

      {(pinnedPlan.visible.length > 0 || pinnedPlan.hidden.length > 0) && (
        <div className="ov-pinned-tab-zone">
          <div ref={pinnedStripRef} data-testid="pinned-tab-zone"
            className="ov-pinned-tab-strip relative flex h-full min-w-0 items-end pt-[4px]"
            onClickCapture={captureTabClick}>
            {pinnedPlan.visible.map(renderTab)}
            {draggingPinned && dropIndicator}
          </div>
          {pinnedPlan.hidden.length > 0 && (
            <button ref={pinnedButtonRef} type="button" data-testid="pinned-tab-overflow-btn"
              aria-label={t('app_shell.tabs_pinned_more', { count: pinnedPlan.hidden.length })}
              title={t('app_shell.tabs_pinned_more', { count: pinnedPlan.hidden.length })}
              aria-haspopup="dialog" aria-expanded={tabMenuOpen && menuScope === 'pinned'}
              onMouseDown={e => e.stopPropagation()}
              onClick={() => toggleMenu('pinned')}
              className={`ov-btn-ghost my-auto h-6 shrink-0 px-1 ${pinnedPlan.hidden.some(ref => tabViewKey(ref) === activeKey) ? 'text-[var(--ov-accent)]' : ''}`}>
              <IconPin size={11} /><span className="ov-num">+{pinnedPlan.hidden.length}</span>
            </button>
          )}
        </div>
      )}

      <div ref={regularZoneRef} className="flex h-full min-w-0 flex-1">
        {hasOverflow && (
          <TabScrollButton direction={rtl ? 'right' : 'left'} disabled={!overflow.canStart} onStep={scrollTabs} />
        )}
        <div className="relative flex h-full min-w-0 flex-1 items-end overflow-hidden pt-[4px]">
          {overflow.canStart && (
            <div
              aria-hidden="true"
              className="ov-tab-fade-start pointer-events-none absolute inset-y-[1px] start-0 z-10 w-3"
            />
          )}

          <div
            ref={stripRef}
            data-testid="tab-bar"
            onScroll={recomputeOverflow}
            onClickCapture={captureTabClick}
            className={`ov-tab-strip flex h-full min-w-0 flex-1 items-end overflow-x-auto ${
              dragUi ? 'ov-tab-strip-dragging' : ''
            }`}
          >
            {normalViews.map(renderTab)}
          </div>

          {!draggingPinned && dropIndicator}

          {overflow.canEnd && (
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
        {hasOverflow && (
          <TabScrollButton direction={rtl ? 'left' : 'right'} disabled={!overflow.canEnd} onStep={scrollTabs} />
        )}
      </div>

      </div>

      {tabs.length + directoryTabs.length > 0 && (
        <div ref={tabMenuWrapRef} className="relative my-auto shrink-0">
          <button
            type="button"
            data-testid="tab-list-menu-btn"
            aria-label={t('app_shell.tabs_all_open', { count: tabs.length + directoryTabs.length })}
            title={t('app_shell.tabs_all_open', { count: tabs.length + directoryTabs.length })}
            aria-expanded={tabMenuOpen && menuScope === 'all'}
            aria-haspopup="dialog"
            data-overflow={hasOverflow ? 'true' : undefined}
            ref={menuButtonRef}
            onClick={() => toggleMenu('all')}
            className={`ov-btn-ghost h-6 gap-1 px-1.5 font-mono text-[11px] ${
              hasOverflow ? 'text-[var(--ov-accent)]' : tabMenuOpen ? 'text-[var(--ov-fg)]' : ''
            }`}
          >
            <IconSearch size={12} className="shrink-0" />
            <span className="ov-num">{tabs.length + directoryTabs.length}</span>
            {hasOverflow && <span className="sr-only">{t('app_shell.tabs_overflow')}</span>}
            <span className="text-[10px] opacity-75">▾</span>
          </button>

          {tabMenuOpen && (
            <div
              role="dialog"
              aria-label={t(menuScope === 'pinned' ? 'app_shell.tabs_pinned_group' : 'app_shell.tabs_all_open', { count: tabs.length + directoryTabs.length })}
              data-testid="tab-overflow-popover"
              className="ov-popover absolute end-0 top-full z-40 mt-1 flex w-80 max-w-[calc(100vw-1rem)] flex-col rounded-lg p-1.5 text-xs"
            >
              <div className="flex items-center justify-between px-2 pb-1 text-[11px] font-semibold text-[var(--ov-muted)]">
                <span>{t(menuScope === 'pinned' ? 'app_shell.tabs_pinned_group' : 'app_shell.tabs_all_open', { count: tabs.length + directoryTabs.length })}</span>
              </div>

              <div className="px-1 pb-1.5">
                <input ref={filterInputRef} type="text" data-testid="tab-list-filter-input"
                  aria-label={t('app_shell.tabs_filter_placeholder')}
                  value={filterText} onChange={e => { setFilterText(e.target.value); setMenuIndexSelected(0); }}
                  onKeyDown={e => {
                    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                      e.preventDefault();
                      if (filteredViews.length) setMenuIndexSelected(
                        (selectedMenuIndex + (e.key === 'ArrowDown' ? 1 : -1) + filteredViews.length) % filteredViews.length);
                    } else if (e.key === 'Enter' && filteredViews[selectedMenuIndex]) {
                      e.preventDefault(); selectView(filteredViews[selectedMenuIndex]); onCloseTabMenu();
                    } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); dismissPicker(); }
                  }}
                  placeholder={t('app_shell.tabs_filter_placeholder')} className="ov-input h-7 w-full text-xs" />
              </div>

              <div ref={menuListRef} className="flex max-h-72 min-w-0 flex-col gap-0.5 overflow-y-auto">
                {filteredViews.length === 0 && <div className="px-2 py-3 text-center text-[11px] text-[var(--ov-muted)]">{t('app_shell.tabs_no_match')}</div>}
                {filteredViews.map((ref, index) => {
                  const pinned = isPinnedView(ref);
                  const key = tabViewKey(ref);
                  const entry = ref.kind === 'document' ? docMetaById.get(ref.docId) : undefined;
                  const dir = ref.kind === 'directory' ? directoryTabById.get(ref.viewId) : undefined;
                  const title = entry?.tab.metadata.title ?? (dir && directoryLabel(dir)) ?? '';
                  const location = showFilePaths ? (entry?.loc.directory ?? (dir && formatResourceUriLocation(dir.uri).directory)) : null;
                  const duplicateBadge = entry ? duplicateInstanceIndex(tabs, entry.tab.doc_id) : null;
                  const selected = index === selectedMenuIndex;
                  const active = key === activeKey;
                  const firstInGroup = index === 0 || pinned !== isPinnedView(filteredViews[index - 1]);
                  return (
                    <div key={key} className="flex min-w-0 flex-col">
                      {firstInGroup && <div className="px-2 pt-1 text-[11px] font-semibold text-[var(--ov-muted)]">{t(pinned ? 'app_shell.tabs_pinned_group' : 'app_shell.tabs_regular_group')}</div>}
                      <div id={`tab-picker-${key}`} data-testid={ref.kind === 'document' ? `tab-list-item-${ref.docId}` : `tab-list-directory-${ref.viewId}`}
                        data-highlighted={selected ? 'true' : undefined}
                        className={`group flex min-w-0 items-center rounded ${selected ? 'bg-[var(--ov-surface-hover)]' : 'hover:bg-[var(--ov-popover-hover)]'}`}>
                        <button type="button" onClick={() => { selectView(ref); onCloseTabMenu(); }}
                          aria-current={active ? 'true' : undefined} title={location ? `${title}\n${location}` : title}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2 py-1.5 text-start">
                          {entry ? <FileTypeBadgeIcon ext={entry.tab.metadata.mime_or_ext} viewerKind={entry.tab.viewer_kind} size={13} /> : <IconFolderOpen size={13} className="shrink-0" />}
                          <span className="flex min-w-0 flex-1 flex-col">
                            <span className={`truncate text-xs ${active ? 'font-semibold' : ''}`}>{title}</span>
                            {location && <span className="truncate font-mono text-[10px] text-[var(--ov-muted)]">{location}</span>}
                          </span>
                          {duplicateBadge !== null && <span data-testid={`tab-list-duplicate-badge-${entry?.tab.doc_id}`} aria-label={t('app_shell.duplicate_instance', { index: duplicateBadge })} className="shrink-0 rounded bg-[var(--ov-accent-soft)] px-1 font-mono text-[10px]">{`#${duplicateBadge}`}</span>}
                          {pinned && <IconPin size={10} className="shrink-0 text-[var(--ov-accent)]" />}
                          {active && <span className="shrink-0 text-[11px] font-semibold opacity-80">✓</span>}
                        </button>
                        {!pinned && <button type="button" data-testid={ref.kind === 'document' ? `tab-list-close-${ref.docId}` : undefined}
                          aria-label={t(ref.kind === 'document' ? 'toolbar.close_tab' : 'explorer.close_tab')}
                          onClick={e => { e.stopPropagation(); if (ref.kind === 'document') onCloseTab(ref.docId); else onCloseDirectoryTab?.(ref.viewId); }}
                          className="me-1.5 shrink-0 cursor-pointer rounded p-1 text-[var(--ov-muted)] opacity-0 hover:bg-[var(--ov-surface-hover)] focus-visible:opacity-100 group-hover:opacity-100"><IconClose size={10} /></button>}
                      </div>
                    </div>
                  );
                })}
                <span className="sr-only" aria-live="polite">
                  {selectedMenuKey && (() => {
                    const ref = filteredViews[selectedMenuIndex];
                    return ref.kind === 'document' ? docMetaById.get(ref.docId)?.tab.metadata.title : directoryLabel(directoryTabById.get(ref.viewId)!);
                  })()}
                </span>
              </div>

              {menuScope === 'all' && <>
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
              </>}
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
