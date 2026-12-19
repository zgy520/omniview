import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResourceStatus } from '../generated/core';
import { ExternalChangeBanner } from '../components/ExternalChangeBanner';
import {
  classifyExternalChange,
  useExternalChangeMonitor,
  type ExternalChangeNotice,
} from '../hooks/useExternalChangeMonitor';
import { docClient } from '../services/docClient';
import {
  ASSET_ERROR_REASON_HEADER,
  notifyBlockedSourceFromResponse,
  getExternalChangeOwners,
  notifySourceChangedBlocked,
  publishResourceStatus,
  subscribeResourceStatus,
  registerExternalChangeOwner,
  resetExternalChangeRegistryForTests,
  subscribeSourceChangedBlocked,
} from '../services/externalChangeRegistry';
import type { DocOpenResponse } from '../types/core';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

import { invoke } from '@tauri-apps/api/core';

function makeTab(docId: number, uri = `file:///C:/docs/file-${docId}.txt`): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `fid-${docId}`,
    uri,
    viewer_kind: 'text',
    capabilities: {
      read: true,
      search: true,
      outline: false,
      text_extract: true,
      edit: false,
      export: false,
    },
    metadata: {
      title: `file-${docId}.txt`,
      mime_or_ext: 'txt',
      size_bytes: 1024,
    },
    fast_fingerprint: 'a'.repeat(64),
    canonical_key: null,
    identity_verified: false,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 4,
  };
}

function makeStatus(overrides: Partial<ResourceStatus> = {}): ResourceStatus {
  return {
    doc_id: 1,
    content_generation: 1,
    availability: 'available',
    read_access: 'available',
    size_bytes: 1024,
    modified_at: 1_700_000_000_000,
    created_at: 1_699_000_000_000,
    capabilities: {
      live_stat: true,
      immutable_snapshot: false,
      bounded_sampling: true,
      object_identity: true,
      source_revision: false,
    },
    change: 'no_change_observed',
    continuity_verified: false,
    ...overrides,
  };
}

function MonitorHarness({
  activeDocId,
  tabs,
  visibleTabs,
  trayHibernated = false,
  hibernatedDocIds = [],
  onReloadTab,
}: {
  activeDocId: number | null;
  tabs: DocOpenResponse[];
  visibleTabs?: DocOpenResponse[];
  trayHibernated?: boolean;
  hibernatedDocIds?: number[];
  onReloadTab: (docId: number) => Promise<boolean>;
}) {
  const activeTab = tabs.find((tb) => tb.doc_id === activeDocId) ?? null;
  const { activeNotice, notices, isActiveReloading, ignoreNotice, reloadFromNotice } =
    useExternalChangeMonitor({
      activeDocId,
      activeTab,
      visibleTabs,
      tabs,
      trayHibernated,
      hibernatedDocIds,
      onReloadTab,
    });
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {(visibleTabs ?? [activeTab].filter(Boolean)).map((tab) =>
        tab && notices[tab.doc_id] ? (
          <ExternalChangeBanner
            key={tab.doc_id}
            notice={notices[tab.doc_id]}
            reloading={isActiveReloading}
            onReload={(docId) => void reloadFromNotice(docId)}
            onIgnore={ignoreNotice}
          />
        ) : null,
      )}
      <div data-testid="notice-state">{activeNotice ? activeNotice.kind : 'none'}</div>
      <div data-testid="all-notices">
        {Object.values(notices).map((n) => `${n.docId}:${n.kind}`).join(',')}
      </div>
    </div>
  );
}

describe('externalChangeMonitor (FILE-02)', () => {
  beforeEach(() => {
    resetExternalChangeRegistryForTests();
    vi.clearAllMocks();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
  });

  afterEach(() => {
    resetExternalChangeRegistryForTests();
    vi.restoreAllMocks();
  });

  it('classifies availability, replacement, modification, ownership, and read-blocked states', () => {
    expect(classifyExternalChange(makeStatus({ availability: 'missing' }), false, 'tail')).toBe(
      'missing',
    );
    expect(
      classifyExternalChange(
        makeStatus({ availability: 'available', read_access: 'access_denied' }),
        false,
        'markdown_refresh',
      ),
    ).toBe('access_denied');
    expect(
      classifyExternalChange(
        makeStatus({ availability: 'temporarily_unavailable' }),
        false,
        'tail',
      ),
    ).toBe('temporarily_unavailable');
    // Rotation/replacement adopted by Tail/Markdown must not double-take.
    expect(
      classifyExternalChange(makeStatus({ change: 'replaced' }), false, 'markdown_refresh'),
    ).toBeNull();
    expect(classifyExternalChange(makeStatus({ change: 'replaced' }), false, null)).toBe(
      'replaced',
    );
    expect(classifyExternalChange(makeStatus({ change: 'indeterminate' }), false, null)).toBe(
      'indeterminate',
    );
    expect(
      classifyExternalChange(
        makeStatus({ availability: 'unknown', change: 'indeterminate' }),
        false,
        null,
      ),
    ).toBe('indeterminate');
    expect(
      classifyExternalChange(makeStatus({ read_access: 'missing' }), false, null),
    ).toBe('missing');
    expect(
      classifyExternalChange(
        makeStatus({ change: 'no_change_observed' }),
        true,
        null,
        'sharing_violation',
      ),
    ).toBeNull();
    expect(
      classifyExternalChange(
        makeStatus({
          availability: 'unsupported',
          change: 'indeterminate',
          capabilities: {
            live_stat: false,
            immutable_snapshot: false,
            bounded_sampling: false,
            object_identity: false,
            source_revision: false,
          },
        }),
        false,
        null,
      ),
    ).toBeNull();

    expect(classifyExternalChange(makeStatus({ change: 'no_change_observed' }), true, null)).toBeNull();
    expect(classifyExternalChange(makeStatus({ change: 'no_change_observed' }), true, null, 'source_changed')).toBe('blocked');

    // Ordinary modification defers to active Tail or Markdown refresh to prevent double-handling.
    expect(classifyExternalChange(makeStatus({ change: 'modified' }), false, 'tail')).toBeNull();
    expect(
      classifyExternalChange(makeStatus({ change: 'modified' }), false, 'markdown_refresh'),
    ).toBeNull();
    // Without an active owner (e.g. plain text, Office, PDF, EPUB, gzip snapshot), surface alert.
    expect(classifyExternalChange(makeStatus({ change: 'modified' }), false, null)).toBe(
      'modified',
    );
    // Blocked read always surfaces even if owner is active or probe could not prove a diff.
    expect(classifyExternalChange(makeStatus({ change: 'modified' }), true, 'tail')).toBe(
      'modified',
    );
    expect(
      classifyExternalChange(makeStatus({ change: 'indeterminate' }), true, 'markdown_refresh'),
    ).toBe('blocked');
    expect(
      classifyExternalChange(makeStatus({ change: 'metadata_changed' }), false, null),
    ).toBeNull();
    expect(
      classifyExternalChange(makeStatus({ change: 'no_change_observed' }), false, null),
    ).toBeNull();
  });

  it('coalesces overlapping triggers and keeps baseline intact on ignore and failed reload', async () => {
    const tab1 = makeTab(1, 'file:///C:/logs/sample.log');
    let currentStatus = makeStatus({ doc_id: 1, change: 'modified', size_bytes: 2048 });
    let resolveProbe: ((value: ResourceStatus) => void) | null = null;
    const probeSpy = vi
      .spyOn(docClient, 'docGetResourceStatus')
      .mockImplementation(
        () =>
          new Promise<ResourceStatus>((resolve) => {
            resolveProbe = resolve;
          }),
      );
    const onReloadTab = vi.fn<() => Promise<boolean>>().mockResolvedValue(false);

    render(<MonitorHarness activeDocId={1} tabs={[tab1]} onReloadTab={onReloadTab} />);

    const observe = vi.fn();
    const unsubscribe = subscribeResourceStatus(observe);
    // Initial tab check + rapid focus + visibilitychange must coalesce to one in-flight request.
    fireEvent.focus(window);
    fireEvent(document, new Event('visibilitychange'));
    expect(probeSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveProbe?.(currentStatus);
    });

    await waitFor(() => {
      expect(screen.getByTestId('external-change-banner')).toHaveAttribute(
        'data-change-kind',
        'modified',
      );
    });

    expect(observe).toHaveBeenCalledExactlyOnceWith(currentStatus, 'monitor');
    unsubscribe();

    // Reload failure keeps the banner visible and marks reload failed.
    fireEvent.click(screen.getByTestId('external-change-reload-btn'));
    await waitFor(() => {
      expect(onReloadTab).toHaveBeenCalledWith(1);
      expect(screen.getByTestId('external-change-reload-failed')).toBeInTheDocument();
    });
    expect(screen.getByTestId('external-change-banner')).toBeInTheDocument();

    // Ignore suppresses the exact same signature without calling reload again.
    fireEvent.click(screen.getByTestId('external-change-ignore-btn'));
    expect(screen.queryByTestId('external-change-banner')).not.toBeInTheDocument();

    probeSpy.mockImplementation(async () => currentStatus);
    await act(async () => {
      fireEvent.focus(window);
    });
    expect(screen.queryByTestId('external-change-banner')).not.toBeInTheDocument();

    // A newer external modification (different size) re-alerts because baseline was never changed.
    currentStatus = makeStatus({ doc_id: 1, change: 'modified', size_bytes: 4096 });
    await act(async () => {
      fireEvent.focus(window);
    });
    await waitFor(() => {
      expect(screen.getByTestId('external-change-banner')).toHaveAttribute(
        'data-change-kind',
        'modified',
      );
    });
  });

  it('cancels stale in-flight probe on tab switch and drops late response', async () => {
    const tab1 = makeTab(1);
    const tab2 = makeTab(2);
    const pendingByDoc = new Map<number, (status: ResourceStatus) => void>();

    vi.spyOn(docClient, 'docGetResourceStatus').mockImplementation(
      (docId) =>
        new Promise<ResourceStatus>((resolve) => {
          pendingByDoc.set(docId, resolve);
        }),
    );
    const cancelSpy = vi.spyOn(docClient, 'requestCancel').mockResolvedValue(undefined);
    const onReloadTab = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);

    const { rerender } = render(
      <MonitorHarness activeDocId={1} tabs={[tab1, tab2]} onReloadTab={onReloadTab} />,
    );
    rerender(<MonitorHarness activeDocId={2} tabs={[tab1, tab2]} onReloadTab={onReloadTab} />);

    expect(cancelSpy).toHaveBeenCalledTimes(1);

    // Late response for tab 1 arrives while tab 2 is active — must be discarded.
    await act(async () => {
      pendingByDoc.get(1)?.(makeStatus({ doc_id: 1, change: 'replaced' }));
      pendingByDoc.get(2)?.(makeStatus({ doc_id: 2, change: 'no_change_observed' }));
    });
    expect(screen.getByTestId('notice-state')).toHaveTextContent('none');
  });

  it.each(['no_change_observed', 'indeterminate'] as const)(
    'defers Markdown edits and handles background source_changed with %s after reload',
    async (afterReload) => {
      const tab1 = makeTab(1, 'file:///C:/notes/readme.md');
      const tab2 = makeTab(2, 'file:///C:/notes/archive.log.gz');
      const unregisterMd = registerExternalChangeOwner(1, 'markdown_refresh');

      let resolveRecheck!: (value: ResourceStatus) => void;
      const recheck = new Promise<ResourceStatus>((resolve) => { resolveRecheck = resolve; });
      let reloading = false;
      const probe = vi.spyOn(docClient, 'docGetResourceStatus').mockImplementation(async (docId) => {
        if (docId === 1) return makeStatus({ doc_id: 1, change: 'modified' });
        if (reloading) return recheck;
        return makeStatus({ doc_id: 2, change: 'indeterminate' });
      });
      const onReloadTab = vi.fn(async () => {
        reloading = true;
        return true;
      });

      const { rerender } = render(
        <MonitorHarness activeDocId={1} tabs={[tab1, tab2]} onReloadTab={onReloadTab} />,
      );

      await waitFor(() => {
        expect(docClient.docGetResourceStatus).toHaveBeenCalledTimes(1);
      });
      // Deferred to markdown_refresh — no duplicate banner.
      expect(screen.queryByTestId('external-change-banner')).not.toBeInTheDocument();

      // Background tab 2 hits `source_changed`; switching to it surfaces `blocked` notice.
      act(() => {
        notifySourceChangedBlocked(2);
      });
      rerender(<MonitorHarness activeDocId={2} tabs={[tab1, tab2]} onReloadTab={onReloadTab} />);
      await waitFor(() => {
        expect(screen.getByTestId('external-change-banner')).toHaveAttribute(
          'data-change-kind',
          'blocked',
        );
      });

      // Observe the cleared banner while the post-reload probe is still pending.
      fireEvent.click(screen.getByTestId('external-change-reload-btn'));
      await waitFor(() => {
        expect(onReloadTab).toHaveBeenCalledWith(2);
        expect(probe).toHaveBeenCalledTimes(3);
        expect(screen.queryByTestId('external-change-banner')).not.toBeInTheDocument();
      });
      await act(async () => {
        resolveRecheck(makeStatus({ doc_id: 2, change: afterReload, content_generation: 2 }));
      });
      if (afterReload === 'indeterminate') {
        expect(screen.getByTestId('external-change-banner')).toHaveAttribute(
          'data-change-kind', 'indeterminate',
        );
      } else {
        expect(screen.queryByTestId('external-change-banner')).not.toBeInTheDocument();
      }

      unregisterMd();
    },
  );

  it('emits source_changed signal from docClient.docInvoke and rethrows original error', async () => {
    const appError = {
      code: 'INTERNAL_ERROR',
      recoverable: true,
      params: { reason: 'source_changed' },
    };
    vi.mocked(invoke).mockRejectedValueOnce(appError);

    const tab1 = makeTab(7);
    vi.spyOn(docClient, 'docGetResourceStatus').mockResolvedValue(
      makeStatus({ doc_id: 7, change: 'indeterminate' }),
    );
    const { unmount } = render(
      <MonitorHarness
        activeDocId={7}
        tabs={[tab1]}
        onReloadTab={vi.fn(async () => true)}
      />,
    );

    await expect(docClient.docInvoke(7, 'text_read_range', {})).rejects.toBe(appError);
    await waitFor(() => {
      expect(screen.getByTestId('external-change-banner')).toHaveAttribute(
        'data-change-kind',
        'blocked',
      );
    });
    unmount();
  });

  it('emits blocked-source signal for missing, sharing, and access errors', async () => {
    const blocked: number[] = [];
    const unsubscribe = subscribeSourceChangedBlocked((docId) => blocked.push(docId));
    for (const [index, reason] of ['missing', 'sharing_violation', 'access_denied'].entries()) {
      const appError = {
        code: 'INTERNAL_ERROR',
        recoverable: true,
        params: { reason },
      };
      vi.mocked(invoke).mockRejectedValueOnce(appError);
      await expect(docClient.docInvoke(20 + index, 'pdf.get_page_text', {})).rejects.toBe(appError);
    }
    const ioError = {
      code: 'INTERNAL_ERROR',
      recoverable: true,
      params: { reason: 'io_error' },
    };
    vi.mocked(invoke).mockRejectedValueOnce(ioError);
    await expect(docClient.docInvoke(99, 'pdf.get_page_text', {})).rejects.toBe(ioError);
    expect(blocked).toEqual([20, 21, 22]);
    unsubscribe();
  });

  it('emits blocked-source signal only for allow-listed asset response reasons', () => {
    const blocked: number[] = [];
    const unsubscribe = subscribeSourceChangedBlocked((docId) => blocked.push(docId));
    for (const [index, reason] of [
      'source_changed',
      'missing',
      'sharing_violation',
      'access_denied',
    ].entries()) {
      const resp = new Response(null, {
        status: 409,
        headers: { [ASSET_ERROR_REASON_HEADER]: reason },
      });
      expect(notifyBlockedSourceFromResponse(30 + index, resp)).toBe(true);
    }
    expect(
      notifyBlockedSourceFromResponse(
        99,
        new Response(null, {
          status: 409,
          headers: { [ASSET_ERROR_REASON_HEADER]: 'io_error' },
        }),
      ),
    ).toBe(false);
    expect(notifyBlockedSourceFromResponse(100, new Response('ok', { status: 200 }))).toBe(false);
    expect(blocked).toEqual([30, 31, 32, 33]);
    unsubscribe();
  });


  it('keeps Tail and Markdown owners independent', () => {
    const unregisterTail = registerExternalChangeOwner(1, 'tail');
    const unregisterMd = registerExternalChangeOwner(1, 'markdown_refresh');
    expect([...getExternalChangeOwners(1)].sort()).toEqual(['markdown_refresh', 'tail']);
    unregisterMd();
    expect([...getExternalChangeOwners(1)]).toEqual(['tail']);
    unregisterTail();
    expect(getExternalChangeOwners(1).size).toBe(0);
  });

  it('retains blocked intent across probe failure and shows split-pane secondary notice', async () => {
    const tab1 = makeTab(1);
    const tab2 = makeTab(2);
    let calls = 0;
    vi.spyOn(docClient, 'docGetResourceStatus').mockImplementation(async (docId) => {
      calls += 1;
      if (docId === 2 && calls <= 3) throw new Error('probe overloaded');
      return makeStatus({
        doc_id: docId,
        change: docId === 2 ? 'indeterminate' : 'no_change_observed',
      });
    });
    render(
      <MonitorHarness
        activeDocId={1}
        tabs={[tab1, tab2]}
        visibleTabs={[tab1, tab2]}
        onReloadTab={vi.fn(async () => true)}
      />,
    );
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(2));
    act(() => notifySourceChangedBlocked(2, 'source_changed'));
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(3));
    // Probe failed; next focus retries with blocked intent retained.
    await act(async () => {
      fireEvent.focus(window);
    });
    await waitFor(() =>
      expect(screen.getByTestId('all-notices')).toHaveTextContent('2:blocked'),
    );
  });

  it('rechecks once when a trigger arrives during a long probe', async () => {
    const tab1 = makeTab(1);
    let resolveFirst: ((s: ResourceStatus) => void) | null = null;
    let calls = 0;
    vi.spyOn(docClient, 'docGetResourceStatus').mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        return new Promise<ResourceStatus>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return makeStatus({ change: 'modified', size_bytes: 4096 });
    });
    const nowSpy = vi.spyOn(Date, 'now');
    let now = 1_000_000;
    nowSpy.mockImplementation(() => now);
    render(<MonitorHarness activeDocId={1} tabs={[tab1]} onReloadTab={vi.fn(async () => true)} />);
    expect(calls).toBe(1);
    now += 500;
    fireEvent.focus(window);
    await act(async () => resolveFirst?.(makeStatus({ change: 'no_change_observed' })));
    await waitFor(() =>
      expect(screen.getByTestId('external-change-banner')).toHaveAttribute(
        'data-change-kind',
        'modified',
      ),
    );
    expect(calls).toBe(2);
    nowSpy.mockRestore();
  });

  it('properties observation and banner agree; ignore signature distinguishes recreation', async () => {
    const tab1 = makeTab(1);
    vi.spyOn(docClient, 'docGetResourceStatus').mockResolvedValue(
      makeStatus({ change: 'no_change_observed' }),
    );
    render(<MonitorHarness activeDocId={1} tabs={[tab1]} onReloadTab={vi.fn(async () => true)} />);
    await waitFor(() => expect(docClient.docGetResourceStatus).toHaveBeenCalled());
    act(() =>
      publishResourceStatus(
        makeStatus({ change: 'modified', size_bytes: 2048, created_at: 111 }),
      ),
    );
    await waitFor(() => expect(screen.getByTestId('notice-state')).toHaveTextContent('modified'));
    fireEvent.click(screen.getByTestId('external-change-ignore-btn'));
    act(() =>
      publishResourceStatus(
        makeStatus({ change: 'modified', size_bytes: 2048, created_at: 111 }),
      ),
    );
    expect(screen.queryByTestId('external-change-banner')).not.toBeInTheDocument();
    // Same size/mtime but recreated (different created_at) is a new change.
    act(() =>
      publishResourceStatus(
        makeStatus({ change: 'modified', size_bytes: 2048, created_at: 222 }),
      ),
    );
    await waitFor(() => expect(screen.getByTestId('notice-state')).toHaveTextContent('modified'));
    act(() => publishResourceStatus(makeStatus({ change: 'no_change_observed' })));
    await waitFor(() => expect(screen.getByTestId('notice-state')).toHaveTextContent('none'));
  });

  it('renders only the leaf filename and passes layout guard with very long names', () => {
    const longLeaf = 'a'.repeat(180) + '.log';
    const notice: ExternalChangeNotice = {
      docId: 42,
      uri: `file:///C:/very/secret/folder/${longLeaf}`,
      contentGeneration: 3,
      kind: 'access_denied',
      availability: 'access_denied',
      readAccess: 'access_denied',
      sizeBytes: null,
      modifiedAt: null,
      blockedRead: true,
      signature: 'sig-1',
      reloadFailed: true,
    };

    render(
      <div className="flex min-h-0 flex-1 flex-col">
        <ExternalChangeBanner
          notice={notice}
          reloading={false}
          onReload={vi.fn()}
          onIgnore={vi.fn()}
        />
      </div>,
    );

    const banner = screen.getByTestId('external-change-banner');
    expect(banner.textContent).toContain(longLeaf);
    expect(banner.textContent).not.toContain('secret');
    expect(screen.getByTestId('external-change-reload-failed')).toBeInTheDocument();
  });
});
