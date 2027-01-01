// Exercise of the editor checks P2-73 to P2-75 in docs/manual-qa.md, one start of the app each.
// Uses synthetic files only. The system clipboard is replaced inside the page and never touched;
// composed input comes from the browser's own IME entry points, not from an installed IME.
// On the Windows release build:
//   $env:OV_NOTES_QA_TARGET='review-p275'; node tests/e2e/editor-desktop.mjs [case ...]
// In a headless browser with the real engine, without the shell around it (no system dialogs,
// and leaving the window is only announced to the page):
//   node tests/e2e/editor-desktop.mjs --headless [case ...]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { actions } from './support/actions.mjs';
import { bundle, root, startApp } from './support/app.mjs';
import { openNativeQa, python } from './support/native.mjs';

const headless = process.argv.includes('--headless');
const qa = headless ? await openHeadlessQa() : await openNativeQa();
const { runDir, screenshot } = qa;
const stamp = 'p275-' + Date.now();
const only = process.argv.slice(2).filter(arg => arg !== '--headless');
const failed = [];

async function openHeadlessQa() {
  const output = join(root, 'tests/.generated/editor-headless');
  await mkdir(output, { recursive: true });
  const runDir = await mkdtemp(join(output, 'run-'));
  const files = await bundle();
  const report = { started: new Date().toISOString(), mode: 'headless', results: [] };
  console.log('Evidence', runDir);
  async function screenshot(send, name) {
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(runDir, name + '.png'), Buffer.from(shot.data, 'base64'));
  }
  async function launch(label, paths, run) {
    const result = { label, passed: false };
    report.results.push(result);
    const app = await startApp(files);
    const ui = actions(app);
    result.steps = ui.steps;
    result.runtime = app.product;
    try {
      await ui.ready();
      // The engine behind the page may only read its own sandbox.
      dir = app.dir;
      for (const path of paths) await writeFile(pathOf(path), await readFile(join(runDir, path)), { flag: 'wx' });
      await ui.open(...paths);
      await run({ ui, send: app.send, result, app });
      await ui.expect('no outer horizontal overflow', 'document.documentElement.scrollWidth <= innerWidth + 1');
      if (app.issues.length) throw Error(app.issues[0]);
      result.passed = true;
      console.log(label, 'passed');
    } catch (error) {
      result.error = String(error).split('\n')[0].slice(0, 250);
      await screenshot(app.send, 'failed-' + label).catch(() => {});
      throw error;
    } finally {
      dir = runDir;
      await app.close().catch(() => {});
    }
  }
  return { runDir, report, screenshot, launch };
}

const V = "q('.cm-content').cmTile.root.view";
const DOC = `${V}.state.doc.toString()`;
const DIRTY = "visible(id('titlebar-dirty-dot'))";
const TOP_LINE = `(() => { const v = ${V}; return v.state.doc.lineAt(v.lineBlockAtHeight(v.scrollDOM.scrollTop + 2).from).number; })()`;
const LINE = `${V}.state.doc.lineAt(${V}.state.selection.main.head).number`;
const json = JSON.stringify;

var dir = runDir;
function pathOf(name) {
  return join(dir, name.startsWith('p275-') ? name : `${stamp}-${name}`);
}
const disk = name => readFile(pathOf(name), 'utf8');

async function onDisk(name, expected, label) {
  for (let n = 0; n < 100 && await disk(name) !== expected; n++) await sleep(50);
  assert.equal(await disk(name), expected, label);
}

/** One check of the list: its files, and what a person would do with them. */
async function check(name, files, run) {
  if (only.length && !only.includes(name)) return;
  // The same name may be used by several checks.
  await rm(pathOf('other.ts'), { force: true });
  for (const [file, content] of Object.entries(files)) await writeFile(pathOf(file), content, { flag: 'wx' });
  const names = Object.keys(files).map(file => `${stamp}-${file}`);
  try {
    await qa.launch(name, headless ? names : names.map(pathOf), async context => {
      const { ui, send } = context;
      for (const file of Object.keys(files)) await ui.wait(`!!tab(${json(`${stamp}-${file}`)})`, `${file} opened`, 15000);
      const user = {
        ...context,
        go: async file => {
          const target = `tab(${json(`${stamp}-${file}`)})`;
          // Right after a start the strip may still be scrolling to the newest tab.
          for (let attempt = 0; attempt < 3; attempt++) {
            await ui.click(target);
            await sleep(900);
            if (await ui.read(`${target}.ariaSelected === 'true'`)) return;
            ui.steps.push('the tab strip moved under the click');
          }
          throw Error(`${file} was not selected`);
        },
        edit: async file => {
          await user.go(file);
          // In a tab that is being edited already, the shortcut would leave the editor.
          if (await ui.read("visible(q('.cm-content'))")) await ui.read(`(${V}.focus(), true)`);
          else await ui.ctrl('e');
          await ui.wait("visible(q('.cm-content')) && active() === q('.cm-content')", `${file} in the editor`, 15000);
          await sleep(500);
        },
        doc: () => ui.read(DOC),
        /** Puts the caret where a click would, by text instead of pixels. */
        caret: async (before, after = '') => {
          const at = (await user.doc()).indexOf(before + after);
          assert.ok(at >= 0, `caret target ${before}${after}`);
          await ui.read(`(() => { const v = ${V}; v.dispatch({ selection: { anchor: ${at + before.length} }, scrollIntoView: true }); v.focus(); return true; })()`);
        },
        type: async text => { for (const ch of text) { await ui.type(ch); await sleep(15); } },
        compose: async (steps, text) => {
          for (const step of steps) {
            await send('Input.imeSetComposition', { text: step, selectionStart: step.length, selectionEnd: step.length });
            await sleep(40);
          }
          await send('Input.insertText', { text });
          await sleep(60);
        },
        setting: async (toggle, on) => {
          await ui.ctrl(',');
          await ui.click("id('settings-category-editor_canvas')");
          await ui.wait(`visible(id('${toggle}'))`);
          if (await ui.read(`id('${toggle}').checked`) !== on) await ui.click(`id('${toggle}')`);
          await ui.wait(`id('${toggle}').checked === ${on}`);
          await ui.key('Escape');
          await ui.wait(`!visible(id('${toggle}'))`);
          ui.steps.push(`${toggle}: ${on}`);
        },
        save: async file => {
          const expected = await user.doc();
          await ui.ctrl('s');
          await ui.wait(`!${DIRTY}`, 'saved', 10000);
          return [await disk(file), expected];
        },
        /** Time from each typed character to the next painted frame. */
        latency: async (text, pause = 30) => {
          await ui.read(`(() => { window.qaLag = []; window.qaOn ??= document.addEventListener('beforeinput', () => {
            const t = performance.now(); requestAnimationFrame(() => { const c = new MessageChannel();
              c.port1.onmessage = () => window.qaLag.push(performance.now() - t); c.port2.postMessage(0); }); }, true) ?? true; return true; })()`);
          for (const ch of text) { await ui.type(ch); await sleep(pause); }
          await sleep(200);
          const lag = (await ui.read('window.qaLag')).sort((a, b) => a - b);
          assert.ok(lag.length >= text.length * 0.9, `painted ${lag.length} of ${text.length} characters`);
          return { p50: Math.round(lag[lag.length >> 1]), p95: Math.round(lag[Math.floor(lag.length * 0.95)]), max: Math.round(lag.at(-1)) };
        },
        fakeClipboard: () => ui.read(`(() => { let value = ''; const fake = {
          writeText: async text => { value = text; }, readText: async () => value };
          ${headless ? 'Object.assign(navigator.clipboard, fake)' : "Object.defineProperty(navigator, 'clipboard', { configurable: true, value: fake })"}; return true; })()`),
        /** Leaves the window and comes back the way the taskbar does it. */
        away: async meanwhile => {
          if (headless) {
            await meanwhile();
            await ui.read("(window.dispatchEvent(new Event('focus')), true)");
            await sleep(900);
            return;
          }
          show(context.pid, 6);
          await ui.wait("document.visibilityState === 'hidden'", 'window minimized', 5000).catch(() => ui.steps.push('stayed visible while minimized'));
          await meanwhile();
          show(context.pid, 9);
          await ui.wait("document.visibilityState === 'visible'", 'window restored', 5000);
          await sleep(900);
        },
      };
      await run(user);
      if (headless) return true;
      // Most checks leave unsaved text behind, and quitting has to ask about it.
      await ui.expect('no outer horizontal overflow', 'document.documentElement.scrollWidth <= innerWidth + 1');
      const unsaved = await ui.read(`!!q('[role=tab] [data-testid*=dirty]') || ${DIRTY}`);
      await qa.quit(ui);
      for (let n = 0; n < 60 && context.running(); n++) {
        if (await ui.read("visible(id('dirty-close-dialog'))").catch(() => false)) {
          ui.steps.push('asked about unsaved text on quitting');
          await ui.hit('dirty-close-discard').catch(error => { if (!String(error).includes('closed')) throw error; });
          break;
        }
        await sleep(50);
      }
      assert.equal(await context.exited(), 0, `quits cleanly (unsaved: ${unsaved})`);
      return true;
    });
  } catch (error) {
    failed.push(name);
    console.log(name, 'FAILED', String(error).split('\n').slice(0, 6).join(' | ').slice(0, 900));
  }
  if (!headless) await closeTabs();
}

/** Tabs of earlier runs come back with every start. They would crowd the strip and slow it down. */
async function closeTabs() {
  await qa.launch('close-tabs', [], async ({ ui }) => {
    for (let round = 0; round < 6 && await ui.read("!!q('[role=tab]')"); round++) {
      // A single tab offers only "close". A menu also closes when the window loses the focus, as
      // it may while someone uses the computer.
      const command = await ui.read("all('[role=tab]').length") > 1 ? 'ctx-close-all' : 'ctx-close-tab';
      await ui.right("all('[role=tab]').findLast(visible)").then(() => ui.hit(command)).catch(() => {});
      await sleep(1500);
    }
    await ui.expect('no tabs are left', "!q('[role=tab]')");
  }).catch(error => console.log('housekeeping failed', String(error).split('\n')[0]));
}

/** ShowWindow on the visible top-level windows of this one process. */
function show(pid, command) {
  python(`
import ctypes, sys
from ctypes import wintypes
u = ctypes.WinDLL("user32")
pid, cmd = int(sys.argv[1]), int(sys.argv[2])
P = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
u.GetWindowTextLengthW.argtypes = u.IsWindowVisible.argtypes = [wintypes.HWND]
u.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
def each(h, _):
    owner = wintypes.DWORD(); u.GetWindowThreadProcessId(h, ctypes.byref(owner))
    if owner.value == pid and u.IsWindowVisible(h) and u.GetWindowTextLengthW(h): u.ShowWindow(h, cmd)
    return True
u.EnumWindows(P(each), 0)
print("true")`, pid, command);
}

/**
 * Cancels the system's Save As dialog of this one process. It opens in whatever folder the user
 * last saved to, so a test must never confirm it.
 */
function cancelSaveDialog(pid) {
  python(`
import ctypes, sys, time
from ctypes import wintypes
u = ctypes.WinDLL("user32")
pid = int(sys.argv[1])
P = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
u.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
u.IsWindowVisible.argtypes = [wintypes.HWND]
def dialog():
    found = []
    def each(h, _):
        owner = wintypes.DWORD(); u.GetWindowThreadProcessId(wintypes.HWND(h), ctypes.byref(owner))
        name = ctypes.create_unicode_buffer(64); u.GetClassNameW(wintypes.HWND(h), name, 64)
        if owner.value == pid and name.value == "#32770" and u.IsWindowVisible(h): found.append(h)
        return True
    u.EnumWindows(P(each), 0)
    return found[0] if found else None
end = time.time() + 15
while time.time() < end and not dialog(): time.sleep(0.1)
assert dialog(), "no save dialog"
time.sleep(0.6)
u.PostMessageW(dialog(), 0x0111, 2, 0)
while time.time() < end and dialog(): time.sleep(0.1)
assert not dialog(), "dialog still open"
print("true")`, pid);
}

// ---------------------------------------------------------------- P2-73
if (!headless) {
  await closeTabs();
  for (let n = 1; n <= 5; n++) {
    await qa.launch(`idle-${n}`, [], async ({ result, pid }) => {
      await sleep(3000);
      // Working sets in MiB. Those of WebView2 share pages with each other.
      result.memory = python(`
import sys, json
sys.path.insert(0, "tests/bench")
import desktop_redline_bench as bench
pid = int(sys.argv[1])
main = bench._process_memory_mb(pid)
views = [bench._process_memory_mb(c) for c, n in bench._descendant_pids(pid) if n.lower() == "msedgewebview2.exe"]
print(json.dumps(dict(mainWs=main[0], mainPrivate=main[1], webviewSumWs=round(sum(v[0] for v in views if v), 1))))`, pid);
    });
  }
}

const SCRIPT = '#!/bin/sh\n# 安装依赖\necho `date` *.tmp\n- x\n';
await check('73-1-code-as-written', {
  'a.sh': SCRIPT, 'b.java': '/**\n * Entry `x`\n */\nclass A { int a = b * c * d; }\n', 'c.csv': '# id,name\n1,*a*\n', 'd.log': '# start\n* `ok` **done**\n',
  'e.md': '# Title\n\n**bold**\n', 'f.txt': '# Title\n\n**bold**\n',
}, async ({ ui, edit, doc, send }) => {
  const shown = "all('.cm-line').map(e => e.textContent).join('\\n')";
  for (const file of ['a.sh', 'b.java', 'c.csv', 'd.log']) {
    await edit(file);
    assert.equal(await ui.read(shown), await doc(), file);
    await ui.expect(`${file}: fixed-width, no formatting tools`, "getComputedStyle(q('.cm-content')).fontFamily.includes('monospace') && !id('editor-format-bar')");
    if (file === 'a.sh') await screenshot(send, 'code');
  }
  for (const file of ['e.md', 'f.txt']) {
    await edit(file);
    await ui.expect(`${file}: formatted view`, "!!id('editor-format-bar') && text(q('.ov-cm-fmt-h1')) === 'Title' && text(q('.ov-cm-fmt-bold')) === 'bold'");
  }
  await ui.ctrl('n');
  await ui.expect('a new draft has the formatted view', `!!id('editor-format-bar') && ${DOC} === ''`);
});

const TABLE = 'intro\n\n| 名称 | 数量 |\n| :--- | ---: |\n| a | 1 |\n| b | 2 | 备注 |\n\nend\n';
await check('73-2-table-cell-only', { 't.md': TABLE }, async ({ ui, edit, doc, compose, save, fakeClipboard, send }) => {
  const row = async n => (await doc()).split('\n')[n];
  const cell = "id('editor-live-table-cell-0-0')";
  await edit('t.md');
  await ui.click(cell);
  await ui.key('End');
  await compose(['ping', "ping'guo"], '苹果');
  assert.equal(await row(4), '| a苹果 | 1 |', 'composed text reaches the cell once');
  await ui.expect('the cell keeps the focus', `active() === ${cell} && active().value === 'a苹果'`);
  await ui.ctrl('a');
  await ui.hit('editor-fmt-bold-btn');
  assert.equal(await row(4), '| **a苹果** | 1 |', 'bold');
  await ui.hit('editor-fmt-link-btn');
  await ui.hit('editor-fmt-link-url');
  await ui.ctrl('a');
  await ui.type('https://a.test');
  await ui.hit('editor-fmt-link-confirm');
  assert.match(await row(4), /\[a苹果\]\(https:\/\/a\.test\).* \| 1 \|$/, 'link');
  await fakeClipboard();
  const other = "id('editor-live-table-cell-1-1')";
  await ui.click(other);
  await ui.ctrl('a');
  await ui.right(other);
  await ui.hit('editor-ctx-cut');
  await ui.wait(`${other}.value === ''`, 'cut leaves the cell');
  await ui.right(other);
  await ui.hit('editor-ctx-paste');
  await ui.expect('cut and paste stay in the cell', `${other}.value === '2'`);
  const [saved, expected] = await save('t.md');
  assert.equal(saved, expected);
  const lines = saved.split('\n');
  assert.equal(lines[3], '| :--- | ---: |', 'alignment');
  assert.equal(lines[5], '| b | 2 | 备注 |', 'surplus cell');
  assert.ok(saved.startsWith('intro\n\n| 名称 | 数量 |') && saved.endsWith('\n\nend\n'));
  await ui.hit('editor-live-table-add-row');
  await ui.hit('editor-live-table-add-col');
  await ui.hit('editor-live-table-del-col');
  await ui.hit('editor-live-table-del-row');
  await screenshot(send, 'table');
  let steps = 0;
  while (await doc() !== TABLE && steps < 25) { await ui.hit('editor-undo-btn'); steps += 1; }
  assert.equal(await doc(), TABLE, 'undo leads back to the original');
  ui.steps.push(`${steps} undo steps`);
});

// The stamp makes it a new text for the app, which remembers where each one was last read.
const LONG = Array.from({ length: 1200 }, (_, i) => `const v${i + 1} = ${i + 1};`).join('\n') + `\n// ${stamp}`;
await check('73-3-position', { 'long.ts': LONG, 'other.ts': 'other' }, async ({ ui, send, go, type, doc }) => {
  await go('long.ts');
  const at = await ui.point("id('log-line-3')");
  for (let i = 0; i < 8; i++) { await send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...at, deltaX: 0, deltaY: 800 }); await sleep(120); }
  await sleep(600);
  const reading = await ui.read(`(() => { const first = q('[data-testid^="log-line-"]'); const top = first.parentElement.parentElement.getBoundingClientRect().top - 2;
    return Number(/const v(\\d+)/.exec(all('[data-testid^="log-line-"]').find(e => e.getBoundingClientRect().top >= top).textContent)[1]); })()`);
  assert.ok(reading > 60, `scrolled to ${reading}`);
  await ui.ctrl('e');
  await ui.wait("visible(q('.cm-content')) && active() === q('.cm-content')", 'editor', 15000);
  await sleep(500);
  const opened = await ui.read(TOP_LINE);
  assert.ok(Math.abs(opened - reading) <= 2, `reader at ${reading}, editor at ${opened}`);
  ui.steps.push(`reader line ${reading}, editor line ${opened}`);

  const wheel = await ui.point("q('.cm-content .cm-line:nth-child(12)')");
  for (let i = 0; i < 5; i++) { await send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...wheel, deltaX: 0, deltaY: 500 }); await sleep(100); }
  await ui.click("all('.cm-line')[Math.floor(all('.cm-line').length / 2)]");
  await ui.key('End');
  await type(' // note');
  const state = `({ top: Math.round(q('.cm-scroller').scrollTop), line: ${LINE}, undo: !id('editor-undo-btn').disabled })`;
  const before = await ui.read(state);
  await go('other.ts');
  await go('long.ts');
  await ui.wait("visible(q('.cm-content'))");
  await sleep(400);
  const after = await ui.read(state);
  assert.ok(Math.abs(after.top - before.top) <= 2 && after.line === before.line && after.undo, json({ before, after }));
  await ui.hit('shell-split-toggle-btn');
  await sleep(1500);
  await screenshot(send, 'split');
  const split = await ui.read(`q('.cm-content') ? ${state} : null`);
  ui.steps.push('split ' + json(split));
  await ui.hit('shell-split-toggle-btn');
  await sleep(1200);
  if (!await ui.read("visible(q('.cm-content'))")) await go('long.ts');
  const back = await ui.read(state);
  assert.ok(Math.abs(back.top - before.top) <= 40 && back.line === before.line, 'after split view ' + json({ before, split, back }));
  await ui.hit('editor-undo-btn');
  assert.equal(await doc(), LONG, 'undo history survived');
});

await check('73-4-trim-on-save', { 'trim.ts': LONG }, async ({ ui, edit, type, caret, doc, setting }) => {
  await setting('settings-editor-autosave-toggle', false);
  await setting('settings-editor-trim-ws-toggle', true);
  await edit('trim.ts');
  await caret('const v700 = 700;');
  await ui.type('   ');
  await sleep(300);
  const state = `({ top: Math.round(q('.cm-scroller').scrollTop), line: ${LINE} })`;
  const before = await ui.read(state);
  await ui.ctrl('s');
  await ui.wait(`!${DIRTY}`, 'saved');
  const after = await ui.read(state);
  assert.ok(Math.abs(after.top - before.top) <= 2 && after.line === before.line && before.line === 700, json({ before, after }));
  assert.equal(await disk('trim.ts'), LONG, 'only the spaces went');
  await setting('settings-editor-autosave-toggle', true);
  await ui.click("q('.cm-activeLine')");
  await ui.key('End');
  await type(' foo ');
  await sleep(3200);
  assert.ok((await doc()).includes('const v700 = 700; foo \n'), 'the space just typed is still there');
  await type('bar');
  await onDisk('trim.ts', LONG.replace('const v700 = 700;', 'const v700 = 700; foo bar'), 'saved by itself');
  await setting('settings-editor-trim-ws-toggle', false);
  await setting('settings-editor-autosave-toggle', false);
});

await check('73-5-autosave-on-leaving', { 'auto.ts': 'start', 'clash.ts': 'start', 'other.ts': 'other' }, async ({ ui, edit, go, type, setting, doc, send }) => {
  await setting('settings-editor-autosave-toggle', true);
  await edit('auto.ts');
  await ui.key('End', 2);
  await type(' edited');
  await ui.click(`tab('${stamp}-other.ts')`);
  await onDisk('auto.ts', 'start edited', 'written although the tab was left');
  await go('auto.ts');
  await ui.expect('saved, and can still be undone', `!${DIRTY} && !id('editor-undo-btn').disabled`);

  await edit('clash.ts');
  await ui.key('End', 2);
  await type(' mine');
  await writeFile(pathOf('clash.ts'), 'from another program');
  await ui.click(`tab('${stamp}-other.ts')`);
  await sleep(3000);
  assert.equal(await disk('clash.ts'), 'from another program', 'not overwritten');
  await go('clash.ts');
  await ui.expect('the conflict is shown after returning', "text(id('editor-conflict-modal')).includes('from another program')", 8000);
  await screenshot(send, 'autosave-conflict');
  await ui.hit('editor-conflict-cancel');
  assert.equal(await doc(), 'start mine');
  await setting('settings-editor-autosave-toggle', false);
  await ui.click("q('.cm-line')");
  await ui.ctrl('s');
  await ui.hit('editor-conflict-force-overwrite');
  await onDisk('clash.ts', 'start mine', 'overwritten once confirmed');
});

await check('73-6-backspace', { 'b.md': '12. 内容\n\ntext\n\n```sh\necho 1\n# 注释\n```\n\n# 标题\n' }, async ({ ui, edit, caret, doc }) => {
  await edit('b.md');
  await caret('12', '. 内容');
  await ui.key('Backspace');
  assert.ok((await doc()).startsWith('1. 内容\n'), 'one digit');
  await caret('echo 1\n', '# 注释');
  await ui.key('Backspace');
  assert.ok((await doc()).includes('echo 1# 注释\n```'), 'joins the line above inside code');
  await caret('\n# ', '标题');
  await ui.key('Backspace');
  assert.ok((await doc()).endsWith('```\n\n标题\n'), 'the heading becomes text');
});

// ---------------------------------------------------------------- P2-74

let big = '';
for (let i = 0; big.length < 8 * 1024 * 1024; i++) big += `  {"id": ${i}, "name": "user ${i}", "tags": ["a","b"]},\n`;
big += 'needle 一\nneedle 二\n';
await check('74-1-large-find', { 'big.txt': big }, async ({ ui, edit, latency, result, send, doc }) => {
  const count = "text(id('editor-search-count'))";
  await edit('big.txt');
  await ui.ctrl('f');
  await ui.hit('editor-search-input');
  const started = performance.now();
  result.findTyping = await latency('needle', 60);
  await ui.expect('found at the far end', `${count} === '1 / 2' && text(q('.cm-searchMatch-selected')) === 'needle'`, 5000);
  result.findAnsweredMs = Math.round(performance.now() - started);
  await screenshot(send, 'large-find');
  for (const [key, mods, want] of [['Enter', 0, '2 / 2'], ['Enter', 0, '1 / 2'], ['Enter', 8, '2 / 2'], ['Enter', 8, '1 / 2']]) {
    await ui.key(key, mods);
    await ui.expect(`${mods ? 'Shift+' : ''}${key} → ${want}`, `${count} === '${want}'`);
  }
  await ui.read(`(${V}.focus(), true)`);
  for (const [mods, want] of [[0, '2 / 2'], [0, '1 / 2'], [8, '2 / 2']]) {
    await ui.key('F3', mods);
    await ui.expect(`${mods ? 'Shift+' : ''}F3 → ${want}`, `${count} === '${want}'`);
  }
  await ui.hit('editor-search-input');
  await ui.ctrl('a');
  result.absentTyping = await latency('zzqx', 60);
  await ui.expect('nothing found', `${count} === '0 / 0'`, 5000);
  await ui.read(`(() => { const v = ${V}; v.dispatch({ selection: { anchor: 0 }, scrollIntoView: true }); v.focus(); return true; })()`);
  result.typingWithFindOpen = await latency('zzqx typed here', 40);
  await ui.expect('counted again after typing', `${count}.endsWith('/ 1')`, 5000);
  assert.ok((await doc()).startsWith('zzqx typed here'));
  for (const name of ['findTyping', 'absentTyping', 'typingWithFindOpen']) assert.ok(result[name].p95 < 120, name + json(result[name]));
});

await check('74-2-find-and-replace', { 'r.txt': '苹果 Apple apple applesauce\n单价 12 元，共 345 元\n苹果 苹果\n', 's.ts': 'x x\nx y\n' }, async ({ ui, edit, doc, compose, send, save }) => {
  const count = "text(id('editor-search-count'))";
  const fill = async (field, value) => { await ui.hit(`editor-${field}-input`); await ui.ctrl('a'); await ui.key('Backspace'); if (value) await ui.type(value); };
  await edit('r.txt');
  await ui.key('Home', 2);
  await ui.ctrl('h');
  await fill('search', '苹果');
  await ui.expect('Chinese', `${count} === '1 / 3'`);
  await fill('search', 'apple');
  await ui.expect('any case', `${count}.endsWith('/ 3')`);
  await ui.hit('editor-search-case-btn');
  await ui.expect('this case', `${count}.endsWith('/ 2')`);
  await ui.hit('editor-search-word-btn');
  await ui.expect('whole words', `${count}.endsWith('/ 1')`);
  await ui.hit('editor-search-case-btn');
  await ui.hit('editor-search-word-btn');

  await ui.hit('editor-search-regex-btn');
  await fill('search', '(\\d+)');
  await fill('replace', '[$1]');
  await ui.expect('numbers', `${count}.endsWith('/ 2')`);
  const original = await doc();
  await ui.hit('editor-replace-btn');
  if (await doc() === original) await ui.hit('editor-replace-btn');
  assert.ok((await doc()).includes('单价 [12] 元，共 345 元'), 'first');
  await ui.hit('editor-replace-btn');
  assert.ok((await doc()).includes('单价 [12] 元，共 [345] 元'), 'second');
  await ui.hit('editor-undo-btn');
  assert.ok((await doc()).includes('单价 [12] 元，共 345 元'), 'one undo each');
  await ui.hit('editor-undo-btn');
  assert.equal(await doc(), original);
  await ui.hit('editor-replace-all-btn');
  assert.ok((await doc()).includes('单价 [12] 元，共 [345] 元'), 'all');
  await ui.hit('editor-undo-btn');
  assert.equal(await doc(), original);

  // Choosing a word in an IME ends with Enter, which must not also jump on.
  await ui.hit('editor-search-regex-btn');
  await fill('search', '');
  await send('Input.imeSetComposition', { text: 'ping guo', selectionStart: 8, selectionEnd: 8 });
  const head = await ui.read(`${V}.state.selection.main.head`);
  await ui.key('Enter');
  const during = await ui.read(`${V}.state.selection.main.head`);
  await compose(['ping guo'], '苹果');
  await ui.expect('the composed word is searched once', "id('editor-search-input').value === '苹果'");
  ui.steps.push(`caret ${head} → ${during} on Enter while composing`);
  assert.equal(during, head, 'Enter while composing must not move on');
  await ui.expect('and finds its first match', `${count}.endsWith('/ 3')`);
  await ui.hit('editor-search-close-btn');

  await edit('s.ts');
  await ui.key('Home', 2);
  await ui.key('End', 8);
  await ui.ctrl('h');
  await fill('search', 'x');
  await fill('replace', 'yy');
  await ui.hit('editor-search-scope-btn').catch(() => ui.steps.push('scope button unavailable after typing'));
  await ui.hit('editor-replace-all-btn');
  const scoped = await doc();
  ui.steps.push('selection scope: ' + json(scoped));
  assert.equal(scoped, 'yy yy\nx y\n', 'only inside the selection');
  const [saved, expected] = await save('s.ts');
  assert.equal(saved, expected);
});

/** Every visible line number starts where its line does, whatever stands above it. */
async function numbersAligned(ui) {
  const off = await ui.read(`(() => { const v = ${V}; const tops = new Map(all('.cm-line').map(e => [v.state.doc.lineAt(v.posAtDOM(e)).number, e.getBoundingClientRect().top]));
    return all('.cm-lineNumbers .cm-gutterElement').filter(e => e.style.visibility !== 'hidden' && tops.has(Number(e.textContent)))
      .map(e => [Number(e.textContent), Math.round(e.getBoundingClientRect().top - tops.get(Number(e.textContent)))]); })()`);
  assert.ok(off.length > 8, 'line numbers to compare');
  assert.deepEqual(off.filter(([, by]) => Math.abs(by) > 1), [], 'line numbers beside their lines');
  ui.steps.push(`${off.length} line numbers aligned`);
}

const section = i => `## 第 ${i} 节\n\nSome **bold** and *italic* text with a [link](https://example.com/${i}).\n\n- item\n\n| a | b |\n| :--- | ---: |\n| ${i} | x |\n\n\`\`\`sh\n# code ${i}\n\`\`\`\n\n`;
const sections = kb => { let s = ''; for (let i = 0; s.length < kb * 1024; i++) s += section(i); return s; };
await check('74-3-markdown-tables', { 'm.md': sections(200) }, async ({ ui, edit, latency, result, doc, caret, send, save }) => {
  await edit('m.md');
  await ui.key('End', 2);
  result.typingAtEnd = await latency('typing at the very end');
  await ui.key('Home', 2);
  await ui.key('End');
  result.typingAtStart = await latency(' and at the start');
  await ui.key('Enter');
  await ui.key('Enter');
  await ui.type('added above');
  const cell = "id('editor-live-table-cell-0-0')";
  await ui.click(cell);
  await ui.key('End');
  await ui.type('改');
  assert.ok((await doc()).includes('| 0改 | x |'), 'the cell of the first table');
  const tables = "all('[data-testid=\"editor-live-table\"]').length";
  const shown = await ui.read(tables);
  await caret('added above');
  await ui.key('Enter');
  await ui.type('```');
  await ui.expect('below an open fence everything is source', `${tables} < ${shown}`);
  await screenshot(send, 'open-fence');
  for (let i = 0; i < 4 && (await doc()).includes('above\n```'); i++) await ui.ctrl('z');
  await ui.expect('tables are back', `${tables} === ${shown}`);
  await ui.ctrl('f');
  await ui.hit('editor-search-input');
  await ui.type('0改');
  await ui.expect('a match inside a table is marked', `${cell}.classList.contains('ov-cm-fmt-table-input-match')`);
  await ui.hit('editor-search-close-btn');
  const [saved, expected] = await save('m.md');
  assert.equal(saved, expected);
  for (const name of ['typingAtEnd', 'typingAtStart']) assert.ok(result[name].p95 < 100, name + json(result[name]));
});

// ---------------------------------------------------------------- P2-75

await check('75-1-zoom', { 'z.ts': 'const a = 1;\n' }, async ({ ui, edit, send }) => {
  const size = "parseFloat(getComputedStyle(q('.cm-editor')).fontSize)";
  const fontSize = async value => {
    await ui.ctrl(',');
    await ui.click("id('settings-category-editor_canvas')");
    await ui.click("id('settings-editor-fontsize-input')");
    await ui.ctrl('a');
    await ui.type(String(value));
    await ui.key('Tab');
    await ui.key('Escape');
    await ui.wait(`${size} === ${value}`, `font size ${value}`);
  };
  const wheel = async delta => send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...await ui.point("q('.cm-line')"), deltaX: 0, deltaY: delta, modifiers: 2 });
  await edit('z.ts');
  await fontSize(13);
  const shell = await ui.read('[devicePixelRatio, innerWidth]');
  await wheel(-120);
  await ui.expect('larger', `${size} === 14`);
  // A touchpad sends many small steps.
  for (let i = 0; i < 12; i++) await wheel(5);
  await ui.expect('touchpad steps make it smaller', `${size} < 14`);
  await fontSize(16);
  await wheel(-120);
  await wheel(-120);
  await ui.wait(`${size} > 16`);
  await ui.click("q('.cm-line')");
  await ui.ctrl('0');
  await ui.expect('Ctrl+0 returns to 16', `${size} === 16`);
  assert.deepEqual(await ui.read('[devicePixelRatio, innerWidth]'), shell, 'the window itself is not zoomed');
  await fontSize(13);
});

await check('75-2-outside-change', { 'o.txt': 'version 1', 'gone.txt': 'kept' }, async ({ ui, edit, type, away, doc, send, pid, app }) => {
  const notice = "id('editor-disk-notice')";
  await edit('o.txt');
  await ui.key('End', 2);
  await type('!');
  await ui.ctrl('s');
  await ui.wait(`!${DIRTY}`);
  await away(async () => {});
  await ui.expect('nothing after our own save', `!visible(${notice})`);
  await away(() => writeFile(pathOf('o.txt'), 'version 2, outside'));
  await ui.expect('announced', `visible(${notice}) && ${notice}.dataset.changeKind === 'modified'`);
  await screenshot(send, 'outside-change');
  await ui.hit('editor-disk-compare');
  await ui.expect('compared', "text(id('editor-conflict-modal')).includes('version 2, outside')");
  await ui.key('Escape');
  await ui.hit('editor-disk-ignore');
  await away(async () => {});
  await ui.expect('an ignored version is not announced again', `!visible(${notice})`);
  await away(() => writeFile(pathOf('o.txt'), 'version 3, outside again'));
  await ui.expect('a later one is', `visible(${notice})`);
  await ui.click("q('.cm-line')");
  await ui.key('End', 2);
  await type(' mine');
  await ui.hit('editor-disk-reload');
  await ui.expect('asks about unsaved text', "visible(id('dirty-close-dialog'))");
  await ui.hit('dirty-close-cancel');
  assert.ok((await doc()).endsWith(' mine'), 'cancel keeps it');
  await ui.hit('editor-disk-reload');
  await ui.hit('dirty-close-discard');
  await ui.expect('reloaded', `q('.cm-content') && ${DOC} === 'version 3, outside again' && !visible(${notice}) && !${DIRTY}`);

  // Another program holds the file without sharing it, and has not changed it.
  const holder = spawn('python', ['-B', '-c', [
    'import ctypes, sys',
    'k = ctypes.WinDLL("kernel32", use_last_error=True)',
    'k.CreateFileW.restype = ctypes.c_void_p',
    'k.CreateFileW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p]',
    'h = k.CreateFileW(sys.argv[1], 0xC0000000, 0, None, 3, 0, None)',
    'assert h not in (None, ctypes.c_void_p(-1).value), ctypes.get_last_error()',
    'print("held", flush=True)', 'sys.stdin.read()',
  ].join('\n'), pathOf('o.txt')], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  try {
    await new Promise((ok, fail) => { holder.stdout.once('data', ok); holder.once('exit', () => fail(Error('not held'))); });
    await away(async () => {});
    await ui.expect('a locked file raises no false alarm', `!visible(${notice})`);
  } finally {
    holder.stdin.end();
    await new Promise(ok => holder.once('exit', ok));
  }

  await edit('gone.txt');
  await ui.key('End', 2);
  await type(' text');
  await away(() => rm(pathOf('gone.txt')));
  await ui.expect('a deleted file is announced', `${notice}?.dataset.changeKind === 'missing'`);
  if (headless) {
    app.pick('editor_pick_save_uri', pathToFileURL(pathOf('rescued.txt')).href);
    await ui.hit('editor-disk-save-as');
    await ui.expect('saved under the new name', `!visible(${notice}) && !${DIRTY} && !!tab('${stamp}-rescued.txt')`, 10000);
    await onDisk('rescued.txt', 'kept text', 'rescued');
  } else {
    await ui.hit('editor-disk-save-as');
    cancelSaveDialog(pid);
    await ui.expect('cancelling the system dialog keeps text and notice', `visible(${notice}) && ${DIRTY} && ${DOC} === 'kept text'`);
  }
});

await check('75-3-hidden-markers', { 'h.md': '甲 **粗体字** 乙 [链接](https://a.test) 丙 `code` 丁\n\n# 标题\n' }, async ({ ui, edit, caret, doc, compose, send }) => {
  const caretX = "Math.round(q('.cm-cursor-primary').getBoundingClientRect().left * 10)";
  const line = async () => (await doc()).split('\n')[0];
  await edit('h.md');
  for (const [key, mods, start] of [['ArrowRight', 0, 'Home'], ['ArrowLeft', 0, 'End'], ['ArrowRight', 2, 'Home'], ['ArrowRight', 8, 'Home']]) {
    await caret('甲');
    await ui.key(start);
    await sleep(80);
    let last = await ui.read(caretX);
    let presses = 0;
    while (presses < (mods === 2 ? 5 : 17)) {
      await ui.key(key, mods);
      await ui.wait(`${caretX} !== ${last}`, `${mods}:${key} moves the caret at press ${presses + 1}`, 1000);
      last = await ui.read(caretX);
      presses += 1;
    }
    ui.steps.push(`${mods}:${key} moved on each of ${presses} presses`);
  }
  const clean = async label => assert.ok(!/[*`\[\]]/.test(await ui.read("q('.cm-line').innerText")), label + ': ' + await ui.read("q('.cm-line').innerText"));
  await caret('甲 ', '**粗');
  await ui.key('Delete');
  assert.ok((await line()).startsWith('甲 **体字** 乙'), 'Delete before bold');
  await clean('Delete before bold');
  await caret('体字**', ' 乙');
  await ui.key('Backspace');
  assert.ok((await line()).startsWith('甲 **体** 乙'), 'Backspace after bold');
  await caret('**体', '** 乙');
  await ui.key('Delete');
  assert.ok((await line()).startsWith('甲 **体**乙'), 'Delete at the end of bold takes the space');
  await clean('Delete at the end of bold');

  await caret('甲 ', '**体');
  await compose(['qian', "qian'mian"], '前面');
  assert.ok((await line()).startsWith('甲 前面**体**乙'), 'composed before bold: ' + await line());
  await caret('**体', '**乙');
  await compose(['li'], '里');
  assert.ok((await line()).startsWith('甲 前面**体里**乙'), 'composed inside bold: ' + await line());
  await caret('体里**', '乙');
  await compose(['hou'], '后');
  assert.ok((await line()).startsWith('甲 前面**体里**后乙'), 'composed after bold: ' + await line());
  await clean('after composing');
  await caret('\n# ', '标题');
  await ui.key('Enter');
  assert.ok((await doc()).endsWith('\n\n\n# 标题\n'), 'the heading moved down whole');
  await screenshot(send, 'markers');
});

await check('75-4-pairs', { 'p.ts': '', 'p.py': '', 'p.json': '', 'p.md': '', 'p.txt': '' }, async ({ ui, edit, type, doc, compose }) => {
  const typed = async (keys, expected, label) => {
    await ui.ctrl('a');
    await ui.key('Backspace');
    await type(keys);
    assert.equal(await doc(), expected, label);
  };
  for (const file of ['p.ts', 'p.py', 'p.json']) {
    await edit(file);
    await sleep(600);
    await typed('([{', '([{}])', file + ' closes');
    await typed('(a)', '(a)', file + ' types over');
    await typed('"a"', '"a"', file + ' quotes');
    await typed('(', '()', file);
    await ui.key('Backspace');
    assert.equal(await doc(), '', file + ' takes the pair back');
    await typed('word', 'word', file);
    await ui.ctrl('a');
    await ui.type('(');
    assert.equal(await doc(), '(word)', file + ' wraps');
    await ui.ctrl('a');
    await ui.key('Backspace');
    await compose(['（'], '（');
    await compose(['ni', 'nihao'], '你好');
    await compose(['）'], '）');
    assert.equal(await doc(), '（你好）', file + ' leaves full-width input alone');
  }
  await edit('p.ts');
  await typed("// don't", "// don't", 'an apostrophe');
  await typed('if (a) {', 'if (a) {}', 'block');
  await ui.key('Enter');
  await type('b();');
  assert.equal(await doc(), 'if (a) {\n  b();\n}');
  await ui.key('Enter');
  await type('}');
  assert.equal(await doc(), 'if (a) {\n  b();\n}\n}', 'a typed brace goes back one level');
  for (const file of ['p.md', 'p.txt']) {
    await edit(file);
    await typed('("[', '("[', file + ' is left alone');
  }
});

await check('75-5-diagnostics', {
  'd.json': '{\n  "名称": "苹果",\n  "数量": oops\n}\n', 'd.yaml': 'a: 1\n名称: "未闭合\n', 'd.xml': '<根>\n  <名称>苹果</名>\n</根>\n',
}, async ({ ui, edit, doc, caret, type, send }) => {
  const mark = "q('.ov-cm-diag-error')";
  for (const [file, line, fix] of [
    ['d.json', 3, async () => { await caret('oo', 'ps'); await ui.key('ArrowRight', 2); for (let i = 0; i < 4; i++) await ui.key('Backspace'); await type('12'); }],
    ['d.yaml', 2, async () => { await caret('未闭合'); await type('"'); }],
    ['d.xml', 2, async () => { await caret('</名'); await type('称'); }],
  ]) {
    await edit(file);
    await ui.wait(`!!${mark}`, file + ' is marked', 6000);
    const at = await ui.read(`(() => { const v = ${V}, e = ${mark}; return { pos: v.posAtDOM(e), line: v.state.doc.lineAt(v.posAtDOM(e)).number, word: e.textContent, title: e.title, wavy: getComputedStyle(e).textDecorationStyle }; })()`);
    ui.steps.push(file + ' ' + json(at));
    assert.ok(at.line === line && at.title && at.wavy === 'wavy', json(at));
    if (file === 'd.json') { assert.equal(at.word, 'oops'); await screenshot(send, 'diagnostics'); }
    await ui.key('Home', 2);
    await ui.hit('editor-diagnostics-pill');
    await ui.hit('editor-diagnostic-item');
    assert.equal(await ui.read(`${V}.state.selection.main.head`), at.pos, file + ': the list leads to the same place');
    await fix();
    await ui.expect(`${file} is clean once corrected`, `!${mark} && id('editor-diagnostics-pill').disabled`, 6000);
    ui.steps.push(json(await doc()));
  }
});

await check('75-6-long-markdown', { 'l.md': sections(500) + '- last' }, async ({ ui, edit, latency, result, type, doc, send }) => {
  await edit('l.md');
  await ui.expect('no highlighting, with a reason', "id('editor-language-badge').dataset.highlight === 'off' && id('editor-language-badge').title.length > 5");
  await ui.expect('the formatted view and tables remain', "!!q('.ov-cm-fmt-h2') && !!id('editor-live-table') && !!q('.ov-cm-fmt-bold')");
  await screenshot(send, 'long-markdown');
  await numbersAligned(ui);
  await ui.key('End', 2);
  await ui.key('Enter');
  await type('next');
  assert.ok((await doc()).endsWith('- last\n- next'), 'lists go on');
  result.typing = await latency(' and typing on at the end');
  assert.ok(result.typing.p95 < 60, json(result.typing));
  const keep = (await doc()).length - 150 * 1024;
  await ui.read(`(() => { const v = ${V}; v.dispatch({ selection: { anchor: 0, head: ${keep} } }); v.focus(); return true; })()`);
  await ui.key('Delete');
  await ui.expect('highlighting is back', "!id('editor-language-badge').dataset.highlight", 6000);
});

// ---------------------------------------------------------------- P2-76

if (!headless && (!only.length || only.includes('76-1-close-many'))) {
  const paths = Array.from({ length: 130 }, (_, i) => pathOf(`n${i}.ts`));
  await Promise.all(paths.map((path, i) => writeFile(path, `const a = ${i};\n`, { flag: 'wx' })));
  const tabs = "all('[role=tab]').length";
  const closeAll = async ui => {
    await ui.right("all('[role=tab]').findLast(visible)");
    await ui.hit('ctx-close-all');
    await ui.expect('one command closes every tab', `${tabs} === 0`, 15000);
  };
  try {
    await qa.launch('76-1-close-many', paths, async ({ ui }) => {
      await ui.wait(`${tabs} === 130`, 'all tabs', 30000);
      await sleep(1500);
      await closeAll(ui);
    });
    await qa.launch('76-1-reopen-many', paths, async ({ ui }) => {
      await ui.wait(`${tabs} === 130`, 'all tabs', 30000);
      await sleep(2000);
    });
    await qa.launch('76-1-close-sleeping', [], async ({ ui }) => {
      await ui.wait(`${tabs} === 130`, 'all tabs are back', 30000);
      await closeAll(ui);
    });
  } catch (error) {
    failed.push('76-1-close-many');
    console.log('76-1-close-many FAILED', String(error).split('\n')[0]);
    await closeTabs();
  }
}

qa.report.failed = failed;
await writeFile(join(runDir, 'report.json'), JSON.stringify(qa.report, null, 2));
const checks = qa.report.results.filter(r => /^7/.test(r.label));
console.log('Passed', checks.filter(r => r.passed).length, 'of', checks.length, failed);
process.exitCode = failed.length ? 1 : 0;
