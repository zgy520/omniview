// Windows / WebView2 native picker stage probe for the BOOT-03 P0 investigation.
// Node 22+ (global WebSocket); QA only, never packaged.
//
// For each launch of a Release build with an isolated QA identifier:
//   - sends Ctrl+O through the DevTools protocol once the shell is interactive;
//   - the shell records picker stages (see apps/desktop/src-tauri/src/picker_trace.rs,
//     enabled by OMNIVIEW_PICKER_TRACE) and auto-closes the dialog, then prints one JSON
//     line on stderr;
//   - this driver correlates the key-down wall clock with the shell's started_unix_ms
//     anchor and reports the stage breakdown plus P50/P95 over all runs.
//
// Stages are elapsed ms from the shell's command entry. "keydown_to_command_ms" closes the
// shortcut -> IPC gap. The dialog is a native Win32 window outside the WebView, so "editable"
// is confirmed separately in the acceptance run; "dialog_foreground" is the usable proxy here.
//
// Usage:
//   node tests/bench/windows_picker_stages_bench.mjs --identifier <id.qa> --exe <exe>
//        [--runs 10] [--out report.json]
//
// Requires an unused QA identifier ending in ".qa" and no other probe on the debug port.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

const PORT = 19453;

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
if (!args.exe) throw new Error('--exe <exe> is required');
if (!existsSync(args.exe)) throw new Error(`missing executable: ${args.exe}`);
const runs = Number(args.runs ?? 10);
if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('--runs must be a positive integer');

const round2 = (n) => Math.round(n * 100) / 100;
function percentile(values, pct) {
  const ordered = [...values].sort((a, b) => a - b);
  if (ordered.length === 1) return round2(ordered[0]);
  const rank = (Math.max(0, Math.min(100, pct)) / 100) * (ordered.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return lo === hi ? round2(ordered[lo]) : round2(ordered[lo] + (ordered[hi] - ordered[lo]) * (rank - lo));
}

async function portInUse() {
  try {
    await fetch(`http://127.0.0.1:${PORT}/json/version`);
    return true;
  } catch {
    return false;
  }
}

async function launchAndMeasure(exe) {
  // The QA build bakes the DevTools debug port via `additionalBrowserArgs` in its config
  // (`target/picker-p0-qa.conf.json`); this driver only connects to that port and enables the
  // shell picker trace. A fresh WebView2 user-data dir comes from the isolated `.qa` identifier.
  const env = {
    ...process.env,
    OMNIVIEW_PICKER_TRACE: '1',
  };

  const child = spawn(exe, [], { stdio: ['ignore', 'ignore', 'pipe'], env });
  const traceLines = [];
  const traceWaiters = [];
  const rl = createInterface({ input: child.stderr });
  rl.on('line', (line) => {
    if (line.includes('omniview_picker_trace')) {
      if (traceWaiters.length) traceWaiters.shift()(line);
      else traceLines.push(line);
    }
  });
  const nextTrace = () => {
    if (traceLines.length) return Promise.resolve(traceLines.shift());
    return new Promise((resolve) => traceWaiters.push(resolve));
  };

  try {
    // Attach to the WebView2 DevTools target once it is published.
    let page;
    const attachUntil = Date.now() + 30000;
    while (!page && Date.now() < attachUntil) {
      if (child.exitCode !== null) throw new Error(`app exited early with code ${child.exitCode}`);
      try {
        const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
        page = targets.find((t) => t.type === 'page' && t.url.includes('tauri.localhost'));
      } catch {
        /* browser not listening yet */
      }
      if (!page) await sleep(15);
    }
    if (!page) throw new Error('WebView2 page target did not appear within 30 s');

    const ws = new WebSocket(page.webSocketDebuggerUrl);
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
      if (r.error || r.result?.exceptionDetails) {
        throw new Error(JSON.stringify(r.error ?? r.result.exceptionDetails).slice(0, 600));
      }
      return r.result.result.value;
    };

    // Wait until the shell document is the one answering and is interactive.
    const readyUntil = Date.now() + 30000;
    for (;;) {
      try {
        const ready = await evaluate(
          `location.hostname === 'tauri.localhost' && document.readyState !== 'loading'`,
        );
        if (ready) break;
      } catch (err) {
        if (Date.now() > readyUntil) throw err;
      }
      if (Date.now() > readyUntil) throw new Error('the app document did not load');
      await sleep(15);
    }
    await evaluate(`(async () => {
      const until = performance.now() + 30000;
      while (!performance.getEntriesByName('ov:boot:interactive').length) {
        const painted = performance.getEntriesByType('paint').some((p) => p.name === 'first-contentful-paint');
        if (painted && !performance.getEntriesByName('ov:boot:script_start').length && document.querySelector('#root')?.childElementCount) break;
        if (performance.now() > until) throw Error('shell did not become interactive: ' + document.body.innerText.slice(0, 160));
        await new Promise((r) => setTimeout(r, 5));
      }
    })()`);

    // Send Ctrl+O through the DevTools input pipeline; record the key-down wall clock.
    const key = { key: 'o', code: 'KeyO', windowsVirtualKeyCode: 79, nativeVirtualKeyCode: 79, modifiers: 2 };

    const pickOnce = async () => {
      const keydownMs = Date.now();
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
      const traceLine = await Promise.race([nextTrace(), sleep(30000).then(() => null)]);
      if (!traceLine) throw new Error('picker trace line did not arrive within 30 s');
      let trace;
      try {
        trace = JSON.parse(traceLine).omniview_picker_trace;
      } catch {
        throw new Error(`unparsable trace line: ${traceLine.slice(0, 200)}`);
      }
      const stages = { keydown_ms: keydownMs, started_unix_ms: trace.started_unix_ms };
      stages.keydown_to_command_ms = round2(keydownMs - trace.started_unix_ms);
      for (const [name, ms] of trace.stages_ms) stages[name] = ms;
      return stages;
    };

    const first = await pickOnce();
    await sleep(400);
    const reopen = await pickOnce();
    return { first, reopen };
  } finally {
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
    if (child.exitCode === null) {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
  }
}

async function main() {
  if (await portInUse()) throw new Error(`port ${PORT} is in use; another probe may be running`);

  const samples = [];
  for (let i = 0; i < runs; i++) {
    try {
      const { first, reopen } = await launchAndMeasure(resolve(args.exe));
      samples.push({ first, reopen });
      console.log(
        `  Run ${i + 1}/${runs}: first visible=${first.dialog_visible} ms | ` +
          `reopen visible=${reopen.dialog_visible} ms | first return=${first.command_done} ms`,
      );
    } catch (err) {
      console.log(`  Run ${i + 1}/${runs}: FAILED — ${err.message}`);
      if (!samples.length) throw new Error('first run failed; check the QA build and DevTools reachability');
    }
    // Let the single-instance lock and the DevTools port fully release before the next launch.
    await sleep(600);
  }

  const keys = [
    'keydown_to_command_ms',
    'command_entry',
    'blocking_start',
    'plugin_call',
    'dialog_created',
    'dialog_visible',
    'dialog_foreground',
    'plugin_return',
    'converted',
    'command_done',
  ];
  const summary = {};
  for (const phase of ['first', 'reopen']) {
    for (const key of keys) {
      const values = samples.map((s) => s[phase][key]).filter((v) => typeof v === 'number');
      if (values.length) {
        summary[`${phase}_${key}`] = {
          p50: percentile(values, 50),
          p95: percentile(values, 95),
          min: round2(Math.min(...values)),
          max: round2(Math.max(...values)),
        };
      }
    }
  }

  console.log('\n=== Native Picker Stage Summary (P50/P95, ms) ===');
  for (const [key, stats] of Object.entries(summary)) {
    console.log(`  ${key.padEnd(30)} P50 ${String(stats.p50).padStart(8)} | P95 ${String(stats.p95).padStart(8)}`);
  }

  if (args.out) {
    mkdirSync(dirname(resolve(args.out)), { recursive: true });
    writeFileSync(
      resolve(args.out),
      JSON.stringify(
        {
          timestamp_utc: new Date().toISOString(),
          exe: args.exe,
          runs: samples,
          summary,
        },
        null,
        2,
      ),
    );
    console.log(`  Saved report -> ${args.out}`);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
