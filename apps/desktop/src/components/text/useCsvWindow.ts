import { useCallback, useEffect, useRef, useState } from 'react';
import type { CsvSortDirection } from '../../generated/text';
import { engineClient, nextEngineRequestId } from '../../services/engineClient';
import type { CsvDelimiter } from './utils/csv';

type Page = Awaited<ReturnType<typeof engineClient.textCsvWindow>>;

export interface CsvSortSpec {
  colIndex: number;
  dir: CsvSortDirection;
}

export function useCsvWindow(
  docId: number,
  enabled: boolean,
  encoding: string | undefined,
  delimiter: CsvDelimiter,
  sourceLine: number,
  count: number,
  revision: string,
) {
  const [filter, setFilter] = useState('');
  const [start, setStart] = useState<number | null>(null);
  const [hasHeader, setHasHeader] = useState(true);
  const [sort, setSort] = useState<CsvSortSpec | null>(null);
  const [statsCol, setStatsCol] = useState<number | null>(null);
  const [result, setResult] = useState<{
    docId: number;
    encoding: string | undefined;
    delimiter: CsvDelimiter;
    revision: string;
    filter: string;
    page: Page;
  } | null>(null);
  const page =
    enabled &&
    result?.docId === docId &&
    result.encoding === encoding &&
    result.delimiter === delimiter &&
    result.revision === revision &&
    result.filter === filter
      ? result.page
      : null;
  const [failed, setFailed] = useState(false);
  const line = useRef(sourceLine);
  line.current = sourceLine;
  useEffect(() => {
    setFilter('');
    setStart(null);
    setHasHeader(true);
    setSort(null);
    setStatsCol(null);
    setResult(null);
  }, [docId, enabled]);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let id = 0;
    let timer: number;
    const abort = new AbortController();
    const anchor = start === null && sort === null ? line.current : null;
    setFailed(false);
    const poll = async () => {
      id = nextEngineRequestId();
      try {
        const next = await engineClient.textCsvWindow(
          docId,
          {
            start: start ?? 0,
            source_line: anchor,
            count,
            delimiter,
            filter,
            ...(sort ? { sort_col: sort.colIndex, sort_dir: sort.dir } : {}),
            has_header: hasHeader,
            ...(statsCol !== null ? { stats_col: statsCol } : {}),
          },
          id,
          abort.signal,
        );
        if (!active) return;
        setResult({ docId, encoding, delimiter, revision, filter, page: next });
        if (!next.complete) timer = window.setTimeout(() => void poll(), 20);
      } catch {
        if (active) {
          setResult(null);
          setFailed(true);
        }
      } finally {
        id = 0;
      }
    };
    timer = window.setTimeout(() => void poll(), filter ? 100 : 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
      abort.abort();
      if (id) void engineClient.requestCancel(id).catch(() => {});
    };
  }, [count, delimiter, docId, enabled, encoding, filter, hasHeader, revision, sort, start, statsCol]);

  const changeFilter = useCallback((value: string) => {
    setStart(0);
    setFilter(value);
  }, []);

  const changeSort = useCallback((next: CsvSortSpec | null) => {
    setStart(0);
    setSort(next);
  }, []);

  const changeHasHeader = useCallback((next: boolean) => {
    setStart(0);
    setHasHeader(next);
  }, []);

  return {
    page,
    failed,
    start,
    setStart,
    filter,
    changeFilter,
    hasHeader,
    changeHasHeader,
    sort,
    changeSort,
    statsCol,
    setStatsCol,
  };
}
