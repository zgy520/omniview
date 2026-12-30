import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import { WindowErrorBoundary } from './components/ErrorBoundary';
import { defaultManifest, initI18nWithManifest } from './i18n';
import type { ThemeId, ThemePreference } from './store/appStore';
import { markBootStage } from './utils/perfTrace';
import './index.css';

interface InitialAppearanceWindow extends Window {
  __OV_INITIAL_LOCALE__?: unknown;
  __OV_INITIAL_THEME__?: unknown;
  __OV_INITIAL_THEME_PREF__?: unknown;
}

const VALID_THEME_IDS = new Set<ThemeId>(['light', 'paper', 'sepia', 'dark']);
const VALID_THEME_PREFS = new Set<ThemePreference>(['system', ...VALID_THEME_IDS]);

async function start() {
  markBootStage('script_start');
  const isSnapshotOverlay =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('mode') === 'snapshot-overlay';
  const themeWin = isSnapshotOverlay ? null : (window as InitialAppearanceWindow);
  const initialLocale = defaultManifest.locales.find(
    (entry) => entry.code === themeWin?.__OV_INITIAL_LOCALE__,
  )?.code;
  const initialTheme =
    typeof themeWin?.__OV_INITIAL_THEME__ === 'string' &&
    VALID_THEME_IDS.has(themeWin.__OV_INITIAL_THEME__ as ThemeId)
      ? (themeWin.__OV_INITIAL_THEME__ as ThemeId)
      : null;
  const initialThemePref =
    typeof themeWin?.__OV_INITIAL_THEME_PREF__ === 'string' &&
    VALID_THEME_PREFS.has(themeWin.__OV_INITIAL_THEME_PREF__ as ThemePreference)
      ? (themeWin.__OV_INITIAL_THEME_PREF__ as ThemePreference)
      : null;
  if (initialTheme && typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-theme', initialTheme);
  }
  if (isSnapshotOverlay && typeof document !== 'undefined') {
    document.documentElement.style.backgroundColor = 'transparent';
    document.body.style.backgroundColor = 'transparent';
    const rootEl = document.getElementById('root');
    if (rootEl) rootEl.style.backgroundColor = 'transparent';
  }
  // Load the selected shell and its locale in parallel, without loading
  // viewer chunks or the screenshot overlay on a normal viewer launch.
  const [i18n, RootComponent, store] = await Promise.all([
    initI18nWithManifest(defaultManifest, undefined, initialLocale).then((instance) => {
      markBootStage('i18n_ready');
      return instance;
    }),
    (isSnapshotOverlay
      ? import('./components/snapshot/SnapshotOverlayApp').then((m) => m.SnapshotOverlayApp)
      : import('./App').then((m) => m.App)
    ).then((component) => {
      markBootStage('app_module_ready');
      return component;
    }),
    isSnapshotOverlay ? null : import('./store/appStore'),
  ]);
  if (store) {
    const state = store.useAppStore.getState();
    state.setLocale(i18n.language);
    if (initialThemePref) state.setThemePreference(initialThemePref);
  }
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <I18nextProvider i18n={i18n}>
        <WindowErrorBoundary>
          <RootComponent initialLocale={initialLocale} initialThemePref={initialThemePref} />
        </WindowErrorBoundary>
      </I18nextProvider>
    </StrictMode>,
  );
  markBootStage('first_render');
}

void start();
