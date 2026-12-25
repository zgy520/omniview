import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type {
  NotePageSummary,
  NoteSectionSummary,
  NotebookSummary,
  NotesTreeSnapshot,
} from '../../generated/core';
import { useModalFocusTrap } from '../../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import { IconExport, IconPencil, IconPlus, IconSplitPane, IconTrash } from '../Icons';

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
  onCreateSection: (notebookId: string, title: string) => void;
  onRenameSection: (sec: NoteSectionSummary, title: string) => void;
  onDeleteSection: (sec: NoteSectionSummary) => void;
  onCreatePage: (sectionId: string, title: string) => void;
  onRenamePage: (page: NotePageSummary, title: string) => void;
  onDeletePage: (page: NotePageSummary) => void;
}

type EditingTarget =
  | { kind: 'notebook'; id: string; value: string }
  | { kind: 'section'; id: string; value: string }
  | { kind: 'page'; id: string; value: string };

type PendingDelete =
  | { kind: 'notebook'; item: NotebookSummary }
  | { kind: 'section'; item: NoteSectionSummary }
  | { kind: 'page'; item: NotePageSummary };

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
  onCreateSection,
  onRenameSection,
  onDeleteSection,
  onCreatePage,
  onRenamePage,
  onDeletePage,
}: NotesSidebarTreeProps) {
  const { t } = useTranslation('common');
  const [editing, setEditing] = useState<EditingTarget | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [exportMenuState, setExportMenuState] = useState<{
    notebook: NotebookSummary;
    top: number;
    left: number;
  } | null>(null);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const confirmDialogRef = useRef<HTMLDivElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const confirmTitleId = useId();
  useModalFocusTrap(Boolean(pendingDelete), confirmDialogRef, cancelBtnRef);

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

  return (
    <aside
      data-testid="notes-sidebar-tree"
      className="flex min-h-0 w-56 shrink-0 flex-col overflow-hidden border-e border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] text-xs"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] px-2.5 py-2">
        <span className="min-w-0 truncate font-semibold text-[var(--ov-fg)]">
          {t('notes.open_canvas')}
        </span>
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

      <div className="min-h-0 min-w-0 flex-1 overflow-auto p-1.5">
        {tree.notebooks.map((nb) => {
          const sections = tree.sections.filter((s) => s.notebook_id === nb.id);
          const isEditingNb = editing?.kind === 'notebook' && editing.id === nb.id;
          return (
            <div key={nb.id} className="mb-2 min-w-0">
              <div className="group flex min-w-0 items-center gap-1 rounded px-1.5 py-1 hover:bg-[var(--ov-surface)]">
                {isEditingNb ? (
                  <input
                    autoFocus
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
                  <span
                    className="min-w-0 flex-1 truncate font-semibold text-[var(--ov-fg)]"
                    title={nb.title}
                  >
                    {nb.title}
                  </span>
                )}
                {!isEditingNb && (
                  <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                    <button
                      type="button"
                      data-testid={`notes-new-section-${nb.id}`}
                      aria-label={t('notes.new_section')}
                      title={t('notes.new_section')}
                      onClick={() => onCreateSection(nb.id, t('notes.default_section'))}
                      className="ov-btn-ghost inline-flex h-6 w-6 items-center justify-center px-0!"
                    >
                      <IconPlus size={13} />
                    </button>
                    <button
                      type="button"
                      aria-label={t('notes.rename')}
                      title={t('notes.rename')}
                      onClick={() => setEditing({ kind: 'notebook', id: nb.id, value: nb.title })}
                      className="ov-btn-ghost inline-flex h-6 w-6 items-center justify-center px-0!"
                    >
                      <IconPencil size={13} />
                    </button>
                    {(onExportNotebookOvnote || onExportNotebookMarkdown) && (
                      <button
                        type="button"
                        data-testid={`notes-export-notebook-${nb.id}`}
                        aria-label={t('notes.export_notebook')}
                        title={t('notes.export_notebook')}
                        aria-haspopup="menu"
                        aria-expanded={exportMenuState?.notebook.id === nb.id}
                        onClick={(ev) => {
                          if (exportMenuState?.notebook.id === nb.id) {
                            setExportMenuState(null);
                            return;
                          }
                          const rect = ev.currentTarget.getBoundingClientRect();
                          setExportMenuState({
                            notebook: nb,
                            top: Math.min(window.innerHeight - 96, rect.bottom + 4),
                            left: Math.min(window.innerWidth - 196, Math.max(8, rect.left)),
                          });
                        }}
                        className="ov-btn-ghost inline-flex h-6 w-6 items-center justify-center px-0!"
                      >
                        <IconExport size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid={`notes-delete-notebook-${nb.id}`}
                      aria-label={t('notes.delete')}
                      title={t('notes.delete')}
                      onClick={() => setPendingDelete({ kind: 'notebook', item: nb })}
                      className="ov-btn-ghost inline-flex h-6 w-6 items-center justify-center px-0! text-[var(--ov-danger)]"
                    >
                      <IconTrash size={13} />
                    </button>
                  </div>
                )}
              </div>

              <div className="ms-2 border-s border-[var(--ov-border-subtle)] ps-1.5">
                {sections.map((sec) => {
                  const pages = tree.pages.filter((p) => p.section_id === sec.id);
                  const isEditingSec = editing?.kind === 'section' && editing.id === sec.id;
                  return (
                    <div key={sec.id} className="my-1 min-w-0">
                      <div className="group flex min-w-0 items-center gap-1 rounded px-1.5 py-0.5 text-[var(--ov-muted)] hover:bg-[var(--ov-surface)]">
                        {isEditingSec ? (
                          <input
                            autoFocus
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
                          <span
                            className="min-w-0 flex-1 truncate font-medium"
                            title={sec.title}
                          >
                            {sec.title}
                          </span>
                        )}
                        {!isEditingSec && (
                          <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                            <button
                              type="button"
                              data-testid={`notes-new-page-${sec.id}`}
                              aria-label={t('notes.new_page')}
                              title={t('notes.new_page')}
                              onClick={() => onCreatePage(sec.id, t('notes.default_page'))}
                              className="ov-btn-ghost inline-flex h-6 w-6 items-center justify-center px-0!"
                            >
                              <IconPlus size={13} />
                            </button>
                            <button
                              type="button"
                              aria-label={t('notes.rename')}
                              title={t('notes.rename')}
                              onClick={() =>
                                setEditing({ kind: 'section', id: sec.id, value: sec.title })
                              }
                              className="ov-btn-ghost inline-flex h-6 w-6 items-center justify-center px-0!"
                            >
                              <IconPencil size={13} />
                            </button>
                            <button
                              type="button"
                              data-testid={`notes-delete-section-${sec.id}`}
                              aria-label={t('notes.delete')}
                              title={t('notes.delete')}
                              onClick={() => setPendingDelete({ kind: 'section', item: sec })}
                              className="ov-btn-ghost inline-flex h-6 w-6 items-center justify-center px-0! text-[var(--ov-danger)]"
                            >
                              <IconTrash size={13} />
                            </button>
                          </div>
                        )}
                      </div>

                      <div className="ms-2 flex flex-col gap-0.5">
                        {pages.map((page) => {
                          const active = page.id === activePageId;
                          const isEditingPage =
                            editing?.kind === 'page' && editing.id === page.id;
                          return (
                            <div
                              key={page.id}
                              className={`group flex min-w-0 items-center gap-1 rounded px-1.5 py-1 ${
                                active
                                  ? 'bg-[var(--ov-accent-soft)] font-medium text-[var(--ov-fg)]'
                                  : 'text-[var(--ov-fg)] hover:bg-[var(--ov-surface)]'
                              }`}
                            >
                              {isEditingPage ? (
                                <input
                                  autoFocus
                                  aria-label={t('notes.rename')}
                                  value={editing.value}
                                  onChange={(e) =>
                                    setEditing({ ...editing, value: e.target.value })
                                  }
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
                                  data-testid={`notes-page-item-${page.id}`}
                                  onClick={() => onSelectPage(page.id)}
                                  className="min-w-0 flex-1 truncate text-start"
                                  title={page.title}
                                >
                                  {page.title}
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
                                      className="ov-btn-ghost inline-flex h-6 w-6 items-center justify-center px-0!"
                                    >
                                      <IconSplitPane size={13} />
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    aria-label={t('notes.rename')}
                                    title={t('notes.rename')}
                                    onClick={() =>
                                      setEditing({ kind: 'page', id: page.id, value: page.title })
                                    }
                                    className="ov-btn-ghost inline-flex h-6 w-6 items-center justify-center px-0!"
                                  >
                                    <IconPencil size={13} />
                                  </button>
                                  <button
                                    type="button"
                                    data-testid={`notes-delete-page-${page.id}`}
                                    aria-label={t('notes.delete')}
                                    title={t('notes.delete')}
                                    onClick={() => setPendingDelete({ kind: 'page', item: page })}
                                    className="ov-btn-ghost inline-flex h-6 w-6 items-center justify-center px-0! text-[var(--ov-danger)]"
                                  >
                                    <IconTrash size={13} />
                                  </button>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      {exportMenuState &&
        createPortal(
          <div
            ref={exportMenuRef}
            role="menu"
            data-testid={`notes-export-notebook-menu-${exportMenuState.notebook.id}`}
            style={{ top: exportMenuState.top, left: exportMenuState.left }}
            className="ov-popover fixed z-50 flex w-48 flex-col gap-0.5 rounded-lg p-1 text-xs shadow-xl"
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
