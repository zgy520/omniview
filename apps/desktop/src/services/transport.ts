import { getLocalWindowId } from '../utils/windowHandoff';

// Rust allocates win-N labels monotonically. Keep the low 32 bits local to this WebView.
const stride = 2 ** 32;
const windowId = getLocalWindowId();
const windowSeq = windowId === 'main' ? 0 : Number(/^win-([1-9]\d*)$/.exec(windowId)?.[1]);
if (!Number.isSafeInteger(windowSeq) || windowSeq >= 2 ** 21) throw new RangeError('window_id');
let globalRequestSeq = 100;

/**
 * The only source of engine request IDs. The engine keeps one registry for the whole app: a
 * duplicate ID cancels the task already holding it, and a cancel for an ID that is not running
 * cancels a task registered with that ID in the next 30 seconds. Every cancellable request must
 * therefore take its ID from here, never from a separate counter.
 */
export function nextEngineRequestId(): number {
  if (++globalRequestSeq >= stride) throw new RangeError('request_id');
  return windowSeq * stride + globalRequestSeq;
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function isWindowsWebViewOrigin(): boolean {
  return (
    typeof window !== 'undefined' &&
    // QA-05: do not infer Windows from http: — a macOS/Linux dev server is
    // also http://localhost and would get unreachable *.localhost asset URLs.
    (window.location.hostname === 'tauri.localhost' ||
      navigator.userAgent.includes('Windows'))
  );
}
