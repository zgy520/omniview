import { createRef } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';
import type { ExplorerSnapshotMeta } from '../generated/core';
import { applyLocaleToDocument, defaultManifest, initI18nWithManifest } from '../i18n';
import { ExplorerBanners } from '../components/explorer/ExplorerBanners';
import { ExplorerOverlays } from '../components/explorer/ExplorerOverlays';
import { ExplorerStatusBar } from '../components/explorer/ExplorerStatusBar';
import type { CollectionEntry } from '../components/explorer/collection';

async function renderWithI18n(ui: React.ReactElement, locale = 'en') {
  const instance = await initI18nWithManifest(undefined, undefined, locale);
  applyLocaleToDocument(defaultManifest, locale);
  return render(<I18nextProvider i18n={instance}>{ui}</I18nextProvider>);
}

const baseMeta: ExplorerSnapshotMeta = {
  snapshot_id: 1,
  uri: 'file:///D:/work',
  status: 'truncated',
  total_known: 2000,
  examined: 2500,
  skipped: 0,
  can_continue: true,
  bytes_estimate: 512 * 1024,
  view_total: 2000,
  sort_state: 'stable',
  sort_key: 'name',
  sort_desc: false,
};

describe('P2-89 Explorer deepening', () => {
  it('shows index memory estimate and truncated transparency banner with continue action', async () => {
    const onContinueScan = vi.fn();
    await renderWithI18n(
      <>
        <ExplorerBanners
          locale="en"
          searching={false}
          meta={baseMeta}
          activeTransfer={null}
          fileOpNotice={null}
          onDismissFileOpNotice={vi.fn()}
          navFailed={false}
          onDismissNavFailed={vi.fn()}
          systemActionFailed={false}
          onDismissSystemActionFailed={vi.fn()}
          pasteFailed={false}
          onDismissPasteFailed={vi.fn()}
          onContinueScan={onContinueScan}
          slowCheck={false}
          collectionFull={false}
          onDismissCollectionFull={vi.fn()}
          budgetNotice={false}
        />
        <ExplorerStatusBar
          locale="en"
          uri="file:///D:/work"
          searching={false}
          setSearchStatusTarget={vi.fn()}
          meta={baseMeta}
          viewTotal={2000}
          selectionSummary={{ count: 0, knownBytes: 0, missingCount: 0 }}
          autoRefresh={true}
          updatedAt={null}
          onToggleAutoRefresh={vi.fn()}
          collectionCount={0}
          collectionOpen={false}
          collectionTriggerRef={createRef<HTMLButtonElement>()}
          collectionPanelId="panel-1"
          onToggleCollection={vi.fn()}
        />
      </>,
    );

    expect(screen.getByTestId('explorer-truncated-banner')).toHaveTextContent('2,500');
    expect(screen.getByTestId('explorer-index-stats')).toHaveTextContent('512');
    expect(screen.getByTestId('explorer-truncated-badge')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('explorer-continue-scan-btn'));
    expect(onContinueScan).toHaveBeenCalledTimes(1);
  });

  it('supports batch send-to-canvas and cross-folder 2-item compare in Collection overlay', async () => {
    const entries: CollectionEntry[] = [
      { uri: 'file:///D:/a/left.md', name: 'left.md', dirUri: 'file:///D:/a', status: 'ok' },
      { uri: 'file:///D:/b/right.md', name: 'right.md', dirUri: 'file:///D:/b', status: 'ok' },
    ];
    const onSendCollectionToCanvas = vi.fn().mockResolvedValue(2);
    const onCompareCollection = vi.fn();
    const onCloseCollection = vi.fn();

    await renderWithI18n(
      <ExplorerOverlays
        locale="en"
        collectionOpen={true}
        collectionPanel={{
          panelId: 'coll-panel',
          panelRef: createRef<HTMLDivElement>(),
          triggerRef: createRef<HTMLButtonElement>(),
        } as never}
        collection={entries}
        onCloseCollection={onCloseCollection}
        onPreviewCollectionEntry={vi.fn()}
        onVerifyCollectionEntry={vi.fn()}
        onOpenCollectionEntry={vi.fn()}
        onSendCollectionToCanvas={onSendCollectionToCanvas}
        onCompareCollection={onCompareCollection}
        onCloseContextMenu={vi.fn()}
        contextMenu={null}
        onRunFolderAction={vi.fn()}
        selectedCount={0}
        surfaceRef={createRef<HTMLDivElement>()}
        onRunContextAction={vi.fn()}
        propertiesItem={null}
        onCloseProperties={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId('explorer-collection-to-canvas'));
    await waitFor(() => expect(onSendCollectionToCanvas).toHaveBeenCalledWith(entries));
    await waitFor(() => expect(screen.getByText('Sent 2 items to canvas')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('explorer-collection-compare'));
    expect(onCompareCollection).toHaveBeenCalledWith([entries[0], entries[1]]);
    expect(onCloseCollection).toHaveBeenCalledTimes(1);
  });
});
