import { engineClient } from './engineClient';
import type { EngineEvent } from '../generated/core';

type Listener = (event: EngineEvent) => void;
const listeners = new Set<Listener>();
let connection: Promise<() => void> | undefined;

/** One native subscription for active document consumers. Register synchronously;
 * unsubscribe even when the original IPC registration resolves after unmount. */
export function subscribeViewerEvents(listener: Listener) {
  listeners.add(listener);
  if (!connection) {
    const pending = engineClient.onEngineEvent(event => {
      if (connection === pending) for (const consumer of listeners) consumer(event);
    });
    connection = pending;
    void pending.catch(() => { if (connection === pending) connection = undefined; });
  }
  const ready = connection;
  return { ready, dispose() {
    listeners.delete(listener);
    if (!listeners.size && connection) {
      void connection.then(unlisten => unlisten(), () => {});
      connection = undefined;
    }
  } };
}
