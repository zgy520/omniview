import type { TextExcerptOptions } from '../../types/engine';
import type { ExcerptExportRequest } from './ExportExcerptDialog';
import { formatTimeDelta } from './utils/logTime';

export interface ExcerptBookmarkRow {
  lineNumber: number;
  note?: string;
  tsMs: number | null;
  needsReview?: boolean;
}

/**
 * The single assembly point for every excerpt source (bookmarks, span and
 * filtered). Carried bookmarks awaiting review describe the previous
 * content, so their line numbers and notes must never reach the excerpt
 * engine — not even as Markdown timeline metadata on a filtered export.
 * Callers surface the excluded count instead of skipping silently.
 */
export function buildExcerptPayload(
  bookmarks: readonly ExcerptBookmarkRow[],
  req: ExcerptExportRequest,
  title: string,
  baseLabel: string,
): { lines: number[]; options: TextExcerptOptions } {
  const reviewed = bookmarks.filter((b) => !b.needsReview);
  return {
    lines: reviewed.map((b) => b.lineNumber),
    options: {
      context_radius: req.contextRadius,
      include_line_numbers: req.includeLineNumbers,
      format: req.format,
      title,
      bookmark_meta: reviewed.map((b, i) => {
        const previous = reviewed[i - 1];
        const delta = !previous ? baseLabel
          : b.tsMs !== null && previous.tsMs !== null
            ? formatTimeDelta(b.tsMs - previous.tsMs) : null;
        return {
          line_number: b.lineNumber,
          ...(b.note ? { note: b.note } : {}),
          ...(delta ? { delta_label: delta } : {}),
        };
      }),
    },
  };
}
