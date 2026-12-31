import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { samples } from './desktop.mjs';

const cards = `all('[data-testid=canvas-docref-jump-btn]')`;
const toast = `text(id('shell-toast')).includes('source has changed')`;

async function openCanvas(ui, count) {
  if (!await ui.read(`visible(id('home-open-notes-btn'))`)) await ui.click(`id('shell-home-btn')`);
  await ui.click(`id('home-open-notes-btn')`);
  await ui.wait(`${cards}.length === ${count}`);
}

/** Cards as stored, read through the engine. */
const saved = `(async () => {
  const { invoke } = window.__TAURI_INTERNALS__;
  const { pages } = await invoke('notes_list_tree', {});
  const all = await Promise.all(pages.map(p => invoke('notes_load_page', { pageId: p.id })));
  return all.flatMap(p => p.blocks).filter(b => b.block_type === 'doc_ref');
})()`;

async function excerptByCommand(ui) {
  await ui.ctrl('k');
  await ui.type('Excerpt to canvas');
  await ui.key('Enter');
}

/** Pans the page until a card is in the middle. The canvas never scrolls, so the browser cannot do it. */
async function panTo(ui, app, target) {
  const { x, y, deltaX, deltaY } = await ui.wait(`(() => {
    const e = ${target}, stage = id('notes-canvas-stage');
    if (!e || !stage) return;
    const a = e.getBoundingClientRect(), b = stage.getBoundingClientRect();
    return { x: b.left + 4, y: b.top + 4, deltaX: a.left + a.width / 2 - b.left - b.width / 2, deltaY: a.top + a.height / 2 - b.top - b.height / 2 };
  })()`);
  await app.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX, deltaY });
  await ui.wait(`(() => { const a = ${target}.getBoundingClientRect(), b = id('notes-canvas-stage').getBoundingClientRect();
    return Math.abs(a.left + a.width / 2 - b.left - b.width / 2) < 2 && Math.abs(a.top + a.height / 2 - b.top - b.height / 2) < 2; })()`);
}

export const excerpts = [
  {
    name: 'notes-backlinks',
    checks: ['P2-40:1', 'P2-40:2', 'P2-40:3', 'P2-40:4', 'P2-40:6', 'P2-40:7'],
    async run(ui, app) {
      const at = name => new URL(app.fixture(name));
      await writeFile(at('source.txt'), Array.from({ length: 300 }, (_, i) => `clause ${i}`).join('\n'), { flag: 'wx' });
      const excerptLine = async line => {
        await ui.right(`q('[data-source-content]',id('log-line-${line}'))`);
        await ui.click(`id('ctx-excerpt-canvas')`);
        await ui.wait(`visible(id('excerpt-notice'))`);
        await ui.click(`id('excerpt-notice-close')`);
      };
      const count = `text(id('notes-references-btn'))`;
      const badge = `all('[data-testid="canvas-docref-missing-badge"]').length`;
      const uris = `${saved}.then(r => r.map(b => decodeURIComponent(b.source_uri.split('/').pop())).sort().join())`;
      // Coming back to the window, later than the shortest time between two checks.
      let minutes = 0;
      const comeBack = () => ui.read(`(() => { const real = Date.now, at = real() + ${++minutes} * 60000;
        Date.now = () => at; window.dispatchEvent(new Event('focus')); Date.now = real; return true; })()`);

      await ui.open('source.txt');
      await ui.wait(`visible(id('log-line-1'))`);
      await excerptLine(3);
      await ui.expect('one card is counted', `${count} === 'In notes: 1'`);
      await openCanvas(ui, 1);
      await ui.click(`id('notes-pages-add-btn')`);
      await ui.wait(`all('[data-testid^="notes-page-item-"]').length === 2 && ${cards}.length === 0`);
      await ui.click(`tab('source.txt')`);
      await excerptLine(5);
      await ui.expect('cards on two pages are counted', `${count} === 'In notes: 2'`);
      const first = await ui.read(`${saved}.then(r => r.find(b => b.payload_json.includes('clause 3')).id)`);
      await ui.click(`id('notes-references-btn')`);
      await ui.click(`id('notes-reference-${first}')`);
      await ui.expect('the note opens beside the file, at the card',
        `!!id('split-pane-container') && visible(id('log-line-3')) && (() => {
          const c = find('[data-testid=canvas-block-docref-inner]','clause 3'), s = id('notes-canvas-stage');
          if (!c || !s) return false;
          const a = c.getBoundingClientRect(), b = s.getBoundingClientRect();
          return Math.abs(a.left + a.width / 2 - b.left - b.width / 2) < 40; })()`);

      // Moved by another program. The card must say so, and the file must still find its cards.
      await rename(at('source.txt'), at('moved.txt'));
      await comeBack();
      await ui.expect('the card says that its file is gone', `${badge} === 1`);
      await rename(at('moved.txt'), at('source.txt'));
      await comeBack();
      await ui.expect('and stops when it is back', `${badge} === 0`);
      await rename(at('source.txt'), at('moved.txt'));
      await comeBack();
      await ui.wait(`${badge} === 1`);
      await ui.click(`id('split-header-primary')`);
      await ui.open('moved.txt');
      await ui.expect('the moved file finds its cards', `tab('moved.txt')?.ariaSelected === 'true' && ${count} === 'In notes: 2'`);

      // Another file is refused until confirmed; the same content is not questioned.
      await writeFile(at('other.txt'), 'nothing alike', { flag: 'wx' });
      app.pick('pick_file_uri', app.fixture('other.txt'));
      await ui.click(`id('canvas-relink-btn')`);
      await ui.wait(`visible(id('relink-dialog')) && text(id('relink-dialog')).includes('1 other card')`);
      await ui.click(`id('relink-confirm')`);
      await ui.expect('other content is pointed out', `visible(id('relink-differs'))`);
      await ui.click(`id('relink-cancel')`);
      await ui.expect('cancelling changes nothing', `${uris}.then(r => r === 'source.txt,source.txt')`);
      app.pick('pick_file_uri', app.fixture('moved.txt'));
      await ui.click(`id('canvas-relink-btn')`);
      await ui.click(`id('relink-confirm')`);
      await ui.expect('every card follows', `${uris}.then(r => r === 'moved.txt,moved.txt')`);
      await ui.expect('and works again', `${badge} === 0 && !id('canvas-docref-jump-btn').disabled`);

      // Text on a page that is not on screen.
      await ui.ctrl('k');
      await ui.type('clause 5');
      await ui.wait(`!!find('[role=option]','Note text')`);
      await ui.click(`find('[role=option]','Note text')`);
      await ui.expect('the palette goes to text on another page',
        `visible(find('[data-testid=canvas-block-docref-inner]','clause 5'))`);
    },
  },
  {
    name: 'excerpt-rendered-views',
    checks: ['P2-39:1', 'P2-39:2'],
    async run(ui, app) {
      const write = (name, text) => writeFile(new URL(app.fixture(name)), text, { flag: 'wx' });
      const last = expected => ui.expect(`stored: ${expected}`, `${saved}.then(r => r.some(b =>
        JSON.parse(b.payload_json).excerpt === ${JSON.stringify(expected)}))`);
      const lineOf = expected => ui.read(`${saved}.then(r => JSON.parse(r.find(b =>
        JSON.parse(b.payload_json).excerpt === ${JSON.stringify(expected)}).anchor_json).line_hint)`);
      const follow = async (needle, count) => {
        await openCanvas(ui, count);
        await ui.click(`id('canvas-docref-jump-btn',find('[data-testid=canvas-block-docref-inner]',${JSON.stringify(needle)}))`);
      };
      const select = el => ui.read(`(() => { const r = document.createRange(); r.selectNodeContents(${el});
        getSelection().removeAllRanges(); getSelection().addRange(r); return true; })()`);

      // Formatting makes the rendered text differ from the source, which must not cause a warning.
      const body = Array.from({ length: 120 }, (_, i) => `Paragraph ${i} with **bold ${i}** words.\n\n`).join('');
      await write('reading.md', body);
      await ui.open('reading.md');
      await ui.wait(`visible(id('md-article')) && visible(id('status-encoding-select'))`);
      const para = `q('p[data-source-line="160"]',id('md-article'))`;
      await ui.read(`${para}.scrollIntoView({block:'center',behavior:'instant'})`);
      await select(para);
      await ui.right(para);
      await ui.click(`id('ctx-viewer-excerpt-canvas')`);
      await last('Paragraph 80 with bold 80 words.');
      if (await lineOf('Paragraph 80 with bold 80 words.') !== 160) throw Error('Wrong Markdown line');
      await ui.read(`getSelection().removeAllRanges()`);
      await ui.read(`id('md-article').parentElement.scrollTop = 0`);
      await ui.wait(`${para}.getBoundingClientRect().top > innerHeight`);
      await follow('Paragraph 80', 1);
      await ui.expect('the card returns to the paragraph in the reading view',
        `(() => { const r = ${para}?.getBoundingClientRect(); return !!r && visible(id('md-article')) && r.top >= 0 && r.bottom <= innerHeight; })()`);
      if (await ui.read(toast)) throw Error('Warned about an unchanged file');

      await write('tree.json', '{\n  "name": "pen",\n  "size": {\n    "w": 3\n  }\n}');
      await ui.open('tree.json');
      await ui.wait(`visible(id('text-mode-source-btn')) && visible(id('status-encoding-select'))`);
      if (await ui.read(`id('text-mode-source-btn').ariaPressed==='true'`)) await ui.hit('json-tree-toggle-btn');
      await ui.right(`id('json-row-$.size')`);
      await ui.click(`id('json-ctx-excerpt')`);
      await last('"size": {\n  "w": 3\n}');
      if (await lineOf('"size": {\n  "w": 3\n}') !== 2) throw Error('Wrong JSON line');

      await write('table.csv', 'id,value\n1,first\n2,second\n');
      await ui.open('table.csv');
      await ui.wait(`tab('table.csv')?.ariaSelected==='true' && visible(id('text-mode-source-btn')) && !id('json-tree-toggle-btn')`);
      if (await ui.read(`id('text-mode-source-btn').ariaPressed==='true'`)) await ui.click(`id('text-mode-source-btn').nextElementSibling`);
      await ui.right(`id('csv-cell-2-1')`);
      await ui.click(`id('ctx-viewer-excerpt-canvas')`);
      await last('second');
      if (await lineOf('second') !== 2) throw Error('Wrong CSV line');
      await follow('table.csv', 3);
      await ui.expect('a cell returns to its record', `visible(id('log-line-2')) && text(id('log-line-2')).includes('second')`);

      // Past the preview limit only the blocks near the viewport exist.
      await write('long.md', Array.from({ length: 3600 }, (_, i) => `Long ${i} ${'example '.repeat(240)}\n\n`).join(''));
      await ui.open('long.md');
      await ui.wait(`visible(id('md-truncated-banner'))`);
      await ui.click(`id('md-open-chunked-btn')`);
      const block = `q('p[data-source-line="4"]',id('md-chunked-scroller'))`;
      await ui.wait(`!!${block}`);
      // The virtual reader initially places chunks at estimated heights. Select
      // only once the same paragraph stays under the pointer across layout.
      await ui.wait(`(async () => {
        const p = ${block}; if (!p) return false;
        p.scrollIntoView({block:'center',behavior:'instant'});
        const r = p.getBoundingClientRect();
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
        return p === ${block} && p.getBoundingClientRect().top === r.top &&
          p.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      })()`, 'chunked paragraph settled');
      await select(block);
      await ui.right(block);
      await ui.click(`id('ctx-viewer-excerpt-canvas')`);
      const long = `Long 2 ${'example '.repeat(240)}`.trim();
      await last(long);
      if (await lineOf(long) !== 4) throw Error('Wrong line in the chunked view');
    },
  },
  {
    name: 'excerpt-office-and-picture',
    checks: ['P2-39:3', 'P2-39:4'],
    async run(ui, app) {
      const excerptOf = title => `${saved}.then(r => r.filter(b => JSON.parse(b.payload_json).title === '${title}')
        .map(b => JSON.parse(b.payload_json).excerpt))`;
      await ui.open('officeXlsx');
      await ui.wait(`text(id('office-cell-ref')).trim() === 'A1'`);
      await ui.click(`btn('Metrics')`);
      await ui.wait(`text(id('office-cell-value')).includes('KPI')`);
      await excerptByCommand(ui);
      await ui.expect('a cell is quoted with its address', `${excerptOf('workbook_sample.xlsx')}.then(r => r[0] === 'Metrics!A1\\nKPI')`);

      await ui.open('officePptx');
      await ui.wait(`text(id('pptx-slide-stage')).trim().length > 0`);
      const words = await ui.read(`id('pptx-slide-stage').innerText.trim().split('\\n')[0].trim()`);
      await ui.right(`id('pptx-slide-stage')`);
      await ui.click(`id('ctx-viewer-excerpt-canvas')`);
      await ui.expect('a slide is quoted by its words',
        `${excerptOf('slides_sample.pptx')}.then(r => r.length === 1 && r[0].includes(${JSON.stringify(words)}))`);

      await ui.open('officeDocx');
      const word = `q('[id^="ov-p-"]')`;
      await ui.wait(`!!${word} && text(${word}).trim().length > 0`);
      await ui.read(`(() => { const r = document.createRange(); r.selectNodeContents(${word});
        getSelection().removeAllRanges(); getSelection().addRange(r); return true; })()`);
      const quoted = await ui.read(`getSelection().toString().trim()`);
      await ui.right(word);
      await ui.click(`id('ctx-viewer-excerpt-canvas')`);
      await ui.expect('selected words are quoted',
        `${excerptOf('document_sample.docx')}.then(r => r.length === 1 && r[0].trim() === ${JSON.stringify(quoted)})`);
      await ui.read(`getSelection().removeAllRanges()`);

      await ui.open('imagePng');
      await ui.wait(`!!all('main img').find(painted)`);
      await ui.right(`id('image-stage')`);
      await ui.click(`id('image-ctx-excerpt-canvas')`);
      await ui.wait(`${saved}.then(r => r.length === 4 && r.some(b => b.attachment_ids.length === 1))`);
      await openCanvas(ui, 4);
      const card = `id('canvas-docref-picture')`;
      await panTo(ui, app, card);
      await ui.expect('the card shows the picture', `painted(${card})`);
    },
  },
  {
    name: 'explorer-add-to-canvas',
    checks: ['P2-39:5', 'P2-39:6'],
    async run(ui, app) {
      const dir = new URL(app.fixture('assets-in/'));
      await mkdir(new URL('inner/', dir), { recursive: true });
      await writeFile(new URL('a.txt', dir), 'plain');
      await writeFile(new URL('b.pdf', dir), '%PDF-1.4');
      await writeFile(new URL('c.png', dir), await readFile(new URL(app.fixture('imagePng'))));
      await ui.folder('assets-in/');
      await ui.right(`row('inner')`);
      await ui.expect('a folder alone cannot be added', `visible(id('explorer-context-properties')) && !id('explorer-context-add_to_canvas')`);
      await ui.key('Escape');
      await ui.click(`row('a.txt')`);
      await ui.ctrl('a');
      await ui.wait(`all('[data-testid="explorer-item"][aria-selected="true"]').length === 4`);
      await ui.right(`row('a.txt')`);
      await ui.click(`id('explorer-context-add_to_canvas')`);
      await ui.expect('the notice counts files and what was left out',
        `text(id('excerpt-notice-text')).includes('3 files added to') && text(id('excerpt-notice-skipped')).includes('1 item')`);
      await ui.click(`id('excerpt-open-card')`);
      const blocks = `all('[data-testid="canvas-block-file"],[data-testid="canvas-block-image"]')`;
      await ui.expect('files and picture are on the canvas', `${blocks}.length === 3 && !!all('[data-testid="canvas-block-image"] img').find(painted)`);
      await ui.expect('they do not overlap', `(() => { const r = ${blocks}.map(b => b.getBoundingClientRect());
        return r.every((a, i) => r.every((b, j) => i === j || a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top)); })()`);
    },
  },
  {
    name: 'notes-beside-reading',
    checks: ['P2-38:1', 'P2-38:2', 'P2-38:3', 'P2-38:4', 'P2-38:5'],
    async run(ui, app) {
      const lines = Array.from({ length: 300 }, (_, i) => `clause ${i}`);
      await writeFile(new URL(app.fixture('reading.txt')), lines.join('\n'), { flag: 'wx' });
      await writeFile(new URL(app.fixture('second.txt')), 'second file', { flag: 'wx' });
      const pane = (side, inner) => `!!(${inner.replace('$', `id('split-pane-${side}')`)})`;
      const inView = (side, line) => pane(side, `(() => { const e = id('log-line-${line}', $); if (!visible(e)) return false;
        const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()`);
      const canvas = side => pane(side, `visible(id('notes-canvas-stage', $))`);
      const beside = async () => {
        await ui.click(`q('#root [role=menubar] [role=menuitem]')`);
        await ui.click(`id('file-menu-notes-beside-btn')`);
      };
      const goTo = async line => {
        await ui.ctrl('g');
        await ui.click(`id('goto-input')`);
        await ui.ctrl('a');
        await ui.type(String(line + 1));
        await ui.click(`id('goto-submit-btn')`);
        await ui.wait(`visible(id('log-line-${line}'))`);
      };
      const excerptLine = async line => {
        await ui.right(`q('[data-source-content]',id('log-line-${line}'))`);
        await ui.click(`id('ctx-excerpt-canvas')`);
        await ui.wait(`visible(id('excerpt-notice'))`);
      };
      const card = line => `find('[data-testid=canvas-block-docref-inner]','clause ${line}')`;
      const centered = line => `(() => { const c = ${card(line)}, s = id('notes-canvas-stage'); if (!c || !s) return false;
        const a = c.getBoundingClientRect(), b = s.getBoundingClientRect();
        return Math.abs(a.left + a.width / 2 - b.left - b.width / 2) < 40 && Math.abs(a.top + a.height / 2 - b.top - b.height / 2) < 60; })()`;

      await ui.click(`q('#root [role=menubar] [role=menuitem]')`);
      await ui.expect('Home offers no notes beside', `visible(id('file-menu-open-notes-btn')) && !id('file-menu-notes-beside-btn')`);
      await ui.key('Escape');

      // One pane: the card opens over the canvas, and the way back is the previous location.
      await ui.open('reading.txt');
      await ui.wait(`visible(id('log-line-1'))`);
      await goTo(200);
      await excerptLine(200);
      await ui.expect('the notice names the page', `text(id('excerpt-notice-text')) === 'Excerpted to “Untitled Canvas”'`);
      await ui.click(`id('excerpt-open-card')`);
      await ui.expect('one pane goes to the card', `!id('split-pane-container') && ${centered(200)}`);
      await ui.click(`id('canvas-docref-jump-btn',${card(200)})`);
      await ui.expect('one pane stays one pane', `!id('split-pane-container') && visible(id('log-line-200'))`);

      await beside();
      await ui.expect('notes open beside the text', `${canvas('secondary')} && ${inView('primary', 200)}`);

      // The text is no longer on screen. Following its card must not cover the canvas.
      await ui.click(`id('split-header-primary')`);
      await ui.open('second.txt');
      await ui.expect('another file opens on the left', `${canvas('secondary')} && ${pane('primary', `text($).includes('second file')`)}`);
      await panTo(ui, app, card(200));
      await ui.click(`id('canvas-docref-jump-btn',${card(200)})`);
      await ui.expect('a card opens its source on the left', `${canvas('secondary')} && ${inView('primary', 200)}`);
      await ui.click(`id('canvas-docref-locate-btn',${card(200)})`);
      await ui.expect('a card shows its folder on the left', `${canvas('secondary')} && ${pane('primary', `visible(id('explorer-view', $)) && !!row('reading.txt')`)}`);
      await ui.click(`id('canvas-docref-edit-btn',${card(200)})`);
      await ui.expect('a card opens the editor on the left', `${canvas('secondary')} && ${pane('primary', `visible(id('lightweight-text-editor', $))`)}`);
      await ui.click(`id('editor-back-readonly-btn')`);
      await ui.wait(`!id('lightweight-text-editor')`);

      await ui.click(`id('split-swap-btn')`);
      await ui.wait(canvas('primary'));
      await ui.click(`id('split-header-secondary')`);
      await ui.click(`tab('second.txt')`);
      await ui.wait(pane('secondary', `text($).includes('second file')`));
      await ui.click(`id('canvas-docref-jump-btn',${card(200)})`);
      await ui.expect('after a swap the source opens on the right', `${canvas('primary')} && ${inView('secondary', 200)}`);

      // A second page. It is the one on screen, so it receives the excerpt until told otherwise.
      await ui.click(`id('notes-pages-add-btn')`);
      await ui.wait(`all('[data-testid^="notes-page-item-"]').length === 2 && !${card(200)}`);
      await ui.click(`id('split-header-secondary')`);
      await goTo(100);
      await excerptLine(100);
      await ui.wait(`!!${card(100)}`);
      const first = await ui.read(`${saved}.then(r => r.find(b => b.payload_json.includes('clause 200')).page_id)`);
      await ui.click(`id('excerpt-change-page')`);
      await ui.wait(`active() === id('excerpt-page-filter')`);
      await ui.click(`id('excerpt-page-${first}')`);
      await ui.expect('the excerpt moves to the chosen page',
        `${saved}.then(r => r.length === 2 && r.every(b => b.page_id === '${first}'))`);
      await ui.expect('the page on screen gives the card up', `!${card(100)} && text(id('excerpt-notice-text')).startsWith('Moved to')`);
      await ui.click(`id('excerpt-open-card')`);
      await ui.expect('Go to card keeps the text beside it', `${canvas('primary')} && ${centered(100)} && ${inView('secondary', 100)}`);
    },
  },
  {
    name: 'excerpt-return-office',
    checks: ['P2-34:2', 'P2-34:3'],
    async run(ui, app) {
      const cell = value => `text(id('office-cell-ref')).trim() === '${value}'`;
      const value = expected => `text(id('office-cell-value')).includes('${expected}')`;
      await ui.open('officeXlsx');
      await ui.wait(cell('A1'));
      await ui.click(`btn('Metrics')`);
      await ui.wait(value('KPI'));
      await ui.click(`id('office-cell-ref')`);
      await ui.wait(`active() === id('office-name-box-input')`);
      await ui.ctrl('a');
      await ui.type('B2');
      await ui.key('Enter');
      await ui.wait(value('180'));
      await excerptByCommand(ui);
      await ui.wait(`${saved}.then(r => r.length === 1)`);
      await ui.expect('the card names the sheet',
        `${saved}.then(([b]) => b.schema_version === 2 && b.anchor_json === '{"kind":"spreadsheet_cell","sheet":"Metrics","row":1,"col":1}')`);
      await ui.click(`btn('Summary')`);
      await ui.wait(value('Item'));
      await openCanvas(ui, 1);
      await ui.click(`${cards}[0]`);
      await ui.expect('open workbook returns to the other sheet', `${cell('B2')} && ${value('180')}`);

      await openCanvas(ui, 1);
      await ui.click(`id('shell-split-toggle-btn')`);
      await ui.wait(`visible(id('office-filter-input'))`);
      await ui.click(`btn('Summary')`);
      await ui.wait(value('Item'));
      await ui.click(`${cards}[0]`);
      await ui.expect('a workbook beside the canvas moves too', `${cell('B2')} && ${value('180')}`);
      await ui.click(`id('office-filter-input')`);
      await ui.type('Score');
      await ui.wait(`visible(id('office-filter-visible-count'))`);
      await ui.click(`${cards}[0]`);
      await ui.expect('a filtered row is reported', `text(q('main')).includes('hidden by the filter')`);
      await ui.click(`id('shell-split-toggle-btn')`);

      await ui.click(`tab('workbook_sample.xlsx')`);
      await ui.ctrl('w');
      await ui.wait(`!id('office-cell-ref')`);
      await openCanvas(ui, 1);
      await ui.click(`${cards}[0]`);
      await ui.expect('closed workbook opens at the cell', `${cell('B2')} && ${value('180')}`);

      samples(app);
      const at = title => `(() => {const s=id('docx-chunked-scroller'),h=find('[id^=ov-p-]','${title}',s);
        return h && s.scrollTop>0 && Math.abs(h.getBoundingClientRect().top-s.getBoundingClientRect().top)<50})()`;
      await ui.open('chapters.docx');
      await ui.wait(`visible(id('docx-chunked-scroller'))`);
      if (!await ui.read(`visible(id('docx-outline-sidebar'))`)) await ui.click(`id('docx-toc-toggle-btn')`);
      await ui.click(`find('button','Late heading',id('docx-outline-sidebar'))`);
      await ui.wait(at('Late heading'));
      await excerptByCommand(ui);
      await ui.wait(`${saved}.then(r => r.length === 2)`);
      await ui.click(`find('button','Last heading',id('docx-outline-sidebar'))`);
      await ui.wait(at('Last heading'));
      const word = `find('[data-testid=canvas-block-docref-inner]','chapters.docx')`;
      await openCanvas(ui, 2);
      await ui.click(`id('canvas-docref-jump-btn',${word})`);
      await ui.expect('open document returns to the paragraph', at('Late heading'));
      await ui.click(`find('button','Last heading',id('docx-outline-sidebar'))`);
      await ui.wait(at('Last heading'));
      await ui.ctrl('w');
      await ui.wait(`!id('docx-chunked-scroller')`);
      await openCanvas(ui, 2);
      await ui.click(`id('canvas-docref-jump-btn',${word})`);
      await ui.expect('closed document opens at the paragraph', at('Late heading'));
    },
  },
  {
    name: 'excerpt-source-changed',
    checks: ['P2-34:1'],
    async run(ui, app) {
      const file = new URL(app.fixture('moving.txt'));
      const lines = Array.from({ length: 900 }, (_, i) => `row ${i}`);
      lines[400] = 'the quoted passage';
      await writeFile(file, lines.join('\n'), { flag: 'wx' });
      const shown = line => `(() => {const e = id('log-line-${line}'); if (!visible(e)) return false;
        const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight;})()`;
      await ui.open('moving.txt');
      await ui.wait(`visible(id('log-line-1'))`);
      await ui.ctrl('g');
      await ui.click(`id('goto-input')`);
      await ui.ctrl('a');
      await ui.type('401');
      await ui.click(`id('goto-submit-btn')`);
      await ui.wait(shown(400));
      await ui.right(`q('[data-source-content]',id('log-line-400'))`);
      await ui.click(`id('ctx-excerpt-canvas')`);
      await ui.expect('the engine completes the identity of the source',
        `${saved}.then(r => r.length === 1 && !!r[0].canonical_key && JSON.parse(r[0].anchor_json).line_hint === 400)`);
      const follow = async content => {
        await ui.click(`tab('moving.txt')`);
        await ui.ctrl('w');
        await ui.wait(`!tab('moving.txt')`);
        await writeFile(file, content.join('\n'));
        await openCanvas(ui, 1);
        await ui.click(`${cards}[0]`);
      };

      const moved = [...Array(120).fill('new'), ...lines];
      await follow(moved);
      await ui.expect('a passage that moved is found', `${shown(520)} && text(id('log-line-520')).includes('the quoted passage')`);
      if (await ui.read(toast)) throw Error('Warned although the passage was found');

      const twice = [...lines];
      twice[400] = 'something else';
      twice[300] = twice[600] = 'the quoted passage';
      await follow(twice);
      await ui.expect('two candidates leave the old line and say so', `${shown(400)} && ${toast}`);

      await follow(lines.slice(0, 50));
      await ui.expect('a shortened file shows its end', `${shown(49)} && ${toast}`);
    },
  },
  {
    name: 'excerpt-return-books',
    checks: ['P2-34:4'],
    async run(ui, app) {
      await ui.open('pdfRich');
      await ui.wait(`painted(id('pdf-page-hi-0'))`);
      await ui.click(`id('pdf-next-page-btn')`);
      const span = `find('[data-pdf-span="1"]','Rotated Page Two',id('pdf-text-layer-1'))`;
      await ui.wait(`!!${span}`);
      await ui.read(`(() => {const r=document.createRange();r.selectNodeContents(${span});
        getSelection().removeAllRanges();getSelection().addRange(r);return true;})()`);
      await ui.right(span);
      await ui.click(`id('pdf-ctx-excerpt-canvas')`);
      await ui.expect('the card holds the box around the selection',
        `${saved}.then(([b]) => {const a = JSON.parse(b.anchor_json);
          return a.page_index === 1 && a.w > 0 && a.w < 1 && a.h > 0 && a.h < .5 && b.schema_version === 2;})`);
      await ui.click(`id('pdf-viewport-stage')`);
      await ui.key('Home', 2);
      await ui.wait(`text(id('pdf-page-jump-trigger')).includes('Page 1 / 3')`);
      await openCanvas(ui, 1);
      await ui.click(`${cards}[0]`);
      await ui.expect('PDF returns to the selection',
        `text(id('pdf-page-jump-trigger')).includes('Page 2 / 3') && visible(${span}) && ${span}.getBoundingClientRect().top < innerHeight`);

      samples(app, 'book');
      const second = `frameText().includes('Paragraph 23: Pagination')`;
      await ui.open('standard.epub');
      await ui.wait(`frameText().includes('multi-chapter EPUB fixture')`);
      await ui.click(`id('epub-next-chapter-btn')`);
      await ui.wait(second);
      await ui.read(`(() => {const d=all('iframe').find(f=>f.contentDocument?.querySelector('[data-testid=epub-chapter-article]')).contentDocument;
        const p=q('p[data-ov-block]',d),n=d.createTreeWalker(p,NodeFilter.SHOW_TEXT).nextNode(),r=d.createRange();
        r.setStart(n,1);r.setEnd(n,Math.min(12,n.length));const s=d.getSelection();s.removeAllRanges();s.addRange(r);
        p.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));return true;})()`);
      await ui.click(`id('epub-ctx-excerpt-canvas')`);
      await ui.expect('EPUB cards use the bookmark position',
        `${saved}.then(r => r.some(b => {const a = JSON.parse(b.anchor_json); return a.kind === 'epub_cfi' && a.spine_index === 1 && !a.cfi.includes('ov=1');}))`);
      await ui.click(`id('epub-prev-chapter-btn')`);
      await ui.wait(`!${second}`);
      await openCanvas(ui, 2);
      await ui.click(`id('canvas-docref-jump-btn',find('[data-testid=canvas-block-docref-inner]','EPUB'))`);
      await ui.expect('EPUB returns to the chapter', second);
    },
  },
];
