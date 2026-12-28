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
