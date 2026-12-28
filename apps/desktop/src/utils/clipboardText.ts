// Panes in a window share a clipboard. A newer request supersedes an unfinished
// source read, even if the new write itself is refused.
let latestRequest = 0;

/** False on failure, null if a pending read no longer owns the write. */
export async function writeClipboardText(
  source: string | (() => Promise<string>),
  isCurrent?: () => boolean,
): Promise<boolean | null> {
  const request = ++latestRequest;
  let text: string;
  try {
    text = typeof source === 'string' ? source : await source();
  } catch {
    return request === latestRequest ? false : null;
  }
  if (request !== latestRequest || (isCurrent && !isCurrent())) return null;
  try {
    if (!navigator.clipboard) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

const REFOCUS_TIMEOUT_MS = 3000;

function untilFocused(): Promise<void> {
  if (document.hasFocus()) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', done);
      resolve();
    };
    const timer = window.setTimeout(done, REFOCUS_TIMEOUT_MS);
    window.addEventListener('focus', done);
  });
}

/**
 * Reads the clipboard. The first time, WebView2 asks the user in a bubble that takes the focus,
 * and the read that asked fails for want of it even when allowed. It is then repeated once.
 */
export async function readClipboard<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (document.hasFocus() || !navigator.permissions) throw error;
    const { state } = await navigator.permissions.query({ name: 'clipboard-read' as PermissionName });
    if (state !== 'granted') throw error;
    await untilFocused();
    return read();
  }
}
