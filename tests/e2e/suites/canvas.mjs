import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { root } from '../support/app.mjs';

const CLIP = 'application/x-omniview-canvas+json';
const saveStatus = "text(id('canvas-save-status'))";
const generated = name => join(root, 'tests/.generated/e2e', name);

/** Presses at one screen point and releases at another, with real hit testing on the way. */
async function drag(app, from, to, modifiers = 0) {
  const mouse = (type, p, buttons) => app.send('Input.dispatchMouseEvent', {
    type, x: p.x, y: p.y, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: 1, modifiers,
  });
  await mouse('mouseMoved', from, 0);
  await mouse('mousePressed', from, 1);
  for (let i = 1; i <= 6; i++) {
    await mouse('mouseMoved', { x: from.x + ((to.x - from.x) * i) / 6, y: from.y + ((to.y - from.y) * i) / 6 }, 1);
  }
  await mouse('mouseReleased', to, 0);
}

async function openCanvas(ui) {
  await ui.click(`id('home-open-notes-btn')`);
  await ui.wait(`visible(id('notes-canvas-stage')) && !!q('[data-testid^="notes-page-item-"]')`);
  const box = await ui.read(`(() => { const r = id('notes-canvas-stage').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`);
  return (x, y) => ({ x: box.x + x, y: box.y + y });
}

const boxOf = expr => `(() => { const e = ${expr}; return { x: e.offsetLeft, y: e.offsetTop, w: e.offsetWidth, h: e.offsetHeight }; })()`;

async function shape(ui, app, kind, from, to, modifiers) {
  await ui.click(`id('canvas-shape-${kind}-btn')`);
  await drag(app, from, to, modifiers);
  await ui.wait(`!!q('[data-shape-kind="${kind}"]')`);
}

/** Copies or cuts through the page's own handlers without touching the system clipboard. */
const copy = (ui, type) => ui.read(`(() => {
  const data = new DataTransfer();
  id('notes-canvas-stage-root').focus();
  id('notes-canvas-stage-root').dispatchEvent(new ClipboardEvent('${type}', { bubbles: true, cancelable: true, clipboardData: data }));
  window.qaClip = { clip: data.getData('${CLIP}'), text: data.getData('text/plain') };
  return window.qaClip.text;
})()`);
const paste = ui => ui.read(`(() => {
  const data = new DataTransfer();
  data.setData('${CLIP}', window.qaClip.clip);
  data.setData('text/plain', window.qaClip.text);
  id('notes-canvas-stage-root').focus();
  id('notes-canvas-stage-root').dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
})()`);

async function importPicture(ui, app) {
  await ui.read(`(() => { window.qaMade = null; const c = document.createElement('canvas'); c.width = 400; c.height = 200;
    const g = c.getContext('2d'); g.fillStyle = '#ff0000'; g.fillRect(0, 0, 200, 200); g.fillStyle = '#0000ff'; g.fillRect(200, 0, 200, 200);
    window.qaMade = c.toDataURL('image/png'); })()`);
  const data = await ui.read('window.qaMade');
  await writeFile(join(app.dir, 'halves.png'), Buffer.from(data.split(',')[1], 'base64'));
  app.pick('pick_file_uris', [app.fixture('halves.png')]);
  await ui.click(`id('canvas-add-media-btn')`);
  await ui.wait(`painted(q('img', id('canvas-block-image'))) && ${boxOf(`id('canvas-block-image')`)}.w === 400`);
}

export const canvas = [
  {
    name: 'phase2-notebook-fresh-search',
    checks: ['P2-37:10'],
    async run(ui) {
      await openCanvas(ui);
      await ui.hit('canvas-add-text-btn');
      await ui.wait("active() === id('canvas-block-textarea')");
      await ui.type('Fresh 斑斓计划 🌱');
      await ui.hit('notes-notebook-search-input');
      await ui.expect('one click moves focus from a text block to notebook search',
        "active() === id('notes-notebook-search-input')");
      await ui.type('斑斓计划');
      await ui.expect('notebook search finds an edit made just before the query without resubmission',
        "text(id('notes-notebook-search-hit')).includes('Fresh 斑斓计划')");
      await ui.expect('search result reflects saved text', `${saveStatus}.includes('Saved') && !id('titlebar-dirty-dot')`);
    },
  },
  {
    name: 'phase2-notebook-search-after-escape',
    checks: ['P2-37:10'],
    async run(ui) {
      await openCanvas(ui);
      await ui.hit('canvas-add-text-btn');
      await ui.wait("active() === id('canvas-block-textarea')");
      await ui.type('SearchBeforeSave 标记');
      await ui.key('Escape');
      await ui.hit('notes-notebook-search-input');
      await ui.type('SearchBeforeSave');
      await ui.expect('the sidebar does not keep the pre-autosave empty result',
        "text(id('notes-notebook-search-hit')).includes('标记')");
    },
  },
  {
    name: 'phase2-notebook-jump',
    checks: ['P2-37:10'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await ui.hit('canvas-page-title-input');
      await ui.ctrl('a');
      await ui.type('Origin');
      await ui.key('Enter');
      await ui.wait("active() === id('canvas-block-textarea')");
      await ui.type('SearchTarget 远方');
      await ui.key('Escape');
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved') && !!find('[data-testid^=notes-page-item-]', 'Origin')`);
      await ui.hit('notes-pages-add-btn');
      const pages = "all('[data-testid^=notes-page-item-]')";
      await ui.wait(`${pages}.length === 2 && !id('canvas-block-text')`);
      await ui.hit('notes-notebook-search-input');
      await ui.type('searchtarget');
      await ui.hit('notes-notebook-search-hit');
      await ui.expect('the other page opens', "text(id('canvas-richtext-rendered')).includes('远方')");
      const offset = `(() => {
        const b = id('canvas-block-text').getBoundingClientRect();
        const s = id('notes-canvas-stage').getBoundingClientRect();
        return { x: b.left + b.width/2 - s.left - s.width/2, y: b.top + b.height/2 - s.top - s.height/2 };
      })()`;
      await ui.expect('the clicked block is centered in the measured viewport', `Math.hypot(${offset}.x, ${offset}.y) < 2`);
      await ui.hit('notes-notebook-search-input');
      await ui.key('Escape');
      await ui.expect('Escape clears the focused sidebar search on the first press',
        `${pages}.length === 2 && id('notes-notebook-search-input').value === ''`);
      await ui.hit('canvas-tool-pan-btn');
      await drag(app, at(100, 160), at(180, 210));
      await ui.wait(`Math.abs(${offset}.x - 80) < 2`);
      await ui.click(`${pages}.find(b => b.title !== 'Origin')`);
      await ui.wait("!id('canvas-block-text')");
      await ui.click(`${pages}.find(b => b.title === 'Origin')`);
      await ui.wait("visible(id('canvas-block-text'))");
      await ui.expect('a consumed search request never replaces a later pan on returning',
        `Math.abs(${offset}.x - 80) < 2 && Math.abs(${offset}.y - 50) < 2`);
    },
  },
  {
    name: 'phase2-canvas-text-branch',
    checks: ['P2-37:7'],
    async run(ui, app) {
      await openCanvas(ui);
      await ui.hit('canvas-add-text-btn');
      const body = "id('canvas-block-textarea')";
      await ui.wait(`active() === ${body}`);
      await ui.type('Keep');
      await ui.paste(' old');
      await ui.expect('pasted into the active note', `${body}.textContent === 'Keep old'`);
      await ui.ctrl('z');
      await ui.wait(`${body}.textContent === 'Keep'`);
      await ui.type(' new');
      await ui.ctrl('y');
      await ui.expect('typing after undo invalidates the abandoned branch', `${body}.textContent === 'Keep new'`);
      await ui.ctrl('z');
      await ui.expect('one undo returns to the branch point', `${body}.textContent === 'Keep'`);
      await ui.ctrl('y');
      await ui.expect('redo restores only the new branch', `${body}.textContent === 'Keep new'`);
      await app.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
      await ui.expect('the composition starts inside the last paragraph', `${body}.textContent === 'Keep newzhong'`);
      await ui.type('中');
      await ui.expect('the entire composition is replaced', `${body}.textContent === 'Keep new中'`);
      await ui.key('Escape');
      await ui.expect('leaving the note retains the committed character', "text(id('canvas-richtext-rendered')) === 'Keep new中'");
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved')`);
      await ui.restart();
      await ui.expect('committed composition survives restart', "text(id('canvas-richtext-rendered')) === 'Keep new中'", 12000);
    },
  },
  {
    name: 'phase2-canvas-inline-formats',
    checks: ['P2-41:4'],
    async run(ui, app) {
      await openCanvas(ui);
      await ui.hit('canvas-add-text-btn');
      const body = "id('canvas-block-textarea')";
      const reader = "id('canvas-richtext-rendered')";
      const address = 'https://example.org/wiki/Java_(platform)';
      await ui.wait(`active() === ${body}`);
      await ui.type('before mid after');
      await ui.ctrl('a');
      await ui.ctrl('b');
      await ui.key('Home');
      for (let i = 0; i < 7; i++) await ui.key('ArrowRight');
      for (let i = 0; i < 3; i++) await ui.key('ArrowRight', 8);
      await ui.ctrl('i');
      await ui.key('End');
      await ui.type(' see 2 * 3 * 4 ');
      await ui.ctrl('k');
      await ui.hit('canvas-inline-link-url');
      await ui.type(address);
      await ui.hit('canvas-inline-link-label');
      await ui.type('Java]');
      await ui.hit('canvas-inline-link-apply');
      await ui.key('Escape');

      // Computed styles, not tag names: the browser decides how it nests <b> and <i>.
      const shown = root => `(() => {
        if (!${root}) return false;
        const out = [], walk = document.createTreeWalker(${root}, NodeFilter.SHOW_TEXT);
        for (let n; (n = walk.nextNode());) {
          if (!n.data) continue;
          const s = getComputedStyle(n.parentElement), link = n.parentElement.closest('a')?.getAttribute('href');
          const mark = link ?? (s.fontWeight >= 600 ? 'b' : '') + (s.fontStyle === 'italic' ? 'i' : '');
          const data = n.data.replaceAll('\\u00a0', ' ');
          if (out.at(-1)?.[1] === mark) out.at(-1)[0] += data; else out.push([data, mark]);
        }
        return JSON.stringify(out) === ${JSON.stringify(JSON.stringify([
          ['before ', 'b'], ['mid', 'bi'], [' after see 2 * 3 * 4 ', 'b'], ['Java]', address],
        ]))};
      })()`;
      await ui.expect('the reader shows the partial italic and the whole address', shown(reader));
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved')`);
      const pageId = await ui.read(`q('[data-testid^="notes-page-item-"]').dataset.testid.replace('notes-page-item-', '')`);
      const stored = async () => JSON.parse((await ui.read(
        `window.__TAURI_INTERNALS__.invoke('notes_load_page', {pageId:${JSON.stringify(pageId)}})`)).blocks[0].payload_json).text;
      const saved = await stored();
      if (saved !== `**before *mid* after see 2 * 3 * 4 [Java\\]](${address})**`) throw Error(`Unexpected note: ${JSON.stringify(saved)}`);

      await ui.restart();
      await ui.expect('formats and address survive a restart', shown(reader), 12000);
      await ui.click(`q('strong', ${reader})`);
      await ui.wait(`visible(${body})`);
      await ui.expect('the reopened editor shows the same', shown(body));
      await ui.key('End');
      await ui.type('!');
      await ui.key('Backspace');
      await ui.key('Escape');
      await ui.expect('an edit that was taken back changes nothing', shown(reader));
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved')`);
      if (await stored() !== saved) throw Error(`Rewritten: ${JSON.stringify(await stored())}`);
    },
  },
  {
    name: 'phase2-canvas-paste-bounds',
    checks: ['P2-37:8'],
    async run(ui) {
      await openCanvas(ui);
      await ui.read("id('notes-canvas-stage-root').focus()");
      const huge = '中'.repeat(180000);
      await ui.paste(huge);
      await ui.expect('oversize plain paste is rejected before creating a block',
        "visible(id('canvas-notice-error')) && !id('canvas-block-text') && !id('titlebar-dirty-dot')");
      const body = '  https://example.org/path\r\n    line two  ';
      await ui.paste(body);
      await ui.wait("visible(id('canvas-block-text')) && !id('canvas-block-link')");
      await copy(ui, 'copy');
      await ui.expect('multiline clipboard content keeps its whitespace and is not a link',
        `JSON.parse(JSON.parse(window.qaClip.clip).blocks[0].payload_json).text === ${JSON.stringify(body.replace('\r\n', '\n'))}`);
      await ui.hit('canvas-add-text-btn');
      await ui.wait("active() === id('canvas-block-textarea')");
      await ui.type('Do not replace');
      await ui.ctrl('a');
      await ui.paste('"'.repeat(270000));
      await ui.expect('escaped payload limit preserves the selected text',
        "visible(id('canvas-notice-error')) && id('canvas-block-textarea').textContent === 'Do not replace'");
      await ui.key('Escape');
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved')`);
      await ui.restart();
      await ui.expect('only the two valid notes persist', "all('[data-testid=canvas-block-text]').length === 2 && text(id('notes-canvas-stage')).includes('Do not replace')", 12000);
    },
  },
  {
    name: 'phase2-canvas-pan-resume',
    checks: ['P2-37:4'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await shape(ui, app, 'rect', at(120, 160), at(280, 256));
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved') && !id('titlebar-dirty-dot')`);
      await ui.hit('canvas-tool-pan-btn');
      const origin = await ui.read("id('canvas-block-shape').getBoundingClientRect().left");
      await drag(app, at(310, 330), at(390, 370));
      const shifted = `Math.abs(id('canvas-block-shape').getBoundingClientRect().left - ${origin + 80}) < 1`;
      await ui.expect('pan follows the pointer', shifted);
      await ui.ctrl('n');
      await ui.wait("visible(q('.cm-content'))");
      await ui.click("tab('Untitled Canvas')");
      await ui.wait("visible(id('canvas-block-shape'))");
      await ui.expect('switching tabs before debounce preserves pan without dirtying the document',
        `(${shifted}) && !id('titlebar-dirty-dot')`);
    },
  },
  {
    name: 'phase2-canvas-zoom-burst',
    checks: ['P2-37:4'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await shape(ui, app, 'rect', at(120, 160), at(280, 256));
      const anchor = await ui.point("id('canvas-block-shape')");
      await ui.read(`(() => {
        const stage = id('notes-canvas-stage');
        for (let n = 0; n < 4; n++) stage.dispatchEvent(new WheelEvent('wheel', {
          bubbles: true, cancelable: true, ctrlKey: true, deltaY: -20, clientX: ${anchor.x}, clientY: ${anchor.y}
        }));
      })()`);
      const centered = `(() => { const r = id('canvas-block-shape').getBoundingClientRect();
        return r.width > 230 && r.width < 245 && Math.abs(r.left + r.width / 2 - ${anchor.x}) < 1 &&
          Math.abs(r.top + r.height / 2 - ${anchor.y}) < 1; })()`;
      await ui.expect('all four zoom deltas apply around the pointer', centered);
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved') && !id('titlebar-dirty-dot')`);
      await ui.restart();
      await ui.wait("visible(id('canvas-block-shape'))", 'restored canvas', 12000);
      await ui.expect('zoom and anchor survive a Rust engine restart', centered);
    },
  },
  {
    name: 'phase2-canvas-drag-blur',
    checks: ['P2-37:5'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await shape(ui, app, 'rect', at(120, 160), at(280, 256));
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved') && !id('titlebar-dirty-dot')`);
      const saves = app.calls.get('notes_save_page_patch') ?? 0;
      await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at(200, 208), button: 'left', buttons: 1, clickCount: 1 });
      await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at(280, 248), buttons: 1 });
      const x = `${boxOf("id('canvas-block-shape')")}.x`;
      await ui.wait(`${x} === 200`);
      await ui.read("window.dispatchEvent(new Event('blur'))");
      await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at(340, 280), button: 'left', clickCount: 1 });
      await ui.read('new Promise(done => setTimeout(done, 1100))');
      if ((app.calls.get('notes_save_page_patch') ?? 0) <= saves) throw Error('Lost drag on window blur');
      await ui.restart();
      await ui.wait("visible(id('canvas-block-shape'))", 'restored canvas', 12000);
      await ui.expect('blur ends the drag and persists the last visible position', `${x} === 200`);
    },
  },
  {
    name: 'phase2-canvas-large-dark-export',
    checks: ['P2-35:8', 'P2-35:9', 'P2-37:6'],
    async run(ui, app) {
      await openCanvas(ui);
      await ui.ctrl(',');
      await ui.click(`id('settings-theme-dark')`);
      await ui.key('Escape');
      await ui.wait(`document.documentElement.dataset.theme === 'dark'`);
      // 1,000 notes and shapes with 200 connectors, pasted in one go.
      await ui.read(`(() => {
        const kinds = [
          i => ['text', { text: 'Note ' + i, bg: i % 6 ? 'default' : 'yellow' }],
          i => ['shape', { kind: 'rect', text: 'Shape ' + i, color: 'blue', filled: true }],
          i => ['table', { rows: [['Row ' + i, 'b'], ['c', 'd']] }],
        ];
        const blocks = Array.from({ length: 1000 }, (_, i) => {
          const [block_type, payload] = kinds[i % 3](i);
          return { id: 'b' + i, block_type, x: (i % 40) * 260, y: Math.floor(i / 40) * 160, w: 220, h: 100, z_index: i,
            payload_json: JSON.stringify(payload), attachment_ids: [], schema_version: 1 };
        });
        const edges = Array.from({ length: 200 }, (_, i) => ({ from_block_id: 'b' + i, to_block_id: 'b' + (i + 1), style_json: '{}' }));
        window.qaClip = { clip: JSON.stringify({ version: 1, pageId: '', blocks, edges }), text: '' };
      })()`);
      await paste(ui);
      await ui.wait(`all('[data-testid=canvas-edge-path]').length === 200`, '200 connectors', 15000);
      const mounted = await ui.read(`all('[data-block-id]').length`);
      await copy(ui, 'copy');
      await ui.expect('copy includes selected objects outside the viewport',
        'JSON.parse(window.qaClip.clip).blocks.length === 1000 && JSON.parse(window.qaClip.clip).edges.length === 200');
      await ui.key('Escape');
      await ui.expect('only blocks near the view are mounted', `all('[data-block-id]').length < 400`);
      await ui.wait(`${saveStatus}.includes('Saved')`, 'saved', 15000);

      // Frame times while dragging the page about.
      await app.send('Performance.enable');
      const taskMs = async () => (await app.send('Performance.getMetrics')).metrics.find(m => m.name === 'TaskDuration').value * 1000;
      const before = await taskMs();
      const pace = await ui.read(`new Promise(done => {
        const stage = id('notes-canvas-stage'), r = stage.getBoundingClientRect(), times = []; let last, n = 0;
        const step = now => { if (last) times.push(now - last); last = now;
          stage.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 40, clientX: r.left + 200, clientY: r.top + 200 }));
          if (++n < 90) requestAnimationFrame(step); else { times.sort((a, b) => a - b); done({ p50: times[44], p95: times[84] }); } };
        requestAnimationFrame(step);
      })`);
      ui.metrics.canvasPanFrameP50 = pace.p50;
      ui.metrics.canvasPanFrameP95 = pace.p95;
      ui.metrics.canvasPanTask90 = Math.round(await taskMs() - before);
      await app.send('Performance.disable');
      if (mounted >= 400) throw Error(`Selection mounted ${mounted} blocks; pan tasks ${ui.metrics.canvasPanTask90} ms`);
      ui.steps.push(`kept ${mounted} blocks mounted with 1,000 selected`);

      app.pick('pick_directory_uri', app.fixture('.'));
      const started = performance.now();
      await ui.click(`id('canvas-more-menu-btn')`);
      await ui.click(`id('canvas-export-png-btn')`);
      await ui.wait(`window.qaPng || id('canvas-notice-error')`, 'large PNG', 60000);
      ui.metrics.canvasExport1000 = Math.round(performance.now() - started);
      const png = await ui.read('window.qaPng?.data');
      if (!png) throw Error('Large page could not be exported');
      await writeFile(generated('canvas-large.png'), Buffer.from(png.split(',')[1], 'base64'));
      await ui.expect('mounts only the view again afterwards', `all('[data-block-id]').length < 400`);

      await ui.read(`(() => { window.print = () => { window.qaSheet = q('.ov-canvas-print').cloneNode(true); window.dispatchEvent(new Event('afterprint')); }; })()`);
      await ui.ctrl('p');
      await ui.wait(`!!window.qaSheet && !q('.ov-canvas-print')`, 'sheet', 60000);
      await ui.read(`(() => { document.body.append(window.qaSheet); document.documentElement.dataset.ovPrint = 'canvas'; })()`);
      await app.send('Emulation.setEmulatedMedia', { media: 'print' });
      await ui.expect('prints dark text on white from the dark theme', `getComputedStyle(q('.ov-canvas-print')).getPropertyValue('--ov-fg').trim() === '#111827' && getComputedStyle(q('.ov-canvas-print')).getPropertyValue('--ov-hl-0-bg').trim() === '#fef08a'`);
      await app.send('Emulation.setEmulatedMedia', { media: '' });
      await ui.read(`(() => { window.qaSheet.remove(); delete document.documentElement.dataset.ovPrint; })()`);
    },
  },
  {
    name: 'phase2-canvas-reading-order',
    checks: ['P2-46:1'],
    async run(ui, app) {
      await openCanvas(ui);
      // Two frames side by side; the first note on the right starts a little higher.
      await ui.read(`(() => {
        const block = (id, block_type, x, y, w, h, payload) => ({ id, block_type, x, y, w, h, z_index: 1,
          payload_json: JSON.stringify(payload), attachment_ids: [], schema_version: 1 });
        const note = (id, x, y) => block(id, 'text', x, y, 200, 80, { text: 'note ' + id });
        const blocks = [
          block('f1', 'frame', 0, 0, 260, 320, { title: 'Left' }), block('f2', 'frame', 300, 0, 260, 320, { title: 'Right' }),
          note('b1', 320, 56), note('b2', 320, 200), note('a1', 20, 60), note('a2', 20, 200),
        ];
        window.qaClip = { clip: JSON.stringify({ version: 1, pageId: '', blocks, edges: [] }), text: '' };
      })()`);
      await paste(ui);
      await ui.wait(`all('[data-testid=canvas-block-text]').length === 4`);
      const order = ['Left', 'note a1', 'note a2', 'Right', 'note b1', 'note b2'];
      const copied = await copy(ui, 'copy');
      if (copied !== order.join('\n\n')) throw Error(`Copied in another order: ${JSON.stringify(copied)}`);
      ui.steps.push('copies frame by frame');

      await ui.key('Escape');
      await ui.ctrl('f');
      await ui.wait(`active() === id('canvas-search-input')`);
      await ui.type('note');
      for (const name of order.filter(name => name.startsWith('note'))) {
        await ui.expect(`search reaches ${name}`, `text(q('[data-search-match=active]')).includes('${name}')`);
        await ui.key('Enter');
      }
      await ui.key('Escape');

      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved')`);
      await mkdir(join(app.dir, 'reading-order'), { recursive: true });
      app.pick('pick_directory_uri', app.fixture('reading-order/'));
      await ui.click(`id('canvas-more-menu-btn')`);
      await ui.click(`id('canvas-export-markdown-btn')`);
      await ui.wait(`visible(id('canvas-notice-info'))`, 'exported', 8000);
      const [folder] = await readdir(join(app.dir, 'reading-order'));
      const [file] = (await readdir(join(app.dir, 'reading-order', folder))).filter(name => name.endsWith('.md'));
      const written = await readFile(join(app.dir, 'reading-order', folder, file), 'utf8');
      const sections = written.trim().split(/\n\n+/).slice(1);
      const expected = order.map(name => name.startsWith('note') ? name : `## ${name}`);
      if (JSON.stringify(sections) !== JSON.stringify(expected)) throw Error(`Exported in another order: ${JSON.stringify(written)}`);
      ui.steps.push('exports each note under the heading of its frame');
    },
  },
  {
    name: 'phase2-canvas-long-note-typing',
    checks: ['P2-46:3'],
    async run(ui, app) {
      await openCanvas(ui);
      const source = Array.from({ length: 2000 }, (_, i) =>
        `第 ${i} 段记录，包含**粗体内容**和==高亮文字==以及[参考链接](https://example.org/${i})。`).join('\n');
      await ui.read(`(() => {
        const blocks = [{ id: 'long', block_type: 'text', x: 0, y: 0, w: 460, h: 400, z_index: 1,
          payload_json: JSON.stringify({ text: ${JSON.stringify(source)} }), attachment_ids: [], schema_version: 1 }];
        window.qaClip = { clip: JSON.stringify({ version: 1, pageId: '', blocks, edges: [] }), text: '' };
      })()`);
      await paste(ui);
      await ui.wait(`!!id('canvas-block-text')`, 'long note', 15000);
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved')`, 'saved', 15000);
      await ui.key('Enter');
      if (!await ui.read(`!!id('canvas-block-textarea')`)) {
        await ui.read(`id('canvas-block-text').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))`);
      }
      await ui.wait(`!!id('canvas-block-textarea')`, 'editor', 15000);
      await ui.read(`(() => {
        const body = id('canvas-block-textarea'); body.focus();
        getSelection().collapse(body.children[1000].firstChild, 0);
        window.qaKeys = []; let started = 0;
        addEventListener('input', () => { started = performance.now(); }, true);
        addEventListener('input', () => { window.qaKeys.push(performance.now() - started); });
      })()`);
      const typed = 'abcdefghijklmnopqrstuvwxyzabcd';
      for (const ch of typed) await ui.type(ch);
      const keys = await ui.read('window.qaKeys');
      if (keys.length !== typed.length) throw Error(`Expected ${typed.length} input events, got ${keys.length}`);
      // The first key converts the whole note once.
      ui.metrics.canvasLongNoteFirstKey = keys[0];
      ui.metrics.canvasLongNoteKeyP50 = keys.slice(1).sort((a, b) => a - b)[14];
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved')`, 'saved', 15000);
      const pageId = await ui.read(`q('[data-testid^="notes-page-item-"]').dataset.testid.replace('notes-page-item-', '')`);
      const stored = JSON.parse((await ui.read(
        `window.__TAURI_INTERNALS__.invoke('notes_load_page', {pageId:${JSON.stringify(pageId)}})`)).blocks[0].payload_json).text;
      const lines = source.split('\n');
      lines[1000] = typed + lines[1000];
      if (stored !== lines.join('\n')) throw Error('The stored note differs from what was typed');
      ui.steps.push('stores what was typed and leaves 1,999 paragraphs unchanged');
    },
  },
  {
    name: 'phase2-canvas-select-past-dock',
    checks: ['P2-46:4'],
    async run(ui, app) {
      await openCanvas(ui);
      await ui.read(`(() => {
        const block = (id, x, y, w, h, text) => ({ id, block_type: 'text', x, y, w, h, z_index: 1,
          payload_json: JSON.stringify({ text }), attachment_ids: [], schema_version: 1 });
        const blocks = [block('long', 0, 0, 460, 400, Array.from({ length: 300 }, (_, i) => 'Line ' + i + ' of the note').join('\\n')),
          block('beside', 500, 60, 200, 60, 'beside')];
        window.qaClip = { clip: JSON.stringify({ version: 1, pageId: '', blocks, edges: [] }), text: '' };
      })()`);
      await paste(ui);
      await ui.wait(`all('[data-testid=canvas-block-text]').length === 2`);
      await ui.key('Escape');
      const note = `all('[data-testid=canvas-block-text]').find(e => e.textContent.startsWith('Line 0'))`;
      // Bring the middle of the note into view, so that it runs on under the toolbar. Until the
      // page has measured the note, it would count as out of view and be unmounted.
      await ui.wait(`${note}.offsetHeight > 6000`, 'measured note');
      await ui.wait(`${saveStatus}.includes('Saved')`, 'saved');
      await ui.read(`id('notes-canvas-stage').dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 3000 }))`);
      await ui.wait(`${note}.getBoundingClientRect().top < -2000`);
      const view = await ui.read(`(() => {
        const stage = id('notes-canvas-stage').getBoundingClientRect(), dock = id('canvas-floating-dock').getBoundingClientRect(), n = ${note}.getBoundingClientRect();
        return { x: n.left + 12, y: stage.top + 40, dockX: Math.max(dock.left + 20, n.left + 20), dockY: dock.top + dock.height / 2, stageRight: stage.right - 30, bottom: stage.bottom };
      })()`);
      const mouse = (type, x, y, buttons) => app.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1 });
      await mouse('mousePressed', view.x, view.y, 1); await mouse('mouseReleased', view.x, view.y, 0);
      await ui.wait(`!!id('canvas-block-textarea')`);
      const line = (x, y) => ui.read(`Number(document.caretRangeFromPoint(${x}, ${y})?.startContainer.textContent.match(/Line (\\d+)/)?.[1])`);
      const first = await line(view.x, view.y);
      const lines = `getSelection().toString().split('\\n').filter(Boolean).length`;
      const places = { 'the toolbar': [view.dockX, view.dockY], 'the empty page': [view.stageRight, view.dockY - 60],
        'the status bar': [view.stageRight, view.bottom + 12] };
      for (const [name, to] of Object.entries(places)) {
        // Without a selection first: pressing on selected text would drag it.
        await ui.read('getSelection().collapseToEnd()');
        await mouse('mousePressed', view.x, view.y, 1);
        for (let i = 1; i <= 8; i++) await mouse('mouseMoved', view.x + (to[0] - view.x) * i / 8, view.y + (to[1] - view.y) * i / 8, 1);
        const height = await ui.read(`id('canvas-block-textarea').children[${first}].getBoundingClientRect().height`);
        const expected = Math.round((Math.min(to[1], view.bottom) - view.y) / height) + 1;
        const check = async when => {
          // The selection is put right before the next paint.
          await ui.read('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
          const count = await ui.read(lines);
          if (Math.abs(count - expected) > 2) throw Error(`Selecting down to ${name} took ${count} lines instead of about ${expected}, ${when}`);
        };
        await check('while dragging');
        await mouse('mouseReleased', ...to, 0);
        await check('after release');
        ui.steps.push(`selecting down to ${name} stops there`);
      }
      const works = `(() => { const r = id('canvas-tool-pan-btn').getBoundingClientRect();
        return id('canvas-tool-pan-btn').contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); })()`;
      // Pressing on the selected text drags it instead, which ends without a mouseup.
      await ui.read(`addEventListener('dragstart', () => { window.qaDragged = true; }, true)`);
      await mouse('mousePressed', view.x + 20, view.y + 60, 1);
      for (let i = 1; i <= 4; i++) await mouse('mouseMoved', view.x + 20 + i * 10, view.y + 60 + i * 10, 1);
      await ui.wait('window.qaDragged', 'text drag');
      await ui.expect('dragging selected text leaves the toolbar usable', works);
      await mouse('mouseReleased', view.x + 60, view.y + 100, 0);
      await ui.hit('canvas-tool-pan-btn');
      await ui.expect('the toolbar works again afterwards', `id('canvas-tool-pan-btn').ariaPressed === 'true'`);
    },
  },
  {
    name: 'phase2-canvas-narrow-window',
    checks: ['P2-35:4', 'P2-35:6'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await app.send('Emulation.setDeviceMetricsOverride', { width: 720, height: 560, deviceScaleFactor: 1, mobile: false });
      const inside = name => `(() => { const s = id('notes-canvas-stage').getBoundingClientRect(), b = id('${name}').getBoundingClientRect(); return b.left >= s.left - 1 && b.right <= s.right + 1; })()`;
      await ui.expect('tools stay inside a narrow canvas', inside('canvas-floating-dock'));
      await shape(ui, app, 'line', at(60, 60), at(260, 160));
      await ui.expect('style bar stays inside', inside('canvas-style-bar'));
      await ui.key('Escape');
      const beside = at(230, 80);
      await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...beside, button: 'left', clickCount: 1 });
      await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...beside, button: 'left', clickCount: 1 });
      await ui.expect('the empty corner beside a slanted line still takes text', `active() === id('canvas-block-textarea')`);
      await ui.type('\`\`\`js ');
      await ui.type('const answer = 42;');
      await ui.key('Escape');
      await ui.expect('code is colored', `all('pre code span[class]', id('canvas-block-text')).length > 1 && text(q('pre', id('canvas-block-text'))).trim() === 'const answer = 42;'`);
      await ui.click(`id('canvas-add-table-btn')`);
      await ui.wait(`active() === id('canvas-table-cell-0-0')`);
      await ui.type('A very long cell without any reason to be this long ' + 'x'.repeat(200));
      await ui.key('Escape');
      await ui.expect('long cells wrap inside the table', `(() => { const t = q('table', id('canvas-block-table')); return t.scrollWidth <= t.clientWidth + 1; })()`);
    },
  },
  {
    name: 'phase2-canvas-frames-and-shapes',
    checks: ['P2-35:1', 'P2-35:3', 'P2-35:4'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await shape(ui, app, 'rect', at(120, 160), at(280, 256));
      await shape(ui, app, 'ellipse', at(360, 160), at(520, 256));
      await ui.expect('drawn at the pointer', `(() => { const b = ${boxOf(`all('[data-testid=canvas-block-shape]')[0]`)}; return b.x === 120 && b.y === 160 && b.w === 160 && b.h === 96; })()`);
      await ui.ctrl('a');
      await ui.ctrl('g');
      await ui.wait(`active() === id('canvas-frame-title-input')`);
      await ui.type('Plan');
      await ui.key('Enter');
      await ui.expect('frame surrounds the selection', `(() => { const b = ${boxOf(`id('canvas-block-frame')`)}; return b.x <= 96 && b.y <= 136 && b.x + b.w >= 544 && text(id('canvas-frame-title')) === 'Plan'; })()`);

      const title = await ui.point(`id('canvas-frame-title')`);
      await drag(app, title, { x: title.x + 80, y: title.y + 40 });
      await ui.expect('frame carries its shapes', `(() => { const b = ${boxOf(`all('[data-testid=canvas-block-shape]')[0]`)}; return b.x === 200 && b.y === 200; })()`);
      await ui.ctrl('z');
      await ui.expect('one undo brings all back', `${boxOf(`all('[data-testid=canvas-block-shape]')[0]`)}.x === 120`);

      const inside = at(320, 300);
      await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...inside, button: 'left', clickCount: 1 });
      await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...inside, button: 'left', clickCount: 1 });
      await ui.type('Typed inside');
      await ui.key('Escape');
      await ui.expect('the inside of a frame takes text like the page', `text(id('canvas-block-text')).includes('Typed inside')`);

      await drag(app, await ui.point(`all('[data-testid=canvas-block-shape]')[0]`), at(200, 440), 1);
      await ui.expect('Alt drag leaves the original', `all('[data-testid=canvas-block-shape]').length === 3 && ${boxOf(`all('[data-testid=canvas-block-shape]')[0]`)}.x === 120`);
      await ui.double(`all('[data-testid=canvas-block-shape]')[1]`);
      await ui.type('Oval');
      await ui.key('Escape');
      await ui.expect('shape text', `text(all('[data-testid=canvas-block-shape]')[1]) === 'Oval'`);
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved')`);
      await ui.restart();
      await ui.expect('frame, shapes and texts survive a restart', `text(id('canvas-frame-title')) === 'Plan' && all('[data-testid=canvas-block-shape]').length === 3 && text(id('notes-canvas-stage')).includes('Oval')`, 12000);
    },
  },
  {
    name: 'phase2-canvas-copy-between-pages',
    checks: ['P2-35:2'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await importPicture(ui, app);
      await shape(ui, app, 'diamond', at(60, 60), at(180, 160));
      await drag(app, await ui.point(`id('canvas-block-port-right', id('canvas-block-shape'))`), await ui.point(`id('canvas-block-image')`));
      await ui.expect('connected', `all('[data-testid=canvas-edge-path]').length === 1`);
      await ui.ctrl('a');
      await copy(ui, 'copy');
      await ui.click(`id('notes-pages-add-btn')`);
      await ui.wait(`!id('canvas-block-image') && all('[data-testid^="notes-page-item-"]').length === 2`);
      await paste(ui);
      await ui.expect('picture copied from another page is shown', `painted(q('img', id('canvas-block-image'))) && all('[data-testid=canvas-edge-path]').length === 1`, 8000);
      await ui.wait(`${saveStatus}.includes('Saved')`);
      await ui.ctrl('a');
      await copy(ui, 'cut');
      await ui.expect('cut empties the page', `!id('canvas-block-image') && !id('canvas-block-shape')`);
      await paste(ui);
      await ui.expect('and pastes back', `painted(q('img', id('canvas-block-image')))`, 8000);
      await ui.key('Escape');
      await ui.read(`(() => { addEventListener('copy', e => { window.qaMenuCopy = e.clipboardData.getData('${CLIP}'); }); })()`);
      await ui.right(`id('canvas-block-shape')`);
      await ui.click(`find('[role=menuitem]', 'Copy')`);
      await ui.expect('menu copy reaches the clipboard', `JSON.parse(window.qaMenuCopy || '{}').blocks?.length === 1 && !id('canvas-notice-error')`);
    },
  },
  {
    name: 'phase2-text-port-resize',
    checks: ['P2-13:4', 'P2-35:5'],
    async run(ui, app) {
      await openCanvas(ui);
      await ui.hit('canvas-add-text-btn');
      await ui.wait("active() === id('canvas-block-textarea')");
      await ui.type('Start');
      await ui.key('Escape');
      const block = "id('canvas-block-text')";
      const width = await ui.read(`${block}.offsetWidth`);
      for (const side of ['top', 'bottom', 'left', 'right']) {
        await ui.point(`id('canvas-block-port-${side}', ${block})`);
      }
      const right = await ui.point("id('canvas-block-port-right')");
      await drag(app, right, { x: right.x + 70, y: right.y + 80 });
      await ui.expect('right port creates a connected note without changing the width',
        `!!id('canvas-edge-path') && active() === id('canvas-block-textarea') && ${block}.offsetWidth === ${width}`);
      await ui.type('End');
      await ui.key('Escape');
      await ui.click(block);
      const edge = await ui.read(`(() => { const r = ${block}.getBoundingClientRect();
        return { x: r.right + 1, y: r.top + 7 }; })()`);
      await drag(app, edge, { x: edge.x - 60, y: edge.y });
      await ui.expect('the rest of the edge still resizes without adding a connector',
        `${block}.offsetWidth < ${width} && all('[data-testid=canvas-edge-path]').length === 1`);
    },
  },
  {
    name: 'phase2-canvas-connectors',
    checks: ['P2-35:5'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await shape(ui, app, 'rect', at(80, 80), at(240, 176));
      await shape(ui, app, 'rect', at(480, 80), at(640, 176));
      await shape(ui, app, 'rect', at(480, 320), at(640, 416));
      const port = side => ui.point(`id('canvas-block-port-${side}', all('[data-testid=canvas-block-shape]')[0])`);
      await ui.click(`all('[data-testid=canvas-block-shape]')[0]`);
      await drag(app, await port('right'), await ui.point(`all('[data-testid=canvas-block-shape]')[1]`));
      await ui.wait(`visible(id('canvas-style-bar'))`);
      await ui.click(`id('canvas-edge-arrows-both')`);
      await ui.click(`id('canvas-edge-dashed')`);
      await ui.click(`id('canvas-style-color-purple')`);
      await ui.click(`id('canvas-edge-curve-step')`);
      await ui.expect('connector look', `(() => { const p = id('canvas-edge-path'); return p.hasAttribute('marker-start') && p.hasAttribute('stroke-dasharray'); })()`);
      await drag(app, await ui.point(`id('canvas-edge-end-to')`), await ui.point(`all('[data-testid=canvas-block-shape]')[2]`));
      await ui.expect('attached to the lower shape', `(() => { const b = id('canvas-edge-path').getBBox(); return b.y + b.height > 300; })()`);
      await ui.click(`all('[data-testid=canvas-block-shape]')[0]`);
      await drag(app, await port('bottom'), at(160, 380));
      await ui.wait(`active() === id('canvas-block-textarea')`);
      await ui.type('Next step');
      await ui.key('Escape');
      await ui.expect('a line dropped on the page starts a note', `text(id('canvas-block-text')).includes('Next step') && all('[data-testid=canvas-edge-path]').length === 2`);
    },
  },
  {
    name: 'phase2-canvas-table-crop-export',
    checks: ['P2-35:6', 'P2-35:7', 'P2-35:8', 'P2-35:9'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await importPicture(ui, app);
      await ui.click(`id('canvas-image-crop-btn')`);
      const edge = await ui.point(`id('canvas-crop-w')`);
      const right = await ui.point(`id('canvas-crop-e')`);
      await drag(app, edge, { x: (edge.x + right.x) / 2 + 20, y: edge.y });
      await ui.click(`id('canvas-crop-apply')`);
      await ui.expect('cropped to the blue part, box follows', `!!id('canvas-image-cropped') && (() => { const b = ${boxOf(`id('canvas-block-image')`)}; return b.w === 400 && b.h > 380; })()`);
      await ui.key('Escape');

      await ui.click(`id('canvas-add-table-btn')`);
      await ui.wait(`active() === id('canvas-table-cell-0-0')`);
      await ui.type('Name');
      await ui.key('Tab');
      await ui.type('Count');
      await ui.key('Escape');
      await ui.expect('table shows its cells', `text(id('canvas-block-table')).includes('Count')`);
      await ui.ctrl('a');
      await ui.click(`id('canvas-align-top-btn')`);
      await ui.click(`id('canvas-dist-h-btn') ?? id('canvas-align-top-btn')`);

      const stage = await ui.read(`(() => { const r = id('notes-canvas-stage').getBoundingClientRect(); return r.width; })()`);
      await ui.key('Escape');
      await shape(ui, app, 'arrow', at(40, 40), at(Math.min(360, stage - 60), 40));
      await ui.click(`id('canvas-style-color-green')`);
      await ui.key('Escape');

      // A frame, a filled shape and a two-way curved connector, for all kinds of drawing at once.
      await shape(ui, app, 'ellipse', at(40, 100), at(180, 180));
      await ui.click(`id('canvas-style-color-purple')`);
      await ui.click(`id('canvas-style-filled')`);
      await ui.ctrl('g');
      await ui.wait(`active() === id('canvas-frame-title-input')`);
      await ui.type('Overview');
      await ui.key('Enter');
      await ui.click(`id('canvas-block-shape')`);
      await ui.click(`q('[data-shape-kind=ellipse]')`);
      await drag(app, await ui.point(`id('canvas-block-port-bottom', q('[data-shape-kind=ellipse]').closest('[data-block-id]'))`), await ui.point(`id('canvas-block-table')`));
      await ui.click(`id('canvas-edge-arrows-both')`);
      await ui.key('Escape');

      app.pick('pick_directory_uri', app.fixture('.'));
      await ui.click(`id('canvas-more-menu-btn')`);
      await ui.click(`id('canvas-export-png-btn')`);
      await ui.expect('PNG written', `window.qaPng?.width > 400 && text(id('canvas-notice-info')).includes('.png')`, 15000);
      const png = await ui.read('window.qaPng.data');
      await writeFile(generated('canvas-export.png'), Buffer.from(png.split(',')[1], 'base64'));
      const colors = await ui.read(`(async () => {
        const image = new Image(); image.src = window.qaPng.data; await image.decode();
        const c = document.createElement('canvas'); c.width = image.width; c.height = image.height;
        const g = c.getContext('2d'); g.drawImage(image, 0, 0);
        const d = g.getImageData(0, 0, c.width, c.height).data; let blue = 0, red = 0, green = 0, dark = 0;
        for (let i = 0; i < d.length; i += 4) {
          const [r, gr, b] = [d[i], d[i + 1], d[i + 2]];
          if (b > 230 && r < 25 && gr < 25) blue++; else if (r > 230 && gr < 25 && b < 25) red++;
          else if (r < 60 && gr > 100 && b < 100) green++; else if (r < 70 && gr < 70 && b < 80) dark++;
        }
        return { blue, red, green, dark };
      })()`);
      if (colors.blue < 10000 || colors.red > 50 || colors.green < 100 || colors.dark < 100) {
        throw Error(`Exported picture has wrong contents ${JSON.stringify(colors)}`);
      }
      ui.steps.push('picture holds the cropped image, the colored arrow and text');

      // Keep the prepared sheet, then let the browser itself lay it out on paper.
      await ui.read(`(() => { window.print = () => { window.qaSheet = q('.ov-canvas-print').cloneNode(true); window.dispatchEvent(new Event('afterprint')); }; })()`);
      await ui.click(`id('notes-canvas-stage-root')`);
      await ui.key('Escape');
      await ui.ctrl('p');
      await ui.expect('sheet prepared and removed again', `!!window.qaSheet && !q('.ov-canvas-print')`, 15000);
      await ui.expect('arrowheads do not depend on the hidden page', `all('[marker-end]', window.qaSheet).length === 2 && all('[marker-end]', window.qaSheet).every(e => { const name = e.getAttribute('marker-end').slice(5, -1); return q('[id="' + name + '"]', window.qaSheet) && !document.getElementById(name); })`);
      await ui.read(`(() => { document.body.append(window.qaSheet); document.documentElement.dataset.ovPrint = 'canvas'; })()`);
      const { data } = await app.send('Page.printToPDF', { preferCSSPageSize: true, printBackground: true });
      const pdf = Buffer.from(data, 'base64');
      await writeFile(generated('canvas-print.pdf'), pdf);
      await ui.read(`(() => { window.qaSheet.remove(); delete document.documentElement.dataset.ovPrint; })()`);
      const pages = pdf.toString('latin1').match(/\/Type\s*\/Page\b(?!s)/g)?.length;
      if (pages !== 1) throw Error(`Expected one printed page, got ${pages}`);
      ui.steps.push('prints on one page');

      const before = await readFile(join(app.dir, 'halves.png'));
      if (!before.length) throw Error('The original picture must be left alone');
    },
  },
];
