import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { rewriteEpubResourceUrls } from '../../services/engineClient';
import type { DocBookmarkItem } from '../../types/core';
import type {
  EpubBookInfo,
  EpubChapterAnchorItem,
  EpubSearchHit,
  EpubSidebarTab,
  EpubTocItem,
} from '../../types/epub';
import { BookmarkConfirmButton, BookmarkReviewHeader, type BookmarkReviewActions } from '../../features/bookmarks/BookmarkReview';
import { buildEpubTocTree, type EpubTocTreeNode } from './epubPagination';

import { IconClose } from '../Icons';

const SEARCH_RENDER_BATCH = 200;

function renderHighlightedSnippet(snippet: string, matchText: string): ReactNode {
  if (!matchText) return snippet;
  let idx = snippet.indexOf(matchText);
  if (idx < 0) {
    idx = snippet.toLowerCase().indexOf(matchText.toLowerCase());
  }
  if (idx < 0) return snippet;
  const before = snippet.slice(0, idx);
  const matched = snippet.slice(idx, idx + matchText.length);
  const after = snippet.slice(idx + matchText.length);
  return (
    <>
      {before}
      <mark
        data-testid="epub-snippet-match"
        className="rounded-xs bg-[var(--ov-hit-bg)] px-0.5 text-inherit"
      >
        {matched}
      </mark>
      {after}
    </>
  );
}

interface EpubTocSidebarProps {
  docId: number;
  book: EpubBookInfo;
  fallbackTitle: string;
  activeItem: EpubTocItem | null;
  sidebarTab: EpubSidebarTab;
  onChangeSidebarTab: (tab: EpubSidebarTab) => void;
  bookmarks: DocBookmarkItem[];
  onAddCurrentBookmark?: () => void;
  onSelectBookmark: (item: DocBookmarkItem) => void;
  onDeleteBookmark: (bookmarkId: string) => void;
  bookmarkReview: BookmarkReviewActions;
  searchHits: EpubSearchHit[];
  searchTruncated?: boolean;
  onLoadMoreSearch?: () => void;
  activeSearchHitIndex: number;
  onSelectSearchHit: (hitIndex: number) => void;
  chapterAnchors?: EpubChapterAnchorItem[];
  onSelectChapterAnchor?: (blockIndex: number) => void;
  panelRef: RefObject<HTMLElement | null>;
  onSelectToc: (item: EpubTocItem) => void;
}

export function EpubTocSidebar({
  docId,
  book,
  fallbackTitle,
  activeItem,
  sidebarTab,
  onChangeSidebarTab,
  bookmarks,
  onAddCurrentBookmark,
  onSelectBookmark,
  onDeleteBookmark,
  bookmarkReview,
  searchHits,
  searchTruncated = false,
  onLoadMoreSearch,
  activeSearchHitIndex,
  onSelectSearchHit,
  chapterAnchors = [],
  onSelectChapterAnchor,
  panelRef,
  onSelectToc,
}: EpubTocSidebarProps) {
  const { t } = useTranslation('common');
  const [filterText, setFilterText] = useState('');
  const [collapsedNodes, setCollapsedNodes] = useState<Record<number, boolean>>({});
  const [landmarksOpen, setLandmarksOpen] = useState(false);
  const [loiOpen, setLoiOpen] = useState(false);
  const [lotOpen, setLotOpen] = useState(false);
  const [figuresOpen, setFiguresOpen] = useState(false);
  const [pageJumpQuery, setPageJumpQuery] = useState('');
  const [visibleSearchCount, setVisibleSearchCount] = useState<number>(SEARCH_RENDER_BATCH);
  const navRef = useRef<HTMLElement | null>(null);
  const pendingFocusTabRef = useRef<EpubSidebarTab | null>(null);

  useEffect(() => {
    if (pendingFocusTabRef.current !== sidebarTab) return;
    pendingFocusTabRef.current = null;
    document
      .getElementById(`epub-sidebar-tab-${docId}-${sidebarTab}`)
      ?.focus({ preventScroll: true });
  }, [docId, sidebarTab]);

  useEffect(() => {
    setVisibleSearchCount(SEARCH_RENDER_BATCH);
  }, [searchHits]);

  useEffect(() => {
    if (activeSearchHitIndex >= visibleSearchCount) {
      setVisibleSearchCount(
        Math.min(searchHits.length, activeSearchHitIndex + SEARCH_RENDER_BATCH),
      );
    }
  }, [activeSearchHitIndex, visibleSearchCount, searchHits.length]);

  // Keep the active hit visible when stepping from the search bar.
  useEffect(() => {
    if (sidebarTab !== 'search') return;
    const el = document.querySelector<HTMLElement>(
      `[data-testid="epub-search-hit-list"] [data-search-hit-index="${activeSearchHitIndex}"]`,
    );
    el?.scrollIntoView?.({ block: 'nearest' });
  }, [activeSearchHitIndex, sidebarTab, visibleSearchCount]);
  const coverUrl = book.cover_href
    ? rewriteEpubResourceUrls(`omniview-epub://res/${book.cover_href}`, docId)
    : null;

  const tocTree = useMemo(() => buildEpubTocTree(book.toc), [book.toc]);
  const landmarks = book.landmarks ?? [];
  const listOfIllustrations = book.list_of_illustrations ?? [];
  const listOfTables = book.list_of_tables ?? [];
  const pageList = book.page_list ?? [];
  const filteredPageList = useMemo(() => {
    const q = pageJumpQuery.trim().toLowerCase();
    if (!q) return pageList;
    return pageList.filter((p) => p.title.toLowerCase().includes(q));
  }, [pageList, pageJumpQuery]);

  const searchChapterSummary = useMemo(() => {
    const groups: Array<{ spineIndex: number; title: string; count: number; firstIndex: number }> =
      [];
    const bySpine = new Map<number, number>();
    searchHits.forEach((hit, idx) => {
      const existingIdx = bySpine.get(hit.spine_index);
      if (existingIdx !== undefined) {
        groups[existingIdx].count += 1;
      } else {
        bySpine.set(hit.spine_index, groups.length);
        groups.push({
          spineIndex: hit.spine_index,
          title: hit.chapter_title,
          count: 1,
          firstIndex: idx,
        });
      }
    });
    return groups;
  }, [searchHits]);

  const filteredToc = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return book.toc;
    return book.toc.filter((item) => item.title.toLowerCase().includes(q));
  }, [book.toc, filterText]);

  const handlePageJumpSubmit = () => {
    const q = pageJumpQuery.trim().toLowerCase();
    if (!q || pageList.length === 0) return;
    const exact = pageList.find((p) => p.title.trim().toLowerCase() === q);
    const partial = exact ?? pageList.find((p) => p.title.toLowerCase().includes(q));
    if (partial) {
      onSelectToc(partial);
      setPageJumpQuery('');
    }
  };

  const renderTreeNodes = (nodes: EpubTocTreeNode[]) =>
    nodes.map((node) => {
      const hasChildren = node.children.length > 0;
      const isCollapsed = Boolean(collapsedNodes[node.index]);
      const active = node.item === activeItem;
      return (
        <li key={`${node.item.spine_index}-${node.item.fragment ?? ''}-${node.index}`}>
          <div
            className="flex items-center gap-0.5"
            style={{ paddingInlineStart: `${Math.max(0, node.item.level - 1) * 12 + 4}px` }}
          >
            {hasChildren ? (
              <button
                type="button"
                data-testid={`epub-toc-node-toggle-${node.index}`}
                aria-expanded={!isCollapsed}
                aria-label={t(isCollapsed ? 'epub_viewer.toc_expand' : 'epub_viewer.toc_collapse')}
                onClick={() =>
                  setCollapsedNodes((prev) => ({ ...prev, [node.index]: !prev[node.index] }))
                }
                className="ov-btn-ghost h-5 w-5 shrink-0 justify-center p-0 text-[10px] text-[var(--ov-muted)]"
              >
                <span className="ov-dir-glyph" aria-hidden="true">{isCollapsed ? '▸' : '▾'}</span>
              </button>
            ) : (
              <span className="inline-block w-5 shrink-0" aria-hidden="true" />
            )}
            <button
              type="button"
              aria-current={active ? 'location' : undefined}
              onClick={() => onSelectToc(node.item)}
              className={`min-w-0 flex-1 rounded px-1.5 py-1 text-start wrap-anywhere transition-colors hover:bg-[var(--ov-surface)] ${
                active
                  ? 'bg-[var(--ov-accent-soft)] font-medium text-[var(--ov-fg)]'
                  : 'text-[var(--ov-muted)] hover:text-[var(--ov-fg)]'
              }`}
            >
              {node.item.title}
            </button>
          </div>
          {hasChildren && !isCollapsed && (
            <ul className="flex flex-col gap-0.5">{renderTreeNodes(node.children)}</ul>
          )}
        </li>
      );
    });

  return (
    <aside
      ref={panelRef}
      id={`epub-toc-${docId}`}
      data-testid="epub-toc-sidebar"
      aria-label={t('epub_viewer.toc_heading')}
      className="ov-md-toc-panel flex min-h-0 min-w-0 shrink-0 flex-col bg-[var(--ov-chrome)] text-xs"
    >
      <div className="flex items-start gap-2.5 border-b border-[var(--ov-border-subtle)] px-3 pb-2.5 pt-2.5 ps-8">
        {coverUrl && (
          <img
            src={coverUrl}
            alt={book.title || fallbackTitle}
            className="h-14 w-10 shrink-0 rounded border border-[var(--ov-border-subtle)] object-cover"
          />
        )}
        <div className="min-w-0 flex-1 wrap-anywhere">
          <div className="font-medium text-[var(--ov-fg)]">{book.title || fallbackTitle}</div>
          {book.author && <div className="mt-0.5 text-[var(--ov-muted)]">{book.author}</div>}
          {book.publisher && (
            <div className="mt-0.5 text-[11px] text-[var(--ov-muted)]">{book.publisher}</div>
          )}
        </div>
      </div>

      {/* Sidebar Section Tabs: Contents / Bookmarks / Search */}
      <div
        role="tablist"
        aria-label={t('epub_viewer.toc_heading')}
        onKeyDown={(e) => {
          const order: EpubSidebarTab[] = ['toc', 'bookmarks', 'search'];
          const curIdx = order.indexOf(sidebarTab);
          let nextIdx: number | null = null;
          if (e.key === 'ArrowRight') nextIdx = (curIdx + 1) % order.length;
          else if (e.key === 'ArrowLeft') nextIdx = (curIdx - 1 + order.length) % order.length;
          else if (e.key === 'Home') nextIdx = 0;
          else if (e.key === 'End') nextIdx = order.length - 1;
          if (nextIdx === null) return;
          e.preventDefault();
          const nextTab = order[nextIdx];
          pendingFocusTabRef.current = nextTab;
          onChangeSidebarTab(nextTab);
        }}
        className="flex items-center gap-1 border-b border-[var(--ov-border-subtle)] px-2 py-1.5"
      >
        <button
          type="button"
          role="tab"
          id={`epub-sidebar-tab-${docId}-toc`}
          aria-selected={sidebarTab === 'toc'}
          aria-controls={`epub-sidebar-panel-${docId}-toc`}
          tabIndex={sidebarTab === 'toc' ? 0 : -1}
          data-testid="epub-sidebar-tab-toc"
          onClick={() => onChangeSidebarTab('toc')}
          className={`ov-seg-item flex-1 truncate text-[11px] ${
            sidebarTab === 'toc' ? 'ov-seg-item-active' : ''
          }`}
        >
          {t('epub_viewer.toc_heading')}
        </button>
        <button
          type="button"
          role="tab"
          id={`epub-sidebar-tab-${docId}-bookmarks`}
          aria-selected={sidebarTab === 'bookmarks'}
          aria-controls={`epub-sidebar-panel-${docId}-bookmarks`}
          tabIndex={sidebarTab === 'bookmarks' ? 0 : -1}
          data-testid="epub-sidebar-tab-bookmarks"
          onClick={() => onChangeSidebarTab('bookmarks')}
          className={`ov-seg-item flex-1 truncate text-[11px] ${
            sidebarTab === 'bookmarks' ? 'ov-seg-item-active' : ''
          }`}
        >
          {t('epub_viewer.sidebar_bookmarks')} ({bookmarks.length})
        </button>
        <button
          type="button"
          role="tab"
          id={`epub-sidebar-tab-${docId}-search`}
          aria-selected={sidebarTab === 'search'}
          aria-controls={`epub-sidebar-panel-${docId}-search`}
          tabIndex={sidebarTab === 'search' ? 0 : -1}
          data-testid="epub-sidebar-tab-search"
          onClick={() => onChangeSidebarTab('search')}
          className={`ov-seg-item flex-1 truncate text-[11px] ${
            sidebarTab === 'search' ? 'ov-seg-item-active' : ''
          }`}
        >
          {t('epub_viewer.sidebar_search')} ({searchHits.length})
        </button>
      </div>

      {sidebarTab === 'toc' && (
        <div
          role="tabpanel"
          id={`epub-sidebar-panel-${docId}-toc`}
          aria-labelledby={`epub-sidebar-tab-${docId}-toc`}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="flex items-center gap-1 border-b border-[var(--ov-border-subtle)] px-2 py-1.5">
            {book.toc.length >= 4 && (
              <input
                type="text"
                data-testid="epub-toc-filter-input"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                placeholder={t('epub_viewer.toc_filter_placeholder')}
                className="ov-input h-6 min-w-0 flex-1 text-[11px]"
              />
            )}
            <button
              type="button"
              data-testid="epub-toc-locate-btn"
              title={t('epub_viewer.toc_locate_active')}
              aria-label={t('epub_viewer.toc_locate_active')}
              onClick={() => {
                setCollapsedNodes({});
                setFilterText('');
                window.setTimeout(() => {
                  const activeEl = navRef.current?.querySelector<HTMLElement>('[aria-current="location"]');
                  activeEl?.scrollIntoView?.({ block: 'center' });
                }, 0);
              }}
              className="ov-btn-ghost h-6 shrink-0 border border-[var(--ov-border-subtle)] px-1.5 text-[10px]"
            >
              ◎
            </button>
          </div>

          <nav ref={navRef} className="min-h-0 flex-1 overflow-y-auto p-2">
            {landmarks.length > 0 && !filterText.trim() && (
              <div
                data-testid="epub-landmarks-section"
                className="mb-2 rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)]"
              >
                <button
                  type="button"
                  data-testid="epub-landmarks-toggle"
                  aria-expanded={landmarksOpen}
                  onClick={() => setLandmarksOpen((o) => !o)}
                  className="flex w-full items-center justify-between px-2 py-1 text-[11px] font-medium text-[var(--ov-muted)] hover:text-[var(--ov-fg)]"
                >
                  <span>{t('epub_viewer.landmarks_heading')}</span>
                  <span className="ov-dir-glyph" aria-hidden="true">{landmarksOpen ? '▾' : '▸'}</span>
                </button>
                {landmarksOpen && (
                  <ul className="flex flex-wrap gap-1 border-t border-[var(--ov-border-subtle)] p-1.5">
                    {landmarks.map((lm, i) => (
                      <li key={`${lm.href}-${lm.fragment ?? ''}-${i}`}>
                        <button
                          type="button"
                          onClick={() => onSelectToc(lm)}
                          className="rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ov-fg)] hover:bg-[var(--ov-surface-hover)]"
                        >
                          {lm.title}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {[
              {
                items: listOfIllustrations,
                open: loiOpen,
                setOpen: setLoiOpen,
                heading: t('epub_viewer.loi_heading'),
                testid: 'epub-loi',
              },
              {
                items: listOfTables,
                open: lotOpen,
                setOpen: setLotOpen,
                heading: t('epub_viewer.lot_heading'),
                testid: 'epub-lot',
              },
            ]
              .filter((sec) => sec.items.length > 0 && !filterText.trim())
              .map((sec) => (
                <div
                  key={sec.testid}
                  data-testid={`${sec.testid}-section`}
                  className="mb-2 rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)]"
                >
                  <button
                    type="button"
                    data-testid={`${sec.testid}-toggle`}
                    aria-expanded={sec.open}
                    onClick={() => sec.setOpen((o) => !o)}
                    className="flex w-full items-center justify-between px-2 py-1 text-[11px] font-medium text-[var(--ov-muted)] hover:text-[var(--ov-fg)]"
                  >
                    <span className="min-w-0 truncate">
                      {sec.heading} ({sec.items.length})
                    </span>
                    <span className="ov-dir-glyph shrink-0" aria-hidden="true">{sec.open ? '▾' : '▸'}</span>
                  </button>
                  {sec.open && (
                    <ul className="flex max-h-40 flex-col gap-0.5 overflow-y-auto border-t border-[var(--ov-border-subtle)] p-1.5">
                      {sec.items.map((item, i) => (
                        <li key={`${item.href}-${item.fragment ?? ''}-${i}`}>
                          <button
                            type="button"
                            onClick={() => onSelectToc(item)}
                            style={{
                              paddingInlineStart: `${Math.max(0, item.level - 1) * 12 + 8}px`,
                            }}
                            className="w-full rounded py-0.5 pe-2 text-start text-[11px] wrap-anywhere text-[var(--ov-fg)] hover:bg-[var(--ov-surface-hover)]"
                          >
                            {item.title}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}

            {pageList.length > 0 && !filterText.trim() && (
              <div
                data-testid="epub-pagelist-section"
                className="mb-2 flex items-center gap-1 rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] px-1.5 py-1"
              >
                <span className="shrink-0 text-[10px] text-[var(--ov-muted)]">
                  {t('epub_viewer.page_list_heading')}
                </span>
                <input
                  type="text"
                  data-testid="epub-pagelist-input"
                  list={`epub-pagelist-opts-${docId}`}
                  value={pageJumpQuery}
                  onChange={(e) => setPageJumpQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handlePageJumpSubmit();
                    }
                  }}
                  placeholder={t('epub_viewer.page_jump_placeholder')}
                  className="ov-input h-5 min-w-0 flex-1 text-[11px]"
                />
                <datalist id={`epub-pagelist-opts-${docId}`}>
                  {filteredPageList.map((p, idx) => (
                    <option key={`${p.title}-${idx}`} value={p.title} />
                  ))}
                </datalist>
              </div>
            )}

            {chapterAnchors.length > 0 && onSelectChapterAnchor && !filterText.trim() && (
              <div
                data-testid="epub-figures-section"
                className="mb-2 rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)]"
              >
                <button
                  type="button"
                  data-testid="epub-figures-toggle"
                  aria-expanded={figuresOpen}
                  onClick={() => setFiguresOpen((o) => !o)}
                  className="flex w-full items-center justify-between px-2 py-1 text-[11px] font-medium text-[var(--ov-muted)] hover:text-[var(--ov-fg)]"
                >
                  <span className="min-w-0 truncate">
                    {t('epub_viewer.figures_heading')} ({chapterAnchors.length})
                  </span>
                  <span className="ov-dir-glyph shrink-0" aria-hidden="true">{figuresOpen ? '▾' : '▸'}</span>
                </button>
                {figuresOpen && (
                  <ul className="flex max-h-40 flex-col gap-0.5 overflow-y-auto border-t border-[var(--ov-border-subtle)] p-1.5">
                    {chapterAnchors.map((anc) => (
                      <li key={anc.id}>
                        <button
                          type="button"
                          onClick={() => onSelectChapterAnchor(anc.blockIndex)}
                          className="w-full rounded px-1.5 py-0.5 text-start text-[11px] wrap-anywhere text-[var(--ov-fg)] hover:bg-[var(--ov-surface-hover)]"
                        >
                          {anc.label}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {filterText.trim() ? (
              <ul className="flex flex-col gap-0.5">
                {filteredToc.map((item, idx) => {
                  const active = item === activeItem;
                  return (
                    <li key={`${item.spine_index}-${item.fragment ?? ''}-${idx}`}>
                      <button
                        type="button"
                        aria-current={active ? 'location' : undefined}
                        onClick={() => onSelectToc(item)}
                        style={{ paddingInlineStart: `${Math.max(0, item.level - 1) * 12 + 8}px` }}
                        className={`w-full rounded py-1 pe-2 text-start wrap-anywhere transition-colors hover:bg-[var(--ov-surface)] ${
                          active
                            ? 'bg-[var(--ov-accent-soft)] font-medium text-[var(--ov-fg)]'
                            : 'text-[var(--ov-muted)] hover:text-[var(--ov-fg)]'
                        }`}
                      >
                        {item.title}
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <ul className="flex flex-col gap-0.5">{renderTreeNodes(tocTree)}</ul>
            )}
          </nav>
        </div>
      )}

      {sidebarTab === 'bookmarks' && (
        <div
          role="tabpanel"
          id={`epub-sidebar-panel-${docId}-bookmarks`}
          aria-labelledby={`epub-sidebar-tab-${docId}-bookmarks`}
          data-testid="epub-bookmarks-panel"
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="border-b border-[var(--ov-border-subtle)] p-2">
            <button
              type="button"
              data-testid="epub-add-bookmark-btn"
              disabled={!onAddCurrentBookmark}
              onClick={onAddCurrentBookmark}
              className="ov-btn-ghost w-full justify-center border border-[var(--ov-border)] bg-[var(--ov-bg)] py-1 text-[11px]"
            >
              + {t('epub_viewer.bookmark_add')}
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {bookmarks.length === 0 ? (
              <div className="px-2 py-4 text-center text-[11px] text-[var(--ov-muted)]">
                {t('epub_viewer.bookmarks_empty')}
              </div>
            ) : (
              [bookmarks.filter((b) => !b.needs_review), bookmarks.filter((b) => b.needs_review)].map((group, part) => group.length > 0 && (
              <div key={part}>
              {part === 1 && (
                <BookmarkReviewHeader count={group.length} disabled={!onAddCurrentBookmark} onClear={bookmarkReview.clear} />
              )}
              <ul className="flex flex-col gap-1">
                {group.map((bm) => (
                  <li
                    key={bm.id}
                    className="group flex items-start gap-1 rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] p-1.5"
                  >
                    <button
                      type="button"
                      onClick={() => onSelectBookmark(bm)}
                      className="min-w-0 flex-1 text-start wrap-anywhere"
                    >
                      <div className="font-medium text-[var(--ov-fg)]">{bm.title}</div>
                      {bm.preview && (
                        <div className="mt-0.5 text-[11px] text-[var(--ov-muted)]">
                          {bm.preview}
                        </div>
                      )}
                    </button>
                    {bm.needs_review && (
                      <BookmarkConfirmButton id={bm.id} disabled={!onAddCurrentBookmark} onConfirm={bookmarkReview.confirm} />
                    )}
                    <button
                      type="button"
                      aria-label={t('epub_viewer.bookmark_delete')}
                      onClick={() => onDeleteBookmark(bm.id)}
                      className="ov-btn-ghost h-5 shrink-0 px-1 text-[10px] text-[var(--ov-muted)] hover:text-[var(--ov-danger)]"
                    >
                      <IconClose size={11} />
                    </button>
                  </li>
                ))}
              </ul>
              </div>
              ))
            )}
          </div>
        </div>
      )}

      {sidebarTab === 'search' && (
        <div
          role="tabpanel"
          id={`epub-sidebar-panel-${docId}-search`}
          aria-labelledby={`epub-sidebar-tab-${docId}-search`}
          data-testid="epub-search-results-panel"
          className="min-h-0 flex-1 overflow-y-auto p-2"
        >
          {searchHits.length === 0 ? (
            <div className="px-2 py-4 text-center text-[11px] text-[var(--ov-muted)]">
              {t('epub_viewer.search_empty')}
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {searchChapterSummary.length > 1 && (
                <div
                  data-testid="epub-search-chapter-summary"
                  className="flex flex-wrap gap-1 border-b border-[var(--ov-border-subtle)] pb-1.5"
                >
                  {searchChapterSummary.map((grp) => (
                    <button
                      key={grp.spineIndex}
                      type="button"
                      onClick={() => onSelectSearchHit(grp.firstIndex)}
                      className="max-w-full truncate rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] px-1.5 py-0.5 text-[10px] text-[var(--ov-muted)] hover:border-[var(--ov-fg)] hover:text-[var(--ov-fg)]"
                    >
                      {grp.title} ({grp.count})
                    </button>
                  ))}
                </div>
              )}
              <ul
                data-testid="epub-search-hit-list"
                className="flex flex-col gap-1"
                onKeyDown={(e) => {
                  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
                  const buttons = Array.from(
                    e.currentTarget.querySelectorAll<HTMLButtonElement>('[data-search-hit-index]'),
                  );
                  if (buttons.length === 0) return;
                  const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
                  const next =
                    e.key === 'Home'
                      ? 0
                      : e.key === 'End'
                        ? buttons.length - 1
                        : Math.min(
                            buttons.length - 1,
                            Math.max(0, current + (e.key === 'ArrowDown' ? 1 : -1)),
                          );
                  e.preventDefault();
                  buttons[next]?.focus();
                }}
              >
                {searchHits.slice(0, visibleSearchCount).map((hit, idx) => {
                  const active = idx === activeSearchHitIndex;
                  return (
                    <li key={`${hit.spine_index}-${hit.block_index}-${hit.occurrence_in_block}-${idx}`}>
                      <button
                        type="button"
                        data-search-hit-index={idx}
                        aria-current={active || undefined}
                        onClick={() => onSelectSearchHit(idx)}
                        className={`w-full rounded border p-1.5 text-start wrap-anywhere transition-colors ${
                          active
                            ? 'border-[var(--ov-fg)] bg-[var(--ov-accent-soft)]'
                            : 'border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] hover:bg-[var(--ov-surface)]'
                        }`}
                      >
                        <div className="text-[10px] font-medium text-[var(--ov-muted)]">
                          {hit.chapter_title}
                        </div>
                        <div className="mt-0.5 text-[11px] text-[var(--ov-fg)]">
                          {renderHighlightedSnippet(hit.snippet, hit.match_text)}
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
              {visibleSearchCount < searchHits.length && (
                <button
                  type="button"
                  data-testid="epub-search-show-more-rendered"
                  onClick={() => setVisibleSearchCount((c) => c + SEARCH_RENDER_BATCH)}
                  className="ov-btn-ghost w-full justify-center border border-[var(--ov-border)] bg-[var(--ov-bg)] py-1 text-[11px]"
                >
                  {t('epub_viewer.search_load_more')}
                </button>
              )}
              {searchTruncated && onLoadMoreSearch && (
                <button
                  type="button"
                  data-testid="epub-search-load-more-btn"
                  onClick={onLoadMoreSearch}
                  className="ov-btn-ghost w-full justify-center border border-[var(--ov-border)] bg-[var(--ov-bg)] py-1 text-[11px]"
                >
                  {t('epub_viewer.search_load_more')}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
