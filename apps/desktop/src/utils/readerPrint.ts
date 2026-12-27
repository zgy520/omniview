/**
 * Triggers a clean article print for Markdown or EPUB readers.
 * Sets `data-ov-print="<kind>"` on the `<html>` of `win` and prints `win`. Markdown prints the app
 * window, whose `@media print` rules in `index.css` hide application chrome and un-clip the
 * containers around `[data-ov-print-root]`; EPUB passes the window of the chapter's book frame,
 * which carries its own print rules (`styles/epubReader.css`).
 */
export function printReaderArticle(
  kind: 'markdown' | 'epub' | 'office' | 'text' | 'canvas',
  win: Window = window,
  docId?: number,
  onAfterPrint?: () => void,
): void {
  const root = win.document.documentElement;
  const articles = Array.from(win.document.querySelectorAll<HTMLElement>('[data-ov-print-root]'));
  if (docId !== undefined && !articles.some((el) => el.dataset.ovPrintDoc === String(docId))) return;
  const hidden = docId === undefined ? [] : articles.filter((el) => el.dataset.ovPrintDoc !== String(docId));
  for (const el of hidden) el.removeAttribute('data-ov-print-root');
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const el of hidden) el.setAttribute('data-ov-print-root', '');
    delete root.dataset.ovPrint;
    win.removeEventListener('afterprint', cleanup);
    onAfterPrint?.();
  };
  root.dataset.ovPrint = kind;
  win.addEventListener('afterprint', cleanup);
  try {
    win.print();
  } finally {
    // Some WebView / jsdom environments do not dispatch `afterprint` synchronously or at all.
    win.setTimeout(cleanup, 0);
  }
}
