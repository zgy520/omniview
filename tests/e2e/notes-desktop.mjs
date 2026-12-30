// Real Windows release exercise. See README.md for the isolated build command.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openNativeQa, openNotes as notes, python } from './support/native.mjs';

const { runDir, report, launch, screenshot } = await openNativeQa();
const stamp = 'p237-' + Date.now();
const file = join(runDir, stamp + '.txt');
await writeFile(file, '\uFEFFfirst line\r\n第二行\r\n', { flag: 'wx' });

const mem = pid => python([
  'import sys,json',
  'sys.path.insert(0, "tests/bench")',
  'import desktop_redline_bench as bench',
  'pid=int(sys.argv[1])',
  'main = bench._process_memory_mb(pid)',
  'wv = [bench._process_memory_mb(c) for c,n in bench._descendant_pids(pid) if n.lower()=="msedgewebview2.exe"]',
  'print(json.dumps(dict(mainWs=main[0],mainPrivate=main[1],webviewCount=len(wv),webviewSumWs=round(sum(x[0] for x in wv if x),2))))',
].join('\n'), pid);

async function compose(ui, send) {
  await send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
  await ui.type('中');
}
await launch('home', [], async ({ ui, result, pid }) => {
  if (!await ui.read("visible(id('home-open-notes-btn'))")) await ui.hit('shell-home-btn');
  await ui.expect('home opens', "visible(id('home-open-notes-btn'))");
  await sleep(3000);
  result.memory = mem(pid);
});
const expected = '\uFEFF' + stamp + '\r\n第二行 🌱中';
await launch('editor-canvas', [file], async ({ ui, send, result, pid }) => {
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
  result.editorMemory = mem(pid);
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
  result.memory = mem(pid);
});
await launch('restart', [], async ({ ui, result, pid }) => {
  await notes(ui);
  await ui.expect('saved note survives normal quit and relaunch',
    `all('[data-testid=canvas-richtext-rendered]').some(n => text(n) === ${JSON.stringify(stamp + ' new中')})`, 12000);
  assert.equal(await readFile(file, 'utf8'), expected);
  result.memory = mem(pid);
});
console.log('Verified', report.results.length, 'Windows app launches');
