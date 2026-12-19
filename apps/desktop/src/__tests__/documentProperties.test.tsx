import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DocumentPropertiesModal } from '../components/DocumentPropertiesModal';
import type { ResourceAvailability, ResourceStatus } from '../generated/core';
import type { DocOpenResponse } from '../types/core';
import { docClient } from '../services/docClient';
import { useAppStore } from '../store/appStore';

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
  useAppStore.setState({ tabs: [] });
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

  it('drops mismatched doc replies and does not fabricate unknowns', async () => {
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

  it('shows a canonical hash confirmed after the viewer mounted and unknown text encoding', async () => {
    const tab = makeTab({ doc_id: 88, canonical_key: 'blake3:unverified' });
    useAppStore.setState({ tabs: [tab] });
    vi.spyOn(docClient, 'docGetResourceStatus').mockResolvedValue(makeStatus({ doc_id: 88 }));
    vi.spyOn(docClient, 'requestCancel').mockResolvedValue();

    render(<DocumentPropertiesModal open tab={tab} encoding={null} onClose={vi.fn()} />);
    const baseline = screen.getByTestId('doc-properties-baseline');
    expect(within(baseline).getByText('properties.encoding')).toBeInTheDocument();
    expect(within(baseline).queryByText('blake3:unverified')).not.toBeInTheDocument();
    expect(within(baseline).queryByText('blake3:confirmed')).not.toBeInTheDocument();

    act(() => {
      useAppStore.getState().confirmIdentity({
        doc_id: 88,
        file_id: 'confirmed-file',
        canonical_key: 'blake3:confirmed',
      });
    });

    expect(await within(baseline).findByText('blake3:confirmed')).toBeInTheDocument();
  });

  it('omits the encoding row when encoding does not apply (Office)', async () => {
    vi.spyOn(docClient, 'docGetResourceStatus').mockResolvedValue(makeStatus({ doc_id: 89 }));
    vi.spyOn(docClient, 'requestCancel').mockResolvedValue();

    render(
      <DocumentPropertiesModal
        open
        tab={makeTab({
          doc_id: 89,
          viewer_kind: 'office',
          metadata: { title: 'book.xlsx', mime_or_ext: 'xlsx', size_bytes: 2048 },
        })}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() =>
      expect(
        within(screen.getByTestId('doc-properties-live')).getByText('8 KB'),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByText('properties.encoding')).not.toBeInTheDocument();
  });

  it.each<ResourceAvailability>([
    'missing',
    'access_denied',
    'temporarily_unavailable',
    'unsupported',
    'unknown',
  ])('renders %s without inventing size or timestamps', async (availability) => {
    vi.spyOn(docClient, 'docGetResourceStatus').mockResolvedValue(
      makeStatus({
        doc_id: 90,
        availability,
        read_access: availability,
        size_bytes: null,
        modified_at: null,
        created_at: null,
        change: 'indeterminate',
        continuity_verified: false,
      }),
    );
    vi.spyOn(docClient, 'requestCancel').mockResolvedValue();

    render(<DocumentPropertiesModal open tab={makeTab({ doc_id: 90 })} onClose={vi.fn()} />);

    const live = screen.getByTestId('doc-properties-live');
    await waitFor(() =>
      expect(within(live).getAllByText(`properties.avail_${availability}`)).toHaveLength(2),
    );
    expect(within(live).getByText('properties.change_indeterminate')).toBeInTheDocument();
    expect(within(live).getByText('properties.continuity_unverified')).toBeInTheDocument();
    // Current size + modified + created are all unknown placeholders.
    expect(within(live).getAllByText('properties.unknown')).toHaveLength(3);
  });

  it('renders a temporary memory resource with no timestamps', async () => {
    vi.spyOn(docClient, 'docGetResourceStatus').mockResolvedValue(
      makeStatus({
        doc_id: 91,
        availability: 'available',
        read_access: 'available',
        size_bytes: 12,
        modified_at: null,
        created_at: null,
        change: 'no_change_observed',
        continuity_verified: true,
      }),
    );
    vi.spyOn(docClient, 'requestCancel').mockResolvedValue();

    render(
      <DocumentPropertiesModal
        open
        tab={makeTab({
          doc_id: 91,
          uri: 'memory://ephemeral/clipboard-1/pasted.txt',
          metadata: { title: 'pasted.txt', mime_or_ext: 'txt', size_bytes: 12 },
        })}
        encoding="UTF-8"
        onClose={vi.fn()}
      />,
    );

    const live = screen.getByTestId('doc-properties-live');
    await waitFor(() => expect(within(live).getByText('12 B')).toBeInTheDocument());
    expect(within(live).getByText(/memory:\/\/ephemeral\/clipboard-1\/pasted\.txt/)).toBeInTheDocument();
    expect(within(live).getAllByText('properties.unknown')).toHaveLength(2);
  });

  it('refresh while loading cancels the old probe and ignores its late result', async () => {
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

    render(<DocumentPropertiesModal open tab={makeTab({ doc_id: 92 })} onClose={vi.fn()} />);
    await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(1));
    const firstReqId = statusSpy.mock.calls[0][1];

    fireEvent.click(screen.getByTestId('doc-properties-refresh'));
    await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(2));
    expect(cancelSpy).toHaveBeenCalledWith(firstReqId);
    expect(statusSpy.mock.calls[1][1]).not.toBe(firstReqId);

    resolveFirst(makeStatus({ doc_id: 92, size_bytes: 111_111 }));
    await Promise.resolve();
    expect(screen.queryByText(/109 KB/)).not.toBeInTheDocument();

    resolveSecond(makeStatus({ doc_id: 92, size_bytes: 2048 }));
    await waitFor(() =>
      expect(within(screen.getByTestId('doc-properties-live')).getByText('2 KB')).toBeInTheDocument(),
    );
  });

  it('recovers on refresh after a failed status check', async () => {
    const statusSpy = vi
      .spyOn(docClient, 'docGetResourceStatus')
      .mockRejectedValueOnce(new Error('probe failed'))
      .mockResolvedValueOnce(makeStatus({ doc_id: 93, size_bytes: 3072 }));
    vi.spyOn(docClient, 'requestCancel').mockResolvedValue();

    render(<DocumentPropertiesModal open tab={makeTab({ doc_id: 93 })} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('doc-properties-error')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('doc-properties-refresh'));
    await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(within(screen.getByTestId('doc-properties-live')).getByText('3 KB')).toBeInTheDocument(),
    );
    expect(screen.queryByTestId('doc-properties-error')).not.toBeInTheDocument();
  });

  it('keeps a long unbroken filename and path wrappable', async () => {
    const longName = `${'verylongfilename'.repeat(8)}.log`;
    vi.spyOn(docClient, 'docGetResourceStatus').mockResolvedValue(makeStatus({ doc_id: 94 }));
    vi.spyOn(docClient, 'requestCancel').mockResolvedValue();

    render(
      <DocumentPropertiesModal
        open
        tab={makeTab({
          doc_id: 94,
          uri: `file:///D:/${'segment'.repeat(20)}/${longName}`,
          metadata: { title: longName, mime_or_ext: 'log', size_bytes: 4096 },
        })}
        onClose={vi.fn()}
      />,
    );

    const heading = screen.getByRole('heading', { name: longName });
    expect(heading.parentElement?.className).toContain('wrap-anywhere');
    await waitFor(() =>
      expect(within(screen.getByTestId('doc-properties-live')).getByText('8 KB')).toBeInTheDocument(),
    );
  });
});
