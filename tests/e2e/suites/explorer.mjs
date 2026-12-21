import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
      await ui.ctrl(','); await ui.hit('settings-clear-recent-btn'); await ui.key('Escape');
      await ui.click(`tab('library')`);
      await ui.expect('cleared session returns to a fresh unfiltered directory', `id('explorer-filter-input')?.value==='' && visible(row('chapter10.txt'))`);
      await ui.click(`tab('chapter2.txt')`); await ui.hit('shell-locate-btn');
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
      await rename(dir,dir+'-gone'); await key('F5');
      await expect('grid also withdraws stale entries and exposes retry', `!id('explorer-grid-item') && !id('explorer-pin-preview') && visible(btn('Retry'))`);
    },
  },
  {
    name: 'directory-tabs', checks: ['EXP-02:2','EXP-05:2','EXP-04:2'],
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
      await expect('closed last document does not return', `visible(q('main h1')) && !q('[role=tab]')`);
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
      await key('Escape'); await ctrl(','); await hit('settings-clear-recent-btn');
      await key('Escape'); await ctrl('k'); await type('Shelf');
      await expect('clear removes the recent location from Ctrl+K', `active()?.value==='Shelf' && !find('button[role=option]','Shelf')`);
      await key('Escape'); await restart(); await ctrl('k');
      await expect('pin persists without the cleared location', `!!find('button[role=option]','library') && !find('button[role=option]','Shelf')`);
      await key('Escape'); await ctrl(','); await hit('record-recent-toggle');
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
    name: 'preview-formats', checks: ['EXP-08a:1','EXP-08a:3','EXP-08:1','EXP-22b:2'],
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
      await expect('Space expands preview', `id('explorer-preview')?.clientWidth > innerWidth * 0.5`);
      await key('Escape');
      await expect('Escape restores list', `visible(id('explorer-list')) && id('explorer-preview')?.clientWidth < innerWidth * 0.5`);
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
    name: 'directory-views', checks: ['EXP-11:1','EXP-11:2','EXP-13:1','EXP-13:2','EXP-03:2','EXP-14:1','EXP-14:2'],
    async run(ui, app) {
      const { hit, expect, click, item, right } = ui;
      await library(ui, app);
      await hit('explorer-view-columns');
      await click(`find('[data-testid=explorer-column-item]','Shelf')`);
      await expect('Miller column shows children alongside parent', `all('[data-testid=explorer-column]').length>=2 && text(id('explorer-columns')).includes('buried-note.txt')`);
      await click(`find('[data-testid=explorer-column-item]','chapter2.txt')`);
      await expect('changing the ancestor removes the old column and previews its sibling', `!text(id('explorer-columns')).includes('buried-note.txt') && text(id('explorer-preview')).includes('Blue cedar')`);
      await hit('explorer-view-grid');
      await expect('thumbnail decoded by the browser', `all('[data-testid=explorer-thumb]').some(painted)`);
      await click(`find('[data-testid=explorer-grid-item]','tile.png')`);
      await hit('explorer-view-list');
      await expect('grid selection survives list switch', `row('tile.png')?.ariaSelected==='true'`);
      await item('chapter2.txt');
      await click(`row('chapter10.txt')`, { modifiers: 2 });
      await expect('Ctrl+click selects both with a summary', `all('[data-testid=explorer-item][aria-selected=true]').length===2 && text(id('explorer-view')).includes('2 selected')`);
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
    name: 'directory-palette', checks: ['EXP-09:1','EXP-10a:1','EXP-10:1','EXP-10:2'],
    async run(ui, app) {
      const { hit, ctrl, expect, type, click, restart } = ui;
      await library(ui, app);
      await hit('explorer-pin-current');
      await expect('current directory pinned', `id('explorer-pin-current')?.ariaPressed==='true'`);
      const scans = app.calls.get('explorer_snapshot_open');
      await ctrl('k'); await type('chapter10');
      await expect('loaded file offered in Ctrl+K', `text(id('command-palette')).includes('chapter10.txt')`);
      if (app.calls.get('explorer_snapshot_open') !== scans) throw Error('Ctrl+K caused a rescan');
      await click(`find('button[role=option]', 'chapter10.txt')`);
      await expect('palette locates the selected directory entry', `row('chapter10.txt')?.ariaSelected==='true' && !id('command-palette')`);
      await restart(); await ctrl('k'); await type('library');
      await expect('pinned directory survives a new engine', `all('button[role=option]').filter(e=>text(e).includes('library')).length===1`);
      await click(`find('button[role=option]', 'library')`);
      await expect('saved directory opens real entries', `visible(row('chapter2.txt')) && id('explorer-pin-current')?.ariaPressed==='true'`);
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
    name: 'directory-windowing', checks: ['EXP-02:3','EXP-03:1','EXP-18:1','EXP-22b:2'],
    async run({ folder, expect, key, item, double, metrics }, app) {
      // The default is intentionally a small multi-window smoke, not the 100k hardware benchmark.
      const count = Number(process.env.OV_E2E_ROWS ?? 450);
      if (![450, 10000, 100000].includes(count)) throw Error('Unsupported directory size');
      const dir = join(app.dir,'many');
      await mkdir(dir);
      for (let i = 0; i < count; i += 10) {
        await Promise.all(Array.from({ length: 10 }, (_, n) => writeFile(join(dir, `sample-${i+n}.txt`), `ROW ${i+n}!`)));
      }
      const start = performance.now();
      await folder('many/');
      const last = `sample-${count-1}.txt`;
      await expect('first window exposes logical total without mounting everything', `row('sample-0.txt')?.ariaSetSize==='${count}' && !row('${last}') && all('[data-testid=explorer-item]').length<100`, 15000);
      metrics[`directory.${count}.firstWindow`] = Math.round(performance.now()-start);
      await item('sample-0.txt'); await key('End');
      await expect('End loads the actual last window', `row('${last}')?.dataset.focused==='true' && !row('sample-0.txt')`);
      await double(`row('${last}')`);
      await expect('last row opens its own body', `text(id('log-line-0')).includes('ROW ${count-1}!')`);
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
      await double(`row('Shelf')`);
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
