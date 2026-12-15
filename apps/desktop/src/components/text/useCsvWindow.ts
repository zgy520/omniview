import { useEffect, useRef, useState } from 'react';
import { engineClient, nextEngineRequestId } from '../../services/engineClient';
import type { CsvDelimiter } from './utils/csv';

type Page = Awaited<ReturnType<typeof engineClient.textCsvWindow>>;

export function useCsvWindow(docId: number, enabled: boolean, encoding: string | undefined,
  delimiter: CsvDelimiter, sourceLine: number, count: number, revision: string) {
  const [filter, setFilter] = useState('');
  const [start, setStart] = useState<number | null>(null);
  const [result, setResult] = useState<{docId:number; encoding:string | undefined; delimiter:CsvDelimiter; revision:string; filter:string; page:Page} | null>(null);
  const page = enabled && result?.docId === docId && result.encoding === encoding &&
    result.delimiter === delimiter && result.revision === revision && result.filter === filter ? result.page : null;
  const [failed, setFailed] = useState(false);
  const line = useRef(sourceLine);
  line.current = sourceLine;
  useEffect(() => { setFilter(''); setStart(null); setResult(null); }, [docId, enabled]);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let id = 0;
    let timer: number;
    const abort = new AbortController();
    const anchor = start === null ? line.current : null;
    setFailed(false);
    const poll = async () => {
      id = nextEngineRequestId();
      try {
        const next = await engineClient.textCsvWindow(docId, {
          start: start ?? 0, source_line: anchor, count, delimiter, filter,
        }, id, abort.signal);
        if (!active) return;
        setResult({docId,encoding,delimiter,revision,filter,page:next});
        if (!next.complete) timer = window.setTimeout(() => void poll(), 20);
      } catch {
        if (active) { setResult(null); setFailed(true); }
      } finally { id = 0; }
    };
    timer = window.setTimeout(() => void poll(), filter ? 100 : 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
      abort.abort();
      if (id) void engineClient.requestCancel(id).catch(() => {});
    };
  }, [count, delimiter, docId, enabled, encoding, filter, revision, start]);
  return { page, failed, start, setStart, filter, changeFilter: (value: string) => {
    setStart(0); setFilter(value);
  } };
}
