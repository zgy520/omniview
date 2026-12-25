import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  NotePageSummary,
  NoteSectionSummary,
  NotebookSummary,
  NotesTreeSnapshot,
} from '../../generated/core';

export interface NotesSidebarTreeProps {
  tree: NotesTreeSnapshot;
  activePageId: string | null;
  busy?: boolean;
  onSelectPage: (pageId: string) => void;
  onCreateNotebook: (title: string) => void;
  onRenameNotebook: (nb: NotebookSummary, title: string) => void;
  onDeleteNotebook: (nb: NotebookSummary) => void;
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

export function NotesSidebarTree({
  tree,
  activePageId,
  busy = false,
  onSelectPage,
  onCreateNotebook,
  onRenameNotebook,
  onDeleteNotebook,
  onCreateSection,
  onRenameSection,
  onDeleteSection,
  onCreatePage,
  onRenamePage,
  onDeletePage,
}: NotesSidebarTreeProps) {
  const { t } = useTranslation('common');
  const [editing, setEditing] = useState<EditingTarget | null>(null);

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
          title={t('notes.new_notebook')}
          onClick={() => onCreateNotebook(t('notes.default_notebook'))}
          className="ov-btn-ghost h-6 shrink-0 px-1.5 text-[11px]"
        >
          + {t('notes.new_notebook')}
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
                    value={editing.value}
                    onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                    onBlur={commitRename}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return;
                      if (e.key === 'Enter') commitRename();
                      if (e.key === 'Escape') setEditing(null);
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
                  <div className="flex shrink-0 items-center gap-0.5 opacity-80">
                    <button
                      type="button"
                      data-testid={`notes-new-section-${nb.id}`}
                      title={t('notes.new_section')}
                      onClick={() => onCreateSection(nb.id, t('notes.default_section'))}
                      className="ov-btn-ghost h-5 px-1 text-[10px]"
                    >
                      +
                    </button>
                    <button
                      type="button"
                      title={t('notes.rename')}
                      onClick={() => setEditing({ kind: 'notebook', id: nb.id, value: nb.title })}
                      className="ov-btn-ghost h-5 px-1 text-[10px]"
                    >
                      ✎
                    </button>
                    <button
                      type="button"
                      data-testid={`notes-delete-notebook-${nb.id}`}
                      title={t('notes.delete')}
                      onClick={() => onDeleteNotebook(nb)}
                      className="ov-btn-ghost h-5 px-1 text-[10px] text-[var(--ov-danger)]"
                    >
                      ×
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
                      <div className="flex min-w-0 items-center gap-1 rounded px-1.5 py-0.5 text-[var(--ov-muted)] hover:bg-[var(--ov-surface)]">
                        {isEditingSec ? (
                          <input
                            autoFocus
                            value={editing.value}
                            onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                            onBlur={commitRename}
                            onKeyDown={(e) => {
                              if (e.nativeEvent.isComposing) return;
                              if (e.key === 'Enter') commitRename();
                              if (e.key === 'Escape') setEditing(null);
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
                          <div className="flex shrink-0 items-center gap-0.5">
                            <button
                              type="button"
                              data-testid={`notes-new-page-${sec.id}`}
                              title={t('notes.new_page')}
                              onClick={() => onCreatePage(sec.id, t('notes.default_page'))}
                              className="ov-btn-ghost h-5 px-1 text-[10px]"
                            >
                              +
                            </button>
                            <button
                              type="button"
                              title={t('notes.rename')}
                              onClick={() =>
                                setEditing({ kind: 'section', id: sec.id, value: sec.title })
                              }
                              className="ov-btn-ghost h-5 px-1 text-[10px]"
                            >
                              ✎
                            </button>
                            <button
                              type="button"
                              data-testid={`notes-delete-section-${sec.id}`}
                              title={t('notes.delete')}
                              onClick={() => onDeleteSection(sec)}
                              className="ov-btn-ghost h-5 px-1 text-[10px] text-[var(--ov-danger)]"
                            >
                              ×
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
                              className={`flex min-w-0 items-center gap-1 rounded px-1.5 py-1 ${
                                active
                                  ? 'bg-[var(--ov-accent-soft)] font-medium text-[var(--ov-fg)]'
                                  : 'text-[var(--ov-fg)] hover:bg-[var(--ov-surface)]'
                              }`}
                            >
                              {isEditingPage ? (
                                <input
                                  autoFocus
                                  value={editing.value}
                                  onChange={(e) =>
                                    setEditing({ ...editing, value: e.target.value })
                                  }
                                  onBlur={commitRename}
                                  onKeyDown={(e) => {
                                    if (e.nativeEvent.isComposing) return;
                                    if (e.key === 'Enter') commitRename();
                                    if (e.key === 'Escape') setEditing(null);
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
                                <div className="flex shrink-0 items-center gap-0.5">
                                  <button
                                    type="button"
                                    title={t('notes.rename')}
                                    onClick={() =>
                                      setEditing({ kind: 'page', id: page.id, value: page.title })
                                    }
                                    className="ov-btn-ghost h-5 px-1 text-[10px]"
                                  >
                                    ✎
                                  </button>
                                  <button
                                    type="button"
                                    data-testid={`notes-delete-page-${page.id}`}
                                    title={t('notes.delete')}
                                    onClick={() => onDeletePage(page)}
                                    className="ov-btn-ghost h-5 px-1 text-[10px] text-[var(--ov-danger)]"
                                  >
                                    ×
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
    </aside>
  );
}
