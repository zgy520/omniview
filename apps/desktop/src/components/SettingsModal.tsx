import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { defaultManifest } from '../i18n';
import type { DefaultViewportFitMode, ThemePreference, TocSide } from '../store/appStore';
import type { EntitlementStatus, GlobalHotkeyStatus } from '../types/engine';
import { appErrorI18nKey, normalizeAppError, sanitizeErrorParamsForDisplay } from '../utils/appError';
import { useModalFocusTrap } from '../utils/focusTrap';
import {
  DEFAULT_SNAPSHOT_SHORTCUT,
  DISMISS_PRIORITY,
  registerDismissible,
} from '../utils/shortcut';
import { THEME_SWATCHES } from '../utils/themeSwatches';
import type { ShortcutOverrides } from '../utils/customShortcuts';
import { ShortcutBindingsSection } from './ShortcutBindingsSection';
import { SettingsCategories, type SettingsPage } from './SettingsCategories';
import { AboutSection, type AboutUpdateProps } from './AboutSection';
import { engineClient } from '../services/engineClient';
import { usePhase2Prefs } from '../services/phase2Prefs';

// F1 and Alt+A are deliberately not offered: they collide with help and
// menu mnemonics in other apps. A previously saved one still appears as the
// current value (see below) until the user picks something else.
const HOTKEY_PRESETS = [
  DEFAULT_SNAPSHOT_SHORTCUT,
  'Ctrl+Shift+A',
  'Ctrl+Alt+A',
  'off',
] as const;
const DEFAULT_FIT_OPTIONS: readonly DefaultViewportFitMode[] = [
  'auto',
  'fit_width',
  'fit_page',
  'actual_size',
];

interface SettingsModalProps {
  open: boolean;
  initialPage?: 'appearance' | 'subscription' | 'about';
  onClose: () => void;
  entitlement: EntitlementStatus;
  adPrivacyConsent: boolean;
  onToggleAdPrivacy: (granted: boolean) => Promise<void>;
  onApplyToken: (tokenJson: string) => Promise<void>;
  onClearToken: () => Promise<void>;
  snapshotHotkey?: GlobalHotkeyStatus | null;
  onChangeSnapshotHotkey?: (shortcut: string) => Promise<void>;
  closeToTray?: boolean;
  onToggleCloseToTray?: (enabled: boolean) => Promise<void>;
  recordRecentFiles?: boolean;
  onToggleRecordRecentFiles?: (enabled: boolean) => Promise<void>;
  restoreSession?: boolean;
  onToggleRestoreSession?: (enabled: boolean) => Promise<void>;
  onClearRecentFiles?: () => Promise<void>;
  defaultFitMode?: DefaultViewportFitMode;
  tocSide?: TocSide;
  onChangeTocSide?: (side: TocSide) => Promise<void>;
  onChangeDefaultFitMode?: (mode: DefaultViewportFitMode) => Promise<void>;
  themePreference?: ThemePreference;
  onChangeTheme?: (pref: ThemePreference) => void;
  locale?: string;
  onChangeLocale?: (code: string) => Promise<void>;
  shortcutOverrides?: ShortcutOverrides;
  onChangeShortcutOverrides?: (next: ShortcutOverrides) => void;
  allowOfflineToken?: boolean;
  updateProps?: AboutUpdateProps;
}

export function SettingsModal({
  open,
  initialPage = 'appearance',
  onClose,
  entitlement,
  adPrivacyConsent,
  onToggleAdPrivacy,
  onApplyToken,
  onClearToken,
  snapshotHotkey,
  onChangeSnapshotHotkey,
  closeToTray = true,
  onToggleCloseToTray,
  recordRecentFiles = true,
  onToggleRecordRecentFiles,
  restoreSession = true,
  onToggleRestoreSession,
  onClearRecentFiles,
  defaultFitMode = 'auto',
  tocSide = 'left',
  onChangeTocSide,
  onChangeDefaultFitMode,
  themePreference = 'system',
  onChangeTheme,
  locale,
  onChangeLocale,
  shortcutOverrides,
  onChangeShortcutOverrides,
  allowOfflineToken = false,
  updateProps,
}: SettingsModalProps) {
  const { t } = useTranslation('common');
  const [tokenText, setTokenText] = useState('');
  const [busy, setBusy] = useState(false);
  const [hotkeyBusy, setHotkeyBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  useModalFocusTrap(open, dialogRef, closeBtnRef);
  const { editorPrefs, notesPrefs, updateEditorPrefs, updateNotesPrefs } = usePhase2Prefs();

  /** Runs a settings change; a failure is shown (sanitized) and returns false
   *  so callers can roll optimistic values back. */
  async function runSetting(action: () => Promise<void>): Promise<boolean> {
    setErrorMessage(null);
    try {
      await action();
      return true;
    } catch (err) {
      const normalized = normalizeAppError(err);
      setErrorMessage(
        t(appErrorI18nKey(normalized), sanitizeErrorParamsForDisplay(normalized.params)),
      );
      return false;
    }
  }

  useEffect(() => {
    if (!open) return;
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      onClose();
      return true;
    });
  }, [open, onClose]);

  const [explorerPreviewEnabled, setExplorerPreviewEnabled] = useState(false);
  // QA-05: Explorer space preview is a Windows shell hook; elsewhere the
  // toggle would silently do nothing, so disable it with an explicit note.
  const isWindowsPlatform =
    typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent);

  useEffect(() => {
    if (!open) return undefined;
    let active = true;
    void engineClient
      .prefsGet('explorer_space_preview_enabled')
      .then((val) => {
        if (active && typeof val === 'boolean') {
          setExplorerPreviewEnabled(val);
        }
      })
      .catch((err) => {
        if (!active) return;
        const normalized = normalizeAppError(err);
        setErrorMessage(
          t(appErrorI18nKey(normalized), sanitizeErrorParamsForDisplay(normalized.params)),
        );
      });
    return () => {
      active = false;
    };
  }, [open, t]);

  if (!open) return null;

  async function handleApply() {
    if (!tokenText.trim()) return;
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await onApplyToken(tokenText);
      setStatusMessage(t('entitlement.token_applied'));
      setTokenText('');
    } catch (err) {
      const normalized = normalizeAppError(err, 'ENTITLEMENT_REQUIRED');
      setErrorMessage(
        t(appErrorI18nKey(normalized), sanitizeErrorParamsForDisplay(normalized.params)),
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleClear() {
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await onClearToken();
    } catch (err) {
      const normalized = normalizeAppError(err, 'ENTITLEMENT_REQUIRED');
      setErrorMessage(
        t(appErrorI18nKey(normalized), sanitizeErrorParamsForDisplay(normalized.params)),
      );
    } finally {
      setBusy(false);
    }
  }

  function appearanceSettings() {
    return (
      <>
        {(onChangeTheme || onChangeLocale) && (
          <div
            data-testid="settings-appearance-section"
            className="flex flex-col gap-3 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] p-3 text-xs"
          >
            <div className="font-semibold text-[var(--ov-fg)]">
              {t('settings.appearance_title')}
            </div>
            {onChangeTheme && (
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="font-medium text-[var(--ov-muted)]">
                    {t('app_shell.settings_theme')}
                  </span>
                  <button
                    type="button"
                    data-testid="settings-theme-system"
                    aria-pressed={themePreference === 'system'}
                    onClick={() => onChangeTheme('system')}
                    className={`rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                      themePreference === 'system'
                        ? 'border-[var(--ov-fg)] bg-[var(--ov-accent-soft)] font-medium text-[var(--ov-fg)]'
                        : 'border-[var(--ov-border)] text-[var(--ov-muted)] hover:bg-[var(--ov-popover-hover)] hover:text-[var(--ov-fg)]'
                    }`}
                  >
                    {t('themes.system')}
                  </button>
                </div>
                <div className="grid grid-cols-4 gap-1.5">
                  {THEME_SWATCHES.map((sw) => (
                    <button
                      key={sw.id}
                      type="button"
                      data-testid={`settings-theme-${sw.id}`}
                      aria-pressed={themePreference === sw.id}
                      onClick={() => onChangeTheme(sw.id)}
                      className={`flex flex-col items-center gap-1 rounded-lg border p-1.5 transition-colors ${
                        themePreference === sw.id
                          ? 'border-[var(--ov-fg)] bg-[var(--ov-accent-soft)] font-medium text-[var(--ov-fg)]'
                          : 'border-[var(--ov-border)] text-[var(--ov-fg)] hover:bg-[var(--ov-popover-hover)]'
                      }`}
                    >
                      <span
                        style={{ backgroundColor: sw.bg, color: sw.fg }}
                        className="flex h-5 w-7 items-center justify-center rounded border border-[var(--ov-border)] text-[10px] font-semibold"
                      >
                        A
                      </span>
                      <span className="truncate text-[11px]">{t(`themes.${sw.id}`)}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
            {onChangeLocale && (
              <label className="flex items-center justify-between gap-2 pt-0.5">
                <span className="font-medium text-[var(--ov-muted)]">
                  {t('app_shell.settings_language')}
                </span>
                <select
                  data-testid="settings-language-select"
                  aria-label={t('app_shell.settings_language')}
                  value={locale ?? defaultManifest.default_locale}
                  onChange={(e) => void runSetting(() => onChangeLocale(e.target.value))}
                  className="rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-1 text-xs text-[var(--ov-fg)] outline-none focus:border-[var(--ov-accent)]"
                >
                  {defaultManifest.locales.map((loc) => (
                    <option key={loc.code} value={loc.code}>
                      {loc.native_name}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        )}

        {onChangeDefaultFitMode && (
          <div
            data-testid="default-fit-section"
            className="flex flex-col gap-2 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] p-3"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-semibold text-[var(--ov-fg)]">
                {t('viewport_fit.default_pref_title')}
              </div>
              <select
                data-testid="default-fit-select"
                aria-label={t('viewport_fit.default_pref_title')}
                value={defaultFitMode}
                onChange={(e) =>
                  void runSetting(() =>
                    onChangeDefaultFitMode(e.target.value as DefaultViewportFitMode),
                  )
                }
                className="rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-1 text-[11px] text-[var(--ov-fg)] outline-none focus:border-[var(--ov-accent)]"
              >
                {DEFAULT_FIT_OPTIONS.map((opt) => (
                  <option key={opt} value={opt}>
                    {t(`viewport_fit.default_${opt}`)}
                  </option>
                ))}
              </select>
            </div>
            <p className="text-xs text-[var(--ov-muted)]">
              {t('viewport_fit.default_pref_desc')}
            </p>
            {onChangeTocSide && (
              <label className="flex items-center justify-between gap-2 text-xs">
                {t('text_viewer.md_toc_side')}
                <select
                  value={tocSide}
                  onChange={(e) =>
                    void runSetting(() =>
                      onChangeTocSide(e.target.value === 'right' ? 'right' : 'left'),
                    )
                  }
                  className="rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-1"
                >
                  <option value="left">{t('text_viewer.md_side_left')}</option>
                  <option value="right">{t('text_viewer.md_side_right')}</option>
                </select>
              </label>
            )}
          </div>
        )}
      </>
    );
  }

  function desktopSettings() {
    return (
      <>
        {onToggleCloseToTray && (
          <div
            data-testid="close-to-tray-section"
            className="flex flex-col gap-2 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] p-3"
          >
            <label className="flex items-start gap-2 text-xs font-semibold text-[var(--ov-fg)]">
              <input
                type="checkbox"
                data-testid="close-to-tray-toggle"
                checked={closeToTray}
                onChange={(e) => void runSetting(() => onToggleCloseToTray(e.target.checked))}
                className="mt-0.5 shrink-0"
              />
              <span className="min-w-0">{t('tray.close_to_tray_title')}</span>
            </label>
            <p className="text-xs text-[var(--ov-muted)]">{t('tray.close_to_tray_desc')}</p>
          </div>
        )}

        <div
          data-testid="explorer-preview-section"
          className="flex flex-col gap-2 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] p-3"
        >
          <label className="flex items-start gap-2 text-xs font-semibold text-[var(--ov-fg)]">
            <input
              type="checkbox"
              data-testid="explorer-preview-toggle"
              checked={explorerPreviewEnabled}
              disabled={!isWindowsPlatform}
              onChange={(e) => {
                const prev = explorerPreviewEnabled;
                const next = e.target.checked;
                setExplorerPreviewEnabled(next);
                void runSetting(() =>
                  engineClient.prefsSet('explorer_space_preview_enabled', next),
                ).then((ok) => {
                  if (!ok) setExplorerPreviewEnabled(prev);
                });
              }}
              className="mt-0.5 shrink-0"
            />
            <span className="min-w-0">{t('settings.explorer_preview_title')}</span>
          </label>
          <p className="text-xs text-[var(--ov-muted)]">{t('settings.explorer_preview_desc')}</p>
          {!isWindowsPlatform && (
            <p className="text-xs text-[var(--ov-muted)]">
              {t('settings.explorer_preview_windows_only')}
            </p>
          )}
        </div>
      </>
    );
  }

  function shortcutSettings() {
    return (
      <>
        {snapshotHotkey && onChangeSnapshotHotkey && (
          <div
            data-testid="snapshot-hotkey-section"
            className="flex flex-col gap-2 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] p-3"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-semibold text-[var(--ov-fg)]">
                {t('snapshot.global_hotkey_title')}
              </div>
              <select
                data-testid="snapshot-hotkey-select"
                aria-label={t('snapshot.global_hotkey_title')}
                disabled={hotkeyBusy}
                value={
                  snapshotHotkey.enabled
                    ? snapshotHotkey.shortcut || DEFAULT_SNAPSHOT_SHORTCUT
                    : 'off'
                }
                onChange={(e) => {
                  const next = e.target.value;
                  setHotkeyBusy(true);
                  void runSetting(() => onChangeSnapshotHotkey(next)).finally(() =>
                    setHotkeyBusy(false),
                  );
                }}
                className="rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-1 font-mono text-[11px] text-[var(--ov-fg)] outline-none focus:border-[var(--ov-accent)]"
              >
                {snapshotHotkey.enabled &&
                  snapshotHotkey.shortcut &&
                  !(HOTKEY_PRESETS as readonly string[]).includes(snapshotHotkey.shortcut) && (
                    <option value={snapshotHotkey.shortcut}>{snapshotHotkey.shortcut}</option>
                  )}
                {HOTKEY_PRESETS.map((preset) => (
                  <option key={preset} value={preset}>
                    {preset === 'off' ? t('snapshot.global_hotkey_disabled') : preset}
                  </option>
                ))}
              </select>
            </div>
            <p className="text-xs text-[var(--ov-muted)]">{t('snapshot.global_hotkey_desc')}</p>
            <div data-testid="snapshot-hotkey-status" className="flex items-center justify-between gap-2 text-[11px]">
              {!snapshotHotkey.enabled ? (
                <>
                  <span className="min-w-0 text-[var(--ov-muted)]">
                    {t('snapshot.global_hotkey_status_off')}
                  </span>
                  <button
                    type="button"
                    data-testid="snapshot-hotkey-enable-btn"
                    disabled={hotkeyBusy}
                    onClick={() => {
                      setHotkeyBusy(true);
                      void runSetting(() => onChangeSnapshotHotkey(DEFAULT_SNAPSHOT_SHORTCUT)).finally(
                        () => setHotkeyBusy(false),
                      );
                    }}
                    className="shrink-0 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--ov-fg)] hover:bg-[var(--ov-popover-hover)] disabled:opacity-50"
                  >
                    {t('snapshot.global_hotkey_enable_cta', {
                      shortcut: DEFAULT_SNAPSHOT_SHORTCUT,
                    })}
                  </button>
                </>
              ) : snapshotHotkey.conflict ? (
                <span className="text-[var(--ov-danger)]">
                  {t('snapshot.global_hotkey_status_conflict', {
                    shortcut: snapshotHotkey.shortcut,
                  })}
                </span>
              ) : snapshotHotkey.supported === false ? (
                <span className="text-[var(--ov-muted)]">
                  {t('snapshot.global_hotkey_status_unsupported')}
                </span>
              ) : snapshotHotkey.registered ? (
                <span className="text-[var(--ov-syn-string)]">
                  {t('snapshot.global_hotkey_status_active', {
                    shortcut: snapshotHotkey.shortcut,
                  })}
                </span>
              ) : (
                <span className="text-[var(--ov-muted)]">
                  {t('snapshot.global_hotkey_status_local', {
                    shortcut: snapshotHotkey.shortcut,
                  })}
                </span>
              )}
            </div>
          </div>
        )}

        {shortcutOverrides && onChangeShortcutOverrides && (
          <ShortcutBindingsSection
            overrides={shortcutOverrides}
            onChangeOverrides={onChangeShortcutOverrides}
          />
        )}
      </>
    );
  }

  function privacySettings() {
    return (
      <>
        {(onToggleRecordRecentFiles || onToggleRestoreSession || onClearRecentFiles) && (
          <div
            data-testid="history-privacy-section"
            className="flex flex-col gap-2 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] p-3"
          >
            <div className="text-xs font-semibold text-[var(--ov-fg)]">
              {t('settings.history_privacy_title')}
            </div>
            {onToggleRecordRecentFiles && (
              <label className="flex items-start gap-2 text-xs text-[var(--ov-fg)]">
                <input
                  type="checkbox"
                  data-testid="record-recent-toggle"
                  checked={recordRecentFiles}
                  onChange={(e) => void runSetting(() => onToggleRecordRecentFiles(e.target.checked))}
                  className="mt-0.5 shrink-0"
                />
                <span className="min-w-0">{t('settings.record_recent_toggle')}</span>
              </label>
            )}
            {onToggleRestoreSession && (
              <label className="flex items-start gap-2 text-xs text-[var(--ov-fg)]">
                <input
                  type="checkbox"
                  data-testid="restore-session-toggle"
                  checked={restoreSession}
                  onChange={(e) => void runSetting(() => onToggleRestoreSession(e.target.checked))}
                  className="mt-0.5 shrink-0"
                />
                <span className="min-w-0">{t('settings.restore_session_toggle')}</span>
              </label>
            )}
            {onClearRecentFiles && (
              <div className="pt-1">
                <button
                  type="button"
                  data-testid="settings-clear-recent-btn"
                  onClick={() => void runSetting(onClearRecentFiles)}
                  className="rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2.5 py-1 text-xs text-[var(--ov-fg)] hover:bg-[var(--ov-popover-hover)]"
                >
                  {t('home.recent_clear_all')}
                </button>
              </div>
            )}
          </div>
        )}

        <div className="flex flex-col gap-2 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] p-3">
          <div className="text-xs font-semibold text-[var(--ov-fg)]">
            {t('entitlement.privacy_title')}
          </div>
          <p className="text-xs text-[var(--ov-muted)]">{t('entitlement.privacy_desc')}</p>
          <label className="mt-1 flex items-center gap-2 text-xs text-[var(--ov-fg)]">
            <input
              type="checkbox"
              checked={adPrivacyConsent}
              onChange={(e) => void runSetting(() => onToggleAdPrivacy(e.target.checked))}
            />
            <span>{t('entitlement.privacy_toggle')}</span>
          </label>
        </div>
      </>
    );
  }

  function subscriptionSettings() {
    return (
      <>
        {statusMessage && <div role="status" className="text-xs text-[var(--ov-syn-string)]">{statusMessage}</div>}
        <div className="rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] p-3 text-sm">
          <div className="font-medium text-[var(--ov-fg)]">
            {t('entitlement.current_tier', { tier: t(`entitlement.tiers.${entitlement.tier}`) })}
          </div>
          {entitlement.offline_grace_active && (
            <div className="mt-1 text-xs text-[var(--ov-log-warn)]">{t('entitlement.grace_active')}</div>
          )}
        </div>

        {(allowOfflineToken || entitlement.tier !== 'free') && (
          <div className="flex flex-col gap-2">
            {allowOfflineToken && (
              <>
                <label className="text-xs font-medium text-[var(--ov-fg)]">
                  {t('entitlement.token_label')}
                </label>
                <textarea
                  rows={3}
                  value={tokenText}
                  onChange={(e) => setTokenText(e.target.value)}
                  placeholder={t('entitlement.token_placeholder')}
                  className="w-full rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] p-2 font-mono text-xs text-[var(--ov-fg)] outline-none focus:border-[var(--ov-accent)]"
                />
              </>
            )}
            <div className="flex flex-wrap items-center gap-2">
              {allowOfflineToken && (
                <button
                  type="button"
                  disabled={busy || !tokenText.trim()}
                  onClick={() => void handleApply()}
                  className="rounded-md bg-[var(--ov-fg)] px-3 py-1.5 text-xs font-medium text-[var(--ov-bg)] transition-opacity hover:opacity-85 disabled:opacity-40"
                >
                  {t('entitlement.apply_token')}
                </button>
              )}
              {entitlement.tier !== 'free' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleClear()}
                  className="rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-fg)]"
                >
                  {t('entitlement.clear_token')}
                </button>
              )}
            </div>
          </div>
        )}
      </>
    );
  }

  function editorCanvasSettings() {
    return (
      <>
        <div
          data-testid="settings-editor-section"
          className="flex flex-col gap-3 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] p-3 text-xs"
        >
          <div className="font-semibold text-[var(--ov-fg)]">
            {t('settings.editor_section_title')}
          </div>
          <label className="flex items-center justify-between gap-3">
            <span className="min-w-0 text-[var(--ov-fg)]">
              {t('settings.editor_autosave_default')}
            </span>
            <input
              type="checkbox"
              data-testid="settings-editor-autosave-toggle"
              checked={editorPrefs.autoSave}
              onChange={(e) => void runSetting(() => updateEditorPrefs({ autoSave: e.target.checked }).then(() => undefined))}
            />
          </label>
          <label className="flex items-center justify-between gap-3">
            <span className="min-w-0 text-[var(--ov-fg)]">
              {t('settings.editor_wrap_default')}
            </span>
            <input
              type="checkbox"
              data-testid="settings-editor-wrap-toggle"
              checked={editorPrefs.wordWrap}
              onChange={(e) => void runSetting(() => updateEditorPrefs({ wordWrap: e.target.checked }).then(() => undefined))}
            />
          </label>
          <label className="flex items-center justify-between gap-3">
            <span className="min-w-0 text-[var(--ov-fg)]">
              {t('settings.editor_font_size_default')}
            </span>
            <input
              type="number"
              min={10}
              max={28}
              data-testid="settings-editor-fontsize-input"
              value={editorPrefs.fontSize}
              onChange={(e) => {
                const val = Number.parseInt(e.target.value, 10);
                if (!Number.isFinite(val)) return;
                void runSetting(() => updateEditorPrefs({ fontSize: val }).then(() => undefined));
              }}
              className="w-20 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-1 text-end text-xs text-[var(--ov-fg)] outline-none focus:border-[var(--ov-accent)]"
            />
          </label>
          <label className="flex items-center justify-between gap-3">
            <span className="min-w-0 text-[var(--ov-fg)]">
              {t('settings.editor_indent_kind_default')}
            </span>
            <select
              data-testid="settings-editor-indent-kind"
              value={editorPrefs.indentKind}
              onChange={(e) => {
                const indentKind = e.target.value === 'tabs' ? 'tabs' : 'spaces';
                void runSetting(() => updateEditorPrefs({ indentKind }).then(() => undefined));
              }}
              className="rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-1 text-xs text-[var(--ov-fg)] outline-none focus:border-[var(--ov-accent)]"
            >
              <option value="spaces">{t('editor.indent_spaces')}</option>
              <option value="tabs">{t('editor.indent_tabs')}</option>
            </select>
          </label>
          <label className="flex items-center justify-between gap-3">
            <span className="min-w-0 text-[var(--ov-fg)]">
              {t('settings.editor_tab_size_default')}
            </span>
            <select
              data-testid="settings-editor-tab-size"
              value={editorPrefs.tabSize}
              onChange={(e) => {
                const tabSize = Number.parseInt(e.target.value, 10) === 4 ? 4 : 2;
                void runSetting(() => updateEditorPrefs({ tabSize }).then(() => undefined));
              }}
              className="rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-1 text-xs text-[var(--ov-fg)] outline-none focus:border-[var(--ov-accent)]"
            >
              <option value={2}>2</option>
              <option value={4}>4</option>
            </select>
          </label>
          <label className="flex items-center justify-between gap-3">
            <span className="min-w-0 text-[var(--ov-fg)]">
              {t('settings.editor_trim_ws_on_save')}
            </span>
            <input
              type="checkbox"
              data-testid="settings-editor-trim-ws-toggle"
              checked={editorPrefs.trimTrailingWhitespaceOnSave}
              onChange={(e) =>
                void runSetting(() =>
                  updateEditorPrefs({ trimTrailingWhitespaceOnSave: e.target.checked }).then(() => undefined),
                )
              }
            />
          </label>
          <label className="flex items-center justify-between gap-3">
            <span className="min-w-0 text-[var(--ov-fg)]">
              {t('settings.editor_ensure_final_newline')}
            </span>
            <input
              type="checkbox"
              data-testid="settings-editor-final-newline-toggle"
              checked={editorPrefs.ensureFinalNewline}
              onChange={(e) =>
                void runSetting(() =>
                  updateEditorPrefs({ ensureFinalNewline: e.target.checked }).then(() => undefined),
                )
              }
            />
          </label>
          <label className="flex items-center justify-between gap-3">
            <span className="min-w-0 text-[var(--ov-fg)]">
              {t('settings.editor_default_open_edit')}
            </span>
            <input
              type="checkbox"
              data-testid="settings-editor-default-edit-toggle"
              checked={editorPrefs.defaultOpenInEditMode}
              onChange={(e) =>
                void runSetting(() =>
                  updateEditorPrefs({ defaultOpenInEditMode: e.target.checked }).then(() => undefined),
                )
              }
            />
          </label>
          <label className="flex items-center justify-between gap-3">
            <span className="min-w-0 text-[var(--ov-fg)]">
              {t('settings.editor_preserve_drafts_on_exit')}
            </span>
            <input
              type="checkbox"
              data-testid="settings-editor-preserve-drafts-toggle"
              checked={editorPrefs.preserveDraftsOnExit}
              onChange={(e) =>
                void runSetting(() =>
                  updateEditorPrefs({ preserveDraftsOnExit: e.target.checked }).then(() => undefined),
                )
              }
            />
          </label>
          <label className="flex items-center justify-between gap-3">
            <span className="min-w-0 text-[var(--ov-fg)]">
              {t('settings.editor_live_format_default')}
            </span>
            <input
              type="checkbox"
              data-testid="settings-editor-live-format-toggle"
              checked={editorPrefs.liveFormat}
              onChange={(e) =>
                void runSetting(() =>
                  updateEditorPrefs({ liveFormat: e.target.checked }).then(() => undefined),
                )
              }
            />
          </label>
        </div>

        <div
          data-testid="settings-notes-section"
          className="flex flex-col gap-3 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] p-3 text-xs"
        >
          <div className="font-semibold text-[var(--ov-fg)]">
            {t('settings.notes_section_title')}
          </div>
          <label className="flex items-center justify-between gap-3">
            <span className="min-w-0 text-[var(--ov-fg)]">
              {t('settings.notes_large_media_mb')}
            </span>
            <select
              data-testid="settings-notes-threshold-select"
              value={notesPrefs.largeMediaThresholdMb}
              onChange={(e) => {
                const val = Number.parseInt(e.target.value, 10);
                if (!Number.isFinite(val)) return;
                void runSetting(() =>
                  updateNotesPrefs({ largeMediaThresholdMb: val }).then(() => undefined),
                );
              }}
              className="rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-1 text-xs text-[var(--ov-fg)] outline-none focus:border-[var(--ov-accent)]"
            >
              {[5, 10, 25, 50, 100].map((mb) => (
                <option key={mb} value={mb}>
                  {`${mb} MiB`}
                </option>
              ))}
            </select>
          </label>
        </div>
      </>
    );
  }

  const pages: SettingsPage[] = [
    {
      id: 'appearance',
      available: Boolean(onChangeTheme || onChangeLocale || onChangeDefaultFitMode),
      render: appearanceSettings,
    },
    { id: 'editor_canvas', render: editorCanvasSettings },
    { id: 'desktop', render: desktopSettings },
    {
      id: 'shortcuts',
      available: Boolean((snapshotHotkey && onChangeSnapshotHotkey) || (shortcutOverrides && onChangeShortcutOverrides)),
      render: shortcutSettings,
    },
    { id: 'privacy', render: privacySettings },
    { id: 'subscription', render: subscriptionSettings },
    { id: 'about', render: () => <AboutSection tier={entitlement.tier} update={updateProps} /> },
  ];

  return (
    <div
      data-testid="settings-modal-backdrop"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-xs"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-modal-title"
        tabIndex={-1}
        data-testid="settings-modal"
        onClick={(e) => e.stopPropagation()}
        className="ov-popover flex h-[34rem] max-h-full min-w-0 w-full max-w-3xl flex-col overflow-hidden rounded-xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--ov-border)] px-4 py-3">
          <h2
            id="settings-modal-title"
            className="text-base font-semibold text-[var(--ov-fg)]"
          >
            {t('settings.title')}
          </h2>
          <button
            ref={closeBtnRef}
            type="button"
            onClick={onClose}
            className="rounded border border-[var(--ov-border)] px-2.5 py-1 text-xs hover:bg-[var(--ov-popover-hover)]"
          >
            {t('entitlement.close')}
          </button>
        </div>

        {errorMessage && (
          <div role="alert" data-testid="settings-error" className="max-h-24 overflow-y-auto px-4 py-2 text-xs text-[var(--ov-danger)] wrap-anywhere">
            {errorMessage}
          </div>
        )}

        <SettingsCategories initialPage={initialPage} pages={pages} />
      </div>
    </div>
  );
}
