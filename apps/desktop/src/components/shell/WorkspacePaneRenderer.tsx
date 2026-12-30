import { Suspense, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { deferPanel } from '../DeferredPanel';
import { ErrorBoundary, ViewCrashed } from '../ErrorBoundary';
import { SplitPaneContainer } from '../SplitPaneContainer';
import { WakeErrorPlaceholder } from '../ShellErrorBanner';
import { ImageCompareBar } from '../image/ImageCompareBar';
import type { CompareMode, CompareTarget } from '../explorer/compare';
import type { EditingSessionState } from '../../hooks/useEditorDraftLifecycle';
import type { EditorSessionSnapshot } from '../../generated/core';
import type { DirectoryTab, DocSource, LocateRequest } from '../../store/appStore';
import { duplicateInstanceIndex } from '../../store/appStore';
import type { ViewBinding } from '../../utils/viewIdentity';
import type { AppErrorPayload, DocOpenResponse } from '../../types/engine';
import { renderWorkspaceView } from '../../viewers/viewRegistry';

const ExplorerView = deferPanel(() =>
  import('../explorer/ExplorerView').then((m) => m.ExplorerView),
);

export interface WorkspacePaneRendererProps {
  trayHibernated: boolean;
  hasDirtyViews: boolean;
  hasActiveEditingSessions: boolean;
  tabs: DocOpenResponse[];
  activeTab: DocOpenResponse | null;
  secondaryTab: DocOpenResponse | null;
  activeDirectoryTab: DirectoryTab | null;
  secondaryDirectoryTab: DirectoryTab | null;
  explorerSplit: boolean;
  primaryPaneTitle: string;
  secondaryPaneTitle: string;
  splitRatio: number;
  focusedPane: 'primary' | 'secondary';
  locale: string;
  locateRequest: LocateRequest | null;
  hibernatedDocIds: number[];
  wakingDocIds: number[];
  wakeErrors: Record<number, AppErrorPayload>;
  viewBindings: Record<number, ViewBinding>;
  dirtyDocIds?: ReadonlySet<number>;
  editingSessions: Record<number, EditingSessionState>;
  editorJumpRequests: Record<number, { line: number; seq: number }>;
  viewerCallbacks: {
    onOpenUri: (uri: string, options?: { fragment?: string | null }) => void;
    onRevealUri: (uri: string) => void;
    onReplaceTabUri: (oldDocId: number, uri: string, fallbackUris?: string[]) => void;
    onReloadTab: (docId: number) => void;
    onCloseTab: (docId: number) => void;
    onOpenWithDefaultApp: (uri: string) => void;
  };
  onFocusPane: (pane: 'primary' | 'secondary') => void;
  onChangeSplitRatio: (ratio: number) => void;
  onSwapSplitPanes: () => void;
  onExitSplit: () => void;
  onNavigateDirectory: (viewId: string, uri: string) => void;
  onOpenDirectory: (uri: string) => void;
  onOpenDirectoryInBackground: (uri: string) => void;
  onOpenDocumentInBackground: (uri: string, source: DocSource) => void;
  onOpenInSplit: (uri: string) => void;
  onCompareSelected: (mode: CompareMode, targets: [CompareTarget, CompareTarget]) => void;
  onEditDocument: (uri: string, source?: DocSource) => Promise<boolean>;
  onOpenDocument: (
    uri: string,
    source?: DocSource,
    promotion?: { previewDocId: number; fingerprint: string },
  ) => Promise<boolean>;
  onWakeTab: (docId: number) => void;
  onRequestEdit: (tab: DocOpenResponse, ctx?: { line?: number; encoding?: string }) => void;
  onExitEditMode: (docId: number, saved: boolean, line?: number) => void;
  onReloadedEditSession: (docId: number, oldDraftId: string, fresh: EditorSessionSnapshot) => void;
  onSavedEditUri: (
    tab: DocOpenResponse,
    draftId: string,
    nextUri: string,
    nextTitle: string,
    sizeBytes: number,
  ) => void;
  onLocateInExplorer: (uri: string) => void;
  onOpenUriForEdit: (uri: string, line?: number, opts?: { forceReload?: boolean }) => void;
  onJumpToCanvasRef: (uri: string, anchorJson?: string | null, source?: { canonicalKey?: string | null; excerpt?: string }) => void;
  onOpenNotesCanvas: (pageId?: string, opts?: { forceNewTab?: boolean }) => void;
  onUpdateTab: (docId: number, updater: (tab: DocOpenResponse) => DocOpenResponse) => void;
  homeContent: ReactNode;
}

export function WorkspacePaneRenderer({
  trayHibernated,
  hasDirtyViews,
  hasActiveEditingSessions,
  tabs,
  activeTab,
  secondaryTab,
  activeDirectoryTab,
  secondaryDirectoryTab,
  explorerSplit,
  primaryPaneTitle,
  secondaryPaneTitle,
  splitRatio,
  focusedPane,
  locale,
  locateRequest,
  hibernatedDocIds,
  wakingDocIds,
  wakeErrors,
  viewBindings,
  dirtyDocIds,
  editingSessions,
  editorJumpRequests,
  viewerCallbacks,
  onFocusPane,
  onChangeSplitRatio,
  onSwapSplitPanes,
  onExitSplit,
  onNavigateDirectory,
  onOpenDirectory,
  onOpenDirectoryInBackground,
  onOpenDocumentInBackground,
  onOpenInSplit,
  onCompareSelected,
  onEditDocument,
  onOpenDocument,
  onWakeTab,
  onRequestEdit,
  onExitEditMode,
  onReloadedEditSession,
  onSavedEditUri,
  onLocateInExplorer,
  onOpenUriForEdit,
  onJumpToCanvasRef,
  onOpenNotesCanvas,
  onUpdateTab,
  homeContent,
}: WorkspacePaneRendererProps) {
  const { t } = useTranslation('common');

  const renderExplorerPane = (
    tab: DirectoryTab,
    pane: 'primary' | 'secondary' = 'primary',
  ) => (
    <ErrorBoundary
      resetKey={tab.viewId}
      fallback={(retry) => (
        <ViewCrashed
          title={pane === 'primary' ? primaryPaneTitle : secondaryPaneTitle}
          onRetry={retry}
        />
      )}
    >
      <ExplorerView
        key={tab.viewId}
        viewId={tab.viewId}
        uri={tab.uri}
        locale={locale}
        isFocusedPane={!explorerSplit || focusedPane === pane}
        onNavigate={onNavigateDirectory}
        lockedRootUri={tab.lockedRootUri ?? null}
        onOpenDirectory={onOpenDirectory}
        onOpenInSplit={onOpenInSplit}
        onOpenWithDefaultApp={viewerCallbacks.onOpenWithDefaultApp}
        onCompareSelected={onCompareSelected}
        locateKey={locateRequest?.viewId === tab.viewId ? locateRequest.key : null}
        locateSeq={locateRequest?.viewId === tab.viewId ? locateRequest.seq : 0}
        onOpenBackground={(uri, kind) => {
          if (kind === 'directory') onOpenDirectoryInBackground(uri);
          else onOpenDocumentInBackground(uri, { viewId: tab.viewId, uri: tab.uri });
        }}
        onEditDocument={onEditDocument}
        onOpenDocument={onOpenDocument}
      />
    </ErrorBoundary>
  );

  const renderTabViewer = (tabItem: DocOpenResponse, showUnavailableCard: boolean, autoFocus = true) => {
    if (hibernatedDocIds.includes(tabItem.doc_id)) {
      const id = tabItem.doc_id;
      const error = wakeErrors[id];
      if (error && !wakingDocIds.includes(id)) {
        return (
          <WakeErrorPlaceholder
            fileName={tabItem.metadata.title}
            error={error}
            onRetry={() => onWakeTab(id)}
            onReveal={() => viewerCallbacks.onRevealUri(tabItem.uri)}
            onOpenWithDefaultApp={() => viewerCallbacks.onOpenWithDefaultApp(tabItem.uri)}
            onRemove={() => viewerCallbacks.onCloseTab(id)}
          />
        );
      }
      return showUnavailableCard ? (
        <div className="p-4">{t('app.loading')}</div>
      ) : (
        <div className="flex min-w-0 flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
          {t('app.loading')}
        </div>
      );
    }

    const viewId = viewBindings[tabItem.doc_id]?.viewId ?? `doc-${tabItem.doc_id}`;
    const fallbackUnavailable = showUnavailableCard ? (
      <div className="flex min-w-0 flex-1 items-center justify-center p-6">
        <div
          data-testid="viewer-unavailable-card"
          className="min-w-0 max-w-full rounded-xl border border-[var(--ov-border)] bg-[var(--ov-surface)] p-6 text-center text-sm text-[var(--ov-muted)] wrap-anywhere"
        >
          {tabItem.metadata.title}
        </div>
      </div>
    ) : (
      <div className="flex min-w-0 flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
        {t('app.loading')}
      </div>
    );

    const editing = editingSessions[tabItem.doc_id] ?? null;
    const hasFile = tabItem.uri.startsWith('file:');
    return (
      <ErrorBoundary
        resetKey={`${tabItem.doc_id}:${editing?.draft_id ?? ''}`}
        fallback={(retry) => (
          <ViewCrashed
            title={tabItem.metadata.title}
            onRetry={retry}
            onOpenWithDefaultApp={
              hasFile ? () => viewerCallbacks.onOpenWithDefaultApp(tabItem.uri) : undefined
            }
            onClose={() => viewerCallbacks.onCloseTab(tabItem.doc_id)}
          />
        )}
      >
        {renderWorkspaceView(
          {
            tab: tabItem,
            viewId,
            autoFocus,
            editingSession: editing,
            editorJumpRequest: editorJumpRequests[tabItem.doc_id] ?? null,
            viewerCallbacks,
            onRequestEdit,
            onExitEditMode,
            onReloadedEditSession,
            onSavedEditUri,
            onLocateInExplorer,
            onOpenUriForEdit,
            onJumpToCanvasRef,
            onOpenNotesCanvas,
            onUpdateTab,
          },
          fallbackUnavailable,
        )}
      </ErrorBoundary>
    );
  };

  if (
    trayHibernated &&
    !hasDirtyViews &&
    !hasActiveEditingSessions &&
    !tabs.some((tb) => tb.doc_id <= 0)
  ) {
    return <div data-testid="tray-hibernated-placeholder" className="flex-1" />;
  }

  return (
    <div className={trayHibernated ? 'hidden' : 'flex min-h-0 flex-1 flex-col overflow-hidden'}>
      {explorerSplit ? (
        <SplitPaneContainer
          primaryTitle={primaryPaneTitle}
          secondaryTitle={secondaryPaneTitle}
          splitRatio={splitRatio}
          focusedPane={focusedPane}
          onFocusPane={onFocusPane}
          onChangeRatio={onChangeSplitRatio}
          onSwap={onSwapSplitPanes}
          onExit={onExitSplit}
          primaryContent={
            activeDirectoryTab
              ? renderExplorerPane(activeDirectoryTab, 'primary')
              : activeTab
                ? renderTabViewer(activeTab, false, focusedPane === 'primary')
                : null
          }
          secondaryContent={
            secondaryDirectoryTab
              ? renderExplorerPane(secondaryDirectoryTab, 'secondary')
              : secondaryTab
                ? renderTabViewer(secondaryTab, false, focusedPane === 'secondary')
                : null
          }
        />
      ) : activeDirectoryTab ? (
        renderExplorerPane(activeDirectoryTab, 'primary')
      ) : activeTab &&
        !secondaryTab &&
        hibernatedDocIds.includes(activeTab.doc_id) &&
        wakeErrors[activeTab.doc_id] &&
        !wakingDocIds.includes(activeTab.doc_id) ? (
        <WakeErrorPlaceholder
          fileName={activeTab.metadata.title}
          error={wakeErrors[activeTab.doc_id]}
          onRetry={() => onWakeTab(activeTab.doc_id)}
          onReveal={() => viewerCallbacks.onRevealUri(activeTab.uri)}
          onOpenWithDefaultApp={() => viewerCallbacks.onOpenWithDefaultApp(activeTab.uri)}
          onRemove={() => viewerCallbacks.onCloseTab(activeTab.doc_id)}
        />
      ) : activeTab && !secondaryTab && hibernatedDocIds.includes(activeTab.doc_id) ? (
        <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
          {t('app.loading')}
        </div>
      ) : activeTab ? (
        <Suspense
          fallback={
            <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
              {t('app.loading')}
            </div>
          }
        >
          {secondaryTab ? (
            (() => {
              const split = (
                <SplitPaneContainer
                  primaryTitle={activeTab.metadata.title}
                  secondaryTitle={secondaryTab.metadata.title}
                  primaryBadge={duplicateInstanceIndex(tabs, activeTab.doc_id)}
                  secondaryBadge={duplicateInstanceIndex(tabs, secondaryTab.doc_id)}
                  primaryDirty={Boolean(dirtyDocIds?.has(activeTab.doc_id))}
                  secondaryDirty={Boolean(dirtyDocIds?.has(secondaryTab.doc_id))}
                  splitRatio={splitRatio}
                  focusedPane={focusedPane}
                  onFocusPane={onFocusPane}
                  onChangeRatio={onChangeSplitRatio}
                  onSwap={onSwapSplitPanes}
                  onExit={onExitSplit}
                  primaryContent={renderTabViewer(activeTab, true, focusedPane === 'primary')}
                  secondaryContent={renderTabViewer(secondaryTab, true, focusedPane === 'secondary')}
                />
              );
              // IMG-03: compare/cull bar only under a two-image split.
              if (
                activeTab.viewer_kind === 'image' &&
                secondaryTab.viewer_kind === 'image'
              ) {
                return (
                  <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                    {split}
                    <ImageCompareBar
                      primaryTitle={activeTab.metadata.title}
                      secondaryTitle={secondaryTab.metadata.title}
                      primaryUri={activeTab.uri}
                      secondaryUri={secondaryTab.uri}
                    />
                  </div>
                );
              }
              return split;
            })()
          ) : (
            renderTabViewer(activeTab, true)
          )}
        </Suspense>
      ) : (
        homeContent
      )}
    </div>
  );
}
