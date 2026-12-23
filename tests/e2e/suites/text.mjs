import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { samples } from './desktop.mjs';

const search = `q('input',id('text-search-filter-bar'))`;

export const text = [
  {
    name: 'bookmark-unsupported-view', checks: ['BM-01+BM-02+BM-04:2'],
    async run({open, expect, wait, hit, key, click}, app) {
      await writeFile(join(app.dir, 'guard.json'), '{\n  "first":1,\n  "second":2\n}');
      await open('guard.json'); await wait(`visible(id('text-mode-source-btn'))`);
      await hit('text-mode-source-btn'); await hit('log-line-1'); await key('F2');
      await expect('source bookmark is saved', `visible(id('bookmark-jump-1'))`);
      const writes = app.calls.get('doc_apply_bookmark_intent');
      await hit('json-tree-toggle-btn'); await hit('json-expand-all-btn');
      await click(`all('[data-testid^=json-row-]',id('json-tree-rows')).at(-1)`);
      await key('F2'); await key('F2',8);
      await expect('unsupported representation keeps its reader and bookmark', `visible(id('json-tree-view')) && id('bookmark-jump-1')?.disabled && id('bookmarks-next-btn')?.disabled`);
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
