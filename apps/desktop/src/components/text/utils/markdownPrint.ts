import { printReaderArticle } from '../../../utils/readerPrint';

/**
 * Triggers a clean Markdown article print via the shared reader print helper.
 */
export function printMarkdownArticle(win: Window = window, docId?: number): void {
  printReaderArticle('markdown', win, docId);
}
