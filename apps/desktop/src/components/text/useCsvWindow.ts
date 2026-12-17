import { useCallback, useEffect, useRef, useState } from 'react';
import type { CsvNumberFormat, CsvSortDirection } from '../../generated/text';
import { engineClient, nextEngineRequestId } from '../../services/engineClient';
import type { CsvDelimiter } from './utils/csv';

type Page = Awaited<ReturnType<typeof engineClient.textCsvWindow>>;

export interface CsvSortSpec {
  colIndex: number;
  dir: CsvSortDirection;
}

export interface CsvWindowOptions {
  /** Language whose order sorts text: the interface language. */
  locale?: string;
  /**
   * Called when a sort that was being computed while the reader scrolled is ready and the
   * table goes back to its first row.
   */
  onSortedToTop?: () => void;
}

/** Delay between requests while the table is being indexed. */
const INDEXING_POLL_MS = 20;
/** Delay between requests while only a sort or column statistics are awaited. */
const DERIVED_POLL_MS = 60;

export function useCsvWindow(
  docId: number,
  enabled: boolean,
  encoding: string | undefined,
  delimiter: CsvDelimiter,
  sourceLine: number,
  count: number,
  revision: string,
  options: CsvWindowOptions = {},
) {
  const { locale } = options;
  const [filter, setFilter] = useState('');
  const [start, setStart] = useState<number | null>(null);
  const [hasHeader, setHasHeader] = useState(true);
  const [sort, setSort] = useState<CsvSortSpec | null>(null);
  const [statsCol, setStatsCol] = useState<number | null>(null);
  const [numberFormat, setNumberFormat] = useState<CsvNumberFormat>('auto');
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
  const onSortedToTop = useRef(options.onSortedToTop);
  onSortedToTop.current = options.onSortedToTop;
  // The sort last answered `pending`, so that its arrival can be told from a sort that was
  // ready all along.
  const awaitedSort = useRef<string | null>(null);
  useEffect(() => {
    setFilter('');
    setStart(null);
    setHasHeader(true);
    setSort(null);
    setStatsCol(null);
    setNumberFormat('auto');
    setResult(null);
    awaitedSort.current = null;
  }, [docId, enabled]);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let id = 0;
    let timer: number;
    const abort = new AbortController();
    const anchor = start === null && sort === null ? line.current : null;
    // Everything the order of a sort depends on, besides the content.
    const sortKey = sort
      ? JSON.stringify([sort.colIndex, hasHeader, numberFormat, locale, filter, delimiter, encoding, revision])
      : null;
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
            ...(numberFormat !== 'auto' ? { number_format: numberFormat } : {}),
            ...(sort && locale ? { collation_locale: locale } : {}),
          },
          id,
          abort.signal,
        );
        if (!active) return;
        if (next.sort_status === 'pending') {
          awaitedSort.current = sortKey;
        } else if (awaitedSort.current !== null) {
          const arrived = next.sort_status === 'applied' && awaitedSort.current === sortKey;
          awaitedSort.current = null;
          if (arrived && (start ?? 0) > 0) {
            // The reader scrolled through the unsorted rows meanwhile; that position means
            // nothing in the new order. Show the sorted table from its first row instead.
            onSortedToTop.current?.();
            setStart(0);
            return;
          }
        }
        setResult({ docId, encoding, delimiter, revision, filter, page: next });
        if (!next.complete) {
          timer = window.setTimeout(() => void poll(), INDEXING_POLL_MS);
        } else if (next.sort_status === 'pending' || next.stats_status === 'pending') {
          timer = window.setTimeout(() => void poll(), DERIVED_POLL_MS);
        }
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
  }, [
    count,
    delimiter,
    docId,
    enabled,
    encoding,
    filter,
    hasHeader,
    locale,
    numberFormat,
    revision,
    sort,
    start,
    statsCol,
  ]);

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

  /** How the numbers of this file are written. A sorted table starts over from its first row. */
  const changeNumberFormat = useCallback(
    (next: CsvNumberFormat) => {
      if (sort) setStart(0);
      setNumberFormat(next);
    },
    [sort],
  );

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
    numberFormat,
    changeNumberFormat,
  };
}
