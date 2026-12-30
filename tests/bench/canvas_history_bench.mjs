// node --expose-gc --experimental-strip-types tests/bench/canvas_history_bench.mjs
// Measures retained V8 heap for the scene history alone, not WebView2 or process RSS.
import assert from 'node:assert/strict';
import { CanvasHistoryStack } from '../../apps/desktop/src/components/canvas/canvasHistory.ts';

function heap() {
  global.gc();
  return process.memoryUsage().heapUsed;
}

function run() {
  const history = new CanvasHistoryStack();
  const blocks = Array.from({ length: 1000 }, (_, i) => ({
    id: 'b' + i, page_id: 'p', block_type: 'text', x: i * 100, y: 0, w: 90, h: 100, z_index: i,
    payload_json: JSON.stringify({ text: 'Block ' + i }), attachment_ids: [], file_id: null,
    canonical_key: null, source_uri: null, anchor_json: null, source_missing: false,
    fallback_text: null, schema_version: 1, updated_at: 1,
  }));
  const edges = Array.from({ length: 200 }, (_, i) => ({
    id: 'e' + i, page_id: 'p', from_block_id: 'b' + i, to_block_id: 'b' + (i + 1),
    from_port: 'right', to_port: 'left', style_json: '{}', label: null, updated_at: 1,
  }));
  let current = { blocks, edges };
  const start = heap();
  const t0 = performance.now();
  for (let y = 1; y <= 100; y++) {
    history.push(current);
    current = { blocks: current.blocks.map((b, i) => i === 0 ? { ...b, y } : b), edges };
  }
  const pushMs = performance.now() - t0;
  const retainedBytes = heap() - start;
  assert.equal(history.undoDepth, 100);

  const byId = (items) => new Map(items.map((b) => [b.id, b]));
  const base = { blocks: byId(blocks), edges: byId(edges) };
  const incoming = structuredClone({ blocks, edges });
  incoming.blocks[2].payload_json = '{"text":"external"}';
  const t1 = performance.now();
  history.rebase(base, incoming);
  const rebaseMs = performance.now() - t1;
  current.blocks[2] = incoming.blocks[2];
  const t2 = performance.now();
  for (let y = 99; y >= 0; y--) {
    current = history.undo(current);
    assert.equal(current.blocks[0].y, y);
    assert.equal(current.blocks[2].payload_json, incoming.blocks[2].payload_json);
  }
  for (let y = 1; y <= 100; y++) {
    current = history.redo(current);
    assert.equal(current.blocks[0].y, y);
    assert.equal(current.blocks[2].payload_json, incoming.blocks[2].payload_json);
  }
  const replayMs = performance.now() - t2;
  return { retainedBytes, pushMs, rebaseMs, replayMs };
}

if (!global.gc) throw new Error('Run with --expose-gc');
run(); // warm up
const samples = Array.from({ length: 5 }, run);
const median = Object.fromEntries(Object.keys(samples[0]).map((k) =>
  [k, samples.map((s) => s[k]).sort((a, b) => a - b)[2]]));
console.log(JSON.stringify({ node: process.version, median, samples }, null, 2));
