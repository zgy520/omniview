import { useTranslation } from 'react-i18next';

/** Says that the file behind a card is gone, and lets the user point the card at another one. */
export function MissingSource({ testId, onRelink }: { testId: string; onRelink?: () => void }) {
  const { t } = useTranslation('common');
  return (
    <div
      data-testid={testId}
      className="flex min-w-0 shrink-0 flex-wrap items-center gap-x-2 gap-y-0.5 rounded bg-[var(--ov-log-error-bg)] px-1.5 py-0.5 text-[10px] text-[var(--ov-danger)]"
    >
      <span className="min-w-0 wrap-anywhere">{t('notes.docref_missing')}</span>
      {onRelink && (
        <button
          type="button"
          data-testid="canvas-relink-btn"
          onMouseDown={(ev) => ev.stopPropagation()}
          onDoubleClick={(ev) => ev.stopPropagation()}
          onClick={onRelink}
          className="shrink-0 rounded font-medium underline underline-offset-2 hover:opacity-80"
        >
          {t('notes.relink')}
        </button>
      )}
    </div>
  );
}
