import { useTranslation } from 'react-i18next';
import type { ThemeId, ThemePreference } from '../../store/appStore';
import type { DocOpenResponse } from '../../types/engine';
import { resolveViewCapabilities } from '../../viewers/viewRegistry';
import { NotesReferences } from './NotesReferences';

function formatHumanFileSize(bytes: number | null, locale: string): string {
  if (bytes === null) return '';
  if (bytes < 1024) {
    return `${new Intl.NumberFormat(locale).format(bytes)} B`;
  }
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let u = 0;
  while (val >= 1024 && u < units.length - 1) {
    val /= 1024;
    u += 1;
  }
  const fmt = new Intl.NumberFormat(locale, {
    maximumFractionDigits: val < 10 ? 1 : 0,
  }).format(val);
  return `${fmt} ${units[u]}`;
}

export interface ShellStatusBarProps {
  zenMode: boolean;
  activeTab: DocOpenResponse | null;
  referenceTab?: DocOpenResponse | null;
  hasActiveDirectory?: boolean;
  isEditingActive?: boolean;
  recentCount: number;
  locale: string;
  activeLocaleNativeName: string;
  themePreference: ThemePreference;
  theme: ThemeId;
  entitlementTier: string;
  setStatusSlotEl: (el: HTMLDivElement | null) => void;
  onOpenEntitlement: () => void;
  onExitZenMode: () => void;
  onOpenReference?: (pageId: string, blockId: string) => void;
}

export function ShellStatusBar({
  zenMode,
  activeTab,
  referenceTab,
  hasActiveDirectory = false,
  isEditingActive = false,
  recentCount,
  locale,
  activeLocaleNativeName,
  themePreference,
  theme,
  entitlementTier,
  setStatusSlotEl,
  onOpenEntitlement,
  onExitZenMode,
  onOpenReference,
}: ShellStatusBarProps) {
  const { t } = useTranslation('common');

  const isSyntheticOrEditView =
    isEditingActive ||
    (activeTab !== null &&
      resolveViewCapabilities(activeTab, { isEditing: isEditingActive }).ownsFullStatusSlot);
  const useFullSlot = isSyntheticOrEditView || (hasActiveDirectory && !activeTab);

  return (
    <>
      <footer
        data-testid="app-statusbar"
        aria-label={t('status.bar_label')}
        className={`ov-statusbar ${zenMode ? 'hidden' : ''}`}
      >
        <div className={`flex min-w-0 items-center gap-2 ${useFullSlot ? 'flex-1 flex-nowrap' : 'flex-wrap'}`}>
          {activeTab && !isSyntheticOrEditView ? (
            <>
              <span className="shrink-0 rounded bg-[var(--ov-accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--ov-fg)]">
                {(activeTab.metadata.mime_or_ext || activeTab.viewer_kind).toUpperCase()}
              </span>
              {activeTab.metadata.size_bytes !== null && (
                <span className="ov-num shrink-0">
                  {formatHumanFileSize(activeTab.metadata.size_bytes, locale)}
                </span>
              )}
              <span data-testid="status-open-ms" className="ov-num hidden shrink-0 sm:inline">
                {t('status.ms_unit', { ms: activeTab.open_ms })}
              </span>
              <div className="ov-divider ov-slot-divider shrink-0" />
              <div
                ref={setStatusSlotEl}
                data-testid="contextual-status-slot"
                className="flex min-w-0 flex-wrap items-center gap-2"
              />
            </>
          ) : useFullSlot ? (
            <div
              ref={setStatusSlotEl}
              data-testid="contextual-status-slot"
              className="flex min-w-0 flex-1 flex-nowrap items-center justify-between gap-2"
            />
          ) : (
            <>
              <span>{t('status.ready')}</span>
              <span className="ov-divider" />
              <span>{t('home.recent_count', { count: recentCount })}</span>
              <div
                ref={setStatusSlotEl}
                data-testid="contextual-status-slot"
                className="hidden"
              />
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {onOpenReference && (
            <NotesReferences tab={referenceTab !== undefined ? referenceTab : activeTab} onOpen={onOpenReference} />
          )}
          <span className="hidden md:inline">
            {themePreference === 'system'
              ? `${t('themes.system')} (${t(`themes.${theme}`)})`
              : t(`themes.${theme}`)}
          </span>
          <span className="ov-divider hidden md:inline" />
          <span className="hidden md:inline">{activeLocaleNativeName}</span>
          <span className="ov-divider hidden md:inline" />
          <button
            type="button"
            title={t('settings.title')}
            aria-label={`${t('status.tier_label', { tier: t(`entitlement.tiers.${entitlementTier}`) })} — ${t('settings.title')}`}
            onClick={onOpenEntitlement}
            className="rounded px-1.5 py-0.5 text-[11px] font-medium text-[var(--ov-fg)] transition-colors hover:bg-[var(--ov-accent-soft)]"
          >
            {t('status.tier_label', { tier: t(`entitlement.tiers.${entitlementTier}`) })}
          </button>
        </div>
      </footer>

      {zenMode && (
        <button
          type="button"
          data-testid="zen-exit-btn"
          onClick={onExitZenMode}
          className="fixed end-3 top-3 z-50 rounded-full border border-[var(--ov-border)] bg-[var(--ov-bg)]/90 px-3 py-1 text-[11px] font-medium text-[var(--ov-fg)] opacity-90 shadow-md backdrop-blur-xs transition-opacity hover:opacity-100 focus-visible:opacity-100"
        >
          {t('app_shell.zen_exit')}
        </button>
      )}
    </>
  );
}
