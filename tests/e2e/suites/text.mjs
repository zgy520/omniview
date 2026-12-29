import { appendFile, open as openFs, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { samples } from './desktop.mjs';

const search = `q('input',id('text-search-filter-bar'))`;
// These journeys open exactly one file at a time. Compare the actual engine
// anchors with the visible rows, including offsets that share one line number.
const stored = `window.__TAURI_INTERNALS__.invoke('doc_list_bookmarks', {
  docId:Number(q('[data-testid^=open-tab-]').dataset.testid.slice('open-tab-'.length))
})`;

export const text = [
  {
    name: 'bookmark-log-deltas', checks: ['BM-01+BM-02+BM-04:1'],
    async run({open, ctrl, wait, expect, read}, app) {
      await writeFile(join(app.dir, 'ops.log'), [
        '2026-12-04T10:00:00.000Z INFO startup',
        '2026-12-04T10:00:00.250Z ERROR upstream refused',
        '2026-12-04T10:00:04.750Z INFO done', ''].join('\n'));
      const deltas = `['Start','+250 ms','+4.50 s'].every((label, n) => text(id('bookmark-delta-'+n)) === label)`;
      // The toggles stay transparent until hovered, so wait for them to be usable.
      const ready = `id('bookmark-toggle-2')?.disabled === false`;
      await open('ops.log'); await wait(ready);
      const reads = app.calls.get('doc_list_bookmarks') ?? 0;
      // All three in one task: every write is queued before the first reply.
      await read(`[0,1,2].forEach(n => id('bookmark-toggle-'+n).click())`);
      await expect('three quick bookmarks show their time deltas', deltas);
      for (let i = 0; (app.calls.get('doc_list_bookmarks') ?? 0) <= reads; i++) {
        if (i >= 100) throw Error('Bookmarks were never read back from the engine');
        await sleep(30);
      }
      await sleep(300);
      await expect('the deltas survive the read-back', `${deltas} && all('[data-testid^=bookmark-jump-]').length===3 && !id('bookmarks-notice')`);
      await ctrl('w'); await wait(`!tab('ops.log')`); await open('ops.log');
      await expect('and reopening the file', deltas);
    },
  },
  {
    name: 'bookmark-csv-window', checks: ['BM-01:2'],
    async run({open, key, click, hit, wait, expect, read}, app) {
      const rows = Array.from({length: 700}, (_, i) => `${i},value${i}`);
      rows[2] = '2,"target\ncontinuation"';
      rows[5] = '5,' + 'x'.repeat(33000);
      await writeFile(join(app.dir, 'long.csv'), ['id,value', ...rows].join('\n'));
      await open('long.csv'); await wait(`visible(id('status-encoding-select'))`);
      await click(`q('[data-source-content]',id('log-line-4'))`); await key('F2'); await wait(`visible(id('bookmark-jump-4'))`);
      await click(`id('text-mode-source-btn').nextElementSibling`);
      const writes = app.calls.get('doc_apply_bookmark_intent');
      await click(`q('tr[data-bm-blocked] td:last-child',id('csv-table-view'))`);
      await key('F2');
      await expect('truncated record cannot toggle another bookmark', `visible(id('bookmarks-notice')) && visible(id('bookmark-jump-4')) && all('[data-testid^=bookmark-jump-]').length===1`);
      if (writes !== app.calls.get('doc_apply_bookmark_intent')) throw Error('Truncated row sent a write');
      await hit('csv-cell-3-0'); await key('F2'); await wait(`visible(id('bookmark-jump-3'))`);
      await wait(`visible(id('csv-col-stats-range')) && !id('csv-stats-pending')`);
      await hit('csv-th-0'); await wait(`text(id('csv-th-0')).includes('▲') && !id('csv-sort-status-badge')`);
      await hit('csv-th-0');
      await wait(`visible(id('csv-cell-701-0')) && !id('csv-cell-3-0')`, 'long table sorted descending');
      const here = `(() => { const c=id('csv-cell-3-1'), s=id('text-virtual-scroller');
        if (!c || c.closest('tr').dataset.bmActive!=='true') return false;
        const box=c.getBoundingClientRect(); return box.top>=id('csv-sticky-thead').getBoundingClientRect().bottom-1 &&
          box.bottom<s.getBoundingClientRect().bottom && s.scrollTop>0 && text(c).includes('target'); })()`;
      for (const line of [4,3]) {
        await hit(`bookmark-jump-${line}`);
        await expect(`source line ${line} reaches the same visible record after reverse sorting`,here);
        await read(`id('text-virtual-scroller').scrollTop=0`);
        await wait(`visible(id('csv-cell-701-0')) && !id('csv-cell-3-0')`, `scroll back to sorted top after ${line}`);
      }
    },
  },
  {
    name: 'bookmark-virtual-json', checks: ['BM-01:2'],
    async run({open, key, hit, wait, expect, read, ctrl, click}, app) {
      const file = 'pages.json';
      await writeFile(join(app.dir,file), '[\n'+Array.from({length:330},(_,i)=>i).join(',\n')+'\n]');
      const enter = async () => {
        await open(file); await wait(`visible(id('status-encoding-select'))`);
        if (await read(`id('text-mode-source-btn').ariaPressed==='true'`)) await hit('json-tree-toggle-btn');
        await wait(`visible(id('json-row-$[0]'))`);
      };
      const scroller = `id('json-tree-rows').parentElement.parentElement`;
      await enter();
      await read(`${scroller}.scrollTop=${scroller}.scrollHeight`);
      await click(`q('button',q('[data-bm-blocked]', id('json-tree-rows')))`);
      await wait(`!id('json-row-$[0]') && ${scroller}.scrollHeight>7000`);
      await read(`${scroller}.scrollTop=${scroller}.scrollHeight`);
      await hit('json-row-$[320]'); await key('F2'); await wait(`visible(id('bookmark-jump-321'))`);
      await ctrl('w'); await wait(`!id('viewer-document-bar')`); await enter();
      await hit('bookmark-jump-321');
      await expect('reopens a later virtual page with target in viewport', `(() => {
        const row = id('json-row-$[320]'); if (row?.dataset.bmActive!=='true') return false;
        const box = row.getBoundingClientRect(), view = ${scroller}.getBoundingClientRect();
        return box.top>=view.top && box.bottom<=view.bottom && text(row).includes('320'); })()`);
    },
  },
  {
    name:'bookmark-node-offsets', checks:['BM-01:2'],
    async run({open, hit, expect, read, wait, key, click, ctrl}, app) {
      for (const [file, content, toggle, row] of [
        ['compact.json', '{"中文🙂":true,"dup":11,"dup":22,}', 'json-tree-toggle-btn', 'json-row-$.dup'],
        ['compact.xml', Buffer.from('\uFEFF<r a=">">中文🙂<![CDATA[<foo/>]]><foo>11</foo><foo>22</foo></r>', 'utf16le'), 'xml-tree-toggle-btn', 'xml-node-foo'],
      ]) {
        await writeFile(join(app.dir,file),content);
        const nodes = `all('[data-testid="${row}"]')`;
        const jumps = `all('[data-testid="bookmark-jump-0"]')`;
        const enter = async () => {
          await open(file); await wait(`visible(id('status-encoding-select'))`);
          if (await read(`id('text-mode-source-btn').ariaPressed==='true'`)) await hit(toggle);
          await wait(`${nodes}.length===2`, `${file} repeated nodes`);
        };
        await enter();
        for (const order of [1,0]) {
          await click(`${nodes}[${order}]`); await key('F2'); await wait(`${jumps}.length===${2-order}`,`${file} same-line toggle`);
        }
        const expected = [11,22].map(value => Buffer.isBuffer(content)
          ? content.indexOf(Buffer.from(`<foo>${value}`, 'utf16le')) : Buffer.from(content).indexOf(String(value)));
        await expect(`${file}: persisted byte offsets match the unmodified input`,
          `${stored}.then(rows=>JSON.stringify(rows.map(r=>r.anchor.start_byte).sort((a,b)=>a-b))==='${JSON.stringify(expected)}')`);
        await key('F2',8);
        await expect(`${file}: next on the same physical line`, `${nodes}[1]?.dataset.bmActive==='true'`);
        await key('F2',10);
        await expect(`${file}: previous on same line`, `${nodes}[0]?.dataset.bmActive==='true'`);
        await ctrl('w'); await wait(`!id('viewer-document-bar')`); await enter();
        await click(`${jumps}[1]`);
        await expect(`${file}: second node restored, not first match`, `${nodes}[1]?.dataset.bmActive==='true' && text(${nodes}[1]).includes('22')`);
        await key('F2'); await expect(`${file}: only one of the pair is removed`, `${jumps}.length===1`);
        await click(`${jumps}[0]`); await expect(`${file}: surviving bookmark is the first`, `${nodes}[0]?.dataset.bmActive==='true'`);
        await ctrl('w'); await wait(`!id('viewer-document-bar')`);
      }
    },
  },
  {
    name:'bookmark-lazy-tree', checks:['BM-01:2'],
    async run({open,hit,wait,read,key,expect,ctrl,click},app) {
      await writeFile(join(app.dir,'large-tree.json'), '{\n"branch":{"inner":{"target":"hello"}},\n"pad":"'+'p'.repeat(5*1024*1024)+'"}');
      const enter = async () => {
        await open('large-tree.json'); await wait(`visible(id('status-encoding-select'))`);
        if (await read(`id('text-mode-source-btn').ariaPressed==='true'`)) await hit('json-tree-toggle-btn');
        await wait(`visible(id('lazy-json-node-$.branch'))`);
      };
      const pick = path => click(`q('span',id('lazy-json-node-$.${path}'))`);
      await enter();
      // Make the tree-mode save complete before F2 opens the panel. Otherwise
      // the debounce can accidentally include both actions in one snapshot.
      const until = performance.now() + 4500;
      while (!app.calls.get('doc_save_reading_state')) {
        if (performance.now() > until) throw Error('Missing tree-mode reading state');
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      await pick('branch'); await pick('branch.inner');
      await pick('branch.inner.target'); await key('F2'); await wait(`visible(id('bookmark-jump-1'))`);
      await ctrl('w'); await wait(`!id('viewer-document-bar')`); await enter(); await hit('bookmark-jump-1');
      await expect('unmounted JSON ancestors restored from byte intervals', `id('lazy-json-node-$.branch.inner.target')?.dataset.bmActive==='true'`);
    },
  },
  {
    name: 'bookmark-structured', checks: ['BM-01:1','BM-01:2'],
    async run({open, expect, wait, hit, key, click, ctrl, read, type}, app) {
      const table = 'id,value\n1,"first\nrecord"\n2,second\n3,third\n';
      const cases = [
        ['story.txt','Chapter 1\n\nFirst paragraph\n\nSecond paragraph','prose-reader-view','prose-reader-toggle-btn',2,4],
        ['demo.csv',table,'csv-table-view',null,1,3],
        ['demo.tsv',table.replaceAll(',', '\t'),'csv-table-view',null,1,3],
        ['tree.json','{\n  "dup":"first",\n  "dup":"second"\n}','json-tree-view','json-tree-toggle-btn',1,2],
        ['settings.ini','[demo]\nalpha=one\nbeta=two','config-structured-view','config-view-toggle-btn',1,2],
        ['tags.xml','<root><!-- <item/> -->\n<item>one</item>\n<item>two</item>\n</root>','xml-tree-view','xml-tree-toggle-btn',1,2],
        ['.gitignore','# Test\n*.aaa\n!keep.aaa','ignore-rules-view','ignore-rules-toggle-btn',1,2],
      ];
      for (const [file, body, view, toggle, a, b] of cases) {
        const row = n => `q('[data-bm-line="${n}"]',id('${view}'))`;
        const target = n => toggle ? row(n) : `id('csv-cell-${n}-0')`;
        const active = n => `visible(id('${view}')) && ${row(n)}?.dataset.bmActive==='true'`;
        const enter = async () => {
          await open(file); await wait(`visible(id('text-mode-source-btn'))`);
          if (file === '.gitignore') await wait(`visible(id('ignore-rules-view'))`);
          if (await read(`id('text-mode-source-btn').ariaPressed==='true'`)) await click(toggle ? `id('${toggle}')` : `id('text-mode-source-btn').nextElementSibling`);
          await wait(`visible(${target(a)})`,`${file} rendering original row ${a}`);
        };
        await writeFile(join(app.dir,file),body);
        await enter();
        await click(target(a)); await key('F2'); await wait(`visible(id('bookmark-jump-${a}'))`);
        await click(target(b)); await key('F2');
        await expect(`${file}: both original positions saved`, `visible(id('bookmark-jump-${a}')) && visible(id('bookmark-jump-${b}'))`);
        await expect(`${file}: both anchors persisted`, `${stored}.then(rows=>rows.map(r=>r.anchor.line_hint).sort().join(',')==='${a},${b}')`);
        await key('F2',10); await expect(`${file}: previous stays in reader`, active(a));
        await key('F2',8); await expect(`${file}: next stays in reader`, active(b));
        await key('F2'); await expect(`${file}: repeat removes only the second`, `!id('bookmark-jump-${b}') && visible(id('bookmark-jump-${a}'))`);
        if (!toggle) { await hit('csv-th-0'); await hit('csv-th-0'); await wait(`q('tbody tr',id('csv-table-view'))?.dataset.bmLine==='4'`); }
        if (file==='tags.xml') await click(`q('button',id('xml-node-root'))`);
        await hit(`bookmark-jump-${a}`); await expect(`${file}: reader jumps to original row`, active(a));
        if (!toggle) {
          await hit('csv-filter-input'); await type('third'); await wait(`!id('csv-cell-1-0') && visible(id('csv-cell-4-0'))`);
          await hit(`bookmark-jump-${a}`); await expect(`${file}: hidden record leaves filter intact`, `visible(id('bookmarks-notice')) && id('csv-filter-input').value==='third' && !id('csv-cell-1-0')`);
        }
        await ctrl('w'); await wait(`!id('viewer-document-bar')`);
        await enter(); await hit(`bookmark-jump-${a}`); await expect(`${file}: survives reopen`, active(a));
        await ctrl('w'); await wait(`!id('viewer-document-bar')`);
      }
    },
  },
  {
    name: 'bookmark-unsupported-view', checks: ['BM-01:2'],
    async run({open, expect, wait, hit, key, click}, app) {
      await writeFile(join(app.dir, 'guard.xml'), '<root>\n<first/>\n<second/>\n</root>');
      await open('guard.xml'); await wait(`visible(id('text-mode-source-btn'))`);
      await hit('text-mode-source-btn'); await hit('log-line-1'); await key('F2');
      await expect('source bookmark is saved', `visible(id('bookmark-jump-1'))`);
      const writes = app.calls.get('doc_apply_bookmark_intent');
      await hit('xml-tree-toggle-btn'); await hit('xml-submode-formatted');
      await click(`id('xml-formatted-pre')`);
      await key('F2'); await key('F2',8);
      await expect('unsupported representation keeps its reader and bookmark', `visible(id('xml-formatted-pre')) && id('bookmark-jump-1')?.disabled && id('bookmarks-next-btn')?.disabled`);
      if (writes!==app.calls.get('doc_apply_bookmark_intent')) throw Error('Unexpected hidden-source mutation');
      await hit('text-mode-source-btn'); await hit('bookmark-jump-1');
      await expect('same record is still reachable in source', `text(id('log-line-1')).includes('first')`);
    },
  },
  {
    name: 'markdown-f2', checks: ['MD-05:1'],
    async run({ open, expect, wait, read, key, click, hit }, app) {
      await writeFile(join(app.dir,'positions.md'), Array.from({length: 80}, (_, i) => `Paragraph ${i}\n\n`).join(''));
      await open('positions.md');
      await wait(`visible(id('md-article')) && visible(id('status-encoding-select'))`, 'Markdown viewer initialized');
      const paragraph = line => `q('p[data-source-line="${line}"]',id('md-article'))`;
      const atTop = line => `Math.abs(${paragraph(line)}.getBoundingClientRect().top-id('md-article').parentElement.getBoundingClientRect().top)<3`;
      await click(paragraph(2)); await key('F2'); await wait(`visible(id('bookmark-jump-2'))`);
      await click(paragraph(6)); await key('F2');
      await expect('F2 on two different paragraphs keeps both bookmarks', `visible(id('bookmark-jump-2')) && visible(id('bookmark-jump-6'))`);
      await key('F2');
      await expect('F2 again removes only the bookmark on that paragraph', `visible(id('bookmark-jump-2')) && !id('bookmark-jump-6')`);
      await read(`${paragraph(90)}.scrollIntoView({block:'start',behavior:'instant'})`);
      await wait(atTop(90)); await key('F2');
      await expect('scrolling replaces the old clicked paragraph as the F2 target', `visible(id('bookmark-jump-2')) && visible(id('bookmark-jump-90')) && !id('bookmark-jump-6')`);
      await hit('bookmark-jump-2'); await expect('click returns to the first paragraph in the reader', atTop(2));
    },
  },
  {
    name: 'markdown-bookmarks', checks: ['MD-05:1','MD-05:2'],
    async run({ open, hit, expect, wait, read, key, click, ctrl, button }, app) {
      const filler = Array.from({length: 1800}, (_, i) => `Paragraph ${i} ${'example '.repeat(240)}\n\n`).join('');
      const deepLine = 3602;
      await writeFile(join(app.dir,'bookmarks.md'), '# Start\n\n'+filler+'# Deep chapter\n\n'+filler);
      await open('bookmarks.md');
      await wait(`visible(id('md-truncated-banner'))`);
      const position = (line, root) => `q('[data-source-line="${line}"]:is(h1,p)',id('${root}'))`;
      const nearTop = (line) => `(() => {const s=id('md-chunked-scroller'), el=${position(line,'md-chunked-scroller')};
        return el && Math.abs(el.getBoundingClientRect().top-s.getBoundingClientRect().top)<48;})()`;
      await key('F2'); await expect('preview bookmarks the opening heading', `visible(id('bookmark-jump-0'))`);
      await hit('md-open-chunked-btn');
      if (!await read(`visible(id('markdown-toc-panel'))`)) await hit('md-toc-toggle-btn');
      await click(`find('button','Deep chapter',id('markdown-toc-panel'))`);
      await expect('deep chapter reached past preview limit', nearTop(deepLine));
      await key('F2'); await expect('chunked preview bookmarks the deep heading', `visible(id('bookmark-jump-${deepLine}'))`);
      await hit('bookmark-jump-0'); await expect('click returns to opening chunk', nearTop(0));
      await hit('md-open-chunked-btn');
      await expect('back in bounded preview', `visible(id('md-article')) && !id('md-chunked-scroller')`);
      await hit(`bookmark-jump-${deepLine}`); await expect('click loads the marked chapter in the reader', nearTop(deepLine));
      await ctrl('w'); await wait(`!tab('bookmarks.md')`);
      await open('bookmarks.md');
      await wait(`visible(id('md-truncated-banner')) && visible(id('md-chunked-scroller')) && !!q('[data-chunk-id]')`, 'reopened Markdown reader ready');
      await hit('bookmark-jump-0'); await expect('persisted bookmark reopens at the first heading', nearTop(0));
      await key('F2',8); await expect('next persisted bookmark returns to the deep heading', nearTop(deepLine));
      await button('Switch to source view'); await hit('bookmark-jump-0');
      await expect('the same bookmark reveals its original line in source mode', `visible(id('text-virtual-scroller')) && text(id('log-line-0')).includes('# Start') && !id('md-chunked-scroller')`);
    },
  },
  {
    name: 'markdown-source-copy', checks: ['MD-04:1','MD-04:2'],
    async run({ open, button, expect, wait, read, ctrl, click, type }, app) {
      const lines = Array.from({length: 900}, (_, i) => i % 17 ? `row ${i} 中文🙂\t${'sample '.repeat(55)}` : '');
      const records = lines.map((s,i) => s + (i%3 ? '\r\n' : '\n'));
      await writeFile(join(app.dir,'copy.md'), '\uFEFF'+records.join(''));
      await open('copy.md'); await button('Switch to source view');
      const field = `q('[data-source-content="2"]')`;
      await wait(`visible(${field})`);
      // A genuine mouse gesture at a character boundary (including syntax-token spans).
      const pos = (line, offset) => read(`(() => {const el=q('[data-source-content="${line}"]');
        const w=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);let n,i=${offset};
        while((n=w.nextNode())) {if(i<=n.length){const r=document.createRange();r.setStart(n,i);r.collapse(true);
          const b=r.getBoundingClientRect();return {x:b.left+.1,y:b.top+b.height/2};}i-=n.length;}})()`);
      const mouse = (type, pos, args) => app.send('Input.dispatchMouseEvent',{type,...pos,...args});
      const lo = await pos(2,3);
      await mouse('mousePressed',lo,{button:'left',buttons:1,clickCount:1});
      await mouse('mouseWheel',lo,{deltaX:0,deltaY:6000,buttons:1});
      await expect('the drag anchor row is unmounted while the button is down', `!${field}`);
      const n = await read(`Number(q('[data-source-content]').dataset.sourceContent)+3`);
      const hi = await pos(n,10);
      await mouse('mouseMoved',hi,{button:'left',buttons:1});
      await mouse('mouseReleased',hi,{button:'left',clickCount:1}); await ctrl('c');
      const expected = records.slice(2,n).join('').slice(3)+lines[n].slice(0,10);
      const copied = async (index, wanted) => {
        await wait(`window.qaCopies.length===${index+1}`, 'clipboard data');
        if (await read(`window.qaCopies[${index}].text`) !== wanted) throw Error('Clipboard text differs from the selected source');
      };
      await copied(0,expected);
      await mouse('mousePressed',hi,{button:'left',buttons:1,clickCount:1});
      await mouse('mouseWheel',hi,{deltaX:0,deltaY:-6500,buttons:1});
      await wait(`visible(${field})`);
      await mouse('mouseMoved',lo,{button:'left',buttons:1});
      await mouse('mouseReleased',lo,{button:'left',clickCount:1}); await ctrl('c');
      await copied(1,expected);
      await ctrl('a'); await mouse('mouseWheel',lo,{deltaX:0,deltaY:11000});
      await expect('full selection still highlights source after recycling the window', `!${field} &&
        id('text-virtual-scroller').contains(getSelection().anchorNode) && !getSelection().isCollapsed`);
      await ctrl('c'); await copied(2, records.join(''));
      await ctrl('f'); await click(search); await type('only this query'); await ctrl('a');
      await expect('find field retains native Select All', `active()===${search} && active().selectionStart===0 && active().selectionEnd===15`);
      // The first detection sample contains only CR. A later LF and CRLF must survive,
      // even inside an oversized line and without a newline at EOF.
      const classic = '# mixed\r'+('正文🙂\t'.repeat(15000))+'\r尾\n下一行\r\nEND';
      await writeFile(join(app.dir,'classic.md'), Buffer.from('\uFEFF'+classic,'utf16le'));
      await open('classic.md'); await button('Switch to source view');
      await expect('switching to source puts keyboard focus on its text', `active()===id('text-virtual-scroller')`);
      await ctrl('a'); await ctrl('c'); await copied(3, classic);
    },
  },
  {
    name: 'text-source-copy', checks: ['P2-47:4','P2-47:5'],
    async run({ open, expect, wait, read, ctrl, right, hit }, app) {
      const mouse = (type, pos, args) => app.send('Input.dispatchMouseEvent',{type,...pos,...args});
      const field = n => `q('[data-source-content="${n}"]')`;
      const pos = (line, offset) => read(`(() => {const w=document.createTreeWalker(${field(line)},NodeFilter.SHOW_TEXT);
        let n,i=${offset}; while((n=w.nextNode())) {if(i<=n.length){const r=document.createRange();r.setStart(n,i);r.collapse(true);
          const b=r.getBoundingClientRect();return {x:b.left+.1,y:b.top+b.height/2};}i-=n.length;}})()`);
      const press = async (at, args = {}) => {
        await mouse('mousePressed',at,{button:'left',buttons:1,clickCount:1,...args});
        await mouse('mouseReleased',at,{button:'left',clickCount:1,...args});
      };
      let copies = 0;
      const copied = async (label, wanted) => {
        copies++;
        await wait(`window.qaCopies.length===${copies}`, label);
        const text = await read(`window.qaCopies[${copies-1}].text`);
        if (text !== wanted) throw Error(`${label}: copied ${text.length} characters instead of ${wanted.length}`);
      };
      const first = () => read(`Number(q('[data-source-content]').dataset.sourceContent)+3`);

      const records = Array.from({length: 900}, (_, i) => `row ${i} 中文🙂 sample text${i%3 ? '\r\n' : '\n'}`);
      const body = i => records[i].trimEnd();
      await writeFile(join(app.dir,'plain.txt'), records.join(''));
      await open('plain.txt'); await wait(`visible(${field(2)})`);
      await ctrl('a'); await ctrl('c');
      await copied('Select All right after opening copies the whole file and nothing else', records.join(''));

      const start = await pos(2,4);
      await mouse('mousePressed',start,{button:'left',buttons:1,clickCount:1});
      await mouse('mouseWheel',start,{deltaX:0,deltaY:6000,buttons:1});
      await wait(`!${field(2)}`);
      const n = await first(), end = await pos(n,5);
      await mouse('mouseMoved',end,{button:'left',buttons:1});
      await mouse('mouseReleased',end,{button:'left',clickCount:1});
      const expected = records.slice(2,n).join('').slice(4)+body(n).slice(0,5);
      await right(field(n - 1)); await hit('ctx-copy-selection');
      await copied('the menu copies a drag across several screens', expected);
      await ctrl('c');
      await copied('the selection survives the menu', expected);

      await press(end);
      await mouse('mouseWheel',end,{deltaX:0,deltaY:3000});
      await wait(`!${field(n)}`);
      const m = await first();
      await press(await pos(m,3),{modifiers:8});
      await ctrl('c');
      await copied('Shift+click extends from the last click', records.slice(n,m).join('').slice(5)+body(m).slice(0,3));

      const word = await pos(m,body(m).indexOf('sample')+2);
      await press(word); await press(word,{clickCount:2});
      // Windows includes the space after a double-clicked word.
      const picked = await read('getSelection().toString()');
      if (picked.trim() !== 'sample') throw Error(`Double click selected ${JSON.stringify(picked)}`);
      await mouse('mouseWheel',word,{deltaX:0,deltaY:3000});
      await wait(`!${field(m)}`);
      await ctrl('c');
      await copied('a double-clicked word stays selected off screen', picked);

      await right(field(await first())); await hit('ctx-select-all'); await ctrl('c');
      await copied('Select All from the menu covers a long file', records.join(''));

      const logs = Array.from({length: 700}, (_, i) => `2026-01-01T10:00:00Z INFO worker-${i} finished\n`).join('');
      await writeFile(join(app.dir,'service.log'), logs);
      await open('service.log'); await wait(`tab('service.log') && text(${field(1)}).includes('worker-1 ')`);
      await ctrl('a'); await ctrl('c');
      await copied('a log with pinned columns copies its original text', logs);

      // Following a log: new lines must not drop or change what is selected.
      await hit('tail-toggle-btn');
      await wait(`!${field(1)} && !!q('[data-source-content="699"]')`, 'tail at the end');
      const from = await pos(697,3), to = await pos(698,10);
      await mouse('mousePressed',from,{button:'left',buttons:1,clickCount:1});
      await mouse('mouseMoved',to,{button:'left',buttons:1});
      await mouse('mouseReleased',to,{button:'left',clickCount:1});
      await appendFile(join(app.dir,'service.log'), '2026-01-01T10:00:01Z INFO appended\n'.repeat(40));
      await wait(`visible(id('tail-paused-banner'))`, 'new lines noticed', 8000);
      await ctrl('c');
      const line = n => `2026-01-01T10:00:00Z INFO worker-${n} finished\n`;
      await copied('appended lines leave the selection alone', line(697).slice(3)+line(698).slice(0,10));

      await writeFile(join(app.dir,'huge.txt'), Buffer.alloc(65*1024*1024, 'a line of a very long file\n'));
      await open('huge.txt'); await wait(`tab('huge.txt') && text(${field(1)}).includes('very long file')`);
      await ctrl('a'); await ctrl('c');
      await expect('a selection over the limit is refused with a reason', `text(id('source-copy-error')).includes('64 MiB')`);
      await expect('one copy per command', `window.qaCopies.length===${copies}`);
    },
  },
  {
    name: 'gzip-budget', checks: ['LOG-02:2'], heavy: true,
    async run({ open, expect, ctrl }, app) {
      samples(app,'gzip');
      await writeFile(join(app.dir,'next.log.gz'), gzipSync('2026-01-01 INFO restored-after-close'));
      await open('over.log.gz');
      await expect('memory cap disclosed alongside recovered lines; no live tail', `text(id('gzip-incomplete')).includes('memory limit') && visible(id('log-line-0')) && !id('tail-toggle-btn')`,30000);
      await open('next.log.gz');
      await expect('second gzip is refused while the first owns the budget', `visible(id('shell-error-banner')) && !tab('next.log.gz') && visible(id('gzip-incomplete'))`);
      await ctrl('w'); await expect('large file closed', `visible(q('main h1'))`);
      await open('next.log.gz');
      await expect('released budget allows second file to render', `text(id('log-line-0')).includes('restored-after-close') && !id('gzip-incomplete')`);
    },
  },
  {
    name: 'markdown-refresh', checks: ['MD-01+MD-02:4','MD-01+MD-02:5'],
    async run({ open, hit, expect, click, read, ctrl }, app) {
      const path = join(app.dir,'refresh.md');
      await writeFile(path, '# First\n\n```js\nconst book = 1;\n```\n\n'+('paragraph '.repeat(210)+'\n\n').repeat(3200));
      await open('refresh.md'); await hit('md-open-chunked-btn');
      await expect('initial chunk renders', `text(id('md-chunked-scroller')).includes('const book')`);
      await hit('md-width-toggle-btn');
      await hit('md-open-chunked-btn');
      await expect('return to preview restores formatted code', `visible(id('md-code-lang-badge')) && text(id('md-article')).includes('const book') && !id('md-chunked-scroller')`);
      await hit('md-open-chunked-btn');
      await expect('second entry works', `text(id('md-chunked-scroller')).includes('const book')`);
      const previous = await read(`q('[data-testid^=open-tab-]').dataset.testid`);
      await appendFile(path,'\n# Appended chapter\n\nNew edition marker.\n');
      await ctrl('r');
      await expect('reload keeps segmented mode', `!id('${previous}') && id('md-open-chunked-btn')?.ariaPressed==='true' && visible(id('md-toc-toggle-btn')) && text(id('md-chunked-scroller')).includes('const book')`);
      if (!await read(`visible(id('markdown-toc-panel'))`)) await hit('md-toc-toggle-btn');
      await click(`find('button','Appended chapter',id('markdown-toc-panel'))`);
      await expect('new heading reaches the appended text beyond the initial preview', `text(id('md-chunked-scroller')).includes('New edition marker.')`);
    },
  },
  {
    name: 'diff-over-limit', checks: ['TXT-04:1','TXT-04:2'],
    async run({ open, hit, expect, click }, app) {
      await writeFile(join(app.dir,'long-peer.txt'), 'A repeated row\n'.repeat(51000));
      await open('unicode','long-peer.txt');
      await expect('first document readable', `text(id('log-line-1')).includes('中文🙂')`);
      await hit('log-tools-menu-btn'); await hit('diff-open-btn');
      await click(`find('[data-testid=diff-pick-tab-btn]','long-peer.txt')`);
      await expect('over-budget peer displays a bounded diff warning', `visible(id('diff-too-large-banner')) && text(id('diff-too-large-banner')).length>0`);
      await hit('diff-exit-btn');
      await expect('exit restores original source', `!id('text-diff-view') && text(id('log-line-1')).includes('中文🙂')`);
    },
  },
  {
    name: 'markdown-limit', checks: ['MD-01+MD-02:6'],
    async run({ open, hit, expect }, app) {
      await writeFile(join(app.dir,'limits.md'), '# Start\n\n'+'paragraph with enough content for the streaming path\n\n'.repeat(126000)+'# Beyond limit\n');
      await open('limits.md'); await hit('md-open-chunked-btn');
      await expect('reader discloses line cap and still renders indexed paragraphs', `visible(id('md-chunk-truncated')) && text(id('md-chunked-scroller')).includes('paragraph')`, 12000);
      await hit('md-truncated-switch-source-btn');
      await expect('source is still accessible beyond preview budget', `visible(id('text-virtual-scroller'))`);
    },
  },
  {
    name: 'text-outline', checks: ['UI-01:4','UI-01:2'],
    async run({ open, hit, expect, click, key }, app) {
      const lines = ['第一章 少年', ...Array(600).fill('第一章的内容是关于少年成长的故事。'), '第二章：远行', '幸好带了指南针', ...Array(100).fill('后文')];
      await writeFile(join(app.dir,'novel.txt'), lines.join('\n'));
      await open('novel.txt'); await hit('code-outline-toggle-btn');
      await expect('only real chapter headings appear', `all('[data-testid^=code-outline-item-]').length===2`);
      await click(`find('button','远行',id('code-outline-panel'))`);
      await expect('selecting the second chapter reveals its first sentence', `text(id('log-line-602')).includes('幸好带了指南针') && !id('log-line-0')`);
      await key('Escape'); await expect('outline closes, not the book', `!id('code-outline-panel') && visible(id('log-line-602'))`);
    },
  },
  {
    name: 'json-partial', checks: ['JSON-01:3'],
    async run({ open, wait, hit, type, expect, read }, app) {
      await writeFile(join(app.dir,'partial.json'), `{"key":{"id":90071992547409931},"key":{"id":90071992547409932},"padding":"${'j'.repeat(5*1024*1024)}","tail":`);
      await open('partial.json'); await wait(`visible(id('json-tree-toggle-btn'))`);
      if (!await read(`id('json-tree-toggle-btn').ariaPressed==='true'`)) await hit('json-tree-toggle-btn');
      await hit('large-json-search-input'); await type('9007199254740993'); await hit('large-json-search-btn');
      await expect('incomplete JSON reports error while retaining two hits', `visible(id('large-json-search-error')) && visible(id('large-json-search-hit-1'))`);
      await hit('large-json-search-hit-1');
      await expect('second duplicate resolves to its exact integer', `text(id('large-json-tree-body')).includes('90071992547409932')`);
    },
  },
  {
    name: 'unicode-find', checks: ['TXT-05:1','TXT-05:2'],
    async run({ open, ctrl, hit, type, click, expect, key }) {
      await open('unicode');
      await expect('Chinese and emoji visible', `text(id('log-line-1')).includes('中文🙂')`);
      await ctrl('f'); await hit('search-regex-toggle'); await click(search);
      await type('\\p{Script=Han}+');
      await expect('one match and a highlight on the Chinese characters', `text(id('search-results-count-trigger')).includes('1 / 1') && text(q('mark',id('log-line-1')))==='中文'`);
      await ctrl('a'); await type('[unclosed');
      await expect('bad expression reports an error in the search bar', `visible(q('[role=alert]',id('text-search-filter-bar')))`);
      await ctrl('a'); await type('🙂');
      await expect('next valid query replaces error and highlights the whole emoji', `!q('[role=alert]',id('text-search-filter-bar')) && text(q('mark',id('log-line-1')))==='🙂'`);
      await key('Escape');
      await expect('search closes with document intact', `!id('text-search-filter-bar') && text(id('log-line-1')).includes('中文🙂')`);
    },
  },
  {
    name: 'log-wrap-tall-line', checks: ['LOG-23:1'],
    async run({ open, hit, key, expect, read }, app) {
      const tallLine = '2026-12-04T10:00:00Z INFO ' + 'wrapped-segment-'.repeat(500) + 'END-OF-WRAPPED-LINE';
      const lines = [
        tallLine,
        '2026-12-04T10:00:00Z INFO second-record-line',
        ...Array.from({ length: 2000 }, (_, i) => `2026-12-04T10:00:00Z INFO filler-${i + 3}`),
      ];
      await writeFile(join(app.dir, 'scroll-wrap.log'), lines.join('\n') + '\n');
      await open('scroll-wrap.log');
      await expect('first record renders before wrapping', `text(id('log-line-0')).includes('wrapped-segment-')`, 10000);
      await hit('text-wrap-toggle-btn');
      await expect('wrap makes the first row taller than the viewport', `(() => {
        const row = id('log-line-0'), sc = id('text-virtual-scroller');
        return row && sc && row.offsetHeight > sc.clientHeight * 1.5;
      })()`, 10000);
      for (let i = 0; i < 6; i += 1) await key('ArrowDown');
      await expect('sub-line offset exposes the middle of the tall row', `(() => {
        const layer = id('text-viewport-layer'), row = id('log-line-0');
        return Number(id('text-viewport-offset').dataset.offsetPx) > 0 && visible(row) &&
          row.getBoundingClientRect().top < layer.getBoundingClientRect().top - 100;
      })()`);
      let leftTallRow = false;
      for (let i = 0; i < 160 && !leftTallRow; i += 1) {
        await key('ArrowDown');
        // Wait for this key to either advance the sub-line offset or finish
        // loading the next window after leaving the tall row.
        for (let poll = 0; poll < 20; poll += 1) {
          const state = await read(`(() => {
            const first = q('[data-testid="text-viewport-layer"] [data-testid^="log-line-"]');
            return { first: first?.dataset.testid ?? '',
              offset: Number(id('text-viewport-offset')?.dataset.offsetPx ?? 0) };
          })()`);
          if (state.first === 'log-line-1') { leftTallRow = true; break; }
          if (state.offset > 0) break;
          await sleep(25);
        }
      }
      await expect('leaving the tall row shows the next line and resets offset', `visible(id('log-line-1')) &&
        text(id('log-line-1')).includes('second-record-line') &&
        Number(id('text-viewport-offset').dataset.offsetPx) === 0`);
      await hit('text-wrap-toggle-btn');
      await key('ArrowDown');
      await expect('wrap-off scrolling still advances one logical line per key', `visible(id('log-line-2')) &&
        text(id('log-line-2')).includes('filler-3') &&
        Number(id('text-viewport-offset').dataset.offsetPx) === 0`);
    },
  },
  {
    name: 'log-scroll-drag', checks: ['LOG-23:2','LOG-23:3'],
    async run({ open, expect, read }, app) {
      const total = 200_000;
      const lines = new Array(total);
      lines[0] = '2026-12-04T10:00:00Z INFO FIRST-LINE-MARKER';
      lines[total - 1] = '2026-12-04T10:00:00Z INFO LAST-LINE-MARKER';
      for (let i = 1; i < total - 1; i += 1) lines[i] = `2026-12-04T10:00:00Z INFO record-${i}`;
      await writeFile(join(app.dir, 'scroll-drag.log'), lines.join('\n') + '\n');
      await open('scroll-drag.log');
      await expect('first log line renders', `visible(id('log-line-0')) &&
        text(id('log-line-0')).includes('FIRST-LINE-MARKER')`, 15000);
      // The first rows show before the file is indexed. The scrollbar follows, and takes a
      // moment longer to react to the mouse.
      await expect('scrollbar covers the indexed file', `(() => { const s = id('text-virtual-scroller');
        return s.scrollHeight > 1e6 && s.offsetWidth > s.clientWidth; })()`, 15000);
      await sleep(250);
      const geo = await read(`(() => {
        const s = id('text-virtual-scroller'), r = s.getBoundingClientRect();
        const track = s.offsetWidth - s.clientWidth;
        // Chromium on Windows reserves scrollbar arrow buttons at both ends;
        // the draggable thumb sits inside them even at scrollTop 0/max.
        return { x: r.left + s.clientWidth + track / 2, top: r.top + 20,
          bottom: r.top + s.clientHeight - 26, track, virtual: s.scrollHeight };
      })()`);
      if (geo.track <= 0) throw Error(`Expected a native scrollbar, got track width ${geo.track}`);
      const mouse = (type, y, buttons) => app.send('Input.dispatchMouseEvent', {
        type, x: geo.x, y, button: 'left', buttons, clickCount: 1,
      });
      const readHint = () => read(`(() => {
        const h = id('scroll-drag-target'), s = id('text-virtual-scroller');
        return { text: text(h), top: s.scrollTop,
          first: q('[data-testid="text-viewport-layer"] [data-testid^="log-line-"]')?.dataset.testid ?? '' };
      })()`);
      const midY = Math.round((geo.top + geo.bottom) / 2);
      await mouse('mouseMoved', geo.top, 0);
      await mouse('mousePressed', geo.top, 1);
      for (let y = geo.top + 20; y < midY; y += 20) await mouse('mouseMoved', y, 1);
      await mouse('mouseMoved', midY, 1);
      const settled = async ok => {
        let state;
        for (let i = 0; i < 40 && !ok(state = await readHint()); i++) await sleep(50);
        return state;
      };
      const midOk = s => /Line [\d,]+/.test(s?.text) && s.top > 0 && !/^log-line-0$/.test(s.first);
      const mid = await settled(midOk);
      if (!midOk(mid)) {
        throw Error(`Mid-drag hint/position missing: ${JSON.stringify(mid)}`);
      }
      // Dragging past the track end clamps the thumb to the true bottom.
      const pageBottom = await read(`innerHeight - 1`);
      for (let y = midY + 40; y < pageBottom; y += 40) await mouse('mouseMoved', y, 1);
      await mouse('mouseMoved', pageBottom, 1);
      await sleep(160);
      const bottom = await readHint();
      const bottomLine = Number((bottom.text.match(/[\d,]+/) ?? ['0'])[0].replaceAll(',', ''));
      if (!bottomLine || bottomLine < total - 100) {
        throw Error(`Bottom drag did not reach the tail hint: ${JSON.stringify(bottom)}`);
      }
      await expect('bottom drag shows the matching target-line hint', `(() => {
        const h = id('scroll-drag-target');
        return visible(h) && h.textContent.replace(/\\D/g, '') === '${bottomLine}';
      })()`);
      await mouse('mouseReleased', pageBottom, 0);
      await expect('releasing at the bottom lands on the hinted row and last line is reachable', `(() => {
        const first = q('[data-testid="text-viewport-layer"] [data-testid^="log-line-"]');
        const last = id('log-line-${total - 1}');
        return first?.dataset.testid === 'log-line-${bottomLine - 1}' &&
          text(first).includes('record-') && visible(last) && text(last).includes('LAST-LINE-MARKER');
      })()`, 10000);
      const bottomThumbY = geo.bottom + 6;
      await mouse('mouseMoved', bottomThumbY, 0);
      await mouse('mousePressed', bottomThumbY, 1);
      for (let y = bottomThumbY - 40; y > 0; y -= 40) await mouse('mouseMoved', y, 1);
      await mouse('mouseMoved', 1, 1);
      await sleep(160);
      const topHint = await readHint();
      if (!/Line 1$/.test(topHint.text)) {
        throw Error(`Top drag hint did not return to line 1: ${JSON.stringify(topHint)}`);
      }
      await mouse('mouseReleased', 1, 0);
      await expect('releasing at the top reaches the first line', `visible(id('log-line-0')) &&
        text(id('log-line-0')).includes('FIRST-LINE-MARKER') &&
        id('text-virtual-scroller').scrollTop === 0`, 10000);
      await expect('drag hint clears shortly after settling', `!id('scroll-drag-target')`, 3000);
    },
  },
  {
    name: 'log-minimap-distribution', checks: ['LOG-18:1'],
    async run({ open, expect }, app) {
      const total = 150_000;
      const pad = 'p'.repeat(90);
      const lines = new Array(total);
      for (let i = 0; i < total; i += 1) {
        const level = i % 100 === 99 ? 'ERROR' : 'INFO';
        lines[i] = `2026-12-04T10:00:00Z ${level} line-${String(i).padStart(6, '0')} ${pad}`;
      }
      await writeFile(join(app.dir, 'minimap-uniform.log'), lines.join('\n') + '\n');
      await open('minimap-uniform.log');
      await expect('sampled minimap spreads sparse uniform errors across the whole file', `(() => {
        const ruler = id('log-minimap-ruler');
        if (!ruler || !ruler.getAttribute('aria-label').includes('Sampled')) return false;
        const bars = all('svg rect', ruler).filter(r => r.getAttribute('fill') === 'var(--ov-log-error)');
        if (bars.length < 90) return false;
        const ys = bars.map(r => Number(r.getAttribute('y')));
        return Math.min(...ys) <= 6 && Math.max(...ys) >= 89;
      })()`, 15000);
    },
  },
  {
    name: 'log-tail-incremental', checks: ['LOG-19:3','LOG-20:1'],
    async run({ open, hit, key, expect, read }, app) {
      const total = 50_000;
      const pad = 'x'.repeat(55);
      const lines = Array.from({ length: total }, (_, i) =>
        `2026-12-04T10:00:00Z INFO record-${String(i).padStart(6, '0')} ${pad}`);
      const path = join(app.dir, 'tail-incremental.log');
      await writeFile(path, lines.join('\n') + '\n');
      await open('tail-incremental.log');
      await expect('large log opens at its first line', `visible(id('log-line-0'))`, 15000);
      await hit('tail-toggle-btn');
      await expect('tail follow reaches the end', `visible(id('log-line-49999'))`, 15000);
      for (let i = 0; i < 8; i += 1) {
        await appendFile(path, `2026-12-04T10:00:01Z ERROR appended-follow-${i}\n`);
        await sleep(20);
      }
      await expect('concurrent appends surface without error banner', `visible(id('log-line-50007')) &&
        text(id('log-line-50007')).includes('appended-follow-7') &&
        !visible(id('shell-error-banner'))`, 15000);
      await key('PageUp');
      await expect('scrolling up pauses tail follow', `visible(id('tail-paused-banner'))`, 5000);
      await sleep(250);
      const topBefore = await read(`q('[data-testid="text-viewport-layer"] [data-testid^="log-line-"]')?.dataset.testid`);
      for (let i = 0; i < 5; i += 1) {
        await appendFile(path, `2026-12-04T10:00:02Z ERROR appended-paused-${i}\n`);
        await sleep(50);
      }
      await sleep(1500);
      await expect('paused reading stays stable while appends land', `(() => {
        const first = q('[data-testid="text-viewport-layer"] [data-testid^="log-line-"]');
        return first?.dataset.testid === '${topBefore}' && visible(id('tail-paused-banner')) &&
          !visible(id('shell-error-banner'));
      })()`, 5000);
      await hit('tail-resume-btn');
      await expect('resume reaches the newest appended line', `visible(id('log-line-50012')) &&
        text(id('log-line-50012')).includes('appended-paused-4')`, 15000);
    },
  },
  {
    name: 'log-filter-roundtrip', checks: ['LOG-21:1','LOG-21:3'],
    async run({ open, ctrl, hit, click, expect, right, double }, app) {
      const rows = [
        '{"timestamp":"2026-12-04T10:00:00Z","level":"ERROR","service":"billing","trace_id":"req-1","msg":"boom-billing"}',
        '  at worker.go:1',
        '{"timestamp":"2026-12-04T10:00:01Z","level":"INFO","service":"api","trace_id":"req-2","msg":"ok-api"}',
        '{"timestamp":"2026-12-04T10:00:02Z","level":"ERROR","service":"api","trace_id":"req-2","msg":"boom-api"}',
        '  at worker.go:2',
        '{"timestamp":"2026-12-04T10:00:03Z","level":"INFO","service":"billing","trace_id":"req-3","msg":"ok-billing"}',
      ];
      await writeFile(join(app.dir, 'filter-roundtrip.log'), rows.join('\n') + '\n');
      await open('filter-roundtrip.log');
      await expect('JSON log line renders', `text(id('log-line-0')).includes('boom-billing')`);
      await ctrl('f');
      await hit('search-mode-filter');
      await hit('level-facet-error');
      await expect('ERROR filter attaches stack traces in forward mode', `text(id('filter-match-count')).includes('2 / 6') &&
        text(id('filter-attached-stacks-count')).includes('2') &&
        text(id('text-virtual-scroller')).includes('worker.go:1') &&
        !text(id('text-virtual-scroller')).includes('ok-api')`);
      // Trace from the inspector keeps the user's stack switch and preserves
      // the filtered scene for return.
      await double(`id('log-line-0')`);
      await expect('double-click selection does not open inspector', `!visible(id('log-inspector-drawer'))`);
      await right(`id('log-line-0')`);
      await hit('ctx-inspect-line');
      await expect('inspector opens for the error record', `visible(id('log-inspector-drawer')) &&
        visible(id('trace-trace_id'))`, 5000);
      await hit('trace-trace_id');
      await expect('trace attaches the matching stack trace', `visible(id('log-trace-bar')) &&
        text(id('text-virtual-scroller')).includes('boom-billing') &&
        text(id('text-virtual-scroller')).includes('worker.go:1') &&
        !text(id('text-virtual-scroller')).includes('boom-api')`, 8000);
      await hit('trace-return');
      await expect('returning from trace restores the ERROR filter', `text(id('filter-match-count')).includes('2 / 6') &&
        text(id('text-virtual-scroller')).includes('worker.go:1') &&
        !visible(id('log-trace-bar'))`, 8000);
      // Bookmark jump from the active filter offers a return entry.
      await hit('bookmark-toggle-0');
      await expect('bookmark panel lists the saved line', `visible(id('log-bookmarks-panel')) &&
        visible(id('bookmark-jump-0'))`, 5000);
      await hit('bookmark-jump-0');
      await expect('bookmark jump clears filter and offers return-to-filter', `visible(id('return-to-filter')) &&
        visible(id('log-line-0')) && !id('filter-match-count')`, 8000);
      await hit('return-to-filter');
      await expect('return-to-filter restores conditions and position', `!visible(id('return-to-filter')) &&
        text(id('filter-match-count')).includes('2 / 6') &&
        text(id('text-virtual-scroller')).includes('worker.go:1')`, 8000);
    },
  },
  {
    name: 'log-paused-recent', checks: ['LOG-29+LOG-51:1'],
    async run({open, hit, ctrl, key, type, read, wait, expect}, app) {
      const path = join(app.dir, 'recent-tail.log');
      const record = n => `2026-12-04T10:00:00Z ERROR row=${n}\n`;
      await writeFile(path, Array.from({length: 150}, (_, i) => record(i).trimEnd() + 'x'.repeat(450)).join('\n') + '\n');
      await open('recent-tail.log');
      await wait(`visible(id('log-line-0'))`);
      await ctrl('f'); await hit('search-mode-filter'); await hit('level-facet-error');
      await wait(`text(id('filter-match-count')).includes('150 / 150')`);
      await hit('log-window-custom-toggle');
      await read(`(() => {const s=id('log-window-kind');s.value='matches';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
      await hit('log-window-quantity'); await ctrl('a'); await type('100'); await hit('log-window-apply');
      const first = `q('[data-testid^=log-line-]', id('text-virtual-scroller'))?.dataset.testid`;
      await wait(`${first}==='log-line-149'`);
      await hit('tail-toggle-btn'); await key('h',1); await wait(`visible(id('histogram-chart'))`);
      await key('PageDown'); await wait(`visible(id('tail-paused-banner')) && ${first}!=='log-line-149'`);
      const anchor = await read(first);
      await appendFile(path, [150,151,152,153].map(record).join(''));
      await wait(`text(id('filter-match-count')).includes('100 / 154') && !id('filter-scanning-badge')`, 'append settled', 10000);
      await expect('paused source row survives new matches', `${first}==='${anchor}' && !id('filter-recovery-notice')`);
      await appendFile(path, Array.from({length: 101}, (_,i) => record(154+i)).join(''));
      await wait(`visible(id('filter-recovery-notice'))`, 'anchor expired', 10000);
      // Short replacements remove the horizontal scrollbar. Wait through layout and native scroll events.
      await sleep(450);
      await expect('closest surviving row remains at the top', `${first}==='log-line-155' && visible(id('tail-paused-banner'))`);
      await hit('tail-resume-btn');
      await expect('resume follows newest source row', `${first}==='log-line-254' && !id('filter-recovery-notice')`);
    },
  },
  {
    name: 'log-fixed-prefix-scroll', checks: ['LOG-29+LOG-51:3'],
    async run({open, hit, key, ctrl, expect, read, wait}, app) {
      const line = '2026-11-11 20:02:02.452 ERROR service=payment note=' + 'x'.repeat(500);
      await writeFile(join(app.dir, 'sticky.log'), (line + '\n').repeat(80));
      await open('sticky.log');
      await wait(`visible(id('log-line-0'))`);
      await hit('log-tools-menu-btn');
      await read(`(() => {const select=id('log-fixed-prefix-mode'); select.value='level';
        select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
      await key('Escape');
      const coordinates = `(() => {
        const s=id('text-virtual-scroller'), row=id('log-line-0');
        const x = selector => q(selector,row)?.getBoundingClientRect().left;
        return [x('[data-log-fixed-gutter]'),x('[data-log-fixed-prefix]')];
      })()`;
      for (const filtered of [false,true]) {
        if (filtered) {
          await ctrl('f'); await hit('level-facet-error');
          await wait(`visible(id('context-toggle-0'))`);
        }
        await wait(`!!q('[data-log-fixed-prefix]',id('log-line-0'))`);
        const start = await read(coordinates);
        for (const dx of [6,900,0]) {
          await read(`id('text-virtual-scroller').scrollLeft=${dx}`);
          await expect(`fixed prefix stays at its initial position (${filtered}, ${dx})`,
            `id('text-virtual-scroller').scrollLeft===${dx} && ${coordinates}.every((x,i)=>Math.abs(x-${JSON.stringify(start)}[i])<0.5) &&
            q('[data-source-content]',id('log-line-0')).textContent===${JSON.stringify(line)}`);
        }
      }
    },
  },
  {
    name: 'log-field-filter', checks: ['LOG-20:3'],
    async run({ open, ctrl, hit, expect, right }, app) {
      const rows = [
        '{"timestamp":"2026-12-04T10:00:00Z","level":"ERROR","service":"billing","trace_id":"req-1","msg":"boom-billing"}',
        '  at worker.go:1',
        '{"timestamp":"2026-12-04T10:00:01Z","level":"INFO","service":"api","trace_id":"req-2","msg":"ok-api"}',
        '{"timestamp":"2026-12-04T10:00:02Z","level":"ERROR","service":"api","trace_id":"req-2","msg":"boom-api"}',
        '  at worker.go:2',
        '{"timestamp":"2026-12-04T10:00:03Z","level":"INFO","service":"billing","trace_id":"req-3","msg":"ok-billing"}',
      ];
      await writeFile(join(app.dir, 'field-filter.log'), rows.join('\n') + '\n');
      await open('field-filter.log');
      await expect('log renders before opening find', `visible(id('log-line-0'))`, 10000);
      await ctrl('f');
      await expect('search bar opens before filtering', `visible(id('text-search-filter-bar'))`);
      await right(`id('log-line-2')`);
      await hit('ctx-inspect-line');
      await expect('inspector opens on an INFO record', `visible(id('log-inspector-drawer')) &&
        visible(id('inspector-include-service'))`, 5000);
      await hit('inspector-include-service');
      await expect('structured field filter alone shows only api records', `text(id('filter-match-count')).includes('2 / 6') &&
        text(id('text-virtual-scroller')).includes('ok-api') &&
        text(id('text-virtual-scroller')).includes('boom-api') &&
        !text(id('text-virtual-scroller')).includes('boom-billing')`, 8000);
      await hit('filter-clear-all-btn');
      await expect('clearing the field filter restores the source at its anchor line', `text(id('filter-match-count')).includes('6 / 6') &&
        text(id('text-virtual-scroller')).includes('ok-api') &&
        text(id('text-virtual-scroller')).includes('boom-api') &&
        text(id('text-virtual-scroller')).includes('worker.go:2')`, 8000);
    },
  },
  {
    name: 'log-deep-jump-locating', checks: ['LOG-22:2'], heavy: true,
    async run({ open, ctrl, type, hit, expect }, app) {
      const path = join(app.dir, 'deep-jump.log');
      const header = Array.from({ length: 100 }, (_, i) =>
        `2026-12-04T10:00:00Z INFO short-${String(i).padStart(3, '0')}\n`).join('');
      const handle = await openFs(path, 'w');
      try {
        await handle.write(header);
        // Sparse tail (no newlines): indexing the multi-hundred-MB zero extent
        // keeps the index incomplete long enough for the UI jump to race it.
        await handle.truncate(1024 * 1024 * 1024);
      } finally {
        await handle.close();
      }
      await open('deep-jump.log');
      await expect('large log mounts at its first line', `visible(id('log-line-0'))`, 15000);
      await ctrl('g');
      await hit('goto-input');
      await ctrl('a');
      await type('500001');
      await hit('goto-submit-btn');
      await expect('unconfident density estimate shows locating only, not approximate rows', `visible(id('viewport-locating')) &&
        !visible(id('viewport-approximate')) && !id('log-line-500000')`, 8000);
      await expect('index completion replaces the locating placeholder with the exact last line', `!visible(id('viewport-locating')) &&
        !visible(id('viewport-approximate')) &&
        visible(id('log-line-100'))`, 45000);
    },
  },
  {
    name: 'log-filter', checks: ['LOG-01:1','LOG-01:2'],
    async run({ open, ctrl, hit, expect, type }) {
      await open('logs');
      await expect('all log records present', `text(id('log-line-5')).includes('INFO end')`);
      await ctrl('f'); await hit('search-mode-filter'); await hit('level-facet-error');
      await expect('only two matching error records', `text(id('filter-match-count')).includes('2 / 6') && !text(id('text-virtual-scroller')).includes('INFO end')`);
      await expect('associated stack frame visible under the error', `text(id('text-virtual-scroller')).includes('at worker.go:1') && visible(id('filter-attached-stacks-count'))`);
      await hit('filter-keep-stacks-toggle');
      await expect('turning off stacks removes only the frame', `!text(id('text-virtual-scroller')).includes('worker.go:1') && text(id('text-virtual-scroller')).includes('failed again')`);
      await hit('search-exclude-input'); await type('again');
      await expect('exclusion narrows the viewport and count together', `text(id('filter-match-count')).includes('1 / 6') && text(id('text-virtual-scroller')).includes('ERROR') && !text(id('text-virtual-scroller')).includes('again')`);
    },
  },
  {
    name: 'line-endings', checks: ['LOG-02:1'],
    async run({ open, ctrl, expect, type, click, hit }, app) {
      const lines = Array.from({ length: 6000 }, (_, i) => `2026-12-01 INFO batch-${i}`);
      lines.push('EOF-NEEDLE');
      for (const [name, contents] of [['classic.log',lines.join('\r')],['regular.log',lines.join('\n')],['compact.log.gz',gzipSync(lines.join('\n'))]]) {
        await writeFile(join(app.dir,name), contents);
        await open(name);
        await expect('first record visible', `text(id('log-line-0')).includes('batch-0')`);
        await ctrl('f'); await click(search); await ctrl('a'); await type('EOF-NEEDLE');
        await expect('exactly one result', `text(id('search-results-count-trigger')).includes('1 / 1')`);
        await hit('search-results-count-trigger'); await hit('search-result-row-6000');
        await expect('search result jumps to final physical line 6001', `text(id('log-line-6000')).includes('EOF-NEEDLE')`);
        await ctrl('w'); await expect('file closes to Home', `visible(q('main h1'))`);
      }
    },
  },
  {
    name: 'json-deep-search', checks: ['JSON-01:1','JSON-01:2'],
    async run({ open, hit, ctrl, type, expect, wait, read }, app) {
      const data = { padding: 'a'.repeat(5 * 1024 * 1024), nested: { details: { leaf: 'z'.repeat(9000)+'FOUND-DEEP' } },
        entries: Array.from({ length: 501 }, (_, i) => i < 500 ? 'COMMON EXACT' : 'COMMON') };
      await writeFile(join(app.dir,'deep.json'), JSON.stringify(data));
      await open('deep.json'); await wait(`visible(id('json-tree-toggle-btn'))`);
      if (!await read(`id('json-tree-toggle-btn').ariaPressed==='true'`)) await hit('json-tree-toggle-btn');
      await expect('tree starts collapsed before searching', `visible(id('large-json-search-input')) && !id('lazy-json-node-$.nested.details.leaf')`);
      const query = async value => {
        await hit('large-json-search-input'); await ctrl('a'); await type(value); await hit('large-json-search-btn');
      };
      await query('FOUND-DEEP'); await hit('large-json-search-hit-0');
      await expect('result expands and selects the actual nested leaf', `text(id('large-json-selected-path')).includes('nested.details.leaf') && visible(id('lazy-json-node-$.nested.details.leaf'))`);
      await query('COMMON');
      await expect('501 results capped with truncation notice', `visible(id('large-json-search-truncated')) && id('large-json-search-hit-499') && !id('large-json-search-hit-500')`);
      await query('EXACT');
      await expect('exactly 500 matches have no truncation notice', `!id('large-json-search-truncated') && text(id('large-json-search-hit-499')).includes('499')`);
    },
  },
  {
    name: 'markdown-deep', checks: ['MD-01+MD-02:1','MD-01+MD-02:2','MD-01+MD-02:3','MD-03:1'],
    async run({ open, hit, expect, click, ctrl, type, read, restart }, app) {
      const body = ('Measured content. '.repeat(110)+'\n\n').repeat(1100);
      await writeFile(join(app.dir,'long.md'), `# Entry\n\n\`\`\`js\nlet example = 42;\n\`\`\`\n\n${body}# Repeat\n\n${body}# Repeat\n\nMiddle search needle\n\n${body}# Repeat\n\nEND-OF-BOOK\n`);
      await open('long.md'); await hit('md-open-chunked-btn');
      await expect('start of the chunked book shows code, not the tail', `text(id('md-chunked-scroller')).includes('example = 42') && !text(id('md-chunked-scroller')).includes('END-OF-BOOK')`);
      if (!await read(`visible(id('markdown-toc-panel'))`)) await hit('md-toc-toggle-btn');
      await expect('all repeated headings have distinct targets', `new Set(all('[data-testid^=md-toc-item-]').filter(e=>text(e)==='Repeat').map(e=>e.dataset.testid)).size===3`);
      await click(`all('[data-testid^=md-toc-item-]').filter(e=>text(e)==='Repeat').at(-1)`);
      await expect('last repeated heading displays the final paragraph', `id('md-chunked-scroller').scrollTop>0 && text(id('md-chunked-scroller')).includes('END-OF-BOOK')`);
      await ctrl('f'); await click(search); await type('Middle search needle');
      await expect('search mounts and highlights the distant paragraph', `text(id('md-chunked-scroller')).includes('Middle search needle') && [...CSS.highlights.values()].some(h=>[...h].some(r=>r.toString()==='Middle search needle'))`);
      await restart();
      await expect('restart reopens in chunked mode near the search result', `id('md-chunked-scroller')?.scrollTop>0 && text(id('md-chunked-scroller')).includes('Middle search needle')`, 8000);
    },
  },
  {
    name: 'print-scope', checks: ['TXT-03:1','UI-01:3'],
    async run({ open, ctrl, hit, expect, click }) {
      await open('unicode','matches'); await hit('shell-split-toggle-btn');
      await expect('two different documents render before printing', `text(q('main')).includes('中文') && text(q('main')).includes('MATCH again')`);
      await click(`id('log-line-1',id('split-pane-primary'))`);
      await ctrl('p');
      await expect('print settings show the focused document', `text(id('text-print-modal')).includes('unicode.txt')`);
      await hit('text-print-line-numbers');
      await expect('print line numbering is off', `id('text-print-line-numbers')?.checked===false`);
      await hit('text-print-confirm');
      await expect('only the exact focused body reaches print', `window.qaPrint?.length===1 && window.qaPrint[0]==='alpha\\n中文🙂\\nend'`);
      await expect('return from print leaves both documents in place', `!id('text-print-modal') && text(q('main')).includes('中文') && text(q('main')).includes('MATCH again')`);
    },
  },
];
