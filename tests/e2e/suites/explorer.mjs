import { copyFile, mkdir, readFile, rename, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

function solidPng(width, height) {
  const chunk = (name, data) => {
    const body = Buffer.concat([Buffer.from(name), data]);
    const size = Buffer.alloc(4), checksum = Buffer.alloc(4);
    size.writeUInt32BE(data.length); checksum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((width + 1) * height))), chunk('IEND', Buffer.alloc(0))]);
}

async function library(ui, app) {
  const folder = join(app.dir, 'library');
  await mkdir(join(folder, 'Shelf'), { recursive: true });
  await writeFile(join(folder, 'Shelf', 'buried-note.txt'), 'INSIDE-SHELF');
  await writeFile(join(folder, 'chapter2.txt'), 'SECOND-PAGE\nBlue cedar');
  await writeFile(join(folder, 'chapter10.txt'), 'TENTH-PAGE\nRed pine');
  for (const [file, fixture] of [['tile.png', 'imagePng'], ['sample.pdf', 'pdfRich'], ['manual.docx', 'officeDocx'], ['book.epub', 'epubRich']]) {
    await copyFile(fileURLToPath(app.fixture(fixture)), join(folder, file));
  }
  await ui.folder('library/');
  await ui.expect('folder opens with natural names and a real child folder', `row('Shelf') && row('chapter2.txt') && row('chapter10.txt') &&
    all('[data-testid=explorer-item]').indexOf(row('chapter2.txt')) < all('[data-testid=explorer-item]').indexOf(row('chapter10.txt'))`);
  return folder;
}

export const explorer = [
  {
    name: 'directory-focus', checks: ['EXP-70:1','EXP-70:2','EXP-70:3'],
    async run(ui, app) {
      const base = join(app.dir, 'projects');
      const deep = join(base, 'spring', 'src', 'main', 'java', 'service');
      await mkdir(deep, { recursive: true });
      await mkdir(join(base, 'tools'), { recursive: true });
      await writeFile(join(deep, 'handler.txt'), 'SERVICE');
      await writeFile(join(base, 'tools', 'build.txt'), 'TOOLS');
      await ui.folder('projects/');
      await ui.expect('focus is default', "visible(id('explorer-focus-find')) && visible(row('spring'))");
      await ui.hit('explorer-set-root');
      await ui.expect('working folder bounds breadcrumbs', "text(id('explorer-crumbs'))==='projects' && btn('Up one level').disabled");
      await ui.double("row('spring')");
      await ui.wait("visible(row('src')) && text(id('explorer-direct')).includes('service')");
      await ui.click("find('button','service',id('explorer-direct'))");
      await ui.expect('one jump enters the last folder', "visible(row('handler.txt'))");
      await ui.button('Back');
      await ui.expect('back skips intermediate folders', "visible(row('src'))");
      await ui.click("find('button','tools',id('explorer-focus'))");
      await ui.expect('sibling switch', "visible(row('build.txt'))");
      await ui.hit('explorer-mode-tree');
      await ui.expect('tree is scoped', "visible(id('explorer-work-root')) && !id('explorer-focus')");
      await ui.open('unicode'); await ui.wait("!id('explorer-view')");
      await ui.click("tab('tools')");
      await ui.expect('switch back restores working root and mode', "visible(id('explorer-work-root')) && id('explorer-mode-tree').ariaPressed==='true'");
      await ui.hit('explorer-mode-focus');
      await ui.hit('explorer-focus-find'); await ui.type('service');
      await ui.hit('explorer-focus-recursive');
      await ui.wait("text(id('explorer-focus-deep')).includes('service')");
      await ui.click("find('button','service',id('explorer-focus-deep'))");
      await ui.expect('search result opens in the same view', "visible(row('handler.txt'))");
      await ui.hit('explorer-unset-root');
      await ui.expect('full ancestry returns', "all('button',id('explorer-crumbs')).length>12 && !id('explorer-work-root')");
    },
  },
  {
    name: 'directory-narrow-keyboard', checks: ['EXP-53:1','EXP-53:2','EXP-54:1','EXP-56:1'],
    async run(ui, app) {
      const dir = join(app.dir, 'narrow');
      const name = 'long-name-'.repeat(9) + 'end.txt';
      await mkdir(join(dir, 'Shelf'), { recursive: true });
      await writeFile(join(dir, name), 'ROOT');
      await writeFile(join(dir, 'Shelf', name), 'CHILD');
      await ui.folder('narrow/');
      const rowExpr = `row('${name}')`;
      const label = `q('span[title]',${rowExpr})`;
      const fits = testId => `(() => {
        const el=id('${testId}'), r=el?.getBoundingClientRect();
        return visible(el) && r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight;
      })()`;
      await ui.wait(`visible(${rowExpr}) && visible(row('Shelf'))`);
      await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
      await ui.wait(`${label}.scrollWidth > ${label}.clientWidth`);
      const width = await ui.read(`${label}.clientWidth`);
      await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...await ui.point(rowExpr) });
      await ui.expect('hover preserves the long name width', `${rowExpr}.matches(':hover') && ${label}.clientWidth===${width}`);
      await ui.right(rowExpr); await ui.hit('explorer-context-collect');
      await app.send('Emulation.setDeviceMetricsOverride', { width: 640, height: 520, deviceScaleFactor: 1.5, mobile: false });
      await ui.wait(`innerWidth===640 && !q('nav.ov-explorer-sidebar')`);
      await ui.hit('explorer-view-options-btn');
      await ui.expect('view options fit and receive focus', `${fits('explorer-view-options-menu')} && id('explorer-view-options-menu').contains(active())`);
      await ui.key('Tab'); await ui.key('Escape');
      await ui.expect('Escape restores the view trigger', `!id('explorer-view-options-menu') && active()===id('explorer-view-options-btn')`);
      await ui.key('d', 1);
      await ui.wait(`active()===id('explorer-address-input')`);
      await ui.type('She');
      await ui.expect('relative suggestion fits the narrow window', `${fits('explorer-address-suggestions')} && text(id('explorer-address-suggestions')).includes('Shelf')`);
      await ui.key('ArrowDown'); await ui.key('Enter');
      await ui.expect('keyboard enters the suggested folder', `visible(${rowExpr}) && !row('Shelf') && !id('explorer-address-input')`);
      await ui.right(rowExpr); await ui.hit('explorer-context-collect');
      await ui.hit('explorer-collection-toggle');
      await ui.expect('same names have different folder labels', `${fits('explorer-collection')} &&
        all('[data-testid=explorer-collection-entry]').length===2 &&
        all('[data-testid=explorer-collection-entry]').filter(el=>text(el).includes('Shelf')).length===1`);
      await ui.key('Escape');
      await ui.expect('Escape returns focus to the collection trigger', `!id('explorer-collection') && active()===id('explorer-collection-toggle')`);
    },
  },
  {
    name: 'directory-grid-double-click', checks: ['EXP-24:3', 'EXP-29:1', 'EXP-31:1'],
    async run(ui, app) {
      const dir = join(app.dir, 'grid-click');
      await mkdir(join(dir, 'Folder'), { recursive: true });
      for (let i = 0; i < 16; i++) await writeFile(join(dir, `card-${i}.txt`), `CARD-${i}!`);
      await ui.folder('grid-click/'); await ui.wait(`!!row('card-0.txt')`); await ui.hit('explorer-view-grid');
      const grid = `id('explorer-grid')`;
      const opens = () => app.calls.get('doc_open') ?? 0;
      const clicksAt = async (pos, count, type) => app.send('Input.dispatchMouseEvent', {
        ...pos, type, button:'left', clickCount:count,
      });
      for (const gap of [60, 380]) {
        await ui.click(`find('[data-testid=explorer-grid-item]','Folder')`);
        await ui.wait(`text(id('explorer-preview')).includes('Folder') && ${grid}.clientWidth>200`);
        const {name,x,y} = await ui.read(`(() => {
          const g=${grid}.getBoundingClientRect();
          const e=all('[data-testid=explorer-grid-item]').filter(e=>{
            const r=e.getBoundingClientRect(); return r.top<g.top+30 && !e.textContent.includes('Folder');
          }).at(-1); const r=e.getBoundingClientRect(); return {name:q('span[title]',e).title,x:r.left+r.width/2,y:r.top+30};
        })()`);
        const before = opens();
        await clicksAt({x,y},1,'mousePressed'); await clicksAt({x,y},1,'mouseReleased');
        await sleep(gap);
        await ui.expect('second press still hits the selected card at the original coordinates',
          `(() => {const card=document.elementFromPoint(${x},${y})?.closest('[data-testid=explorer-grid-item]');
            return card?.ariaSelected==='true' && q('span[title]',card)?.title===${JSON.stringify(name)};})()`,150);
        await clicksAt({x,y},2,'mousePressed');
        if (gap === 380) await sleep(180); // release after the 500 ms desktop fallback
        await clicksAt({x,y},2,'mouseReleased');
        await ui.expect('only the intended formal document opens',`tab('${name}')?.ariaSelected==='true' && text(q('main')).includes('CARD-${name.match(/\d+/)[0]}!')`);
        // The column no longer moves, so a slow second press may follow a normal
        // preview; a fast one must still open the document only.
        if (opens() > before + (gap === 60 ? 1 : 2)) throw Error('Grid double click opened a redundant preview');
        await ui.ctrl('w'); await ui.wait(`!tab('${name}')`);
        await ui.click(`tab('grid-click')`); await ui.wait(`visible(${grid})`);
      }
    },
  },
  {
    name: 'directory-thumbnail-budget', checks: ['EXP-13:1', 'EXP-28:1'],
    async run(ui, app) {
      const dir = join(app.dir, 'photos');
      await mkdir(dir);
      const source = solidPng(1024, 512);
      for (let n = 0; n < 8; n++) await writeFile(join(dir, `photo-${n}.png`), source);
      await writeFile(join(dir, 'oversized.png'), solidPng(4096, 2100));
      const opens = app.calls.get('doc_open');
      await ui.folder('photos/'); await ui.hit('explorer-view-grid');
      await ui.expect('bounded thumbnails paint beyond the first queue and oversized sources fall back', `
        all('[data-testid=explorer-thumb]').length===8 && all('[data-testid=explorer-thumb]').every(e=>painted(e)&&e.naturalWidth===180&&e.naturalHeight===90) &&
        visible(id('explorer-thumb-fallback',find('[data-testid=explorer-grid-item]', 'oversized.png')))`, 12000);
      if (app.calls.get('doc_open') !== opens) throw Error('Grid opened a document');
    },
  },
  {
    name: 'directory-recursive-conditions', checks: ['EXP-17:1','EXP-07:1', 'EXP-27:1', 'EXP-37:1', 'EXP-41:1'],
    async run(ui, app) {
      await library(ui, app);
      await ui.hit('explorer-filter-input'); await ui.type('*.txt size:>1b');
      await ui.hit('explorer-recursive-toggle');
      await ui.expect('glob and size match both levels', `all('[data-testid=explorer-search-hit]').length===3 && text(id('explorer-search-results')).includes('buried-note.txt')`);
      await ui.expect('results have the room of the list', `!id('explorer-list') && id('explorer-search-results').clientHeight > innerHeight * .6`);
      const status = `text(id('app-statusbar'))`;
      await ui.expect('status uses all three hits including the nested file', `${status}.includes('Showing 3 of 3') && ${status}.includes('0 selected')`);
      await ui.hit('explorer-filter-input');
      await ui.key('ArrowDown'); await ui.key('ArrowDown');
      await ui.expect('arrow keys walk the results and preview them', `(() => { const at=all('[data-testid=explorer-search-hit]')[1]; return at.ariaSelected==='true' && text(id('explorer-preview')).includes(q('[title]',at).title); })()`);
      await ui.expect('status follows the active result', `${status}.includes('1 selected')`);
      await ui.hit('explorer-advanced-filter-btn'); await ui.button('Images'); await ui.key('Escape');
      await ui.expect('type chip restricts the same query', `text(id('explorer-search-results')).includes('Complete') && !id('explorer-search-hit')`);
      await ui.expect('a changed scope has no previous selection', `${status}.includes('Showing 0 of 0') && ${status}.includes('0 selected')`);
      await ui.hit('explorer-filter-input'); await ui.ctrl('a'); await ui.key('Backspace');
      await ui.expect('type-only search works', `text(id('explorer-search-hit')).includes('tile.png')`);
      await ui.key('Escape');
      await ui.expect('clear withdraws nested results', `!id('explorer-search-results') && !!row('chapter2.txt')`);
    },
  },
  {
    name: 'directory-invalid-date', checks: ['P2-41:1'],
    async run(ui, app) {
      const folder = join(app.dir, 'dated');
      await mkdir(join(folder, 'inner'), { recursive: true });
      const noon = new Date(2026, 2, 1, 12);
      for (const file of ['march.txt', 'inner/march-inner.txt']) {
        await writeFile(join(folder, file), 'x');
        await utimes(join(folder, file), noon, noon);
      }
      await ui.folder('dated/');
      await ui.wait(`!!row('march.txt') && !!row('inner')`);
      const query = async value => {
        await ui.hit('explorer-filter-input'); await ui.ctrl('a'); await ui.type(value);
      };
      await query('modified:2026-03-01');
      await ui.expect('a real day finds its file', `!!row('march.txt') && !row('inner') && !id('explorer-filter-invalid')`);
      await query('modified:2026-02-29');
      await ui.expect('a day that does not exist is pointed out and finds nothing', `visible(id('explorer-filter-invalid')) && !row('march.txt')`);
      await ui.hit('explorer-recursive-toggle');
      await ui.expect('nor does it in subfolders', `text(id('explorer-search-results')).includes('Complete') && !id('explorer-search-hit')`);
      await query('modified:2026-03-01');
      await ui.expect('the real day is found at both levels', `all('[data-testid=explorer-search-hit]').length === 2 && !id('explorer-filter-invalid')`);
    },
  },
  {
    name: 'directory-preview-intent', checks: ['EXP-08a:1','EXP-08:2','EXP-24:3'],
    async run(ui, app) {
      const dir = join(app.dir, 'documents');
      await mkdir(dir);
      for (const n of [1,2,3,4]) await writeFile(join(dir, `document-${n}.txt`), `BODY-${n}`);
      const opens = () => app.calls.get('doc_open') ?? 0;
      const initial = opens();
      await ui.folder('documents/');
      await ui.expect('first row has focus without preview', `row('document-1.txt')?.dataset.focused==='true' && !id('explorer-preview')`);
      await sleep(250);
      if (opens() !== initial) throw Error('Folder entry opened a document');
      const history = app.calls.get('history_get');
      await ui.key('ArrowDown'); await ui.key('ArrowDown');
      await ui.expect('only settled file is shown', `row('document-2.txt')?.ariaSelected==='true' && text(id('explorer-preview')).includes('BODY-2')`);
      if (opens() !== initial + 1 || app.calls.get('history_get') !== history) throw Error('Unexpected preview work');
      await ui.double(`row('document-4.txt')`);
      await ui.expect('double click opens the chosen document', `tab('document-4.txt')?.ariaSelected==='true' && text(q('main')).includes('BODY-4')`);
      if (opens() !== initial + 2) throw Error('Double click opened a redundant preview');
    },
  },
  {
    name: 'directory-compact-chrome', checks: ['EXP-21:2','EXP-07:1','EXP-24:2'],
    async run(ui, app) {
      await library(ui, app);
      await ui.item('Shelf');
      await ui.expect('selecting a folder keeps the preview column and one navigation row', `text(id('explorer-preview')).includes('Shelf') && !id('explorer-condition-builder') &&
        id('explorer-preview').clientWidth > id('explorer-list').clientWidth && q('.ov-explorer-toolbar').clientHeight < 50`);
      await ui.hit('explorer-advanced-filter-btn');
      await ui.expect('type filters are available on demand', `visible(id('explorer-condition-builder')) && !!btn('Images')`);
      await ui.button('Images'); await ui.key('Escape');
      await ui.expect('filter collapse preserves matching items', `!id('explorer-condition-builder') && !!row('tile.png') && !row('chapter2.txt')`);
      await app.send('Emulation.setDeviceMetricsOverride', { width: 640, height: 520, deviceScaleFactor: 1, mobile: false });
      // ResizeObserver closes the sidebar and moves the toolbar. Wait for that
      // actual layout transition before the driver resolves click coordinates.
      await ui.expect('narrow pane collapses sidebar', `innerWidth===640 && id('explorer-toggle-sidebar').ariaPressed==='false' && !q('nav.ov-explorer-sidebar')`);
      await ui.hit('explorer-advanced-filter-btn');
      await ui.expect('narrow filter sheet fits the pane', `(() => {const r=id('explorer-condition-builder')?.getBoundingClientRect();return r && r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;})()`);
    },
  },
  {
    name: 'directory-logical-path', checks: ['EXP-04:2','EXP-06:2','EXP-24:1'],
    async run(ui, app) {
      const dir = join(app.dir, 'punctuation', 'R&D', 'C++ [2024]');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'inside.txt'), 'INSIDE');
      await ui.folder('punctuation/');
      await ui.wait(`!!row('R&D')`);
      await ui.ctrl('l'); await ui.wait(`active()===id('explorer-address-input')`);
      await ui.type('R&D/C++ [2024]'); await ui.key('Enter');
      await ui.expect('typed punctuation reaches the nested folder', `visible(row('inside.txt'))`);
      await ui.open('unicode'); await ui.wait(`!id('explorer-view')`);
      await ui.click(`tab('C++ [2024]')`);
      await ui.expect('cached child is readable', `visible(row('inside.txt'))`);
      await ui.button('Up one level');
      await ui.expect('up reaches the requested logical parent', `visible(row('C++ [2024]')) && tab('R&D')?.ariaSelected==='true'`);
    },
  },
  {
    name: 'directory-path-icons', checks: ['EXP-68:1','EXP-68:2','EXP-68:3'],
    async run(ui, app) {
      const dir = join(app.dir, 'library', 'projects-2026', 'customer-documents', 'final-review');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'inside.txt'), 'INSIDE');
      await ui.folder('library/projects-2026/customer-documents/final-review/');
      await ui.wait(`!!row('inside.txt')`);
      for (const [width, deviceScaleFactor] of [[1280, 1], [640, 1.5]]) {
        await app.send('Emulation.setDeviceMetricsOverride', { width, height: 560, deviceScaleFactor, mobile: false });
        // Measured, not declared: button padding used to squeeze these icons to a few pixels.
        await ui.expect(`toolbar icons are painted at full size and named at ${width}`, `innerWidth===${width} &&
          ['explorer-toggle-sidebar','explorer-pin-current','explorer-refresh-now','explorer-view-list','explorer-view-grid','explorer-toggle-preview']
            .every(name => id(name).title && q('svg',id(name)).getBoundingClientRect().width>=16) &&
          all('[data-testid^=explorer-siblings-]').every(e => e.title && e.getBoundingClientRect().width>=24 && q('svg',e).getBoundingClientRect().width>=14)`);
        await ui.expect(`path segments never overlap and the current folder stays in view at ${width}`, `(() => {
          const strip=id('explorer-crumbs').getBoundingClientRect(), parts=[...id('explorer-crumbs').children].map(e=>e.getBoundingClientRect());
          const last=parts.at(-1);
          return parts.every((r,i)=>!i || r.left>=parts[i-1].right-1) && last.left>=strip.left-1 && last.right<=strip.right+1;
        })()`);
      }
      const at = await ui.read(`(() => { const r=id('explorer-crumbs').getBoundingClientRect(); return {x:r.left+20,y:r.top+r.height/2}; })()`);
      await app.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...at, deltaX: 0, deltaY: -5000 });
      await ui.expect('the wheel brings the first ancestor back', `id('explorer-crumbs').scrollLeft===0`);
      const pos = await ui.point(`row('inside.txt')`);
      await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pos });
      await ui.expect('hovering a row reveals no buttons', `row('inside.txt').matches(':hover') && !q('button',row('inside.txt'))`);
    },
  },
  {
    name: 'replace-pane', checks: ['EXP-12:2','EXP-02:1'],
    async run({ open, hit, click, button, expect },app) {
      await open('unicode','matches'); await hit('shell-split-toggle-btn');
      await expect('both originals are visible', `text(id('split-pane-primary')).includes('中文🙂') && text(id('split-pane-secondary')).includes('MATCH again')`);
      app.pick('pick_directory_uri', app.fixture('images/'));
      await click(`q('[role=menubar] [role=menuitem]')`); await button('Open Folder');
      await hit('explorer-open-in-split'); await hit('explorer-split-target-secondary');
      await expect('chosen pane gets the folder and both document tabs survive', `id('split-pane-secondary')?.contains(row('alpha.png')) && visible(tab('matches.txt')) && visible(tab('unicode.txt'))`);
      await click(`tab('unicode.txt')`);
      await expect('return to original text without re-opening from disk', `text(q('main')).includes('中文🙂') && visible(tab('images')) && visible(tab('matches.txt'))`);
    },
  },
  {
    name: 'directory-cache-clear', checks: ['EXP-06a:2','EXP-06:2','EXP-05:2'],
    async run(ui, app) {
      await library(ui,app);
      await ui.hit('explorer-filter-input'); await ui.type('chapter2');
      await ui.expect('directory filtered', `visible(row('chapter2.txt')) && !row('chapter10.txt')`);
      await ui.double(`row('chapter2.txt')`);
      await ui.expect('formal body readable', `text(id('log-line-1')).includes('Blue cedar') && !id('explorer-view')`);
      await ui.ctrl(','); await ui.hit('settings-category-privacy'); await ui.hit('settings-clear-recent-btn'); await ui.key('Escape');
      await ui.click(`tab('library')`);
      await ui.expect('cleared session returns to a fresh unfiltered directory', `id('explorer-filter-input')?.value==='' && visible(row('chapter10.txt'))`);
      await ui.click(`tab('chapter2.txt')`); await ui.hit('shell-return-to-source-btn');
      await ui.expect('locate returns to this directory and selects the original file', `row('chapter2.txt')?.ariaSelected==='true' && tab('library')?.ariaSelected==='true'`);
    },
  },
  {
    name: 'directory-unavailable', checks: ['EXP-06:2','EXP-19:2'],
    async run(ui, app) {
      const { expect, key, item, button } = ui;
      const dir = await library(ui, app);
      await item('chapter2.txt');
      await expect('preview available before removal', `text(id('explorer-preview')).includes('Blue cedar')`);
      await rename(dir,dir+'-gone'); await key('F5');
      await expect('refresh withdraws names and stale preview on unavailable directory', `!row('chapter2.txt') && !text(q('main')).includes('Blue cedar') && visible(btn('Retry'))`);
      await rename(dir+'-gone',dir); await button('Retry');
      await expect('retry restores listing', `visible(row('chapter2.txt'))`);
      await item('chapter2.txt');
      await expect('restored preview readable', `text(id('explorer-preview')).includes('Blue cedar')`);
      await ui.hit('explorer-view-grid');
      await expect('grid has loaded after recovery', `visible(id('explorer-grid-item'))`);
      // A mounted card can still have its source file open. On Windows that races
      // the fixture rename (EPERM); wait for the real PNG to finish decoding.
      await expect('recovered grid paints the PNG before moving the directory', `painted(id('explorer-thumb', find('[data-testid=explorer-grid-item]', 'tile.png')))`);
      await rename(dir,dir+'-gone'); await key('F5');
      await expect('grid also withdraws stale entries and exposes retry', `!id('explorer-grid-item') && !id('explorer-pin-preview') && visible(btn('Retry'))`);
    },
  },
  {
    name: 'directory-tabs', checks: ['EXP-02:2','EXP-05:2','EXP-04:2','P2-66:2'],
    async run(ui, app) {
      const { right, click, expect, ctrl, key, type, double, restart } = ui;
      await library(ui,app);
      await ctrl('l'); await ui.wait(`active()===id('explorer-address-input')`); await type('D:/'); await key('Enter');
      await expect('absolute input refused without leaving the current directory', `id('explorer-address-input')?.getAttribute('aria-invalid')==='true' && visible(row('Shelf'))`);
      await key('Escape');
      await right(`tab('library')`); await ui.button('Pin folder tab');
      await click(`tab('library')`,{button:'middle'});
      await expect('middle-click cannot close a pinned directory', `tab('library')?.parentElement.dataset.pinned==='true' && visible(row('Shelf'))`);
      await double(`row('chapter2.txt')`);
      await expect('opened from pinned directory', `text(id('log-line-1')).includes('Blue cedar')`);
      await ctrl('w'); await expect('last document closes leaving just a folder', `visible(tab('library')) && !tab('chapter2.txt')`);
      await restart();
      await expect('only the pinned folder returns, not the closed document',
        `all('[role=tab]').length===1 && tab('library')?.parentElement.dataset.pinned==='true' && visible(row('Shelf')) && !tab('chapter2.txt')`);
      await right(`tab('library')`); await ui.button('Unpin folder tab');
      await double(`row('Shelf')`); await ui.wait(`!!row('buried-note.txt')`);
      await ctrl('n'); await ui.wait("visible(id('lightweight-text-editor'))");
      await restart();
      await expect('current subfolder returns without the empty draft',
        `all('[role=tab]').length===1 && visible(tab('Shelf')) && visible(row('buried-note.txt'))`);
      await ui.button('Close folder tab');
      await restart();
      await expect('explicitly closing the last folder returns to Home', `visible(q('main h1')) && !q('[role=tab]')`);
    },
  },
  {
    name: 'directory-privacy', checks: ['EXP-09:1','EXP-09:2','EXP-10a:1'],
    async run(ui, app) {
      const { hit, double, button, ctrl, type, expect, key, restart } = ui;
      await library(ui,app);
      await hit('explorer-pin-current');
      await expect('library pinned', `id('explorer-pin-current')?.ariaPressed==='true'`);
      await double(`row('Shelf')`);
      await expect('child opened', `visible(row('buried-note.txt'))`);
      await button('Close folder tab');
      await ctrl('k'); await type('Shelf');
      await expect('recent location offered after closing its tab', `!!find('button[role=option]','Shelf')`);
      await key('Escape'); await ctrl(','); await hit('settings-category-privacy'); await hit('settings-clear-recent-btn');
      await key('Escape'); await ctrl('k'); await type('Shelf');
      await expect('clear removes the recent location from Ctrl+K', `active()?.value==='Shelf' && !find('button[role=option]','Shelf')`);
      await key('Escape'); await restart(); await ctrl('k');
      await expect('pin persists without the cleared location', `!!find('button[role=option]','library') && !find('button[role=option]','Shelf')`);
      await key('Escape'); await ctrl(','); await hit('settings-category-privacy'); await hit('record-recent-toggle');
      await expect('privacy turned on', `id('record-recent-toggle')?.checked===false`);
      await key('Escape'); await ui.folder('library/Shelf/');
      await expect('directory can still be read', `visible(row('buried-note.txt'))`);
      await button('Close folder tab'); await restart(); await ctrl('k');
      await expect('privacy survives restart with pinned locations only', `!!find('button[role=option]','library') && !find('button[role=option]','Shelf')`);
    },
  },
  {
    name: 'two-directories', checks: ['EXP-12:1','EXP-21:1','EXP-06:1','EXP-05:1','EXP-07:2'],
    async run(ui, app) {
      const { click, expect, hit, key, type } = ui;
      await library(ui,app);
      await click(`row('Shelf')`, {button:'middle'});
      await expect('background directory does not steal focus', `tab('Shelf')?.ariaSelected==='false' && tab('library')?.ariaSelected==='true'`);
      await hit('explorer-open-in-split'); await hit('explorer-split-target-secondary');
      await expect('distinct directory lists displayed', `id('split-pane-primary')?.contains(row('buried-note.txt')) && id('split-pane-secondary')?.contains(row('chapter2.txt'))`);
      await click(`id('explorer-filter-input',id('split-pane-secondary'))`); await type('chapter10');
      await expect('filter affects only the right pane', `!row('chapter2.txt') && visible(row('buried-note.txt')) && visible(row('chapter10.txt'))`);
      await key('F6');
      await expect('F6 focuses left list', `active()===id('explorer-list',id('split-pane-primary'))`);
      await key('F6',8);
      await expect('Shift+F6 goes back to the filtered list', `active()===id('explorer-list',id('split-pane-secondary'))`);
      await hit('split-exit-btn');
      await expect('exit keeps the other folder open as a tab', `!id('split-pane-container') && visible(tab('library')) && visible(row('buried-note.txt'))`);
      await click(`tab('library')`);
      await expect('return restores the saved filter', `id('explorer-filter-input')?.value==='chapter10' && visible(row('chapter10.txt')) && !row('chapter2.txt')`);
    },
  },
  {
    name: 'preview-formats', checks: ['EXP-08a:1','EXP-08a:3','EXP-08:1','EXP-22b:2','EXP-38:1'],
    async run(ui, app) {
      await library(ui,app);
      for (const [name, result] of [
        ['chapter2.txt', `text(id('log-line-1')).includes('Blue cedar')`],
        ['tile.png', `painted(q('img',id('image-stage'))) && q('img',id('image-stage')).naturalWidth===2`],
        ['sample.pdf', `painted(id('pdf-page-hi-0'))`],
        ['manual.docx', `text(id('docx-content-article')).includes('Cell 1')`],
        ['book.epub', `frameText().includes('Hello needle')`],
      ]) {
        const start = performance.now();
        await ui.item(name);
        await ui.expect(`decoded preview: ${name}`, `active()===id('explorer-list') && !tab('${name}') && text(id('explorer-preview')).includes('${name}') && ${result}`, 8500);
        ui.metrics[`preview.${name}`] = Math.round(performance.now()-start);
        await ui.hit('explorer-advanced-filter-btn');
        await ui.expect(`filter controls above ${name}`, `(() => {
          const panel = id('explorer-condition-builder');
          return visible(panel) && all('button,input,select',panel).every(control => {
            const r = control.getBoundingClientRect();
            return control.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
          });
        })()`);
        await ui.click(`q('input',id('explorer-condition-builder'))`);
        await ui.key('Escape');
        await ui.expect('Escape returns to the filter button', `!id('explorer-condition-builder') && active()===id('explorer-advanced-filter-btn')`);
      }
      await ui.button('Close folder tab'); await ui.restart();
      await ui.expect('no preview persisted across restart', `visible(q('main h1')) && !id('recent-favorite-btn') && !q('[role=tab]')`);
    },
  },
  {
    name: 'directory-roundtrip', checks: ['EXP-02:1','EXP-04:1','EXP-05a:1','EXP-06a:1','EXP-07a:1','EXP-08:2'],
    async run(ui, app) {
      const { double, key, ctrl, type, expect, hit, item } = ui;
      await library(ui, app);
      await double(`row('Shelf')`);
      await expect('child contents replace parent rows', `visible(row('buried-note.txt')) && !row('chapter2.txt')`);
      await key('ArrowLeft', 1);
      await expect('Alt+Left restores the parent', `visible(row('chapter2.txt')) && !row('buried-note.txt')`);
      await ctrl('f');
      await expect('filter has keyboard focus', `active()===id('explorer-filter-input')`);
      await type('chapter 10');
      await expect('two-term filter leaves only chapter 10', `visible(row('chapter10.txt')) && all('[data-testid=explorer-item]').length===1`);
      await item('chapter10.txt');
      await expect('preview contains real text with no document tab', `text(id('explorer-preview')).includes('Red pine') && !tab('chapter10.txt')`);
      await double(`row('chapter10.txt')`);
      await expect('double click promotes the same file', `tab('chapter10.txt')?.ariaSelected==='true' && !id('explorer-view') && text(q('main')).includes('TENTH-PAGE')`);
      await hit('shell-previous-location-btn');
      await expect('directory selection and filter survive the round trip', `id('explorer-filter-input')?.value==='chapter 10' && row('chapter10.txt')?.ariaSelected==='true'`);
      await hit('shell-previous-location-btn');
      await expect('second click returns to the same document', `visible(tab('chapter10.txt')) && !id('explorer-view') && text(q('main')).includes('Red pine')`);
    },
  },
  {
    name: 'preview-lock', checks: ['EXP-08a:1','EXP-08a:3','EXP-08:1','EXP-15:1'],
    async run(ui, app) {
      const { item, hit, expect, key } = ui;
      await library(ui, app);
      await item('chapter2.txt');
      await expect('preview shows second chapter', `text(id('explorer-preview')).includes('Blue cedar')`);
      await hit('explorer-pin-preview');
      await item('chapter10.txt');
      await expect('pinned preview ignores selection changes', `row('chapter10.txt')?.ariaSelected==='true' && id('explorer-pin-preview')?.ariaPressed==='true' && text(id('explorer-preview')).includes('Blue cedar')`);
      await hit('explorer-pin-preview');
      await expect('unpin follows selection', `text(id('explorer-preview')).includes('Red pine') && !text(id('explorer-preview')).includes('Blue cedar')`);
      await item('chapter2.txt');
      await key('ArrowDown');
      await expect('ArrowDown settles on the next file', `row('chapter10.txt')?.dataset.focused==='true' && text(id('explorer-preview')).includes('Red pine')`);
      await key(' ');
      await expect('Space expands preview', `id('explorer-preview')?.clientWidth > innerWidth * 0.7`);
      await key('Escape');
      await expect('Escape restores list', `visible(id('explorer-list')) && id('explorer-preview')?.clientWidth < innerWidth * 0.6`);
      await ui.button('Close folder tab');
      await expect('Home has no preview history', `visible(q('main h1')) && !/chapter(2|10)/.test(text(q('main')))`);
    },
  },
  {
    name: 'directory-filters', checks: ['EXP-07:1','EXP-07a:2','EXP-20:1','EXP-17:1','EXP-17:2'],
    async run(ui, app) {
      const { hit, expect, type, key, ctrl, click } = ui;
      await library(ui, app);
      await hit('explorer-filter-input');
      await type('type:pdf size:>0b');
      await expect('conditions yield only the PDF', `all('[data-testid=explorer-filter-condition]').length===2 && row('sample.pdf') && !row('tile.png')`);
      await ctrl('a'); await type('type:img');
      await expect('invalid condition offers an explicit correction', `text(id('explorer-filter-invalid')).includes('type:image')`);
      await click(`find('button','type:image')`);
      await expect('corrected filter shows only the image', `visible(row('tile.png')) && !row('sample.pdf')`);
      await ctrl('f'); await key('Escape');
      await expect('Esc clears filter and restores siblings', `visible(row('sample.pdf')) && visible(row('tile.png'))`);
      await hit('explorer-filter-input'); await type('buried-note');
      await expect('current folder has no direct match', `id('explorer-filter-input').value==='buried-note' && !id('explorer-item')`);
      await hit('explorer-recursive-toggle');
      await expect('recursive search reaches nested result', `text(id('explorer-search-hit')).includes('buried-note.txt') && !id('explorer-search-stop')`);
      await hit('explorer-search-hit');
      await expect('result previews the nested file body', `text(id('explorer-preview')).includes('INSIDE-SHELF')`);
      await ui.open('unicode');
      await expect('another document opens normally', `text(id('log-line-1')).includes('中文🙂') && !id('explorer-list')`);
      await click(`tab('library')`);
      await expect('return preserves recursive search and query', `id('explorer-filter-input')?.value==='buried-note' && id('explorer-recursive-toggle').ariaPressed==='true'`);
    },
  },
  {
    name: 'directory-views', checks: ['EXP-13:1','EXP-13:2','EXP-03:2','EXP-14:1','EXP-14:2'],
    async run(ui, app) {
      const { hit, expect, click, item, right } = ui;
      await library(ui, app);
      await expect('the unfinished columns view is not offered', `!id('explorer-view-columns')`);
      await hit('explorer-view-grid');
      await expect('thumbnail decoded by the browser', `all('[data-testid=explorer-thumb]').some(painted)`);
      await click(`find('[data-testid=explorer-grid-item]','tile.png')`);
      await hit('explorer-view-list');
      await expect('grid selection survives list switch', `row('tile.png')?.ariaSelected==='true'`);
      await item('chapter2.txt');
      await click(`row('chapter10.txt')`, { modifiers: 2 });
      await expect('Ctrl+click selects both with a summary', `all('[data-testid=explorer-item][aria-selected=true]').length===2 && text(id('app-statusbar')).includes('2 selected')`);
      await item('chapter2.txt'); await right(`row('chapter2.txt')`);
      await hit('explorer-context-properties');
      await expect('properties show correct file without a document tab', `text(id('explorer-properties')).includes('chapter2.txt') && !tab('chapter2.txt')`);
    },
  },
  {
    name: 'directory-collection', checks: ['EXP-16:1','EXP-16:2','EXP-19:1','EXP-19:2'],
    async run(ui, app) {
      const { right, hit, expect, double, key } = ui;
      const dir = await library(ui, app);
      for (const name of ['chapter2.txt','buried-note.txt']) {
        if (name === 'buried-note.txt') await double(`row('Shelf')`);
        await right(`row('${name}')`); await hit('explorer-context-collect');
      }
      await hit('explorer-collection-toggle');
      await expect('collection holds both folders', `all('[data-testid=explorer-collection-entry]').length===2 && text(id('explorer-collection')).includes('chapter2.txt') && text(id('explorer-collection')).includes('buried-note.txt')`);
      await hit('explorer-collection-clear');
      await expect('empty collection', `!id('explorer-collection-entry')`);
      if ((await readFile(join(dir,'chapter2.txt'),'utf8')) !== 'SECOND-PAGE\nBlue cedar') throw Error('Source changed');
      await ui.click(`q('button[aria-label]',id('explorer-collection'))`);
      await expect('collection closed before keyboard navigation', `!id('explorer-collection')`);
      await writeFile(join(dir, 'Shelf', 'added.txt'), 'ADDED-LATER');
      await key('F5'); await key('F5'); await key('F5');
      await expect('refresh exposes an externally added file', `visible(row('added.txt')) && visible(row('buried-note.txt'))`);
      await ui.item('added.txt');
      await expect('new preview contains the external change', `text(id('explorer-preview')).includes('ADDED-LATER')`);
      await key('Enter');
      await expect('Enter opens the actual new document', `tab('added.txt')?.ariaSelected==='true' && !id('explorer-view') && text(id('log-line-0')).includes('ADDED-LATER')`);
    },
  },
  {
    name: 'directory-palette', checks: ['EXP-09:1','EXP-10a:1','EXP-10:1','EXP-10:2','EXP-26:1'],
    async run(ui, app) {
      const { hit, ctrl, expect, type, click, restart } = ui;
      // Isolate the palette from watcher refreshes and wait for sidebar scans.
      // The directory watcher has a separate live-update scenario below.
      await mkdir(join(app.dir, '00-peer'));
      await library(ui, app);
      await hit('explorer-auto-refresh');
      await expect('background refresh off', "id('explorer-auto-refresh')?.ariaPressed==='false'");
      await expect('initial peer listing complete', "!!find('button','00-peer',id('explorer-focus'))");
      await hit('explorer-pin-current');
      await expect('current directory pinned', `id('explorer-pin-current')?.ariaPressed==='true'`);
      const scans = app.calls.get('explorer_snapshot_open');
      await ctrl('k'); await type('chapter10');
      await expect('loaded file offered in Ctrl+K', `text(id('command-palette')).includes('chapter10.txt')`);
      if (app.calls.get('explorer_snapshot_open') !== scans) throw Error('Ctrl+K caused a rescan');
      await click(`find('button[role=option]', 'chapter10.txt')`);
      await expect('palette locates the selected directory entry', `row('chapter10.txt')?.ariaSelected==='true' && !id('command-palette')`);
      await ctrl(','); await hit('settings-category-privacy'); await hit('settings-clear-recent-btn'); await ui.key('Escape');
      await ctrl('k'); await type('chapter10');
      await expect('clear history removes loaded-file names while folder is open', `active()?.value==='chapter10' && !find('button[role=option]', 'chapter10.txt')`);
      await ui.key('Escape');
      await restart(); await ctrl('k'); await type('library');
      await expect('pinned directory survives a new engine', `all('button[role=option]').filter(e=>text(e).includes('library')).length===1`);
      await click(`find('button[role=option]', 'library')`);
      await expect('saved directory opens real entries', `visible(row('chapter2.txt')) && id('explorer-pin-current')?.ariaPressed==='true'`);
    },
  },
  {
    name: 'directory-tab-scene', checks: ['EXP-04:1','EXP-06:1','EXP-05:2','EXP-23:3'],
    async run(ui, app) {
      const count = name => app.calls.get(`explorer_snapshot_${name}`) ?? 0;
      await library(ui, app);
      await ui.double(`row('Shelf')`);
      await ui.expect('new list owns keyboard focus', `!!row('buried-note.txt') && active()===id('explorer-list')`);
      await ui.hit('explorer-toggle-preview'); await ui.hit('explorer-toggle-sidebar');
      await ui.double(`row('buried-note.txt')`);
      await ui.expect('document replaces folder', `!id('explorer-view') && text(q('main')).includes('INSIDE-SHELF')`);
      const opens = count('open'), docOpens = app.calls.get('doc_open');
      const locations = app.calls.get('explorer_locations');
      await ui.click(`tab('Shelf')`);
      await ui.expect('Back and layout survive a document round trip', `!!row('buried-note.txt') && !btn('Back').disabled &&
        id('explorer-toggle-sidebar').ariaPressed==='false' && id('explorer-toggle-preview').ariaPressed==='false' && !id('explorer-preview')`);
      await ui.button('Back');
      await ui.expect('back restores parent and enables forward', `!!row('Shelf') && !btn('Forward').disabled`);
      await ui.button('Forward');
      await ui.expect('forward restores child', `!!row('buried-note.txt') && !id('explorer-preview')`);
      if (count('open') !== opens || app.calls.get('doc_open') !== docOpens) throw Error('Unexpected rescan or hidden preview open');
      if (app.calls.get('explorer_locations') !== locations || !count('revalidate')) throw Error('Expected revalidation without volume enumeration');
      await ui.hit('explorer-toggle-preview');
      await ui.expect('show preview loads the selected file', `text(id('explorer-preview')).includes('INSIDE-SHELF')`);
      await ui.button('Close folder tab');
      await ui.expect('folder tab removed', `!tab('Shelf') && !id('explorer-view')`);
      for (let i = 0; count('close') !== opens; i++) {
        if (i >= 150) throw Error(`Snapshot imbalance: ${opens} opened, ${count('close')} closed`);
        await sleep(30);
      }
    },
  },
  {
    name: 'directory-live-update', checks: ['EXP-35:1'],
    async run(ui, app) {
      const dir = await library(ui, app);
      await ui.item('chapter2.txt');
      await ui.expect('preview is ready', `text(id('explorer-preview')).includes('Blue cedar')`);
      await writeFile(join(dir, 'arrived.txt'), 'HELLO');
      await ui.expect('a new file appears with no click or focus change', `!!row('arrived.txt') && row('chapter2.txt')?.ariaSelected==='true' && text(id('explorer-auto-refresh')).includes('Updated')`);
      await writeFile(join(dir, 'chapter2.txt'), 'SECOND-PAGE\nGreen maple and more');
      await ui.expect('the previewed file follows its content', `text(id('explorer-preview')).includes('Green maple')`, 8000);
      await rename(join(dir, 'arrived.txt'), join(dir, 'renamed.txt'));
      await ui.expect('a rename is shown', `!!row('renamed.txt') && !row('arrived.txt')`);
      await ui.hit('explorer-auto-refresh');
      await writeFile(join(dir, 'silent.txt'), 'X');
      await sleep(900);
      await ui.expect('switched off it stays still', `!row('silent.txt') && text(id('explorer-auto-refresh')).includes('off')`);
      await ui.hit('explorer-refresh-now');
      await ui.expect('refresh still works by hand', `!!row('silent.txt')`);
    },
  },
  {
    name: 'directory-moving-around', checks: ['EXP-36:1','EXP-36:2','EXP-44:1'],
    async run(ui, app) {
      const dir = await library(ui, app);
      await ui.click(`id('explorer-list')`);
      await ui.key('c');
      await ui.expect('typing selects a name and filters nothing', `row('chapter2.txt')?.ariaSelected==='true' && !id('explorer-filter-input').value && !!row('Shelf')`);
      await ui.key('c');
      await ui.expect('the same letter goes on to the next one', `row('chapter10.txt')?.ariaSelected==='true'`);
      await ui.hit('explorer-filter-input'); await ui.type('*.txt');
      await ui.expect('only matching files remain', `!!row('chapter2.txt') && !row('Shelf')`);
      await ui.item('chapter10.txt');
      for (const key of 'chapter2') await ui.key(key);
      await ui.expect('typing follows the last prefix inside the filtered list',
        `row('chapter2.txt')?.ariaSelected==='true' && !!row('chapter10.txt') && id('explorer-filter-input').value==='*.txt'`);
      await ui.key('Escape');
      await ui.expect('clearing the filter brings folders back', `!!row('Shelf')`);
      await ui.click(`q('button',find('.group\\\\/crumb','library'))`);
      await ui.double(`row('Shelf')`);
      await ui.wait(`!!row('buried-note.txt')`);
      app.paste(new URL('chapter2.txt', app.fixture('library/')).href);
      await ui.right(`id('explorer-list')`); await ui.hit('explorer-folder-paste_path');
      await ui.expect('a pasted file path opens its folder at that file', `row('chapter2.txt')?.ariaSelected==='true' && tab('library')?.ariaSelected==='true'`);
      const width = await ui.read(`q('.ov-explorer-row .ov-col-size').clientWidth`);
      await ui.click(`id('explorer-resize-size')`);
      const grip = await ui.read(`(() => { const r=id('explorer-resize-size').getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()`);
      const mouse = (type, x) => app.send('Input.dispatchMouseEvent', { type, x, y: grip.y, button: 'left', clickCount: 1 });
      await mouse('mousePressed', grip.x); await mouse('mouseMoved', grip.x - 24); await mouse('mouseReleased', grip.x - 24);
      await ui.expect('header and rows widen together', `q('.ov-explorer-row .ov-col-size').clientWidth > ${width} && q('.ov-explorer-header .ov-col-size').clientWidth === q('.ov-explorer-row .ov-col-size').clientWidth`);
      await rename(join(dir, 'Shelf'), join(dir, 'Shelf2'));
      await ui.expect('live update still works after navigation', `!!row('Shelf2')`);
    },
  },
  {
    name: 'directory-tab-return', checks: ['EXP-32:1','EXP-34:1'],
    async run(ui, app) {
      const dir = await library(ui, app);
      await writeFile(join(dir, 'guide.md'), '# Guide\n\n[to chapter](chapter2.txt)\n');
      await ui.key('F5'); await ui.wait(`!!row('guide.md')`);
      // The menu must really be on screen: the strip used to clip it.
      await ui.right(`tab('library')`);
      await ui.expect('folder tab menu is painted below the strip', `(() => {
        const r=id('directory-tab-menu-pin')?.getBoundingClientRect();
        return r && id('directory-tab-menu-pin').contains(document.elementFromPoint(r.left+r.width/2, r.top+r.height/2));})()`);
      await ui.key('Escape');
      await ui.item('guide.md');
      await ui.expect('markdown preview has its link', `!!find('a','to chapter',id('explorer-preview')) || text(id('explorer-preview')).includes('to chapter')`);
      await ui.right(`find('a','to chapter')`);
      await ui.expect('preview link has its own actions', `visible(id('ctx-viewer-md-open-link')) && visible(id('ctx-viewer-md-copy-link')) && !id('ctx-viewer-preview-reload') && !id('ctx-close-all')`);
      await ui.key('Escape');
      await ui.right(`find('h1','Guide',id('explorer-preview'))`);
      await ui.expect('preview has the document menu', `visible(id('file-context-menu')) && visible(id('ctx-viewer-preview-open')) && visible(id('ctx-open-default-app-btn'))`);
      await ui.key('Escape');
      await ui.click(`find('a','to chapter')`);
      await ui.expect('link stays in the pane', `text(id('explorer-preview')).includes('Blue cedar') && !tab('chapter2.txt')`);
      await ui.hit('explorer-preview-back');
      await ui.expect('back shows the first file', `text(id('explorer-preview')).includes('to chapter')`);
      await ui.double(`row('chapter10.txt')`);
      await ui.expect('file sits right after its folder', `all('[role=tab]')[1]===tab('chapter10.txt') && visible(id('shell-return-to-source-btn'))`);
      await ui.ctrl('w');
      await ui.expect('closing it returns to the folder and row', `tab('library')?.ariaSelected==='true' && row('chapter10.txt')?.ariaSelected==='true'`);
    },
  },
  {
    name: 'directory-shell-commands', checks: ['EXP-02:1','EXP-05:1','EXP-19:1','EXP-23:2'],
    async run(ui, app) {
      const folder = await library(ui, app);
      await ui.double(`row('chapter2.txt')`);
      await ui.expect('document opened', `tab('chapter2.txt')?.ariaSelected==='true' && text(q('main')).includes('Blue cedar')`);
      await ui.ctrl('Tab');
      await ui.wait(`visible(id('recent-tabs-switcher'))`);
      await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17 });
      await ui.expect('cycle reaches folder and replaces document title', `tab('library')?.ariaSelected==='true' && text(id('titlebar-directory'))==='library' && !id('titlebar-filename') && !!row('Shelf')`);
      await writeFile(join(folder, 'added.txt'), 'NEW');
      await ui.ctrl('r');
      await ui.expect('reload refreshes the folder', `!!row('added.txt') && tab('chapter2.txt')?.ariaSelected==='false'`);
      await ui.button('Home');
      await ui.expect('one click reaches Home', `visible(q('main h1')) && !id('explorer-view')`);
      await ui.ctrl('1');
      await ui.expect('number shortcut follows strip order', `visible(row('Shelf')) && tab('library')?.ariaSelected==='true'`);
      await ui.ctrl('w');
      await ui.expect('only the folder closes', `!tab('library') && tab('chapter2.txt')?.ariaSelected==='true' && text(q('main')).includes('Blue cedar')`);
    },
  },
  {
    name: 'document-tab-slots', checks: ['EXP-02:1','EXP-23:2'],
    async run(ui, app) {
      for (const [file, title] of [['unicode','unicode.txt'],['images/alpha.png','alpha.png'],['matches','matches.txt']]) {
        await ui.open(file);
        await ui.wait(`tab('${title}')?.ariaSelected==='true'`);
      }
      await ui.click(`tab('unicode.txt')`);
      const before = app.calls.get('doc_close') ?? 0;
      await ui.ctrl('r');
      for (let i = 0; (app.calls.get('doc_close') ?? 0) <= before; i++) {
        if (i >= 150) throw Error('Document was not reloaded');
        await sleep(30);
      }
      await ui.expect('reload retains the first slot', `text(q('main')).includes('中文🙂') && all('[role=tab]')[0]===tab('unicode.txt')`);
      await ui.click(`tab('alpha.png')`); await ui.hit('image-stage'); await ui.key('ArrowRight');
      await ui.expect('sibling navigation retains the second slot', `tab('anim.gif')?.ariaSelected==='true' && all('[role=tab]')[1]===tab('anim.gif') && all('[role=tab]')[2]===tab('matches.txt')`);
    },
  },
  {
    name: 'directory-split', checks: ['EXP-05:1','EXP-12:1','EXP-21:1','WS-02:1'],
    async run(ui, app) {
      const { hit, click, expect, key } = ui;
      await library(ui, app);
      await click(`row('chapter2.txt')`, { button: 'middle' });
      await expect('middle-click opens the document behind the active directory', `tab('chapter2.txt')?.ariaSelected==='false' && visible(row('Shelf'))`);
      await click(`tab('chapter2.txt')`);
      await expect('background document is readable', `text(q('main')).includes('Blue cedar')`);
      await click(`tab('library')`);
      await hit('explorer-open-in-split'); await hit('explorer-split-target-secondary');
      await expect('both panes mounted with independent content', `visible(id('split-pane-divider')) && visible(row('Shelf')) && text(q('main')).includes('Blue cedar')`);
      await click(`row('chapter10.txt')`);
      await expect('directory preview does not replace document', `text(id('explorer-preview')).includes('Red pine') && text(q('main')).includes('Blue cedar')`);
      await key('F6');
      await expect('F6 moves keyboard focus to the document pane', `id('split-pane-primary')?.contains(active()) && text(id('split-pane-primary')).includes('Blue cedar')`);
      await hit('split-swap-btn');
      await expect('swap moves the document and directory together', `text(id('split-pane-secondary')).includes('Blue cedar') && id('split-pane-primary')?.contains(row('Shelf'))`);
      await expect('the fixed split action reflects mixed panes', `id('shell-split-toggle-btn')?.ariaPressed==='true'`);
      await click(`tab('chapter2.txt')`); await ui.ctrl('w');
      await expect('closing the document retains the directory', `visible(row('Shelf')) && !id('split-pane-container') && !tab('chapter2.txt')`);
    },
  },
  {
    name: 'directory-compare', checks: ['EXP-15:2','TXT-04:1'],
    async run(ui, app) {
      const { item, click, hit, expect } = ui;
      await library(ui, app);
      await item('chapter2.txt'); await click(`row('chapter10.txt')`, { modifiers: 2 });
      await hit('explorer-compare-selected');
      await expect('two selected files reach a rendered read-only diff', `visible(id('diff-row')) && text(id('text-diff-view')).includes('cedar') && text(id('text-diff-view')).includes('pine')`);
      await hit('diff-mode-unified-btn');
      await expect('unified view shows both inputs', `id('diff-mode-unified-btn')?.ariaPressed==='true' && text(id('diff-scroller')).includes('TENTH') && text(id('diff-scroller')).includes('SECOND')`);
      await hit('diff-exit-btn');
      await expect('exit returns to document content', `!id('text-diff-view') && visible(id('log-line-1')) && text(id('log-line-1')).includes('Blue cedar')`);
    },
  },
  {
    name: 'directory-compare-panes', checks: ['EXP-59:1', 'EXP-59:2'],
    async run(ui, app) {
      const { item, click, hit, expect } = ui;
      const folder = await library(ui, app);
      await copyFile(join(folder, 'tile.png'), join(folder, 'tile-b.png'));
      await mkdir(join(folder, 'Annex'));
      await writeFile(join(folder, 'Annex', 'annex-note.txt'), 'INSIDE-ANNEX');
      await ui.ctrl('r'); await ui.wait(`!!row('tile-b.png') && !!row('Annex')`);
      await item('tile.png'); await click(`row('tile-b.png')`, { modifiers: 2 });
      await hit('explorer-compare-selected');
      await expect('two images that were not open are painted in separate panes', `
        ['split-pane-primary','split-pane-secondary'].every(pane => all('img', id(pane)).some(painted)) && !id('explorer-view')`, 12000);
      await click(`tab('library')`);
      await hit('split-exit-btn');
      await click(`row('Annex')`); await click(`row('Shelf')`, { modifiers: 2 });
      const opens = app.calls.get('doc_open');
      await hit('explorer-compare-selected');
      await expect('two folders are listed side by side', `
        ['buried-note.txt','annex-note.txt'].every(name => visible(row(name))) && visible(id('split-pane-divider')) && !q('[role=alert]')`);
      if (app.calls.get('doc_open') !== opens) throw Error('A folder was sent to the document opener');
    },
  },
  {
    name: 'directory-tab-drag', checks: ['EXP-60:1', 'EXP-61:1', 'EXP-61:2', 'EXP-61:3'],
    async run(ui, app) {
      const { click, hit, expect, key } = ui;
      await library(ui, app);
      await click(`row('chapter2.txt')`, { button: 'middle' });
      await click(`row('Shelf')`, { button: 'middle' });
      await ui.wait(`all('[role=tab]').length===3`);
      const order = names => `all('[role=tab]').map(e=>text(e).trim()).join('|')==='${names.join('|')}'`;
      await expect('tabs start in opening order', order(['library', 'chapter2.txt', 'Shelf']));
      const from = await ui.point(`tab('Shelf')`);
      const to = await ui.read(`(() => { const r=tab('library').getBoundingClientRect(); return {x:r.left+4,y:r.top+r.height/2}; })()`);
      const mouse = (type, pos, rest = {}) => app.send('Input.dispatchMouseEvent', { type, ...pos, ...rest });
      await mouse('mouseMoved', from);
      await mouse('mousePressed', from, { button: 'left', clickCount: 1 });
      for (let n = 1; n <= 6; n++) {
        await mouse('mouseMoved', { x: from.x + (to.x - from.x) * n / 6, y: from.y }, { button: 'left', buttons: 1 });
      }
      await expect('drag shows where the folder will land', `visible(id('tab-drop-indicator'))`);
      await mouse('mouseReleased', to, { button: 'left', clickCount: 1 });
      await expect('the folder tab moved without being selected', `${order(['Shelf', 'library', 'chapter2.txt'])} && tab('library')?.ariaSelected==='true'`);

      await hit('explorer-open-in-split');
      await expect('chooser owns the keyboard', `id('explorer-split-chooser')?.contains(active())`);
      await key('Escape');
      await expect('Escape closes the chooser and nothing else', `!id('explorer-split-chooser') && !id('split-pane-divider') && active()===id('explorer-open-in-split')`);

      await hit('explorer-view-options-btn'); await hit('explorer-pref-scope');
      await key('End'); await key('Enter');
      await expect('folder scope chosen', `id('explorer-pref-scope')?.value==='directory'`);
      await hit('explorer-pref-scope'); await key('Home'); await key('Enter');
      await expect('global scope chosen', `id('explorer-pref-scope')?.value==='global'`);
      await key('Escape');
      await ui.double(`row('Shelf')`); await ui.wait(`!!row('buried-note.txt')`);
      await key('ArrowLeft', 1); await ui.wait(`!!row('chapter2.txt')`);
      await hit('explorer-view-options-btn');
      await expect('the choice survives leaving and returning', `id('explorer-pref-scope')?.value==='global'`);
      await key('Escape');

      await click(`tab('chapter2.txt')`, { button: 'right' });
      await click(`find('[role=menuitem]','Close All Tabs')`);
      await expect('close all reaches folder tabs too', `all('[role=tab]').length===0`);
    },
  },
  {
    name: 'directory-lone-split-menu-key', checks: ['EXP-67:1'],
    async run(ui, app) {
      const { click, hit, expect, key } = ui;
      await library(ui, app);
      await hit('explorer-open-in-split'); await hit('explorer-split-target-secondary');
      const pane = side => `id('split-pane-${side}')`;
      const rowIn = (side, name) => `find('[data-testid=explorer-item]','${name}',${pane(side)})`;
      await expect('the only folder fills both panes', `visible(${rowIn('primary', 'Shelf')}) && visible(${rowIn('secondary', 'Shelf')})`);
      // Visible rows ignore clicks until each pane finishes its initial sort.
      await expect('both lists accept input', ['primary', 'secondary'].map(side =>
        `!!${rowIn(side, 'Shelf')}?.closest('.ov-explorer-results:not([aria-busy="true"])')`
      ).join(' && '));
      await ui.double(rowIn('secondary', 'Shelf'));
      await expect('the right pane moves on by itself', `visible(${rowIn('secondary', 'buried-note.txt')}) && visible(${rowIn('primary', 'Shelf')})`);
      await click(rowIn('primary', 'chapter2.txt'));
      await key('ContextMenu');
      await expect('the menu key opens the menu of the selected file', `visible(id('explorer-context-properties')) && id('explorer-context-menu').contains(active())`);
      await hit('explorer-context-properties');
      await expect('it acts on that file', `text(id('explorer-properties')).includes('chapter2.txt')`);
    },
  },
  {
    name: 'directory-windowing', checks: ['EXP-02:3','EXP-03:1','EXP-18:1','EXP-22b:2','EXP-23:1',
      ...(Number(process.env.OV_E2E_ROWS) >= 10000 ? ['EXP-25:1','EXP-26:1','EXP-44:3'] : [])],
    async run({ folder, expect, key, item, double, metrics, read }, app) {
      // The default is intentionally a small multi-window smoke, not the 100k hardware benchmark.
      const count = Number(process.env.OV_E2E_ROWS ?? 450);
      if (![450, 10000, 100000].includes(count)) throw Error('Unsupported directory size');
      const dir = join(app.dir,'many');
      await mkdir(dir);
      if (count >= 10000) await mkdir(join(app.dir, 'a-window-peer'));
      for (let i = 0; i < count; i += 10) {
        await Promise.all(Array.from({ length: 10 }, (_, n) => writeFile(join(dir, `sample-${i+n}.txt`), `ROW ${i+n}!`)));
      }
      const start = performance.now();
      await folder('many/');
      const last = `sample-${count-1}.txt`;
      await expect('first window exposes logical total without mounting everything', `row('sample-0.txt')?.ariaSetSize==='${count}' && !row('${last}') && all('[data-testid=explorer-item]').length<100`, 15000);
      metrics[`directory.${count}.firstWindow`] = Math.round(performance.now()-start);
      // The first frame may still be in temporary order. Measure it separately
      // from the first interactive, naturally sorted window.
      await expect('the first rows are sorted and accept keyboard selection',
        `!!row('sample-0.txt')?.closest('.ov-explorer-results:not([aria-busy=true])') &&
         !q('.ov-explorer-toolbar [role=status]') && visible(row('sample-6.txt'))`);
      metrics[`directory.${count}.ready`] = Math.round(performance.now()-start);
      await item('sample-0.txt');
      await expect('the first row is selected before moving', `row('sample-0.txt')?.ariaSelected==='true' && active()===id('explorer-list')`);
      for (let n = 0; n < 6; n++) await key('ArrowDown');
      const fullyVisible = name => `(() => {
        const list = id('explorer-list'), selected = row('${name}');
        if (selected?.ariaSelected !== 'true' || active() !== list) return false;
        const a = list.getBoundingClientRect(), b = selected.getBoundingClientRect();
        return b.top >= a.top && b.bottom <= a.bottom;
      })()`;
      await expect('arrows keep the selected row inside the viewport', fullyVisible('sample-6.txt'));
      await key(' ');
      await expect('Space expands without scrolling the list', `id('explorer-preview')?.clientWidth > innerWidth * 0.7`);
      await key('Escape');
      await expect('Escape returns at the same visible row', fullyVisible('sample-6.txt'));
      if (count >= 10000) {
        await expect('selected text is ready before scrolling', `text(id('explorer-preview')).includes('ROW 6!')`);
        // FocusFolders also opens a snapshot of the parent after navigation.
        // Wait for that listing before measuring all opens during scrolling.
        await expect('the sibling listing is ready', `!!find('[data-focus-folder]', 'a-window-peer')`);
        const opens = app.calls.get('doc_open');
        const scans = app.calls.get('explorer_snapshot_open');
        if (scans !== 2) throw Error(`Expected one directory and one parent snapshot, got ${scans}`);
        const pitch = await read(`row('sample-1.txt').offsetTop - row('sample-0.txt').offsetTop`);
        const pos = await read(`(() => { const r=id('explorer-list').getBoundingClientRect(); return { x:r.left+30, y:r.top+60 }; })()`);
        const wheel = deltaY => app.send('Input.dispatchMouseEvent', {type:'mouseWheel', ...pos, deltaX:0, deltaY});
        const scrollTo = async index => {
          const delta = await read(`${index * pitch} - id('explorer-list').scrollTop`);
          await wheel(delta);
          await expect(`scroll reaches item ${index}`, `!!row('sample-${index}.txt') && all('[data-testid=explorer-item]').length<100`);
        };
        for (let block=1; block<=13; block++) await scrollTo(block*200+40);
        const windows = app.calls.get('explorer_snapshot_window');
        await scrollTo(240);
        if (app.calls.get('explorer_snapshot_window') <= windows) throw Error('Expected evicted window to be reloaded');
        await scrollTo(0);
        await expect('scroll back retains selection and preview', `${fullyVisible('sample-6.txt')} && text(id('explorer-preview')).includes('ROW 6!')`);
        if (opens !== app.calls.get('doc_open') || scans !== app.calls.get('explorer_snapshot_open')) throw Error('Scrolling reopened the preview or directory');
        for (const letter of 'sample-999') await key(letter);
        await expect('prefix jumps across windows', fullyVisible('sample-999.txt'));
        await item('sample-999.txt');
        await key('s');
        await expect('cycling can pass the thousandth match', fullyVisible('sample-1000.txt'));
        if (scans !== app.calls.get('explorer_snapshot_open')) throw Error('Type-ahead rescanned the folder');
      }
      await key('End');
      await expect('End loads the actual last window', `row('${last}')?.dataset.focused==='true' && !row('sample-0.txt')`);
      await expect('last row is selected and fully visible', fullyVisible(last));
      if (count >= 10000) {
        await key('s');
        await expect('the last match wraps to the first', fullyVisible('sample-0.txt'));
        await key('End');
        await expect('End still reaches the same last row', fullyVisible(last));
      }
      await double(`row('${last}')`);
      await expect('last row opens its own body', `text(id('log-line-0')).includes('ROW ${count-1}!')`);
    },
  },
  {
    name: 'directory-key-scope', checks: ['EXP-21:1','EXP-14:2','EXP-23:1'],
    async run(ui, app) {
      await library(ui, app);
      await ui.right(`row('chapter2.txt')`);
      await ui.wait(`!!id('explorer-context-menu')?.contains(active())`);
      await ui.key('ArrowDown'); await ui.key('x');
      await ui.expect('menu owns navigation and typing', `active()===id('explorer-context-edit') && row('chapter2.txt')?.ariaSelected==='true' && !id('explorer-filter-input').value`);
      await ui.key('Escape');
      await ui.expect('menu returns focus to list', `active()===id('explorer-list')`);
      await ui.ctrl('a');
      await ui.expect('select all does not select page text', `all('[data-testid=explorer-item]').every(e=>e.ariaSelected==='true') && getSelection().isCollapsed`);
      await ui.hit('explorer-view-grid');
      await ui.key('Enter');
      await ui.expect('toolbar activation leaves the folder active', `visible(id('explorer-grid')) && all('[role=tab]').length===1`);
    },
  },
  {
    name: 'directory-preferences', checks: ['EXP-20:2','EXP-06:1','EXP-03:2','EXP-21:2'],
    async run(ui, app) {
      const { hit, button, expect, key, double, read } = ui;
      await library(ui, app);
      const height = await read(`row('chapter2.txt').clientHeight`);
      await hit('explorer-view-options-btn'); await hit('explorer-pref-scope');
      await key('End'); await key('Enter');
      await expect('scope targets only this directory', `id('explorer-pref-scope')?.value==='directory'`);
      await hit('explorer-show-hidden');
      await expect('hidden attribute filter switches off', `id('explorer-show-hidden')?.ariaChecked==='false'`);
      await hit('explorer-show-hidden');
      await button('Compact view'); await key('Escape');
      await expect('actual rows shrink', `row('chapter2.txt')?.clientHeight < ${height}`);
      await expect('filter rows are ready for navigation', `!!row('Shelf')?.closest('.ov-explorer-results:not([aria-busy="true"])')`);
      await double(`row('Shelf')`);
      await expect('double click enters the child directory', `!!row('buried-note.txt')`);
      await expect('unrelated folder retains its original density', `row('buried-note.txt')?.clientHeight === ${height}`);
      await key('ArrowLeft', 1);
      await expect('return restores compact rows', `row('chapter2.txt')?.clientHeight < ${height}`);
      await ui.item('chapter2.txt');
      const compact = await read(`row('chapter2.txt').clientHeight`);
      await ui.ctrl('=');
      await expect('keyboard zoom increases actual row height', `row('chapter2.txt').clientHeight > ${compact}`);
    },
  },
];
