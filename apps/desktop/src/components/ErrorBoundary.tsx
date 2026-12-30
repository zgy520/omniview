import { Component, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

interface ErrorBoundaryProps {
  /** What is being shown. A different value gives the new content a fresh start. */
  resetKey?: string;
  fallback: (retry: () => void) => ReactNode;
  onError?: () => void;
  children: ReactNode;
}

interface ErrorBoundaryState {
  failed: boolean;
  resetKey?: string;
}

/** Keeps a failure inside `children`: React otherwise unmounts the whole window. */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { failed: false, resetKey: this.props.resetKey };

  static getDerivedStateFromError(): Partial<ErrorBoundaryState> {
    return { failed: true };
  }

  static getDerivedStateFromProps(
    props: ErrorBoundaryProps,
    state: ErrorBoundaryState,
  ): Partial<ErrorBoundaryState> | null {
    return props.resetKey === state.resetKey ? null : { failed: false, resetKey: props.resetKey };
  }

  componentDidCatch(): void {
    this.props.onError?.();
  }

  render(): ReactNode {
    return this.state.failed
      ? this.props.fallback(() => this.setState({ failed: false }))
      : this.props.children;
  }
}

const BUTTON =
  'rounded-md border border-[var(--ov-border)] px-3 py-1.5 text-xs text-[var(--ov-fg)] hover:bg-[var(--ov-surface-hover)]';

interface ViewCrashedProps {
  title: string;
  onRetry: () => void;
  onOpenWithDefaultApp?: () => void;
  onClose?: () => void;
}

/** Shown in the pane of a view that failed to render. */
export function ViewCrashed({ title, onRetry, onOpenWithDefaultApp, onClose }: ViewCrashedProps) {
  const { t } = useTranslation('common');
  return (
    <div className="flex min-w-0 flex-1 items-center justify-center p-6">
      <div
        data-testid="view-crashed"
        role="alert"
        className="flex min-w-0 max-w-full flex-col items-center gap-3 rounded-xl border border-[var(--ov-border)] bg-[var(--ov-surface)] p-6 text-center text-sm"
      >
        <div className="min-w-0 font-medium text-[var(--ov-fg)] wrap-anywhere">{title}</div>
        <div className="min-w-0 text-xs text-[var(--ov-muted)] wrap-anywhere">
          {t('app_shell.view_crashed')}
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <button type="button" data-testid="view-crashed-retry" onClick={onRetry} className={BUTTON}>
            {t('app_shell.reload_file')}
          </button>
          {onOpenWithDefaultApp && (
            <button type="button" onClick={onOpenWithDefaultApp} className={BUTTON}>
              {t('app_shell.open_with_default_app')}
            </button>
          )}
          {onClose && (
            <button type="button" data-testid="view-crashed-close" onClick={onClose} className={BUTTON}>
              {t('toolbar.close_tab')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// The shell waits for the page to answer its close and quit requests. With the app gone,
// something still has to. Loaded only then, so a normal start does not pay for it.
async function answerCloseRequests(): Promise<void> {
  const { systemClient } = await import('../services/systemClient');
  await systemClient.onCloseRequested(() => void systemClient.windowClose());
  await systemClient.onQuitRequested(() => {
    void systemClient.windowReportQuitReady(true).then((coordinated) => {
      if (!coordinated) void systemClient.windowClose();
    });
  });
}

function WindowCrashed() {
  const { t } = useTranslation('common');
  return (
    <div className="flex h-screen min-w-0 items-center justify-center bg-[var(--ov-bg)] p-6">
      <div
        data-testid="window-crashed"
        role="alert"
        className="flex min-w-0 max-w-md flex-col items-center gap-3 text-center text-sm text-[var(--ov-fg)] wrap-anywhere"
      >
        {t('app_shell.window_crashed')}
        <button
          type="button"
          onClick={() =>
            void import('../services/systemClient').then((m) => m.systemClient.windowClose())
          }
          className={BUTTON}
        >
          {t('app_shell.window_crashed_close')}
        </button>
      </div>
    </div>
  );
}

/** Last resort around the whole window. */
export function WindowErrorBoundary({ children }: { children: ReactNode }) {
  return (
    <ErrorBoundary
      fallback={() => <WindowCrashed />}
      onError={() => void answerCloseRequests().catch(() => {})}
    >
      {children}
    </ErrorBoundary>
  );
}
