// Windows / WebView2 startup probe. Node 22+ and Python 3 stdlib; QA only, never packaged.
//
// Measures, for each launch of a Release build with an isolated QA identifier:
//   - process creation -> start of the shell's `run()` and its setup stages (stderr trace,
//     enabled by `OMNIVIEW_BOOT_TRACE`);
//   - first visible top-level window of this launch's PID (Win32, separate from page paints);
//   - process creation -> page navigation start, first paint and first contentful paint;
//   - process creation -> each observed `ov:boot:*` stage, including `interactive`;
//   - process creation -> a completed operation: Ctrl+K opens the command palette and a typed
//     character arrives in its input (includes the automation round trip, reported next to it);
//   - with a file argument: process creation -> first real content of that document.
// A window that is merely visible is not counted as usable, and a skeleton is not content.
//
// Build both variants with an identifier that ends in `.qa`, so they never meet the installed
// app's single-instance lock, profile or documents:
//   pnpm --dir apps/desktop tauri build --no-bundle --config <qa-config.json>
// Usage:
//   node tests/bench/desktop_startup_bench.mjs --identifier <id.qa> --base <exe> [--cand <exe>]
//        [--pairs 10] [--scenarios a,b] [--out report.json]
// The order of the two variants alternates from pair to pair. Scenarios:
//   home               existing settings and recent files, no file argument
//   open_text          started with a text file
//   open_pdf           started with a PDF
//   restore_then_open  a saved three-tab session, started with a fourth file
//   home_new_config    app data deleted before every launch, WebView2 profile kept
//   home_first_run     app data and WebView2 profile both created from nothing
//
// Requires an unused QA identifier. Cleanup only removes the directory created by this run.
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BENCH = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(BENCH, '..', '..');
const GENERATED = join(ROOT, 'tests', '.generated');
const PORT = 19452;
const ALL_SCENARIOS = [
  'home',
  'open_text',
  'open_pdf',
  'restore_then_open',
  'home_new_config',
  'home_first_run',
];

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--') || argv[i + 1] === undefined) {
      throw new Error(`expected "--name value", got: ${argv[i]}`);
    }
    out[argv[i].slice(2)] = argv[i + 1];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.qa$/i.test(args.identifier ?? '')) {
  throw new Error('--identifier must name the isolated QA build and end in ".qa"');
}
if (!args.base) throw new Error('--base <exe> is required');
if (!process.env.LOCALAPPDATA) throw new Error('LOCALAPPDATA is not set');
const variants = [{ label: 'base', exe: resolve(args.base) }];
if (args.cand) variants.push({ label: 'cand', exe: resolve(args.cand) });
for (const v of variants) if (!existsSync(v.exe)) throw new Error(`missing executable: ${v.exe}`);
const pairs = Number(args.pairs ?? 10);
if (!Number.isSafeInteger(pairs) || pairs < 1) throw new Error('--pairs must be a positive integer');
const scenarios = (args.scenarios ?? ALL_SCENARIOS.join(',')).split(',');
for (const s of scenarios) if (!ALL_SCENARIOS.includes(s)) throw new Error(`unknown scenario: ${s}`);

const noDebug = args['no-debug'] === 'true';
let bootWorkDir;
// A new identifier with an empty data dir copies files out of this legacy folder.
// The no-debug path preseeds its own data dir so that copy does not run.
if (!noDebug && existsSync(join(process.env.LOCALAPPDATA, 'com.omniview.app', 'data'))) {
  throw new Error('QA startup requires a Windows profile without legacy OmniView data');
}
const samples = {
  text: join(GENERATED, 'utf8_sample.txt'),
  pdf: join(GENERATED, 'pdfs', 'large_500p.pdf'),
  table: join(GENERATED, 'table_1k.csv'),
  extra: join(GENERATED, 'gb18030_zh.txt'),
};
if (!noDebug) {
  for (const file of Object.values(samples)) {
    if (!existsSync(file)) throw new Error(`missing sample ${file}; run tests/generators/generate_all.py`);
  }
}
const sessionFiles = [samples.text, samples.pdf, samples.table];
const savedSession = {
  open_uris: sessionFiles.map((f) => pathToFileURL(f).href),
  active_uri: pathToFileURL(samples.text).href,
};
const emptySession = { open_uris: [], active_uri: null };

const appDataDir = join(process.env.LOCALAPPDATA, args.identifier);
const round2 = (n) => Math.round(n * 100) / 100;

/** Wall-clock milliseconds, re-anchored on every call site so a long run cannot drift. */
function anchoredClock() {
  const date = Date.now();
  const perf = performance.now();
  return () => date + (performance.now() - perf);
}

async function portInUse() {
  try {
    await fetch(`http://127.0.0.1:${PORT}/json/version`);
    return true;
  } catch {
    return false;
  }
}

function processMemory(pid, profileDir) {
  const quoted = profileDir.replaceAll("'", "''");
  const command = `$p = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -eq ${pid} -or ($_.Name -eq 'msedgewebview2.exe' -and $_.CommandLine -like '*${quoted}*') }); @($p | ForEach-Object { $m = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue; if ($m) { @{ main = ($_.ProcessId -eq ${pid}); ws = $m.WorkingSet64; private = $m.PrivateMemorySize64 } } }) | ConvertTo-Json -Compress`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', command], { encoding: 'utf8' });
  if (result.status !== 0 || !result.stdout.trim()) return null;
  const parsed = JSON.parse(result.stdout);
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const mib = (n) => round2(n / 1048576);
  const main = rows.find((r) => r.main);
  const webview = rows.filter((r) => !r.main);
  if (!main) return null;
  return {
    main_ws_mib: mib(main.ws),
    main_private_mib: mib(main.private),
    webview_ws_mib: mib(webview.reduce((sum, r) => sum + r.ws, 0)),
    webview_processes: webview.length,
  };
}

/**
 * Launches one build and measures it.
 *   files         passed on the command line
 *   freshData     delete the QA app data first
 *   freshProfile  use a new WebView2 profile for this launch only
 *   expectTabs    wait for this many shell tabs
 *   expectViewer  viewer kind the first painted document must have
 *   sampleMemory  sample working sets after three idle seconds
 *   sessionAfter  saved session left behind for the following launch
 */
async function launch(variant, plan) {
  if (await portInUse()) throw new Error(`port ${PORT} is in use; another probe may be running`);
  const profileDir = plan.freshProfile
    ? await mkdtemp(join(workDir, 'wv-fresh-'))
    : join(workDir, `wv-${variant.label}`);
  await mkdir(profileDir, { recursive: true });
  if (plan.freshData) {
    await rm(appDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  let stderr = '';
  const wall = anchoredClock();
  const beforeSpawn = wall();
  const child = spawn(variant.exe, plan.files ?? [], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      OMNIVIEW_BOOT_TRACE: '1',
      WEBVIEW2_USER_DATA_FOLDER: profileDir,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT} --remote-debugging-address=127.0.0.1`,
    },
  });
  const afterSpawn = wall();
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  let ws;
  try {
    // Surface a denied launch through the normal QA cleanup path, before attaching.
    await once(child, 'spawn');
    observer.stdin.write(`${child.pid}\n`);
    const visible = observations.next();
    let page;
    const attachUntil = Date.now() + 30000;
    while (!page && Date.now() < attachUntil) {
      if (child.exitCode !== null) throw new Error(`app exited early with code ${child.exitCode}`);
      try {
        const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
        page = targets.find((t) => t.type === 'page' && t.url.includes('tauri.localhost'));
      } catch {
        // The browser process is not listening yet.
      }
      if (!page) await sleep(15);
    }
    if (!page) throw new Error('WebView2 page target did not appear within 30 s');
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((ok, fail) => {
      ws.onopen = ok;
      ws.onerror = () => fail(new Error('DevTools socket failed'));
    });
    let nextId = 0;
    const pending = new Map();
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    };
    const send = (method, params) =>
      new Promise((ok) => {
        nextId += 1;
        pending.set(nextId, ok);
        ws.send(JSON.stringify({ id: nextId, method, params }));
      });
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        timeout: 60000,
      });
      if (r.error || r.result.exceptionDetails) {
        throw new Error(JSON.stringify(r.error ?? r.result.exceptionDetails).slice(0, 600));
      }
      return r.result.result.value;
    };
    // The target is published before the first navigation commits; retry until the app's
    // document is the one answering.
    const until = Date.now() + 30000;
    for (;;) {
      try {
        if (await evaluate(`location.hostname === 'tauri.localhost' && document.readyState !== 'loading'`)) break;
      } catch (err) {
        if (Date.now() > until) throw err;
      }
      if (Date.now() > until) throw new Error('the app document did not load');
      await sleep(15);
    }

    // A build from before the `ov:boot:*` marks existed is taken as ready once it has painted
    // content into the root; its stage columns are then simply absent from the report.
    await evaluate(`(async () => {
      const until = performance.now() + 30000;
      const has = (name) => performance.getEntriesByName(name).length > 0;
      while (!has('ov:boot:interactive')) {
        const painted = performance.getEntriesByType('paint').some((p) => p.name === 'first-contentful-paint');
        if (painted && !has('ov:boot:script_start') && document.querySelector('#root')?.childElementCount) break;
        if (performance.now() > until) throw Error('shell did not become interactive: ' + document.body.innerText.slice(0, 160));
        await new Promise((r) => setTimeout(r, 5));
      }
    })()`);

    // A real operation: open the command palette from the keyboard and type into it.
    const roundTripStart = performance.now();
    await evaluate('1');
    const roundTripMs = performance.now() - roundTripStart;
    const key = { key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75, nativeVirtualKeyCode: 75, modifiers: 2 };
    const operationSent = wall();
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
    await evaluate(`(async () => {
      const until = performance.now() + 15000;
      while (!document.querySelector('[data-testid="command-palette"] input')) {
        if (performance.now() > until) throw Error('command palette did not open');
        await new Promise((r) => setTimeout(r, 4));
      }
    })()`);
    await send('Input.insertText', { text: 'a' });
    const operationDone = await evaluate(`(async () => {
      const until = performance.now() + 15000;
      for (;;) {
        const input = document.querySelector('[data-testid="command-palette"] input');
        if (input && input.value === 'a') return performance.timeOrigin + performance.now();
        if (performance.now() > until) throw Error('typed character did not reach the palette');
        await new Promise((r) => setTimeout(r, 4));
      }
    })()`);
    const escape = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...escape });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...escape });

    let content = null;
    if (plan.files?.length) {
      content = await evaluate(`(async () => {
        const until = performance.now() + 30000;
        for (;;) {
          const trace = (window.__OV_PERF__?.snapshot() ?? []).find((t) => t.firstContentPaintMs !== null);
          if (trace) {
            return {
              viewer: trace.viewerKind,
              at: performance.timeOrigin + trace.startPerfMs + trace.firstContentPaintMs,
              open_ipc_ms: trace.docOpenIpcMs,
              engine_open_ms: trace.engineOpenMs,
            };
          }
          if (performance.now() > until) throw Error('document content was not painted: ' + document.body.innerText.slice(0, 160));
          await new Promise((r) => setTimeout(r, 5));
        }
      })()`);
      if (plan.expectViewer && content.viewer !== plan.expectViewer) {
        throw new Error(`first painted document is "${content.viewer}", expected "${plan.expectViewer}"`);
      }
    }

    const timeline = await evaluate(`(() => ({
      origin: performance.timeOrigin,
      skew: performance.timeOrigin + performance.now() - Date.now(),
      marks: performance.getEntriesByType('mark').filter((m) => m.name.startsWith('ov:boot:')).map((m) => [m.name.slice(8), m.startTime]),
      paints: performance.getEntriesByType('paint').map((p) => [p.name, p.startTime]),
    }))()`);

    let tabCount = null;
    if (plan.expectTabs) {
      // Restored tabs are added once the launch file is open.
      const tabsUntil = Date.now() + 10000;
      for (;;) {
        tabCount = await evaluate(`document.querySelectorAll('[data-testid="open-tabs-container"] [role="tab"]').length`);
        if (tabCount >= plan.expectTabs || Date.now() > tabsUntil) break;
        await sleep(100);
      }
      if (tabCount !== plan.expectTabs) {
        throw new Error(`expected ${plan.expectTabs} tabs, found ${tabCount}`);
      }
    }

    let memory = null;
    if (plan.sampleMemory) {
      await sleep(3000);
      memory = processMemory(child.pid, profileDir);
    }

    // After measurement, fence pending autosaves from this launch before seeding the next one.
    const saved = await evaluate(`(async () => {
      const before = await window.__TAURI_INTERNALS__.invoke('history_get');
      const next = await window.__TAURI_INTERNALS__.invoke('history_apply', {
        expectedRecentEpoch: before.recent_epoch,
        expectedRestoreEpoch: before.restore_epoch,
        change: { kind: 'set_restore', enabled: true },
      });
      return window.__TAURI_INTERNALS__.invoke('workspace_save', {
        restoreEpoch: next.restore_epoch, seq: next.workspace_seq + 1,
        snapshot: ${JSON.stringify(plan.sessionAfter ?? emptySession)},
      });
    })()`);
    if (saved !== true) throw new Error('QA workspace snapshot was not committed');

    const fromSpawn = (at) => round2(at - beforeSpawn);
    const visibleAt = Number((await visible).value);
    if (!Number.isFinite(visibleAt) || visibleAt < beforeSpawn) {
      throw new Error('no visible QA window for the launched process');
    }
    const row = {
      spawn_call_ms: round2(afterSpawn - beforeSpawn),
      window_visible_ms: fromSpawn(visibleAt),
      page_clock_skew_ms: round2(timeline.skew),
      automation_round_trip_ms: round2(roundTripMs),
      navigation_start_ms: fromSpawn(timeline.origin),
      operation_done_ms: fromSpawn(operationDone),
      operation_latency_ms: round2(operationDone - operationSent),
    };
    for (const [name, at] of timeline.paints) row[`${name.replaceAll('-', '_')}_ms`] = fromSpawn(timeline.origin + at);
    for (const [name, at] of timeline.marks) row[`stage_${name}_ms`] = fromSpawn(timeline.origin + at);
    if (Number.isFinite(row.stage_interactive_ms)) {
      row.navigation_to_interactive_ms = round2(row.stage_interactive_ms - row.navigation_start_ms);
    }
    if (content) {
      row.doc_content_ms = fromSpawn(content.at);
      row.doc_open_ipc_ms = content.open_ipc_ms;
      row.doc_engine_open_ms = content.engine_open_ms;
    }
    if (memory) Object.assign(row, memory);
    const traceLine = stderr.split(/\r?\n/).find((line) => line.includes('omniview_boot_trace'));
    if (traceLine) {
      const trace = JSON.parse(traceLine).omniview_boot_trace;
      row.shell_run_start_ms = fromSpawn(trace.started_unix_ms);
      let total = 0;
      for (const [name, ms] of trace.stages_ms) {
        row[`shell_${name}_ms`] = round2(ms);
        total += ms;
      }
      row.shell_setup_done_ms = round2(row.shell_run_start_ms + total);
      if (Number.isFinite(row.stage_interactive_ms)) {
        row.main_to_interactive_ms = round2(row.stage_interactive_ms - row.shell_run_start_ms);
      }
    }
    return row;
  } finally {
    ws?.close();
    if (child.pid && child.exitCode === null) {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    }
    for (let i = 0; i < 100 && child.pid && child.exitCode === null; i += 1) await sleep(50);
    // The port is released only after the browser process is gone.
    for (let i = 0; i < 100 && (await portInUse()); i += 1) await sleep(50);
    if (plan.freshProfile) {
      await rm(profileDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 300 });
    }
  }
}

function planFor(scenario) {
  switch (scenario) {
    case 'home':
      return { sampleMemory: true };
    case 'open_text':
      return { files: [samples.text], expectViewer: 'text' };
    case 'open_pdf':
      return { files: [samples.pdf], expectViewer: 'pdf' };
    case 'restore_then_open':
      return {
        files: [samples.extra],
        expectViewer: 'text',
        expectTabs: sessionFiles.length + 1,
        sessionAfter: savedSession,
      };
    case 'home_new_config':
      return { freshData: true };
    case 'home_first_run':
      return { freshData: true, freshProfile: true, sampleMemory: true };
    default:
      throw new Error(`unknown scenario: ${scenario}`);
  }
}

function percentile(values, pct) {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const rank = (pct / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return round2(sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo));
}

function summarize(rows) {
  const out = {};
  for (const key of new Set(rows.flatMap((r) => Object.keys(r)))) {
    const values = rows.map((r) => r[key]).filter((v) => typeof v === 'number');
    if (values.length === 0) continue;
    out[key] = {
      n: values.length,
      p50: percentile(values, 50),
      p95: percentile(values, 95),
      min: Math.min(...values),
      max: Math.max(...values),
    };
  }
  return out;
}

function machineInfo() {
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      '(Get-CimInstance Win32_Processor).Name; (Get-CimInstance Win32_OperatingSystem).Caption; (Get-CimInstance Win32_OperatingSystem).BuildNumber',
    ],
    { encoding: 'utf8' },
  );
  const lines = (result.stdout ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return { cpu: lines[0] ?? '', os: lines[1] ?? '', build: lines[2] ?? '' };
}

function parseBootStderr(stderr) {
  let trace = null;
  const pages = [];
  for (const line of stderr.split(/\r?\n/)) {
    if (line.includes('omniview_boot_trace')) trace = JSON.parse(line).omniview_boot_trace;
    else if (line.includes('omniview_boot_page')) pages.push(JSON.parse(line).omniview_boot_page);
  }
  return { trace, pages };
}

// Homepage, existing config, no debug port.
async function runBoot02() {
  const runs = Number(args.runs ?? 10);
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('--runs must be a positive integer');
  const exe = resolve(args.base);
  const machine = machineInfo();
  const profileDir = join(bootWorkDir, 'wv-boot02');
  await mkdir(profileDir, { recursive: true });
  const observer = spawn(
    'python',
    ['-B', '-c', 'from desktop_redline_bench import observe_boot02; observe_boot02()'],
    { cwd: BENCH, stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const observed = createInterface({ input: observer.stdout })[Symbol.asyncIterator]();
  if ((await observed.next()).value !== 'ready') throw new Error('boot observer failed to start');
  const nextObserved = async () => (await observed.next()).value;

  const launch = async (withKeys) => {
    let stderr = '';
    const env = { ...process.env, OMNIVIEW_BOOT_TRACE: '1', WEBVIEW2_USER_DATA_FOLDER: profileDir };
    delete env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS;
    const wall = anchoredClock();
    const beforeSpawn = wall();
    const child = spawn(exe, [], { stdio: ['ignore', 'ignore', 'pipe'], env });
    const afterSpawn = wall();
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    try {
      await once(child, 'spawn');
      observer.stdin.write(`watch ${child.pid}\n`);
      const events = {};
      const windows = (async () => {
        while (!events.visible || !events.webview) {
          const line = await nextObserved();
          if (!line) throw new Error('boot observer closed');
          const [kind, value] = line.split(' ');
          if (value === 'timeout') throw new Error(`${kind} did not appear`);
          events[kind] = Number(value);
        }
      })();
      const traced = (async () => {
        const until = Date.now() + 30000;
        for (;;) {
          const parsed = parseBootStderr(stderr);
          if (parsed.trace && parsed.pages.some((page) => page.name === 'page_load_finished')) return parsed;
          if (child.exitCode !== null) throw new Error(`app exited early with code ${child.exitCode}`);
          if (Date.now() > until) throw new Error('startup trace did not finish');
          await sleep(15);
        }
      })();
      const [, parsed] = await Promise.all([windows, traced]);
      const fromSpawn = (at) => round2(at - beforeSpawn);
      const row = {
        spawn_call_ms: round2(afterSpawn - beforeSpawn),
        window_visible_ms: fromSpawn(events.visible),
        webview_process_ms: fromSpawn(events.webview),
        main_ms: fromSpawn(parsed.trace.started_unix_ms),
      };
      let cursor = row.main_ms;
      for (const [name, delta] of parsed.trace.stages_ms) {
        cursor = round2(cursor + delta);
        row[`at_${name}_ms`] = cursor;
        row[`delta_${name}_ms`] = round2(delta);
      }
      for (const page of parsed.pages) {
        const key = `page_${page.name}_ms`;
        if (row[key] === undefined) row[key] = round2(row.main_ms + page.elapsed_ms);
      }
      if (Number.isFinite(row.page_page_load_finished_ms)) {
        row.main_to_page_finished_ms = round2(row.page_page_load_finished_ms - row.main_ms);
      }
      if (withKeys) {
        observer.stdin.write('keys\n');
        for (;;) {
          const line = await nextObserved();
          if (!line) throw new Error('boot observer closed during keys');
          const [kind, value] = line.split(' ');
          if (kind === 'key_error') {
            row.key_error = value;
            break;
          }
          if (kind === 'shortcut') row.shortcut_sent_ms = fromSpawn(Number(value));
          if (kind === 'char') {
            row.char_accepted_ms = fromSpawn(Number(value));
            row.shortcut_to_char_ms = round2(row.char_accepted_ms - row.shortcut_sent_ms);
            break;
          }
        }
        await sleep(3000);
        Object.assign(row, processMemory(child.pid, profileDir) ?? {});
      }
      return row;
    } finally {
      if (child.pid && child.exitCode === null) {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      }
      for (let i = 0; i < 100 && child.pid && child.exitCode === null; i += 1) await sleep(50);
    }
  };

  const report = {
    started_at: new Date().toISOString(),
    machine,
    identifier: args.identifier,
    exe: exe,
    debug_port: false,
    runs,
    notes: [
      'Times are milliseconds from just before process creation.',
      'No WebView2 debug port. page_load_* comes from the shell. The in-page interactive mark is not readable on this path.',
      'char_accepted_ms is a real Ctrl+K and the character "a" confirmed in the focused edit. shortcut_to_char_ms excludes the wait until a button was exposed.',
      'delta_window_prepare_ms covers title, appearance and window options. delta_window_and_webview_ms covers builder.build(), including the WebView2 environment and controller. Older traces do not isolate that call.',
      'One extra launch samples the main thread and is not part of the ten timed runs.',
    ],
    warmup: null,
    measured: [],
    failures: [],
    key_errors: [],
    stack: null,
  };
  try {
    try {
      report.warmup = await launch(false);
      for (let i = 0; i < runs; i += 1) {
        try {
          const row = await launch(true);
          report.measured.push(row);
          if (row.key_error) report.key_errors.push(row.key_error);
        } catch (err) {
          report.failures.push(String(err.message ?? err).slice(0, 300));
        }
        process.stderr.write(`home: ${i + 1}/${runs}\n`);
      }
      report.summary = summarize(report.measured);
    const sampler = spawn(
      'python',
      ['-B', '-c', 'from desktop_redline_bench import sample_main_thread_until_stop; sample_main_thread_until_stop()'],
      { cwd: BENCH, stdio: ['pipe', 'pipe', 'inherit'] },
    );
    let stackOut = '';
    sampler.stdout.on('data', (chunk) => {
      stackOut += chunk;
    });
    const stackEnv = {
      ...process.env,
      OMNIVIEW_BOOT_TRACE: '1',
      WEBVIEW2_USER_DATA_FOLDER: profileDir,
    };
    delete stackEnv.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS;
    const stackChild = spawn(exe, [], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: stackEnv,
    });
    let stackErr = '';
    stackChild.stderr.setEncoding('utf8');
    stackChild.stderr.on('data', (chunk) => {
      stackErr += chunk;
    });
    try {
      await once(stackChild, 'spawn');
      sampler.stdin.write(`${stackChild.pid}\n`);
      const until = Date.now() + 30000;
      while (!stackErr.includes('omniview_boot_trace') && Date.now() < until) await sleep(15);
      sampler.stdin.write('stop\n');
      sampler.stdin.end();
      if (sampler.exitCode === null) await once(sampler, 'exit');
      const line = stackOut.split(/\r?\n/).find((item) => item.includes('samples'));
      report.stack = line ? JSON.parse(line) : { error: 'no-stack-summary' };
    } finally {
      if (stackChild.pid && stackChild.exitCode === null) {
        spawnSync('taskkill', ['/PID', String(stackChild.pid), '/T', '/F'], { stdio: 'ignore' });
      }
    }
    } catch (err) {
      report.failures.push(String(err.message ?? err).slice(0, 300));
    }
  } finally {
    observer.stdin.write('stop\n');
    observer.stdin.end();
  }
  const summary = report.summary ?? {};
  const keys = [
    'window_visible_ms',
    'webview_process_ms',
    'main_ms',
    'delta_tauri_build_ms',
    'delta_window_prepare_ms',
    'delta_window_and_webview_ms',
    'main_to_page_finished_ms',
    'page_page_load_started_ms',
    'page_page_load_finished_ms',
    'char_accepted_ms',
    'main_ws_mib',
  ];
  const parts = keys.filter((key) => summary[key]).map((key) => `${key} ${summary[key].p50}/${summary[key].p95}`);
  console.log(`home [no-debug] ok=${report.measured.length} failed=${report.failures.length} key_errors=${report.key_errors.length} (p50/p95): ${parts.join(' | ')}`);
  for (const message of report.failures) console.log(`  failure: ${message}`);
  if (report.key_errors.length) console.log(`  key_error: ${report.key_errors[0]} x${report.key_errors.length}`);
  if (report.stack) console.log(`stack samples=${report.stack.samples ?? 0}`);
  if (args.out) {
    await mkdir(dirname(resolve(args.out)), { recursive: true });
    await writeFile(resolve(args.out), JSON.stringify(report, null, 2));
    console.log(`report: ${resolve(args.out)}`);
  }
  return report.failures.length;
}

if (noDebug) {
  let failed = 1;
  try {
    await mkdir(appDataDir);
    // Any file makes the shell skip the legacy-data copy. The warmup launch then creates the config.
    const seededData = join(appDataDir, 'data');
    await mkdir(seededData);
    await writeFile(join(seededData, 'boot02-empty'), '');
    bootWorkDir = await mkdtemp(join(tmpdir(), 'omniview-boot02-'));
    failed = await runBoot02();
  } finally {
    if (bootWorkDir) await rm(bootWorkDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 300 });
    await rm(appDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  process.exit(failed ? 1 : 0);
}

const report = {
  started_at: new Date().toISOString(),
  identifier: args.identifier,
  variants: Object.fromEntries(variants.map((v) => [v.label, v.exe])),
  pairs,
  notes: [
    'Times are milliseconds from just before the process is created; the spawn call itself is spawn_call_ms.',
    'Page times use the page clock and shell times the process clock. page_clock_skew_ms is the page clock minus Date.now() in the same page; the harness clock has 1 ms granularity.',
    'operation_done_ms includes sending the key through the DevTools protocol, bounded by automation_round_trip_ms. operation_latency_ms is key sent -> character in the input.',
    'home_new_config and home_first_run create their data from nothing and are not comparable with the other scenarios.',
    'Remote debugging is enabled in every launch, for both variants alike.',
    'window_visible_ms is the first Win32 observation of a visible top-level window of the new PID; polling starts when spawn returns.',
  ],
  scenarios: {},
};

// Exclusive creation: an existing profile belongs to somebody else, even a QA profile.
await mkdir(appDataDir);
let observer, observations, workDir;
try {
  workDir = await mkdtemp(join(tmpdir(), 'omniview-startup-'));
  // Keep one passive observer ready before timing, so Python startup is never charged to a run.
  observer = spawn('python', ['-B', '-c', 'from desktop_redline_bench import observe_qa_windows; observe_qa_windows()'], {
    cwd: BENCH, stdio: ['pipe', 'pipe', 'inherit'],
  });
  await once(observer, 'spawn');
  observations = createInterface({ input: observer.stdout })[Symbol.asyncIterator]();
  if ((await observations.next()).value !== 'ready') throw new Error('window observer failed to start');
  for (const scenario of scenarios) {
    const plan = planFor(scenario);
    // One unmeasured launch per variant: it warms that variant's WebView2 profile, records the
    // sample files as recent, and leaves the session this scenario starts from.
    for (const variant of variants) {
      await launch(variant, { files: sessionFiles, sessionAfter: plan.sessionAfter });
    }
    const rows = Object.fromEntries(variants.map((v) => [v.label, []]));
    const failures = Object.fromEntries(variants.map((v) => [v.label, []]));
    for (let pair = 0; pair < pairs; pair += 1) {
      const order = pair % 2 === 0 ? variants : [...variants].reverse();
      for (const variant of order) {
        try {
          rows[variant.label].push(await launch(variant, plan));
        } catch (err) {
          failures[variant.label].push(String(err.message ?? err).slice(0, 300));
          // A failed launch may not have left the session the next one needs.
          await launch(variant, { sessionAfter: plan.sessionAfter }).catch(() => {});
        }
      }
      process.stderr.write(`${scenario}: pair ${pair + 1}/${pairs}\n`);
    }
    const entry = { runs: rows, failures, summary: {} };
    for (const variant of variants) entry.summary[variant.label] = summarize(rows[variant.label]);
    if (variants.length === 2 && failures.base.length === 0 && failures.cand.length === 0) {
      // Paired by position: the n-th launch of each variant ran back to back.
      entry.paired_cand_minus_base = {};
      for (const key of Object.keys(entry.summary.base)) {
        const diffs = [];
        for (let i = 0; i < rows.base.length; i += 1) {
          if (typeof rows.base[i][key] === 'number' && typeof rows.cand[i][key] === 'number') {
            diffs.push(rows.cand[i][key] - rows.base[i][key]);
          }
        }
        if (diffs.length > 0) {
          entry.paired_cand_minus_base[key] = {
            n: diffs.length,
            median: percentile(diffs, 50),
            min: round2(Math.min(...diffs)),
            max: round2(Math.max(...diffs)),
            cand_lower: diffs.filter((d) => d < 0).length,
          };
        }
      }
    }
    report.scenarios[scenario] = entry;
  }
} finally {
  observer?.stdin.end();
  if (workDir) await rm(workDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 300 });
  await rm(appDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

const headline = [
  'window_visible_ms',
  'shell_run_start_ms',
  'shell_window_and_webview_ms',
  'main_to_interactive_ms',
  'shell_engine_ms',
  'navigation_start_ms',
  'navigation_to_interactive_ms',
  'first_contentful_paint_ms',
  'stage_interactive_ms',
  'operation_done_ms',
  'doc_content_ms',
  'main_ws_mib',
  'webview_ws_mib',
];
for (const [scenario, entry] of Object.entries(report.scenarios)) {
  for (const [label, summary] of Object.entries(entry.summary)) {
    const parts = headline.filter((k) => summary[k]).map((k) => `${k} ${summary[k].p50}/${summary[k].p95}`);
    console.log(`${scenario} [${label}] ok=${entry.runs[label].length} failed=${entry.failures[label].length} (p50/p95): ${parts.join(' | ')}`);
  }
  for (const [label, list] of Object.entries(entry.failures)) {
    for (const message of list) console.log(`  failure [${label}]: ${message}`);
  }
  const paired = entry.paired_cand_minus_base?.stage_interactive_ms;
  if (paired) console.log(`${scenario} interactive paired delta: ${paired.median} ms, candidate faster ${paired.cand_lower}/${paired.n}`);
}
if (args.out) {
  await mkdir(dirname(resolve(args.out)), { recursive: true });
  await writeFile(resolve(args.out), JSON.stringify(report, null, 2));
  console.log(`report: ${resolve(args.out)}`);
}
