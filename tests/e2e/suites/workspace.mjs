import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Keep real engine results but control which batch member becomes live first.
async function holdOpenReply(read, file) {
  await read(`(() => {
    const shell = window.__TAURI_INTERNALS__;
    const invoke = shell.invoke.bind(shell);
    const gate = new Promise(resolve => { window.resumeBatch = resolve; });
    shell.invoke = async (command, args, options) => {
      const result = await invoke(command, args, options);
      if (command === 'doc_open' && args.uri.endsWith(${JSON.stringify("/" + file)})) await gate;
      return result;
    };
    return true;
  })()`);
}

export const workspace = [
  {
    name: 'context-menu-targets', checks: ['UI-11:1', 'UI-11:2', 'UI-11:3', 'UI-11:4'],
    async run({ open, right, wait, key, read, hit, expect }, app) {
      await writeFile(join(app.dir, 'plain.txt'), '  example  text');
      await open('plain.txt');
      await wait("visible(id('log-line-0'))");
      await read(`(() => {
        const range = document.createRange();
        range.selectNodeContents(q('[data-source-content]',id('log-line-0')));
        getSelection().removeAllRanges(); getSelection().addRange(range);
        return true;
      })()`);
      await right("id('log-line-0')");
      await expect('plain selection focuses copy and excludes log and tab commands',
        "active()===id('ctx-copy-selection') && !id('ctx-filter') && !id('ctx-inspect-line') && !id('ctx-close-tab')");
      await key('Enter');
      await expect('selection whitespace survives copy', "window.qaCopies.at(-1)?.text==='  example  text'");
      await open('officeXlsx');
      await wait("visible(id('office-sheet-scroller')) && visible(id('office-cell-ref'))");
      const pos = await read(`(() => {
        const r = id('office-sheet-scroller').getBoundingClientRect();
        return { x:r.x+68, y:r.y+34 };
      })()`);
      for (const type of ['mousePressed','mouseReleased']) {
        await app.send('Input.dispatchMouseEvent', { type, ...pos, button:'right', clickCount:1 });
      }
      await expect('sheet cell, not tab, owns menu',
        "active()===id('ctx-viewer-cell-copy') && !!id('ctx-viewer-sort-desc') && !id('ctx-close-all') && !id('ctx-toggle-pin-tab-btn')");
      await hit('ctx-viewer-cell-copy');
      await expect('copy uses data from sheet', "window.qaCopies.length===2 && !!window.qaCopies[1].text");
      for (const type of ['mousePressed','mouseReleased']) {
        await app.send('Input.dispatchMouseEvent', { type, ...pos, button:'right', clickCount:1 });
      }
      await hit('ctx-copy-range');
      await hit('ctx-viewer-row-copy');
      await expect('row copy includes multiple cells', "window.qaCopies[2]?.text.includes('\\t')");
      await open('pdfRich');
      await wait("visible(id('pdf-text-layer-0'))");
      await right("id('pdf-text-layer-0')");
      await expect('page offers layout and search without destructive actions',
        "!!id('ctx-layout') && !!id('ctx-find') && !id('ctx-close-all')");
      await hit('ctx-layout');
      await expect('layout flyout fits viewport', `(() => {
        const sub=id('ctx-layout-submenu'), r=sub?.getBoundingClientRect();
        return visible(sub) && r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight;
      })()`);
      await key('Escape');
      await expect('escape returns to layout trigger', "!id('ctx-layout-submenu') && active()===id('ctx-layout')");
      await key('Escape');
      await app.send('Emulation.setDeviceMetricsOverride', {width:760,height:250,deviceScaleFactor:1,mobile:false});
      await right("tab('plain.txt')");
      await expect('tab has close actions and bounded height', `(() => {
        const menu=id('file-context-menu'), r=menu?.getBoundingClientRect();
        return !!id('ctx-close-all') && r.top>=0 && r.bottom<=innerHeight && menu.scrollHeight>menu.clientHeight;
      })()`);
      await key('End');
      await expect('last command scrolls into view', "active()===id('ctx-close-all') && active().getBoundingClientRect().bottom<=innerHeight");
      await expect('file commands share the tab menu', `id('ctx-copy-path-btn').parentElement===id('file-context-menu')
        && id('ctx-copy-path-btn').getAttribute('aria-keyshortcuts')==='Control+Shift+P'
        && !id('file-context-menu').querySelector('kbd') && !text(id('file-context-menu')).includes('Ctrl+')
        && !id('ctx-file-actions')`);
      await key('Escape');
      await expect('escape dismisses menu', "!id('file-context-menu')");
    },
  },
  {
    name: 'context-menu-formats', checks: ['UI-11:1', 'UI-11:2', 'UI-11:3'],
    async run({ open, right, wait, key, read, hit, click, expect }, app) {
      await open('officeDocx');
      await wait("text(id('docx-content-article')).includes('Cell 1')");
      await read(`(() => {
        const range = document.createRange();
        range.selectNodeContents(find('td','Cell 1',id('docx-content-article')));
        getSelection().removeAllRanges(); getSelection().addRange(range); return true;
      })()`);
      await right("find('td','Cell 1',id('docx-content-article'))");
      await expect('Word selection commands', "!!id('ctx-viewer-docx-copy') && !!id('ctx-viewer-docx-find') && !id('ctx-copy-path-btn')");
      await hit('ctx-viewer-docx-copy');
      await expect('Word selection copied', "window.qaCopies.at(-1)?.text.includes('Cell 1')");
      await open('officePptx');
      await wait("text(id('pptx-slide-stage')).includes('Architecture Deck')");
      await right("id('pptx-slide-stage')");
      await hit('ctx-viewer-slide-next');
      await expect('PPT navigation', "text(id('pptx-slide-stage')).includes('Second slide body')");
      for (const [file, body, toggle, node, action, expected] of [
        ['audit.csv','id,value\n1,first\n2,second\n',null,'csv-cell-1-1','ctx-viewer-cell-copy','first'],
        ['audit.xml','<root>\n<item>one</item>\n</root>','xml-tree-toggle-btn','xml-node-item','ctx-viewer-xml-path','item'],
        ['audit.ini','[demo]\nalpha=one','config-view-toggle-btn','cfg-entry-1','ctx-viewer-config-value','one'],
      ]) {
        await writeFile(join(app.dir,file),body);
        await open(file);
        await wait(`tab('${file}')?.ariaSelected==='true' && visible(id('text-mode-source-btn')) && ${toggle ? `visible(id('${toggle}'))` : 'true'}`);
        if (await read("id('text-mode-source-btn').ariaPressed==='true'")) {
          if (toggle) await hit(toggle);
          else await click("id('text-mode-source-btn').nextElementSibling");
        }
        await right(`id('${node}')`);
        const before = await read('window.qaCopies.length');
        await hit(action);
        await expect(file+' copies actual content', `window.qaCopies.length>${before} && window.qaCopies.at(-1).text.includes('${expected}')`);
      }
      await open('imagePng');
      await right("id('image-stage')");
      await expect('image menu uses keyboard focus and no close action', "active()===id('image-ctx-copy-image') && !id('image-ctx-close-tab')");
      await key('ArrowDown');
      await expect('image down arrow advances to next menu item',
        "active()===all('[role=menuitem]',id('image-context-menu'))[1] && active()!==id('image-ctx-copy-image')");
      for (let i = 0; i < 5 && await read("active()!==id('image-ctx-fit-window')"); i += 1) {
        await key('ArrowDown');
      }
      await expect('image fit window is reachable by keyboard', "active()===id('image-ctx-fit-window')");
      await key('Escape');
    },
  },
  {
    name: 'top-menu-navigation', checks: ['UI-10:1','UI-10:2','UI-10:3'],
    async run({ open, folder, wait, hit, key, click, read, expect, ctrl, type }, app) {
      const resize = height => app.send('Emulation.setDeviceMetricsOverride', {
        width: 760, height, deviceScaleFactor: 1, mobile: false,
      });
      const top = index => click(`all('button[aria-haspopup=menu]',id('app-menubar'))[${index}]`);
      const focused = name => `(() => {
        const e=id('${name}');
        if (!e || active()!==e) return false;
        const r=e.getBoundingClientRect();
        return e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
      })()`;
      await mkdir(join(app.dir,'menu-folder'));
      await folder('menu-folder/');
      await top(0);
      await hit('file-menu-close-btn');
      await expect('close folder from File', "!id('explorer-view')");
      await top(0);
      await hit('file-menu-reopen-directory-btn');
      await wait("visible(id('explorer-view'))");
      await open('unicode','matches','pdfRich');
      await wait("all('[role=tab]').length===4");
      await click("tab('unicode.txt')");
      await wait("visible(id('log-line-1'))");
      await resize(520);
      await top(0);
      await expect('all File commands fit the minimum window', `(() => {
        const m=id('file-menu-popover');
        return m && m.scrollHeight===m.clientHeight && !text(m).includes('Close All Tabs') &&
          all('button',m).every(b=>{
            const r=b.getBoundingClientRect();
            return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
          });
      })()`);
      await resize(250);
      await key('End');
      await expect('End scrolls Exit into view', focused('file-menu-quit-btn'));
      await key('Home');
      for (let i = 0; i < 10 && await read("active()!==id('file-menu-recent-btn')"); i += 1) {
        await key('ArrowDown');
      }
      await expect('Recent is reachable by keyboard in File menu', focused('file-menu-recent-btn'));
      await key('ArrowRight');
      await key('End');
      await expect('recent submenu keeps its last command reachable', focused('file-menu-clear-recent-btn'));
      await key('Escape');
      await expect('Escape returns to Recent', focused('file-menu-recent-btn'));
      await key('Escape');
      await resize(520);
      await top(1);
      await expect('text offers wrapping instead of page zoom', "visible(id('view-menu-fit_width')) && !id('view-menu-fit_page')");
      await hit('view-menu-theme-btn');
      await hit('view-menu-theme-dark');
      await expect('theme applies through the submenu', "document.documentElement.dataset.theme==='dark'");
      await key('Escape');
      await key('Escape');
      await click("all('[role=tab]')[3]");
      await wait("painted(id('pdf-page-hi-0'))");
      await top(1);
      await hit('view-menu-fit_page');
      await expect('fit page closes the menu', "!id('view-menu-popover')");
      await ctrl('k');
      await type('About');
      await click("find('[role=option]','About')");
      await expect('palette reaches the shared About page', "visible(id('about-update-check-btn')) && visible(id('about-tier'))");
      await key('Escape');
    },
  },
  {
    name: 'shell-navigation', checks: ['UI-08:1','UI-08:2','UI-08:3'],
    async run({ open, wait, hit, key, expect, read }, app) {
      const names = Array.from({ length: 34 }, (_, i) => 'report-'+i+'-monthly-review-'+'x'.repeat(56)+'.md');
      await Promise.all(names.map((name, i) => writeFile(join(app.dir, name), '# Report '+i)));
      await open(...names);
      await wait(`all('[role=tab]').length===34 && !q('[data-testid^="open-tab--"]') && visible(id('md-article'))`, '34 documents', 30000);
      const resize = width => app.send('Emulation.setDeviceMetricsOverride', { width, height: 600, deviceScaleFactor: 1, mobile: false });
      const reachable = names => `[${names.map(name=>JSON.stringify(name)).join(',')}].every(name=>{
        const el=id(name); if (!visible(el)) return false;
        const r=el.getBoundingClientRect();
        return r.width>=32 && r.height>=32 && el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
      })`;
      for (const width of [1440,1024,760]) {
        await resize(width);
        await expect('title, drag region and actions remain reachable at '+width,
          `id('titlebar-filename').clientWidth>48 && q('[data-tauri-drag-region]',id('app-titlebar')).clientWidth>=48 && `+
          reachable(['shell-home-btn','shell-open-file-btn','shell-locate-btn','shell-split-toggle-btn','tab-list-menu-btn','titlebar-pin-window-btn',
            ...(width===760 ? ['shell-more-btn'] : ['shell-snapshot-btn','shell-settings-btn','shell-command-palette-btn'])]));
      }
      await hit('shell-more-btn');
      await expect('focus enters more menu', "active()===id('shell-snapshot-btn')");
      await key('ArrowDown');
      await expect('keyboard reaches commands', "active()===id('shell-command-palette-btn')");
      await key('Escape');
      await expect('Escape restores the trigger', "!id('shell-more-menu') && active()===id('shell-more-btn')");
      await hit('shell-more-btn'); await hit('shell-command-palette-btn');
      await expect('commands open from compact toolbar', "id('command-palette')?.contains(active()) && !id('shell-more-menu')");
      await key('Escape');
      await hit('shell-more-btn'); await hit('shell-settings-btn');
      await expect('settings open from compact toolbar', "visible(id('settings-language-select')) && !id('shell-more-menu')");
      await key('Escape');
      await hit('shell-more-btn'); await hit('tab-list-menu-btn');
      await expect('outside click opens only the tab picker', "!id('shell-more-menu') && visible(id('tab-list-filter-input'))");
      await key('Escape');
      await hit('shell-split-toggle-btn');
      await expect('split action stays at the end of the tab strip', "visible(id('split-pane-secondary')) && id('shell-split-toggle-btn').ariaPressed==='true'");
      await hit('shell-split-toggle-btn');
      await expect('exit split', "!id('split-pane-secondary') && id('shell-split-toggle-btn').ariaPressed==='false'");
      await hit('shell-more-btn'); await resize(1200);
      await expect('wide tools replace the open menu', "!id('shell-more-menu') && !id('shell-more-btn') && visible(id('shell-snapshot-btn'))");
      const selected = await read("text(id('titlebar-filename'))");
      await hit('shell-locate-btn');
      await expect('folder and return target are ready', "visible(id('explorer-view')) && !id('shell-previous-location-btn').disabled");
      await hit('shell-previous-location-btn');
      await expect('previous location restores the active batch document', `text(id('titlebar-filename'))===${JSON.stringify(selected)}`);
    },
  },
  {
    name: 'split-sheet-tools', checks: ['QA-08:2'],
    async run({ open, wait, hit, key, expect }, app) {
      await open('officeXlsx', 'pdfRich');
      await wait("visible(id('office-cell-ref'))");
      await hit('shell-split-toggle-btn');
      await wait("visible(id('split-pane-secondary'))");
      const reachable = `(() => {
        const pane=id('split-pane-primary').getBoundingClientRect();
        return ['office-cell-ref','office-filter-input','office-sort-asc-btn','docbar-print-btn','xlsx-copy-cell-btn']
          .every(name => {
            const e=id(name); if (!visible(e)) return false;
            const r=e.getBoundingClientRect();
            return r.left>=pane.left && r.right<=pane.right && e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
          });
      })()`;
      for (const width of [1280,1200,1080,760]) {
        await app.send('Emulation.setDeviceMetricsOverride', {width,height:520,deviceScaleFactor:1,mobile:false});
        await expect('sheet actions fit their pane at '+width, reachable);
        await hit('office-cell-ref');
        await expect('address is editable without sorting', "active()===id('office-name-box-input') && active().value==='A1' && !id('office-sort-reset-btn')");
        await key('Escape');
      }
      await hit('office-sort-asc-btn');
      await expect('sorting keeps all sheet actions reachable', reachable);
      await hit('office-sort-reset-btn');
      await hit('docbar-print-btn');
      await expect('print dialog opens from narrow pane', "visible(id('sheet-print-modal'))");
    },
  },
  {
    name: 'split-status-owner', checks: ['QA-08:3','WS-02:1','UI-10:2'],
    async run({ open, wait, hit, click, expect, key }) {
      await open('officeXlsx','pdfRich');
      await wait("visible(id('office-cell-ref'))");
      await hit('shell-split-toggle-btn');
      await wait("painted(id('pdf-page-hi-0'))");
      const sheet = "text(id('contextual-status-slot')).includes('3 rows') && !id('pdf-next-page-btn')";
      const pdf = "visible(id('pdf-next-page-btn')) && !text(id('contextual-status-slot')).includes('3 rows')";
      await expect('only the focused sheet contributes status', sheet);
      await key('n',10);
      await expect('file shortcut targets the focused xlsx', "window.qaCopies.at(-1)?.text.endsWith('.xlsx')");
      await click("find('[role=menuitem]','View',id('app-menubar'))");
      await expect('sheet menu has zoom without PDF fit modes', "visible(id('view-menu-zoom-in-btn')) && !id('view-menu-fit_page')");
      await key('Escape');
      await click("id('docbar-zoom-in',id('split-pane-secondary'))");
      await expect('PDF focus replaces sheet dimensions', pdf);
      await key('n',10);
      await expect('file shortcut targets the focused pdf', "window.qaCopies.at(-1)?.text.endsWith('.pdf')");
      await click("find('[role=menuitem]','View',id('app-menubar'))");
      await hit('view-menu-fit_page');
      await expect('the focused PDF receives Fit Page', `!id('view-menu-popover') && ${pdf}`);
      await hit('split-swap-btn');
      await expect('status follows the focused document after swap',
        `id('split-pane-primary').dataset.focused==='true' ? (${pdf}) : (${sheet})`);
      await click("id('docbar-zoom-in',id('split-pane-primary'))");
      await hit('split-exit-btn');
      await expect('single pane still owns its status', pdf);
    },
  },
  {
    name: 'tab-picker-paths', checks: ['UI-05:7', 'UI-05:8'],
    async run({ open, wait, hit, type, key, expect }, app) {
      const folders = Array.from({length: 31}, (_, i) =>
        `benchmark/报告/very-long-common-prefix/${'项目'.repeat(10)}-Q${100+i}-${'分析'.repeat(10)}/src/docs`);
      await Promise.all(folders.map(async (folder, i) => {
        await mkdir(join(app.dir, folder), { recursive: true });
        await writeFile(join(app.dir, folder, 'README.md'), `# Sample ${100+i}\n`);
      }));
      await open(...folders.map(folder => `${folder}/README.md`));
      await wait(`all('[role=tab]').length===31 && !q('[data-testid^="open-tab--"]')`, '31 same-name files', 30000);
      await hit('tab-list-menu-btn');
      await type('READ');
      const paths = `all('.ov-picker-directory')`;
      for (const [width, scale, expected] of [[1280, 1, 480], [800, 1.5, 420], [375, 1.5, 359]]) {
        await app.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: scale, mobile: false });
        await expect(`31 distinct visible directories at ${width}px DPR ${scale}`, `(() => {
          const panel = id('tab-overflow-popover').getBoundingClientRect(), paths = ${paths};
          return panel.width===${expected} && panel.left>=0 && panel.right<=innerWidth && paths.length===31 &&
            new Set(paths.map(el=>el.textContent)).size===31 && paths.every(el=>{
              const code = el.closest('button').title.match(/Q\\d{3}/)?.[0];
              return code && q('.font-semibold',el)?.textContent.includes(code) && el.textContent.includes('…') &&
                el.textContent.endsWith('docs') && getComputedStyle(el).fontSize==='12px' && el.scrollWidth<=el.clientWidth+1;
            });
        })()`);
      }
      await type(' benchmark');
      await expect('matches in the hidden prefix remain visible alongside the difference', `${paths}.length===31 && ${paths}.every(el=>
        el.textContent.includes('benchmark') && /Q\\d{3}/.test(el.textContent) && el.scrollWidth<=el.clientWidth+1)`);
      await type(' Q128');
      await expect('path query narrows to one file', `${paths}.length===1 && ${paths}[0].textContent.includes('Q128')`);
      await key('Enter');
      await expect('switches to the matching README', `!id('tab-overflow-popover') && text(q('main')).includes('Sample 128')`);
    },
  },
  {
    name: 'tab-picker-layer', checks: ['UI-05:6'],
    async run({ open, wait, hit, expect, key, click, type }, app) {
      const names = Array.from({ length: 30 }, (_, i) => `report-${i}.md`);
      await Promise.all(names.map((name, i) => writeFile(join(app.dir, name), `# Report ${i}\n`)));
      await open(...names);
      await wait(`all('[role=tab]').length===30 && !q('[data-testid^="open-tab--"]') && visible(id('bookmarks-toggle-btn'))`, '30 Markdown files and their toolbar', 30000);
      await hit('tab-list-menu-btn');
      const picker = `id('tab-overflow-popover')`;
      await expect('picker title and top of search field win hit testing above Markdown tools', `(() => {
        const panel = ${picker}, input = id('tab-list-filter-input');
        if (!panel || !input) return false;
        const title = panel.firstElementChild.getBoundingClientRect(), box = input.getBoundingClientRect();
        return panel.contains(document.elementFromPoint(title.right - 12, title.top + title.height / 2)) &&
          document.elementFromPoint(box.right - 12, box.top + 2) === input;
      })()`);
      await click(`${picker}.firstElementChild`);
      await hit('tab-list-filter-input');
      await type('report-29');
      await expect('search remains usable over the toolbar', `text(${picker}).includes('report-29.md') && !text(${picker}).includes('report-28.md')`);
      await key('Escape');
      await expect('dismissal returns pointer access to the toolbar', `(() => {
        const tool = id('bookmarks-toggle-btn'), box = tool.getBoundingClientRect();
        return !${picker} && tool.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
      })()`);
    },
  },
  {
    name: 'tab-picker-recent', checks: ['UI-05:5'],
    async run({ open, wait, click, hit, key, type, expect, ctrl }) {
      await open('unicode','matches','recent-0','recent-1','recent-2','long');
      await wait(`tab('unicode.txt')?.ariaSelected==='true' && !q('[data-testid^="open-tab--"]')`);
      await click(`tab('matches.txt')`);
      await expect('second document readable', `text(q('main')).includes('MATCH again')`);
      await click(`tab('unicode.txt')`);
      await hit('tab-list-menu-btn');
      const picker = `id('tab-overflow-popover')`;
      const items = `all('[data-testid^=tab-list-item-]',${picker})`;
      await expect('picker opens at the current and previous views', `active()===id('tab-list-filter-input') && ${items}.length===6 && text(${items}[0]).includes('unicode.txt') && text(${items}[1]).includes('matches.txt')`);
      await type('rcnt');
      await expect('abbreviation finds three open files', `${items}.length===3`);
      for (const remaining of [2,1]) {
        await click(`q('[data-testid^=tab-list-close-]',${items}[0])`);
        await expect('closing a result retains the query and focus', `${items}.length===${remaining} && active()===id('tab-list-filter-input') && active().value==='rcnt' && tab('unicode.txt').ariaSelected==='true'`);
      }
      await key('Enter');
      await expect('Enter selects the survivor and closes only the picker', `!${picker} && text(q('main')).includes('recent fixture 2')`);
      await ctrl('Tab');
      await key('Control');
      await expect('Ctrl+Tab returns to the previous open document', `tab('unicode.txt').ariaSelected==='true' && text(id('log-line-1')).includes('中文')`);
      await hit('tab-list-menu-btn');
      await key('Escape');
      await expect('Escape restores picker button focus', `!${picker} && active()===id('tab-list-menu-btn')`);
    },
  },
  {
    name: 'tab-labels', checks: ['UI-05:4'],
    async run({ open, read, expect, point }, app) {
      const names = Array.from({ length: 16 }, (_, i) => `payment-service-2026-12-${10 + i}.log`);
      await Promise.all(names.map((name, i) => writeFile(join(app.dir, name), `entry ${i}`)));
      await open(...names);
      await expect('logs open with full accessible titles', `tab('${names[0]}')?.ariaSelected==='true' && !q('[data-testid^="open-tab--"]')`);
      for (const [width, scale] of [[800, 1], [1280, 1.5], [1920, 1]]) {
        await app.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: scale, mobile: false });
        await expect(`readable date and extension in ${width}px viewport`, `innerWidth===${width} && all('.ov-tab-name').length===16 && all('.ov-tab-name').every((el,i)=>{
          const suffix=q('.ov-tab-suffix',el);
          return el.clientWidth>=68 && el.textContent.endsWith((10+i)+'.log') && suffix && suffix.scrollWidth<=suffix.clientWidth+1 && el.parentElement.parentElement.offsetWidth>=128;
        })`);
        const neighbor = `tab('${names[2]}').getBoundingClientRect().left`;
        const before = await read(neighbor);
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...await point(`tab('${names[1]}')`) });
        await expect('hover exposes close without moving its neighbor', `visible(q('.ov-tab-close',tab('${names[1]}').parentElement)) && ${neighbor}===${before}`);
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 400, y: 300 });
      }
    },
  },
  {
    name: 'tab-scroll-scale', checks: ['UI-05:3'],
    async run({ open, wait, read, expect, point, metrics }, app) {
      const names = Array.from({ length: 200 }, (_, i) => `payment-service-2026-12-${String(i).padStart(3,'0')}.log`);
      await Promise.all(names.map((name, i) => writeFile(join(app.dir, name), `fixture ${i}\n`)));
      const strip = `id('tab-bar')`;
      const sendMouse = (type, pos) => app.send('Input.dispatchMouseEvent', { type, ...pos, button: 'left', clickCount: 1 });
      await app.send('Emulation.setDeviceMetricsOverride', { width: 800, height: 800, deviceScaleFactor: 1, mobile: false });
      await app.send('Performance.enable');
      const taskTime = async () => (await app.send('Performance.getMetrics')).metrics.find(m => m.name === 'TaskDuration').value * 1000;
      let opened = 0;
      for (const count of [10, 30, 50, 100, 200]) {
        await open(...names.slice(opened, count));
        // Batch placeholders appear before the bounded doc_open queue finishes.
        await wait(`all('[role=tab]').length===${count} && !q('[data-testid^="open-tab--"]') && tab('${names[opened]}')?.ariaSelected==='true' && text(q('main')).includes('fixture ${opened}')`, `open ${count} files`, 60000);
        await read(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);
        const pos = await point(`id('tab-scroll-right-btn')`);
        const opens = app.calls.get('doc_open');
        const before = await taskTime();
        await sendMouse('mousePressed', pos);
        const sample = await read(`new Promise(resolve => {
          const strip = ${strip}, start = performance.now(), intervals = [];
          let last = 0, prev = strip.scrollLeft;
          function tick(now) {
            if (strip.scrollLeft !== prev) {
              if (last) intervals.push(now - last);
              prev = strip.scrollLeft; last = now;
            }
            if (now - start < 850) requestAnimationFrame(tick);
            else resolve(intervals);
          }
          requestAnimationFrame(tick);
        })`);
        await sendMouse('mouseReleased', pos);
        metrics[`tabs.${count}.task`] = (await taskTime()) - before;
        if (sample.length < 2) throw Error(`No continuous hold at ${count} tabs`);
        sample.sort((a,b) => a-b);
        metrics[`tabs.${count}.frameP50`] = sample[Math.floor(sample.length/2)];
        metrics[`tabs.${count}.frameMax`] = sample.at(-1);
        metrics[`tabs.${count}.over33msCount`] = sample.filter(ms => ms > 33.4).length;
        if (app.calls.get('doc_open') !== opens) throw Error('Scrolling opened a document');
        await expect(`hold scrolls ${count} tabs without activating a peer`, `${strip}.scrollLeft > 0 && tab('${names[opened]}').ariaSelected==='true'`);
        opened = count;
      }
      const offset = await read(`${strip}.scrollLeft`);
      const target = `all('[data-tab-no-drag]',${strip}).find(el => { const x=el.getBoundingClientRect().left; return x>300 && x<550; })`;
      await sendMouse('mouseMoved', await point(`${target}.parentElement`));
      const pos = await point(target);
      await sendMouse('mouseMoved', pos);
      for (let i = 1; i <= 10; i++) {
        await sendMouse('mousePressed', pos);
        await sendMouse('mouseReleased', pos);
        await wait(`all('[role=tab]').length===${200-i}`, `close ${i} at the same pointer coordinates`);
      }
      await sendMouse('mouseMoved', { x: 450, y: 250 });
      await expect('ten background closes retain the scrolled viewport and active body', `${strip}.scrollLeft===${offset} && text(q('main')).includes('fixture 100')`);
    },
  },
  {
    name: 'tab-scroll-arrows', checks: ['UI-05:1', 'UI-05:2'],
    async run({ open, right, hit, expect, read, point }, app) {
      const resize = width => app.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false });
      const strip = `id('tab-bar')`, left = `id('tab-scroll-left-btn')`, next = `id('tab-scroll-right-btn')`;
      await resize(800);
      await open('unicode');
      await expect('first file is readable with no overflow controls', `text(id('log-line-1')).includes('中文') && !${left} && !${next}`);
      await right(`tab('unicode.txt')`); await hit('ctx-toggle-pin-tab-btn');
      await expect('first file is pinned', `visible(id('pinned-tab-zone'))`);
      await open(...Array.from({ length: 14 }, (_, i) => `recent-${i}`));
      await expect('first regular file is active and tabs overflow', `all('[role=tab]').length===15 && tab('recent-0.txt')?.ariaSelected==='true' && text(q('main')).includes('recent fixture 0') && visible(${next})`);
      const placement = `(() => {
        const [pin, back, tabs, forward, picker] = [id('pinned-tab-zone'), ${left}, ${strip}, ${next}, id('tab-list-menu-btn')].map(e => e.getBoundingClientRect());
        return pin.right <= back.left && Math.abs(back.right - tabs.left) < 1 &&
          Math.abs(tabs.right - forward.left) < 1 && forward.right <= picker.left;
      })()`;
      await expect('arrows flank the scrollable strip between pins and picker', `${left}.disabled && !${next}.disabled && ${placement}`);
      const leftX = await read(`${left}.getBoundingClientRect().left`);
      const rightX = await read(`${next}.getBoundingClientRect().left`);
      const pinnedX = await read(`tab('unicode.txt').getBoundingClientRect().left`);
      await hit('tab-scroll-right-btn');
      await expect('one click exposes another group without changing the file', `${strip}.scrollLeft > 0 && !${left}.disabled && !${next}.disabled && text(q('main')).includes('recent fixture 0')`);
      const pos = await point(next);
      const mouse = type => app.send('Input.dispatchMouseEvent', { type, ...pos, button: 'left', clickCount: 1 });
      await mouse('mousePressed');
      try {
        await expect('holding reaches the end without moving the controls or pin', `${next}.disabled && !${left}.disabled && ${left}.getBoundingClientRect().left===${leftX} && ${next}.getBoundingClientRect().left===${rightX} && tab('unicode.txt').getBoundingClientRect().left===${pinnedX} && tab('recent-0.txt').ariaSelected==='true'`);
      } finally { await mouse('mouseReleased'); }
      await hit('tab-scroll-left-btn');
      await expect('left arrow scrolls back from the end', `!${next}.disabled && ${strip}.scrollLeft > 0`);
      // Only enough space to fit the tabs if the buttons give their own width back.
      const fit = await read(`innerWidth + ${strip}.scrollWidth - ${strip}.clientWidth - ${left}.offsetWidth - ${next}.offsetWidth + 5`);
      await resize(fit);
      await expect('arrows disappear as soon as tabs fit', `!${left} && !${next} && ${strip}.scrollWidth <= ${strip}.clientWidth + 1`);
      await resize(800);
      await expect('arrows return at both ends with the active tab in view', `visible(${left}) && visible(${next}) && ${placement} && tab('recent-0.txt').ariaSelected==='true' && ${strip}.scrollLeft===0`);
    },
  },
  {
    name: 'launch-over-restore', checks: ['BOOT-02:6','WS-05:1','QA-06:2'],
    async run({ open, expect, click, ctrl, restart }) {
      await open('matches');
      await expect('first session shows text', `text(id('log-line-2')).includes('MATCH again')`);
      await restart('pdfRich');
      await expect('new PDF opens before the saved text tab', `tab('pdfRich.pdf')?.ariaSelected==='true' && tab('matches.txt')?.ariaSelected==='false' && painted(id('pdf-page-hi-0'))`, 9000);
      await click(`tab('matches.txt')`);
      await expect('restored text still opens with its own body', `text(id('log-line-2')).includes('MATCH again') && !id('pdf-page-hi-0')`);
      await restart('matches');
      await expect('existing launch file appears once and remains readable', `all('[role=tab]').filter(e=>text(e).includes('matches.txt')).length===1 && text(q('main')).includes('final match')`);
      await ctrl('w');
      await expect('closing the requested document reveals the other file', `painted(id('pdf-page-hi-0')) && !tab('matches.txt')`);
    },
  },
  {
    name: 'close-reopen-loop', checks: ['TXT-06:2','QA-06:2'],
    async run({ open, expect, ctrl, type, wait, metrics }, app) {
      const times = [];
      for (let i=0; i<10; i++) {
        const start = performance.now();
        await open('matches');
        await expect('search fixture renders after each open', `text(id('log-line-2')).includes('MATCH again')`);
        await ctrl('f'); await wait(`active()===q('input',id('text-search-filter-bar'))`);
        await type('match'); await ctrl('w');
        await expect('close during search returns to Home without residual viewer', `visible(q('main h1')) && !id('text-search-filter-bar') && !q('[role=tab]')`);
        times.push(performance.now()-start);
      }
      if (app.issues.length || (app.calls.get('doc_close') ?? 0)!==10) throw Error('Unbalanced opens and closes');
      times.sort((a,b)=>a-b);
      metrics.closeLoopMedian = Math.round(times[4]);
      metrics.closeLoopWorst = Math.round(times[9]);
    },
  },
  {
    name: 'home-open-return', checks: ['BOOT-02:1', 'BOOT-02:5'],
    async run({ expect, open, ctrl, key, type }) {
      await expect('Home shows the application name', `text(q('main h1')) === 'OmniView'`);
      await ctrl('k');
      await type('test');
      await expect('keyboard input reaches the command palette', `id('command-palette')?.contains(active()) && active().value==='test'`);
      await key('Escape');
      await open('unicode');
      await expect('file text rendered including the last line and non-BMP character', `text(q('main')).includes('中文🙂') && text(q('main')).includes('end')`);
      await ctrl('w');
      await expect('closing the last tab returns to Home with the opened file', `visible(q('main h1')) && text(q('main')).includes('unicode.txt') && !tab('unicode.txt')`);
    },
  },
  {
    name: 'favorites-roundtrip', checks: ['HOME-02:1','HOME-02:2','HOME-02:4'],
    async run({ open, expect, ctrl, hit, click, right, restart }, app) {
      await open('unicode');
      await expect('first file readable', `text(id('log-line-1')).includes('中文')`);
      await ctrl('w'); await hit('recent-favorite-btn');
      await expect('star adds the file to favorites', `text(id('home-favorite-row')).includes('unicode.txt')`);
      await open('matches'); await right(`tab('matches.txt')`); await hit('ctx-toggle-favorite');
      await ctrl('w');
      await expect('tab context menu adds another favorite', `all('[data-testid=home-favorite-row]').length===2`);
      await click(`id('home-favorite-pin-btn',find('[data-testid=home-favorite-row]','unicode.txt'))`);
      await expect('pinned item moves to the front', `id('home-favorite-row')?.dataset.pinned==='true' && text(id('home-favorite-row')).includes('unicode.txt')`);
      await restart();
      await expect('pin order survives exit and reopen', `all('[data-testid=home-favorite-row]').length===2 && id('home-favorite-row').dataset.pinned==='true' && text(id('home-favorite-row')).includes('unicode.txt')`);
      await hit('recent-clear-btn');
      await expect('clearing recent leaves both favorites', `!id('recent-favorite-btn') && all('[data-testid=home-favorite-row]').length===2`);
      const file = join(app.dir,'unicode.txt');
      await rename(file, file+'.moved');
      await click(`q('button', id('home-favorite-row'))`);
      await expect('moved favorite becomes unavailable', `visible(id('home-favorite-unavailable'))`);
      await rename(file+'.moved',file);
      await click(`q('button', id('home-favorite-row'))`);
      await expect('restored favorite opens the original content', `text(id('log-line-1')).includes('中文🙂')`);
      await ctrl('w');
      await expect('missing badge clears', `visible(id('home-favorite-row')) && !id('home-favorite-unavailable')`);
      await hit('home-favorite-remove-btn');
      await expect('unstar updates the visible list', `all('[data-testid=home-favorite-row]').length===1`);
      await restart();
      await expect('only the second favorite persists', `text(id('home-favorite-row')).includes('matches.txt') && all('[data-testid=home-favorite-row]').length===1`);
    },
  },
  {
    name: 'workspace-late-first-file', checks: ['WS-05:1'],
    async run({ open, read, expect }) {
      await holdOpenReply(read, 'unicode.txt');
      await open('unicode', 'matches');
      const activeSecond = "tab('matches.txt')?.ariaSelected==='true' && text(id('log-line-2')).includes('MATCH again')";
      await expect('second file usable while first loads', activeSecond);
      await read('window.resumeBatch()');
      await expect('late first file preserves order and focus',
        "all('[role=tab]')[0] === tab('unicode.txt') && !q('[data-testid^=open-tab--]') && " + activeSecond);
    },
  },
  {
    name: 'workspace-restore', checks: ['WS-05:1','WS-05:2','BOOT-02:3','PERF-01:1','WS-02:1','KEY-02:2'],
    async run({ open, right, hit, click, expect, key, ctrl, restart, read }) {
      await holdOpenReply(read, 'matches.txt');
      await open('unicode','matches');
      await expect('first opened file is active', `tab('unicode.txt')?.ariaSelected==='true' && text(id('log-line-1')).includes('中文')`);
      await read('window.resumeBatch()');
      await expect('both files ready and first file still active',
        "all('[role=tab]').length===2 && !q('[data-testid^=open-tab--]') && tab('unicode.txt')?.ariaSelected==='true'");
      await right(`tab('unicode.txt')`); await hit('ctx-toggle-pin-tab-btn');
      await click(`tab('matches.txt')`);
      await expect('second body active', `text(q('main')).includes('MATCH again')`);
      await restart();
      await expect('pin, tab order, active file and actual body restored', `all('[role=tab]').length===2 && all('[role=tab]')[0]===tab('unicode.txt') && tab('matches.txt')?.ariaSelected==='true' && q('[data-testid^=open-tab-pin-]') && text(q('main')).includes('MATCH again')`);
      await ctrl('r');
      await expect('reload keeps active document', `text(id('log-line-2')).includes('MATCH again')`);
      await hit('shell-split-toggle-btn');
      await expect('dormant peer wakes in its own pane', `text(id('split-pane-primary')).includes('MATCH again') && text(id('split-pane-secondary')).includes('中文🙂')`);
      await hit('split-pane-divider'); await key('ArrowRight');
      await expect('keyboard changes the actual pane widths', `id('split-pane-primary').clientWidth > id('split-pane-secondary').clientWidth`);
      await hit('split-swap-btn');
      await expect('swap preserves each body', `text(id('split-pane-secondary')).includes('MATCH again') && text(id('split-pane-primary')).includes('中文🙂')`);
      await click(`id('log-line-1',id('split-pane-secondary'))`); await ctrl('w');
      await expect('close targets the focused file and keeps the pinned document', `!tab('matches.txt') && !id('split-pane-container') && text(q('main')).includes('中文🙂')`);
    },
  },
  {
    name: 'same-file-independent', checks: ['WS-04:1','WS-04:2','WS-02:1'],
    async run({ open, right, hit, expect, click, restart }) {
      await open('long'); await right(`tab('long.txt')`); await hit('ctx-duplicate-split-btn');
      await expect('two independent viewers render the same document', `all('[data-testid=text-virtual-scroller]').length===2 && all('[data-testid^=open-tab-duplicate-badge-]').length===2`);
      await click(`id('docbar-zoom-in',id('split-pane-secondary'))`);
      await expect('zoom only changes the focused copy', `text(id('docbar-zoom-trigger',id('split-pane-primary')))!==text(id('docbar-zoom-trigger',id('split-pane-secondary')))`);
      await right(`all('[role=tab]')[1]`); await hit('ctx-toggle-pin-tab-btn');
      await restart();
      await expect('two instances restore with only one pinned', `all('[role=tab]').filter(e=>text(e).includes('long.txt')).length===2 && all('[data-testid^=open-tab-pin-]').length===1 && text(q('main')).includes('xxxx')`);
    },
  },
  {
    name: 'paste-private', checks: ['OPEN-01:1','OPEN-01:2','OPEN-02:1','OPEN-02:2'],
    async run({ paste, key, ctrl, right, expect, restart }) {
      await ctrl('k'); await paste('stay in form');
      await expect('paste inside the palette does not create a document', `visible(id('command-palette')) && !q('[role=tab]')`);
      await key('Escape'); await paste('临时文本🙂\nOnly in memory');
      await expect('clipboard text reaches the text renderer', `text(id('log-line-0')).includes('临时文本🙂') && text(id('log-line-1')).includes('Only in memory')`);
      await right(`tab('clipboard.txt')`);
      await expect('ephemeral tab has no disk or favorite commands', `visible(id('file-context-menu')) && !id('ctx-open-default-app-btn') && !id('ctx-copy-path-btn') && !id('ctx-toggle-favorite')`);
      await key('Escape'); await ctrl('w');
      await expect('no recent entry on Home', `visible(q('main h1')) && !id('recent-favorite-btn')`);
      await key('t', 10); await restart();
      await expect('reopen and restart cannot restore temporary data', `visible(q('main h1')) && !q('[role=tab]') && !id('recent-favorite-btn') && !id('home-favorite-row')`);
    },
  },
  {
    name: 'settings-shortcuts', checks: ['BOOT-02:2','BOOT-02:4','BOOT-02:5','KEY-02:1','UI-02:2','QA-05:1'],
    async run({ hit, ctrl, expect, restart, key }, app) {
      await ctrl(','); await hit('settings-theme-dark');
      await expect('dark appearance reaches document', `document.documentElement.dataset.theme==='dark' && getComputedStyle(document.body).colorScheme.includes('dark')`);
      await hit('settings-category-shortcuts');
      await hit('shortcut-record-open_file'); await key('j',10);
      await expect('new chord shown', `text(id('shortcut-row-open_file')).includes('Ctrl+Shift+J')`);
      await hit('shortcut-record-copy_name'); await key('u',10);
      await expect('file shortcut updated', "text(id('shortcut-row-copy_name')).includes('Ctrl+Shift+U')");
      await hit('settings-category-appearance');
      await hit('settings-language-select'); await key('End'); await key('Enter');
      await expect('French labels applied, settings fits viewport', `document.documentElement.lang==='fr' && id('settings-modal').scrollWidth<=id('settings-modal').clientWidth`);
      await key('Escape'); await restart();
      await expect('language and theme read back from actual storage', `document.documentElement.lang==='fr' && document.documentElement.dataset.theme==='dark'`);
      app.pick('pick_file_uris', [app.fixture('unicode')]); await key('j',10);
      await expect('rebound shortcut opens the expected text', `text(id('log-line-1')).includes('中文🙂')`);
      await key('u',10);
      await expect('file name binding survived restart', "window.qaCopies.at(-1)?.text==='unicode.txt'");
      await ctrl('/');
      await expect('shortcut dialog owns the keyboard', `id('shortcuts-modal')?.contains(active())`);
      await expect('cheatsheet uses saved file key', "text(id('shortcuts-modal')).includes('Ctrl+Shift+U')");
      await key('Escape');
      await expect('Escape removes only the overlay', `!id('shortcuts-modal') && text(id('log-line-1')).includes('中文🙂')`);
    },
  },
  {
    name: 'a11y-dark-theme-and-chrome', checks: ['QA-05:1','UI-08:1'],
    async run({ open, folder, hit, click, wait, ctrl, key, expect }, app) {
      await app.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: 'light' }],
      });
      await ctrl(',');
      await hit('settings-theme-dark');
      await key('Escape');
      await expect('app dark theme active despite light OS preference', `document.documentElement.dataset.theme==='dark'`);

      // Helper: check visible interactive buttons/inputs have accessible names via CDP Accessibility tree.
      await app.send('Accessibility.enable');
      const assertNamedControls = async (label) => {
        const tree = await app.send('Accessibility.getFullAXTree');
        const bad = tree.nodes.filter(n =>
          !n.ignored &&
          ['button', 'textbox', 'combobox', 'searchbox'].includes(n.role?.value) &&
          !(n.name?.value ?? '').trim()
        );
        if (bad.length) {
          throw Error(`${label}: ${bad.length} unnamed interactive AX node(s): ${bad.slice(0, 5).map(n => n.role?.value).join(', ')}`);
        }
      };

      await assertNamedControls('Home');

      // Open Explorer and assert single unified bottom status bar + Explorer shortcuts in cheatsheet
      const a11yDir = join(app.dir, 'a11y-dir');
      await mkdir(a11yDir, { recursive: true });
      await writeFile(join(a11yDir, 'note.txt'), 'a11y check');
      await folder('a11y-dir/');
      await expect('Explorer uses a single bottom statusbar', `all('.ov-statusbar').filter(visible).length===1 && visible(id('explorer-collection-toggle'))`);
      await assertNamedControls('Explorer');
      await ctrl('/');
      await expect('cheatsheet includes Explorer mode group', `visible(id('shortcuts-group-mode-explorer'))`);
      await key('Escape');

      // Verify Image Command Palette advertises real shortcut bindings (R / Shift+R / F5)
      // and dark split-pane header stays dark despite OS light mode.
      await open('unicode', 'imagePng');
      await wait(`visible(tab('alpha.png')) && visible(tab('unicode.txt'))`);
      await click(`tab('alpha.png')`);
      await expect('image tab is active', `visible(id('image-stage'))`);
      await hit('shell-split-toggle-btn');
      await expect('dark split header and Tailwind dark: variant stay dark under OS light mode', `(() => {
        const hdr = id('split-header-secondary');
        if (!hdr) return false;
        const m = getComputedStyle(hdr).backgroundColor.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/);
        const darkHeader = m && (Number(m[1]) + Number(m[2]) + Number(m[3])) / 3 < 100;
        const hasDarkVariant = [...document.styleSheets].some(s => {
          try {
            return [...s.cssRules].some(r => r.cssText.includes('[data-theme="dark"]') && r.cssText.includes('.dark\\\\:'));
          } catch { return false; }
        });
        return Boolean(darkHeader && hasDarkVariant);
      })()`);
      await click(`id('split-pane-primary')`);
      await assertNamedControls('Image');
      await ctrl('k');
      await expect('image palette shortcuts match bindings', `(() => {
        const p = text(id('command-palette'));
        return p.includes('Shift+R') && p.includes('F5');
      })()`);
      await key('Escape');
    },
  },
];
