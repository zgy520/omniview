import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { TFunction } from 'i18next';
import type { CanvasBlockDto } from '../../generated/core';
import { exportTextFile } from '../../services/exportTextFile';
import { saveSnapshotToActiveDir } from '../../services/notesBridge';
import { notesClient } from '../../services/notesClient';
import { systemClient } from '../../services/systemClient';
import { fileDisplayName } from '../../utils/directoryUri';
import { printReaderArticle } from '../../utils/readerPrint';
import {
  buildScene,
  exportFileName,
  exportSummary,
  measureExport,
  mountPrintScene,
  sceneToPng,
  selectionToMarkdown,
  type Scene,
} from './canvasExport';
import { boundsOf, isFrame, withFrameContents } from './canvasFrames';
import { docToMarkdown, docToText, type NoteDoc } from './noteDoc';

export interface UseCanvasExportPrintOptions {
  docId?: number;
  pageId: string;
  pageTitleRef: MutableRefObject<string>;
  blocksRef: MutableRefObject<CanvasBlockDto[]>;
  selectedBlockIdsRef: MutableRefObject<ReadonlySet<string>>;
  importsRef: MutableRefObject<Set<Promise<boolean>>>;
  sceneBusyRef: MutableRefObject<boolean>;
  stageRef: MutableRefObject<HTMLDivElement | null>;
  worldRef: MutableRefObject<HTMLDivElement | null>;
  t: TFunction;
  flushAfterImports: () => Promise<boolean>;
  discardEphemeralBlockIfEmpty: () => { wx: number; wy: number } | null;
  setCapturing: Dispatch<SetStateAction<boolean>>;
  setEditingBlockId: Dispatch<SetStateAction<string | null>>;
  setSelectedBlockIds: Dispatch<SetStateAction<Set<string>>>;
  setSelectedEdgeId: Dispatch<SetStateAction<string | null>>;
  setNoticeError: Dispatch<SetStateAction<string | null>>;
  setNoticeInfo: Dispatch<SetStateAction<string | null>>;
  onEditUri?: (uri: string, line?: number, opts?: { forceReload?: boolean }) => void;
}

export function useCanvasExportPrint({
  docId,
  pageId,
  pageTitleRef,
  blocksRef,
  selectedBlockIdsRef,
  importsRef,
  sceneBusyRef,
  stageRef,
  worldRef,
  t,
  flushAfterImports,
  discardEphemeralBlockIfEmpty,
  setCapturing,
  setEditingBlockId,
  setSelectedBlockIds,
  setSelectedEdgeId,
  setNoticeError,
  setNoticeInfo,
  onEditUri,
}: UseCanvasExportPrintOptions) {
  const handleExportTextBlockToFile = useCallback(
    async (doc: NoteDoc) => {
      try {
        const imageNote = t('notes.image_not_included');
        const saved = await exportTextFile('note.md', (targetUri) => {
          const lower = targetUri.split(/[?#]/)[0]?.toLowerCase() ?? '';
          // A file saved on its own cannot carry pictures.
          return lower.endsWith('.md') || lower.endsWith('.markdown')
            ? docToMarkdown(doc, (_, alt) => [`[${imageNote}]`, alt].filter(Boolean).join(' '))
            : docToText(doc, { links: true, imageNote });
        });
        if (!saved) return;
        if (saved.status !== 'saved') {
          setNoticeError(t('notes.save_failed'));
          return;
        }
        onEditUri?.(saved.uri, undefined, { forceReload: true });
      } catch {
        setNoticeError(t('notes.save_failed'));
      }
    },
    [onEditUri, setNoticeError, t],
  );

  const handleExportOvnote = useCallback(async () => {
    setNoticeError(null);
    setNoticeInfo(null);
    try {
      if (!(await flushAfterImports())) return;
      const targetUri = await notesClient.pickExportOvnoteUri(
        `${pageTitleRef.current}.ovnote`,
      );
      if (!targetUri) return;
      const res = await notesClient.exportOvnote({
        scope: 'page',
        targetId: pageId,
        outputUri: targetUri,
      });
      const { text, incomplete } = exportSummary(t, res);
      (incomplete ? setNoticeError : setNoticeInfo)(text);
    } catch {
      setNoticeError(t('notes.export_failed'));
    }
  }, [flushAfterImports, pageId, pageTitleRef, setNoticeError, setNoticeInfo, t]);

  const handleExportMarkdownDir = useCallback(async () => {
    setNoticeError(null);
    setNoticeInfo(null);
    try {
      if (!(await flushAfterImports())) return;
      const dirUri = await systemClient.pickDirectoryUri();
      if (!dirUri) return;
      const res = await notesClient.exportMarkdownDir({
        scope: 'page',
        targetId: pageId,
        outputDirUri: dirUri,
      });
      const { text, incomplete } = exportSummary(t, res);
      (incomplete ? setNoticeError : setNoticeInfo)(text);
    } catch {
      setNoticeError(t('notes.export_failed'));
    }
  }, [flushAfterImports, pageId, setNoticeError, setNoticeInfo, t]);

  /** Mounts every block without selection marks, then hands the page (or selected subset) over as a scene. */
  const withScene = useCallback(
    async (
      use: (scene: Scene) => Promise<void> | void,
      targetBlockIds?: ReadonlySet<string>,
    ) => {
      if (sceneBusyRef.current) return;
      if (importsRef.current.size && !(await flushAfterImports())) return;
      if (sceneBusyRef.current) return;
      discardEphemeralBlockIfEmpty();
      const targetBlocks = targetBlockIds
        ? blocksRef.current.filter((b) => targetBlockIds.has(b.id))
        : blocksRef.current;
      const bounds = boundsOf(targetBlocks);
      if (!bounds) {
        setNoticeError(t('notes.export_empty'));
        return;
      }
      setNoticeError(null);
      setNoticeInfo(null);
      setEditingBlockId(null);
      setSelectedBlockIds(new Set());
      setSelectedEdgeId(null);
      sceneBusyRef.current = true;
      const start = performance.now();
      setCapturing(true);
      try {
        // Two frames: one to mount the blocks, one for text to settle on its height.
        for (let i = 0; i < 2; i += 1) {
          await new Promise((resolve) => window.requestAnimationFrame(resolve));
        }
        if (!worldRef.current) return;
        const freshTargets = targetBlockIds
          ? blocksRef.current.filter((b) => targetBlockIds.has(b.id))
          : blocksRef.current;
        const scene = await buildScene(
          worldRef.current,
          boundsOf(freshTargets) ?? bounds,
          targetBlockIds,
        );
        measureExport('scene', start);
        // The clone owns the snapshot now. Stop rendering offscreen blocks during encoding.
        setCapturing(false);
        await use(scene);
      } catch {
        setNoticeError(t('notes.export_failed'));
      } finally {
        sceneBusyRef.current = false;
        setCapturing(false);
      }
    },
    [
      blocksRef,
      discardEphemeralBlockIfEmpty,
      flushAfterImports,
      importsRef,
      sceneBusyRef,
      setCapturing,
      setEditingBlockId,
      setNoticeError,
      setNoticeInfo,
      setSelectedBlockIds,
      setSelectedEdgeId,
      t,
      worldRef,
    ],
  );

  const handleExportSelectionPng = useCallback(() => {
    const sel = selectedBlockIdsRef.current;
    if (sel.size === 0) return;
    const expanded = withFrameContents(sel, blocksRef.current);
    const frameTitle =
      sel.size === 1
        ? (() => {
            const single = blocksRef.current.find((b) => sel.has(b.id) && isFrame(b));
            if (!single) return '';
            try {
              const p = JSON.parse(single.payload_json) as { title?: unknown };
              return typeof p.title === 'string' ? p.title.trim() : '';
            } catch {
              return '';
            }
          })()
        : '';
    return withScene(async (scene) => {
      const png = await sceneToPng(scene, stageRef.current!);
      const dirUri = await systemClient.pickDirectoryUri();
      if (!dirUri) return;
      const start = performance.now();
      const baseTitle = frameTitle || `${pageTitleRef.current}-selection`;
      const saved = await saveSnapshotToActiveDir(dirUri, exportFileName(baseTitle), png);
      measureExport('save', start);
      if (scene.missingImages) {
        setNoticeError(t('notes.export_incomplete', { missing: scene.missingImages }));
      } else {
        setNoticeInfo(t('notes.export_png_success', { name: fileDisplayName(saved) }));
      }
    }, expanded);
  }, [blocksRef, pageTitleRef, selectedBlockIdsRef, setNoticeError, setNoticeInfo, stageRef, t, withScene]);

  const handleExportSelectionMarkdown = useCallback(async () => {
    const sel = selectedBlockIdsRef.current;
    if (sel.size === 0) return;
    const expanded = withFrameContents(sel, blocksRef.current);
    const subset = blocksRef.current.filter((b) => expanded.has(b.id));
    if (subset.length === 0) {
      setNoticeError(t('notes.export_empty'));
      return;
    }
    try {
      const md = selectionToMarkdown(subset, t('notes.image_not_included'));
      if (!md.trim()) {
        setNoticeError(t('notes.export_empty'));
        return;
      }
      const saved = await exportTextFile(
        `${exportFileName(pageTitleRef.current).replace(/\.png$/i, '')}-selection.md`,
        () => md,
      );
      if (!saved) return;
      if (saved.status !== 'saved') {
        setNoticeError(t('notes.save_failed'));
        return;
      }
      onEditUri?.(saved.uri, undefined, { forceReload: true });
    } catch {
      setNoticeError(t('notes.export_failed'));
    }
  }, [blocksRef, onEditUri, pageTitleRef, selectedBlockIdsRef, setNoticeError, t]);

  const handleExportPng = useCallback(
    () =>
      withScene(async (scene) => {
        const png = await sceneToPng(scene, stageRef.current!);
        const dirUri = await systemClient.pickDirectoryUri();
        if (!dirUri) return;
        // A file of the same name is kept, the new one gets a number.
        const start = performance.now();
        const saved = await saveSnapshotToActiveDir(
          dirUri,
          exportFileName(pageTitleRef.current),
          png,
        );
        measureExport('save', start);
        if (scene.missingImages) {
          setNoticeError(t('notes.export_incomplete', { missing: scene.missingImages }));
        } else {
          setNoticeInfo(t('notes.export_png_success', { name: fileDisplayName(saved) }));
        }
      }),
    [pageTitleRef, setNoticeError, setNoticeInfo, stageRef, t, withScene],
  );

  const handlePrint = useCallback(
    () =>
      withScene((scene) => {
        if (scene.missingImages) {
          setNoticeError(t('notes.export_incomplete', { missing: scene.missingImages }));
        }
        const sheet = mountPrintScene(scene, docId);
        printReaderArticle('canvas', window, docId, () => sheet.remove());
      }),
    [docId, setNoticeError, t, withScene],
  );

  return {
    handleExportTextBlockToFile,
    handleExportOvnote,
    handleExportMarkdownDir,
    handleExportPng,
    handleExportSelectionPng,
    handleExportSelectionMarkdown,
    handlePrint,
  };
}
