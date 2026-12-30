import { fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorBoundary, ViewCrashed, WindowErrorBoundary } from '../components/ErrorBoundary';
import { initI18nWithManifest } from '../i18n';
import { systemClient } from '../services/systemClient';

let broken = true;
function Viewer({ name }: { name: string }) {
  if (broken && name === 'bad') throw new Error('render failed');
  return <div>{name} content</div>;
}

async function show(ui: React.ReactElement) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  const wrap = (node: React.ReactElement) => <I18nextProvider i18n={i18n}>{node}</I18nextProvider>;
  const view = render(wrap(ui));
  return { ...view, rerender: (node: React.ReactElement) => view.rerender(wrap(node)) };
}

describe('error boundaries', () => {
  beforeEach(() => {
    broken = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  const pane = (name: string, onClose = () => {}) => (
    <ErrorBoundary
      resetKey={name}
      fallback={(retry) => (
        <ViewCrashed
          title={'very-long-name-'.repeat(40)}
          onRetry={retry}
          onOpenWithDefaultApp={() => {}}
          onClose={onClose}
        />
      )}
    >
      <Viewer name={name} />
    </ErrorBoundary>
  );

  it('leaves the other pane alone and can retry or close the failed one', async () => {
    const onClose = vi.fn();
    await show(<div className="flex">{pane('bad', onClose)}{pane('good')}</div>);
    expect(screen.getByText('good content')).toBeInTheDocument();
    expect(screen.getByTestId('view-crashed')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('view-crashed-close'));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('view-crashed-retry'));
    expect(screen.getByTestId('view-crashed')).toBeInTheDocument();
    broken = false;
    fireEvent.click(screen.getByTestId('view-crashed-retry'));
    expect(screen.getByText('bad content')).toBeInTheDocument();
  });

  it('does not carry the failure over to the next document in the pane', async () => {
    const view = await show(pane('bad'));
    expect(screen.getByTestId('view-crashed')).toBeInTheDocument();
    view.rerender(pane('good'));
    expect(screen.getByText('good content')).toBeInTheDocument();
  });

  it('still lets the window close and the app quit after the whole shell failed', async () => {
    let close!: () => void;
    let quit!: () => void;
    vi.spyOn(systemClient, 'onCloseRequested').mockImplementation(async (fn) => { close = fn; return () => {}; });
    vi.spyOn(systemClient, 'onQuitRequested').mockImplementation(async (fn) => { quit = fn; return () => {}; });
    const windowClose = vi.spyOn(systemClient, 'windowClose').mockResolvedValue();
    const ready = vi.spyOn(systemClient, 'windowReportQuitReady').mockResolvedValue(true);
    await show(<WindowErrorBoundary><Viewer name="bad" /></WindowErrorBoundary>);
    expect(screen.getByTestId('window-crashed')).toBeInTheDocument();
    await vi.waitFor(() => expect(quit).toBeDefined());
    close();
    expect(windowClose).toHaveBeenCalledTimes(1);
    quit();
    expect(ready).toHaveBeenCalledWith(true);
  });
});
