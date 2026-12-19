/**
 * Triggers a clean article print for Markdown or EPUB readers.
 * Sets `data-ov-print="<kind>"` on the `<html>` of `win` and prints `win`. Markdown prints the app
 * window, whose `@media print` rules in `index.css` hide application chrome and un-clip the
 * containers around `[data-ov-print-root]`; EPUB passes the window of the chapter's book frame,
 * which carries its own print rules (`styles/epubReader.css`).
 */
export function printReaderArticle(kind: 'markdown' | 'epub' | 'office' | 'text', win: Window = window): void {
  const root = win.document.documentElement;
  const cleanup = () => {
    delete root.dataset.ovPrint;
    win.removeEventListener('afterprint', cleanup);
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
