import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import { initI18nWithManifest } from './i18n';
import { markBootStage } from './utils/perfTrace';
import './index.css';

async function start() {
  markBootStage('script_start');
  const isSnapshotOverlay =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('mode') === 'snapshot-overlay';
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
