import { createContext, useContext } from 'react';
import { useTranslation } from 'react-i18next';
import type { ContextMenuContribution } from '../../utils/contextMenuContributions';
import type { SourcePoint } from './structuredBookmarks';

export const MAX_EXCERPT_CHARS = 2000;

/** Long values are only read or serialized once the user asks for the excerpt. */
export type ExcerptText = string | (() => string | Promise<string>);
export type SendTextExcerpt = (text: ExcerptText, point: SourcePoint) => void;

/** Provided by the text viewer, which knows the file and turns a source point into an anchor. */
export const TextExcerpt = createContext<SendTextExcerpt | null>(null);

/**
 * The "Excerpt to canvas" entry of a rendered or structured view. Views say what is quoted and
 * where it is in the source. Empty when there is nothing to quote or no canvas to send it to.
 */
export function useExcerptItem() {
  const send = useContext(TextExcerpt);
  const { t } = useTranslation('common');
  return (text: ExcerptText, point: SourcePoint | null | undefined, objectOnly = false): ContextMenuContribution[] =>
    !send || !point || (typeof text === 'string' && !text.trim())
      ? []
      : [{
          id: 'excerpt-canvas',
          label: t('notes.excerpt_to_canvas'),
          ...(objectOnly ? { objectOnly } : {}),
          run: () => send(text, point),
        }];
}
