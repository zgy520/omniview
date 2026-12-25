import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  pickedUris,
  useImageCompareStore,
  type ComparePaneInfo,
  type ComparePaneRole,
} from '../../store/imageCompareStore';
import { useAppStore } from '../../store/appStore';
import { formatResourceUriLocation } from '../../utils/resourceUri';
import { IconChevronLeft, IconChevronRight } from '../Icons';

interface ImageCompareBarProps {
  primaryTitle: string;
  secondaryTitle: string;
  primaryUri: string;
  secondaryUri: string;
}

interface ExifField {
  key: string;
  label: string;
  value: string | null;
}

function exifFields(
  pane: ComparePaneInfo | undefined,
  t: (key: string) => string,
): ExifField[] {
  return [
    {
      key: 'dimensions',
      label: t('image_viewer.meta_dimensions'),
      value:
        pane?.width != null && pane?.height != null
          ? `${pane.width} × ${pane.height}`
          : null,
    },
    { key: 'focal', label: t('image_viewer.compare_focal'), value: pane?.focalLength ?? null },
    {
      key: 'aperture',
      label: t('image_viewer.compare_aperture'),
      value: pane?.fNumber ?? null,
    },
    {
      key: 'shutter',
      label: t('image_viewer.compare_shutter'),
      value: pane?.exposureTime ?? null,
    },
    { key: 'iso', label: t('image_viewer.compare_iso'), value: pane?.iso ?? null },
    { key: 'color', label: t('image_viewer.meta_color'), value: pane?.colorGamut ?? null },
  ];
}

/**
 * IMG-03 compare/cull bar, shown only under a split view of two images.
 * Sync/zoom-mode/lock/step/copy controls plus a side-by-side EXIF summary
 * with differing fields highlighted. Marks are in-memory only; copying the
 * picked file names is the sole outward action (no disk writes).
 */
export function ImageCompareBar({
  primaryTitle,
  secondaryTitle,
  primaryUri,
  secondaryUri,
}: ImageCompareBarProps) {
  const { t } = useTranslation('common');
  const zenMode = useAppStore((s) => s.zenMode);
  const focusedPane = useAppStore((s) => s.focusedPane);
  const enabled = useImageCompareStore((s) => s.enabled);
  const zoomMode = useImageCompareStore((s) => s.zoomMode);
  const cursor = useImageCompareStore((s) => s.cursor);
  const cullMarks = useImageCompareStore((s) => s.cullMarks);
  const lockedPane = useImageCompareStore((s) => s.lockedPane);
  const panes = useImageCompareStore((s) => s.panes);
  const setEnabled = useImageCompareStore((s) => s.setEnabled);
  const setZoomMode = useImageCompareStore((s) => s.setZoomMode);
  const toggleCullMark = useImageCompareStore((s) => s.toggleCullMark);
  const setLockedPane = useImageCompareStore((s) => s.setLockedPane);
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    },
    [],
  );

  if (zenMode) return null;

  const picked = pickedUris(cullMarks);
  const compareRole: ComparePaneRole | null =
    lockedPane === 'primary' ? 'secondary' : lockedPane === 'secondary' ? 'primary' : null;
  const comparePane = compareRole ? panes[compareRole] : undefined;
  const canStep = Boolean(comparePane?.hasSiblings);

  const handleCopyPicked = () => {
    if (picked.length === 0) return;
    const names = picked.map((uri) => formatResourceUriLocation(uri).fileName);
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    void navigator.clipboard
      .writeText(names.join('\n'))
      .then(() => {
        setCopied(true);
        if (copiedTimerRef.current !== null) {
          window.clearTimeout(copiedTimerRef.current);
        }
        copiedTimerRef.current = window.setTimeout(() => setCopied(false), 1600);
      })
      .catch(() => {});
  };

  const roles: {
    role: ComparePaneRole;
    title: string;
    uri: string;
    pane: ComparePaneInfo | undefined;
    fields: ExifField[];
  }[] = [
    {
      role: 'primary',
      title: panes.primary?.title ?? primaryTitle,
      uri: panes.primary?.uri ?? primaryUri,
      pane: panes.primary,
      fields: exifFields(panes.primary, t),
    },
    {
      role: 'secondary',
      title: panes.secondary?.title ?? secondaryTitle,
      uri: panes.secondary?.uri ?? secondaryUri,
      pane: panes.secondary,
      fields: exifFields(panes.secondary, t),
    },
  ];

  return (
    <section
      data-testid="image-compare-bar"
      aria-label={t('image_viewer.compare_title')}
      className="flex min-w-0 shrink-0 flex-col gap-1 border-t border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-2.5 py-1.5 text-[11px] text-[var(--ov-fg)]"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="shrink-0 font-medium">{t('image_viewer.compare_title')}</span>
        <button
          type="button"
          data-testid="image-compare-sync-toggle"
          aria-pressed={enabled}
          onClick={() => setEnabled(!enabled)}
          className={`ov-btn-ghost shrink-0 px-2 ${enabled ? 'ov-btn-ghost-active' : ''}`}
        >
          {t('image_viewer.compare_sync')}
        </button>
        <div className="flex shrink-0 items-center gap-0.5" role="group" aria-label={t('image_viewer.compare_title')}>
          <button
            type="button"
            data-testid="image-compare-zoom-fit"
            aria-pressed={zoomMode === 'fit'}
            onClick={() => setZoomMode('fit')}
            className={`ov-btn-ghost px-2 ${zoomMode === 'fit' ? 'ov-btn-ghost-active' : ''}`}
          >
            {t('image_viewer.fit_window')}
          </button>
          <button
            type="button"
            data-testid="image-compare-zoom-actual"
            aria-pressed={zoomMode === 'actual'}
            onClick={() => setZoomMode('actual')}
            className={`ov-btn-ghost px-2 ${zoomMode === 'actual' ? 'ov-btn-ghost-active' : ''}`}
          >
            {t('image_viewer.actual_size')}
          </button>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            data-testid="image-compare-step-prev"
            aria-label={t('image_viewer.compare_step_prev')}
            title={t('image_viewer.compare_step_prev')}
            disabled={!canStep}
            onClick={() => comparePane?.onStep(-1)}
            className="ov-btn-ghost px-1.5 disabled:opacity-35"
          >
            <IconChevronLeft size={12} />
          </button>
          <button
            type="button"
            data-testid="image-compare-step-next"
            aria-label={t('image_viewer.compare_step_next')}
            title={t('image_viewer.compare_step_next')}
            disabled={!canStep}
            onClick={() => comparePane?.onStep(1)}
            className="ov-btn-ghost px-1.5 disabled:opacity-35"
          >
            <IconChevronRight size={12} />
          </button>
        </div>
        <button
          type="button"
          data-testid="image-compare-copy-picked"
          disabled={picked.length === 0}
          onClick={handleCopyPicked}
          className="ov-btn-ghost shrink-0 px-2 disabled:opacity-35"
        >
          {copied
            ? t('image_viewer.compare_copied')
            : t('image_viewer.compare_copy_picked', { count: picked.length })}
        </button>
        <span
          data-testid="image-compare-cursor"
          aria-live="polite"
          className="ov-num ms-auto shrink-0 font-mono text-[var(--ov-muted)]"
        >
          {cursor
            ? t('image_viewer.compare_cursor', { x: cursor.x, y: cursor.y })
            : t('image_viewer.meta_none')}
        </span>
      </div>

      <div className="grid min-w-0 grid-cols-1 gap-x-4 gap-y-1 md:grid-cols-2">
        {roles.map(({ role, title, uri, fields }, roleIndex) => {
          const mark = cullMarks[uri];
          const isLocked = lockedPane === role;
          const otherFields = roles[1 - roleIndex].fields;
          return (
            <div
              key={role}
              data-testid={`image-compare-pane-${role}`}
              className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1"
            >
              <span className="min-w-0 max-w-full flex-1 truncate font-medium" title={title}>
                {title}
              </span>
              {mark && (
                <span
                  data-testid={`image-compare-mark-${role}`}
                  className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
                    mark === 'pick'
                      ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-accent)]'
                      : 'bg-black/10 text-[var(--ov-muted)] dark:bg-white/10'
                  }`}
                >
                  {t(
                    mark === 'pick'
                      ? 'image_viewer.compare_pick'
                      : 'image_viewer.compare_reject',
                  )}
                </span>
              )}
              <button
                type="button"
                data-testid={`image-compare-pick-${role}`}
                aria-pressed={mark === 'pick'}
                aria-label={`${t('image_viewer.compare_pick')} ${title}`}
                onClick={() => toggleCullMark(uri, 'pick')}
                className={`ov-btn-ghost shrink-0 px-1.5 ${mark === 'pick' ? 'ov-btn-ghost-active' : ''}`}
              >
                {t('image_viewer.compare_pick')}
                {focusedPane === role && <kbd className="ov-kbd ms-1">Y</kbd>}
              </button>
              <button
                type="button"
                data-testid={`image-compare-reject-${role}`}
                aria-pressed={mark === 'reject'}
                aria-label={`${t('image_viewer.compare_reject')} ${title}`}
                onClick={() => toggleCullMark(uri, 'reject')}
                className={`ov-btn-ghost shrink-0 px-1.5 ${mark === 'reject' ? 'ov-btn-ghost-active' : ''}`}
              >
                {t('image_viewer.compare_reject')}
                {focusedPane === role && <kbd className="ov-kbd ms-1">N</kbd>}
              </button>
              <button
                type="button"
                data-testid={`image-compare-lock-${role}`}
                aria-pressed={isLocked}
                aria-label={`${t('image_viewer.compare_lock_base')} ${title}`}
                onClick={() => setLockedPane(isLocked ? null : role)}
                className={`ov-btn-ghost min-w-0 max-w-full px-1.5 ${isLocked ? 'ov-btn-ghost-active' : ''}`}
              >
                <span className="min-w-0 truncate">
                  {t(
                    isLocked
                      ? 'image_viewer.compare_locked_base'
                      : 'image_viewer.compare_lock_base',
                  )}
                </span>
              </button>
              <div className="flex min-w-0 basis-full flex-wrap items-center gap-1">
                {fields.map((field, fieldIndex) => {
                  const differs = field.value !== otherFields[fieldIndex].value;
                  return (
                    <span
                      key={field.key}
                      data-testid={`image-compare-field-${role}-${field.key}`}
                      data-diff={differs ? 'true' : 'false'}
                      title={differs ? t('image_viewer.compare_differs') : undefined}
                      className={`inline-flex min-w-0 max-w-full items-center gap-1 rounded px-1 py-0.5 ${
                        differs
                          ? 'bg-[var(--ov-accent-soft)] font-semibold text-[var(--ov-accent)]'
                          : 'text-[var(--ov-muted)]'
                      }`}
                    >
                      <span className="shrink-0">{field.label}</span>
                      <span className="ov-num min-w-0 truncate font-mono">
                        {field.value ?? t('image_viewer.meta_none')}
                      </span>
                    </span>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
