// A private browser process, never a running desktop or an existing browser profile.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export async function browser() {
  const executable = process.env.OV_E2E_BROWSER || [
    ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean)
      .flatMap(dir => [join(dir, 'Google/Chrome/Application/chrome.exe'), join(dir, 'Microsoft/Edge/Application/msedge.exe')]),
    '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find(path => existsSync(path));
  if (!executable) throw Error('Set OV_E2E_BROWSER to an installed Chrome or Edge executable');
  const profile = await mkdtemp(join(tmpdir(), 'omniview-headless-'));
  const child = spawn(executable, [
    '--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-sync', '--mute-audio', '--lang=en-US', '--disable-extensions', 'about:blank',
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const [, , , input, output] = child.stdio;
  const pending = new Map();
  let id = 0, data = '', sessionId, closed = false;
  const failure = () => {
    closed = true;
    for (const request of pending.values()) request.reject(Error('Headless browser disconnected'));
    pending.clear();
  };
  child.on('error', failure).on('exit', failure);
  input.on('error', failure);
  output.on('error', failure);
  const events = new Map();
  output.setEncoding('utf8');
  output.on('data', chunk => {
    data += chunk;
    let end;
    while ((end = data.indexOf('\0')) >= 0) {
      const msg = JSON.parse(data.slice(0, end));
      data = data.slice(end + 1);
      if (msg.id) {
        const request = pending.get(msg.id);
        if (!request) continue;
        pending.delete(msg.id);
        if (msg.error) request.reject(Error(`${request.method}: ${msg.error.message}`));
        else request.resolve(msg.result);
      } else if (sessionId && sessionId === msg.sessionId) {
        events.get(msg.method)?.(msg.params);
      }
    }
  });
  function send(method, params = {}, session = sessionId) {
    if (closed) return Promise.reject(Error('Headless browser disconnected'));
    const seq = ++id;
    const timeout = setTimeout(() => {
      pending.get(seq)?.reject(Error(`Timed out: ${method}`));
      pending.delete(seq);
    }, method === 'Page.navigate' ? 30000 : 15000);
    return new Promise((resolve, reject) => {
      pending.set(seq, { method, resolve, reject });
      input.write(JSON.stringify({ id: seq, method, params, sessionId: session ?? undefined }) + '\0');
    }).finally(() => clearTimeout(timeout));
  }
  async function close() {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      void send('Browser.close', {}, null).catch(() => {});
      await Promise.race([exited, sleep(3000, null, { ref: false })]);
      if (child.exitCode === null && child.signalCode === null) { child.kill(); await exited; }
    }
    await rm(profile, { force: true, recursive: true, maxRetries: 8, retryDelay: 200 });
  }
  try {
    const { product } = await send('Browser.getVersion');
    const { targetInfos } = await send('Target.getTargets');
    const targetId = targetInfos.find(t => t.type === 'page' && t.url === 'about:blank')?.targetId
      ?? (await send('Target.createTarget', { url: 'about:blank' })).targetId;
    ({ sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }));
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
    return { send, product, close, on: (method, handler) => events.set(method, handler) };
  } catch (error) { await close(); throw error; }
}
