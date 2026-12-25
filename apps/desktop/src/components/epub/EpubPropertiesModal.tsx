import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { rewriteEpubResourceUrls } from '../../services/engineClient';
import { trapModalFocusKeyDown } from '../../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import type { EpubBookInfo } from '../../types/epub';
import { formatFileSize, formatInteger, formatLanguageName, formatList } from './epubFormat';

import { IconClose } from '../Icons';

interface EpubPropertiesModalProps {
  open: boolean;
  docId: number;
  book: EpubBookInfo;
  fallbackTitle: string;
  fileSizeBytes: number | null;
  onClose: () => void;
}

export function EpubPropertiesModal({
  open,
  docId,
  book,
  fallbackTitle,
  fileSizeBytes,
  onClose,
}: EpubPropertiesModalProps) {
  const { t, i18n } = useTranslation('common');
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const prevFocused = document.activeElement as HTMLElement | null;
    closeBtnRef.current?.focus({ preventScroll: true });
    const unregisterDismiss = registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      onClose();
      return true;
    });
    return () => {
      unregisterDismiss();
      prevFocused?.focus?.({ preventScroll: true });
    };
  }, [open, onClose]);

  if (!open) return null;

  const coverUrl = book.cover_href
    ? rewriteEpubResourceUrls(`omniview-epub://res/${book.cover_href}`, docId)
    : null;
  const layoutLabel =
    book.rendition_layout === 'pre-paginated'
      ? t('epub_viewer.prop_layout_fixed')
      : t('epub_viewer.prop_layout_reflowable');

  const estMinutes =
    typeof book.total_spine_bytes === 'number' && book.total_spine_bytes > 0
      ? Math.max(1, Math.round(book.total_spine_bytes / 1800))
      : null;

  const locale = i18n.language;
  const rows: Array<[string, string]> = [
    [t('epub_viewer.prop_author'), book.author || '—'],
    [t('epub_viewer.prop_publisher'), book.publisher || '—'],
    [t('epub_viewer.prop_language'), book.language ? formatLanguageName(locale, book.language) : '—'],
    ...(book.epub_version
      ? [
          [
            t('epub_viewer.prop_version'),
            t('epub_viewer.prop_version_value', { version: book.epub_version }),
          ] as [string, string],
        ]
      : []),
    ...(book.pub_date ? [[t('epub_viewer.prop_pub_date'), book.pub_date] as [string, string]] : []),
    [t('epub_viewer.prop_identifier'), book.unique_identifier || '—'],
    [t('epub_viewer.prop_layout'), layoutLabel],
    [t('epub_viewer.prop_chapters'), formatInteger(locale, book.spine_count)],
    ...(estMinutes !== null
      ? [
          [
            t('epub_viewer.prop_read_time'),
            t('epub_viewer.read_minutes', {
              count: estMinutes,
            }),
          ] as [string, string],
        ]
      : []),
    [
      t('epub_viewer.prop_file_size'),
      fileSizeBytes === null ? '—' : formatFileSize(locale, fileSizeBytes),
    ],
    ...(book.subjects && book.subjects.length > 0
      ? [[t('epub_viewer.prop_subjects'), formatList(locale, book.subjects)] as [string, string]]
      : []),
    ...(book.rights ? [[t('epub_viewer.prop_rights'), book.rights] as [string, string]] : []),
    ...(book.contributors && book.contributors.length > 0
      ? [[t('epub_viewer.prop_contributors'), formatList(locale, book.contributors)] as [string, string]]
      : []),
    ...(book.collections && book.collections.length > 0
      ? [[t('epub_viewer.prop_collection'), formatList(locale, book.collections)] as [string, string]]
      : []),
    ...(book.access_modes && book.access_modes.length > 0
      ? [[t('epub_viewer.prop_access_modes'), formatList(locale, book.access_modes)] as [string, string]]
      : []),
    ...(book.accessibility_features && book.accessibility_features.length > 0
      ? [
          [
            t('epub_viewer.prop_accessibility_features'),
            formatList(locale, book.accessibility_features),
          ] as [string, string],
        ]
      : []),
    ...(book.accessibility_hazards && book.accessibility_hazards.length > 0
      ? [
          [
            t('epub_viewer.prop_accessibility_hazards'),
            formatList(locale, book.accessibility_hazards),
          ] as [string, string],
        ]
      : []),
    ...(book.accessibility_summary
      ? [[t('epub_viewer.prop_accessibility_summary'), book.accessibility_summary] as [string, string]]
      : []),
    ...(book.accessibility_conformance
      ? [
          [t('epub_viewer.prop_accessibility_conformance'), book.accessibility_conformance] as [
            string,
            string,
          ],
        ]
      : []),
  ];

  return (
    <div
      data-testid="epub-properties-modal"
      role="dialog"
      aria-modal="true"
      aria-label={t('epub_viewer.properties_title')}
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
    >
      <div
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => trapModalFocusKeyDown(dialogRef.current, e)}
        className="ov-popover flex max-h-[85vh] w-full max-w-md flex-col gap-3 overflow-auto rounded-xl p-4 text-xs text-[var(--ov-popover-fg)]"
      >
        <div className="flex items-start justify-between gap-2 border-b border-[var(--ov-border-subtle)] pb-2.5">
          <div className="flex min-w-0 items-start gap-3">
            {coverUrl && (
              <img
                src={coverUrl}
                alt={book.title || fallbackTitle}
                className="h-16 w-12 shrink-0 rounded border border-[var(--ov-border-subtle)] object-cover"
              />
            )}
            <div className="min-w-0 flex-1 wrap-anywhere">
              <div className="text-sm font-semibold text-[var(--ov-fg)]">
                {book.title || fallbackTitle}
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--ov-muted)]">
                {t('epub_viewer.properties_title')}
              </div>
            </div>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            aria-label={t('epub_viewer.close')}
            onClick={onClose}
            className="ov-btn-ghost h-6 shrink-0 px-2"
          >
            <IconClose size={12} />
          </button>
        </div>

        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5">
          {rows.map(([label, val]) => (
            <div key={label} className="contents">
              <dt className="text-[var(--ov-muted)]">{label}</dt>
              <dd className="min-w-0 break-all text-end font-medium text-[var(--ov-fg)]">{val}</dd>
            </div>
          ))}
        </dl>

        {book.description && (
          <div className="border-t border-[var(--ov-border-subtle)] pt-2">
            <div className="mb-1 text-[11px] text-[var(--ov-muted)]">
              {t('epub_viewer.prop_description')}
            </div>
            <p className="max-h-28 overflow-auto wrap-anywhere leading-relaxed text-[var(--ov-fg)]">
              {book.description}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
