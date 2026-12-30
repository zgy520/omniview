// Real Windows release exercise. See README.md for the isolated build command.
// The normal desktop binary, another checkout's profile and existing browsers are off limits.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { actions } from './support/actions.mjs';

assert.equal(process.platform, 'win32');
const root = resolve(import.meta.dirname, '..', '..');
const qa = 'com.omniview.p237.qa';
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
const stamp = 'p237-' + Date.now();
const file = join(runDir, stamp + '.txt');
await writeFile(file, '\uFEFFfirst line\r\n第二行\r\n', { flag: 'wx' });
const report = { started: new Date().toISOString(), results: [] };
console.log('Evidence', runDir);

function mem(pid) {
  const code = [
    'import sys,json',
    'sys.path.insert(0, "tests/bench")',
    'import desktop_redline_bench as bench',
    'pid=int(sys.argv[1])',
    'main = bench._process_memory_mb(pid)',
    'wv = [bench._process_memory_mb(c) for c,n in bench._descendant_pids(pid) if n.lower()=="msedgewebview2.exe"]',
    'print(json.dumps(dict(mainWs=main[0],mainPrivate=main[1],webviewCount=len(wv),webviewSumWs=round(sum(x[0] for x in wv if x),2))))'
  ].join('\n');
  const s = spawnSync('python', ['-B', '-c', code, String(pid)], {
    encoding: 'utf8', cwd: root, windowsHide: true, timeout: 10000,
  });
  if (s.status !== 0) throw Error('The memory probe failed');
  return JSON.parse(s.stdout);
}

// WebView2 chooses the port. Read it from this launch's private profile only.
const activePort = join(profile, 'EBWebView', 'DevToolsActivePort');
async function attach(child, previous) {
  const end = Date.now() + 20000;
  let url;
  do {
    if (child.exitCode !== null) throw Error('Early shell exit ' + child.exitCode);
    try {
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
      const pages = (await endpointInfo('list')).filter(t =>
        t.type === 'page' && /^https?:\/\/tauri\.localhost\//.test(t.url));
      if (pages.length === 1) {
        const endpoint = new URL(pages[0].webSocketDebuggerUrl);
        if (endpoint.origin === `ws://127.0.0.1:${port}`) url = endpoint;
      }
    } catch { /* WebView may still be creating its profile. */ }
    if (!url) await sleep(40);
  } while (!url && Date.now() < end);
  if (!url) throw Error('No QA WebView2 target');
  const socket = new WebSocket(url);
  await once(socket, 'open', { signal: AbortSignal.timeout(3000) });
  let seq = 0;
  const pending = new Map();
  socket.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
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
    }, 5000);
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

async function launch(label, files, run) {
  const previous = await readFile(activePort, 'utf8').catch(() => null);
  const start = Date.now();
  const child = spawn(exe, files, {
    cwd: root, stdio: 'ignore', windowsHide: true,
    env: {
      ...process.env, WEBVIEW2_USER_DATA_FOLDER: profile,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=0 --remote-debugging-address=127.0.0.1',
    },
  });
  await once(child, 'spawn');
  const result = { label, passed: false };
  report.results.push(result);
  let app;
  try {
    app = await attach(child, previous);
    const { ui, send } = app;
    result.steps = ui.steps;
    await ui.ready();
    const interactive = await ui.wait("performance.getEntriesByName('ov:boot:interactive')[0]?.startTime");
    result.interactiveMs = Math.round(await ui.read('performance.timeOrigin') + interactive - start);
    result.runtime = (await send('Browser.getVersion')).product;
    await run({ ui, send, result, sample: () => mem(child.pid) });
    await ui.expect('no outer horizontal overflow', 'document.documentElement.scrollWidth <= innerWidth + 1');
    await ui.click("q('#root [role=menubar] [role=menuitem]')");
    try {
      await ui.hit('file-menu-quit-btn');
    } catch (e) {
      if (!String(e).includes('closed')) throw e;
    }
    for (let n = 0; n < 150 && child.exitCode === null; n++) await sleep(50);
    assert.equal(child.exitCode, 0, 'graceful quit');
    result.passed = true;
    console.log(label, 'passed', result.interactiveMs, result.memory);
  } catch (e) {
    result.error = String(e).split('\n')[0].slice(0, 250);
    result.diagnostic = await app?.ui.diagnostic().catch(() => null);
    throw e;
  } finally {
    app?.close();
    if (child.exitCode === null) {
      child.kill();
      for (let n = 0; n < 80 && child.exitCode === null; n++) await sleep(25);
    }
    await writeFile(join(runDir, 'report.json'), JSON.stringify(report, null, 2));
    await sleep(300);
  }
}

async function compose(ui, send) {
  await send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
  await ui.type('中');
}
async function notes(ui) {
  if (!await ui.read("visible(id('notes-canvas-stage'))")) {
    if (!await ui.read("visible(id('home-open-notes-btn'))")) await ui.hit('shell-home-btn');
    await ui.hit('home-open-notes-btn');
  }
  await ui.wait("visible(id('notes-canvas-stage')) && visible(id('canvas-save-status'))");
}
async function screenshot(send, name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  await writeFile(join(runDir, name + '.png'), Buffer.from(data, 'base64'));
}

await launch('home', [], async ({ ui, result, sample }) => {
  if (!await ui.read("visible(id('home-open-notes-btn'))")) await ui.hit('shell-home-btn');
  await ui.expect('home opens', "visible(id('home-open-notes-btn'))");
  await sleep(3000);
  result.memory = sample();
});
const expected = '\uFEFF' + stamp + '\r\n第二行 🌱中';
await launch('editor-canvas', [file], async ({ ui, send, result, sample }) => {
  await ui.expect('launch argument opens text', "visible(id('log-line-0')) && text(id('log-line-0')).includes('first line')", 12000);
  await ui.ctrl('e');
  await ui.expect('editable buffer receives focus', "visible(q('.cm-content')) && active()===q('.cm-content')");
  await ui.ctrl('a');
  await ui.type(stamp + '\n第二行 🌱');
  await compose(ui, send);
  await ui.expect('Chinese composition replaces pinyin and preserves the emoji', "all('.cm-line').at(-1).textContent==='第二行 🌱中'");
  await ui.ctrl('s');
  for (let n = 0; n < 100; n++) {
    if ((await readFile(file, 'utf8').catch(() => null)) === expected) break;
    await sleep(50);
  }
  assert.equal(await readFile(file, 'utf8'), expected, 'exact BOM, CRLF and edited bytes');
  ui.steps.push('disk exact UTF-8 BOM + CRLF round trip');
  await ui.expect('no pending editor save', "!id('titlebar-dirty-dot') && !visible(id('editor-save-error'))");
  await ui.expect('saved byte count matches disk',
    `text(id('editor-cursor-info')).match(/\\d+/g)?.at(-1) === '${Buffer.byteLength(expected)}'`);
  await screenshot(send, 'editor');
  result.editorMemory = sample();
  await notes(ui);
  if (await ui.read("!!id('canvas-block-text')")) {
    await ui.hit('notes-pages-add-btn');
    await ui.wait("!id('canvas-block-text') && visible(id('canvas-save-status'))");
  }
  await ui.wait("!id('titlebar-dirty-dot')");
  const saved = await ui.read("text(id('canvas-save-status'))");
  await ui.hit('canvas-add-text-btn');
  await ui.wait("active()===id('canvas-block-textarea')");
  await ui.type(stamp);
  await ui.paste(' old');
  await ui.ctrl('z');
  const content = value => `id('canvas-block-textarea').textContent === ${JSON.stringify(value)}`;
  await ui.expect('undo returns to note prefix', content(stamp));
  await ui.type(' new');
  await ui.ctrl('y');
  await ui.expect('abandoned branch stays discarded', content(stamp + ' new'));
  await ui.ctrl('z');
  await ui.ctrl('y');
  await compose(ui, send);
  await ui.expect('composition after redo is exact', content(stamp + ' new中'));
  await ui.key('Escape');
  await ui.ctrl('s');
  await ui.expect('committed canvas is saved', `!id('titlebar-dirty-dot') && !visible(id('canvas-notice-error'))
    && text(id('canvas-save-status')) === ${JSON.stringify(saved)}`);
  await screenshot(send, 'canvas');
  await ui.hit('notes-pages-add-btn');
  await ui.wait("!id('canvas-block-text') && visible(id('canvas-save-status'))");
  await ui.hit('notes-notebook-search-input');
  await ui.type(stamp);
  await ui.hit('notes-notebook-search-hit');
  await ui.expect('opens target page', `text(id('canvas-richtext-rendered')).includes(${JSON.stringify(stamp)})`);
  await ui.expect('centers target', `(() => {
    const b=id('canvas-block-text').getBoundingClientRect(), s=id('notes-canvas-stage').getBoundingClientRect();
    return Math.hypot(b.left+b.width/2-s.left-s.width/2,b.top+b.height/2-s.top-s.height/2)<2;
  })()`);
  await screenshot(send, 'jump');
  await ui.hit('notes-notebook-search-input');
  await ui.key('Escape');
  await ui.expect('escape clears sidebar', "id('notes-notebook-search-input').value===''");
  await sleep(1000);
  result.memory = sample();
});
await launch('restart', [], async ({ ui, result, sample }) => {
  await notes(ui);
  await ui.expect('saved note survives normal quit and relaunch',
    `all('[data-testid=canvas-richtext-rendered]').some(n => text(n) === ${JSON.stringify(stamp + ' new中')})`, 12000);
  assert.equal(await readFile(file, 'utf8'), expected);
  result.memory = sample();
});
console.log('Verified', report.results.length, 'Windows app launches');
