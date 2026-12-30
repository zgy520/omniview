import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  NotePageSnapshot,
  NotePageSummary,
  NoteSectionSummary,
  NotebookSummary,
  NotesSearchHit,
  NotesTrashItem,
  NotesTreeSnapshot,
} from '../../generated/core';
import { notesClient } from '../../services/notesClient';
import { systemClient } from '../../services/systemClient';
import { focusedView, useAppStore } from '../../store/appStore';
import {
  checkNotesSources,
  getActiveNotesPageId,
  publishNotesPageChanged,
  setActiveNotesPageId,
  subscribeNotesBlock,
  subscribeNotesPageChanged,
  subscribeNotesTreeChanged,
  takePendingNotesBlock,
} from '../../services/notesBridge';
import { isTauriRuntime } from '../../services/transport';
import { safeDecodeURIComponent } from '../../utils/resourceUri';
import { exportSummary } from './canvasExport';
import { CanvasViewportStage, pendingCanvasSaves } from './CanvasViewportStage';
import { NotesSidebarTree } from './NotesSidebarTree';
import { RelinkSourceDialog, type RelinkQuestion } from './RelinkSourceDialog';

/** Leaves drawing the page alone. */
const SOURCE_CHECK_DELAY_MS = 500;

export interface NotesCanvasWorkspaceProps {
  viewId: string;
  docId?: number;
  initialPageId?: string | null;
  onOpenUri?: (uri: string) => void;
  onOpenWithDefaultApp?: (uri: string) => void;
  onLocateInExplorer?: (uri: string) => void;
  onEditUri?: (uri: string, line?: number, opts?: { forceReload?: boolean }) => void;
  onJumpToRef?: (uri: string, anchorJson?: string | null, source?: { canonicalKey?: string | null; excerpt?: string }) => void;
  onOpenPageInNewTab?: (pageId: string) => void;
  onPageTitleChange?: (pageId: string, title: string) => void;
}

export function NotesCanvasWorkspace({
  viewId,
  docId,
  initialPageId,
  onOpenUri,
  onOpenWithDefaultApp,
  onLocateInExplorer,
  onEditUri,
  onJumpToRef,
  onOpenPageInNewTab,
  onPageTitleChange,
}: NotesCanvasWorkspaceProps) {
  const { t } = useTranslation('common');
  const tRef = useRef(t);
  tRef.current = t;
  const focused = useAppStore((state) => {
    const view = focusedView(state);
    return docId === undefined || (view?.kind === 'document' && view.docId === docId);
  });
  const zenMode = useAppStore((s) => s.zenMode);
  const [tree, setTree] = useState<NotesTreeSnapshot>({
    notebooks: [],
    sections: [],
    pages: [],
  });
  const [activeSnapshot, setActiveSnapshot] = useState<NotePageSnapshot | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [noticeInfo, setNoticeInfo] = useState<string | null>(null);
  const [relinkQuestion, setRelinkQuestion] = useState<RelinkQuestion | null>(null);
  const [focusBlockRequest, setFocusBlockRequest] = useState<{
    pageId: string;
    blockId: string;
    seq: number;
  } | null>(null);
  const titleCbRef = useRef(onPageTitleChange);
  titleCbRef.current = onPageTitleChange;
  const loadedPageIdRef = useRef<string | null>(null);
  const pageRequestRef = useRef(0);
  const flushCanvasRef = useRef<(() => Promise<boolean>) | null>(null);
  const externalMergeRef = useRef<((incoming: NotePageSnapshot) => void) | null>(null);

  // Whatever a card opens goes to the other pane, so notes stay visible beside their source.
  const outwardRef = useRef({ onOpenUri, onLocateInExplorer, onEditUri, onJumpToRef });
  outwardRef.current = { onOpenUri, onLocateInExplorer, onEditUri, onJumpToRef };
  const outward = useMemo(() => {
    const leaveCanvas = () => {
      if (docId !== undefined) useAppStore.getState().focusPaneBeside(docId);
    };
    return {
      openUri: (uri: string) => {
        leaveCanvas();
        outwardRef.current.onOpenUri?.(uri);
      },
      locate: (uri: string) => {
        leaveCanvas();
        outwardRef.current.onLocateInExplorer?.(uri);
      },
      editUri: (...args: Parameters<NonNullable<NotesCanvasWorkspaceProps['onEditUri']>>) => {
        leaveCanvas();
        outwardRef.current.onEditUri?.(...args);
      },
      jumpToRef: (...args: Parameters<NonNullable<NotesCanvasWorkspaceProps['onJumpToRef']>>) => {
        leaveCanvas();
        outwardRef.current.onJumpToRef?.(...args);
      },
    };
  }, [docId]);

  const ensureAndLoad = useCallback(
    async (preferredPageId?: string | null) => {
      if (await flushCanvasRef.current?.() === false) return;
      const request = ++pageRequestRef.current;
      setLoading(true);
      setError(null);
      try {
        const pending = pendingCanvasSaves.get(viewId);
        if (pending) {
          await pending.settled;
          preferredPageId = pending.pageId;
        }
        let nextTree = await notesClient.listTree();
        if (request !== pageRequestRef.current) return;
        let snap: NotePageSnapshot | null = null;
        if (preferredPageId && nextTree.pages.some((p) => p.id === preferredPageId)) {
          snap = await notesClient.loadPage(preferredPageId);
        } else if (nextTree.pages.length > 0) {
          snap = await notesClient.loadPage(nextTree.pages[0]!.id);
        } else {
          snap = await notesClient.ensureDefaultPage({
            defaultNotebookTitle: tRef.current('notes.default_notebook'),
            defaultSectionTitle: tRef.current('notes.default_section'),
            defaultPageTitle: tRef.current('notes.default_page'),
          });
          nextTree = await notesClient.listTree();
        }
        if (request !== pageRequestRef.current) return;
        loadedPageIdRef.current = snap.page.id;
        setTree(nextTree);
        setFocusBlockRequest(null);
        setActiveSnapshot(snap);
        titleCbRef.current?.(snap.page.id, snap.page.title);
      } catch (err) {
        if (request !== pageRequestRef.current) return;
        setError(err instanceof Error ? err.message : tRef.current('notes.save_failed'));
      } finally {
        if (request === pageRequestRef.current) setLoading(false);
      }
    },
    [viewId],
  );

  useEffect(() => {
    if (initialPageId && loadedPageIdRef.current === initialPageId) return;
    void ensureAndLoad(initialPageId);
  }, [ensureAndLoad, initialPageId]);

  useEffect(() => {
    const activeId = activeSnapshot?.page.id ?? null;
    if (activeId && focused) {
      // Persist the last-visited canvas page across single-pane tab switches so
      // cross-viewer excerpts land on the user's chosen page rather than page 1.
      setActiveNotesPageId(activeId);
    }
  }, [activeSnapshot?.page.id, focused]);

  // "Go to card" from an excerpt notice, for a page already shown or one that has just loaded.
  useEffect(() => {
    const pageId = activeSnapshot?.page.id;
    if (!pageId) return;
    const show = (blockId: string) =>
      setFocusBlockRequest({ pageId, blockId, seq: ++pageRequestRef.current });
    const pending = takePendingNotesBlock(pageId);
    if (pending) show(pending);
    return subscribeNotesBlock((wantedPageId, blockId) => {
      if (wantedPageId !== pageId) return false;
      show(blockId);
      return true;
    });
  }, [activeSnapshot?.page.id]);

  useEffect(() => {
    return subscribeNotesPageChanged((changedPageId, sourceViewId) => {
      if (sourceViewId && sourceViewId === viewId) return;
      if (loadedPageIdRef.current !== changedPageId) return;
      void (async () => {
        try {
          if (await flushCanvasRef.current?.() === false) return;
          const snap = await notesClient.loadPage(changedPageId);
          if (loadedPageIdRef.current !== changedPageId) return;
          if (externalMergeRef.current) {
            externalMergeRef.current(snap);
          } else {
            setActiveSnapshot(snap);
          }
        } catch {
          // ignore transient reload failure
        }
      })();
    });
  }, [viewId]);

  // Files can be moved or deleted by other programs while the page is closed or in the background.
  useEffect(() => {
    const pageId = activeSnapshot?.page.id;
    if (!pageId) return;
    const check = () => void checkNotesSources(pageId);
    const timer = window.setTimeout(check, SOURCE_CHECK_DELAY_MS);
    window.addEventListener('focus', check);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', check);
    };
  }, [activeSnapshot?.page.id]);

  const runRelink = useCallback(
    async (question: RelinkQuestion, all: boolean) => {
      setRelinkQuestion(null);
      setError(null);
      setNoticeInfo(null);
      try {
        if (await flushCanvasRef.current?.() === false) return;
        const res = await notesClient.relinkSource({
          oldUri: question.oldUri,
          newUri: question.newUri,
          blockId: all ? null : question.blockId,
          acceptDifferent: question.differs,
        });
        if (res.content_differs) {
          setRelinkQuestion({ ...question, all, differs: true });
          return;
        }
        setNoticeInfo(t('notes.relink_done', { count: res.blocks, name: question.name }));
        const pageId = loadedPageIdRef.current;
        if (!isTauriRuntime() && pageId) publishNotesPageChanged(pageId);
      } catch {
        setError(t('notes.relink_failed'));
      }
    },
    [t],
  );

  const handleRelinkSource = useCallback(
    async (blockId: string, oldUri: string) => {
      try {
        const newUri = await systemClient.pickFileUri();
        if (!newUri) return;
        const cards = await notesClient.listReferences({ uri: oldUri });
        const others = cards.filter((card) => card.block_id !== blockId).length;
        const name = safeDecodeURIComponent(newUri.split(/[?#]/)[0]!.split('/').pop() ?? '');
        const question = { blockId, oldUri, newUri, name, others, all: true, differs: false };
        // With one card there is nothing to choose.
        if (others > 0) setRelinkQuestion(question);
        else await runRelink(question, true);
      } catch {
        setError(t('notes.relink_failed'));
      }
    },
    [runRelink, t],
  );
  const cancelRelink = useCallback(() => setRelinkQuestion(null), []);

  const refreshTree = useCallback(async () => {
    const nextTree = await notesClient.listTree();
    setTree(nextTree);
    return nextTree;
  }, []);

  useEffect(() => {
    return subscribeNotesTreeChanged(() => {
      void (async () => {
        try {
          const nextTree = await notesClient.listTree();
          setTree(nextTree);
          const curPageId = loadedPageIdRef.current;
          if (!curPageId) return;
          const livePage = nextTree.pages.find((p) => p.id === curPageId);
          if (!livePage) {
            await ensureAndLoad(null);
          } else {
            setActiveSnapshot((prev) => {
              if (!prev || prev.page.id !== livePage.id) return prev;
              if (
                prev.page.title === livePage.title &&
                prev.page.section_id === livePage.section_id
              ) {
                return prev;
              }
              return {
                ...prev,
                page: { ...prev.page, title: livePage.title, section_id: livePage.section_id },
              };
            });
            titleCbRef.current?.(livePage.id, livePage.title);
          }
        } catch {
          // ignore transient tree refresh failure
        }
      })();
    });
  }, [ensureAndLoad]);

  const handleSelectPage = useCallback(
    async (pageId: string, blockId?: string | null) => {
      // The last page asked for wins. Choosing a section opens its first page, and a page
      // clicked while that one loads must not be dropped.
      const request = ++pageRequestRef.current;
      const target = blockId ? { pageId, blockId, seq: request } : null;
      if (loadedPageIdRef.current === pageId) {
        setFocusBlockRequest(target);
        return;
      }
      try {
        if (await flushCanvasRef.current?.() === false || request !== pageRequestRef.current) return;
        const snap = await notesClient.loadPage(pageId);
        if (request !== pageRequestRef.current || await flushCanvasRef.current?.() === false) return;
        if (request !== pageRequestRef.current) return;
        loadedPageIdRef.current = snap.page.id;
        setFocusBlockRequest(target);
        setActiveSnapshot(snap);
        titleCbRef.current?.(snap.page.id, snap.page.title);
      } catch (err) {
        if (request !== pageRequestRef.current) return;
        setError(err instanceof Error ? err.message : t('notes.save_failed'));
      }
    },
    [t],
  );

  const runSafe = useCallback(
    async (fn: () => Promise<void>) => {
      try {
        setError(null);
        await fn();
      } catch (err) {
        setError(err instanceof Error ? err.message : t('notes.save_failed'));
      }
    },
    [t],
  );

  const handleCreateNotebook = useCallback(
    async (title: string) => {
      await runSafe(async () => {
        if (await flushCanvasRef.current?.() === false) return;
        const nb = await notesClient.createNotebook(title);
        const sec = await notesClient.createSection(nb.id, t('notes.default_section'));
        const page = await notesClient.createPage(sec.id, t('notes.default_page'));
        await refreshTree();
        await handleSelectPage(page.id);
      });
    },
    [handleSelectPage, refreshTree, runSafe, t],
  );

  const handleRenameNotebook = useCallback(
    async (nb: NotebookSummary, title: string) => {
      await runSafe(async () => {
        await notesClient.renameNotebook(nb.id, title);
        await refreshTree();
      });
    },
    [refreshTree, runSafe],
  );

  const handleDeleteNotebook = useCallback(
    async (nb: NotebookSummary) => {
      await runSafe(async () => {
        if (await flushCanvasRef.current?.() === false) return;
        const activeId = getActiveNotesPageId();
        const sectionIds = new Set(
          tree.sections.filter((s) => s.notebook_id === nb.id).map((s) => s.id),
        );
        const heldActive =
          activeId !== null &&
          tree.pages.some((p) => p.id === activeId && sectionIds.has(p.section_id));
        await notesClient.deleteNotebook(nb.id);
        if (heldActive) setActiveNotesPageId(null);
        await ensureAndLoad(activeSnapshot?.page.id);
      });
    },
    [activeSnapshot?.page.id, ensureAndLoad, runSafe, tree.pages, tree.sections],
  );

  const handleExportNotebookOvnote = useCallback(
    async (nb: NotebookSummary) => {
      setError(null);
      setNoticeInfo(null);
      try {
        if (await flushCanvasRef.current?.() === false) return;
        const targetUri = await notesClient.pickExportOvnoteUri(`${nb.title}.ovnote`);
        if (!targetUri) return;
        const res = await notesClient.exportOvnote({
          scope: 'notebook',
          targetId: nb.id,
          outputUri: targetUri,
        });
        const { text, incomplete } = exportSummary(t, res);
        (incomplete ? setError : setNoticeInfo)(text);
      } catch {
        setError(t('notes.export_failed'));
      }
    },
    [t],
  );

  const handleImportOvnote = useCallback(async () => {
    setError(null);
    setNoticeInfo(null);
    try {
      if (await flushCanvasRef.current?.() === false) return;
      const inputUri = await systemClient.pickFileUri();
      if (!inputUri) return;
      const res = await notesClient.importOvnote(inputUri);
      await refreshTree();
      if (res.first_page_id) {
        await handleSelectPage(res.first_page_id);
      }
      setNoticeInfo(
        t('notes.import_success', {
          pages: res.pages_imported,
          assets: res.managed_assets_imported,
        }),
      );
    } catch {
      setError(t('notes.import_failed'));
    }
  }, [handleSelectPage, refreshTree, t]);

  const handleExportNotebookMarkdown = useCallback(
    async (nb: NotebookSummary) => {
      setError(null);
      setNoticeInfo(null);
      try {
        if (await flushCanvasRef.current?.() === false) return;
        const dirUri = await systemClient.pickDirectoryUri();
        if (!dirUri) return;
        const res = await notesClient.exportMarkdownDir({
          scope: 'notebook',
          targetId: nb.id,
          outputDirUri: dirUri,
        });
        const { text, incomplete } = exportSummary(t, res);
        (incomplete ? setError : setNoticeInfo)(text);
      } catch {
        setError(t('notes.export_failed'));
      }
    },
    [t],
  );

  const handleCreateSection = useCallback(
    async (notebookId: string, title: string) => {
      await runSafe(async () => {
        if (await flushCanvasRef.current?.() === false) return;
        const sec = await notesClient.createSection(notebookId, title);
        const page = await notesClient.createPage(sec.id, t('notes.default_page'));
        await refreshTree();
        await handleSelectPage(page.id);
      });
    },
    [handleSelectPage, refreshTree, runSafe, t],
  );

  const handleRenameSection = useCallback(
    async (sec: NoteSectionSummary, title: string) => {
      await runSafe(async () => {
        await notesClient.renameSection(sec.id, title);
        await refreshTree();
      });
    },
    [refreshTree, runSafe],
  );

  const handleDeleteSection = useCallback(
    async (sec: NoteSectionSummary) => {
      await runSafe(async () => {
        if (await flushCanvasRef.current?.() === false) return;
        const activeId = getActiveNotesPageId();
        const heldActive =
          activeId !== null &&
          tree.pages.some((p) => p.id === activeId && p.section_id === sec.id);
        await notesClient.deleteSection(sec.id);
        if (heldActive) setActiveNotesPageId(null);
        await ensureAndLoad(activeSnapshot?.page.id);
      });
    },
    [activeSnapshot?.page.id, ensureAndLoad, runSafe, tree.pages],
  );

  const handleCreatePage = useCallback(
    async (sectionId: string, title: string) => {
      await runSafe(async () => {
        if (await flushCanvasRef.current?.() === false) return;
        const page = await notesClient.createPage(sectionId, title);
        await refreshTree();
        await handleSelectPage(page.id);
      });
    },
    [handleSelectPage, refreshTree, runSafe],
  );

  const handleRenamePage = useCallback(
    async (page: NotePageSummary, title: string) => {
      await runSafe(async () => {
        await notesClient.renamePage(page.id, title);
        await refreshTree();
        if (loadedPageIdRef.current === page.id) {
          setActiveSnapshot((prev) =>
            prev ? { ...prev, page: { ...prev.page, title } } : prev,
          );
          titleCbRef.current?.(page.id, title);
        }
      });
    },
    [refreshTree, runSafe],
  );

  const handleDeletePage = useCallback(
    async (page: NotePageSummary) => {
      await runSafe(async () => {
        if (await flushCanvasRef.current?.() === false) return;
        await notesClient.deletePage(page.id);
        if (getActiveNotesPageId() === page.id) {
          setActiveNotesPageId(null);
        }
        await ensureAndLoad(activeSnapshot?.page.id === page.id ? null : activeSnapshot?.page.id);
      });
    },
    [activeSnapshot?.page.id, ensureAndLoad, runSafe],
  );

  const handleReorderSections = useCallback(
    async (notebookId: string, orderedIds: string[]) => {
      await runSafe(async () => {
        await notesClient.reorderSections(notebookId, orderedIds);
        await refreshTree();
      });
    },
    [refreshTree, runSafe],
  );

  const handleMoveSection = useCallback(
    async (sectionId: string, targetNotebookId: string) => {
      await runSafe(async () => {
        await notesClient.moveSection(sectionId, targetNotebookId);
        await refreshTree();
      });
    },
    [refreshTree, runSafe],
  );

  const handleReorderPages = useCallback(
    async (sectionId: string, orderedIds: string[]) => {
      await runSafe(async () => {
        await notesClient.reorderPages(sectionId, orderedIds);
        await refreshTree();
      });
    },
    [refreshTree, runSafe],
  );

  const handleMovePage = useCallback(
    async (pageId: string, targetSectionId: string) => {
      await runSafe(async () => {
        await notesClient.movePage(pageId, targetSectionId);
        await refreshTree();
      });
    },
    [refreshTree, runSafe],
  );

  const handleDuplicatePage = useCallback(
    async (page: NotePageSummary) => {
      await runSafe(async () => {
        if (await flushCanvasRef.current?.() === false) return;
        const copyTitle = t('notes.duplicate_page_title', { title: page.title });
        const snap = await notesClient.duplicatePage(page.id, copyTitle);
        await refreshTree();
        pageRequestRef.current += 1;
        loadedPageIdRef.current = snap.page.id;
        setFocusBlockRequest(null);
        setActiveSnapshot(snap);
        titleCbRef.current?.(snap.page.id, snap.page.title);
      });
    },
    [refreshTree, runSafe, t],
  );

  const handleSearchNotebook = useCallback(
    async (notebookId: string | null, query: string): Promise<NotesSearchHit[]> => {
      // Best-effort flush so fresh edits can be indexed without blocking search on save conflicts.
      await flushCanvasRef.current?.().catch(() => false);
      return notesClient.searchNotebook(notebookId, query, 50);
    },
    [],
  );

  const handleLoadTrash = useCallback(async (): Promise<NotesTrashItem[]> => {
    const snap = await notesClient.listTrash();
    return snap.items;
  }, []);

  const handleEmptyTrash = useCallback(async () => {
    await notesClient.emptyTrash();
  }, []);

  const handleRestoreTrashItem = useCallback(
    async (item: NotesTrashItem) => {
      // A failed restore is reported in the trash dialog, which keeps the entry.
      if (item.kind === 'notebook') {
        await notesClient.restoreNotebook(item.id);
      } else if (item.kind === 'section') {
        await notesClient.restoreSection(item.id);
      } else {
        await notesClient.restorePage(item.id);
      }
      await runSafe(async () => {
        await refreshTree();
        if (item.kind === 'page') {
          await handleSelectPage(item.id);
        }
      });
    },
    [handleSelectPage, refreshTree, runSafe],
  );

  return (
    <div
      data-testid="notes-canvas-workspace"
      className="flex min-h-0 min-w-0 flex-1 overflow-hidden bg-[var(--ov-bg)] text-[var(--ov-fg)]"
    >
      {sidebarOpen && !zenMode && (
        <NotesSidebarTree
          tree={tree}
          activePageId={activeSnapshot?.page.id ?? null}
          busy={loading}
          onSelectPage={(id) => void handleSelectPage(id)}
          onOpenPageInNewTab={onOpenPageInNewTab}
          onCreateNotebook={(title) => void handleCreateNotebook(title)}
          onRenameNotebook={(nb, title) => void handleRenameNotebook(nb, title)}
          onDeleteNotebook={(nb) => void handleDeleteNotebook(nb)}
          onExportNotebookOvnote={(nb) => void handleExportNotebookOvnote(nb)}
          onExportNotebookMarkdown={(nb) => void handleExportNotebookMarkdown(nb)}
          onImportOvnote={() => void handleImportOvnote()}
          onCreateSection={(nbId, title) => void handleCreateSection(nbId, title)}
          onRenameSection={(sec, title) => void handleRenameSection(sec, title)}
          onDeleteSection={(sec) => void handleDeleteSection(sec)}
          onReorderSections={(nbId, ordered) => void handleReorderSections(nbId, ordered)}
          onMoveSection={(secId, targetNbId) => void handleMoveSection(secId, targetNbId)}
          onCreatePage={(secId, title) => void handleCreatePage(secId, title)}
          onRenamePage={(page, title) => void handleRenamePage(page, title)}
          onDeletePage={(page) => void handleDeletePage(page)}
          onReorderPages={(secId, ordered) => void handleReorderPages(secId, ordered)}
          onMovePage={(pgId, targetSecId) => void handleMovePage(pgId, targetSecId)}
          onDuplicatePage={(pg) => void handleDuplicatePage(pg)}
          onSearchNotebook={handleSearchNotebook}
          onSelectSearchHit={(hit) => void handleSelectPage(hit.page_id, hit.block_id)}
          onLoadTrash={handleLoadTrash}
          onRestoreTrashItem={handleRestoreTrashItem}
          onEmptyTrash={handleEmptyTrash}
        />
      )}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {noticeInfo && !error && (
          <div
            role="status"
            data-testid="notes-workspace-notice"
            className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-accent-soft)] px-3 py-1.5 text-xs text-[var(--ov-fg)]"
          >
            <span className="min-w-0 wrap-anywhere">{noticeInfo}</span>
            <button
              type="button"
              onClick={() => setNoticeInfo(null)}
              className="ov-btn-ghost h-5 px-1.5"
            >
              {t('entitlement.close')}
            </button>
          </div>
        )}
        {error && (
          <div
            role="alert"
            className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-log-error-bg)] px-3 py-1.5 text-xs text-[var(--ov-danger)]"
          >
            <span className="min-w-0 wrap-anywhere">{error}</span>
            <button
              type="button"
              onClick={() => setError(null)}
              className="ov-btn-ghost h-5 px-1.5"
            >
              {t('entitlement.close')}
            </button>
          </div>
        )}
        {loading && !activeSnapshot ? (
          <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
            {t('app.loading')}
          </div>
        ) : activeSnapshot ? (
          <CanvasViewportStage
            key={activeSnapshot.page.id}
            viewId={viewId}
            docId={docId}
            pageSnapshot={activeSnapshot}
            pageTitle={activeSnapshot.page.title}
            notebookTitle={(() => {
              const liveSecId =
                tree.pages.find((p) => p.id === activeSnapshot.page.id)?.section_id ??
                activeSnapshot.page.section_id;
              return tree.notebooks.find(
                (n) => n.id === tree.sections.find((s) => s.id === liveSecId)?.notebook_id,
              )?.title;
            })()}
            sectionTitle={(() => {
              const liveSecId =
                tree.pages.find((p) => p.id === activeSnapshot.page.id)?.section_id ??
                activeSnapshot.page.section_id;
              return tree.sections.find((s) => s.id === liveSecId)?.title;
            })()}
            onRenamePage={(title) => void handleRenamePage(activeSnapshot.page, title)}
            focusBlockRequest={focusBlockRequest}
            flushRef={flushCanvasRef}
            externalMergeRef={externalMergeRef}
            sidebarOpen={sidebarOpen}
            onToggleSidebar={() => setSidebarOpen((prev) => !prev)}
            onOpenUri={onOpenUri && outward.openUri}
            onOpenWithDefaultApp={onOpenWithDefaultApp}
            onLocateInExplorer={onLocateInExplorer && outward.locate}
            onEditUri={onEditUri && outward.editUri}
            onJumpToRef={onJumpToRef && outward.jumpToRef}
            onRelinkSource={handleRelinkSource}
          />
        ) : null}
      </div>
      {relinkQuestion && (
        <RelinkSourceDialog
          key={`${relinkQuestion.newUri}:${relinkQuestion.differs}`}
          question={relinkQuestion}
          onCancel={cancelRelink}
          onConfirm={(all) => void runRelink(relinkQuestion, all)}
        />
      )}
    </div>
  );
}
