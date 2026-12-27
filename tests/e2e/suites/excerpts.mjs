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
