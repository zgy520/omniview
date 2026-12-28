import { writeFile } from 'node:fs/promises';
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

export const excerpts = [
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
