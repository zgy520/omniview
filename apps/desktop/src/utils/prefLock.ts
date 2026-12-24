/**
 * Runs read-merge-write steps for one preference key one at a time. Same-origin
 * windows share preferences but not their JS state, so the order is held by a Web
 * Lock; hosts without Web Locks still keep it within this window.
 */
export function createPrefLock(key: string): (run: () => Promise<void>) => Promise<void> {
  let queue: Promise<void> = Promise.resolve();
  return async (run) => {
    if (navigator.locks) {
      await navigator.locks.request(key, run);
      return;
    }
    const pending = queue.then(run);
    queue = pending.catch(() => {});
    return pending;
  };
}
