import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import { initI18nWithManifest } from './i18n';
import { markBootStage } from './utils/perfTrace';
import './index.css';

type InitialThemeId = 'light' | 'paper' | 'sepia' | 'dark';
type InitialThemePreference = 'system' | InitialThemeId;

interface InitialThemeWindow extends Window {
  __OV_INITIAL_THEME__?: unknown;
  __OV_INITIAL_THEME_PREF__?: unknown;
}

const VALID_THEME_IDS = new Set<InitialThemeId>(['light', 'paper', 'sepia', 'dark']);
const VALID_THEME_PREFS = new Set<InitialThemePreference>([
  'system',
  'light',
  'paper',
  'sepia',
  'dark',
]);

async function start() {
  markBootStage('script_start');
  const isSnapshotOverlay =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('mode') === 'snapshot-overlay';
  const themeWin = typeof window !== 'undefined' ? (window as InitialThemeWindow) : null;
  const initialTheme =
    !isSnapshotOverlay &&
    typeof themeWin?.__OV_INITIAL_THEME__ === 'string' &&
    VALID_THEME_IDS.has(themeWin.__OV_INITIAL_THEME__ as InitialThemeId)
      ? (themeWin.__OV_INITIAL_THEME__ as InitialThemeId)
      : null;
  const initialThemePref =
    !isSnapshotOverlay &&
    typeof themeWin?.__OV_INITIAL_THEME_PREF__ === 'string' &&
    VALID_THEME_PREFS.has(themeWin.__OV_INITIAL_THEME_PREF__ as InitialThemePreference)
      ? (themeWin.__OV_INITIAL_THEME_PREF__ as InitialThemePreference)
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
  const [i18n, RootComponent] = await Promise.all([
    initI18nWithManifest().then((instance) => {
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
  ]);
  if (initialThemePref) {
    const { useAppStore } = await import('./store/appStore');
    useAppStore.getState().setThemePreference(initialThemePref);
  }
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <I18nextProvider i18n={i18n}>
        <RootComponent />
      </I18nextProvider>
    </StrictMode>,
  );
  markBootStage('first_render');
}

void start();
