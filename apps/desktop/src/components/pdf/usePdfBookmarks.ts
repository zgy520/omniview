import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useDocumentBookmarks } from '../../features/bookmarks/useDocumentBookmarks';
import type { DocOpenResponse } from '../../types/core';
import type { PdfPageMetric } from '../../types/pdf';
import type { BookmarkPosition } from '../../viewers/bookmarkCapability';

export function usePdfBookmarks(tab: DocOpenResponse, pages: readonly PdfPageMetric[], ready: boolean,
  surface: 'main' | 'split', currentPage: number, jump: (page: number) => void, showToast: (s: string) => void) {
  const { t, i18n } = useTranslation('common');
  function position(page: number, excerpt?: string): BookmarkPosition | null {
    if (!pages[page]) return null;
    const label = pages[page].label?.trim() || new Intl.NumberFormat(i18n.language).format(page + 1);
    return { anchor: { kind: 'pdf_page_rect', page_index: page, x: 0, y: 0, w: 1, h: 1 },
      preview: null, title: excerpt?.trim() || t('pdf_viewer.bookmark_default_title', { page: label }) };
  }
  const suite = useDocumentBookmarks(tab, ready ? { action: 'add', capture: () => position(currentPage),
    reveal: ({ anchor }) => { if (anchor.kind === 'pdf_page_rect' && pages[anchor.page_index]) jump(anchor.page_index); },
  } : null, surface, () => showToast(t('text_viewer.bookmark_save_failed')), result => {
    if (result.kind === 'added') showToast(t('pdf_viewer.toast_bookmark_added'));
    if (result.kind === 'exists') showToast(t('bookmarks.exists'));
  });
  const items = useMemo(() => suite.items.filter(b => b.anchor.kind === 'pdf_page_rect'), [suite.items]);
  return { ...suite, items, add: () => suite.dispatch('add'),
    addSelection(page: number, excerpt: string) {
      const p = position(page, excerpt);
      if (p) suite.dispatch('add', p);
    },
  };
}
