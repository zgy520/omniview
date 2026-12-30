import {
  memo,
  useCallback,
  useEffect,
  useId,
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
import { FileTypeBadgeIcon, IconCheck, IconChevronDown, IconChevronLeft, IconChevronRight, IconClose, IconFolderOpen, IconLock, IconPin, IconSearch, IconSplitPane } from './Icons';
import { displayViewOrder, normalizedViewOrder, tabViewKey, type DirectoryTab, type ViewRef } from '../store/appStore';
import { DirectoryTabMenu } from './DirectoryTabMenu';
import { directoryDisplayName, directoryTabLabel } from '../utils/directoryUri';
import type { DocOpenResponse } from '../types/engine';
import { formatResourceUriLocation } from '../utils/resourceUri';
import { useTabStripScroll } from '../hooks/useTabStripScroll';
import { useModalFocusTrap } from '../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../utils/shortcut';
import {
  computeEdgeScrollDelta,
  computeTabDropTarget,
  TAB_DRAG_THRESHOLD_PX,
  type TabDropTarget,
  type TabRect,
} from '../utils/tabReorder';
import { pickerPath, planPinnedTabs, tabDirectoryHints, tabMatchScore, tabNameParts, type TabDirectoryHint } from '../utils/tabLayout';

interface OpenTabsBarProps {
  tabs: DocOpenResponse[];
  activeDocId: number | null;
  tabMenuOpen: boolean;
  splitActive?: boolean;
  onToggleSplit?: () => void;
  recentViews?: readonly ViewRef[];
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
  /** Doc ids with unsaved edits (rendered with a subtle dirty dot). */
  dirtyDocIds?: ReadonlySet<number>;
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

function TabScrollButton({ direction, disabled, onStep, onRelease }: {
  direction: 'left' | 'right';
  disabled: boolean;
  onStep: (direction: 'left' | 'right', repeating: boolean) => void;
  onRelease: () => void;
}) {
  const { t } = useTranslation('common');
  const label = t(direction === 'left' ? 'app_shell.tabs_scroll_left' : 'app_shell.tabs_scroll_right');
  const Icon = direction === 'left' ? IconChevronLeft : IconChevronRight;
  const timer = useRef<number | null>(null);
  const repeated = useRef(false);
  const stop = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    if (repeated.current) onRelease();
    window.removeEventListener('blur', stop);
  }, [onRelease]);

  // Reaching the edge can disable the button before pointerup is delivered.
  useLayoutEffect(() => stop, [disabled, stop]);

  const start = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (disabled || e.button !== 0 || e.isPrimary === false) return;
    stop();
    repeated.current = false;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    window.addEventListener('blur', stop);
    timer.current = window.setTimeout(() => {
      repeated.current = true;
      onStep(direction, true);
    }, 250);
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

let pathMeasure: CanvasRenderingContext2D | null | undefined;

const PickerDirectory = memo(function PickerDirectory({ directory, hint, query }: {
  directory: string; hint?: TabDirectoryHint; query: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [slot, setSlot] = useState<{ width: number; font: string }>();
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Use the actual text slot: pins, duplicate badges and the scrollbar all take space.
    const measure = (width: number) => {
      if (!width) return;
      const style = getComputedStyle(el);
      const font = `600 ${style.fontSize} ${style.fontFamily}`;
      setSlot(prev => prev?.width === width && prev.font === font ? prev : { width, font });
    };
    measure(Math.floor(el.getBoundingClientRect().width));
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => measure(Math.floor(entry.contentRect.width)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const parts = useMemo(() => {
    const terms = query ? query.split(' ') : [];
    if (!slot?.width) return pickerPath(directory, hint, terms, () => true);
    if (pathMeasure === undefined) pathMeasure = document.createElement('canvas').getContext('2d');
    const ctx = pathMeasure;
    if (ctx) ctx.font = slot.font;
    return pickerPath(directory, hint, terms, text => !ctx || ctx.measureText(text).width <= slot.width - 1);
  }, [directory, hint, query, slot]);
  return (
    <span ref={ref} dir="ltr" aria-hidden="true" className="ov-picker-directory min-w-0 truncate font-mono text-xs text-[var(--ov-muted)]">
      {parts.map(({ text, difference, match }, i) => (
        <span key={i} className={match !== undefined ? 'font-semibold text-[var(--ov-accent)]'
          : difference !== undefined ? 'font-semibold text-[var(--ov-popover-fg)]' : undefined}>{text}</span>
      ))}
    </span>
  );
});

const TabFace = memo(function TabFace({ tab, directoryId, label, tooltip, active, hint, locked,
  duplicate, failed, focusable, selectDoc, selectDir }: {
  tab?: DocOpenResponse; directoryId?: string; label: string; tooltip: string;
  active: boolean; hint?: string; locked?: boolean; duplicate?: number | null;
  failed?: boolean; focusable: boolean;
  selectDoc: OpenTabsBarProps['onSelectTab']; selectDir: OpenTabsBarProps['onSelectDirectoryTab'];
}) {
  const { t } = useTranslation('common');
  const isFile = !!tab;
  const [prefix, suffix] = useMemo(() => isFile ? tabNameParts(label) : [label, ''], [isFile, label]);
  const accessibleName = [label, hint, duplicate != null && t('app_shell.duplicate_instance', { index: duplicate }),
    locked && t('explorer.locked')].filter(Boolean).join(' ');
  return (
    <button type="button" role="tab" aria-selected={active} tabIndex={focusable ? 0 : -1}
      onClick={() => tab ? selectDoc(tab.doc_id) : selectDir?.(directoryId!)}
      title={tooltip} aria-label={accessibleName}
      className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 ps-2.5 pe-1.5 text-start">
      {tab ? (
        <span className={`inline-flex shrink-0 transition-opacity ${active ? 'opacity-100' : 'opacity-70 group-hover:opacity-100'}`}>
          <FileTypeBadgeIcon ext={tab.metadata.mime_or_ext} viewerKind={tab.viewer_kind} size={13} />
        </span>
      ) : <IconFolderOpen size={13} className="shrink-0" />}
      <span className="ov-tab-name flex min-w-0 items-center" dir="auto">
        <span className="ov-tab-prefix min-w-0 truncate">{prefix}</span>
        {suffix && <span className="ov-tab-suffix min-w-0 whitespace-nowrap">{suffix}</span>}
      </span>
      {hint && <span className="ov-tab-hint min-w-0 truncate text-[var(--ov-muted)]">{hint}</span>}
      {duplicate != null && (
        <span data-testid={`open-tab-duplicate-badge-${tab?.doc_id}`}
          aria-label={t('app_shell.duplicate_instance', { index: duplicate })}
          className="shrink-0 rounded bg-[var(--ov-accent-soft)] px-1 font-mono text-[10px] font-semibold text-[var(--ov-accent)]">
          {`#${duplicate}`}
        </span>
      )}
      {failed && <span aria-hidden="true" className="shrink-0 font-semibold text-[var(--ov-danger)]">!</span>}
      {locked && <span aria-label={t('explorer.locked')} className="inline-flex shrink-0 items-center text-[var(--ov-muted)]"><IconLock size={11} /></span>}
    </button>
  );
});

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
  splitActive,
  onToggleSplit,
  recentViews = [],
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
  dirtyDocIds,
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
  const barRef = useRef<HTMLDivElement | null>(null);
  const navRef = useRef<HTMLDivElement | null>(null);
  const pinnedStripRef = useRef<HTMLDivElement | null>(null);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  const pinnedButtonRef = useRef<HTMLButtonElement | null>(null);
  const [barWidth, setBarWidth] = useState(0);
  const [menuScope, setMenuScope] = useState<'all' | 'pinned'>('all');
  const [menuIndexSelected, setMenuIndexSelected] = useState<number | null>(null);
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
  const overflowPopoverRef = useRef<HTMLDivElement | null>(null);
  const menuListRef = useRef<HTMLDivElement | null>(null);
  const listboxId = useId();
  useModalFocusTrap(tabMenuOpen, overflowPopoverRef, filterInputRef);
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
  const rtl = document.documentElement.dir === 'rtl';
  const { stripRef, regularZoneRef, thumbRef, overflow, hasOverflow, recomputeOverflow,
    scrollTabs, releaseHold, takeOver, prepareClose, finishClose, revealSelection } = useTabStripScroll(
      activeRef && !isPinnedView(activeRef) ? activeKey : null, normalViews.length, rtl,
    );

  useLayoutEffect(() => {
    const bar = barRef.current;
    const measure = () => {
      const width = bar?.clientWidth ?? 0;
      if (width > 0) setBarWidth(width);
    };
    measure();
    if (!bar || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(bar);
    return () => ro.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!tabMenuOpen) {
      setFilterText('');
      setMenuIndexSelected(null);
      return;
    }
    filterInputRef.current?.focus({ preventScroll: true });
  }, [tabMenuOpen, menuScope]);

  const selectView = (ref: ViewRef) => {
    if (tabViewKey(ref) === activeKey && !isPinnedView(ref)) revealSelection();
    if (ref.kind === 'document') onSelectTab(ref.docId);
    else onSelectDirectoryTab?.(ref.viewId);
  };

  const toggleMenu = (scope: 'all' | 'pinned') => {
    setMenuScope(scope);
    setFilterText('');
    setMenuIndexSelected(null);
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

  const hints = useMemo(() => showFilePaths ? tabDirectoryHints(tabs) : null, [tabs, showFilePaths]);
  const docMetaById = useMemo(() => {
    const seen = new Map<string, { first: number; count: number }>();
    const entries = new Map<number, {
      tab: DocOpenResponse; loc: ReturnType<typeof formatResourceUriLocation>; duplicate: number | null;
    }>();
    for (const tab of tabs) {
      const group = seen.get(tab.uri);
      if (!group) seen.set(tab.uri, { first: tab.doc_id, count: 1 });
      else if (group.count === 1) entries.get(group.first)!.duplicate = 1;
      entries.set(tab.doc_id, { tab, loc: formatResourceUriLocation(tab.uri, tab.metadata.title),
        duplicate: group ? ++group.count : null });
    }
    return entries;
  }, [tabs]);

  const directoryLabels = useMemo(() => {
    const volumes = t('explorer.location_this_pc');
    const groups = new Map<string, string[]>();
    for (const { uri } of directoryTabs) {
      const name = directoryDisplayName(uri, volumes);
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name)!.push(uri);
    }
    const labels = new Map<string, string>();
    for (const [name, uris] of groups) {
      for (const uri of uris) {
        const label = showFilePaths && uris.length > 1 ? directoryTabLabel(uri, uris, volumes) : name;
        labels.set(uri, label || t('explorer.directory'));
      }
    }
    return labels;
  }, [directoryTabs, showFilePaths, t]);
  const directoryLabel = (tab: DirectoryTab) => directoryLabels.get(tab.uri)!;
  const terms = filterText.trim().normalize('NFC').toLowerCase().replaceAll('\\', '/').split(/\s+/).filter(Boolean);
  const recent = new Map<string, number>();
  if (tabMenuOpen && menuScope === 'all') {
    for (const ref of recentViews) {
      if (!isPinnedView(ref)) recent.set(tabViewKey(ref), recent.size);
      if (recent.size === 5) break;
    }
  }
  const rows = !tabMenuOpen ? [] : barOrder.flatMap(ref => {
    const pinned = isPinnedView(ref);
    if (menuScope === 'pinned' && !pinned) return [];
    const key = tabViewKey(ref);
    const entry = ref.kind === 'document' ? docMetaById.get(ref.docId) : undefined;
    const dir = ref.kind === 'directory' ? directoryTabById.get(ref.viewId) : undefined;
    const title = entry?.tab.metadata.title ?? (dir && directoryLabel(dir)) ?? '';
    const loc = showFilePaths ? entry?.loc ?? (dir && formatResourceUriLocation(dir.uri)) : undefined;
    const location = loc?.directory;
    const pathTerms: string[] = [];
    const score = terms.length ? tabMatchScore(terms, title, location, pathTerms) : 0;
    if (!Number.isFinite(score)) return [];
    const rank = pinned ? -1 : recent.get(key) ?? recent.size;
    const group = pinned ? 'app_shell.tabs_pinned_group' : recent.has(key) ? 'app_shell.tabs_recent' : 'app_shell.tabs_regular_group';
    return [{ ref, pinned, key, entry, title, location, pathQuery: pathTerms.join(' '), tooltip: loc?.fullPath || title, group, rank, score }];
  }).sort((a, b) => a.score - b.score || a.rank - b.rank);
  const defaultIndex = terms.length ? 0 : Math.max(0, rows.findIndex(row => row.key === activeKey));
  const selectedMenuIndex = Math.min(menuIndexSelected ?? defaultIndex, Math.max(0, rows.length - 1));
  const selectedMenuKey = rows[selectedMenuIndex]?.key;
  useEffect(() => {
    if (!tabMenuOpen || !selectedMenuKey) return;
    const row = document.getElementById(`tab-picker-${selectedMenuKey}`);
    const list = menuListRef.current;
    if (!row || !list) return;
    const item = row.getBoundingClientRect(), frame = list.getBoundingClientRect();
    if (item.top < frame.top) list.scrollTop += item.top - frame.top;
    else if (item.bottom > frame.bottom) list.scrollTop += item.bottom - frame.bottom;
  }, [selectedMenuKey, tabMenuOpen, filterText]);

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
    takeOver();
    let last = performance.now();
    const step = () => {
      const now = performance.now();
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
      strip.scrollLeft += Math.sign(delta) * Math.max(1, Math.abs(delta) * Math.min(40, now - last) * 0.06);
      last = now;
      if (strip.scrollLeft === prevScrollLeft) return;
      recomputeOverflow();
      const nextDrop = computeDropTargetAt(session.view, session.lastX);
      session.dropTarget = nextDrop;
      syncDragUi(session.view, nextDrop);
      autoScrollRafRef.current = window.requestAnimationFrame(step);
    };
    autoScrollRafRef.current = window.requestAnimationFrame(step);
  }, [computeDropTargetAt, recomputeOverflow, syncDragUi, takeOver]);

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
      const isPinned = pinnedDocSet.has(tab.doc_id);
      const duplicateBadge = entry.duplicate;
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
          <TabFace tab={tab} label={tab.metadata.title} tooltip={tooltip} active={isActive} hint={hints?.get(tab.uri)?.suffix}
            duplicate={duplicateBadge} failed={hasWakeError} focusable={isActive || (!hasRenderedActive && barIndex === 0)}
            selectDoc={onSelectTab} selectDir={onSelectDirectoryTab} />
          {dirtyDocIds?.has(tab.doc_id) && (
            <span
              data-testid={`tab-dirty-dot-${tab.doc_id}`}
              aria-label={t('editor.unsaved')}
              title={t('editor.unsaved')}
              className="me-1 inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500"
            />
          )}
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
              className="ov-tab-close cursor-pointer rounded p-1 transition-opacity hover:text-[var(--ov-fg)]"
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
        <TabFace directoryId={dirTab.viewId} label={label} tooltip={label} active={isActive}
          locked={!!dirTab.lockedRootUri} focusable={isActive || (!hasRenderedActive && barIndex === 0)}
          selectDoc={onSelectTab} selectDir={onSelectDirectoryTab} />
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
            className="ov-tab-close cursor-pointer rounded p-1 transition-opacity hover:text-[var(--ov-fg)]"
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
      data-picker-open={tabMenuOpen || undefined}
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
          <TabScrollButton direction={rtl ? 'right' : 'left'} disabled={!overflow.canStart} onStep={scrollTabs} onRelease={releaseHold} />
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
            onMouseDownCapture={prepareClose}
            onMouseLeave={finishClose}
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
              <div ref={thumbRef} className="h-full rounded-full bg-[var(--ov-muted)]/45" />
            </div>
          )}
        </div>
        {hasOverflow && (
          <TabScrollButton direction={rtl ? 'left' : 'right'} disabled={!overflow.canEnd} onStep={scrollTabs} onRelease={releaseHold} />
        )}
      </div>

      </div>

      {onToggleSplit && (
        <button
          type="button"
          data-testid="shell-split-toggle-btn"
          title={t(splitActive ? 'split.exit' : 'split.toggle')}
          aria-label={t(splitActive ? 'split.exit' : 'split.toggle')}
          aria-pressed={!!splitActive}
          onClick={onToggleSplit}
          className={`ov-btn-ghost ov-shell-tool my-auto ${splitActive ? 'ov-btn-ghost-active' : ''}`}
        >
          <IconSplitPane size={16} />
        </button>
      )}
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
            className={`ov-btn-ghost ov-shell-tool gap-1 px-1.5 font-mono text-[11px] ${
              hasOverflow ? 'text-[var(--ov-accent)]' : tabMenuOpen ? 'text-[var(--ov-fg)]' : ''
            }`}
          >
            <IconSearch size={16} className="shrink-0" />
            <span className="ov-num">{tabs.length + directoryTabs.length}</span>
            {hasOverflow && <span className="sr-only">{t('app_shell.tabs_overflow')}</span>}
            <IconChevronDown size={11} className="shrink-0 opacity-75" />
          </button>

          {tabMenuOpen && (
            <div
              ref={overflowPopoverRef}
              role="dialog"
              aria-modal="true"
              aria-label={t(menuScope === 'pinned' ? 'app_shell.tabs_pinned_group' : 'app_shell.tabs_all_open', { count: tabs.length + directoryTabs.length })}
              data-testid="tab-overflow-popover"
              className="ov-popover absolute end-0 top-full z-40 mt-1 flex max-h-[calc(100vh-5rem)] w-[clamp(26.25rem,45vw,30rem)] max-w-[calc(100vw-1rem)] flex-col rounded-lg p-1.5 text-xs"
            >
              <div className="flex items-center justify-between px-2 pb-1 text-[11px] font-semibold text-[var(--ov-muted)]">
                <span>{t(menuScope === 'pinned' ? 'app_shell.tabs_pinned_group' : 'app_shell.tabs_all_open', { count: tabs.length + directoryTabs.length })}</span>
              </div>

              <div className="px-1 pb-1.5">
                <input ref={filterInputRef} type="text" data-testid="tab-list-filter-input"
                  role="combobox"
                  aria-autocomplete="list"
                  aria-expanded="true"
                  aria-controls={listboxId}
                  aria-activedescendant={rows[selectedMenuIndex] ? `tab-picker-${rows[selectedMenuIndex].key}` : undefined}
                  aria-label={t('app_shell.tabs_filter_placeholder')}
                  value={filterText} onChange={e => {
                    setFilterText(e.target.value);
                    setMenuIndexSelected(null);
                    if (menuListRef.current) menuListRef.current.scrollTop = 0;
                  }}
                  onKeyDown={e => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                      e.preventDefault();
                      if (rows.length) setMenuIndexSelected(
                        (selectedMenuIndex + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length);
                    } else if (e.key === 'Enter' && rows[selectedMenuIndex]) {
                      e.preventDefault(); selectView(rows[selectedMenuIndex].ref); onCloseTabMenu();
                    } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); dismissPicker(); }
                  }}
                  placeholder={t('app_shell.tabs_filter_placeholder')} className="ov-input h-7 w-full text-xs" />
              </div>

              <div
                id={listboxId}
                ref={menuListRef}
                role="listbox"
                aria-label={t(menuScope === 'pinned' ? 'app_shell.tabs_pinned_group' : 'app_shell.tabs_all_open', { count: tabs.length + directoryTabs.length })}
                className="flex max-h-72 min-h-0 min-w-0 flex-col gap-0.5 overflow-y-auto"
              >
                {rows.length === 0 && <div className="px-2 py-3 text-center text-[11px] text-[var(--ov-muted)]">{t('app_shell.tabs_no_match')}</div>}
                {rows.map(({ ref, pinned, key, entry, title, location, pathQuery, tooltip, group }, index) => {
                  const duplicateBadge = entry?.duplicate ?? null;
                  const selected = index === selectedMenuIndex;
                  const active = key === activeKey;
                  const firstInGroup = !terms.length && group !== rows[index - 1]?.group;
                  return (
                    <div key={key} className="flex min-w-0 shrink-0 flex-col">
                      {firstInGroup && <div className="px-2 pt-1 text-[11px] font-semibold text-[var(--ov-muted)]">{t(group)}</div>}
                      <div id={`tab-picker-${key}`} role="option" aria-selected={selected} data-testid={ref.kind === 'document' ? `tab-list-item-${ref.docId}` : `tab-list-directory-${ref.viewId}`}
                        data-highlighted={selected ? 'true' : undefined}
                        className={`group flex min-w-0 items-center rounded ${selected ? 'bg-[var(--ov-surface-hover)]' : 'hover:bg-[var(--ov-popover-hover)]'}`}>
                        <button type="button" onClick={() => { selectView(ref); onCloseTabMenu(); }}
                          aria-current={active ? 'true' : undefined} title={tooltip}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2 py-1.5 text-start">
                          {entry ? <FileTypeBadgeIcon ext={entry.tab.metadata.mime_or_ext} viewerKind={entry.tab.viewer_kind} size={13} /> : <IconFolderOpen size={13} className="shrink-0" />}
                          <span className="flex min-w-0 flex-1 flex-col">
                            <span className={`truncate text-xs ${active ? 'font-semibold' : ''}`}>{title}</span>
                            {location && <>
                              <span className="sr-only">{location}</span>
                              <PickerDirectory directory={location} hint={entry && hints?.get(entry.tab.uri)} query={pathQuery} />
                            </>}
                          </span>
                          {duplicateBadge !== null && <span data-testid={`tab-list-duplicate-badge-${entry?.tab.doc_id}`} aria-label={t('app_shell.duplicate_instance', { index: duplicateBadge })} className="shrink-0 rounded bg-[var(--ov-accent-soft)] px-1 font-mono text-[10px]">{`#${duplicateBadge}`}</span>}
                          {pinned && <IconPin size={10} className="shrink-0 text-[var(--ov-accent)]" />}
                          {active && <IconCheck size={12} className="shrink-0 opacity-80" />}
                        </button>
                        {!pinned && <button type="button" data-testid={`tab-list-close-${ref.kind === 'document' ? ref.docId : ref.viewId}`}
                          aria-label={t(ref.kind === 'document' ? 'toolbar.close_tab' : 'explorer.close_tab')}
                          onMouseDown={e => e.preventDefault()}
                          onClick={e => {
                            e.stopPropagation();
                            setMenuIndexSelected(index);
                            filterInputRef.current?.focus({ preventScroll: true });
                            if (ref.kind === 'document') onCloseTab(ref.docId);
                            else onCloseDirectoryTab?.(ref.viewId);
                          }}
                          className="me-1.5 shrink-0 cursor-pointer rounded p-1 text-[var(--ov-muted)] opacity-0 hover:bg-[var(--ov-surface-hover)] focus-visible:opacity-100 group-hover:opacity-100"><IconClose size={10} /></button>}
                      </div>
                    </div>
                  );
                })}
                <span className="sr-only" aria-live="polite">
                  {rows[selectedMenuIndex]?.title}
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
