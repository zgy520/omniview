import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  ResourceAvailability,
  ResourceChange,
  ResourceStatus,
} from '../generated/core';
import type { DocOpenResponse } from '../types/core';
import { docClient } from '../services/docClient';
import { useAppStore } from '../store/appStore';
import { nextEngineRequestId } from '../services/engineClient';
import { trapModalFocusKeyDown } from '../utils/focusTrap';
import { formatResourceUriLocation } from '../utils/resourceUri';
import { DISMISS_PRIORITY, registerDismissible } from '../utils/shortcut';

export interface DocumentPropertyRow {
  label: string;
  value: string;
}

interface DocumentPropertiesModalProps {
  open: boolean;
  tab: DocOpenResponse;
  encoding?: string | null;
  extraRows?: DocumentPropertyRow[];
  /** Content generation this panel is bound to; mismatched replies are dropped. */
  expectedContentGeneration?: number;
  onClose: () => void;
}

function formatBytes(bytes: number | null | undefined, locale: string, fallback: string): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return fallback;
  if (bytes < 1024) return `${new Intl.NumberFormat(locale).format(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let u = 0;
  while (val >= 1024 && u < units.length - 1) {
    val /= 1024;
    u += 1;
  }
  const num = new Intl.NumberFormat(locale, { maximumFractionDigits: val < 10 ? 1 : 0 }).format(
    val,
  );
  return `${num} ${units[u]}`;
}

function formatTimestamp(ms: number | null | undefined, locale: string, fallback: string): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return fallback;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date(ms));
  } catch {
    return fallback;
  }
}

function availabilityKey(value: ResourceAvailability): string {
  return `properties.avail_${value}`;
}

function changeKey(value: ResourceChange): string {
  return `properties.change_${value}`;
}

export function DocumentPropertiesModal({
  open,
  tab,
  encoding,
  extraRows = [],
  expectedContentGeneration = 1,
  onClose,
}: DocumentPropertiesModalProps) {
  const { t, i18n } = useTranslation('common');
  // The viewer keeps its mount-time tab snapshot, while the background hash
  // confirms the canonical key in the store afterwards. Read that one field
  // live so a known hash is not still shown as unknown.
  const confirmedCanonicalKey = useAppStore(
    (s) => s.tabs.find((candidate) => candidate.doc_id === tab.doc_id)?.canonical_key ?? null,
  );
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const activeReqRef = useRef<{ docId: number; requestId: number } | null>(null);

  const [refreshNonce, setRefreshNonce] = useState(0);
  const [observed, setObserved] = useState<{
    docId: number;
    status: ResourceStatus | null;
    loading: boolean;
    failed: boolean;
  }>({
    docId: tab.doc_id,
    status: null,
    loading: false,
    failed: false,
  });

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

  useEffect(() => {
    if (!open) {
      if (activeReqRef.current) {
        const { requestId } = activeReqRef.current;
        activeReqRef.current = null;
        void docClient.requestCancel(requestId).catch(() => {});
      }
      return;
    }

    const docId = tab.doc_id;
    const requestId = nextEngineRequestId();
    activeReqRef.current = { docId, requestId };
    let cancelled = false;

    setObserved({ docId, status: null, loading: true, failed: false });

    void docClient
      .docGetResourceStatus(docId, requestId)
      .then((res) => {
        const current = activeReqRef.current;
        if (cancelled || !current || current.docId !== docId || current.requestId !== requestId) {
          return;
        }
        activeReqRef.current = null;
        // Never display another document's or generation's observation.
        if (!res || res.doc_id !== docId || res.content_generation !== expectedContentGeneration) {
          setObserved({ docId, status: null, loading: false, failed: true });
          return;
        }
        setObserved({
          docId,
          status: res,
          loading: false,
          failed: false,
        });
      })
      .catch(() => {
        const current = activeReqRef.current;
        if (cancelled || !current || current.docId !== docId || current.requestId !== requestId) {
          return;
        }
        activeReqRef.current = null;
        setObserved({ docId, status: null, loading: false, failed: true });
      });

    return () => {
      cancelled = true;
      const current = activeReqRef.current;
      if (current && current.docId === docId && current.requestId === requestId) {
        activeReqRef.current = null;
      }
      void docClient.requestCancel(requestId).catch(() => {});
    };
  }, [open, tab.doc_id, refreshNonce, expectedContentGeneration]);

  if (!open) return null;

  const locale = i18n.language;
  const unknown = t('properties.unknown');
  const location = formatResourceUriLocation(tab.uri, tab.metadata.title);
  // Guard against rendering a previous document's observation during the same tick a tab switches.
  const currentObserved = observed.docId === tab.doc_id ? observed : null;
  const rawStatus = currentObserved?.status ?? null;
  const status =
    rawStatus &&
    rawStatus.doc_id === tab.doc_id &&
    rawStatus.content_generation === expectedContentGeneration
      ? rawStatus
      : null;

  const liveRows: DocumentPropertyRow[] = [
    { label: t('properties.location'), value: location.fullPath || unknown },
    {
      label: t('properties.availability'),
      value: status ? t(availabilityKey(status.availability)) : unknown,
    },
    {
      label: t('properties.read_access'),
      value: status ? t(availabilityKey(status.read_access)) : unknown,
    },
    {
      label: t('properties.change'),
      value: status ? t(changeKey(status.change)) : unknown,
    },
    {
      label: t('properties.continuity'),
      value: status
        ? status.continuity_verified
          ? t('properties.continuity_verified')
          : t('properties.continuity_unverified')
        : unknown,
    },
    {
      label: t('properties.size'),
      value: status ? formatBytes(status.size_bytes, locale, unknown) : unknown,
    },
    {
      label: t('properties.modified_at'),
      value: status ? formatTimestamp(status.modified_at, locale, unknown) : unknown,
    },
    {
      label: t('properties.created_at'),
      value: status ? formatTimestamp(status.created_at, locale, unknown) : unknown,
    },
  ];

  const baselineRows: DocumentPropertyRow[] = [
    {
      label: t('properties.format'),
      value: tab.metadata.mime_or_ext || unknown,
    },
    {
      label: t('properties.open_size'),
      value: formatBytes(tab.metadata.size_bytes, locale, unknown),
    },
    // Text passes `null` while its encoding is still unknown; Office omits
    // the prop entirely because encoding does not apply there.
    ...(encoding !== undefined
      ? [{ label: t('properties.encoding'), value: encoding || unknown }]
      : []),
    ...extraRows,
    {
      label: t('properties.fast_fingerprint'),
      value: tab.fast_fingerprint || unknown,
    },
    {
      label: t('properties.canonical_hash'),
      value: confirmedCanonicalKey || tab.canonical_key || unknown,
    },
  ];

  return (
    <div
      data-testid="doc-properties-backdrop"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
    >
      <div
        ref={dialogRef}
        data-testid="doc-properties-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('properties.title')}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => trapModalFocusKeyDown(dialogRef.current, e)}
        className="ov-popover flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-xl text-xs text-[var(--ov-popover-fg)]"
      >
        <div className="flex items-start justify-between gap-2 border-b border-[var(--ov-border-subtle)] px-4 py-3">
          <div className="min-w-0 flex-1 wrap-anywhere">
            <h2 className="text-sm font-semibold text-[var(--ov-fg)]">{tab.metadata.title}</h2>
            <div className="mt-0.5 text-[11px] text-[var(--ov-muted)]">{t('properties.title')}</div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              data-testid="doc-properties-refresh"
              onClick={() => setRefreshNonce((n) => n + 1)}
              className="ov-btn-ghost h-6 px-2 text-[11px]"
            >
              {t('properties.refresh')}
            </button>
            <button
              ref={closeBtnRef}
              type="button"
              data-testid="doc-properties-close"
              aria-label={t('properties.close')}
              onClick={onClose}
              className="ov-btn-ghost h-6 px-2"
            >
              {t('properties.close')}
            </button>
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto p-4">
          <section data-testid="doc-properties-live" className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[11px] font-semibold uppercase tracking-wide text-[var(--ov-muted)]">
                {t('properties.section_live')}
              </h3>
              {currentObserved?.loading && (
                <span data-testid="doc-properties-loading" className="text-[11px] text-[var(--ov-muted)]">
                  {t('properties.loading')}
                </span>
              )}
              {currentObserved?.failed && (
                <span data-testid="doc-properties-error" className="text-[11px] text-[var(--ov-danger,red)]">
                  {t('properties.load_failed')}
                </span>
              )}
            </div>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5">
              {liveRows.map((row) => (
                <div key={row.label} className="contents">
                  <dt className="text-[var(--ov-muted)]">{row.label}</dt>
                  <dd className="min-w-0 break-all text-end font-medium text-[var(--ov-fg)]">
                    {row.value}
                  </dd>
                </div>
              ))}
            </dl>
          </section>

          <section
            data-testid="doc-properties-baseline"
            className="flex flex-col gap-2 border-t border-[var(--ov-border-subtle)] pt-3"
          >
            <h3 className="text-[11px] font-semibold uppercase tracking-wide text-[var(--ov-muted)]">
              {t('properties.section_baseline')}
            </h3>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5">
              {baselineRows.map((row) => (
                <div key={row.label} className="contents">
                  <dt className="text-[var(--ov-muted)]">{row.label}</dt>
                  <dd className="min-w-0 break-all text-end font-medium text-[var(--ov-fg)]">
                    {row.value}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        </div>
      </div>
    </div>
  );
}
