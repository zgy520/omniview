/** Writes plain text to the clipboard; false when it is missing or refuses. */
export async function writeClipboardText(text: string): Promise<boolean> {
  try {
    if (!navigator.clipboard) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
