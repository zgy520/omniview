import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import { initI18nWithManifest } from './i18n';
import { markBootStage } from './utils/perfTrace';
import './index.css';

async function start() {
  markBootStage('script_start');
  const i18n = await initI18nWithManifest();
  markBootStage('i18n_ready');
  const isSnapshotOverlay =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('mode') === 'snapshot-overlay';
  if (isSnapshotOverlay && typeof document !== 'undefined') {
    document.documentElement.style.backgroundColor = 'transparent';
    document.body.style.backgroundColor = 'transparent';
    const rootEl = document.getElementById('root');
    if (rootEl) rootEl.style.backgroundColor = 'transparent';
  }
  const RootComponent = isSnapshotOverlay
    ? (await import('./components/snapshot/SnapshotOverlayApp')).SnapshotOverlayApp
    : (await import('./App')).App;
  markBootStage('app_module_ready');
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
