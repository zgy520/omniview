import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LargeJsonTreeView } from '../components/text/json/LargeJsonTreeView';
import { engineClient } from '../services/engineClient';
import type { TextJsonChildrenResponse, TextJsonSearchResponse } from '../types/engine';

function children(
  startByte: number,
  kids: TextJsonChildrenResponse['children'],
): TextJsonChildrenResponse {
  return {
    container_kind: 'object',
    start_byte: startByte,
    end_byte: startByte + 100,
    offset: 0,
    has_more: false,
    is_jsonl: false,
    error: null,
    children: kids,
  };
}

function mockTree() {
  vi.spyOn(engineClient, 'textJsonInspectChildren').mockImplementation(
    async (_docId, startByte) => {
      if (startByte === 0) {
        return children(0, [
          { key: 'dup', index: 0, kind: 'object', start_byte: 10, end_byte: 40, preview: '{…}' },
          { key: 'dup', index: 1, kind: 'object', start_byte: 50, end_byte: 90, preview: '{…}' },
        ]);
      }
      if (startByte === 10) {
        return children(10, [
          { key: 'first_only', index: 0, kind: 'string', start_byte: 15, end_byte: 22, preview: 'a' },
        ]);
      }
      return children(50, [
        { key: 'second_only', index: 0, kind: 'string', start_byte: 55, end_byte: 62, preview: 'b' },
      ]);
    },
  );
}

function hitResult(over: Partial<TextJsonSearchResponse> = {}): TextJsonSearchResponse {
  return {
    query: 'needle',
    truncated: false,
    cancelled: false,
    error: null,
    matches: [
      {
        match_in: 'key',
        kind: 'object',
        start_byte: 50,
        end_byte: 50,
        preview: 'dup',
        path: [{ key: 'dup', index: 1, start_byte: 50 }],
      },
    ],
    ...over,
  };
}

describe('JSON-01 large JSON search lifecycle', () => {
  it('duplicate keys expand independently by index', async () => {
    mockTree();
    render(
      <LargeJsonTreeView docId={1} fileSize={9_000_000} fontSize={13} onSwitchToSource={() => {}} />,
    );
    const dups = await screen.findAllByTestId('lazy-json-node-$.dup');
    fireEvent.click(dups[1]);
    expect(await screen.findByTestId('lazy-json-node-$.dup.second_only')).toBeTruthy();
    expect(screen.queryByTestId('lazy-json-node-$.dup.first_only')).toBeNull();
    fireEvent.click(screen.getAllByTestId('lazy-json-node-$.dup')[0]);
    expect(await screen.findByTestId('lazy-json-node-$.dup.first_only')).toBeTruthy();
    expect(screen.getByTestId('lazy-json-node-$.dup.second_only')).toBeTruthy();
  });

  it('changing the query invalidates a late search result; Esc clears', async () => {
    mockTree();
    let resolveSearch: (v: TextJsonSearchResponse) => void = () => {};
    vi.spyOn(engineClient, 'textJsonSearch').mockImplementation(
      () => new Promise<TextJsonSearchResponse>((resolve) => { resolveSearch = resolve; }),
    );
    render(
      <LargeJsonTreeView docId={2} fileSize={9_000_000} fontSize={13} onSwitchToSource={() => {}} />,
    );
    await screen.findAllByTestId('lazy-json-node-$.dup');
    const input = screen.getByTestId('large-json-search-input');
    fireEvent.change(input, { target: { value: 'needle' } });
    fireEvent.click(screen.getByTestId('large-json-search-btn'));
    fireEvent.change(input, { target: { value: 'other' } });
    await act(async () => { resolveSearch(hitResult()); });
    expect(screen.queryByTestId('large-json-search-hit-0')).toBeNull();

    // A fresh search shows, then Esc clears query and results.
    fireEvent.change(input, { target: { value: 'needle' } });
    fireEvent.click(screen.getByTestId('large-json-search-btn'));
    await act(async () => { resolveSearch(hitResult()); });
    expect(await screen.findByTestId('large-json-search-hit-0')).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('large-json-search-results')).toBeNull());
    expect((input as HTMLInputElement).value).toBe('');
  });

  it('shows malformed-JSON error alongside hits found before it', async () => {
    mockTree();
    vi.spyOn(engineClient, 'textJsonSearch').mockResolvedValue(
      hitResult({ error: 'missing value at byte 99' }),
    );
    render(
      <LargeJsonTreeView docId={3} fileSize={9_000_000} fontSize={13} onSwitchToSource={() => {}} />,
    );
    await screen.findAllByTestId('lazy-json-node-$.dup');
    fireEvent.change(screen.getByTestId('large-json-search-input'), {
      target: { value: 'needle' },
    });
    fireEvent.click(screen.getByTestId('large-json-search-btn'));
    expect(await screen.findByTestId('large-json-search-error')).toBeTruthy();
    expect(screen.getByTestId('large-json-search-hit-0')).toBeTruthy();
  });

  it('content revision (external change) drops stale hits and reloads the root', async () => {
    mockTree();
    vi.spyOn(engineClient, 'textJsonSearch').mockResolvedValue(hitResult());
    const { rerender } = render(
      <LargeJsonTreeView
        docId={4}
        fileSize={9_000_000}
        fontSize={13}
        contentRevision={0}
        onSwitchToSource={() => {}}
      />,
    );
    await screen.findAllByTestId('lazy-json-node-$.dup');
    fireEvent.change(screen.getByTestId('large-json-search-input'), {
      target: { value: 'needle' },
    });
    fireEvent.click(screen.getByTestId('large-json-search-btn'));
    expect(await screen.findByTestId('large-json-search-hit-0')).toBeTruthy();
    rerender(
      <LargeJsonTreeView
        docId={4}
        fileSize={9_000_001}
        fontSize={13}
        contentRevision={1}
        onSwitchToSource={() => {}}
      />,
    );
    await waitFor(() => expect(screen.queryByTestId('large-json-search-results')).toBeNull());
    expect(await screen.findAllByTestId('lazy-json-node-$.dup')).toHaveLength(2);
  });

  it('cancels in-flight backend search on query change and hides 0-count on pure error', async () => {
    mockTree();
    let resolveFirst: (v: TextJsonSearchResponse) => void = () => {};
    const searchSpy = vi.spyOn(engineClient, 'textJsonSearch').mockImplementation(
      () => new Promise<TextJsonSearchResponse>((resolve) => { resolveFirst = resolve; }),
    );
    const cancelSpy = vi.spyOn(engineClient, 'requestCancel').mockResolvedValue(undefined);

    render(
      <LargeJsonTreeView docId={5} fileSize={9_000_000} fontSize={13} onSwitchToSource={() => {}} />,
    );
    await screen.findAllByTestId('lazy-json-node-$.dup');
    const input = screen.getByTestId('large-json-search-input');
    fireEvent.change(input, { target: { value: 'needle' } });
    fireEvent.click(screen.getByTestId('large-json-search-btn'));
    const reqId = searchSpy.mock.calls[0]?.[4] ?? 0;
    expect(reqId).toBeGreaterThan(0);

    fireEvent.change(input, { target: { value: 'other' } });
    expect(cancelSpy).toHaveBeenCalledWith(reqId);
    await act(async () => { resolveFirst(hitResult()); });

    searchSpy.mockResolvedValueOnce({
      query: 'other',
      matches: [],
      truncated: false,
      cancelled: false,
      error: 'malformed at byte 12',
    });
    fireEvent.click(screen.getByTestId('large-json-search-btn'));
    expect(await screen.findByTestId('large-json-search-error')).toBeTruthy();
    expect(screen.queryByText(/json_search_count/)).toBeNull();
  });
});
