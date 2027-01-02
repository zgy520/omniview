import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import type { TFunction } from 'i18next';
import type {
  ExplorerFilterKind,
  ExplorerItem,
  ExplorerSortKey,
  FsTransferConflict,
  FsTransferFailure,
  FsTransferItemResult,
} from '../../generated/core';
import { explorerClient } from '../../services/explorerClient';
import { subscribeFileOpProgress } from '../../services/resourceMutationBus';
import { systemClient } from '../../services/systemClient';
import { nextEngineRequestId } from '../../services/transport';
import {
  runBatchRename,
  type BatchRenameItemInput,
  type BatchRenamePlanEntry,
} from './batchRename';
import {
  logicalChildUri,
  normalizeResourceUriKey,
  parentDirectoryUri,
  sameDirectoryUri,
} from './directoryUri';
import type { ExplorerFileOpDialogState } from './ExplorerFileOpDialogs';
import type { InlineRenameState } from './ExplorerViewport';
import {
  canDropExplorerItems,
  cutUriKeySet,
  getFileClipboard,
  isWritableDirUri,
  setFileClipboard,
  settleCutPaste,
  subscribeFileClipboard,
  type CutPaste,
  type FileClipboardEntry,
} from './fileClipboard';
import { formatFileOpErrorKey, validateClientEntryName } from './fileOps';
import { getExplorerUndoStack } from './fileUndoStack';
import {
  emptySelection,
  selectSingle,
  type SelectionModel,
  type SelectionResult,
  type SelectionSizes,
} from './selection';
import type { ExplorerWindowCache } from './windowCache';

export interface ActiveTransferState {
  requestId: number;
  mode: 'move' | 'copy';
  itemsDone: number;
  totalItems: number;
  bytesCopied: number;
}

export interface ExplorerFileOpsStateRef {
  viewTotal: number;
  focusIndex: number;
  selection: SelectionModel;
  sortKey: ExplorerSortKey;
  sortDesc: boolean;
  filterQuery: string;
  filterKind: ExplorerFilterKind;
  showHidden: boolean;
}

function uriLeafName(targetUri: string): string | null {
  const seg = targetUri.split(/[?#]/)[0]?.replace(/\/+$/, '').split('/').pop();
  if (!seg) return null;
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

export interface UseExplorerFileOpsOptions {
  viewId: string;
  uri: string;
  viewMode: 'list' | 'columns' | 'grid';
  searching: boolean;
  canWriteRef: MutableRefObject<boolean>;
  searchingRef: MutableRefObject<boolean>;
  shownUriRef: MutableRefObject<string | null>;
  generationRef: MutableRefObject<number>;
  snapshotIdRef: MutableRefObject<number>;
  rangeRows: MutableRefObject<{ snapshotId: number; items: Map<string, ExplorerItem> } | null>;
  stateRef: MutableRefObject<ExplorerFileOpsStateRef>;
  focusKeyRef: MutableRefObject<string | null>;
  cache: ExplorerWindowCache;
  itemAt: (index: number) => ExplorerItem | null;
  entryUri: (item: ExplorerItem) => string | null;
  resolveItemUri: (
    item: Pick<ExplorerItem, 'name'> & Partial<Pick<ExplorerItem, 'uri' | 'is_link' | 'kind'>>,
    snapshotId?: number,
  ) => Promise<string | null>;
  applySelection: (result: SelectionResult, source: ExplorerItem | SelectionSizes) => void;
  setSelection: Dispatch<SetStateAction<SelectionModel>>;
  inlineRename: InlineRenameState | null;
  setInlineRename: Dispatch<SetStateAction<InlineRenameState | null>>;
  inlineRenameRef: MutableRefObject<InlineRenameState | null>;
  inlineCommittingRef: MutableRefObject<boolean>;
  runSerializedRefresh: () => Promise<void>;
  focusSurface: () => void;
  returnFocus: () => void;
  onEditDocument?: (uri: string, source?: { viewId: string; uri: string }) => Promise<boolean> | boolean | void;
  t: TFunction<'common'>;
}

export function useExplorerFileOps({
  viewId,
  uri,
  viewMode,
  searching,
  canWriteRef,
  searchingRef,
  shownUriRef,
  generationRef,
  snapshotIdRef,
  rangeRows,
  stateRef,
  focusKeyRef,
  cache,
  itemAt,
  entryUri,
  resolveItemUri,
  applySelection,
  setSelection,
  setInlineRename,
  inlineRenameRef,
  inlineCommittingRef,
  runSerializedRefresh,
  focusSurface,
  returnFocus,
  onEditDocument,
  t,
}: UseExplorerFileOpsOptions) {
  const fileUndoRef = useRef(getExplorerUndoStack(viewId));
  fileUndoRef.current = getExplorerUndoStack(viewId);

  const [fileOpDialog, setFileOpDialog] = useState<ExplorerFileOpDialogState | null>(null);
  const fileOpDialogRef = useRef<ExplorerFileOpDialogState | null>(null);
  fileOpDialogRef.current = fileOpDialog;
  const [fileOpBusy, setFileOpBusy] = useState(false);
  const [fileOpError, setFileOpError] = useState<string | null>(null);
  const [fileOpNotice, setNotice] = useState<{ text: string; failed: boolean } | null>(null);
  const setFileOpNotice = useCallback((text: string | null, failed = false) => {
    setNotice(text === null ? null : { text, failed });
  }, []);
  const [batchRenameItems, setBatchRenameItems] = useState<BatchRenameItemInput[] | null>(null);
  const [osClipboardReady, setOsClipboardReady] = useState(false);
  const [activeTransfer, setActiveTransfer] = useState<ActiveTransferState | null>(null);
  const fileClipboard = useSyncExternalStore(subscribeFileClipboard, getFileClipboard);
  const cutUris = useMemo(() => cutUriKeySet(fileClipboard), [fileClipboard]);
  const pendingConflictRef = useRef<{
    mode: 'move' | 'copy';
    destDirUri: string;
    conflicts: FsTransferConflict[];
    conflictIndex: number;
    nonConflictUris: string[];
    nonConflictDone: boolean;
    cut: CutPaste | null;
    completed: FsTransferItemResult[];
    skipped: string[];
    failed: FsTransferFailure[];
    cancelled: boolean;
  } | null>(null);

  const formatFsErr = useCallback((err: unknown): string => {
    const mapped = formatFileOpErrorKey(err);
    return t(mapped.key, mapped.params);
  }, [t]);

  const resolveOpTargets = useCallback(
    async (
      primary?: ExplorerItem,
      // Compressing reads through a link. Everything else acts on the entry.
      follow: 'entry' | 'target' = 'entry',
    ): Promise<{ uris: string[]; names: string[]; isDirs: boolean[]; hasLinks: boolean } | null> => {
      const snapshotId = snapshotIdRef.current;
      const selected = stateRef.current.selection.keys;
      const generation = generationRef.current;
      const range = rangeRows.current?.snapshotId === snapshotId ? rangeRows.current.items : null;
      const current = () => canWriteRef.current && !searchingRef.current && shownUriRef.current === uri &&
        generationRef.current === generation && snapshotIdRef.current === snapshotId &&
        stateRef.current.selection.keys === selected;
      const abort = () => {
        setFileOpNotice(t('explorer.fs_err_generic'), true);
        return null;
      };
      if (!current()) return abort();
      const targetNames = primary
        ? (!searchingRef.current && selected.has(primary.name) ? [...selected] : [primary.name])
        : [...selected];
      if (targetNames.length === 0) {
        const focused = itemAt(stateRef.current.focusIndex);
        if (!focused) return null;
        targetNames.push(focused.name);
      }
      const uris: string[] = [];
      const names: string[] = [];
      const isDirs: boolean[] = [];
      let hasLinks = false;
      for (const name of targetNames) {
        const inRange = range?.get(name);
        const known = inRange ?? (primary?.name === name ? primary : cache.findByName(name));
        const item = known ?? (snapshotId
          ? (await explorerClient.snapshotResolve(snapshotId, name).catch(() => null))?.item
          : null);
        if (!current() || !item || item.name !== name) return abort();
        if (item.is_link || item.attrs?.reparse) hasLinks = true;
        const resolved = follow === 'entry' && (item.is_link || inRange)
          ? entryUri(item) ?? logicalChildUri(uri, name, item.kind === 'directory')
          : item.uri ?? (known ? await resolveItemUri(item, snapshotId) : null);
        if (!resolved || !current()) return abort();
        uris.push(resolved);
        names.push(name);
        isDirs.push(item.kind === 'directory');
      }
      return { uris, names, isDirs, hasLinks };
    },
    [cache, canWriteRef, entryUri, generationRef, itemAt, rangeRows, resolveItemUri, searchingRef, setFileOpNotice, shownUriRef, snapshotIdRef, stateRef, t, uri],
  );

  const executeDelete = useCallback(
    async (uris: string[], names: string[], permanent: boolean, hasLinks: boolean) => {
      setFileOpBusy(true);
      setFileOpError(null);
      try {
        const res = await explorerClient.deleteEntries(uris, permanent, nextEngineRequestId());
        if (res.status === 'trash_unsupported') {
          setFileOpDialog({
            kind: 'delete_confirm',
            reason: 'trash_unsupported',
            uris,
            names,
            hasLinks,
          });
          return;
        }
        setFileOpDialog(null);
        const deletedSet = new Set(res.deleted);
        const remainingKeys = new Set(stateRef.current.selection.keys);
        for (let i = 0; i < uris.length; i += 1) {
          if (deletedSet.has(uris[i])) remainingKeys.delete(names[i]);
        }
        if (res.failed.length > 0) {
          const firstErr = formatFsErr(res.failed[0].error);
          setFileOpNotice(
            t('explorer.delete_partial_notice', {
              deleted: res.deleted.length,
              failed: res.failed.length,
              reason: firstErr,
            }),
            true,
          );
        } else if (res.deleted.length > 0) {
          setFileOpNotice(null);
        }
        if (res.deleted.length > 0) {
          if (remainingKeys.size > 0 && res.failed.length > 0) {
            setSelection({
              ...stateRef.current.selection,
              keys: remainingKeys,
            });
          } else {
            setSelection(emptySelection);
          }
          setFileOpBusy(false);
          await runSerializedRefresh();
          returnFocus();
        }
      } catch (err) {
        const message = formatFsErr(err);
        if (fileOpDialogRef.current === null) {
          setFileOpNotice(message, true);
        } else {
          setFileOpError(message);
        }
      } finally {
        setFileOpBusy(false);
      }
    },
    [returnFocus, formatFsErr, runSerializedRefresh, setSelection, stateRef, t],
  );

  const openPermanentDeleteConfirm = useCallback(
    async (primary?: ExplorerItem) => {
      const targets = await resolveOpTargets(primary);
      if (!targets) return;
      setFileOpError(null);
      setFileOpDialog({
        kind: 'delete_confirm',
        reason: 'permanent',
        uris: targets.uris,
        names: targets.names,
        hasLinks: targets.hasLinks,
      });
    },
    [resolveOpTargets],
  );

  const triggerTrashDelete = useCallback(
    async (primary?: ExplorerItem) => {
      const targets = await resolveOpTargets(primary);
      if (!targets) return;
      await executeDelete(targets.uris, targets.names, false, targets.hasLinks);
    },
    [executeDelete, resolveOpTargets],
  );

  const submitCreateDir = useCallback(
    async (name: string) => {
      setFileOpBusy(true);
      setFileOpError(null);
      try {
        const res = await explorerClient.createDir(uri, name);
        setFileOpBusy(false);
        setFileOpDialog(null);
        focusKeyRef.current = res.name;
        applySelection(selectSingle(emptySelection, res.name), new Map());
        await runSerializedRefresh();
        returnFocus();
      } catch (err) {
        setFileOpBusy(false);
        setFileOpError(formatFsErr(err));
      }
    },
    [applySelection, focusKeyRef, returnFocus, formatFsErr, runSerializedRefresh, uri],
  );

  const submitCreateFile = useCallback(
    async (name: string, initialText: string, openEdit?: boolean) => {
      setFileOpBusy(true);
      setFileOpError(null);
      try {
        const res = await explorerClient.createFile(uri, name, initialText);
        setFileOpBusy(false);
        setFileOpDialog(null);
        focusKeyRef.current = res.name;
        applySelection(selectSingle(emptySelection, res.name), new Map());
        await runSerializedRefresh();
        if (openEdit && res.uri && onEditDocument) {
          await onEditDocument(res.uri, { viewId, uri });
          return;
        }
        returnFocus();
      } catch (err) {
        setFileOpBusy(false);
        setFileOpError(formatFsErr(err));
      }
    },
    [applySelection, focusKeyRef, returnFocus, formatFsErr, onEditDocument, runSerializedRefresh, uri, viewId],
  );

  const submitRename = useCallback(
    async (targetUri: string, newName: string, previousName?: string) => {
      setFileOpBusy(true);
      setFileOpError(null);
      try {
        const res = await explorerClient.rename(targetUri, newName);
        if (previousName && previousName !== res.name && res.uri) {
          fileUndoRef.current.push({
            kind: 'rename',
            currentUri: res.uri,
            previousName,
            label: `${previousName} → ${res.name}`,
          });
        }
        setFileOpBusy(false);
        setFileOpDialog(null);
        setInlineRename(null);
        focusKeyRef.current = res.name;
        applySelection(selectSingle(emptySelection, res.name), new Map());
        await runSerializedRefresh();
        returnFocus();
      } catch (err) {
        setFileOpBusy(false);
        setFileOpError(formatFsErr(err));
      }
    },
    [applySelection, focusKeyRef, returnFocus, formatFsErr, runSerializedRefresh, setInlineRename],
  );

  const commitInlineRename = useCallback(async () => {
    const cur = inlineRenameRef.current;
    if (!cur || inlineCommittingRef.current) return;
    const trimmed = cur.value;
    if (trimmed === cur.originalName) {
      setInlineRename(null);
      focusSurface();
      return;
    }
    const validation = validateClientEntryName(trimmed);
    if (validation === 'empty') {
      setInlineRename((prev) => (prev ? { ...prev, error: t('explorer.fs_err_empty_name') } : null));
      return;
    }
    if (validation === 'invalid') {
      setInlineRename((prev) =>
        prev ? { ...prev, error: t('explorer.fs_err_invalid_name', { name: trimmed }) } : null,
      );
      return;
    }
    inlineCommittingRef.current = true;
    try {
      const res = await explorerClient.rename(cur.uri, trimmed);
      if (res.uri) {
        fileUndoRef.current.push({
          kind: 'rename',
          currentUri: res.uri,
          previousName: cur.originalName,
          label: `${cur.originalName} → ${res.name}`,
        });
      }
      setInlineRename(null);
      focusKeyRef.current = res.name;
      applySelection(selectSingle(emptySelection, res.name), new Map());
      focusSurface();
      await runSerializedRefresh();
      returnFocus();
      window.requestAnimationFrame(() => returnFocus());
    } catch (err) {
      setInlineRename((prev) => (prev ? { ...prev, error: formatFsErr(err) } : null));
    } finally {
      inlineCommittingRef.current = false;
    }
  }, [applySelection, focusKeyRef, focusSurface, inlineCommittingRef, inlineRenameRef, returnFocus, formatFsErr, runSerializedRefresh, setInlineRename, t]);

  const batchBusyRef = useRef(false);
  const undoLastFileOp = useCallback(async () => {
    if (batchBusyRef.current) return;
    const entry = fileUndoRef.current.pop();
    if (!entry) {
      setFileOpNotice(t('explorer.undo_nothing'));
      return;
    }
    try {
      if (entry.kind === 'rename') {
        const res = await explorerClient.rename(entry.currentUri, entry.previousName);
        if (res.uri) {
          const prevName = entry.currentUri.split(/[?#]/)[0]?.split('/').pop();
          let decodedPrev = entry.previousName;
          if (prevName) {
            try {
              decodedPrev = decodeURIComponent(prevName);
            } catch {
              decodedPrev = prevName;
            }
          }
          fileUndoRef.current.pushRedo({
            kind: 'rename',
            currentUri: res.uri,
            previousName: decodedPrev,
            label: `${res.name} → ${decodedPrev}`,
          });
        }
        focusKeyRef.current = res.name;
        applySelection(selectSingle(emptySelection, res.name), new Map());
        await runSerializedRefresh();
        setFileOpNotice(t('explorer.undo_done', { name: entry.previousName }));
      } else if (entry.kind === 'move') {
        let hadFailure = false;
        const redoMoves: Array<{
          currentUri: string;
          originalParentUri: string;
          name: string;
          originalName?: string;
        }> = [];
        for (const m of entry.moves) {
          const res = await explorerClient.transferEntries({
            uris: [m.currentUri],
            destDirUri: m.originalParentUri,
            mode: 'move',
            policy: 'auto_rename',
            requestId: nextEngineRequestId(),
          });
          if (res.failed.length > 0 || res.status === 'cancelled') {
            hadFailure = true;
          } else if (res.completed[0]?.dest_uri) {
            const completed = res.completed[0];
            let restoredUri = completed.dest_uri;
            let restoredName = completed.name;
            if (m.originalName && completed.name !== m.originalName) {
              try {
                const renamed = await explorerClient.rename(completed.dest_uri, m.originalName);
                if (renamed.uri) {
                  restoredUri = renamed.uri;
                  restoredName = renamed.name;
                }
              } catch {
                // Keep the moved file under its auto-renamed name if originalName is now occupied.
              }
            }
            const nextParent = parentDirectoryUri(m.currentUri);
            if (nextParent) {
              redoMoves.push({
                currentUri: restoredUri,
                originalParentUri: nextParent,
                name: restoredName,
                originalName: m.name,
              });
            }
          }
        }
        if (redoMoves.length > 0) {
          fileUndoRef.current.pushRedo({
            kind: 'move',
            destDirUri: entry.destDirUri,
            moves: redoMoves,
            label: entry.label,
          });
        }
        await runSerializedRefresh();
        setFileOpNotice(
          hadFailure
            ? t('explorer.undo_failed')
            : t('explorer.undo_done', { name: entry.label }),
          hadFailure,
        );
      } else if (entry.kind === 'batch_rename') {
        const reversePairs = entry.pairs.map((p) => ({
          uri: p.currentUri,
          oldName: p.newName,
          newName: p.previousName,
        }));
        batchBusyRef.current = true;
        let liveUris: string[];
        try {
          liveUris = await runBatchRename(reversePairs, (from, to) => explorerClient.rename(from, to));
        } catch (error) {
          // Only retry when rollback restored the entire original batch.
          if (!(error instanceof AggregateError)) fileUndoRef.current.pushFromRedo(entry);
          await runSerializedRefresh().catch(() => {});
          throw error;
        } finally {
          batchBusyRef.current = false;
        }
        fileUndoRef.current.pushRedo({
          kind: 'batch_rename',
          pairs: entry.pairs.map((p, idx) => ({
            currentUri: liveUris[idx] ?? p.currentUri,
            previousName: p.previousName,
            newName: p.newName,
          })),
          label: entry.label,
        });
        await runSerializedRefresh();
        setFileOpNotice(t('explorer.undo_done', { name: entry.label }));
      }
      returnFocus();
    } catch {
      setFileOpNotice(t('explorer.undo_failed'), true);
    }
  }, [applySelection, focusKeyRef, returnFocus, runSerializedRefresh, setFileOpNotice, t]);

  const redoLastFileOp = useCallback(async () => {
    if (batchBusyRef.current) return;
    const entry = fileUndoRef.current.popRedo();
    if (!entry) return;
    try {
      if (entry.kind === 'rename') {
        const res = await explorerClient.rename(entry.currentUri, entry.previousName);
        if (res.uri) {
          const prevName = entry.currentUri.split(/[?#]/)[0]?.split('/').pop();
          let decodedPrev = entry.previousName;
          if (prevName) {
            try {
              decodedPrev = decodeURIComponent(prevName);
            } catch {
              decodedPrev = prevName;
            }
          }
          fileUndoRef.current.pushFromRedo({
            kind: 'rename',
            currentUri: res.uri,
            previousName: decodedPrev,
            label: `${decodedPrev} → ${res.name}`,
          });
        }
        focusKeyRef.current = res.name;
        applySelection(selectSingle(emptySelection, res.name), new Map());
        await runSerializedRefresh();
        setFileOpNotice(t('explorer.undo_done', { name: entry.previousName }));
      } else if (entry.kind === 'move') {
        let hadFailure = false;
        const undoMoves: Array<{
          currentUri: string;
          originalParentUri: string;
          name: string;
          originalName?: string;
        }> = [];
        for (const m of entry.moves) {
          const res = await explorerClient.transferEntries({
            uris: [m.currentUri],
            destDirUri: m.originalParentUri,
            mode: 'move',
            policy: 'auto_rename',
            requestId: nextEngineRequestId(),
          });
          if (res.failed.length > 0 || res.status === 'cancelled') {
            hadFailure = true;
          } else if (res.completed[0]?.dest_uri) {
            const nextParent = parentDirectoryUri(m.currentUri);
            if (nextParent) {
              undoMoves.push({
                currentUri: res.completed[0].dest_uri,
                originalParentUri: nextParent,
                name: res.completed[0].name,
                originalName: m.name,
              });
            }
          }
        }
        if (undoMoves.length > 0) {
          fileUndoRef.current.pushFromRedo({
            kind: 'move',
            destDirUri: entry.destDirUri,
            moves: undoMoves,
            label: entry.label,
          });
        }
        await runSerializedRefresh();
        setFileOpNotice(
          hadFailure
            ? t('explorer.undo_failed')
            : t('explorer.undo_done', { name: entry.label }),
          hadFailure,
        );
      } else if (entry.kind === 'batch_rename') {
        const forwardPairs = entry.pairs.map((p) => ({
          uri: p.currentUri,
          oldName: p.previousName,
          newName: p.newName,
        }));
        batchBusyRef.current = true;
        let liveUris: string[];
        try {
          liveUris = await runBatchRename(forwardPairs, (from, to) => explorerClient.rename(from, to));
        } catch (error) {
          // Only retry when rollback restored the entire original batch.
          if (!(error instanceof AggregateError)) fileUndoRef.current.pushRedo(entry);
          await runSerializedRefresh().catch(() => {});
          throw error;
        } finally {
          batchBusyRef.current = false;
        }
        fileUndoRef.current.pushFromRedo({
          kind: 'batch_rename',
          pairs: entry.pairs.map((p, idx) => ({
            currentUri: liveUris[idx] ?? p.currentUri,
            previousName: p.previousName,
            newName: p.newName,
          })),
          label: entry.label,
        });
        await runSerializedRefresh();
        setFileOpNotice(t('explorer.undo_done', { name: entry.label }));
      }
      returnFocus();
    } catch {
      setFileOpNotice(t('explorer.undo_failed'), true);
    }
  }, [applySelection, focusKeyRef, returnFocus, runSerializedRefresh, setFileOpNotice, t]);

  const openRenameForItem = useCallback(
    async (item: ExplorerItem) => {
      const targetUri = item.is_link
        ? entryUri(item)
        : await resolveItemUri(item, snapshotIdRef.current);
      if (!targetUri) return;
      const isDir = item.kind === 'directory' || item.kind === 'volume';
      if (viewMode === 'list' && !searching) {
        setInlineRename({
          uri: targetUri,
          originalName: item.name,
          isDir,
          value: item.name,
          error: null,
        });
        return;
      }
      setFileOpError(null);
      setFileOpDialog({
        kind: 'rename',
        uri: targetUri,
        name: item.name,
        isDir,
      });
    },
    [entryUri, resolveItemUri, searching, setInlineRename, snapshotIdRef, viewMode],
  );

  // False while the system clipboard does not hold the last cut or copy made here.
  const osClipSyncedRef = useRef<boolean>(true);

  const settleCut = useCallback(async (cut: CutPaste, doneUris: string[]) => {
    const osNow = await systemClient.readOsFileClipboard().catch(() => undefined);
    const settled = settleCutPaste(cut, doneUris, osNow);
    if (!settled) return;
    const { rest, writeOs } = settled;
    setFileClipboard(rest);
    if (!writeOs) return;
    osClipSyncedRef.current = false;
    setOsClipboardReady(rest !== null);
    void systemClient.writeOsFileClipboard(rest?.uris ?? [], rest !== null)
      .then(() => { osClipSyncedRef.current = true; })
      .catch(() => {});
  }, []);

  const finalizeTransferSummary = useCallback(
    async (summary: {
      mode: 'move' | 'copy';
      destDirUri: string;
      completed: FsTransferItemResult[];
      skipped: string[];
      failed: FsTransferFailure[];
      cancelled: boolean;
      cut: CutPaste | null;
    }) => {
      if (summary.cut) {
        await settleCut(summary.cut, [...summary.completed.map((item) => item.src_uri), ...summary.skipped]);
      }
      if (summary.cancelled) {
        setFileOpNotice(
          t('explorer.transfer_cancelled_notice', {
            completed: summary.completed.length,
          }),
        );
      } else if (summary.failed.length > 0) {
        const firstErr = formatFsErr(summary.failed[0].error);
        setFileOpNotice(
          t('explorer.transfer_partial_notice', {
            completed: summary.completed.length,
            failed: summary.failed.length,
            reason: firstErr,
          }),
          true,
        );
      } else if (summary.completed.length > 0 || summary.skipped.length > 0) {
        setFileOpNotice(null);
      }
      if (summary.completed.length > 0) {
        if (summary.mode === 'move') {
          const moves = summary.completed
            .map((item) => {
              const originalParentUri = parentDirectoryUri(item.src_uri);
              return originalParentUri && item.dest_uri
                ? {
                    currentUri: item.dest_uri,
                    originalParentUri,
                    name: item.name,
                    originalName: uriLeafName(item.src_uri) ?? item.name,
                  }
                : null;
            })
            .filter(
              (
                x,
              ): x is {
                currentUri: string;
                originalParentUri: string;
                name: string;
                originalName: string;
              } => x !== null,
            );
          if (moves.length > 0) {
            fileUndoRef.current.push({
              kind: 'move',
              destDirUri: summary.destDirUri,
              moves,
              label: moves.length === 1 ? moves[0].name : `${moves.length}`,
            });
          }
        }
        if (sameDirectoryUri(summary.destDirUri, uri) && summary.completed.length === 1) {
          focusKeyRef.current = summary.completed[0].name;
          applySelection(selectSingle(emptySelection, summary.completed[0].name), new Map());
        } else if (summary.mode === 'move') {
          setSelection(emptySelection);
        }
        setFileOpBusy(false);
        await runSerializedRefresh();
        returnFocus();
      }
    },
    [applySelection, focusKeyRef, returnFocus, formatFsErr, runSerializedRefresh, setFileOpNotice, setSelection, settleCut, t, uri],
  );

  const runTransfer = useCallback(
    async (
      uris: string[],
      destDirUri: string,
      mode: 'move' | 'copy',
      policy: 'ask' | 'skip' | 'auto_rename' | 'overwrite',
      cut: CutPaste | null = null,
    ) => {
      if (uris.length === 0 || !isWritableDirUri(destDirUri)) return;
      const requestId = nextEngineRequestId();
      setFileOpBusy(true);
      setFileOpError(null);
      setActiveTransfer({
        requestId,
        mode,
        itemsDone: 0,
        totalItems: uris.length,
        bytesCopied: 0,
      });
      try {
        const res = await explorerClient.transferEntries({
          uris,
          destDirUri,
          mode,
          policy,
          requestId,
        });
        if (res.status === 'conflicts_detected' && res.conflicts.length > 0) {
          const conflictSrcSet = new Set(
            res.conflicts.map((c) => normalizeResourceUriKey(c.src_uri)),
          );
          const nonConflictUris = uris.filter(
            (u) => !conflictSrcSet.has(normalizeResourceUriKey(u)),
          );
          pendingConflictRef.current = {
            mode,
            destDirUri,
            conflicts: res.conflicts,
            conflictIndex: 0,
            nonConflictUris,
            nonConflictDone: false,
            cut,
            completed: [],
            skipped: [],
            failed: [],
            cancelled: false,
          };
          setFileOpDialog({
            kind: 'transfer_conflict',
            mode,
            destDirUri,
            conflict: res.conflicts[0],
            remainingCount: res.conflicts.length,
          });
          return;
        }
        await finalizeTransferSummary({
          mode,
          destDirUri,
          completed: res.completed,
          skipped: res.skipped,
          failed: res.failed,
          cancelled: res.status === 'cancelled',
          cut,
        });
      } catch (err) {
        setFileOpError(formatFsErr(err));
        setFileOpNotice(formatFsErr(err), true);
      } finally {
        setActiveTransfer(null);
        setFileOpBusy(false);
      }
    },
    [finalizeTransferSummary, formatFsErr, setFileOpNotice],
  );

  const resolveTransferConflict = useCallback(
    async (chosenPolicy: 'skip' | 'auto_rename' | 'overwrite', applyToAll: boolean) => {
      const pending = pendingConflictRef.current;
      if (!pending) {
        setFileOpDialog(null);
        return;
      }
      const remainingConflicts = pending.conflicts.slice(pending.conflictIndex);
      const batchUris: string[] = [];
      if (!pending.nonConflictDone && pending.nonConflictUris.length > 0) {
        batchUris.push(...pending.nonConflictUris);
      }
      if (applyToAll || remainingConflicts.length <= 1) {
        batchUris.push(...remainingConflicts.map((c) => c.src_uri));
      } else {
        batchUris.push(remainingConflicts[0].src_uri);
      }

      const requestId = nextEngineRequestId();
      setFileOpBusy(true);
      setFileOpError(null);
      setActiveTransfer({
        requestId,
        mode: pending.mode,
        itemsDone: 0,
        totalItems: batchUris.length,
        bytesCopied: 0,
      });
      try {
        const res = await explorerClient.transferEntries({
          uris: batchUris,
          destDirUri: pending.destDirUri,
          mode: pending.mode,
          policy: chosenPolicy,
          requestId,
        });
        pending.nonConflictDone = true;
        pending.completed.push(...res.completed);
        pending.skipped.push(...res.skipped);
        pending.failed.push(...res.failed);
        if (res.status === 'cancelled') {
          pending.cancelled = true;
        }
        if (pending.cancelled || applyToAll || remainingConflicts.length <= 1) {
          pendingConflictRef.current = null;
          setFileOpDialog(null);
          await finalizeTransferSummary(pending);
          return;
        }
        pending.conflictIndex += 1;
        setFileOpDialog({
          kind: 'transfer_conflict',
          mode: pending.mode,
          destDirUri: pending.destDirUri,
          conflict: pending.conflicts[pending.conflictIndex],
          remainingCount: pending.conflicts.length - pending.conflictIndex,
        });
      } catch (err) {
        setFileOpError(formatFsErr(err));
      } finally {
        setActiveTransfer(null);
        setFileOpBusy(false);
      }
    },
    [finalizeTransferSummary, formatFsErr],
  );

  const clipboardSequence = useRef(0);
  const pendingClipboardOpRef = useRef<Promise<boolean> | null>(null);

  const copyOrCutSelected = useCallback(
    async (mode: 'cut' | 'copy', primary?: ExplorerItem): Promise<void> => {
      if (!canWriteRef.current || shownUriRef.current !== uri) return;
      const sequence = ++clipboardSequence.current;
      // Fast synchronous path: when every selected item's URI is already cached,
      // populate the clipboard immediately so a rapid Ctrl+C -> Ctrl+V never races.
      const selected = stateRef.current.selection.keys;
      const targetNames = primary
        ? (!searchingRef.current && selected.has(primary.name) ? [...selected] : [primary.name])
        : [...selected];
      if (targetNames.length === 0) {
        const focused = itemAt(stateRef.current.focusIndex);
        if (!focused) return Promise.resolve();
        targetNames.push(focused.name);
      }
      const syncUris: string[] = [];
      const syncNames: string[] = [];
      let allCached = true;
      for (const name of targetNames) {
        const known = primary && primary.name === name ? primary : cache.findByName(name);
        if (!known?.uri) {
          allCached = false;
          break;
        }
        // The row itself, so a copied link keeps the name shown here.
        syncUris.push(entryUri(known) ?? known.uri);
        syncNames.push(name);
      }
      if (allCached && syncUris.length > 0) {
        pendingClipboardOpRef.current = null;
        setFileClipboard({
          mode,
          uris: syncUris,
          names: syncNames,
          sourceDirUri: uri,
        });
        osClipSyncedRef.current = false;
        void systemClient
          .writeOsFileClipboard(syncUris, mode === 'cut')
          .then(() => {
            osClipSyncedRef.current = true;
          })
          .catch(() => {
            osClipSyncedRef.current = false;
          });
        return Promise.resolve();
      }
      const op: Promise<boolean> = (async () => {
        const targets = await resolveOpTargets(primary);
        if (!targets || sequence !== clipboardSequence.current) return false;
        setFileClipboard({
          mode,
          uris: targets.uris,
          names: targets.names,
          sourceDirUri: uri,
        });
        osClipSyncedRef.current = false;
        void systemClient
          .writeOsFileClipboard(targets.uris, mode === 'cut')
          .then(() => {
            osClipSyncedRef.current = true;
          })
          .catch(() => {
            osClipSyncedRef.current = false;
          });
        return true;
      })().finally(() => {
        if (pendingClipboardOpRef.current === op) {
          pendingClipboardOpRef.current = null;
        }
      });
      pendingClipboardOpRef.current = op;
      await op;
    },
    [cache, canWriteRef, entryUri, itemAt, resolveOpTargets, searchingRef, shownUriRef, stateRef, uri],
  );

  const pasteInto = useCallback(
    async (destDirUri: string) => {
      if (pendingClipboardOpRef.current && !await pendingClipboardOpRef.current) return;
      const osClip = await systemClient.readOsFileClipboard().catch(() => null);
      const inApp = getFileClipboard();
      const preferInApp = Boolean(inApp && inApp.uris.length > 0 && !osClipSyncedRef.current);
      const clip: FileClipboardEntry | null =
        !preferInApp && osClip && osClip.uris.length > 0
          ? {
              mode: (osClip.mode === 'cut' ? 'cut' : 'copy') as 'cut' | 'copy',
              uris: osClip.uris,
              names: osClip.uris.map((u) => {
                const raw = u.split(/[?#]/)[0]?.split('/').filter(Boolean).pop() ?? '';
                try {
                  return decodeURIComponent(raw);
                } catch {
                  return raw;
                }
              }),
              sourceDirUri: parentDirectoryUri(osClip.uris[0]!) ?? '',
            }
          : inApp;
      if (!clip || clip.uris.length === 0) return;
      if (!canDropExplorerItems(clip, destDirUri, clip.mode === 'cut' ? 'move' : 'copy')) return;
      const cut = clip.mode === 'cut' ? { clip, inApp, os: osClip } : null;
      await runTransfer(clip.uris, destDirUri, cut ? 'move' : 'copy', 'ask', cut);
    },
    [runTransfer],
  );

  const uniqueSiblingName = useCallback(
    (baseStem: string, ext: string): string => {
      const existing = new Set<string>();
      for (const name of cache.allLoadedNames()) existing.add(name.toLowerCase());
      const first = `${baseStem}${ext}`;
      if (!existing.has(first.toLowerCase())) return first;
      for (let i = 2; i < 10_000; i += 1) {
        const candidate = `${baseStem} (${i})${ext}`;
        if (!existing.has(candidate.toLowerCase())) return candidate;
      }
      return `${baseStem} (${Date.now()})${ext}`;
    },
    [cache],
  );

  const compressSelectedToZip = useCallback(
    async (primary: ExplorerItem) => {
      const targets = await resolveOpTargets(primary, 'target');
      if (!targets || targets.uris.length === 0) return;
      const firstName = targets.names[0] ?? 'archive';
      const dirTail = uri.split(/[?#]/)[0]?.split('/').filter(Boolean).pop() ?? 'archive';
      let baseStem = firstName;
      if (targets.names.length > 1) {
        try {
          baseStem = decodeURIComponent(dirTail);
        } catch {
          baseStem = dirTail;
        }
      } else {
        const dot = firstName.lastIndexOf('.');
        if (dot > 0) baseStem = firstName.slice(0, dot);
      }
      const zipName = uniqueSiblingName(baseStem || 'archive', '.zip');
      const destZipUri = logicalChildUri(uri, zipName, false);
      const reqId = nextEngineRequestId();
      setFileOpBusy(true);
      setActiveTransfer({ requestId: reqId, mode: 'copy', itemsDone: 0, totalItems: targets.uris.length, bytesCopied: 0 });
      try {
        const res = await explorerClient.compressZip({ uris: targets.uris, destZipUri, requestId: reqId });
        if (res.status === 'cancelled') {
          setFileOpNotice(t('explorer.archive_cancelled'));
        } else {
          await runSerializedRefresh();
          setFileOpNotice(t('explorer.compress_done', { name: zipName, count: res.files_added }));
        }
      } catch {
        setFileOpNotice(t('explorer.archive_failed'), true);
      } finally {
        setActiveTransfer(null);
        setFileOpBusy(false);
      }
    },
    [resolveOpTargets, runSerializedRefresh, setFileOpNotice, t, uniqueSiblingName, uri],
  );

  const extractZipEntry = useCallback(
    async (item: ExplorerItem, intoSubfolder: boolean) => {
      const zipUri = item.uri ?? (await resolveItemUri(item, snapshotIdRef.current));
      if (!zipUri) return;
      let destDirUri = uri;
      let label = item.name;
      if (intoSubfolder) {
        const dot = item.name.lastIndexOf('.');
        const stem = dot > 0 ? item.name.slice(0, dot) : `${item.name}_extracted`;
        const folderName = uniqueSiblingName(stem, '');
        destDirUri = logicalChildUri(uri, folderName, true);
        label = folderName;
      }
      const reqId = nextEngineRequestId();
      setFileOpBusy(true);
      setActiveTransfer({ requestId: reqId, mode: 'copy', itemsDone: 0, totalItems: 1, bytesCopied: 0 });
      try {
        const res = await explorerClient.extractZip({ zipUri, destDirUri, requestId: reqId });
        if (res.status === 'cancelled') {
          setFileOpNotice(t('explorer.archive_cancelled'));
        } else {
          await runSerializedRefresh();
          setFileOpNotice(
            res.skipped > 0
              ? t('explorer.extract_done_skipped', { name: label, count: res.files_extracted, skipped: res.skipped })
              : t('explorer.extract_done', { name: label, count: res.files_extracted }),
          );
        }
      } catch {
        setFileOpNotice(t('explorer.archive_failed'), true);
      } finally {
        setActiveTransfer(null);
        setFileOpBusy(false);
      }
    },
    [resolveItemUri, runSerializedRefresh, setFileOpNotice, snapshotIdRef, t, uniqueSiblingName, uri],
  );

  const openBatchRename = useCallback(
    async (primary?: ExplorerItem) => {
      const targets = await resolveOpTargets(primary);
      if (!targets || targets.uris.length < 2) return;
      const items: BatchRenameItemInput[] = targets.uris.map((u, idx) => ({
        uri: u,
        name: targets.names[idx] ?? '',
        isDir: targets.isDirs[idx] ?? false,
      }));
      setBatchRenameItems(items);
    },
    [resolveOpTargets],
  );

  const applyBatchRename = useCallback(
    async (entries: BatchRenamePlanEntry[]) => {
      if (entries.length === 0 || batchBusyRef.current) return;
      setFileOpBusy(true);
      const pairs = entries.map((e) => ({ uri: e.uri, oldName: e.oldName, newName: e.newName }));
      batchBusyRef.current = true;
      try {
        const liveUris = await runBatchRename(pairs, (from, to) => explorerClient.rename(from, to));
        fileUndoRef.current.push({
          kind: 'batch_rename',
          pairs: pairs.map((p, idx) => ({
            currentUri: liveUris[idx] ?? p.uri,
            previousName: p.oldName,
            newName: p.newName,
          })),
          label: t('explorer.batch_rename_undo_label', { count: pairs.length }),
        });
        // The batch is done and undoable. Holding the lock through the refresh would
        // silently drop a Ctrl+Z pressed as soon as the new names appear.
        batchBusyRef.current = false;
        setFileOpBusy(false);
        setBatchRenameItems(null);
        await runSerializedRefresh();
        setFileOpNotice(t('explorer.batch_rename_done', { count: pairs.length }));
        returnFocus();
      } catch (err) {
        batchBusyRef.current = false;
        await runSerializedRefresh().catch(() => {});
        setFileOpNotice(formatFsErr(err), true);
      } finally {
        setFileOpBusy(false);
      }
    },
    [returnFocus, formatFsErr, runSerializedRefresh, setFileOpNotice, t],
  );

  useEffect(() => {
    return subscribeFileOpProgress((evt) => {
      setActiveTransfer((prev) => {
        if (!prev || prev.requestId !== evt.request_id) return prev;
        return {
          ...prev,
          itemsDone: evt.items_done,
          totalItems: evt.total_items ?? prev.totalItems,
          bytesCopied: evt.bytes_copied,
        };
      });
    });
  }, []);

  useEffect(() => {
    setInlineRename(null);
  }, [uri, viewMode, setInlineRename]);

  return {
    fileOpDialog,
    fileOpDialogRef,
    setFileOpDialog,
    fileOpBusy,
    fileOpError,
    setFileOpError,
    fileOpNotice,
    setFileOpNotice,
    batchRenameItems,
    setBatchRenameItems,
    osClipboardReady,
    setOsClipboardReady,
    activeTransfer,
    fileClipboard,
    cutUris,
    pendingConflictRef,
    resolveOpTargets,
    executeDelete,
    openPermanentDeleteConfirm,
    triggerTrashDelete,
    submitCreateDir,
    submitCreateFile,
    submitRename,
    commitInlineRename,
    undoLastFileOp,
    redoLastFileOp,
    openRenameForItem,
    finalizeTransferSummary,
    runTransfer,
    resolveTransferConflict,
    copyOrCutSelected,
    pasteInto,
    compressSelectedToZip,
    extractZipEntry,
    openBatchRename,
    applyBatchRename,
  };
}
