import { existsSync, watch } from 'node:fs';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { startRustContractBridge } from '../../../apps/desktop/src/__tests__/support/rustContractBridge.mjs';
import { browser } from './browser.mjs';

export const root = fileURLToPath(new URL('../../../', import.meta.url));
const origin = 'http://tauri.localhost';

// Build once in memory; never serve a stale dist or disturb a running Vite session.
export async function bundle() {
  const desktop = join(root, 'apps/desktop');
  const require = createRequire(join(desktop, 'package.json'));
  const vite = pathToFileURL(require.resolve('vite/package.json'));
  const { build } = await import(new URL('./dist/node/index.js', vite));
  const built = await build({ root: desktop, logLevel: 'error', build: { write: false } });
  const files = new Map(built.output.map(item => [item.fileName, item.type === 'chunk' ? item.code : item.source]));
  files.set('favicon.svg', await readFile(join(desktop, 'public/favicon.svg')));
  return files;
}

// Installed only in a new headless page. Replace native shell boundaries, not the UI,
// document providers, storage, search jobs or renderer. No local HTTP listener.
function shell() {
  if (window !== top || location.origin !== 'http://tauri.localhost') return;
  // Start each clean profile in a deterministic supported locale. Preferences on
  // subsequent engine restarts still come from the real SQLite database.
  Object.defineProperty(navigator, 'languages', { value: ['en'] });
  // Keep clipboard writes inside this document. Verify actual decoded clipboard bytes,
  // not the renderer toast or a successful command return.
  window.qaCopies = [];
  Object.defineProperty(navigator, 'clipboard', { value: {
    async write(items) {
      for (const item of items) {
        if (item.types.includes('text/plain')) {
          window.qaCopies.push({ text: await (await item.getType('text/plain')).text() });
          continue;
        }
        const blob = await item.getType('image/png');
        const bitmap = await createImageBitmap(blob);
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        ctx.drawImage(bitmap,0,0,256,128);
        const pixels = ctx.getImageData(0,0,256,128).data;
        window.qaCopies.push({ width:bitmap.width, height:bitmap.height, mime:blob.type,
          ink:pixels.some((value,i) => i%4===0 && value < 128) });
        bitmap.close();
      }
    },
    async writeText(value) { window.qaCopies.push({ text:value }); },
  } });
  // Sample the prepared surfaces at the OS print boundary, never launch a system dialog.
  window.print = () => {
    window.qaPrint = [...document.querySelectorAll('[data-ov-print-root]')].map(e => e.textContent);
    window.dispatchEvent(new Event('afterprint'));
  };
  const callbacks = new Map(), subscriptions = new Map();
  let seq = 0;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (_, id) => subscriptions.delete(id) };
  window.__TAURI_INTERNALS__ = {
    transformCallback(fn) { callbacks.set(++seq, fn); return seq; },
    unregisterCallback(id) { callbacks.delete(id); },
    async invoke(command, args = {}, options = {}) {
      if (command.startsWith('editor_') && args instanceof Uint8Array) {
        const reply = await fetch('/qa-editor/' + command, { method: 'POST', body: args });
        if (!reply.ok) throw await reply.json();
        return reply.arrayBuffer();
      }
      if (command === 'snapshot_save_to_dir_uri') {
        // Same boundary as the shell: raw PNG bytes in, address of the written file out.
        const started = performance.now();
        const blob = new Blob([args], { type: 'image/png' });
        const bitmap = await createImageBitmap(blob);
        const { width, height } = bitmap;
        try {
          window.qaInspectPng?.(bitmap);
        } finally {
          bitmap.close();
        }
        const name = decodeURIComponent(options.headers['x-omniview-file-name']);
        const data = await new Promise(done => {
          const reader = new FileReader();
          reader.onload = () => done(reader.result);
          reader.readAsDataURL(blob);
        });
        window.qaPng = { name, width, height, data, bridgeMs: performance.now() - started };
        return decodeURIComponent(options.headers['x-omniview-dir-uri']).replace(/\/?$/, '/') + encodeURIComponent(name);
      }
      // The shell takes raw bytes. The bridge speaks JSON, so they are listed for the host side.
      if (command === 'notes_ingest_attachment') {
        const header = name => decodeURIComponent(options.headers['x-omniview-' + name]);
        args = { pageId: header('page-id'), mime: header('mime'), bytes: [...args] };
      }
      if (command === 'plugin:event|listen') {
        subscriptions.set(args.handler, args.event);
        return args.handler;
      }
      if (command === 'plugin:event|unlisten') { subscriptions.delete(args.eventId); return; }
      if (command === 'doc_open_ephemeral') {
        const data = new Uint8Array(args);
        const end = 4 + new DataView(data.buffer).getUint32(0, true);
        const header = JSON.parse(new TextDecoder().decode(data.subarray(4, end)));
        if (header.is_image || data.length - end > 8192) throw Error('Expected a small text sample');
        args = { name: header.name, text: new TextDecoder().decode(data.subarray(end)) };
      }
      const reply = await fetch('/qa-invoke', { method: 'POST', body: JSON.stringify({ command, args }) });
      const payload = await reply.json();
      if (!reply.ok) throw payload;
      return payload;
    },
  };
  window.dispatchQaEvents = (topic, events) => {
    for (const [id, event] of subscriptions) {
      if (event !== topic) continue;
      for (const payload of events) callbacks.get(id)?.({ event, id, payload });
    }
  };
}

export async function startApp(files, handoffMode) {
  const bridge = await startRustContractBridge('core', root);
  const base = new URL('.', bridge.fixtures.unicode);
  const dir = fileURLToPath(base);
  const issues = [], calls = new Map(), watches = new Map();
  let eventDrains = 0;
  let pasted = null;
  let osFileClipboard = null;
  let picker, tab, poll, stopping = false, generation = 0, launchFiles = [];
  let desktop, child, childId;
  const childRequests = new Set();
  const handoff = [];
  async function deliver(page, topic, events) {
    const response = await page.send('Runtime.evaluate', {
      expression: `window.dispatchQaEvents?.(${JSON.stringify(topic)},${JSON.stringify(events)})`,
    });
    if (response.exceptionDetails) throw Error('Page event listener failed');
  }
  let updateStatus = 'unsupported';
  const native = new Set(['tray_set_labels', 'tray_destroy', 'tray_defer_quit', 'remote_image_revoke_doc', 'window_close']);
  async function invoke(command, args, page) {
    calls.set(command, (calls.get(command) ?? 0) + 1);
    const windowId = page === tab ? 'main' : childId;
    if (desktop && command === 'workspace_save') {
      const merged = await desktop.request('contract.save_window', {windowId, save: args});
      return merged ? bridge.request(command, merged) : false;
    }
    if (desktop && command === 'window_close' && page === child) {
      const { docs, save } = await desktop.request('contract.destroy_window', {windowId});
      for (const docId of docs) await bridge.request('doc_close', {docId});
      if (save) await bridge.request('workspace_save', save);
      return null;
    }
    if (handoffMode && ['window_claim_tab','window_detach_tab','window_take_handoff_payload',
      'window_accept_handoff','window_rollback_handoff'].includes(command)) {
      const from = page === tab ? 'main' : 'child';
      handoff.push(`${from}:${command}`);
      if (command === 'window_accept_handoff' && handoffMode === 'accept-rejected') {
        throw { code: 'INTERNAL_ERROR' };
      }
      const reply = await desktop.request(command, args);
      if (command === 'window_detach_tab') {
        if (handoffMode === 'build-failure') {
          await desktop.request('window_rollback_handoff', { token: reply.token });
          handoff.push('host:build-failure');
          throw { code: 'INTERNAL_ERROR' };
        }
        childId = reply.target_window_id;
        child = await createPage();
        const query = new URLSearchParams({ windowId: reply.target_window_id, handoffToken: reply.token });
        // Do not await a page load inside a request: the new page makes its own IPC calls.
        void child.send('Page.navigate', { url: `${origin}/index.html?${query}` }).catch(() => issues.push('Child navigation failed'));
      }
      if (command === 'window_take_handoff_payload' && handoffMode === 'missing-payload') return null;
      if (command === 'window_accept_handoff') {
        await deliver(tab, 'omniview://window-handoff-committed', [reply]);
        handoff.push('host:delivered');
      }
      if (command === 'window_rollback_handoff' && reply) handoff.push('host:rolled-back');
      return reply;
    }
    if (native.has(command)) return null;
    if (command === 'window_request_quit' || command === 'window_report_quit_ready') return false;
    if (command === 'explorer_write_os_file_clipboard') {
      const uris = Array.isArray(args.uris) ? args.uris : [];
      for (const uri of uris) {
        if (!new URL(uri).href.startsWith(base.href)) throw Error('Outside QA fixture root');
      }
      osFileClipboard = uris.length ? { mode: args.isCut ? 'cut' : 'copy', uris: [...uris] } : null;
      return null;
    }
    if (command === 'explorer_read_os_file_clipboard') {
      if (!osFileClipboard) return null;
      const live = osFileClipboard.uris.filter((u) => {
        try { return existsSync(fileURLToPath(u)); } catch { return false; }
      });
      return live.length ? { mode: osFileClipboard.mode, uris: live } : null;
    }
    if (command === 'explorer_pasted_location') return pasted;
    // The shell's folder watch, on the same real files (its Win32 side has its own tests).
    if (command === 'explorer_watch_directory') {
      if (!new URL(args.uri).href.startsWith(base.href)) return false;
      let settle;
      const watcher = watch(fileURLToPath(args.uri), () => {
        clearTimeout(settle);
        settle = setTimeout(() => {
          if (!stopping) void deliver(page, 'omniview://directory-changed', [args.watchId]).catch(() => {});
        }, 100);
      });
      watcher.on('error', () => watcher.close());
      // Ids start over after a restart. An orphaned watcher keeps this process alive.
      watches.get(args.watchId)?.close();
      watches.set(args.watchId, watcher);
      return true;
    }
    if (command === 'explorer_unwatch_directory') {
      watches.get(args.watchId)?.close();
      watches.delete(args.watchId);
      return null;
    }
    if (command === 'take_launch_file_uris') return launchFiles.splice(0);
    if (command === 'pick_file_uris' || command === 'pick_file_uri' || command === 'pick_directory_uri' || command === 'editor_pick_save_uri' || command === 'notes_pick_export_ovnote_uri') {
      if (!picker || picker.command !== command) throw Error(`Unexpected picker ${command}`);
      const { answer } = picker;
      picker = undefined;
      return answer;
    }
    if (command === 'snapshot_hotkey_status') return { enabled: false, registered: false, supported: false };
    if (command === 'window_claim_tab') return 1;
    if (command === 'window_check_write_guard') return true;
    if (command === 'window_update_demand') {
      const demand = desktop ? await desktop.request(command, args)
        : { focused_doc_id: args.focusedDocId, visible_doc_ids: args.visibleDocIds };
      await bridge.request('doc_set_active', { docId: demand.focused_doc_id, visibleDocIds: demand.visible_doc_ids });
      return demand;
    }
    if (command === 'app_check_update') {
      if (updateStatus === 'offline') throw { code: 'INTERNAL_ERROR' };
      return { status: updateStatus, latest_version: '99.0.1', published_at: '2026-12-21T00:00:00Z',
        release_url: 'https://github.com/zgy520/omniview/releases/tag/v99.0.1', notes_excerpt: 'Local QA sample' };
    }
    if (command === 'doc_open_ephemeral') return bridge.request('contract.paste_text', args);
    if (command === 'notes_ingest_attachment') {
      // Same check, hash and library as raw bytes: both end in the engine's managed store.
      const file = join(dir, `ingest-${calls.get(command)}.bin`);
      await writeFile(file, Buffer.from(args.bytes));
      try {
        return await bridge.request('notes_ingest_file_uri',
          { pageId: args.pageId, uri: pathToFileURL(file).href, mode: 'managed', mime: args.mime });
      } finally { await unlink(file); }
    }
    if (!/^(doc_|explorer_|fs_|history_|prefs_|notes_|editor_)[a-z_]+$|^(workspace_save|request_cancel|provider_invoke|domain_invoke|plugin_status|ad_slot_config|entitlement_status)$/.test(command)) {
      throw Error(`Unsupported native action: ${command}`);
    }
    const checkUris = [args.uri, args.rootUri, args.parentUri, args.targetUri, args.destDirUri, args.outputUri, args.outputDirUri, ...(Array.isArray(args.uris) ? args.uris : [])];
    for (const uri of checkUris) {
      if (uri && !new URL(uri).href.startsWith(base.href)) {
        // Miller columns can ask for ancestors beyond the test drive. Do not enumerate them.
        if (command === 'explorer_snapshot_open') throw { code: 'PERMISSION_DENIED' };
        throw Error('Outside QA fixture root');
      }
    }
    const value = await bridge.request(command, args);
    if (desktop && command === 'doc_open') {
      const bound = await desktop.request('contract.bind_window_doc', {windowId, docId: value.doc_id});
      if (!bound) throw Error('Window binding failed');
    }
    return value;
  }

  async function route(page, frameId, { request, requestId, frameId: frame }) {
    const url = new URL(request.url);
    function respond(mime, bytes, responseCode = 200) {
      // Fetch.fulfillRequest uses CDP's mandated wire encoding only on the private pipe.
      return page.send('Fetch.fulfillRequest', { requestId, responseCode, body: Buffer.from(bytes).toString('base64'),
        responseHeaders: [
          { name: 'Content-Type', value: mime }, { name: 'Cache-Control', value: 'no-store' },
          { name: 'Access-Control-Allow-Origin', value: origin },
        ],
      });
    }
    try {
      if (url.origin === origin && /^\/qa-editor\/editor_[a-z_]+$/.test(url.pathname) && request.method === 'POST' && frame === frameId) {
        const command = url.pathname.split('/').pop();
        // CDP represents binary POST entries as base64 on its private pipe.
        const raw = Buffer.concat(request.postDataEntries.map(e => Buffer.from(e.bytes, 'base64')));
        const info = JSON.parse(raw.toString('utf8', 8, 8 + raw.readUInt32LE(4)));
        for (const uri of [info.uri, info.targetUri]) {
          if (uri && !new URL(uri).href.startsWith(base.href)) throw Error('Outside QA fixture root');
        }
        calls.set(command, (calls.get(command) ?? 0) + 1);
        return respond('application/octet-stream', await bridge.editorFrame(command, raw));
      }
      if (url.origin === origin && url.pathname === '/qa-invoke' && request.method === 'POST' && frame === frameId) {
        const { command, args } = JSON.parse(request.postData);
        const result = await invoke(command, args, page);
        if (desktop && command === 'window_close' && page === child) {
          // Don't let finishChildClose disconnect CDP before the final IPC reply.
          await respond('application/json', JSON.stringify(result ?? null));
          handoff.push('host:child-closed');
          return;
        }
        return respond('application/json', JSON.stringify(result ?? null));
      }
      if (url.origin === origin && /^\/(?:index\.html|favicon\.svg|assets\/[\w.-]+\.(?:js|css))?$/.test(url.pathname)) {
        const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
        const mime = { js: 'text/javascript', css: 'text/css', html: 'text/html', svg: 'image/svg+xml' }[file.split('.').pop()];
        if (!files.has(file)) throw Error('Unknown frontend resource');
        return respond(mime + '; charset=utf-8', files.get(file));
      }
      if (['http://omniview-asset.localhost', 'http://omniview-epub.localhost'].includes(url.origin)) {
        const { mime, name } = await bridge.request('contract.stage_asset', {
          path: url.pathname, query: url.search.slice(1), epub: url.hostname === 'omniview-epub.localhost',
        });
        const file = join(dir, 'cache', name);
        let bytes;
        try { bytes = await readFile(file); } finally { await unlink(file); }
        return respond(mime, bytes);
      }
      throw Error('Unexpected request outside the QA page');
    } catch (error) {
      if (error instanceof Error) issues.push(error.code ?? 'QA request failed');
      return respond('application/json', JSON.stringify({ code: error.code ?? 'INTERNAL_ERROR', params: error.params ?? {} }), 409);
    }
  }
  async function pump() {
    if (stopping) return;
    const page = generation;
    try {
      const { events } = await bridge.request('contract.take_events', {});
      if (events.length && !stopping && page === generation) {
        await Promise.all([tab, child].filter(Boolean).map(page => deliver(page, 'omniview://engine-event', events)));
      }
      eventDrains++;
    } catch { if (!stopping && page === generation) issues.push('Engine event transport failed'); }
    if (!stopping) poll = setTimeout(pump, 60);
  }
  async function navigate() {
    await tab.send('Page.navigate', { url: origin + '/' });
  }
  async function close() {
    stopping = true;
    clearTimeout(poll);
    for (const watcher of watches.values()) watcher.close();
    try { await Promise.all([tab?.close(), child?.close()]); }
    finally { await Promise.all([bridge.close(), desktop?.close()]); }
  }
  async function createPage() {
    const page = await browser();
    try {
      await configurePage(page);
      return page;
    } catch (error) {
      await page.close();
      throw error;
    }
  }
  async function configurePage(page) {
    const frameId = (await page.send('Page.getFrameTree')).frameTree.frame.id;
    page.on('Runtime.exceptionThrown', (ev) => {
      const desc = ev?.exceptionDetails?.exception?.description || ev?.exceptionDetails?.text || 'Uncaught page exception';
      issues.push(`Uncaught page exception: ${desc.split('\n')[0]}`);
    });
    page.on('Runtime.consoleAPICalled', event => {
      if (event.type === 'error') issues.push(`Page console error: ${event.args?.map(a => a.value ?? a.description ?? '').join(' ').slice(0, 180)}`);
    });
    page.on('Fetch.requestPaused', event => {
      const task = route(page, frameId, event).catch(error => {
        if (!stopping && !/Invalid InterceptionId|Invalid requestId/.test(error.message)) issues.push(`QA transport failed: ${error.message}`);
      });
      if (page === child) {
        childRequests.add(task);
        void task.finally(() => childRequests.delete(task));
      }
    });
    await page.send('Fetch.enable', { patterns: [{ urlPattern: 'http*' }] });
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${shell})()` });
  }
  try {
    // Cargo startup/compilation must not consume the user-facing handoff deadline.
    if (handoffMode) desktop = await startRustContractBridge('desktop', root);
    tab = await createPage();
    await navigate();
    void pump();
    return {
      ...tab, close, issues, calls, dir,
      handoff, get child() { return child && { ...child, issues }; },
      async finishChildClose() {
        if (!handoff.includes('host:child-closed')) throw Error('Premature child shutdown');
        const previous = child;
        // Other IPC calls can outlive the close reply. Stop the page producing
        // requests and drain their responses before detaching its CDP session.
        await previous.send('Page.navigate', { url: 'about:blank' });
        await Promise.all(childRequests);
        child = undefined;
        generation++;
        await previous.close();
      },
      get eventDrains() { return eventDrains; },
      simulateUpdate(status) { updateStatus = status; },
      fixture: name => bridge.fixtures[name] ?? new URL(name, base).href,
      paste(uri) { pasted = uri; },
      pick(command, answer) { if (picker) throw Error('Previous picker was not used'); picker = { command, answer }; },
      async restart(names = []) {
        generation++;
        await tab.send('Page.navigate', { url: 'about:blank' });
        if (desktop) {
          await desktop.close();
          desktop = await startRustContractBridge('desktop', root);
        }
        await bridge.request('contract.restart_engine', {});
        launchFiles = names.map(name => this.fixture(name));
        generation++;
        await navigate();
      },
    };
  } catch (error) { await close(); throw error; }
}
