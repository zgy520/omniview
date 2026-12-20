import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { buildPdfPageAssetUrl } from '../../services/engineClient';
import type { PdfSidebarMode } from '../../types/pdf';
import type {
  DocBookmarkItem,
  PdfAttachmentItem,
  PdfDocumentAnnotationItem,
  PdfOutlineItem,
  PdfPageMetric,
  PdfSearchMatch,
} from '../../types/engine';
import type { PdfRotation } from './pdfGeometry';

export interface OutlineTreeNode {
  index: number;
  item: PdfOutlineItem;
  children: OutlineTreeNode[];
}

export function buildOutlineTree(items: PdfOutlineItem[]): OutlineTreeNode[] {
  const roots: OutlineTreeNode[] = [];
  const stack: OutlineTreeNode[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const node: OutlineTreeNode = { index: i, item, children: [] };
    while (stack.length > 0 && stack[stack.length - 1].item.level >= item.level) {
      stack.pop();
    }
    if (stack.length === 0) {
      roots.push(node);
    } else {
      stack[stack.length - 1].children.push(node);
    }
    stack.push(node);
  }
  return roots;
}

/** Finds the active outline section index: the last outline item with a valid destination whose page_index <= currentPage. */
export function findActiveOutlineIndex(items: PdfOutlineItem[], currentPage: number): number {
  let active = -1;
  for (let i = 0; i < items.length; i += 1) {
    const pIdx = items[i].page_index;
    if (typeof pIdx === 'number' && pIdx <= currentPage) {
      active = i;
    }
  }
  return active;
}

export function formatPageDisplayLabel(
  metric: PdfPageMetric | undefined,
  pageIndex: number,
  locale: string,
): string {
  const physical = new Intl.NumberFormat(locale).format(pageIndex + 1);
  const rawLabel = metric?.label?.trim();
  if (rawLabel && rawLabel !== String(pageIndex + 1)) {
    return `${rawLabel} (${physical})`;
  }
  return physical;
}

interface PdfSidebarPanelProps {
  panelId?: string;
  panelRef?: React.Ref<HTMLElement>;
  tocSide?: 'left' | 'right';
  sidebarWidth?: number;
  onSidebarWidthChange?: (width: number) => void;
  docId: number;
  mode: Exclude<PdfSidebarMode, 'none'>;
  onModeChange: (mode: Exclude<PdfSidebarMode, 'none'>) => void;
  pages: PdfPageMetric[];
  outline: PdfOutlineItem[];
  currentPage: number;
  rotation: PdfRotation;
  bookmarks: DocBookmarkItem[];
  annotations?: PdfDocumentAnnotationItem[];
  annotationsLoading?: boolean;
  attachments?: PdfAttachmentItem[];
  searchQuery: string;
  searching: boolean;
  searchMatches: PdfSearchMatch[];
  searchTruncated: boolean;
  searchScannedNoText?: boolean;
  activeMatchIdx: number;
  onJumpPage: (pageIndex: number, targetNormY?: number | null) => void;
  splitActive?: boolean;
  onJumpSplitPage?: (pageIndex: number) => void;
  onAddCurrentBookmark: () => void;
  onDeleteBookmark: (bookmarkId: string) => void;
  onClearBookmarks: () => void;
  onOpenAttachment?: (index: number) => void;
  onSaveAttachment?: (index: number) => void;
  onSelectSearchMatch: (matchIdx: number) => void;
  onSearchQueryChange?: (query: string) => void;
  onSearchSubmit?: () => void;
}

const THUMB_ROW_H_SINGLE = 186;
const THUMB_ROW_H_DOUBLE = 140;
const DEFAULT_SIDEBAR_WIDTH = 256;
const MIN_SIDEBAR_WIDTH = 192;
const MAX_SIDEBAR_WIDTH = 440;

function SidebarTabIcon({ id }: { id: Exclude<PdfSidebarMode, 'none'> }) {
  const common = {
    width: 14,
    height: 14,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  };
  switch (id) {
    case 'outline':
      return (
        <svg {...common}>
          <path d="M2.5 4h11M5 8h8.5M5 12h6.5" />
          <circle cx="2.5" cy="8" r="0.7" fill="currentColor" stroke="none" />
          <circle cx="2.5" cy="12" r="0.7" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'thumbs':
      return (
        <svg {...common}>
          <rect x="2.25" y="2.25" width="4.75" height="5.25" rx="0.8" />
          <rect x="9" y="2.25" width="4.75" height="5.25" rx="0.8" />
          <rect x="2.25" y="9.25" width="4.75" height="4.5" rx="0.8" />
          <rect x="9" y="9.25" width="4.75" height="4.5" rx="0.8" />
        </svg>
      );
    case 'bookmarks':
      return (
        <svg {...common}>
          <path d="M4 2.5h8v11l-4-2.8-4 2.8v-11z" />
        </svg>
      );
    case 'annotations':
      return (
        <svg {...common}>
          <path d="M2.5 3.5h11v7.5H7l-3 2.5V11H2.5V3.5z" />
        </svg>
      );
    case 'attachments':
      return (
        <svg {...common}>
          <path d="M10.5 4.5l-5.2 5.2a1.8 1.8 0 0 0 2.55 2.55l5.4-5.4a3 3 0 0 0-4.25-4.25l-5.5 5.5a4.2 4.2 0 0 0 5.95 5.95l4.4-4.4" />
        </svg>
      );
    case 'search':
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="4.25" />
          <path d="M10.3 10.3L13.5 13.5" />
        </svg>
      );
  }
}

export function PdfSidebarPanel({
  panelId,
  panelRef,
  tocSide = 'left',
  sidebarWidth: controlledWidth,
  onSidebarWidthChange,
  docId,
  mode,
  onModeChange,
  pages,
  outline,
  currentPage,
  rotation,
  bookmarks,
  annotations = [],
  annotationsLoading = false,
  attachments = [],
  searchQuery,
  searching,
  searchMatches,
  searchTruncated,
  searchScannedNoText = false,
  activeMatchIdx,
  onJumpPage,
  splitActive = false,
  onJumpSplitPage,
  onAddCurrentBookmark,
  onDeleteBookmark,
  onClearBookmarks,
  onOpenAttachment,
  onSaveAttachment,
  onSelectSearchMatch,
  onSearchQueryChange,
  onSearchSubmit,
}: PdfSidebarPanelProps) {
  const { t, i18n } = useTranslation('common');
  const [outlineFilter, setOutlineFilter] = useState('');
  const [annotFilter, setAnnotFilter] = useState('');
  const [collapsedNodes, setCollapsedNodes] = useState<Record<number, boolean>>({});
  const [thumbCols, setThumbCols] = useState<1 | 2>(1);
  const [internalWidth, setInternalWidth] = useState<number>(DEFAULT_SIDEBAR_WIDTH);
  const [confirmClearBookmarks, setConfirmClearBookmarks] = useState(false);
  const sidebarWidth = controlledWidth ?? internalWidth;
  const setSidebarWidth = (next: number) => {
    setInternalWidth(next);
    onSidebarWidthChange?.(next);
  };
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const clearConfirmTimerRef = useRef<number | null>(null);
  const thumbScrollRef = useRef<HTMLDivElement | null>(null);
  const thumbScrollRafRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
      if (clearConfirmTimerRef.current !== null) {
        window.clearTimeout(clearConfirmTimerRef.current);
      }
      if (thumbScrollRafRef.current !== null) {
        window.cancelAnimationFrame(thumbScrollRafRef.current);
      }
    };
  }, []);
  const [thumbScrollTop, setThumbScrollTop] = useState(0);
  const [thumbViewportH, setThumbViewportH] = useState(520);

  useEffect(() => {
    setOutlineFilter('');
    setAnnotFilter('');
    setCollapsedNodes({});
    setConfirmClearBookmarks(false);
    setThumbScrollTop(0);
    if (thumbScrollRef.current) {
      thumbScrollRef.current.scrollTop = 0;
    }
  }, [docId]);

  useEffect(() => {
    if (bookmarks.length === 0) {
      setConfirmClearBookmarks(false);
    }
  }, [bookmarks.length]);

  const outlineTree = useMemo(() => buildOutlineTree(outline), [outline]);
  const activeOutlineIdx = useMemo(
    () => findActiveOutlineIndex(outline, currentPage),
    [outline, currentPage],
  );

  const filteredTree = useMemo(() => {
    const q = outlineFilter.trim().toLowerCase();
    if (!q) return outlineTree;
    const filterNodes = (nodes: OutlineTreeNode[]): OutlineTreeNode[] => {
      const out: OutlineTreeNode[] = [];
      for (const n of nodes) {
        const matchedChildren = filterNodes(n.children);
        if (n.item.title.toLowerCase().includes(q) || matchedChildren.length > 0) {
          out.push({ ...n, children: matchedChildren });
        }
      }
      return out;
    };
    return filterNodes(outlineTree);
  }, [outlineTree, outlineFilter]);

  // Virtualized thumbnail metrics
  const rowHeight = thumbCols === 2 ? THUMB_ROW_H_DOUBLE : THUMB_ROW_H_SINGLE;
  const totalThumbRows = Math.ceil(pages.length / thumbCols);
  const totalThumbHeight = totalThumbRows * rowHeight;

  useEffect(() => {
    const el = thumbScrollRef.current;
    if (!el || mode !== 'thumbs') return;
    const measure = () => {
      if (el.clientHeight > 0) setThumbViewportH(el.clientHeight);
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, [mode]);

  // Auto-scroll active thumbnail into view when currentPage changes
  useEffect(() => {
    const el = thumbScrollRef.current;
    if (!el || mode !== 'thumbs') return;
    const targetRow = Math.floor(currentPage / thumbCols);
    const rowTop = targetRow * rowHeight;
    const rowBottom = rowTop + rowHeight;
    if (rowTop < el.scrollTop || rowBottom > el.scrollTop + el.clientHeight) {
      const nextTop = Math.max(0, rowTop - Math.round(el.clientHeight * 0.35));
      el.scrollTop = nextTop;
      setThumbScrollTop(nextTop);
    }
  }, [currentPage, mode, thumbCols, rowHeight]);

  const visibleThumbRows = useMemo(() => {
    if (mode !== 'thumbs' || totalThumbRows === 0) return { start: 0, end: -1 };
    const overscan = 2;
    const start = Math.max(0, Math.floor(thumbScrollTop / rowHeight) - overscan);
    const end = Math.min(
      totalThumbRows - 1,
      Math.ceil((thumbScrollTop + thumbViewportH) / rowHeight) + overscan,
    );
    return { start, end };
  }, [mode, totalThumbRows, thumbScrollTop, thumbViewportH, rowHeight]);

  const groupedSearchResults = useMemo(() => {
    const groups: { pageIndex: number; items: { globalIdx: number; match: PdfSearchMatch }[] }[] =
      [];
    for (let i = 0; i < searchMatches.length; i += 1) {
      const m = searchMatches[i];
      const last = groups[groups.length - 1];
      if (last && last.pageIndex === m.page_index) {
        last.items.push({ globalIdx: i, match: m });
      } else {
        groups.push({ pageIndex: m.page_index, items: [{ globalIdx: i, match: m }] });
      }
    }
    return groups;
  }, [searchMatches]);

  const sortedBookmarks = useMemo(() => {
    return [...bookmarks].sort((a, b) => {
      const pa = a.anchor.kind === 'pdf_page_rect' ? a.anchor.page_index : 0;
      const pb = b.anchor.kind === 'pdf_page_rect' ? b.anchor.page_index : 0;
      return pa - pb || a.created_at - b.created_at;
    });
  }, [bookmarks]);

  const filteredAnnotations = useMemo(() => {
    const q = annotFilter.trim().toLowerCase();
    if (!q) return annotations;
    return annotations.filter(
      (a) =>
        a.contents.toLowerCase().includes(q) ||
        (a.author ?? '').toLowerCase().includes(q) ||
        a.kind.toLowerCase().includes(q),
    );
  }, [annotations, annotFilter]);

  function formatByteSize(bytes: number): string {
    if (bytes < 1024) return `${new Intl.NumberFormat(i18n.language).format(bytes)} B`;
    if (bytes < 1024 * 1024) {
      return `${new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1 }).format(bytes / 1024)} KB`;
    }
    return `${new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 2 }).format(bytes / (1024 * 1024))} MB`;
  }

  function renderOutlineNodes(nodes: OutlineTreeNode[], depth: number) {
    return nodes.map((node) => {
      const hasChildren = node.children.length > 0;
      const isCollapsed = !outlineFilter.trim() && Boolean(collapsedNodes[node.index]);
      const isActive = node.index === activeOutlineIdx;
      const targetPage = node.item.page_index;
      const pageLabel =
        typeof targetPage === 'number'
          ? formatPageDisplayLabel(pages[targetPage], targetPage, i18n.language)
          : null;

      return (
        <li key={node.index} className="flex flex-col">
          <div
            style={{ paddingInlineStart: `${depth * 12 + 4}px` }}
            className={`group flex items-center gap-1 rounded py-1 pe-2 transition-colors hover:bg-[var(--ov-surface)] ${
              isActive
                ? 'bg-[var(--ov-surface)] font-medium text-[var(--ov-fg)]'
                : 'text-[var(--ov-muted)] hover:text-[var(--ov-fg)]'
            }`}
          >
            {hasChildren ? (
              <button
                type="button"
                data-testid={`pdf-outline-toggle-${node.index}`}
                aria-label={
                  isCollapsed
                    ? t('pdf_viewer.outline_expand')
                    : t('pdf_viewer.outline_collapse')
                }
                onClick={() =>
                  setCollapsedNodes((prev) => ({
                    ...prev,
                    [node.index]: !prev[node.index],
                  }))
                }
                className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-[10px] text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]"
              >
                <span className="ov-dir-glyph" aria-hidden="true">{isCollapsed ? '▸' : '▾'}</span>
              </button>
            ) : (
              <span className="inline-block h-4 w-4 shrink-0" />
            )}
            <button
              type="button"
              data-testid={`pdf-outline-item-${node.index}`}
              data-active={isActive ? 'true' : 'false'}
              onClick={() => {
                if (typeof targetPage === 'number') {
                  onJumpPage(targetPage, node.item.target_y);
                } else if (hasChildren) {
                  setCollapsedNodes((prev) => ({
                    ...prev,
                    [node.index]: !prev[node.index],
                  }));
                }
              }}
              className="flex min-w-0 flex-1 items-baseline justify-between gap-2 text-start"
            >
              <span className="truncate">{node.item.title}</span>
              {pageLabel !== null && (
                <span className="ov-num shrink-0 font-mono text-[10px] text-[var(--ov-muted)]">
                  {pageLabel}
                </span>
              )}
            </button>
            {splitActive && onJumpSplitPage && typeof targetPage === 'number' && (
              <button
                type="button"
                data-testid={`pdf-outline-split-${node.index}`}
                title={t('pdf_viewer.split_open_here')}
                aria-label={t('pdf_viewer.split_open_here')}
                onClick={(e) => {
                  e.stopPropagation();
                  onJumpSplitPage(targetPage);
                }}
                className="shrink-0 rounded px-1 text-[10px] text-[var(--ov-muted)] opacity-0 transition-opacity focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]"
              >
                ◫
              </button>
            )}
          </div>
          {hasChildren && !isCollapsed && (
            <ul className="flex flex-col gap-0.5">{renderOutlineNodes(node.children, depth + 1)}</ul>
          )}
        </li>
      );
    });
  }

  const tabs: { id: Exclude<PdfSidebarMode, 'none'>; label: string; count?: number }[] = [
    { id: 'outline', label: t('pdf_viewer.sidebar_outline') },
    { id: 'thumbs', label: t('pdf_viewer.sidebar_thumbs') },
    {
      id: 'bookmarks',
      label: t('pdf_viewer.sidebar_bookmarks'),
      count: bookmarks.length > 0 ? bookmarks.length : undefined,
    },
    {
      id: 'annotations',
      label: t('pdf_viewer.sidebar_annotations'),
      count: annotations.length > 0 ? annotations.length : undefined,
    },
    ...(attachments.length > 0
      ? [
          {
            id: 'attachments' as const,
            label: t('pdf_viewer.sidebar_attachments'),
            count: attachments.length,
          },
        ]
      : []),
    {
      id: 'search',
      label: t('pdf_viewer.sidebar_search'),
      count: searchMatches.length > 0 ? searchMatches.length : undefined,
    },
  ];

  const parentNodeIndices = useMemo(() => {
    const ids: number[] = [];
    const walk = (nodes: OutlineTreeNode[]) => {
      for (const n of nodes) {
        if (n.children.length > 0) {
          ids.push(n.index);
          walk(n.children);
        }
      }
    };
    walk(outlineTree);
    return ids;
  }, [outlineTree]);

  function handleResizePointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (!Number.isFinite(e.clientX)) return;
    e.preventDefault();
    resizeCleanupRef.current?.();
    const startX = e.clientX;
    const startW = sidebarWidth;
    // Physical placement is pinned by index.css (`[data-side="left"]` stays on
    // the physical left and `[data-side="right"]` on the physical right in both
    // LTR and RTL), so the physical drag sign depends only on `tocSide`.
    const dirSign = tocSide === 'right' ? -1 : 1;
    const onMove = (ev: PointerEvent) => {
      if (!Number.isFinite(ev.clientX)) return;
      const next = Math.round(
        Math.min(
          MAX_SIDEBAR_WIDTH,
          Math.max(MIN_SIDEBAR_WIDTH, startW + (ev.clientX - startX) * dirSign),
        ),
      );
      setSidebarWidth(next);
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      if (resizeCleanupRef.current === cleanup) {
        resizeCleanupRef.current = null;
      }
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  }

  const activeTabMeta = tabs.find((tb) => tb.id === mode) ?? tabs[0];
  const isRtl = typeof document !== 'undefined' && document.documentElement.dir === 'rtl';
  const resizerEdgeClass = (tocSide === 'left') !== isRtl ? 'end-0' : 'start-0';

  return (
    <aside
      id={panelId}
      ref={panelRef}
      data-testid="pdf-sidebar"
      style={{ width: `${sidebarWidth}px`, maxWidth: '75%' }}
      className="ov-md-toc-panel relative flex shrink-0 flex-col overflow-hidden bg-[var(--ov-bg)] text-xs"
    >
      {/* Compact Icon Tab Strip (zero truncation across all 7 locales & 192..440px widths) */}
      <div
        role="tablist"
        aria-orientation="horizontal"
        onKeyDown={(e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') {
            return;
          }
          const focusedIdx = tabRefs.current.findIndex((el) => el === document.activeElement);
          const current =
            focusedIdx >= 0 ? focusedIdx : Math.max(0, tabs.findIndex((tb) => tb.id === mode));
          // Arrow keys follow the visual order: in RTL the next tab lies to
          // the left, so ArrowLeft advances and ArrowRight goes back.
          const forward = isRtl ? 'ArrowLeft' : 'ArrowRight';
          const next =
            e.key === 'Home'
              ? 0
              : e.key === 'End'
                ? tabs.length - 1
                : (current + (e.key === forward ? 1 : -1) + tabs.length) % tabs.length;
          e.preventDefault();
          onModeChange(tabs[next].id);
          tabRefs.current[next]?.focus();
        }}
        className="flex shrink-0 items-center justify-between gap-0.5 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-1.5 py-1"
      >
        {tabs.map((tb, idx) => (
          <button
            key={tb.id}
            ref={(el) => {
              tabRefs.current[idx] = el;
            }}
            type="button"
            role="tab"
            tabIndex={mode === tb.id ? 0 : -1}
            aria-selected={mode === tb.id}
            aria-label={tb.label}
            title={tb.count !== undefined ? `${tb.label} (${tb.count})` : tb.label}
            data-testid={`pdf-sidebar-tab-${tb.id}`}
            onClick={() => onModeChange(tb.id)}
            className={`relative flex h-7 min-w-0 flex-1 items-center justify-center gap-1 rounded px-1 text-[11px] font-medium transition-colors ${
              mode === tb.id
                ? 'bg-[var(--ov-bg)] text-[var(--ov-fg)] shadow-xs'
                : 'text-[var(--ov-muted)] hover:bg-[var(--ov-surface)] hover:text-[var(--ov-fg)]'
            }`}
          >
            <SidebarTabIcon id={tb.id} />
            {tb.count !== undefined && (
              <span className="ov-num rounded-full bg-[var(--ov-surface)] px-1 font-mono text-[9px] leading-tight text-[var(--ov-muted)]">
                {tb.count}
              </span>
            )}
          </button>
        ))}
      </div>

      {/* Full Untruncated Active Section Title */}
      {activeTabMeta && (
        <div
          data-testid="pdf-sidebar-active-title"
          className="flex shrink-0 items-center justify-between border-b border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] px-2.5 py-1 text-[11px] font-medium text-[var(--ov-muted)]"
        >
          <span className="truncate text-[var(--ov-fg)]">{activeTabMeta.label}</span>
          {activeTabMeta.count !== undefined && (
            <span className="ov-num font-mono text-[10px] text-[var(--ov-muted)]">
              {new Intl.NumberFormat(i18n.language).format(activeTabMeta.count)}
            </span>
          )}
        </div>
      )}

      {/* Tab 1: Collapsible & Filterable Outline */}
      {mode === 'outline' && (
        <div className="flex min-h-0 flex-1 flex-col">
          {outline.length > 0 && (
            <div className="flex shrink-0 items-center gap-1 border-b border-[var(--ov-border-subtle)] p-2">
              <input
                type="search"
                data-testid="pdf-outline-filter"
                value={outlineFilter}
                onChange={(e) => setOutlineFilter(e.target.value)}
                placeholder={t('pdf_viewer.outline_filter_placeholder')}
                className="h-7 min-w-0 flex-1 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 text-xs text-[var(--ov-fg)] outline-none focus:border-[var(--ov-fg)]"
              />
              {parentNodeIndices.length > 0 && (
                <div className="ov-segmented shrink-0">
                  <button
                    type="button"
                    data-testid="pdf-outline-expand-all"
                    title={t('pdf_viewer.outline_expand_all')}
                    aria-label={t('pdf_viewer.outline_expand_all')}
                    onClick={() => setCollapsedNodes({})}
                    className="ov-seg-item px-1.5 text-[10px]"
                  >
                    +
                  </button>
                  <button
                    type="button"
                    data-testid="pdf-outline-collapse-all"
                    title={t('pdf_viewer.outline_collapse_all')}
                    aria-label={t('pdf_viewer.outline_collapse_all')}
                    onClick={() => {
                      const next: Record<number, boolean> = {};
                      for (const id of parentNodeIndices) next[id] = true;
                      setCollapsedNodes(next);
                    }}
                    className="ov-seg-item px-1.5 text-[10px]"
                  >
                    −
                  </button>
                </div>
              )}
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-auto p-2">
            {outline.length === 0 ? (
              <p className="p-2 text-[var(--ov-muted)]">{t('pdf_viewer.empty_outline')}</p>
            ) : filteredTree.length === 0 ? (
              <p className="p-2 text-[var(--ov-muted)]">{t('pdf_viewer.outline_no_match')}</p>
            ) : (
              <ul className="flex flex-col gap-0.5">{renderOutlineNodes(filteredTree, 0)}</ul>
            )}
          </div>
        </div>
      )}

      {/* Tab 2: Full Virtualized Thumbnails (No 100-page cap) */}
      {mode === 'thumbs' && (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center justify-between border-b border-[var(--ov-border-subtle)] px-2.5 py-1.5 text-[11px] text-[var(--ov-muted)]">
            <span className="ov-num font-mono">
              {t('pdf_viewer.thumbs_total', {
                total: new Intl.NumberFormat(i18n.language).format(pages.length),
              })}
            </span>
            <div className="ov-segmented">
              <button
                type="button"
                data-testid="pdf-thumbs-col-1"
                onClick={() => setThumbCols(1)}
                className={`ov-seg-item px-1.5 text-[10px] ${thumbCols === 1 ? 'ov-seg-item-active' : ''}`}
              >
                1×
              </button>
              <button
                type="button"
                data-testid="pdf-thumbs-col-2"
                onClick={() => setThumbCols(2)}
                className={`ov-seg-item px-1.5 text-[10px] ${thumbCols === 2 ? 'ov-seg-item-active' : ''}`}
              >
                2×
              </button>
            </div>
          </div>
          <div
            ref={thumbScrollRef}
            data-testid="pdf-thumbs-viewport"
            onScroll={() => {
              if (typeof window.requestAnimationFrame === 'function') {
                if (thumbScrollRafRef.current === null) {
                  thumbScrollRafRef.current = window.requestAnimationFrame(() => {
                    thumbScrollRafRef.current = null;
                    if (thumbScrollRef.current) {
                      setThumbScrollTop(thumbScrollRef.current.scrollTop);
                    }
                  });
                }
              } else if (thumbScrollRef.current) {
                setThumbScrollTop(thumbScrollRef.current.scrollTop);
              }
            }}
            className="min-h-0 flex-1 overflow-auto p-2"
          >
            <div style={{ position: 'relative', height: `${totalThumbHeight}px` }}>
              {visibleThumbRows.end >= visibleThumbRows.start &&
                Array.from(
                  { length: visibleThumbRows.end - visibleThumbRows.start + 1 },
                  (_, offset) => {
                    const rIdx = visibleThumbRows.start + offset;
                    const startIdx = rIdx * thumbCols;
                    const slice = pages.slice(startIdx, startIdx + thumbCols);
                    return (
                      <div
                        key={rIdx}
                        style={{
                          position: 'absolute',
                          insetInline: 0,
                          top: `${rIdx * rowHeight}px`,
                          height: `${rowHeight - 8}px`,
                        }}
                        className={`grid gap-2 ${thumbCols === 2 ? 'grid-cols-2' : 'grid-cols-1'}`}
                      >
                        {slice.map((m) => (
                          <button
                            key={m.page_index}
                            type="button"
                            data-testid={`pdf-thumb-${m.page_index}`}
                            onClick={() => onJumpPage(m.page_index)}
                            className={`flex h-full flex-col items-center justify-between gap-1 rounded border p-1.5 transition-colors ${
                              m.page_index === currentPage
                                ? 'border-[var(--ov-fg)] bg-[var(--ov-surface)]'
                                : 'border-[var(--ov-border-subtle)] hover:bg-[var(--ov-surface)]'
                            }`}
                          >
                            <img
                              src={buildPdfPageAssetUrl(docId, m.page_index, 0.25, 0, {
                                rotation,
                                priority: 'low',
                              })}
                              alt={t('pdf_viewer.page_number', { page: m.page_index + 1 })}
                              loading="lazy"
                              decoding="async"
                              className={`w-auto rounded bg-white shadow-xs ${
                                thumbCols === 2 ? 'max-h-24' : 'max-h-36'
                              }`}
                            />
                            <span className="ov-num truncate font-mono text-[10px] text-[var(--ov-muted)]">
                              {formatPageDisplayLabel(m, m.page_index, i18n.language)}
                            </span>
                          </button>
                        ))}
                      </div>
                    );
                  },
                )}
            </div>
          </div>
        </div>
      )}

      {/* Tab 3: Persisted User Bookmarks */}
      {mode === 'bookmarks' && (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center justify-between gap-1 border-b border-[var(--ov-border-subtle)] p-2">
            <button
              type="button"
              data-testid="pdf-bookmark-add-btn"
              onClick={onAddCurrentBookmark}
              className="rounded bg-[var(--ov-accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--ov-bg)] hover:opacity-90"
            >
              {t('pdf_viewer.bookmarks_add_current')}
            </button>
            {bookmarks.length > 0 && (
              <button
                type="button"
                data-testid="pdf-bookmark-clear-btn"
                onClick={() => {
                  if (!confirmClearBookmarks) {
                    setConfirmClearBookmarks(true);
                    if (clearConfirmTimerRef.current !== null) {
                      window.clearTimeout(clearConfirmTimerRef.current);
                    }
                    clearConfirmTimerRef.current = window.setTimeout(() => {
                      setConfirmClearBookmarks(false);
                    }, 3000);
                    return;
                  }
                  if (clearConfirmTimerRef.current !== null) {
                    window.clearTimeout(clearConfirmTimerRef.current);
                    clearConfirmTimerRef.current = null;
                  }
                  setConfirmClearBookmarks(false);
                  onClearBookmarks();
                }}
                className={`ov-btn-ghost px-2 py-1 text-[11px] ${
                  confirmClearBookmarks ? 'font-medium text-rose-500' : ''
                }`}
              >
                {confirmClearBookmarks
                  ? t('pdf_viewer.bookmarks_clear_confirm')
                  : t('pdf_viewer.bookmarks_clear')}
              </button>
            )}
          </div>
          <div className="min-h-0 flex-1 overflow-auto p-2">
            {sortedBookmarks.length === 0 ? (
              <p className="p-2 text-[var(--ov-muted)]">{t('pdf_viewer.bookmarks_empty')}</p>
            ) : (
              <ul className="flex flex-col gap-1">
                {sortedBookmarks.map((bm) => {
                  const pIdx = bm.anchor.kind === 'pdf_page_rect' ? bm.anchor.page_index : 0;
                  const label = formatPageDisplayLabel(pages[pIdx], pIdx, i18n.language);
                  return (
                    <li
                      key={bm.id}
                      data-testid={`pdf-bookmark-item-${bm.id}`}
                      className="group flex items-start justify-between gap-1.5 rounded border border-[var(--ov-border-subtle)] p-2 hover:bg-[var(--ov-surface)]"
                    >
                      <button
                        type="button"
                        onClick={() => onJumpPage(pIdx)}
                        className="flex min-w-0 flex-1 flex-col gap-0.5 text-start"
                      >
                        <span className="line-clamp-2 font-medium text-[var(--ov-fg)]">
                          {bm.title}
                        </span>
                        <span className="ov-num font-mono text-[10px] text-[var(--ov-muted)]">
                          {t('pdf_viewer.page_number', { page: label })}
                        </span>
                      </button>
                      <button
                        type="button"
                        data-testid={`pdf-bookmark-delete-${bm.id}`}
                        aria-label={t('pdf_viewer.bookmarks_delete')}
                        onClick={() => onDeleteBookmark(bm.id)}
                        className="rounded px-1.5 py-0.5 text-[11px] text-[var(--ov-muted)] opacity-70 hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-danger)] hover:opacity-100"
                      >
                        ×
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}

      {/* Tab 4: Document-Wide Read-Only Annotations Overview */}
      {mode === 'annotations' && (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="shrink-0 border-b border-[var(--ov-border-subtle)] p-2">
            <input
              type="search"
              data-testid="pdf-annot-filter-input"
              value={annotFilter}
              onChange={(e) => setAnnotFilter(e.target.value)}
              placeholder={t('pdf_viewer.annotations_filter_placeholder')}
              className="h-7 w-full rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 text-xs text-[var(--ov-fg)] outline-none focus:border-[var(--ov-fg)]"
            />
          </div>
          <div className="min-h-0 flex-1 overflow-auto p-2">
            {annotationsLoading ? (
              <p className="p-2 text-[var(--ov-muted)]">{t('pdf_viewer.annotations_loading')}</p>
            ) : filteredAnnotations.length === 0 ? (
              <p className="p-2 text-[var(--ov-muted)]">{t('pdf_viewer.annotations_empty')}</p>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {filteredAnnotations.map((item, idx) => {
                  const pLabel = formatPageDisplayLabel(
                    pages[item.page_index],
                    item.page_index,
                    i18n.language,
                  );
                  const kindLabel =
                    item.kind === 'note'
                      ? t('pdf_viewer.annot_kind_note')
                      : item.kind === 'highlight'
                        ? t('pdf_viewer.annot_kind_highlight')
                        : t('pdf_viewer.annot_kind_comment');
                  return (
                    <li key={`${item.page_index}-${item.annot_index}-${idx}`}>
                      <button
                        type="button"
                        data-testid={`pdf-doc-annot-${idx}`}
                        onClick={() => onJumpPage(item.page_index, item.y)}
                        className="flex w-full flex-col gap-1 rounded border border-[var(--ov-border-subtle)] p-2 text-start transition-colors hover:bg-[var(--ov-surface)]"
                      >
                        <div className="flex items-center justify-between gap-2 text-[10px] text-[var(--ov-muted)]">
                          <span className="truncate font-medium text-[var(--ov-fg)]">
                            {item.author || kindLabel}
                          </span>
                          <span className="ov-num shrink-0 font-mono">
                            {t('pdf_viewer.page_number', { page: pLabel })}
                          </span>
                        </div>
                        <p className="line-clamp-3 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-[var(--ov-muted)]">
                          {item.contents}
                        </p>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}

      {/* Tab 5: Embedded PDF Attachments (Only shown when document has attachments) */}
      {mode === 'attachments' && (
        <div className="min-h-0 flex-1 overflow-auto p-2">
          {attachments.length === 0 ? (
            <p className="p-2 text-[var(--ov-muted)]">{t('pdf_viewer.attachments_empty')}</p>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {attachments.map((att) => (
                <li
                  key={att.index}
                  data-testid={`pdf-attachment-item-${att.index}`}
                  className="flex flex-col gap-1.5 rounded border border-[var(--ov-border-subtle)] p-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <span
                      title={att.name}
                      className="min-w-0 flex-1 truncate text-[11px] font-medium text-[var(--ov-fg)]"
                    >
                      {att.name}
                    </span>
                    <span className="ov-num shrink-0 font-mono text-[10px] text-[var(--ov-muted)]">
                      {formatByteSize(att.size_bytes)}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {onOpenAttachment && (
                      <button
                        type="button"
                        data-testid={`pdf-attachment-open-${att.index}`}
                        onClick={() => onOpenAttachment(att.index)}
                        className="ov-btn-ghost flex-1 justify-center border border-[var(--ov-border)] py-0.5 text-[11px]"
                      >
                        {t('pdf_viewer.attachment_open')}
                      </button>
                    )}
                    {onSaveAttachment && (
                      <button
                        type="button"
                        data-testid={`pdf-attachment-save-${att.index}`}
                        onClick={() => onSaveAttachment(att.index)}
                        className="ov-btn-ghost flex-1 justify-center border border-[var(--ov-border)] py-0.5 text-[11px]"
                      >
                        {t('pdf_viewer.attachment_save')}
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Tab 6: Grouped Context Search Results */}
      {mode === 'search' && (
        <div className="flex min-h-0 flex-1 flex-col">
          {onSearchQueryChange && (
            <div className="shrink-0 border-b border-[var(--ov-border-subtle)] p-2">
              <input
                type="search"
                data-testid="pdf-sidebar-search-input"
                value={searchQuery}
                onChange={(e) => onSearchQueryChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    onSearchSubmit?.();
                  }
                }}
                placeholder={t('pdf_viewer.search_placeholder')}
                className="h-7 w-full rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 text-xs text-[var(--ov-fg)] outline-none focus:border-[var(--ov-fg)]"
              />
            </div>
          )}
          <div className="flex shrink-0 items-center justify-between border-b border-[var(--ov-border-subtle)] px-2.5 py-1.5 text-[11px] text-[var(--ov-muted)]">
            <span>
              {searching
                ? t('pdf_viewer.search_searching')
                : t('pdf_viewer.search_sidebar_summary', {
                    count: searchMatches.length,
                  })}
            </span>
            {searchTruncated && (
              <span
                data-testid="pdf-sidebar-search-truncated"
                className="shrink-0 font-mono text-[10px] text-amber-600"
              >
                {t('pdf_viewer.search_truncated')}
              </span>
            )}
          </div>
          <div className="min-h-0 flex-1 overflow-auto p-2">
            {!searchQuery.trim() ? (
              <p className="p-2 text-[var(--ov-muted)]">{t('pdf_viewer.search_sidebar_empty_query')}</p>
            ) : !searching && groupedSearchResults.length === 0 ? (
              searchScannedNoText ? (
                <div
                  data-testid="pdf-search-scanned-hint"
                  className="rounded-lg border border-amber-500/35 bg-amber-500/10 p-2.5 text-[11px] leading-relaxed text-[var(--ov-fg)]"
                >
                  {t('pdf_viewer.search_scanned_no_text')}
                </div>
              ) : (
                <p className="p-2 text-[var(--ov-muted)]">{t('pdf_viewer.search_sidebar_no_results')}</p>
              )
            ) : (
              <div className="flex flex-col gap-3">
                {groupedSearchResults.map((group) => {
                  const pLabel = formatPageDisplayLabel(
                    pages[group.pageIndex],
                    group.pageIndex,
                    i18n.language,
                  );
                  return (
                    <section key={group.pageIndex} className="flex flex-col gap-1">
                      <div className="flex items-center justify-between px-1 text-[11px] font-medium text-[var(--ov-muted)]">
                        <span>{t('pdf_viewer.page_number', { page: pLabel })}</span>
                        <span className="ov-num font-mono text-[10px]">{group.items.length}</span>
                      </div>
                      {group.items.map(({ globalIdx, match }) => {
                        const isActive = globalIdx === activeMatchIdx;
                        return (
                          <button
                            key={globalIdx}
                            type="button"
                            data-testid={`pdf-search-result-${globalIdx}`}
                            data-active={isActive ? 'true' : 'false'}
                            onClick={() => onSelectSearchMatch(globalIdx)}
                            className={`rounded border px-2 py-1.5 text-start text-[11px] leading-relaxed transition-colors ${
                              isActive
                                ? 'border-orange-500 bg-[var(--ov-surface)] text-[var(--ov-fg)]'
                                : 'border-[var(--ov-border-subtle)] text-[var(--ov-muted)] hover:bg-[var(--ov-surface)] hover:text-[var(--ov-fg)]'
                            }`}
                          >
                            <span>{match.snippet_before}</span>
                            <mark className="rounded bg-amber-300/70 px-0.5 font-medium text-neutral-900">
                              {match.snippet_match}
                            </mark>
                            <span>{match.snippet_after}</span>
                          </button>
                        );
                      })}
                    </section>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Drag-to-resize inner edge handle (double-click resets to 256px) */}
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={t('pdf_viewer.sidebar_resize_tooltip')}
        aria-valuenow={sidebarWidth}
        aria-valuemin={MIN_SIDEBAR_WIDTH}
        aria-valuemax={MAX_SIDEBAR_WIDTH}
        title={t('pdf_viewer.sidebar_resize_tooltip')}
        data-testid="pdf-sidebar-resizer"
        onPointerDown={handleResizePointerDown}
        onKeyDown={(e) => {
          const dirSign = tocSide === 'right' ? -1 : 1;
          const step = e.shiftKey ? 48 : 16;
          let next: number | null = null;
          if (e.key === 'ArrowRight') next = sidebarWidth + step * dirSign;
          else if (e.key === 'ArrowLeft') next = sidebarWidth - step * dirSign;
          else if (e.key === 'Home') next = MIN_SIDEBAR_WIDTH;
          else if (e.key === 'End') next = MAX_SIDEBAR_WIDTH;
          if (next === null) return;
          e.preventDefault();
          setSidebarWidth(
            Math.round(Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, next))),
          );
        }}
        onDoubleClick={() => setSidebarWidth(DEFAULT_SIDEBAR_WIDTH)}
        className={`absolute inset-y-0 ${resizerEdgeClass} z-10 w-1.5 cursor-col-resize transition-colors hover:bg-[var(--ov-accent)]/40`}
      />
    </aside>
  );
}
