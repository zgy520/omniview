// Companion to ws03_desktop.py. No browser is launched here. Only operate on the
// two generated test documents on the supervisor's ephemeral loopback endpoint.
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { actions } from '../e2e/support/actions.mjs';

const [mode, portText] = process.argv.slice(2);
const port = Number(portText);
const files = ['utf8_sample.txt', 'gb18030_zh.txt'];
const body = [
  `text(q('main')).includes('OmniView QA UTF-8') && text(q('main')).includes('中文测试')`,
  `text(q('main')).includes('2824') && text(q('main')).includes('简体中文')`,
];

function role(page) {
  if (page.type !== 'page') return null;
  const url = new URL(page.url);
  if (url.hostname !== 'tauri.localhost' || !['http:', 'https:'].includes(url.protocol)) return null;
  const id = url.searchParams.get('windowId');
  if (!id) return 'main';
  return /^win-\d+$/.test(id) && url.searchParams.has('handoffToken') ? 'child' : null;
}

async function connect(which) {
  const list = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(1500), redirect: 'error',
  }).then(r => r.json());
  const targets = list.filter(t => role(t) === which);
  if (targets.length !== 1) throw Error('target_count');
  const url = new URL(targets[0].webSocketDebuggerUrl);
  if (url.protocol !== 'ws:' || url.hostname !== '127.0.0.1' || Number(url.port) !== port) {
    throw Error('unexpected_endpoint');
  }
  const ws = new WebSocket(url);
  await once(ws, 'open', { signal: AbortSignal.timeout(2000) });
  let seq = 0;
  const send = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timeout = setTimeout(() => reject(Error('page_timeout')), 2200);
    ws.onmessage = event => {
      const msg = JSON.parse(event.data);
      if (msg.id !== id) return;
      clearTimeout(timeout);
      if (msg.error) reject(Error('page_command_failed'));
      else resolve(msg.result);
    };
    ws.send(JSON.stringify({ id, method, params }));
  });
  const ui = actions({ send, issues: [] });
  return { ...ui, close: () => ws.close() };
}

async function verify(which, index) {
  const ui = await connect(which);
  const name = files[index];
  try {
    await ui.wait(`all('[role=tab]').length===1 && tab('${name}')?.ariaSelected==='true' && ${body[index]}`,
      'expected tab and decoded body');
    if (mode === 'both') {
      await ui.right(`tab('${name}')`);
      await ui.hit('ctx-toggle-favorite');
      await ui.wait(`!id('file-context-menu')`);
      console.log(`${which}: body verified and favorite requested`);
    } else if (mode === 'survivor') {
      await ui.ctrl('f');
      await ui.wait(`id('text-search-filter-bar')?.contains(active())`);
      await ui.type('2824');
      await ui.wait(`all('main mark').some(e => text(e)==='2824')`, 'real GB search highlight');
      await ui.key('Escape');
      await ui.wait(`!id('text-search-filter-bar') && ${body[1]}`);
      console.log('main: independent search after child close PASS');
    } else {
      await ui.ctrl('w');
      await ui.wait(`visible(q('main h1')) && all('[data-testid=home-favorite-row]').length===2 &&
        ${JSON.stringify(files)}.every(n=>!!find('[data-testid=home-favorite-row]',n))`, 'both saved favorites after restart');
      console.log('main: only survivor restored and both favorites persisted PASS');
    }
  } finally { ui.close(); }
}

if (mode === '--check') {
  const test = url => role({ type: 'page', url });
  if (typeof WebSocket !== 'function' || test('http://tauri.localhost/') !== 'main' ||
      test('http://tauri.localhost/index.html?windowId=win-1&handoffToken=test') !== 'child' ||
      test('http://tauri.localhost/index.html?windowId=win-1') || test('http://other.invalid/')) {
    throw Error('CDP preflight failed');
  }
  console.log('PASS offline: CDP target classification and actions import');
} else {
  if (!['both', 'survivor', 'restart'].includes(mode) || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw Error('Run using the WS-03 supervisor');
  }
  try {
    if (mode === 'both') {
      await verify('child', 0);
      await sleep(350);
    }
    await verify('main', 1);
    await sleep(350);
  } catch (err) {
    console.error('WS-03 page check failed:', mode, err.name);
    process.exitCode = 1;
  }
}
