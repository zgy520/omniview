import { useCallback, useEffect, useState } from 'react';
import type { EditorStatSnapshot, ResourceStatus } from '../../generated/core';
import { docClient } from '../../services/docClient';
import { getEditorSessionCache } from '../../services/editorSessionCache';
import { nextEngineRequestId } from '../../services/transport';

export type DiskChange = 'modified' | 'missing';

/** How the file differs from the version this editor opened or last saved, if it is known to. */
export function diskChange(
  baseline: EditorStatSnapshot,
  status: Pick<ResourceStatus, 'availability' | 'size_bytes' | 'modified_at'>,
): DiskChange | null {
  if (status.availability === 'missing') return 'missing';
  if (status.availability !== 'available' || status.size_bytes === null) return null;
  if (status.size_bytes !== baseline.size_bytes) return 'modified';
  if (status.modified_at === null || !baseline.modified_unix_nanos) return null;
  return BigInt(baseline.modified_unix_nanos) / 1_000_000n === BigInt(status.modified_at) ? null : 'modified';
}

/**
 * Looks at the file when the editor appears and when its window gets the focus back. It only
 * tells; saving is checked against the same baseline by the engine whether or not it did.
 */
export function useEditorDiskWatch(draftId: string, docId: number | undefined, uri: string | null) {
  const [notice, setNotice] = useState<{ kind: DiskChange; signature: string } | null>(null);

  useEffect(() => {
    setNotice(null);
    if (docId === undefined || docId <= 0 || !uri) return;
    let active = true;
    const check = async () => {
      const entry = getEditorSessionCache(draftId);
      const baseline = entry?.diskBaseline;
      if (!entry || !baseline || entry.diskUnwatched || entry.missing || entry.saving) return;
      const status = await docClient.docGetResourceStatus(docId, nextEngineRequestId()).catch(() => null);
      // A save in the meantime makes the answer one about an older version.
      if (!active || !status || entry.saving || entry.diskBaseline !== baseline) return;
      const kind = diskChange(baseline, status);
      const signature = `${kind}|${status.size_bytes}|${status.modified_at}`;
      setNotice(kind && entry.ignoredDiskChange !== signature ? { kind, signature } : null);
    };
    const onReturn = () => {
      if (document.visibilityState === 'visible') void check();
    };
    void check();
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      active = false;
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [docId, draftId, uri]);

  const clear = useCallback(() => setNotice(null), []);
  /** Says nothing more about this version; a later one is reported again. */
  const ignore = () => {
    const entry = getEditorSessionCache(draftId);
    if (entry && notice) entry.ignoredDiskChange = notice.signature;
    setNotice(null);
  };
  return { diskNotice: notice?.kind ?? null, clearDiskNotice: clear, ignoreDiskNotice: ignore };
}
