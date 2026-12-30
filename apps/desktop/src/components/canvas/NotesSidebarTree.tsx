import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type {
  NotePageSummary,
  NoteSectionSummary,
  NotebookSummary,
  NotesSearchHit,
  NotesTrashItem,
  NotesTreeSnapshot,
} from '../../generated/core';
import { useModalFocusTrap } from '../../utils/focusTrap';
import { usePointerDrag } from '../../hooks/usePointerDrag';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import { ContextMenu, MenuGroup } from '../ContextMenu';
import {
  IconClose,
  IconCopy,
  IconExport,
  IconNotebook,
  IconPencil,
  IconPlus,
  IconRotateCcw,
  IconSearch,
  IconSplitPane,
  IconTrash,
} from '../Icons';

export interface NotesSidebarTreeProps {
  tree: NotesTreeSnapshot;
  activePageId: string | null;
  busy?: boolean;
  onSelectPage: (pageId: string) => void;
  onOpenPageInNewTab?: (pageId: string) => void;
  onCreateNotebook: (title: string) => void;
  onRenameNotebook: (nb: NotebookSummary, title: string) => void;
  onDeleteNotebook: (nb: NotebookSummary) => void;
  onExportNotebookOvnote?: (nb: NotebookSummary) => void;
  onExportNotebookMarkdown?: (nb: NotebookSummary) => void;
  onImportOvnote?: () => void;
  onCreateSection: (notebookId: string, title: string) => void;
  onRenameSection: (sec: NoteSectionSummary, title: string) => void;
  onDeleteSection: (sec: NoteSectionSummary) => void;
  onReorderSections?: (notebookId: string, orderedIds: string[]) => void;
  onMoveSection?: (sectionId: string, targetNotebookId: string) => void;
  onCreatePage: (sectionId: string, title: string) => void;
  onRenamePage: (page: NotePageSummary, title: string) => void;
  onDeletePage: (page: NotePageSummary) => void;
  onReorderPages?: (sectionId: string, orderedIds: string[]) => void;
  onMovePage?: (pageId: string, targetSectionId: string) => void;
  onDuplicatePage?: (page: NotePageSummary) => void;
  onSearchNotebook?: (notebookId: string | null, query: string) => Promise<NotesSearchHit[]>;
  onSelectSearchHit?: (hit: NotesSearchHit) => void;
  onLoadTrash?: () => Promise<NotesTrashItem[]>;
  onRestoreTrashItem?: (item: NotesTrashItem) => Promise<void>;
  onEmptyTrash?: () => Promise<void>;
}

type EditingTarget =
  | { kind: 'notebook'; id: string; value: string }
  | { kind: 'section'; id: string; value: string }
  | { kind: 'page'; id: string; value: string };

type PendingDelete =
  | { kind: 'notebook'; item: NotebookSummary }
  | { kind: 'section'; item: NoteSectionSummary }
  | { kind: 'page'; item: NotePageSummary };

const SECTION_ACCENTS = [
  '#3b82f6',
  '#10b981',
  '#f59e0b',
  '#ec4899',
  '#8b5cf6',
  '#06b6d4',
] as const;

function sectionAccentColor(index: number): string {
  return SECTION_ACCENTS[index % SECTION_ACCENTS.length]!;
}

function formatPageTimestamp(updatedAt: number, locale: string): string {
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return '';
  try {
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
    }).format(new Date(updatedAt));
  } catch {
    return '';
  }
}

export function NotesSidebarTree({
  tree,
  activePageId,
  busy = false,
  onSelectPage,
  onOpenPageInNewTab,
  onCreateNotebook,
  onRenameNotebook,
  onDeleteNotebook,
  onExportNotebookOvnote,
  onExportNotebookMarkdown,
  onImportOvnote,
  onCreateSection,
  onRenameSection,
  onDeleteSection,
  onReorderSections,
  onMoveSection,
  onCreatePage,
  onRenamePage,
  onDeletePage,
  onReorderPages,
  onMovePage,
  onDuplicatePage,
  onSearchNotebook,
  onSelectSearchHit,
  onLoadTrash,
  onRestoreTrashItem,
  onEmptyTrash,
}: NotesSidebarTreeProps) {
  const { t, i18n } = useTranslation('common');
  const [selectedNotebookId, setSelectedNotebookId] = useState<string | null>(null);
  const [selectedSectionId, setSelectedSectionId] = useState<string | null>(null);
  const [editing, setEditing] = useState<EditingTarget | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchAllNotebooks, setSearchAllNotebooks] = useState(false);
  const [searchHits, setSearchHits] = useState<NotesSearchHit[] | null>([]);
  const [searching, setSearching] = useState(false);
  const prevActivePageIdRef = useRef<string | null>(null);
  const [trashOpen, setTrashOpen] = useState(false);
  const [trashItems, setTrashItems] = useState<NotesTrashItem[]>([]);
  const [trashStatus, setTrashStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [trashRestoreFailed, setTrashRestoreFailed] = useState(false);
  const trashRequestRef = useRef(0);
  const [emptyTrash, setEmptyTrash] = useState<'idle' | 'confirm' | 'busy' | 'failed'>('idle');
  const startDrag = usePointerDrag();
  const treeRef = useRef<HTMLElement>(null);
  const currentTree = useRef(tree);
  currentTree.current = tree;
  const trashDialogRef = useRef<HTMLDivElement>(null);
  const trashCloseBtnRef = useRef<HTMLButtonElement>(null);
  const trashTitleId = useId();
  useModalFocusTrap(trashOpen, trashDialogRef, trashCloseBtnRef);
  const [exportMenuState, setExportMenuState] = useState<{
    notebook: NotebookSummary;
    top: number;
    left: number;
  } | null>(null);
  const [treeCtxMenu, setTreeCtxMenu] = useState<
    | { kind: 'notebook'; item: NotebookSummary; x: number; y: number }
    | { kind: 'section'; item: NoteSectionSummary; x: number; y: number }
    | { kind: 'page'; item: NotePageSummary; x: number; y: number }
    | null
  >(null);
  const treeCtxMenuRef = useRef<HTMLDivElement>(null);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const confirmDialogRef = useRef<HTMLDivElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const confirmTitleId = useId();
  useModalFocusTrap(Boolean(pendingDelete), confirmDialogRef, cancelBtnRef);

  // Sync active notebook/section only when the active page changes (or selection vanishes).
  useEffect(() => {
    if (!activePageId) return;
    const activePageChanged = prevActivePageIdRef.current !== activePageId;
    const selectionMissing =
      (selectedNotebookId !== null && !tree.notebooks.some((n) => n.id === selectedNotebookId)) ||
      (selectedSectionId !== null && !tree.sections.some((s) => s.id === selectedSectionId));
    if (!activePageChanged && !selectionMissing) return;
    const activePage = tree.pages.find((p) => p.id === activePageId);
    if (!activePage) return;
    const sec = tree.sections.find((s) => s.id === activePage.section_id);
    if (sec) {
      prevActivePageIdRef.current = activePageId;
      setSelectedSectionId(sec.id);
      setSelectedNotebookId(sec.notebook_id);
    }
  }, [activePageId, selectedNotebookId, selectedSectionId, tree.notebooks, tree.pages, tree.sections]);

  const activeNotebook = useMemo(() => {
    if (selectedNotebookId) {
      const found = tree.notebooks.find((n) => n.id === selectedNotebookId);
      if (found) return found;
    }
    return tree.notebooks[0] ?? null;
  }, [selectedNotebookId, tree.notebooks]);

  const visibleSections = useMemo(() => {
    if (!activeNotebook) return [] as NoteSectionSummary[];
    return tree.sections.filter((s) => s.notebook_id === activeNotebook.id);
  }, [activeNotebook, tree.sections]);

  const activeSection = useMemo(() => {
    if (selectedSectionId) {
      const found = visibleSections.find((s) => s.id === selectedSectionId);
      if (found) return found;
    }
    return visibleSections[0] ?? null;
  }, [selectedSectionId, visibleSections]);

  const visiblePages = useMemo(() => {
    if (!activeSection) return [] as NotePageSummary[];
    return tree.pages.filter((p) => p.section_id === activeSection.id);
  }, [activeSection, tree.pages]);

  useEffect(() => {
    if (!exportMenuState) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (!exportMenuRef.current?.contains(ev.target as Node)) {
        setExportMenuState(null);
      }
    };
    const onScrollOrResize = () => setExportMenuState(null);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', onScrollOrResize);
    const unregister = registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setExportMenuState(null);
      return true;
    });
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', onScrollOrResize);
      unregister();
    };
  }, [exportMenuState]);

  useEffect(() => {
    if (!pendingDelete) return;
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      setPendingDelete(null);
      return true;
    });
  }, [pendingDelete]);

  useEffect(() => {
    if (!trashOpen) return;
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      setTrashOpen(false);
      return true;
    });
  }, [trashOpen]);

  const activeNotebookId = activeNotebook?.id ?? null;
  useEffect(() => {
    const q = searchQuery.trim();
    const scopeNotebookId = searchAllNotebooks ? null : activeNotebookId;
    if (!q || (!searchAllNotebooks && !activeNotebookId) || !onSearchNotebook) {
      setSearchHits([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      setSearching(true);
      void onSearchNotebook(scopeNotebookId, q)
        .then((hits) => {
          if (!cancelled) setSearchHits(hits);
        })
        .catch(() => {
          if (!cancelled) setSearchHits(null);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeNotebookId, onSearchNotebook, searchAllNotebooks, searchQuery]);

  const loadTrash = () => {
    if (!onLoadTrash) return;
    // Only the latest request may fill the list; an older one can answer after it.
    const request = ++trashRequestRef.current;
    setTrashStatus('loading');
    setTrashRestoreFailed(false);
    void onLoadTrash().then(
      (items) => {
        if (request !== trashRequestRef.current) return;
        setTrashItems(items);
        setTrashStatus('ready');
      },
      () => {
        if (request === trashRequestRef.current) setTrashStatus('failed');
      },
    );
  };

  const openTrashModal = () => {
    if (!onLoadTrash) return;
    setTrashOpen(true);
    setEmptyTrash('idle');
    loadTrash();
  };

  const restoreTrashItem = (item: NotesTrashItem) => {
    if (!onRestoreTrashItem) return;
    setTrashRestoreFailed(false);
    void onRestoreTrashItem(item).then(
      () => {
        setTrashItems((prev) => prev.filter((x) => !(x.kind === item.kind && x.id === item.id)));
        trashCloseBtnRef.current?.focus();
      },
      () => setTrashRestoreFailed(true),
    );
  };

  const handleReorder = (
    ids: string[],
    movingId: string,
    targetId: string,
    apply: (ordered: string[]) => void,
  ) => {
    const fromIdx = ids.indexOf(movingId);
    const toIdx = ids.indexOf(targetId);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;
    const next = [...ids];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved!);
    apply(next);
  };

  const dragItem = (event: React.PointerEvent<HTMLElement>, kind: 'section' | 'page', id: string) => {
    if (busy || editing) return;
    startDrag(event, () => hit => {
      const target = hit.closest<HTMLElement>('[data-note-section],[data-note-page]');
      if (!target || !treeRef.current?.contains(target) || currentTree.current !== tree) return null;
      const { noteSection, notePage } = target.dataset;
      if (kind === 'page' && noteSection && onMovePage && noteSection !== activeSection?.id) {
        return { target, effect: 'move', commit: () => onMovePage(id, noteSection) };
      }
      if (kind === 'section' && noteSection && noteSection !== id && onReorderSections && activeNotebook) {
        return { target, effect: 'move', commit: () => handleReorder(visibleSections.map(s => s.id),
          id, noteSection, order => onReorderSections(activeNotebook.id, order)) };
      }
      if (kind === 'page' && notePage && notePage !== id && onReorderPages && activeSection) {
        return { target, effect: 'move', commit: () => handleReorder(visiblePages.map(p => p.id),
          id, notePage, order => onReorderPages(activeSection.id, order)) };
      }
      return null;
    });
  };

  const confirmEmptyTrash = () => {
    if (!onEmptyTrash || emptyTrash === 'busy') return;
    setEmptyTrash('busy');
    void onEmptyTrash().then(
      () => {
        // A list requested before this point may still hold what is now gone.
        trashRequestRef.current += 1;
        setTrashItems([]);
        setTrashStatus('ready');
        setEmptyTrash('idle');
        trashCloseBtnRef.current?.focus();
      },
      () => setEmptyTrash('failed'),
    );
  };

  const executeDelete = () => {
    if (!pendingDelete) return;
    const target = pendingDelete;
    setPendingDelete(null);
    if (target.kind === 'notebook') onDeleteNotebook(target.item);
    else if (target.kind === 'section') onDeleteSection(target.item);
    else onDeletePage(target.item);
  };

  const commitRename = () => {
    if (!editing) return;
    const trimmed = editing.value.trim();
    if (!trimmed) {
      setEditing(null);
      return;
    }
    if (editing.kind === 'notebook') {
      const target = tree.notebooks.find((n) => n.id === editing.id);
      if (target && target.title !== trimmed) onRenameNotebook(target, trimmed);
    } else if (editing.kind === 'section') {
      const target = tree.sections.find((s) => s.id === editing.id);
      if (target && target.title !== trimmed) onRenameSection(target, trimmed);
    } else {
      const target = tree.pages.find((p) => p.id === editing.id);
      if (target && target.title !== trimmed) onRenamePage(target, trimmed);
    }
    setEditing(null);
  };

  const isEditingActiveNb =
    Boolean(activeNotebook) && editing?.kind === 'notebook' && editing.id === activeNotebook!.id;

  return (
    <aside
      ref={treeRef}
      data-testid="notes-sidebar-tree"
      className="flex min-h-0 w-60 shrink-0 flex-col overflow-hidden border-e border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)]/85 text-xs"
    >
      {/* OneNote-style Notebook switcher & actions */}
      <div className="flex shrink-0 flex-col gap-1.5 border-b border-[var(--ov-border-subtle)] px-2.5 py-2.5">
        <div
          onContextMenu={(e) => {
            if (!activeNotebook) return;
            e.preventDefault();
            e.stopPropagation();
            setTreeCtxMenu({ kind: 'notebook', item: activeNotebook, x: e.clientX, y: e.clientY });
          }}
          className="group flex min-w-0 items-center gap-1.5"
        >
          <IconNotebook size={15} className="shrink-0 text-[var(--ov-muted)]" />
          {isEditingActiveNb ? (
            <input
              autoFocus
              onFocus={(e) => e.currentTarget.select()}
              aria-label={t('notes.rename')}
              value={editing!.value}
              onChange={(e) => setEditing({ ...editing!, value: e.target.value })}
              onBlur={commitRename}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Enter') commitRename();
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  setEditing(null);
                }
              }}
              className="min-w-0 flex-1 rounded-md border border-[var(--ov-border)] bg-[var(--ov-bg)] px-1.5 py-0.5 text-xs font-semibold text-[var(--ov-fg)]"
            />
          ) : tree.notebooks.length > 1 && activeNotebook ? (
            <select
              aria-label={t('notes.open_canvas')}
              value={activeNotebook.id}
              onChange={(e) => {
                const nbId = e.target.value;
                setSelectedNotebookId(nbId);
                const firstSec = tree.sections.find((s) => s.notebook_id === nbId);
                setSelectedSectionId(firstSec?.id ?? null);
                const firstPage = firstSec
                  ? tree.pages.find((p) => p.section_id === firstSec.id)
                  : undefined;
                if (firstPage) onSelectPage(firstPage.id);
              }}
              className="min-w-0 flex-1 cursor-pointer truncate rounded-md border border-transparent bg-transparent py-0.5 text-[13px] font-semibold text-[var(--ov-fg)] outline-none hover:bg-[var(--ov-surface)]"
            >
              {tree.notebooks.map((nb) => (
                <option key={nb.id} value={nb.id}>
                  {nb.title}
                </option>
              ))}
            </select>
          ) : (
            <span
              className="min-w-0 flex-1 truncate text-[13px] font-semibold text-[var(--ov-fg)]"
              title={activeNotebook?.title ?? t('notes.open_canvas')}
            >
              {activeNotebook?.title ?? t('notes.open_canvas')}
            </span>
          )}
          <div className="flex shrink-0 items-center gap-0.5">
            {onImportOvnote && (
              <button
                type="button"
                data-testid="notes-import-ovnote-btn"
                disabled={busy}
                aria-label={t('notes.import_ovnote')}
                title={t('notes.import_ovnote')}
                onClick={onImportOvnote}
                className="ov-btn-ghost inline-flex h-6 w-6 shrink-0 items-center justify-center px-0!"
              >
                <IconExport size={13} className="rotate-180" />
              </button>
            )}
            <button
              type="button"
              data-testid="notes-new-notebook-btn"
              disabled={busy}
              aria-label={t('notes.new_notebook')}
              title={t('notes.new_notebook')}
              onClick={() => onCreateNotebook(t('notes.default_notebook'))}
              className="ov-btn-ghost inline-flex h-6 w-6 shrink-0 items-center justify-center px-0!"
            >
              <IconPlus size={14} />
            </button>
          </div>
        </div>

        {activeNotebook && !isEditingActiveNb && (
          <div className="flex min-w-0 items-center gap-0.5">
            <button
              type="button"
              aria-label={t('notes.rename')}
              title={t('notes.rename')}
              onClick={() =>
                setEditing({ kind: 'notebook', id: activeNotebook.id, value: activeNotebook.title })
              }
              className="ov-btn-ghost h-6 shrink-0 gap-1 px-1.5 text-[11px] text-[var(--ov-muted)] hover:text-[var(--ov-fg)]"
            >
              <IconPencil size={12} />
            </button>
            {(onExportNotebookOvnote || onExportNotebookMarkdown) && (
              <button
                type="button"
                data-testid={`notes-export-notebook-${activeNotebook.id}`}
                aria-label={t('notes.export_notebook')}
                title={t('notes.export_notebook')}
                aria-haspopup="menu"
                aria-expanded={exportMenuState?.notebook.id === activeNotebook.id}
                onClick={(ev) => {
                  if (exportMenuState?.notebook.id === activeNotebook.id) {
                    setExportMenuState(null);
                    return;
                  }
                  const rect = ev.currentTarget.getBoundingClientRect();
                  setExportMenuState({
                    notebook: activeNotebook,
                    top: Math.min(window.innerHeight - 96, rect.bottom + 4),
                    left: Math.min(window.innerWidth - 196, Math.max(8, rect.left)),
                  });
                }}
                className="ov-btn-ghost h-6 shrink-0 px-1.5 text-[11px] text-[var(--ov-muted)] hover:text-[var(--ov-fg)]"
              >
                <IconExport size={12} />
              </button>
            )}
            <button
              type="button"
              data-testid={`notes-delete-notebook-${activeNotebook.id}`}
              aria-label={t('notes.delete')}
              title={t('notes.delete')}
              onClick={() => setPendingDelete({ kind: 'notebook', item: activeNotebook })}
              className="ov-btn-ghost ms-auto h-6 shrink-0 px-1.5 text-[11px] text-[var(--ov-danger)]"
            >
              <IconTrash size={12} />
            </button>
          </div>
        )}
        {activeNotebook && onSearchNotebook && (
          <div className="relative flex items-center">
            <IconSearch
              size={12}
              className="pointer-events-none absolute start-2 text-[var(--ov-muted)]"
            />
            <input
              type="search"
              data-testid="notes-notebook-search-input"
              aria-label={t('notes.search_notebook_placeholder')}
              placeholder={t('notes.search_notebook_placeholder')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (!e.nativeEvent.isComposing && e.key === 'Escape' && searchQuery) {
                  e.preventDefault();
                  e.stopPropagation();
                  setSearchQuery('');
                }
              }}
              className="min-w-0 flex-1 rounded-lg border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] py-1 ps-6 pe-6 text-[11px] text-[var(--ov-fg)] outline-none focus:border-[var(--ov-log-info)]"
            />
            {searchQuery && (
              <button
                type="button"
                aria-label={t('entitlement.close')}
                onClick={() => setSearchQuery('')}
                className="absolute end-1 inline-flex h-4 w-4 items-center justify-center rounded text-[var(--ov-muted)] hover:text-[var(--ov-fg)]"
              >
                <IconClose size={10} />
              </button>
            )}
          </div>
        )}
        {activeNotebook && onSearchNotebook && tree.notebooks.length > 1 && searchQuery.trim() && (
          <div className="flex min-w-0 items-center">
            <button
              type="button"
              data-testid="notes-search-scope-toggle"
              aria-pressed={searchAllNotebooks}
              onClick={() => setSearchAllNotebooks((prev) => !prev)}
              className={`inline-flex min-w-0 items-center rounded-md border px-2 py-0.5 text-[10px] font-medium transition-colors ${
                searchAllNotebooks
                  ? 'border-[var(--ov-log-info)] bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]'
                  : 'border-[var(--ov-border-subtle)] bg-transparent text-[var(--ov-muted)] hover:text-[var(--ov-fg)]'
              }`}
            >
              <span className="truncate">{t('notes.search_all_notebooks')}</span>
            </button>
          </div>
        )}
      </div>

      {searchQuery.trim() && onSearchNotebook && (
        <div
          data-testid="notes-notebook-search-results"
          className="flex min-h-0 flex-1 flex-col overflow-auto px-2 py-2"
        >
          {searching ? (
            <div className="px-2 py-4 text-center text-[11px] text-[var(--ov-muted)]">
              {t('app.loading')}
            </div>
          ) : searchHits === null ? (
            <div role="alert" className="px-2 py-4 text-center text-[11px] text-[var(--ov-danger)] wrap-anywhere">
              {t('notes.search_failed')}
            </div>
          ) : searchHits.length === 0 ? (
            <div className="px-2 py-4 text-center text-[11px] text-[var(--ov-muted)]">
              {t('notes.search_no_match')}
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              {searchHits.map((hit, idx) => (
                <button
                  key={`${hit.page_id}-${hit.block_id ?? 'title'}-${idx}`}
                  type="button"
                  data-testid="notes-notebook-search-hit"
                  onClick={() => {
                    if (onSelectSearchHit) onSelectSearchHit(hit);
                    else onSelectPage(hit.page_id);
                  }}
                  className="flex min-w-0 flex-col items-start gap-0.5 rounded-lg border border-transparent px-2 py-1.5 text-start hover:border-[var(--ov-border-subtle)] hover:bg-[var(--ov-surface)]"
                >
                  <span className="w-full truncate text-xs font-medium text-[var(--ov-fg)]">
                    {hit.page_title}
                  </span>
                  <span className="w-full truncate text-[10px] text-[var(--ov-muted)]">
                    {hit.section_title}
                  </span>
                  {hit.block_id && (
                    <span className="w-full truncate text-[11px] text-[var(--ov-fg)]/75">
                      {hit.snippet}
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Sections list with OneNote-style colored vertical accent bars */}
      {!searchQuery.trim() && activeNotebook && (
        <div className="flex max-h-[42%] min-h-0 shrink-0 flex-col border-b border-[var(--ov-border-subtle)]">
          <div className="flex shrink-0 items-center justify-between gap-2 px-3 pt-2 pb-1">
            <span className="min-w-0 truncate text-[10px] font-semibold uppercase tracking-wider text-[var(--ov-muted)]">
              {t('notes.sections_label')}
            </span>
            <button
              type="button"
              data-testid={`notes-new-section-${activeNotebook.id}`}
              aria-label={t('notes.new_section')}
              title={t('notes.new_section')}
              onClick={() => onCreateSection(activeNotebook.id, t('notes.default_section'))}
              className="ov-btn-ghost inline-flex h-5 w-5 shrink-0 items-center justify-center px-0!"
            >
              <IconPlus size={12} />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-auto px-2 pb-2">
            {visibleSections.map((sec, idx) => {
              const isSelected = activeSection?.id === sec.id;
              const isEditingSec = editing?.kind === 'section' && editing.id === sec.id;
              const accent = sectionAccentColor(idx);
              return (
                <div
                  key={sec.id}
                  data-note-section={!busy && !editing ? sec.id : undefined}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setTreeCtxMenu({ kind: 'section', item: sec, x: e.clientX, y: e.clientY });
                  }}
                  className={`group my-0.5 flex min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-1 transition-colors ${
                    isSelected
                      ? 'bg-[var(--ov-surface)] font-medium text-[var(--ov-fg)]'
                      : 'text-[var(--ov-muted)] hover:bg-[var(--ov-surface)]/65 hover:text-[var(--ov-fg)]'
                  }`}
                >
                  <span
                    className="h-4 w-[3px] shrink-0 rounded-full"
                    style={{ backgroundColor: accent }}
                    aria-hidden="true"
                  />
                  {isEditingSec ? (
                    <input
                      autoFocus
                      onFocus={(e) => e.currentTarget.select()}
                      aria-label={t('notes.rename')}
                      value={editing.value}
                      onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                      onBlur={commitRename}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return;
                        if (e.key === 'Enter') commitRename();
                        if (e.key === 'Escape') {
                          e.stopPropagation();
                          setEditing(null);
                        }
                      }}
                      className="min-w-0 flex-1 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-1 py-0.5 text-xs text-[var(--ov-fg)]"
                    />
                  ) : (
                    <button
                      type="button"
                      onPointerDown={onReorderSections ? e => dragItem(e, 'section', sec.id) : undefined}
                      onClick={() => {
                        setSelectedSectionId(sec.id);
                        const first = tree.pages.find((p) => p.section_id === sec.id);
                        if (first) onSelectPage(first.id);
                      }}
                      className="min-w-0 flex-1 truncate text-start"
                      title={sec.title}
                    >
                      {sec.title}
                    </button>
                  )}
                  {!isEditingSec && (
                    <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                      <button
                        type="button"
                        data-testid={`notes-new-page-${sec.id}`}
                        aria-label={t('notes.new_page')}
                        title={t('notes.new_page')}
                        onClick={() => onCreatePage(sec.id, t('notes.default_page'))}
                        className="ov-btn-ghost inline-flex h-5 w-5 items-center justify-center px-0!"
                      >
                        <IconPlus size={12} />
                      </button>
                      <button
                        type="button"
                        aria-label={t('notes.rename')}
                        title={t('notes.rename')}
                        onClick={() =>
                          setEditing({ kind: 'section', id: sec.id, value: sec.title })
                        }
                        className="ov-btn-ghost inline-flex h-5 w-5 items-center justify-center px-0!"
                      >
                        <IconPencil size={11} />
                      </button>
                      <button
                        type="button"
                        data-testid={`notes-delete-section-${sec.id}`}
                        aria-label={t('notes.delete')}
                        title={t('notes.delete')}
                        onClick={() => setPendingDelete({ kind: 'section', item: sec })}
                        className="ov-btn-ghost inline-flex h-5 w-5 items-center justify-center px-0! text-[var(--ov-danger)]"
                      >
                        <IconTrash size={11} />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Pages card list */}
      {!searchQuery.trim() && (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center justify-between gap-2 px-3 pt-2 pb-1">
          <span className="min-w-0 truncate text-[10px] font-semibold uppercase tracking-wider text-[var(--ov-muted)]">
            {t('notes.pages_label')}
          </span>
          {activeSection && (
            <button
              type="button"
              data-testid="notes-pages-add-btn"
              disabled={busy}
              aria-label={t('notes.new_page')}
              title={t('notes.new_page')}
              onClick={() => onCreatePage(activeSection.id, t('notes.default_page'))}
              className="ov-btn-ghost inline-flex h-5 w-5 shrink-0 items-center justify-center px-0!"
            >
              <IconPlus size={12} />
            </button>
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-auto px-2 pb-2">
          <div className="flex flex-col gap-1">
            {visiblePages.map((page) => {
              const active = page.id === activePageId;
              const isEditingPage = editing?.kind === 'page' && editing.id === page.id;
              const dateLabel = formatPageTimestamp(page.updated_at, i18n.language || 'en');
              return (
                <div
                  key={page.id}
                  data-note-page={!busy && !editing ? page.id : undefined}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setTreeCtxMenu({ kind: 'page', item: page, x: e.clientX, y: e.clientY });
                  }}
                  className={`group flex min-w-0 items-center gap-1 rounded-xl border px-2 py-2 transition-colors ${
                    active
                      ? 'border-[var(--ov-border)]/80 bg-[var(--ov-bg)] shadow-xs'
                      : 'border-transparent hover:bg-[var(--ov-surface)]/70'
                  }`}
                >
                  <span
                    className={`h-5 w-[3px] shrink-0 rounded-full transition-colors ${
                      active ? 'bg-[var(--ov-log-info)]' : 'bg-transparent'
                    }`}
                    aria-hidden="true"
                  />
                  {isEditingPage ? (
                    <input
                      autoFocus
                      onFocus={(e) => e.currentTarget.select()}
                      aria-label={t('notes.rename')}
                      value={editing.value}
                      onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                      onBlur={commitRename}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return;
                        if (e.key === 'Enter') commitRename();
                        if (e.key === 'Escape') {
                          e.stopPropagation();
                          setEditing(null);
                        }
                      }}
                      className="min-w-0 flex-1 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-1.5 py-0.5 text-xs text-[var(--ov-fg)]"
                    />
                  ) : (
                    <button
                      type="button"
                      data-testid={`notes-page-item-${page.id}`}
                      onPointerDown={onReorderPages || onMovePage ? e => dragItem(e, 'page', page.id) : undefined}
                      onClick={() => onSelectPage(page.id)}
                      className="flex min-w-0 flex-1 flex-col items-start gap-0.5 text-start"
                      title={page.title}
                    >
                      <span
                        className={`w-full truncate text-xs ${
                          active ? 'font-semibold text-[var(--ov-fg)]' : 'font-medium text-[var(--ov-fg)]/90'
                        }`}
                      >
                        {page.title}
                      </span>
                      {dateLabel && (
                        <span className="truncate text-[10px] text-[var(--ov-muted)]">
                          {dateLabel}
                        </span>
                      )}
                    </button>
                  )}
                  {!isEditingPage && (
                    <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                      {onOpenPageInNewTab && (
                        <button
                          type="button"
                          data-testid={`notes-open-tab-${page.id}`}
                          aria-label={t('notes.open_in_new_tab')}
                          title={t('notes.open_in_new_tab')}
                          onClick={() => onOpenPageInNewTab(page.id)}
                          className="ov-btn-ghost inline-flex h-5 w-5 items-center justify-center px-0!"
                        >
                          <IconSplitPane size={12} />
                        </button>
                      )}
                      <button
                        type="button"
                        aria-label={t('notes.rename')}
                        title={t('notes.rename')}
                        onClick={() =>
                          setEditing({ kind: 'page', id: page.id, value: page.title })
                        }
                        className="ov-btn-ghost inline-flex h-5 w-5 items-center justify-center px-0!"
                      >
                        <IconPencil size={11} />
                      </button>
                      <button
                        type="button"
                        data-testid={`notes-delete-page-${page.id}`}
                        aria-label={t('notes.delete')}
                        title={t('notes.delete')}
                        onClick={() => setPendingDelete({ kind: 'page', item: page })}
                        className="ov-btn-ghost inline-flex h-5 w-5 items-center justify-center px-0! text-[var(--ov-danger)]"
                      >
                        <IconTrash size={11} />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
        {(activeSection || onLoadTrash) && (
          <div className="flex shrink-0 items-center justify-end gap-1.5 border-t border-[var(--ov-border-subtle)] p-2">
            {activeSection && (
              <button
                type="button"
                disabled={busy}
                onClick={() => onCreatePage(activeSection.id, t('notes.default_page'))}
                className="flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-xl border border-dashed border-[var(--ov-border)] px-2 py-1.5 text-xs font-medium text-[var(--ov-muted)] transition-colors hover:border-[var(--ov-fg)]/40 hover:bg-[var(--ov-surface)] hover:text-[var(--ov-fg)] disabled:opacity-40"
              >
                <IconPlus size={13} className="shrink-0" />
                <span className="truncate">{t('notes.new_page')}</span>
              </button>
            )}
            {onLoadTrash && (
              <button
                type="button"
                data-testid="notes-trash-open-btn"
                aria-label={t('notes.trash_title')}
                title={t('notes.trash_title')}
                onClick={openTrashModal}
                className="ov-btn-ghost inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-[var(--ov-border-subtle)] px-0! text-[var(--ov-muted)] hover:text-[var(--ov-fg)]"
              >
                <IconTrash size={13} />
              </button>
            )}
          </div>
        )}
      </div>
      )}

      {exportMenuState &&
        createPortal(
          <ContextMenu
            menuRef={exportMenuRef}
            x={exportMenuState.left}
            y={exportMenuState.top}
            testId={`notes-export-notebook-menu-${exportMenuState.notebook.id}`}
            onClose={() => setExportMenuState(null)}
          >
            {onExportNotebookOvnote && (
              <button
                type="button"
                role="menuitem"
                data-testid={`notes-export-notebook-ovnote-${exportMenuState.notebook.id}`}
                onClick={() => {
                  const target = exportMenuState.notebook;
                  setExportMenuState(null);
                  onExportNotebookOvnote(target);
                }}
                className="ov-menu-item gap-2"
              >
                <IconExport size={13} className="shrink-0 text-[var(--ov-muted)]" />
                <span className="truncate">{t('notes.export_ovnote')}</span>
              </button>
            )}
            {onExportNotebookMarkdown && (
              <button
                type="button"
                role="menuitem"
                data-testid={`notes-export-notebook-md-${exportMenuState.notebook.id}`}
                onClick={() => {
                  const target = exportMenuState.notebook;
                  setExportMenuState(null);
                  onExportNotebookMarkdown(target);
                }}
                className="ov-menu-item gap-2"
              >
                <IconExport size={13} className="shrink-0 text-[var(--ov-muted)]" />
                <span className="truncate">{t('notes.export_markdown')}</span>
              </button>
            )}
          </ContextMenu>,
          document.body,
        )}

      {treeCtxMenu &&
        createPortal(
          <ContextMenu
            menuRef={treeCtxMenuRef}
            x={treeCtxMenu.x}
            y={treeCtxMenu.y}
            testId={`notes-tree-context-menu-${treeCtxMenu.kind}`}
            onClose={() => setTreeCtxMenu(null)}
          >
            {treeCtxMenu.kind === 'notebook' && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const nb = treeCtxMenu.item;
                    setTreeCtxMenu(null);
                    onCreateSection(nb.id, t('notes.default_section'));
                  }}
                  className="ov-menu-item gap-2"
                >
                  <IconPlus size={13} className="shrink-0 text-[var(--ov-muted)]" />
                  <span>{t('notes.new_section')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const nb = treeCtxMenu.item;
                    setTreeCtxMenu(null);
                    setEditing({ kind: 'notebook', id: nb.id, value: nb.title });
                  }}
                  className="ov-menu-item gap-2"
                >
                  <IconPencil size={13} className="shrink-0 text-[var(--ov-muted)]" />
                  <span>{t('notes.rename')}</span>
                </button>
                {(onExportNotebookOvnote || onExportNotebookMarkdown) && (
                  <MenuGroup id="notes-tree-export" label={t('notes.export_notebook')}>
                    {onExportNotebookOvnote && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          const nb = treeCtxMenu.item;
                          setTreeCtxMenu(null);
                          onExportNotebookOvnote(nb);
                        }}
                        className="ov-menu-item"
                      >
                        {t('notes.export_ovnote')}
                      </button>
                    )}
                    {onExportNotebookMarkdown && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          const nb = treeCtxMenu.item;
                          setTreeCtxMenu(null);
                          onExportNotebookMarkdown(nb);
                        }}
                        className="ov-menu-item"
                      >
                        {t('notes.export_markdown')}
                      </button>
                    )}
                  </MenuGroup>
                )}
                <div className="ov-menu-separator" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const nb = treeCtxMenu.item;
                    setTreeCtxMenu(null);
                    setPendingDelete({ kind: 'notebook', item: nb });
                  }}
                  className="ov-menu-item ov-menu-item-danger gap-2"
                >
                  <IconTrash size={13} className="shrink-0" />
                  <span>{t('notes.delete')}</span>
                </button>
              </>
            )}
            {treeCtxMenu.kind === 'section' && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const sec = treeCtxMenu.item;
                    setTreeCtxMenu(null);
                    onCreatePage(sec.id, t('notes.default_page'));
                  }}
                  className="ov-menu-item gap-2"
                >
                  <IconPlus size={13} className="shrink-0 text-[var(--ov-muted)]" />
                  <span>{t('notes.new_page')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const sec = treeCtxMenu.item;
                    setTreeCtxMenu(null);
                    setEditing({ kind: 'section', id: sec.id, value: sec.title });
                  }}
                  className="ov-menu-item gap-2"
                >
                  <IconPencil size={13} className="shrink-0 text-[var(--ov-muted)]" />
                  <span>{t('notes.rename')}</span>
                </button>
                {onReorderSections && activeNotebook && (() => {
                  const ids = visibleSections.map((s) => s.id);
                  const idx = ids.indexOf(treeCtxMenu.item.id);
                  return (
                    <>
                      {idx > 0 && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            const sec = treeCtxMenu.item;
                            setTreeCtxMenu(null);
                            handleReorder(ids, sec.id, ids[idx - 1]!, (ordered) =>
                              onReorderSections(activeNotebook.id, ordered),
                            );
                          }}
                          className="ov-menu-item"
                        >
                          {t('notes.move_up')}
                        </button>
                      )}
                      {idx >= 0 && idx < ids.length - 1 && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            const sec = treeCtxMenu.item;
                            setTreeCtxMenu(null);
                            handleReorder(ids, sec.id, ids[idx + 1]!, (ordered) =>
                              onReorderSections(activeNotebook.id, ordered),
                            );
                          }}
                          className="ov-menu-item"
                        >
                          {t('notes.move_down')}
                        </button>
                      )}
                    </>
                  );
                })()}
                {onMoveSection && tree.notebooks.length > 1 && (
                  <MenuGroup id="notes-sec-move" label={t('notes.move_to_notebook')}>
                    {tree.notebooks
                      .filter((nb) => nb.id !== treeCtxMenu.item.notebook_id)
                      .map((nb) => (
                        <button
                          key={nb.id}
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            const sec = treeCtxMenu.item;
                            setTreeCtxMenu(null);
                            onMoveSection(sec.id, nb.id);
                          }}
                          className="ov-menu-item"
                        >
                          {nb.title}
                        </button>
                      ))}
                  </MenuGroup>
                )}
                <div className="ov-menu-separator" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const sec = treeCtxMenu.item;
                    setTreeCtxMenu(null);
                    setPendingDelete({ kind: 'section', item: sec });
                  }}
                  className="ov-menu-item ov-menu-item-danger gap-2"
                >
                  <IconTrash size={13} className="shrink-0" />
                  <span>{t('notes.delete')}</span>
                </button>
              </>
            )}
            {treeCtxMenu.kind === 'page' && (
              <>
                {onOpenPageInNewTab && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const pg = treeCtxMenu.item;
                      setTreeCtxMenu(null);
                      onOpenPageInNewTab(pg.id);
                    }}
                    className="ov-menu-item gap-2"
                  >
                    <IconSplitPane size={13} className="shrink-0 text-[var(--ov-muted)]" />
                    <span>{t('notes.open_in_new_tab')}</span>
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const pg = treeCtxMenu.item;
                    setTreeCtxMenu(null);
                    setEditing({ kind: 'page', id: pg.id, value: pg.title });
                  }}
                  className="ov-menu-item gap-2"
                >
                  <IconPencil size={13} className="shrink-0 text-[var(--ov-muted)]" />
                  <span>{t('notes.rename')}</span>
                </button>
                {onDuplicatePage && (
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="notes-ctx-duplicate-page"
                    onClick={() => {
                      const pg = treeCtxMenu.item;
                      setTreeCtxMenu(null);
                      onDuplicatePage(pg);
                    }}
                    className="ov-menu-item gap-2"
                  >
                    <IconCopy size={13} className="shrink-0 text-[var(--ov-muted)]" />
                    <span>{t('notes.duplicate_page')}</span>
                  </button>
                )}
                {onReorderPages && activeSection && (() => {
                  const ids = visiblePages.map((p) => p.id);
                  const idx = ids.indexOf(treeCtxMenu.item.id);
                  return (
                    <>
                      {idx > 0 && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            const pg = treeCtxMenu.item;
                            setTreeCtxMenu(null);
                            handleReorder(ids, pg.id, ids[idx - 1]!, (ordered) =>
                              onReorderPages(activeSection.id, ordered),
                            );
                          }}
                          className="ov-menu-item"
                        >
                          {t('notes.move_up')}
                        </button>
                      )}
                      {idx >= 0 && idx < ids.length - 1 && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            const pg = treeCtxMenu.item;
                            setTreeCtxMenu(null);
                            handleReorder(ids, pg.id, ids[idx + 1]!, (ordered) =>
                              onReorderPages(activeSection.id, ordered),
                            );
                          }}
                          className="ov-menu-item"
                        >
                          {t('notes.move_down')}
                        </button>
                      )}
                    </>
                  );
                })()}
                {onMovePage && tree.sections.length > 1 && (
                  <MenuGroup id="notes-page-move" label={t('notes.move_to_section')}>
                    {tree.sections
                      .filter((s) => s.id !== treeCtxMenu.item.section_id)
                      .map((s) => {
                        const nb = tree.notebooks.find((n) => n.id === s.notebook_id);
                        const label =
                          tree.notebooks.length > 1 && nb ? `${nb.title} / ${s.title}` : s.title;
                        return (
                          <button
                            key={s.id}
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              const pg = treeCtxMenu.item;
                              setTreeCtxMenu(null);
                              onMovePage(pg.id, s.id);
                            }}
                            className="ov-menu-item"
                          >
                            {label}
                          </button>
                        );
                      })}
                  </MenuGroup>
                )}
                <div className="ov-menu-separator" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const pg = treeCtxMenu.item;
                    setTreeCtxMenu(null);
                    setPendingDelete({ kind: 'page', item: pg });
                  }}
                  className="ov-menu-item ov-menu-item-danger gap-2"
                >
                  <IconTrash size={13} className="shrink-0" />
                  <span>{t('notes.delete')}</span>
                </button>
              </>
            )}
          </ContextMenu>,
          document.body,
        )}

      {trashOpen &&
        createPortal(
          <div
            onPointerDown={(e) => {
              if (e.target === e.currentTarget) setTrashOpen(false);
            }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4"
          >
            <div
              ref={trashDialogRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby={trashTitleId}
              tabIndex={-1}
              data-testid="notes-trash-modal"
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setTrashOpen(false);
                }
              }}
              className="ov-popover flex max-h-[75vh] w-full max-w-md min-w-0 flex-col gap-3 rounded-xl p-4 text-xs shadow-xl"
            >
              <div className="flex items-center justify-between gap-2">
                <h2 id={trashTitleId} className="text-sm font-semibold text-[var(--ov-fg)]">
                  {t('notes.trash_title')}
                </h2>
                <button
                  ref={trashCloseBtnRef}
                  type="button"
                  aria-label={t('entitlement.close')}
                  onClick={() => setTrashOpen(false)}
                  className="ov-btn-ghost inline-flex h-6 w-6 items-center justify-center px-0!"
                >
                  <IconClose size={13} />
                </button>
              </div>
              {trashRestoreFailed && (
                <p role="alert" className="text-[var(--ov-danger)] wrap-anywhere">
                  {t('notes.trash_restore_failed')}
                </p>
              )}
              <div className="min-h-0 flex-1 overflow-auto">
                {trashStatus === 'loading' ? (
                  <div className="py-6 text-center text-[var(--ov-muted)]">{t('app.loading')}</div>
                ) : trashStatus === 'failed' ? (
                  <div className="flex flex-col items-center gap-2 py-6 text-center">
                    <p role="alert" className="text-[var(--ov-danger)] wrap-anywhere">
                      {t('notes.trash_load_failed')}
                    </p>
                    <button
                      type="button"
                      data-testid="notes-trash-retry"
                      onClick={() => {
                        trashCloseBtnRef.current?.focus();
                        loadTrash();
                      }}
                      className="ov-btn-ghost min-w-0 px-3 py-1.5"
                    >
                      {t('text_viewer.context_retry')}
                    </button>
                  </div>
                ) : trashItems.length === 0 ? (
                  <div className="py-6 text-center text-[var(--ov-muted)]">
                    {t('notes.trash_empty')}
                  </div>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {trashItems.map((item) => (
                      <div
                        key={`${item.kind}-${item.id}`}
                        data-testid={`notes-trash-item-${item.id}`}
                        className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] px-2.5 py-2"
                      >
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="shrink-0 rounded bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--ov-muted)]">
                              {t(`notes.trash_kind_${item.kind}`)}
                            </span>
                            <span className="min-w-0 truncate font-medium text-[var(--ov-fg)]">
                              {item.title}
                            </span>
                          </div>
                          {item.parent_title && (
                            <span className="truncate text-[10px] text-[var(--ov-muted)]">
                              {item.parent_title}
                            </span>
                          )}
                        </div>
                        {onRestoreTrashItem && (
                          <button
                            type="button"
                            data-testid={`notes-trash-restore-${item.id}`}
                            onClick={() => restoreTrashItem(item)}
                            className="ov-btn-ghost inline-flex h-7 shrink-0 items-center gap-1 px-2 text-[11px] font-medium text-[var(--ov-log-info)]"
                          >
                            <IconRotateCcw size={12} />
                            <span>{t('notes.trash_restore')}</span>
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
              {onEmptyTrash && trashStatus === 'ready' && trashItems.length > 0 && (
                <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 border-t border-[var(--ov-border-subtle)] pt-3">
                  {emptyTrash === 'idle' ? (
                    <button
                      type="button"
                      data-testid="notes-trash-empty-btn"
                      onClick={() => setEmptyTrash('confirm')}
                      className="ov-btn-ghost min-w-0 px-3 py-1.5 text-[var(--ov-danger)]"
                    >
                      {t('notes.trash_empty_action')}
                    </button>
                  ) : (
                    <>
                      <p role="alert" className="w-full text-[var(--ov-danger)] wrap-anywhere">
                        {t(emptyTrash === 'failed' ? 'notes.trash_empty_failed' : 'notes.trash_empty_confirm')}
                      </p>
                      <button
                        type="button"
                        autoFocus
                        disabled={emptyTrash === 'busy'}
                        data-testid="notes-trash-empty-cancel"
                        onClick={() => setEmptyTrash('idle')}
                        className="ov-btn-ghost min-w-0 px-3 py-1.5"
                      >
                        {t('editor.dirty_cancel')}
                      </button>
                      <button
                        type="button"
                        disabled={emptyTrash === 'busy'}
                        data-testid="notes-trash-empty-confirm"
                        onClick={confirmEmptyTrash}
                        className="min-w-0 rounded-md bg-[var(--ov-danger-solid)] px-3 py-1.5 font-medium text-[var(--ov-danger-solid-fg)] disabled:opacity-60"
                      >
                        {t('notes.trash_empty_action')}
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>,
          document.body,
        )}

      {pendingDelete &&
        createPortal(
          <div
            onPointerDown={(e) => {
              if (e.target === e.currentTarget) setPendingDelete(null);
            }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4"
          >
            <div
              ref={confirmDialogRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby={confirmTitleId}
              tabIndex={-1}
              data-testid="notes-delete-confirm-dialog"
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setPendingDelete(null);
                }
              }}
              className="ov-popover flex w-full max-w-sm min-w-0 flex-col gap-3 rounded-xl p-4 text-xs shadow-xl"
            >
              <h2 id={confirmTitleId} className="text-sm font-semibold text-[var(--ov-fg)] wrap-anywhere">
                {t('notes.delete_confirm_title')}
              </h2>
              <p className="text-[var(--ov-muted)] wrap-anywhere">
                {t('notes.delete_confirm_desc', { name: pendingDelete.item.title })}
              </p>
              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                <button
                  ref={cancelBtnRef}
                  type="button"
                  data-testid="notes-delete-cancel-btn"
                  onClick={() => setPendingDelete(null)}
                  className="ov-btn-ghost min-w-0 px-3 py-1.5"
                >
                  {t('editor.dirty_cancel')}
                </button>
                <button
                  type="button"
                  data-testid="notes-delete-confirm-btn"
                  onClick={executeDelete}
                  className="min-w-0 rounded-md bg-[var(--ov-danger-solid)] px-3 py-1.5 font-medium text-[var(--ov-danger-solid-fg)]"
                >
                  {t('notes.delete')}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </aside>
  );
}
