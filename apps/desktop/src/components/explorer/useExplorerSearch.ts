import { useEffect, useRef, useState } from 'react';
import type { ExplorerFilterKind, ExplorerSearchHit, ExplorerSearchStepResult } from '../../generated/core';
import { explorerClient } from '../../services/explorerClient';

export interface ExplorerSearchScope {
  uri: string;
  query: string;
  kind: ExplorerFilterKind;
  showHidden: boolean;
}

const SEARCH_DELAY_MS = 180;
type Progress = Omit<ExplorerSearchStepResult, 'hits' | 'search_id'>;
const initial: Progress = {
  dirs_scanned: 0, examined: 0, matched: 0, skipped: 0, done: false, complete: false, cancelled: false,
};

/** One mounted panel owns one query. Cancelling before start resolves still
 * releases the late job; subsequent replies cannot update a replacement panel. */
export function useExplorerSearch({ uri, query, kind, showHidden }: ExplorerSearchScope) {
  const [hits, setHits] = useState<ExplorerSearchHit[]>([]);
  const [progress, setProgress] = useState(initial);
  const cancel = useRef<() => void>(() => {});
  useEffect(() => {
    let stopped = false;
    let id: number | undefined;
    let pending: ExplorerSearchHit[] = [];
    let latest: Progress | undefined;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    const publish = () => {
      clearTimeout(timerId);
      timerId = undefined;
      const batch = pending;
      pending = [];
      if (batch.length) setHits(previous => previous.concat(batch));
      if (latest) setProgress(latest);
      latest = undefined;
    };
    const release = () => {
      if (id !== undefined) void explorerClient.searchCancel(id).catch(() => {});
      id = undefined;
    };
    const run = async () => {
      try {
        id = (await explorerClient.searchStart(uri, query, kind, showHidden)).search_id;
        if (stopped) return release();
        while (!stopped) {
          const step = await explorerClient.searchStep(id);
          if (stopped) return;
          pending.push(...step.hits);
          latest = step;
          if (step.done) {
            publish();
            id = undefined;
            return;
          }
          timerId ??= setTimeout(publish, 32);
        }
      } catch {
        release();
        if (!stopped) {
          publish();
          setProgress(previous => ({ ...previous, done: true, complete: false }));
        }
      }
    };
    const timer = setTimeout(() => void run(), SEARCH_DELAY_MS);
    const dispose = () => {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(timerId);
      release();
    };
    cancel.current = () => {
      publish();
      dispose();
    };
    return dispose;
  }, [uri, query, kind, showHidden]);

  return { hits, progress, stop: () => {
    cancel.current();
    setProgress(previous => ({ ...previous, done: true, complete: false, cancelled: true }));
  } };
}
