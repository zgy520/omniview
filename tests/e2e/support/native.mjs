// Launches the isolated Windows QA build and drives its real WebView2 windows.
// The normal desktop binary, another checkout's profile and existing browsers are off limits.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { actions } from './actions.mjs';

const root = resolve(import.meta.dirname, '..', '..', '..');
const qa = 'com.omniview.p237.qa';

/** Runs a Python snippet and returns the JSON it prints. */
export function python(code, ...args) {
  const run = spawnSync('python', ['-B', '-X', 'utf8', '-c', code, ...args.map(String)], {
    encoding: 'utf8', cwd: root, windowsHide: true, timeout: 30000,
  });
  if (run.status !== 0) throw Error('Probe failed: ' + run.stderr.trim().split('\n').at(-1));
  return JSON.parse(run.stdout);
}

export async function openNativeQa(browserArgs = '') {
  assert.equal(process.platform, 'win32');
  const target = process.env.OV_NOTES_QA_TARGET ?? 'review-p237';
  assert.match(target, /^review-p\d+$/);
  const exe = join(root, 'target', target, 'release', 'omniview-desktop.exe');
  assert.ok((await readFile(exe)).includes(Buffer.from(qa)), 'Missing isolated QA identifier');
  const local = join(process.env.LOCALAPPDATA, qa);
  const data = join(local, 'data');
  const seed = join(data, 'p237-owned.txt');
  const owner = 'p237 isolated synthetic fixtures, ' + root;
  let created = false;
  try {
    await mkdir(local);
    created = true;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  assert.equal((await lstat(local)).isDirectory(), true);
  if (created) {
    // A nonempty data folder prevents migration from the legacy desktop profile.
    await mkdir(data);
    await writeFile(seed, owner, { flag: 'wx' });
  }
  assert.ok((await lstat(data)).isDirectory() && (await lstat(seed)).isFile());
  assert.ok(await readFile(seed, 'utf8') === owner, 'Foreign QA directory');

  const output = join(root, 'tests', '.generated', target);
  await mkdir(output, { recursive: true });
  const runDir = await mkdtemp(join(output, 'native-'));
  const profile = join(runDir, 'wv');
  await mkdir(profile);
  const report = { started: new Date().toISOString(), results: [] };
  console.log('Evidence', runDir);

  async function connect(url) {
    const socket = new WebSocket(url);
    await once(socket, 'open', { signal: AbortSignal.timeout(3000) });
    let seq = 0;
    const pending = new Map();
    socket.onmessage = ({ data: raw }) => {
      const msg = JSON.parse(raw);
      pending.get(msg.id)?.(msg);
    };
    socket.onclose = () => {
      for (const done of pending.values()) done({ error: { message: 'closed' } });
    };
    const send = (method, params = {}) => new Promise((ok, fail) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        fail(Error('CDP timeout ' + method));
      }, 15000);
      pending.set(id, msg => {
        clearTimeout(timer);
        pending.delete(id);
        if (msg.error) fail(Error(method + ' ' + msg.error.message));
        else ok(msg.result);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
    return { ui: actions({ send, issues: [] }), send, close: () => socket.close() };
  }

  // WebView2 chooses the port. Read it from this launch's private profile only.
  const activePort = join(profile, 'EBWebView', 'DevToolsActivePort');
  async function pages(previous) {
    const info = await readFile(activePort, 'utf8');
    // The preceding process may have left its endpoint in the reused profile.
    const [number, browserPath] = info.split(/\r?\n/);
    const port = Number(number);
    assert.ok(info !== previous && browserPath?.startsWith('/devtools/browser/'));
    assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
    const endpointInfo = async name => (await fetch(`http://127.0.0.1:${port}/json/${name}`, {
      signal: AbortSignal.timeout(700), redirect: 'error',
    })).json();
    const browser = await endpointInfo('version');
    assert.equal(browser.webSocketDebuggerUrl, `ws://127.0.0.1:${port}${browserPath}`);
    return (await endpointInfo('list'))
      .filter(t => t.type === 'page' && /^https?:\/\/tauri\.localhost\//.test(t.url)
        && !t.url.includes('snapshot-overlay')
        && new URL(t.webSocketDebuggerUrl).origin === `ws://127.0.0.1:${port}`)
      .map(t => ({ id: t.id, url: t.webSocketDebuggerUrl }));
  }

  async function attach(child, previous, known = []) {
    const end = Date.now() + 40000;
    while (Date.now() < end) {
      if (child.exitCode !== null) throw Error('Early shell exit ' + child.exitCode);
      const fresh = (await pages(previous).catch(() => [])).filter(p => !known.includes(p.id));
      if (fresh.length === 1) return { ...await connect(fresh[0].url), id: fresh[0].id };
      await sleep(40);
    }
    throw Error('No QA WebView2 target');
  }

  /** `run` ends the app itself when it returns `true`; otherwise File > Quit has to exit cleanly. */
  async function launch(label, files, run) {
    const previous = await readFile(activePort, 'utf8').catch(() => null);
    const start = Date.now();
    const child = spawn(exe, files, {
      cwd: root, stdio: 'ignore', windowsHide: true,
      env: {
        ...process.env, WEBVIEW2_USER_DATA_FOLDER: profile,
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
          `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1 ${browserArgs}`.trim(),
      },
    });
    await once(child, 'spawn');
    const result = { label, passed: false };
    report.results.push(result);
    const open = [];
    const exited = async () => {
      for (let n = 0; n < 200 && child.exitCode === null && child.signalCode === null; n++) await sleep(50);
      return child.exitCode;
    };
    try {
      const app = await attach(child, previous);
      open.push(app);
      const { ui, send } = app;
      result.steps = ui.steps;
      await ui.ready();
      const interactive = await ui.wait("performance.getEntriesByName('ov:boot:interactive')[0]?.startTime");
      result.interactiveMs = Math.round(await ui.read('performance.timeOrigin') + interactive - start);
      result.runtime = (await send('Browser.getVersion')).product;
      // Drafts left by an earlier run are offered about 1.5 s after the start. The banner pushes
      // everything down, and a click aimed before that lands on whatever moved there.
      await ui.wait('performance.now() > 2600', 'the shell has settled', 8000);
      const ended = await run({
        ui, send, result, pid: child.pid, exited,
        running: () => child.exitCode === null && child.signalCode === null,
        kill: async () => { child.kill(); await exited(); await sleep(800); },
        secondWindow: async () => {
          const next = await attach(child, previous, open.map(p => p.id));
          open.push(next);
          await next.ui.ready();
          return next;
        },
      });
      if (!ended) {
        await ui.expect('no outer horizontal overflow', 'document.documentElement.scrollWidth <= innerWidth + 1');
        await quit(ui);
        assert.equal(await exited(), 0, 'graceful quit');
      }
      result.passed = true;
      console.log(label, 'passed', result.interactiveMs, result.memory ?? '');
    } catch (e) {
      result.error = String(e).split('\n')[0].slice(0, 250);
      result.diagnostic = await open[0]?.ui.diagnostic().catch(() => null);
      for (const [n, page] of open.entries()) {
        await screenshot(page.send, `failed-${label}-${n}`).catch(() => {});
      }
      throw e;
    } finally {
      for (const page of open) page.close();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await exited();
      }
      await writeFile(join(runDir, 'report.json'), JSON.stringify(report, null, 2));
      await sleep(300);
    }
  }

  async function quit(ui) {
    await ui.click("q('#root [role=menubar] [role=menuitem]')");
    try {
      await ui.hit('file-menu-quit-btn');
    } catch (e) {
      if (!String(e).includes('closed')) throw e;
    }
  }

  async function screenshot(send, name) {
    const shot = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    await writeFile(join(runDir, name + '.png'), Buffer.from(shot.data, 'base64'));
  }

  return { root, runDir, data, report, launch, quit, screenshot };
}

export async function openNotes(ui) {
  if (!await ui.read("visible(id('notes-canvas-stage'))")) {
    if (!await ui.read("visible(id('home-open-notes-btn'))")) await ui.hit('shell-home-btn');
    await ui.hit('home-open-notes-btn');
  }
  await ui.wait("visible(id('notes-canvas-stage')) && visible(id('canvas-save-status'))");
}
