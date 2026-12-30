import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startApp, root, bundle } from './support/app.mjs';
import { checklist, save } from './support/report.mjs';
import { actions } from './support/actions.mjs';
import { workspace } from './suites/workspace.mjs';
import { explorer } from './suites/explorer.mjs';
import { text } from './suites/text.mjs';
import { readers } from './suites/readers.mjs';
import { desktop } from './suites/desktop.mjs';
import { windows } from './suites/windows.mjs';
import { phase2 } from './suites/phase2.mjs';
import { excerpts } from './suites/excerpts.mjs';
import { canvas } from './suites/canvas.mjs';

const journeys = [...workspace, ...explorer, ...text, ...readers, ...desktop, ...windows, ...phase2, ...excerpts, ...canvas];
const selected = process.argv.slice(2);
const repeats = Number(process.env.OV_E2E_REPEAT ?? 1);
if (!Number.isInteger(repeats) || repeats<1 || repeats>30) throw Error('OV_E2E_REPEAT must be 1..30');
const scenarios = journeys.filter(test => selected.length ? selected.includes(test.name) : !test.heavy || process.env.OV_E2E_HEAVY === '1');
if (!scenarios.length || selected.some(name => !journeys.some(test => test.name === name))) throw Error('Unknown journey');
const out = join(root, 'tests/.generated/e2e');
await mkdir(out, { recursive: true });
const report = { started: new Date().toISOString(), mode: 'headless-browser + Rust contract bridge', results: [], checklist: await checklist(root) };
report.fullSuite = !selected.length;
report.excluded = journeys.filter(test => !scenarios.includes(test)).map(test => test.name);
report.directoryEntries = Number(process.env.OV_E2E_ROWS ?? 450);
report.plannedJourneys = scenarios.length * repeats;
for (const test of journeys) {
  for (const key of test.checks) if (!report.checklist.some(check => check.key === key)) throw Error(`Unknown QA check ${key}`);
}
const files = await bundle();
// Write the plan first so even a killed run cannot leave a previous green report in place.
await save(out, report);
for (const test of Array.from({length: repeats}, () => scenarios).flat()) {
  let app, ui;
  const result = { name: test.name, checks: test.checks, status: 'blocked' };
  report.results.push(result);
  try {
    // A busy machine can miss the startup deadline before the journey has begun. Only that is
    // tried again, and the report says so. A journey that fails has failed.
    for (let attempt = 0; !app; attempt++) {
      try {
        app = await startApp(files, test.handoffMode);
      } catch (error) {
        if (attempt === 2) throw error;
        (result.startupRetries ??= []).push(error.message?.split('\n')[0]);
        await sleep(15000);
      }
    }
    if (test.handoffMode) result.handoff = app.handoff;
    report.browser = app.product;
    ui = actions(app);
    result.steps = ui.steps;
    result.metricsMs = ui.metrics;
    await ui.ready();
    ui.metrics.navigationToInteractive = await ui.wait(`performance.getEntriesByName('ov:boot:interactive')[0]?.startTime`);
    const start = performance.now();
    await test.run(ui, app);
    await ui.expect('no horizontal window overflow', `document.documentElement.scrollWidth <= innerWidth`);
    if (app.issues.length) throw Error(app.issues[0]);
    result.elapsedMs = Math.round(performance.now() - start);
    result.status = 'passed';
  } catch (error) {
    if (app) result.status = 'failed';
    result.error = !app ? 'Headless browser or bridge startup blocked'
      : error.code ?? error.message?.split('\n')[0] ?? 'Unknown journey failure';
    if (!app) console.error(error.message?.split('\n')[0]);
    if (ui) console.error(app.handoff, await ui.diagnostic().catch(() => null));
    process.exitCode = 1;
  } finally {
    try { await app?.close(); } catch {
      result.status = 'failed';
      result.error ??= 'QA cleanup failed';
      process.exitCode = 1;
    }
    console.log(result.status, test.name, result.error ?? result.elapsedMs,
      ...(result.startupRetries ? [`startup retried: ${result.startupRetries.join('; ')}`] : []));
  }
  await save(out, report);
  if (!app) break;
}
console.log(report.summary, report.timingsMs);
