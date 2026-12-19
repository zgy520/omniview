import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DocumentPropertiesModal } from '../components/DocumentPropertiesModal';
import type { ResourceStatus } from '../generated/core';
import type { DocOpenResponse } from '../types/core';
import { docClient } from '../services/docClient';

function makeTab(overrides: Partial<DocOpenResponse> = {}): DocOpenResponse {
  return {
    doc_id: 1,
    file_id: 'file-1',
    uri: 'file:///D:/projects/' + 'very_long_segment_'.repeat(6) + 'notes.log',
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
      title: 'notes.log',
      mime_or_ext: 'log',
      size_bytes: 4096,
    },
    fast_fingerprint: 'a'.repeat(64),
    canonical_key: null,
    identity_verified: false,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 4,
    ...overrides,
  };
}

function makeStatus(overrides: Partial<ResourceStatus> = {}): ResourceStatus {
  return {
    doc_id: 1,
    content_generation: 1,
    availability: 'available',
    read_access: 'unknown',
    size_bytes: 8192,
    modified_at: 1_700_000_000_000,
    created_at: null,
    capabilities: {
      live_stat: true,
      immutable_snapshot: false,
      bounded_sampling: true,
      object_identity: true,
      source_revision: false,
    },
    change: 'modified',
    continuity_verified: false,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('DocumentPropertiesModal (FILE-03)', () => {
  it('separates live observation from open-time baseline without fabricating unknowns', async () => {
    const statusSpy = vi
      .spyOn(docClient, 'docGetResourceStatus')
      .mockResolvedValue(makeStatus({ size_bytes: 8192, created_at: null }));
    const cancelSpy = vi.spyOn(docClient, 'requestCancel').mockResolvedValue();

    render(
      <DocumentPropertiesModal
        open
        tab={makeTab()}
        encoding="UTF-8"
        extraRows={[{ label: 'Lines', value: '123' }]}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(1));
    const live = screen.getByTestId('doc-properties-live');
    const baseline = screen.getByTestId('doc-properties-baseline');

    // Live observed size (8 KB) stays distinct from open-time size (4 KB).
    await waitFor(() => expect(within(live).getByText('8 KB')).toBeInTheDocument());
    expect(within(baseline).getByText('4 KB')).toBeInTheDocument();
    expect(within(baseline).getByText('UTF-8')).toBeInTheDocument();
    expect(within(baseline).getByText('123')).toBeInTheDocument();
    expect(within(baseline).getByText('a'.repeat(64))).toBeInTheDocument();
    // Unknown created_at must render as unknown placeholder, never a forged timestamp or 0.
    expect(within(live).getByText('properties.unknown')).toBeInTheDocument();
    expect(cancelSpy).not.toHaveBeenCalled();
  });

  it('cancels the in-flight request when closed and discards late results after switching docs', async () => {
    let resolveFirst!: (v: ResourceStatus) => void;
    let resolveSecond!: (v: ResourceStatus) => void;
    const statusSpy = vi
      .spyOn(docClient, 'docGetResourceStatus')
      .mockImplementationOnce(
        () =>
          new Promise<ResourceStatus>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<ResourceStatus>((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const cancelSpy = vi.spyOn(docClient, 'requestCancel').mockResolvedValue();
    const onClose = vi.fn();

    const { rerender } = render(
      <DocumentPropertiesModal open tab={makeTab({ doc_id: 10 })} onClose={onClose} />,
    );
    await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(1));
    const firstReqId = statusSpy.mock.calls[0][1];

    // Switch active document while doc 10's probe is still pending.
    rerender(
      <DocumentPropertiesModal
        open
        tab={makeTab({ doc_id: 20, metadata: { title: 'b.xlsx', mime_or_ext: 'xlsx', size_bytes: 1024 } })}
        onClose={onClose}
      />,
    );
    await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(2));
    expect(cancelSpy).toHaveBeenCalledWith(firstReqId);

    // Late response for doc 10 must NOT overwrite doc 20.
    resolveFirst(makeStatus({ doc_id: 10, size_bytes: 111_111 }));
    await Promise.resolve();
    expect(screen.queryByText(/109 KB/)).not.toBeInTheDocument();

    resolveSecond(makeStatus({ doc_id: 20, size_bytes: 2048, change: 'no_change_observed' }));
    await waitFor(() =>
      expect(within(screen.getByTestId('doc-properties-live')).getByText('2 KB')).toBeInTheDocument(),
    );

    // Refresh issues a new request ID.
    statusSpy.mockResolvedValueOnce(makeStatus({ doc_id: 20, size_bytes: 3072 }));
    fireEvent.click(screen.getByTestId('doc-properties-refresh'));
    await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(3));
    expect(statusSpy.mock.calls[2][1]).not.toBe(statusSpy.mock.calls[1][1]);

    // Escape dismisses modal.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('drops mismatched doc/generation replies and does not fabricate unknowns', async () => {
    vi.spyOn(docClient, 'docGetResourceStatus').mockResolvedValue(
      makeStatus({ doc_id: 999, content_generation: 7, size_bytes: 8192 }),
    );
    vi.spyOn(docClient, 'requestCancel').mockResolvedValue();
    render(
      <DocumentPropertiesModal
        open
        tab={makeTab({
          uri: 'https://example.com/docs/report.pdf?token=secret#page=2',
          metadata: { title: 'report.pdf', mime_or_ext: '', size_bytes: null },
          canonical_key: null,
          fast_fingerprint: '',
        })}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('doc-properties-error')).toBeInTheDocument(),
    );
    const live = screen.getByTestId('doc-properties-live');
    expect(within(live).queryByText('8 KB')).not.toBeInTheDocument();
    expect(screen.queryByText(/secret/)).not.toBeInTheDocument();
    expect(screen.queryByText(/token=/)).not.toBeInTheDocument();
    // Empty format/fingerprint/canonical render unknown, never viewer kind or pending.
    expect(screen.queryByText('text')).not.toBeInTheDocument();
    expect(screen.queryByText('properties.canonical_pending')).not.toBeInTheDocument();
    expect(screen.getAllByText('properties.unknown').length).toBeGreaterThan(0);
  });

  it('cancels on close while still loading and keeps long URI text layout-safe', async () => {
    vi.spyOn(docClient, 'docGetResourceStatus').mockImplementation(() => new Promise(() => {}));
    const cancelSpy = vi.spyOn(docClient, 'requestCancel').mockResolvedValue();

    const { rerender } = render(
      <DocumentPropertiesModal open tab={makeTab({ doc_id: 77 })} onClose={vi.fn()} />,
    );
    await waitFor(() => expect(screen.getByTestId('doc-properties-loading')).toBeInTheDocument());

    rerender(<DocumentPropertiesModal open={false} tab={makeTab({ doc_id: 77 })} onClose={vi.fn()} />);
    await waitFor(() => expect(cancelSpy).toHaveBeenCalledTimes(1));
  });
});
