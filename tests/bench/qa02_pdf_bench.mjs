// Windows/WebView2 QA-02 PDF benchmark (Node 22+ built-ins only; QA only, never packaged).
//
// Measures on a Release QA build (must use an isolated `.qa` identifier and run in a non-elevated
// terminal so WebView2 exposes `--remote-debugging-port`):
//   1. Process start -> first rendered page (`pdf-page-hi-0` / `pdf-page-low-0`).
//   2. Press `o` to open page overview (`pdf-overview`) -> time until first thumbnail image
//      finishes loading.
//   3. Rapid scroll through `pdf-overview-scroll` -> loaded thumbnails, canceled thumbnail
//      requests and process-tree snapshots. Summed per-process peaks are not simultaneous.
//   4. Dismiss overview (`Escape`), jump to `--target-page` (1-based) via `Ctrl+G` -> time until
//      `pdf-page-hi-<idx>` finishes loading.
//   5. Close the PDF tab (`Ctrl+W`) -> wait settle window and sample process-tree memory drop.
//
// Use a fresh QA directory per run with an empty marker file in its data subfolder
// to prevent legacy import. A fresh WebView profile alone still restores the saved page.
// Build an isolated QA exe first:
//   pnpm --dir apps/desktop tauri build --no-bundle --config <qa-config.json>
// Usage:
//   node tests/bench/qa02_pdf_bench.mjs --exe target/release/omniview-desktop.exe
//        --pdf tests/.generated/qa-samples/mixed_500p.pdf [--target-page 250]
//        [--port 19454] [--settle-ms 2500] [--out tests/.generated/bench/qa02_pdf_bench.json]
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      out.help = true;
      continue;
    }
    if (!token.startsWith('--') || argv[i + 1] === undefined) {
      throw new Error(`Expected "--name value", got: ${token}`);
    }
    out[token.slice(2)] = argv[i + 1];
    i += 1;
  }
  return out;
}

function printHelp() {
  console.log(
    [
      'Usage: node tests/bench/qa02_pdf_bench.mjs --exe <qa-exe> --pdf <pdf-path> [options]',
      '',
      'Options:',
      '  --exe <path>         Path to isolated QA Release executable (required)',
      '  --pdf <path>         Path to PDF fixture (required)',
      '  --target-page <n>    1-based page to jump to after overview scroll (default: 250)',
      '  --port <n>           WebView2 remote debugging port (default: 19454)',
      '  --settle-ms <n>      Settle wait after tab close in ms (default: 2500)',
      '  --out <path>         Output JSON report path',
      '  -h, --help           Show this help',
    ].join('\n'),
  );
}

function sampleProcessTree(rootPid, profileDir) {
  const quoted = profileDir.replaceAll("'", "''");
  const ps = [
    `$all = @(Get-CimInstance Win32_Process | Where-Object {`,
    `  $_.ProcessId -eq ${rootPid}`,
    `  -or $_.ParentProcessId -eq ${rootPid}`,
    `  -or ($_.Name -eq 'msedgewebview2.exe' -and $_.CommandLine -like '*${quoted}*')`,
    `});`,
    `@($all | ForEach-Object {`,
    `  $m = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue;`,
    `  if ($m) {`,
    `    $kind = if ($_.ProcessId -eq ${rootPid}) { 'main' }`,
    `            elseif ($_.CommandLine -match '--pdf-worker') { 'pdf_worker' }`,
    `            elseif ($_.CommandLine -match '--type=renderer') { 'renderer' }`,
    `            elseif ($_.CommandLine -match '--type=gpu-process') { 'gpu' }`,
    `            else { 'other' };`,
    `    @{ pid = $_.ProcessId; name = $_.Name; kind = $kind; ws_mb = [math]::Round($m.WorkingSet64 / 1MB, 2); priv_mb = [math]::Round($m.PrivateMemorySize64 / 1MB, 2); peak_ws_mb = [math]::Round($m.PeakWorkingSet64 / 1MB, 2) }`,
    `  }`,
    `}) | ConvertTo-Json -Compress`,
  ].join(' ');
  const res = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
  if (res.status !== 0 || !res.stdout.trim()) throw new Error('Process sampling failed');
  const parsed = JSON.parse(res.stdout);
  const processes = Array.isArray(parsed) ? parsed : [parsed];
  if (!processes.some(p => p.kind === 'main') || !processes.some(p => p.kind === 'renderer')) {
    throw new Error('Incomplete QA process tree');
  }
  return processes;
}

function summarizeTree(procs) {
  const byKind = {};
  let totalWsMb = 0;
  let totalPrivMb = 0;
  let totalPeakWsMb = 0;
  for (const p of procs) {
    byKind[p.kind] = (byKind[p.kind] ?? 0) + p.ws_mb;
    totalWsMb += p.ws_mb;
    totalPrivMb += p.priv_mb;
    totalPeakWsMb += p.peak_ws_mb;
  }
  return {
    process_count: procs.length,
    total_ws_mb: Number(totalWsMb.toFixed(2)),
    total_priv_mb: Number(totalPrivMb.toFixed(2)),
    total_peak_ws_mb: Number(totalPeakWsMb.toFixed(2)),
    by_kind_ws_mb: Object.fromEntries(
      Object.entries(byKind).map(([k, v]) => [k, Number(v.toFixed(2))]),
    ),
  };
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ready = new Promise((ok, fail) => {
      this.ws.addEventListener('open', ok);
      this.ws.addEventListener('error', fail);
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: ok, reject: fail } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) fail(new Error(msg.error.message || JSON.stringify(msg.error)));
        else ok(msg.result);
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((ok, fail) => {
      this.pending.set(id, { resolve: ok, reject: fail });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression, timeout = 30000) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      timeout,
    });
    if (res.exceptionDetails) {
      throw new Error(`CDP eval failed: ${res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }
  async key(key, code, windowsVirtualKeyCode, modifiers = 0) {
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      // WebView2 needs the carriage return to submit the focused Go To form.
      ...(key === 'Enter' ? { text: '\r' } : {}),
      key,
      code,
      windowsVirtualKeyCode,
      modifiers,
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code,
      windowsVirtualKeyCode,
      modifiers,
    });
  }
  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function waitForPage(port, child, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`QA app exited early with code ${child.exitCode}`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = await res.json();
        const page = list.find((x) => x.type === 'page' && x.url.includes('tauri.localhost'));
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch {
      // retry until timeout
    }
    await sleep(150);
  }
  throw new Error(
    `Timed out waiting for WebView2 CDP on port ${port}. Ensure this runs in a non-elevated terminal with an isolated QA build.`,
  );
}

async function waitForExpr(cdp, expr, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await cdp.eval(expr)) return true;
    } catch {
      // retry
    }
    await sleep(50);
  }
  throw new Error(`Timed out waiting for expression: ${expr}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  if (!args.exe || !args.pdf) {
    printHelp();
    process.exitCode = 1;
    return;
  }
  const exe = resolve(args.exe);
  const pdf = resolve(args.pdf);
  const targetPage = Number(args['target-page'] ?? 250);
  const port = Number(args.port ?? 19454);
  const settleMs = Number(args['settle-ms'] ?? 2500);

  if (!existsSync(exe)) throw new Error(`Missing executable: ${exe}`);
  if (!existsSync(pdf)) throw new Error(`Missing PDF fixture: ${pdf}`);
  if (!Number.isSafeInteger(targetPage) || targetPage < 1) {
    throw new Error('--target-page must be a positive integer');
  }

  try {
    await fetch(`http://127.0.0.1:${port}/json/version`);
    throw new Error(`Port ${port} is already in use`);
  } catch (err) {
    if (err.message === `Port ${port} is already in use`) throw err;
  }

  const runDir = await mkdtemp(join(tmpdir(), 'omniview-qa02-'));
  const profileDir = join(runDir, 'wv');
  const startMs = performance.now();
  const child = spawn(exe, [pdf], {
    stdio: 'ignore',
    env: {
      ...process.env,
      WEBVIEW2_USER_DATA_FOLDER: profileDir,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
    },
  });

  let cdp;
  try {
    const wsUrl = await waitForPage(port, child);
    cdp = new CdpClient(wsUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    const thumbnails = new Set();
    let canceledThumbnails = 0;
    let measuringOverview = false;
    cdp.ws.addEventListener('message', (ev) => {
      if (!measuringOverview) return;
      const { method, params } = JSON.parse(String(ev.data));
      if (method === 'Network.requestWillBeSent') {
        const url = new URL(params.request.url);
        if (url.hostname === 'omniview-asset.localhost' && url.pathname.startsWith('/pdf/')
            && url.searchParams.get('pri') === 'low' && url.searchParams.get('scale') === '0.25') {
          thumbnails.add(params.requestId);
        }
      } else if (method === 'Network.loadingFailed' && params.canceled && thumbnails.has(params.requestId)) {
        canceledThumbnails += 1;
      }
    });

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1400,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // 1. First page render latency.
    await waitForExpr(
      cdp,
      `Array.from(document.querySelectorAll('[data-testid="pdf-page-low-0"], [data-testid="pdf-page-hi-0"]')).some(i => i.complete && i.naturalWidth > 0)`,
      25000,
    );
    const firstLowMs = Number((performance.now() - startMs).toFixed(2));
    await waitForExpr(
      cdp,
      `(() => { const img = document.querySelector('[data-testid="pdf-page-hi-0"]'); return Boolean(img && img.complete && img.naturalWidth > 0); })()`,
      25000,
    );
    const firstHiMs = Number((performance.now() - startMs).toFixed(2));
    await sleep(500);
    const steadyMem = summarizeTree(sampleProcessTree(child.pid, profileDir));

    // 2. Open overview (`o`) and measure first thumbnail batch.
    measuringOverview = true;
    const overviewStart = performance.now();
    await cdp.key('o', 'KeyO', 79);
    await waitForExpr(cdp, `Boolean(document.querySelector('[data-testid="pdf-overview-scroll"]'))`, 8000);
    await waitForExpr(
      cdp,
      `Array.from(document.querySelectorAll('[data-testid^="pdf-overview-page-"] img')).some(i => i.complete && i.naturalWidth > 0)`,
      15000,
    );
    const overviewFirstThumbMs = Number((performance.now() - overviewStart).toFixed(2));
    const cancelsBeforeScroll = canceledThumbnails;

    // 3. Rapid scroll through overview to exercise cancellation and bounded buffering.
    const scrollInfo = await cdp.eval(`(async () => {
      const scroller = document.querySelector('[data-testid="pdf-overview-scroll"]');
      if (!scroller) return { maxScroll: 0, steps: 0 };
      const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const steps = 12;
      for (let i = 1; i <= steps; i += 1) {
        scroller.scrollTop = Math.round((maxScroll * i) / steps);
        await new Promise((r) => setTimeout(r, 80));
      }
      await new Promise((r) => setTimeout(r, 400));
      const loaded = Array.from(scroller.querySelectorAll('img')).filter((i) => i.complete && i.naturalWidth > 0).length;
      return { maxScroll, steps, loadedThumbsAfterScroll: loaded };
    })()`);
    measuringOverview = false;
    if (!scrollInfo.maxScroll || !scrollInfo.loadedThumbsAfterScroll || !thumbnails.size) {
      throw new Error('Overview scroll or thumbnail measurement failed');
    }
    const afterScrollMem = summarizeTree(sampleProcessTree(child.pid, profileDir));
    const canceledDuringScroll = canceledThumbnails - cancelsBeforeScroll;

    // 4. Dismiss overview (`Escape`), jump to target page via `Ctrl+G`, measure hi-res landing.
    await cdp.key('Escape', 'Escape', 27);
    await waitForExpr(cdp, `!document.querySelector('[data-testid="pdf-overview"]')`, 5000);

    const targetIdx = targetPage - 1;
    const jumpStart = performance.now();
    await cdp.key('g', 'KeyG', 71, 2);
    await waitForExpr(cdp, `document.activeElement?.dataset.testid === 'pdf-goto-input'`, 5000);
    await cdp.eval(`(() => {
      const inp = document.querySelector('[data-testid="pdf-goto-input"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(inp, '${targetPage}');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await cdp.key('Enter', 'Enter', 13);
    await waitForExpr(cdp, `!document.querySelector('[data-testid="pdf-goto-input"]')`, 5000);
    await waitForExpr(
      cdp,
      `(() => { const img = document.querySelector('[data-testid="pdf-page-hi-${targetIdx}"]'); return Boolean(img && img.complete && img.naturalWidth > 0); })()`,
      25000,
    );
    const targetHiMs = Number((performance.now() - jumpStart).toFixed(2));
    const afterJumpMem = summarizeTree(sampleProcessTree(child.pid, profileDir));

    // 5. Close tab (`Ctrl+W`) and measure memory recovery.
    await cdp.key('w', 'KeyW', 87, 2);
    await waitForExpr(cdp, `!document.querySelector('[data-testid="pdf-viewport-stage"]')`, 5000);
    await sleep(settleMs);
    const afterCloseMem = summarizeTree(sampleProcessTree(child.pid, profileDir));

    const report = {
      generated_at: new Date().toISOString(),
      pdf: basename(pdf),
      target_page: targetPage,
      timings_ms: {
        first_low_page0_ms: firstLowMs,
        first_hi_page0_ms: firstHiMs,
        overview_first_thumb_ms: overviewFirstThumbMs,
        target_hi_ms: targetHiMs,
      },
      overview_scroll: {
        ...scrollInfo,
        thumbnail_requests_in_overview: thumbnails.size,
        canceled_requests_during_scroll: canceledDuringScroll,
      },
      memory: {
        steady_after_open: steadyMem,
        after_overview_scroll: afterScrollMem,
        after_target_jump: afterJumpMem,
        after_tab_close: afterCloseMem,
        ws_drop_mb: Number((afterJumpMem.total_ws_mb - afterCloseMem.total_ws_mb).toFixed(2)),
      },
    };

    console.log(JSON.stringify(report, null, 2));
    if (args.out) {
      const outPath = resolve(args.out);
      await mkdir(dirname(outPath), { recursive: true });
      await writeFile(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
      console.log(`Saved report -> ${outPath}`);
    }
  } finally {
    cdp?.close();
    if (!child.killed) {
      child.kill('SIGTERM');
      await sleep(400);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    await rm(runDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
