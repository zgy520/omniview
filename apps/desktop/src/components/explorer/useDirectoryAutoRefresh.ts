import { useEffect, useRef, useState } from 'react';
import { systemClient } from '../../services/systemClient';

/** Folders that cannot be watched (removable, network, virtual) are rechecked. */
export const AUTO_REFRESH_POLL_MS = 5_000;
const MIN_GAP_MS = 500;

let nextWatch = 0;

/**
 * Keeps the folder on screen current (EXP-35). A watched folder reports every
 * change; others are polled. Nothing runs while the page is hidden. A folder
 * that is slow to read is refreshed less often, so a file that keeps growing
 * never keeps the disk busy.
 */
export function useDirectoryAutoRefresh(
  uri: string,
  enabled: boolean,
  refresh: (source: 'event' | 'poll') => Promise<void>,
): void {
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);

  useEffect(() => {
    if (!enabled || !visible) return;
    const watchId = `dir-${++nextWatch}`;
    let stopped = false;
    let running = false;
    let pending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    let unlisten: (() => void) | undefined;

    const run = async (source: 'event' | 'poll') => {
      if (stopped) return;
      if (running) {
        if (source === 'event') pending = true;
        return;
      }
      running = true;
      const started = performance.now();
      await refreshRef.current(source).catch(() => {});
      const gap = Math.max(MIN_GAP_MS, (performance.now() - started) * 4);
      timer = setTimeout(() => {
        running = false;
        if (!pending) return;
        pending = false;
        void run('event');
      }, gap);
    };

    const watching = (async () => {
      const off = await systemClient.onDirectoryChanged((id) => {
        if (id === watchId) void run('event');
      });
      if (stopped) { off(); return false; }
      unlisten = off;
      return systemClient.watchDirectory(watchId, uri);
    })().catch(() => false);
    void watching.then((watched) => {
      if (!watched && !stopped) poll = setInterval(() => void run('poll'), AUTO_REFRESH_POLL_MS);
    });

    return () => {
      stopped = true;
      clearTimeout(timer);
      clearInterval(poll);
      unlisten?.();
      void watching.then((watched) => {
        if (watched) void systemClient.unwatchDirectory(watchId).catch(() => {});
      });
    };
  }, [uri, enabled, visible]);
}
