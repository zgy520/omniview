// Test-only Node process plumbing. Kept outside browser TS so no @types/node dependency is needed.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export async function startRustContractBridge(target = 'core', cwd = resolve(process.cwd(), '../..')) {
  const desktop = target === 'desktop';
  const child = spawn('cargo', [
    'run', '--quiet', '-p', desktop ? 'omniview-desktop' : 'omniview-wiring', '--features', 'ipc-contract',
    '--example', desktop ? 'ipc_desktop_contract' : 'ipc_contract', '--', '--serve',
  ], { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  let sequence = 0;
  let fixtures;
  const pending = new Map();
  let readyResolve;
  let readyReject;
  const ready = new Promise((resolveReady, rejectReady) => { readyResolve = resolveReady; readyReject = rejectReady; });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  const failPending = error => {
    readyReject(error);
    for (const p of pending.values()) p.reject(error);
    pending.clear();
  };
  const exited = new Promise((resolveExit, rejectExit) => {
    const fail = error => { failPending(error); rejectExit(error); };
    child.once('error', fail);
    child.once('exit', code => {
      if (code !== 0 || !fixtures || pending.size) fail(new Error(`IPC runner exited ${code}: ${stderr}`));
      else resolveExit();
    });
  });
  void exited.catch(() => {});
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    try {
      const message = JSON.parse(line);
      if (message.ready) { fixtures = message.fixtures; readyResolve(); return; }
      const p = pending.get(message.id);
      if (!p) throw new Error(`Unexpected IPC response id ${message.id}`);
      pending.delete(message.id);
      if (message.ok) p.resolve(message.value); else p.reject(message.error);
    } catch (error) { failPending(error); }
  });
  // A broken runner must fail promptly rather than leave the test worker waiting for stdin.
  const timer = setTimeout(() => { failPending(new Error(`IPC runner startup timeout: ${stderr}`)); child.kill(); }, 150_000);
  try { await ready; } finally { clearTimeout(timer); }
  return {
    fixtures,
    async editorFrame(command, data) {
      const frame = randomUUID();
      const path = fileURLToPath(new URL(`cache/editor-${frame}`, fixtures.unicode));
      await writeFile(path, data, { flag: 'wx' });
      try {
        await this.request(command, { frame });
        const result = await readFile(path);
        return result.buffer.slice(result.byteOffset, result.byteOffset + result.byteLength);
      } finally {
        await unlink(path);
      }
    },
    request(command, args) {
      return new Promise((resolveRequest, rejectRequest) => {
        const id = ++sequence;
        pending.set(id, { resolve: resolveRequest, reject: rejectRequest });
        child.stdin.write(`${JSON.stringify({ id, command, args })}\n`);
      });
    },
    async close() { child.stdin.end(); await exited; },
  };
}
