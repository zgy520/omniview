// Headless real-engine investigation smoke test (not a native GUI benchmark).
// Generate a fixture using tests/generators/log_investigation_gen.py first.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startRustContractBridge } from '../../apps/desktop/src/__tests__/support/rustContractBridge.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const log = resolve(root, process.argv[2] ?? 'tests/.generated/text/log-investigation.log');
const manifestPath = log.replace(/\.[^.]+$/, '.manifest.json');
const expected = JSON.parse(await readFile(manifestPath, 'utf8'));
const started = performance.now();
const bridge = await startRustContractBridge('core', root);
let docId;
let requestId = 100_000;
const timings = {};
const getTime = () => performance.now();
const elapsed = (start) => Math.round((getTime() - start) * 100) / 100;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const invoke = (action, payload = null, id = 0) =>
  bridge.request('doc_invoke', { docId, action, requestId: id, payload });
const wait = async (read, predicate, timeoutMs = 180_000) => {
  const deadline = getTime() + timeoutMs;
  for (;;) {
    const value = await read();
    if (predicate(value)) return value;
    if (getTime() >= deadline) throw new Error('Engine state did not settle before timeout');
    await sleep(100);
  }
};
const query = (overrides = {}) => ({
  include: expected.order_id, exclude: '', levels: [], case_sensitive: true,
  use_regex: false, include_stack_traces: false, ...overrides,
});
const apply = async (filter) => {
  const first = await invoke('text.filter_apply', { query: filter }, ++requestId);
  return first.scanning ? wait(() => invoke('text.filter_status'), s => !s.scanning) : first;
};

try {
  const history = await bridge.request('history_get', {});
  let t = getTime();
  const opened = await bridge.request('doc_open', {
    uri: pathToFileURL(log).href, history: { recentEpoch: history.recent_epoch },
  });
  docId = opened.doc_id;
  timings.open_ack_ms = elapsed(t);
  t = getTime();
  const info = await wait(() => invoke('text.get_info'), s => s.indexing_complete);
  timings.index_after_open_ms = elapsed(t);
  assert.equal(info.total_lines, expected.rows);

  t = getTime();
  const summary = await apply(query());
  timings.order_filter_complete_ms = elapsed(t);
  assert.equal(summary.matched_lines, expected.order_hit_lines.length);
  assert.equal(summary.truncated, false);
  // The fixture deliberately contains a >512 KiB line. A conservative
  // partial scan marker is legitimate even when these oracle hits are exact.
  // Do not reinterpret partial as a guarantee of complete matching.
  const orderRows = await invoke('text.read_filtered_viewport', {
    start_index: 0, line_count: 20, col_start: 0, max_cols: 4096,
  });
  assert.deepEqual(orderRows.lines.map(r => r.line_number + 1), expected.order_hit_lines);
  assert.equal(orderRows.lines.every(r => r.text.includes(expected.order_id)), true);

  const initialContext = await invoke('text.read_context_lines', {
    center_line: expected.reconciled_line - 1, before: 5, after: 5, col_start: 0, max_cols: 4096,
  });
  assert.equal(initialContext.length, 11);
  assert.equal(initialContext.at(-1).line_number + 1, expected.reconciled_line + 5);
  const after = await invoke('text.read_viewport', {
    start_line: expected.reconciled_line + 5, line_count: 20, col_start: 0, max_cols: 4096,
  });
  assert.equal(after.lines[0].line_number + 1, expected.reconciled_line + 6);
  assert.equal(after.lines.some(r => r.line_number + 1 === expected.capture_line &&
    r.text.includes(expected.payment_id)), true);

  const excerpt = await invoke('text.build_excerpt', {
    source: 'bookmarks', bookmark_lines: [expected.capture_line - 1, expected.paid_line - 1],
    sanitize: false, max_lines: 100, options: { include_line_numbers: true },
  });
  assert.equal(excerpt.line_count, 2);
  assert.equal(excerpt.truncated, false);
  assert.notEqual(excerpt.partial_lines > 0, true);
  assert.equal(excerpt.content.includes('payment.captured') && excerpt.content.includes('order.paid'), true);
  assert.equal(excerpt.content.includes(expected.payment_id), true);
  const large = await invoke('text.read_full_line', { line_number: expected.oversize_line - 1, max_bytes: 512 * 1024 }, ++requestId);
  assert.equal(large.truncated, true);

  t = getTime();
  const hist = await invoke('text.get_time_histogram', { bucket_count: 48, use_active_filter: true }, ++requestId);
  timings.order_histogram_ms = elapsed(t);
  assert.equal(hist.total_matched, expected.order_hit_lines.length);
  assert.equal(hist.total_errors, 1);
  assert.equal(hist.buckets.find(b => b.error_count > 0)?.first_error_line + 1, expected.timeout_line);

  t = getTime();
  const recent = await apply(query({ recent_lines: 100, newest_first: true }));
  timings.recent_100_filter_complete_ms = elapsed(t);
  assert.equal(recent.matched_lines, expected.order_matches_in_last_100_physical_lines);

  // LOG-31 / LOG-40: last matches are selected after the predicates and
  // scoped statistics must not silently count all five matching events.
  t = getTime();
  const latest = await apply(query({ last_matches: 2, newest_first: true }));
  timings.last_two_matches_ms = elapsed(t);
  assert.equal(latest.matched_lines, 2);
  const latestRows = await invoke('text.read_filtered_viewport', {
    start_index: 0, line_count: 10, col_start: 0, max_cols: 4096,
  });
  assert.deepEqual(latestRows.lines.map(r => r.line_number + 1), [...expected.last_two_order_matches].reverse());
  const scopedHist = await invoke('text.get_time_histogram', { bucket_count: 48, use_active_filter: true }, ++requestId);
  assert.equal(scopedHist.total_matched, 2);
  assert.equal(scopedHist.total_errors, 0);
  const parseTime = (ts) => Date.parse(ts.replace(' ', 'T') + 'Z');
  const from = parseTime(expected.event_timestamps['payment.captured']);
  const to = parseTime(expected.event_timestamps['order.paid']);
  const timeRange = await apply(query({
    newest_first: true, window_start_ts_ms: from, window_end_ts_ms: to,
  }));
  assert.equal(timeRange.matched_lines, 2);
  const scopedTimeHist = await invoke('text.get_time_histogram', { bucket_count: 48, use_active_filter: true }, ++requestId);
  assert.equal(scopedTimeHist.total_matched, 2);
  console.log(JSON.stringify({
    fixture: expected.fixture, rows: expected.rows, bytes: expected.bytes,
    sha256: expected.sha256, engine: 'Rust contract bridge (debug; not GUI)',
    verified: ['index count', 'original match rows', 'downward context', 'evidence excerpts',
      'oversize truncation', 'filtered timeline and error anchor', 'physical recent scope', 'last matches and scoped timeline', 'inclusive fixed time range'],
    partial_flags: { order_filter: Boolean(summary.partial), order_histogram: Boolean(hist.partial),
      last_matches: Boolean(latest.partial), latest_histogram: Boolean(scopedHist.partial) },
    timings, total_ms: elapsed(started),
  }, null, 2));
} finally {
  try { if (docId !== undefined) await bridge.request('doc_close', { docId }); }
  finally { await bridge.close(); }
}
