let globalRequestSeq = 100;

/**
 * The only source of engine request IDs. The engine keeps one registry for the whole app: a
 * duplicate ID cancels the task already holding it, and a cancel for an ID that is not running
 * cancels a task registered with that ID in the next 30 seconds. Every cancellable request must
 * therefore take its ID from here, never from a separate counter.
 */
export function nextEngineRequestId(): number {
  globalRequestSeq += 1;
  return globalRequestSeq;
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function isWindowsWebViewOrigin(): boolean {
  return (
    typeof window !== 'undefined' &&
    (window.location.hostname === 'tauri.localhost' ||
      window.location.protocol === 'http:' ||
      navigator.userAgent.includes('Windows'))
  );
}
