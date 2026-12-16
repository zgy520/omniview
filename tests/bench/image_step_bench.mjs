// Windows/WebView2 QA probe, Node 22+ built-ins only. Requires an isolated QA identifier:
// pnpm --dir apps/desktop tauri build --no-bundle --config <qa-config.json>
// node tests/bench/image_step_bench.mjs <QA-exe> <photo-folder> [steps=15] [report.json]
// OV_BENCH_CYCLES=3 repeats the forwards/backwards pass to check steady-state memory.
// OV_DIAG_MEMORY=1 inspects retained image objects/blob URLs, then closes the QA documents.
// Equal-sized photos must be named IMG_0001.jpg ... . Each run uses a fresh WebView profile, changes no
// documents, and cleans up its process tree/profile. Do not point it at the normal app exe.
// Element Timing measures Chromium presentation, not photons on the monitor. First and final
// images are reported separately: a preview must never be counted as original-resolution work.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';

if (!process.argv[2] || !process.argv[3]) throw new Error('Expected QA executable and photo folder');
const exe = resolve(process.argv[2]);
const folder = resolve(process.argv[3]);
const steps = Number(process.argv[4] ?? 15);
if (!Number.isSafeInteger(steps) || steps < 1) throw new Error('steps must be a positive integer');
const port = 19451;
try {
  await fetch(`http://127.0.0.1:${port}/json/list`);
  throw new Error('QA port in use');
} catch (e) { if (e.message === 'QA port in use') throw e; }
const dir = await mkdtemp(join(tmpdir(), 'opencode', 'omniview-i1-run-'));
const child = spawn(exe, [join(folder, 'IMG_0001.jpg')], {
  stdio: 'ignore',
  env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: join(dir, 'wv'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1` },
});
let ws;
function memory() {
  const command = `$p = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -eq ${child.pid} -or ($_.Name -eq 'msedgewebview2.exe' -and $_.CommandLine -like '*${dir.replaceAll("'", "''")}*') }); @($p | ForEach-Object { $m = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue; if ($m) { @{ kind = $(if ($_.ProcessId -eq ${child.pid}) { 'main' } elseif ($_.CommandLine -match '--type=renderer') { 'renderer' } elseif ($_.CommandLine -match '--type=gpu-process') { 'gpu' } else { 'other' }); ws = $m.WorkingSet64; peak = $m.PeakWorkingSet64 } } }) | ConvertTo-Json -Compress`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', command], { encoding: 'utf8' });
  if (result.status !== 0 || !result.stdout.trim()) return { unavailable: true, error: result.error?.message ?? result.stderr, status: result.status };
  return JSON.parse(result.stdout || '[]');
}
try {
  let page;
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) throw new Error(`QA app exited: ${child.exitCode}`);
    try { page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(x => x.type === 'page' && x.url.includes('tauri.localhost')); } catch {}
    if (page) break;
    await sleep(200);
  }
  if (!page) throw new Error('isolated QA WebView2 not reachable');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = event => {
    const msg = JSON.parse(event.data);
    if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  };
  const send = (method, params) => new Promise((ok) => {
    const n = ++id; pending.set(n, ok); ws.send(JSON.stringify({ id: n, method, params }));
  });
  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: 120000 });
    if (r.error || r.result.exceptionDetails) throw new Error(JSON.stringify(r.error ?? r.result.exceptionDetails));
    return r.result.result.value;
  };
  // The WebView target is published before its initial Tauri navigation has committed.
  await sleep(800);
  await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  if (process.env.OV_DIAG_MEMORY === '1') {
    await evaluate(`(() => {
      const live = new Map(); let made = 0; let revoked = 0;
      const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = blob => { const url = create(blob); live.set(url, { bytes: blob.size, mime: blob.type }); made++; return url; };
      URL.revokeObjectURL = url => { live.delete(url); revoked++; revoke(url); };
      window.__blobStats = () => ({ made, revoked, entries: [...live.values()] });
    })()`);
  }
  await evaluate(`(async () => {
    const until = performance.now() + 30000;
    while (!document.querySelector('[data-testid="image-transform-layer"] img')?.complete) {
      if (performance.now() > until) throw Error('image did not open: ' + document.body.innerText.slice(0, 200));
      await new Promise(r => setTimeout(r, 20));
    }
    const moduleUrl = performance.getEntriesByType('resource').find(e => e.name.includes('/assets/engineClient-'))?.name;
    if (moduleUrl) {
      const client = Object.values(await import(moduleUrl)).find(v => v?.prefsSet && v?.docOpen);
      await client?.prefsSet('restore_session', false);
    }
    window.__imagePaints = [];
    const initialImage = document.querySelector('[data-testid="image-transform-layer"] img');
    window.__expectedPhotoSize = [initialImage.naturalWidth, initialImage.naturalHeight];
    const noTiming = ${process.env.OV_DIAG_NO_TIMING === '1'};
    const tag = () => { if (!noTiming) document.querySelectorAll('[data-testid="image-transform-layer"] img').forEach(img => img.setAttribute('elementtiming', 'i1-picture')); };
    const mutation = new MutationObserver(tag);
    mutation.observe(document.body, { childList: true, subtree: true }); tag();
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) if (e.identifier === 'i1-picture') {
        window.__imagePaints.push({ render: e.renderTime, load: e.loadTime, url: e.url, alt: e.element?.alt,
          width: e.naturalWidth, height: e.naturalHeight });
      }
    }).observe({ type: 'element', buffered: true });
  })()`);
  await sleep(1800);
  const before = memory();
  const rows = [];
  const memoryCycles = [];
  let index = 1;
  for (let cycle = 0; cycle < Number(process.env.OV_BENCH_CYCLES ?? 1); cycle++) {
  for (const direction of [1, -1]) {
    for (let n = 0; n < steps; n++) {
      index += direction;
      const target = `IMG_${String(index).padStart(4, '0')}.jpg`;
      const row = await evaluate(`(async () => {
        const start = performance.now();
        window.__imagePaints = [];
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '${direction > 0 ? 'ArrowRight' : 'ArrowLeft'}', bubbles: true }));
        const target = ${JSON.stringify(target)};
        const until = start + 15000;
        const pause = ms => new Promise(r => setTimeout(r, ms));
        if (${process.env.OV_DIAG_NO_TIMING === '1'}) {
          while (!document.querySelector('[data-testid="image-transform-layer"] img')?.alt.includes(target)) {
            if (performance.now() > until) throw Error('navigation timeout');
            await pause(10);
          }
          await pause(1200);
          return { target, direction: ${direction}, first_ms: 0, final_ms: 0, paints: [{ width: 0 }] };
        }
        while (!window.__imagePaints.some(p => p.alt === target && p.render >= start)) {
          if (performance.now() > until) throw Error('no paint for ' + target + ': ' + JSON.stringify(window.__imagePaints));
          await pause(10);
        }
        await pause(1000);
        const paints = window.__imagePaints.filter(p => p.alt === target && p.render >= start);
        const first = paints[0];
        const final = paints[paints.length - 1];
        if (final.width !== window.__expectedPhotoSize[0] || final.height !== window.__expectedPhotoSize[1]) {
          throw Error('original-resolution image was not presented: ' + JSON.stringify(paints));
        }
        return { target, direction: ${direction}, first_ms: first.render - start, final_ms: final.render - start,
          paints: paints.map(p => ({ ms: p.render - start, width: p.width, height: p.height, blob: p.url.startsWith('blob:') })) };
      })()`);
      rows.push(row);
    }
  }
  memoryCycles.push(memory());
  }
  const summary = {};
  for (const direction of [1, -1]) {
    const subset = rows.filter(r => r.direction === direction);
    for (const metric of ['first_ms', 'final_ms']) {
      const values = subset.map(r => r[metric]).sort((a, b) => a - b);
      summary[`${direction}:${metric}`] = { p50: values[Math.floor(values.length / 2)], min: values[0], max: values.at(-1) };
    }
  }
  const result = { steps, summary, rows, memory_before: before, memory_after: memory(), memory_cycles: memoryCycles,
    traces: await evaluate('window.__OV_PERF__?.snapshot()') };
  if (process.env.OV_DIAG_MEMORY === '1') {
    const inspect = async () => {
      await send('HeapProfiler.collectGarbage', {});
      const proto = await send('Runtime.evaluate', { expression: 'HTMLImageElement.prototype', objectGroup: 'image-diagnostic' });
      const objects = await send('Runtime.queryObjects', { prototypeObjectId: proto.result.result.objectId, objectGroup: 'image-diagnostic' });
      const info = await send('Runtime.callFunctionOn', { objectId: objects.result.objects.objectId,
        functionDeclaration: `function() { return { count: this.length, connected: this.filter(i => i.isConnected).length,
          images: this.map(i => ({ width: i.naturalWidth, height: i.naturalHeight, connected: i.isConnected,
            blob: i.src.startsWith('blob:'), empty: !i.getAttribute('src') })) }; }`, returnByValue: true });
      await send('Runtime.releaseObjectGroup', { objectGroup: 'image-diagnostic' });
      return { images: info.result.result.value, blobs: await evaluate('window.__blobStats()'),
        dom: (await send('Memory.getDOMCounters', {})).result, memory: memory() };
    };
    result.diagnostic_open = await inspect();
    if (process.env.OV_DIAG_HEAP === '1' && process.argv[5]) {
      const chunks = [];
      const onChunk = event => {
        const message = JSON.parse(event.data);
        if (message.method === 'HeapProfiler.addHeapSnapshotChunk') chunks.push(message.params.chunk);
      };
      ws.addEventListener('message', onChunk);
      await send('HeapProfiler.takeHeapSnapshot', { reportProgress: false, captureNumericValue: true });
      ws.removeEventListener('message', onChunk);
      await writeFile(`${process.argv[5]}.heapsnapshot`, chunks.join(''));
    }
    await evaluate(`(async () => {
      for (let n = 0; n < 20 && document.querySelector('[data-testid="image-stage"]'); n++) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', ctrlKey: true, bubbles: true }));
        await new Promise(r => setTimeout(r, 200));
      }
      if (document.querySelector('[data-testid="image-stage"]')) throw Error('QA documents did not close');
    })()`);
    await sleep(4000);
    result.diagnostic_closed = await inspect();
    if (process.env.OV_DIAG_PRESSURE === '1') {
      await send('Memory.simulatePressureNotification', { level: 'critical' });
      await sleep(3000);
      result.diagnostic_pressure = memory();
    }
  }
  if (process.env.OV_DIAG_GC === '1') {
    await send('HeapProfiler.collectGarbage', {});
    await sleep(3000);
    result.diagnostic_after_forced_gc = memory();
  }
  if (process.argv[5]) {
    await writeFile(process.argv[5], JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ summary, memory: result.memory_after, diagnostic_gc: result.diagnostic_after_forced_gc,
      diagnostic_open: result.diagnostic_open, diagnostic_closed: result.diagnostic_closed,
      memory_cycles: memoryCycles, diagnostic_pressure: result.diagnostic_pressure,
      preview_hits: rows.filter(row => row.paints[0].width === 1600).length, count: rows.length }, null, 2));
  } else console.log(JSON.stringify(result, null, 2));
} finally {
  ws?.close();
  if (child.pid && child.exitCode === null) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  await rm(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 300 });
}
