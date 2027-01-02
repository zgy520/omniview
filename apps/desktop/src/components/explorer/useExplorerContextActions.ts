import {
  useCallback,
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type SetStateAction,
} from 'react';
import type { TFunction } from 'i18next';
import type { ExplorerItem } from '../../generated/core';
import { usePointerDrag } from '../../hooks/usePointerDrag';
import { explorerClient } from '../../services/explorerClient';
import { tryDispatchCanvasOsDrop } from '../../services/notesBridge';
import { systemClient } from '../../services/systemClient';
import {
  verifyCollectionEntry,
  type CollectionEntry,
} from './collection';
import { compareModeFor, type CompareMode, type CompareTarget } from './compare';
import type {
  ExplorerContextActionId,
  ExplorerFolderActionId,
} from './contextActions';
import {
  logicalChildUri,
  parentOfFileUri,
  sameDirectoryUri,
} from './directoryUri';
import type { ExplorerFileOpDialogState } from './ExplorerFileOpDialogs';
import {
  canDropExplorerItems,
  dragUrisFor,
  type CutPaste,
  type ExplorerDragPayload,
} from './fileClipboard';
import { selectSingle, type SelectionResult, type SelectionSizes } from './selection';
import type { ExplorerFileOpsStateRef } from './useExplorerFileOps';
import type { ExplorerWindowCache } from './windowCache';

export interface ExplorerContextMenuState {
  x: number;
  y: number;
  /** null is the folder itself. */
  item: ExplorerItem | null;
}

export interface UseExplorerContextActionsOptions {
  viewId: string;
  uri: string;
  cache: ExplorerWindowCache;
  stateRef: MutableRefObject<ExplorerFileOpsStateRef>;
  searchingRef: MutableRefObject<boolean>;
  shownUriRef: MutableRefObject<string | null>;
  snapshotIdRef: MutableRefObject<number>;
  inflightRef: MutableRefObject<Map<number, Promise<void>>>;
  rangeRows: MutableRefObject<{ snapshotId: number; items: Map<string, ExplorerItem> } | null>;
  focusKeyRef: MutableRefObject<string | null>;
  anchorIndexRef: MutableRefObject<number>;
  pinnedPreviewRef: MutableRefObject<{ name: string; generation: string } | null>;
  collectionVisit: MutableRefObject<number>;
  previewGenRef: MutableRefObject<number>;
  previewStatus: string;
  entryUri: (item: ExplorerItem) => string | null;
  resolveItemUri: (
    item: Pick<ExplorerItem, 'name'> & Partial<Pick<ExplorerItem, 'uri' | 'is_link' | 'kind'>>,
    snapshotId?: number,
  ) => Promise<string | null>;
  setContextMenu: Dispatch<SetStateAction<ExplorerContextMenuState | null>>;
  setPropertiesItem: Dispatch<SetStateAction<ExplorerItem | null>>;
  setOsClipboardReady: Dispatch<SetStateAction<boolean>>;
  setFileOpNotice: (text: string | null, failed?: boolean) => void;
  setFileOpError: Dispatch<SetStateAction<string | null>>;
  setFileOpDialog: Dispatch<SetStateAction<ExplorerFileOpDialogState | null>>;
  setFocusIndex: Dispatch<SetStateAction<number>>;
  setCollectionOpen: Dispatch<SetStateAction<boolean>>;
  setPinnedPreview: Dispatch<SetStateAction<{ name: string; generation: string } | null>>;
  setPreviewStatus: (status: 'idle') => void;
  applySelection: (result: SelectionResult, source: ExplorerItem | SelectionSizes) => void;
  collect: (items: { uri: string; name: string; dirUri: string }[]) => void;
  navigate: (targetUri: string) => void;
  openItem: (item: ExplorerItem) => Promise<void>;
  onOpenDocument: (
    uri: string,
    source?: { viewId: string; uri: string },
    promotion?: { previewDocId: number; fingerprint: string },
  ) => Promise<boolean> | boolean | void;
  onEditDocument?: (uri: string, source?: { viewId: string; uri: string }) => Promise<boolean> | boolean | void;
  openWithDefaultApp: (uri: string) => void | Promise<void>;
  runSystemAction: (
    target: string | ExplorerItem,
    action: (resource: string) => void | Promise<void>,
  ) => Promise<void>;
  runTransfer: (
    uris: string[],
    destDirUri: string,
    mode: 'move' | 'copy',
    policy: 'ask' | 'skip' | 'auto_rename' | 'overwrite',
    cut?: CutPaste | null,
  ) => Promise<void>;
  copyOrCutSelected: (mode: 'cut' | 'copy', primary?: ExplorerItem) => Promise<void>;
  pasteInto: (destDirUri: string) => Promise<void>;
  openRenameForItem: (item: ExplorerItem) => Promise<void>;
  openBatchRename: (primary?: ExplorerItem) => Promise<void>;
  compressSelectedToZip: (primary: ExplorerItem) => Promise<void>;
  extractZipEntry: (item: ExplorerItem, intoSubfolder: boolean) => Promise<void>;
  triggerTrashDelete: (primary?: ExplorerItem) => Promise<void>;
  openPermanentDeleteConfirm: (primary?: ExplorerItem) => Promise<void>;
  refresh: () => Promise<void>;
  pasteLocation: () => Promise<void>;
  cancelPreviewRequest: () => void;
  schedulePreview: (item: ExplorerItem | null, delayMs?: number) => void;
  onCompareSelected?: (mode: CompareMode, targets: [CompareTarget, CompareTarget]) => void;
  t: TFunction<'common'>;
}

export function useExplorerContextActions({
  viewId,
  uri,
  cache,
  stateRef,
  searchingRef,
  shownUriRef,
  snapshotIdRef,
  inflightRef,
  rangeRows,
  focusKeyRef,
  anchorIndexRef,
  pinnedPreviewRef,
  collectionVisit,
  previewGenRef,
  previewStatus,
  entryUri,
  resolveItemUri,
  setContextMenu,
  setPropertiesItem,
  setOsClipboardReady,
  setFileOpNotice,
  setFileOpError,
  setFileOpDialog,
  setFocusIndex,
  setCollectionOpen,
  setPinnedPreview,
  setPreviewStatus,
  applySelection,
  collect,
  navigate,
  openItem,
  onOpenDocument,
  onEditDocument,
  openWithDefaultApp,
  runSystemAction,
  runTransfer,
  copyOrCutSelected,
  pasteInto,
  openRenameForItem,
  openBatchRename,
  compressSelectedToZip,
  extractZipEntry,
  triggerTrashDelete,
  openPermanentDeleteConfirm,
  refresh,
  pasteLocation,
  cancelPreviewRequest,
  schedulePreview,
  onCompareSelected,
  t,
}: UseExplorerContextActionsOptions) {
  const buildDragPayload = useCallback(
    (item: ExplorerItem): ExplorerDragPayload | null => {
      if (item.kind === 'volume') return null;
      const selected = stateRef.current.selection.keys;
      const names =
        !searchingRef.current && selected.has(item.name) ? [...selected] : [item.name];
      const uris: string[] = [];
      const entryUris: string[] = [];
      const finalNames: string[] = [];
      const range = rangeRows.current?.snapshotId === snapshotIdRef.current ? rangeRows.current.items : null;
      for (const name of names) {
        const known = name === item.name ? item : range?.get(name) ?? cache.findByName(name);
        if (!known || known.kind === 'volume') {
          setFileOpNotice(t('explorer.fs_err_generic'), true);
          return null;
        }
        const own = logicalChildUri(uri, name, known.kind === 'directory');
        uris.push(known.uri ?? own);
        entryUris.push(entryUri(known) ?? own);
        finalNames.push(name);
      }
      if (uris.length === 0) return null;
      return { uris, entryUris, names: finalNames, sourceDirUri: uri };
    },
    [cache, entryUri, rangeRows, searchingRef, setFileOpNotice, snapshotIdRef, stateRef, t, uri],
  );

  const startDrag = usePointerDrag();
  const handleItemPointerDown = useCallback((item: ExplorerItem, down: ReactPointerEvent<HTMLElement>) => {
    const snapshot = snapshotIdRef.current;
    const requests = inflightRef.current;
    const selected = stateRef.current.selection.keys;
    const source = down.currentTarget;
    const valid = () => source.closest('[data-file-drop-ready]') && snapshot &&
      snapshotIdRef.current === snapshot && requests === inflightRef.current &&
      shownUriRef.current === uri && stateRef.current.selection.keys === selected;
    startDrag(down, () => {
      const payload = valid() && buildDragPayload(item);
      if (!payload) return null;
      return (hit, event) => {
        if (!valid() || source.contains(hit)) return null;
        const canvas = hit.closest<HTMLElement>('[data-file-canvas]');
        if (canvas) return {
          target: canvas, destination: canvas.dataset.fileCanvas, effect: 'copy',
          commit: () => tryDispatchCanvasOsDrop(payload.uris, event.clientX, event.clientY),
        };
        const target = hit.closest<HTMLElement>('[data-file-folder],[data-focus-folder],[data-file-surface]');
        if (!target?.closest('[data-file-drop-ready]')) return null;
        const dest = target.dataset.fileFolder ?? target.dataset.focusFolder ?? target.dataset.fileSurface;
        const mode = event.ctrlKey ? 'copy' : 'move';
        if (!dest || !canDropExplorerItems(payload, dest, mode)) return null;
        return { target, destination: dest, effect: mode, commit: () => void runTransfer(dragUrisFor(payload), dest, mode, 'ask') };
      };
    });
  }, [buildDragPayload, inflightRef, runTransfer, shownUriRef, snapshotIdRef, startDrag, stateRef, uri]);

  const runContextAction = useCallback(
    async (action: ExplorerContextActionId, item: ExplorerItem) => {
      setContextMenu(null);
      // A search hit lives in another folder: the selection here says nothing about it.
      const home = item.uri ? parentOfFileUri(item.uri) : null;
      if (action === 'collect' && item.uri && home && !sameDirectoryUri(home, uri)) {
        collect([{ uri: item.uri, name: item.name, dirUri: home }]);
        return;
      }
      // An action on a row outside the selection means that row, not the selection.
      const selected = stateRef.current.selection.keys;
      const targets = !searchingRef.current && selected.has(item.name) ? [...selected] : [item.name];
      switch (action) {
        case 'open':
          await openItem(item);
          break;
        case 'edit': {
          if (onEditDocument) {
            const targetUri = item.uri ?? (await resolveItemUri(item, snapshotIdRef.current));
            if (targetUri) {
              await onEditDocument(targetUri, { viewId, uri });
            }
          } else {
            await openItem(item);
          }
          break;
        }
        case 'open_default':
          return runSystemAction(item, openWithDefaultApp);
        case 'cut':
          await copyOrCutSelected('cut', item);
          break;
        case 'copy':
          await copyOrCutSelected('copy', item);
          break;
        case 'paste_into': {
          const targetUri = item.uri ?? (await resolveItemUri(item, snapshotIdRef.current));
          if (targetUri) await pasteInto(targetUri);
          break;
        }
        case 'rename':
          await openRenameForItem(item);
          break;
        case 'batch_rename':
          await openBatchRename(item);
          break;
        case 'compress_zip':
          await compressSelectedToZip(item);
          break;
        case 'extract_here':
          await extractZipEntry(item, false);
          break;
        case 'extract_to_folder':
          await extractZipEntry(item, true);
          break;
        case 'delete_trash':
          await triggerTrashDelete(item);
          break;
        case 'delete_permanent':
          await openPermanentDeleteConfirm(item);
          break;
        case 'reveal':
          return runSystemAction(item, systemClient.revealInFileManager);
        case 'copy_name':
          return runSystemAction(uri, () => navigator.clipboard.writeText(targets.join('\n')));
        case 'copy_path':
          // The host alone materializes the system path.
          return runSystemAction(item, systemClient.copySystemPath);
        case 'collect': {
          // The user can enter another folder before the host finishes resolving names.
          const snapshotId = snapshotIdRef.current;
          const toAdd: { uri: string; name: string; dirUri: string }[] = [];
          for (const name of targets) {
            const itemUri = await resolveItemUri(name === item.name ? item : { name }, snapshotId);
            if (itemUri) toAdd.push({ uri: itemUri, name, dirUri: uri });
          }
          collect(toAdd);
          break;
        }
        case 'add_to_canvas': {
          const snapshotId = snapshotIdRef.current;
          const entries: { uri: string; isDir: boolean }[] = [];
          for (const name of targets) {
            const known = name === item.name ? item : cache.findByName(name);
            const found = known?.uri ? known
              : (snapshotId && (await explorerClient.snapshotResolve(snapshotId, name).catch(() => null))?.item) || null;
            // One that is gone by now is counted as left out, like a folder.
            entries.push(found?.uri
              ? { uri: found.uri, isDir: found.kind !== 'file' }
              : { uri: '', isDir: true });
          }
          const added = await import('../canvas/addFiles')
            .then(({ addFilesToCanvas }) => addFilesToCanvas(entries, {
              defaultNotebookTitle: t('notes.default_notebook'),
              defaultSectionTitle: t('notes.default_section'),
              defaultPageTitle: t('notes.default_page'),
            }))
            .catch(() => false);
          if (!added) setFileOpNotice(t('explorer.add_to_canvas_failed'), true);
          break;
        }
        case 'properties':
          // Metadata only — never creates a document session.
          setPropertiesItem(item);
          break;
      }
    },
    [
      cache,
      collect,
      compressSelectedToZip,
      copyOrCutSelected,
      extractZipEntry,
      onEditDocument,
      openBatchRename,
      openItem,
      openPermanentDeleteConfirm,
      openRenameForItem,
      openWithDefaultApp,
      pasteInto,
      resolveItemUri,
      runSystemAction,
      searchingRef,
      setContextMenu,
      setFileOpNotice,
      setPropertiesItem,
      snapshotIdRef,
      stateRef,
      t,
      triggerTrashDelete,
      uri,
      viewId,
    ],
  );

  const runFolderAction = useCallback((action: ExplorerFolderActionId) => {
    setContextMenu(null);
    switch (action) {
      case 'new_folder':
        setFileOpError(null);
        setFileOpDialog({ kind: 'create_dir' });
        break;
      case 'new_file':
        setFileOpError(null);
        setFileOpDialog({ kind: 'create_file' });
        break;
      case 'paste': void pasteInto(uri); break;
      case 'refresh': void refresh(); break;
      case 'paste_path': void pasteLocation(); break;
      case 'reveal': void runSystemAction(uri, systemClient.revealInFileManager); break;
      case 'copy_path': void runSystemAction(uri, systemClient.copySystemPath); break;
    }
  }, [pasteInto, pasteLocation, refresh, runSystemAction, setContextMenu, setFileOpDialog, setFileOpError, uri]);

  const activateCollectionEntry = useCallback(async (entry: CollectionEntry, action: 'open' | 'preview') => {
    const visit = collectionVisit.current;
    cancelPreviewRequest();
    if (previewStatus === 'loading') setPreviewStatus('idle');
    const intent = previewGenRef.current;
    const item = await verifyCollectionEntry(entry);
    if (!item || visit !== collectionVisit.current || intent !== previewGenRef.current) return;
    if (item.kind === 'directory' || item.kind === 'volume') {
      setCollectionOpen(false);
      navigate(entry.uri);
    } else if (action === 'open') {
      void onOpenDocument(entry.uri, { viewId, uri });
    } else {
      setPinnedPreview(null);
      pinnedPreviewRef.current = null;
      schedulePreview(item);
    }
  }, [cancelPreviewRequest, collectionVisit, navigate, onOpenDocument, pinnedPreviewRef, previewGenRef, previewStatus, schedulePreview, setCollectionOpen, setPinnedPreview, setPreviewStatus, uri, viewId]);

  const onItemContextMenu = useCallback((
    index: number,
    item: ExplorerItem,
    e: ReactMouseEvent,
  ) => {
    e.preventDefault();
    if (!stateRef.current.selection.keys.has(item.name)) {
      setFocusIndex(index);
      focusKeyRef.current = item.name;
      anchorIndexRef.current = index;
      applySelection(selectSingle(stateRef.current.selection, item.name), item);
      // Right-click requests actions on metadata, not a document read.
      if (!pinnedPreviewRef.current) schedulePreview(null);
    }
    setContextMenu({ x: e.clientX, y: e.clientY, item });
    void systemClient.readOsFileClipboard().then((res) => {
      setOsClipboardReady(Boolean(res && res.uris.length > 0));
    }).catch(() => setOsClipboardReady(false));
  }, [anchorIndexRef, applySelection, focusKeyRef, pinnedPreviewRef, schedulePreview, setContextMenu, setFocusIndex, setOsClipboardReady, stateRef]);

  const compareSelected = useCallback(async () => {
    const keys = stateRef.current.selection.keys;
    const names = [...keys];
    const mode = compareModeFor(names);
    if (!mode || !onCompareSelected) return;
    const targets: CompareTarget[] = [];
    for (const name of names) {
      const itemUri = await resolveItemUri({ name });
      if (!itemUri || searchingRef.current || keys !== stateRef.current.selection.keys) return;
      targets.push({ uri: itemUri, name });
    }
    onCompareSelected(mode, targets as [CompareTarget, CompareTarget]);
  }, [onCompareSelected, resolveItemUri, searchingRef, stateRef]);

  return {
    handleItemPointerDown,
    runContextAction,
    runFolderAction,
    activateCollectionEntry,
    onItemContextMenu,
    compareSelected,
  };
}
