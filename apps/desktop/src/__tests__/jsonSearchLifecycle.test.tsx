import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LargeJsonTreeView } from '../components/text/json/LargeJsonTreeView';
import { StructuredBookmarks, structuredCapability, type StructuredSurface } from '../components/text/structuredBookmarks';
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

const MANY = 200_000;
const recordStart = (i: number) => 10 + i * 100;
const leafStart = (i: number) => recordStart(i) + 10;
const mockMany = () => vi.spyOn(engineClient, 'textJsonInspectChildren')
  .mockImplementation(async (_doc, start = 0, end = 0, offset = 0, limit = 200) => {
    const total = start === 0 ? MANY : 1;
    const n = Math.max(0, Math.min(limit, total - offset));
    const rows: TextJsonChildrenResponse['children'] = Array.from({length:n}, (_, j) => {
      const index = offset + j;
      return start === 0
        ? {key:null,index,kind:'object',start_byte:recordStart(index),end_byte:recordStart(index)+99,preview:'{…}'}
        : {key:'value',index,kind:'string',start_byte:start+10,end_byte:start+20,preview:'needle'};
    });
    return {...children(start, rows), end_byte:end || MANY*100+10, offset, has_more:offset+n<total,
      container_kind:start===0?'array':'object'};
  });
const deepHit = (index: number) => ({
  match_in: 'value' as const, kind:'string' as const, start_byte:leafStart(index), end_byte:leafStart(index)+10,
  preview:'needle', path:[{key:null,index,start_byte:recordStart(index)}, {key:'value',index:0,start_byte:leafStart(index)}],
});

describe('large JSON sparse navigation', () => {
  it('search jumps to the indexed deep page with two reads and preserves previous/next navigation', async () => {
    const inspect = mockMany();
    vi.spyOn(engineClient,'textJsonSearch').mockResolvedValue(hitResult({matches:[deepHit(199_999)]}));
    render(<LargeJsonTreeView docId={31} fileSize={MANY*100+10} fontSize={13} onSwitchToSource={() => {}} />);
    await screen.findByTestId('lazy-json-node-$[0]');
    fireEvent.change(screen.getByTestId('large-json-search-input'),{target:{value:'needle'}});
    fireEvent.click(screen.getByTestId('large-json-search-btn'));
    fireEvent.click(await screen.findByTestId('large-json-search-hit-0'));
    expect(await screen.findByTestId('lazy-json-node-$[199999].value')).toBeTruthy();
    expect(screen.queryByTestId('lazy-json-node-$[0]')).toBeNull();
    expect(inspect.mock.calls.map(c => [c[1],c[3],c[4]])).toEqual([[0,0,200],[0,199800,200],[recordStart(199999),0,200]]);
    expect(screen.getByTestId('large-json-tree-rows').querySelectorAll('[data-start-byte]')).toHaveLength(201);
    fireEvent.click(screen.getByTestId('lazy-load-previous-$'));
    expect(await screen.findByTestId('lazy-json-node-$[199600]')).toBeTruthy();
    expect(screen.queryByTestId('lazy-json-node-$[199999]')).toBeNull();
    fireEvent.click(screen.getByTestId('lazy-load-more-$'));
    expect(await screen.findByTestId('lazy-json-node-$[199999]')).toBeTruthy();
  }, 60_000);

  it('a new jump supersedes a late deep page and never reveals a stale hit', async () => {
    const inspect = mockMany();
    const real = inspect.getMockImplementation()!;
    let release: (() => void) | undefined;
    inspect.mockImplementation(async (...args) => {
      if (args[1]===0 && args[3]===199800) await new Promise<void>(resolve => {release=resolve;});
      return real(...args);
    });
    vi.spyOn(engineClient,'textJsonSearch').mockResolvedValue(hitResult({matches:[deepHit(199_999),deepHit(2)]}));
    render(<LargeJsonTreeView docId={32} fileSize={MANY*100+10} fontSize={13} onSwitchToSource={() => {}} />);
    await screen.findByTestId('lazy-json-node-$[0]');
    fireEvent.change(screen.getByTestId('large-json-search-input'),{target:{value:'needle'}});
    fireEvent.click(screen.getByTestId('large-json-search-btn'));
    fireEvent.click(await screen.findByTestId('large-json-search-hit-0'));
    fireEvent.click(screen.getByTestId('large-json-search-hit-1'));
    expect(await screen.findByTestId('lazy-json-node-$[2].value')).toBeTruthy();
    await act(async () => release?.());
    expect(screen.queryByTestId('lazy-json-node-$[199999]')).toBeNull();
    expect(screen.getByTestId('large-json-selected-path')).toHaveTextContent('$[2].value');
  }, 60_000);
  it('bookmark capability jumps by original byte, probing only logarithmically and rendering one page', async () => {
    const inspect = mockMany();
    const surfaced: {current: StructuredSurface | null} = {current:null};
    const register = (value: StructuredSurface | null) => { surfaced.current = value; };
    render(<StructuredBookmarks.Provider value={register}>
      <LargeJsonTreeView docId={33} fileSize={MANY*100+10} fontSize={13} onSwitchToSource={() => {}} />
    </StructuredBookmarks.Provider>);
    await screen.findByTestId('lazy-json-node-$[0]');
    const reached = vi.fn(), unavailable = vi.fn();
    const cap = structuredCapability(33, surfaced.current!, 'UTF-8', 1, MANY*100+10, reached, unavailable);
    const byte = leafStart(199_999);
    cap.reveal({ id:'deep',title:'deep',preview:null,created_at:0,stale:false,needs_review:false,
      anchor:{kind:'text_byte_range',start_byte:byte,end_byte:byte,line_hint:0}});
    expect(await screen.findByTestId('lazy-json-node-$[199999].value')).toBeTruthy();
    await waitFor(() => expect(reached).toHaveBeenCalledWith(0));
    expect(unavailable).not.toHaveBeenCalled();
    expect(inspect.mock.calls.length).toBeLessThan(40);
    expect(inspect.mock.calls.filter(c => c[4] === 200)).toHaveLength(3);
    expect(screen.getByTestId('large-json-tree-rows').querySelectorAll('[data-start-byte]')).toHaveLength(201);
  });

});
