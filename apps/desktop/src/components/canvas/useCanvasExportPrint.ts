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
  type Scene,
} from './canvasExport';
import { boundsOf } from './canvasFrames';
import { docToMarkdown, docToText, type NoteDoc } from './noteDoc';

export interface UseCanvasExportPrintOptions {
  docId?: number;
  pageId: string;
  pageTitleRef: MutableRefObject<string>;
  blocksRef: MutableRefObject<CanvasBlockDto[]>;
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

  /** Mounts every block without selection marks, then hands the page over as a scene. */
  const withScene = useCallback(
    async (use: (scene: Scene) => Promise<void> | void) => {
      if (sceneBusyRef.current) return;
      if (importsRef.current.size && !(await flushAfterImports())) return;
      if (sceneBusyRef.current) return;
      discardEphemeralBlockIfEmpty();
      const bounds = boundsOf(blocksRef.current);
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
        const scene = await buildScene(worldRef.current, boundsOf(blocksRef.current) ?? bounds);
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
    handlePrint,
  };
}
