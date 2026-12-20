import { useCallback, useEffect, useRef, useState } from 'react';
import { engineClient, nextEngineRequestId } from '../../services/engineClient';

export const DIFF_WINDOW_ROWS = 200;

type Page = Awaited<ReturnType<typeof engineClient.textDiffWindow>>;

/**
 * Dual-channel controller for the read-only text diff (TXT-04): window
 * metadata via `text.diff_window`, row text via the `diff-window/` asset.
 * One in-flight request at a time (generation-guarded); user cancel aborts
 * the fetch and cancels the engine request; unmount releases the session's
 * single cached index (`close: true`).
 */
export function useTextDiff(docId: number, rightUri: string | null) {
  const [start, setStart] = useState(0);
  const [page, setPage] = useState<Page | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);
  const generation = useRef(0);
  const inflight = useRef<{ id: number; abort: AbortController } | null>(null);
  const userCancelled = useRef(false);

  // A new right-hand source restarts from the first window.
  useEffect(() => {
    setStart(0);
    setPage(null);
    setCancelled(false);
    setFailed(false);
  }, [docId, rightUri]);

  useEffect(() => {
    if (!rightUri) return;
    const gen = ++generation.current;
    userCancelled.current = false;
    const abort = new AbortController();
    const id = nextEngineRequestId();
    inflight.current = { id, abort };
    setLoading(true);
    setFailed(false);
    void (async () => {
      try {
        const next = await engineClient.textDiffWindow(
          docId,
          { right_uri: rightUri, start, count: DIFF_WINDOW_ROWS },
          id,
          abort.signal,
        );
        if (generation.current !== gen || userCancelled.current) return;
        setPage(next);
        setCancelled(false);
      } catch {
        if (generation.current !== gen) return;
        if (userCancelled.current) {
          setCancelled(true);
        } else {
          setFailed(true);
        }
      } finally {
        if (generation.current === gen) {
          setLoading(false);
          inflight.current = null;
        }
      }
    })();
    return () => {
      abort.abort();
      void engineClient.requestCancel(id).catch(() => {});
    };
  }, [docId, rightUri, start, reloadSeq]);

  // Exit compare mode / close the document: release the cached index.
  useEffect(() => {
    return () => {
      const id = nextEngineRequestId();
      void engineClient
        .textDiffWindow(docId, { close: true }, id, new AbortController().signal)
        .catch(() => {});
    };
  }, [docId]);

  const cancel = useCallback(() => {
    userCancelled.current = true;
    const current = inflight.current;
    if (current) {
      current.abort.abort();
      void engineClient.requestCancel(current.id).catch(() => {});
    }
    setLoading(false);
    setCancelled(true);
  }, []);

  const retry = useCallback(() => {
    setCancelled(false);
    setFailed(false);
    setReloadSeq((seq) => seq + 1);
  }, []);

  /** Jump the window so the previous/next change block is at its top. */
  const goToChange = useCallback(
    (direction: 1 | -1) => {
      const starts = page?.change_starts ?? [];
      if (starts.length === 0) return;
      const current = page?.start ?? start;
      const target =
        direction > 0
          ? (starts.find((s) => s > current) ?? starts[0])
          : ([...starts].reverse().find((s) => s < current) ?? starts[starts.length - 1]);
      setStart(target);
    },
    [page, start],
  );

  const goToWindow = useCallback(
    (direction: 1 | -1) => {
      const total = page?.total_rows ?? 0;
      setStart((prev) => {
        const next = prev + direction * DIFF_WINDOW_ROWS;
        return Math.max(0, Math.min(next, Math.max(0, total - 1)));
      });
    },
    [page],
  );

  return {
    page,
    loading,
    failed,
    cancelled,
    start,
    setStart,
    cancel,
    retry,
    goToChange,
    goToWindow,
  };
}
