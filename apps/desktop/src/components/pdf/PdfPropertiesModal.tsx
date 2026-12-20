import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useModalFocusTrap } from '../../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import type { PdfDocumentInfo, PdfPageMetric, PdfSignatureInfo } from '../../types/engine';

interface PdfPropertiesModalProps {
  open: boolean;
  info: PdfDocumentInfo;
  currentPageMetric: PdfPageMetric | undefined;
  fileSizeBytes: number | null;
  signatures?: PdfSignatureInfo | null;
  signaturesLoading?: boolean;
  onClose: () => void;
}

function detectStandardPaperName(wMm: number, hMm: number): string | null {
  const shortSide = Math.min(wMm, hMm);
  const longSide = Math.max(wMm, hMm);
  const approx = (a: number, b: number) => Math.abs(a - b) <= 3;
  if (approx(shortSide, 210) && approx(longSide, 297)) return 'A4';
  if (approx(shortSide, 148) && approx(longSide, 210)) return 'A5';
  if (approx(shortSide, 297) && approx(longSide, 420)) return 'A3';
  if (approx(shortSide, 216) && approx(longSide, 279)) return 'Letter';
  if (approx(shortSide, 216) && approx(longSide, 356)) return 'Legal';
  return null;
}

function formatPdfDate(raw: string | null | undefined, locale: string): string {
  if (!raw || !raw.trim()) return '—';
  const trimmed = raw.trim();
  const match = /^D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?/.exec(trimmed);
  if (!match) return trimmed;
  const year = Number(match[1]);
  const month = Number(match[2] ?? '1') - 1;
  const day = Number(match[3] ?? '1');
  const hour = Number(match[4] ?? '0');
  const min = Number(match[5] ?? '0');
  const sec = Number(match[6] ?? '0');
  const date = new Date(Date.UTC(year, month, day, hour, min, sec));
  if (Number.isNaN(date.getTime())) return trimmed;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      ...(match[4] ? { hour: '2-digit', minute: '2-digit' } : {}),
    }).format(date);
  } catch {
    return trimmed;
  }
}

function formatBytes(bytes: number | null, locale: string): string {
  if (bytes === null) return '—';
  if (bytes < 1024) return `${new Intl.NumberFormat(locale).format(bytes)} B`;
  const units = ['KB', 'MB', 'GB'];
  let val = bytes / 1024;
  let u = 0;
  while (val >= 1024 && u < units.length - 1) {
    val /= 1024;
    u += 1;
  }
  const num = new Intl.NumberFormat(locale, { maximumFractionDigits: val < 10 ? 1 : 0 }).format(val);
  return `${num} ${units[u]}`;
}

export function PdfPropertiesModal({
  open,
  info,
  currentPageMetric,
  fileSizeBytes,
  signatures,
  signaturesLoading,
  onClose,
}: PdfPropertiesModalProps) {
  const { t, i18n } = useTranslation('common');
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap(open, dialogRef);

  useEffect(() => {
    if (!open) return;
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      onClose();
      return true;
    });
  }, [open, onClose]);

  if (!open) return null;

  const meta = info.metadata ?? {};
  const pageDims = (() => {
    if (!currentPageMetric) return '—';
    const wMm = Math.round((currentPageMetric.width_pt * 25.4) / 72);
    const hMm = Math.round((currentPageMetric.height_pt * 25.4) / 72);
    const std = detectStandardPaperName(wMm, hMm);
    const base = `${wMm} × ${hMm} mm (${Math.round(currentPageMetric.width_pt)} × ${Math.round(currentPageMetric.height_pt)} pt)`;
    return std ? `${std} · ${base}` : base;
  })();

  const permissionsLabel = (() => {
    const perms = meta.permissions;
    if (typeof perms !== 'number') {
      return meta.encrypted
        ? t('pdf_viewer.prop_perm_restricted')
        : t('pdf_viewer.prop_perm_full');
    }
    if (!meta.encrypted && (perms === 0 || (perms & 0x14) === 0x14)) {
      return t('pdf_viewer.prop_perm_full');
    }
    const allowed: string[] = [];
    if ((perms & 0x04) !== 0) allowed.push(t('pdf_viewer.prop_perm_print'));
    if ((perms & 0x10) !== 0) allowed.push(t('pdf_viewer.prop_perm_copy'));
    return allowed.length > 0 ? allowed.join(' · ') : t('pdf_viewer.prop_perm_restricted');
  })();

  const rows: { label: string; value: string }[] = [
    { label: t('pdf_viewer.prop_title'), value: meta.title || info.title || '—' },
    { label: t('pdf_viewer.prop_author'), value: meta.author || '—' },
    { label: t('pdf_viewer.prop_subject'), value: meta.subject || '—' },
    { label: t('pdf_viewer.prop_keywords'), value: meta.keywords || '—' },
    { label: t('pdf_viewer.prop_creator'), value: meta.creator || '—' },
    { label: t('pdf_viewer.prop_producer'), value: meta.producer || '—' },
    {
      label: t('pdf_viewer.prop_created'),
      value: formatPdfDate(meta.creation_date, i18n.language),
    },
    {
      label: t('pdf_viewer.prop_modified'),
      value: formatPdfDate(meta.mod_date, i18n.language),
    },
    {
      label: t('pdf_viewer.prop_version'),
      value: meta.pdf_version ? `PDF ${meta.pdf_version}` : '—',
    },
    {
      label: t('pdf_viewer.prop_page_count'),
      value: new Intl.NumberFormat(i18n.language).format(info.page_count),
    },
    { label: t('pdf_viewer.prop_page_size'), value: pageDims },
    { label: t('pdf_viewer.prop_file_size'), value: formatBytes(fileSizeBytes, i18n.language) },
    {
      label: t('pdf_viewer.prop_security'),
      value: meta.encrypted
        ? t('pdf_viewer.prop_security_encrypted')
        : t('pdf_viewer.prop_security_none'),
    },
    { label: t('pdf_viewer.prop_permissions'), value: permissionsLabel },
  ];

  return (
    <div
      data-testid="pdf-properties-backdrop"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
    >
      <div
        ref={dialogRef}
        data-testid="pdf-properties-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('pdf_viewer.properties_title')}
        onClick={(e) => e.stopPropagation()}
        className="ov-popover flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-lg text-xs"
      >
        <div className="flex items-center justify-between border-b border-[var(--ov-border-subtle)] px-4 py-3">
          <h2 className="text-sm font-semibold text-[var(--ov-popover-fg)]">
            {t('pdf_viewer.properties_title')}
          </h2>
          <button
            type="button"
            data-testid="pdf-properties-close"
            onClick={onClose}
            className="ov-btn-ghost px-2 py-0.5 text-xs"
          >
            {t('pdf_viewer.search_close')}
          </button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col overflow-auto">
        <dl className="grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-4 gap-y-2 p-4">
          {rows.map((r) => (
            <div key={r.label} className="contents">
              <dt className="font-medium text-[var(--ov-muted)]">{r.label}</dt>
              <dd className="min-w-0 break-words text-[var(--ov-popover-fg)]">{r.value}</dd>
            </div>
          ))}
        </dl>
        {(signaturesLoading || signatures) && (
          <section
            data-testid="pdf-signatures-section"
            className="border-t border-[var(--ov-border-subtle)] px-4 py-3"
          >
            <h3 className="text-xs font-semibold text-[var(--ov-popover-fg)]">
              {t('pdf_viewer.sig_section_title')}
            </h3>
            <p className="mt-1 text-[var(--ov-muted)]">{t('pdf_viewer.sig_unverified_note')}</p>
            {signaturesLoading ? (
              <p className="mt-2 text-[var(--ov-muted)]">{t('pdf_viewer.sig_loading')}</p>
            ) : signatures && signatures.signatures.length === 0 ? (
              <p className="mt-2 text-[var(--ov-muted)]">
                {signatures.scan_truncated
                  ? t('pdf_viewer.sig_scan_truncated')
                  : t('pdf_viewer.sig_none')}
              </p>
            ) : (
              <>
                <ul className="mt-2 flex flex-col gap-3">
                  {signatures?.signatures.map((sig) => {
                    const sigRows: { label: string; value: string }[] = [
                      { label: t('pdf_viewer.sig_signer'), value: sig.signer_name || '—' },
                      {
                        label: t('pdf_viewer.sig_time'),
                        value: formatPdfDate(sig.signing_time, i18n.language),
                      },
                      { label: t('pdf_viewer.sig_reason'), value: sig.reason || '—' },
                      { label: t('pdf_viewer.sig_location'), value: sig.location || '—' },
                      { label: t('pdf_viewer.sig_contact'), value: sig.contact_info || '—' },
                      { label: t('pdf_viewer.sig_sub_filter'), value: sig.sub_filter || '—' },
                      { label: t('pdf_viewer.sig_field'), value: sig.field_name || '—' },
                    ];
                    return (
                      <li
                        key={sig.index}
                        data-testid={`pdf-signature-${sig.index}`}
                        className="min-w-0 rounded border border-[var(--ov-border-subtle)] p-3"
                      >
                        <dl className="grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-4 gap-y-1">
                          {sigRows.map((r) => (
                            <div key={r.label} className="contents">
                              <dt className="font-medium text-[var(--ov-muted)]">{r.label}</dt>
                              <dd className="min-w-0 break-words text-[var(--ov-popover-fg)]">
                                {r.value}
                              </dd>
                            </div>
                          ))}
                        </dl>
                        <p className="mt-2 text-[var(--ov-muted)]">
                          {sig.covers_file_end
                            ? t('pdf_viewer.sig_covers_end')
                            : t('pdf_viewer.sig_not_covers_end')}
                          {sig.has_appearance ? ` · ${t('pdf_viewer.sig_appearance')}` : ''}
                        </p>
                      </li>
                    );
                  })}
                </ul>
                {signatures?.scan_truncated && (
                  <p className="mt-2 text-[var(--ov-muted)]">
                    {t('pdf_viewer.sig_scan_truncated')}
                  </p>
                )}
              </>
            )}
          </section>
        )}
        </div>
      </div>
    </div>
  );
}
