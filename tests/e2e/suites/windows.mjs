import { setTimeout as sleep } from 'node:timers/promises';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { actions } from '../support/actions.mjs';
import { samples } from './desktop.mjs';

// Two independent page instances share the Rust document engine and a desktop
// WindowRegistry. Native window creation, OS focus and event routing are simulated.
export const windows = ['success', 'build-failure', 'missing-payload', 'accept-rejected'].map(handoffMode => ({
  name: `detach-${handoffMode}`, handoffMode, checks: handoffMode === 'success' ? ['HOME-02:3', 'PERF-01:2', 'EXP-58:1'] : [],
  async run(main, app) {
    await main.open('unicode','matches');
    await main.expect('both tabs open with distinct content', `visible(tab('matches.txt')) && text(id('log-line-1')).includes('中文🙂')`);
    await main.click(`tab('matches.txt')`);
    await main.expect('second body loaded', `text(id('log-line-2')).includes('MATCH again')`);
    await main.click(`tab('unicode.txt')`);
    await main.expect('source tab is active and readable', `text(id('log-line-1')).includes('中文🙂')`);
    const original = await main.read(`tab('unicode.txt').parentElement.dataset.testid`);
    await main.right(`tab('unicode.txt')`); await main.hit('ctx-detach-tab-btn');
    const outcome = handoffMode === 'success' ? 'host:delivered'
      : handoffMode === 'build-failure' ? 'host:build-failure' : 'host:rolled-back';
    const deadline = Date.now()+20000;
    while (!app.handoff.includes(outcome)) {
      if (app.issues.length || Date.now()>deadline) throw Error(`Missing ${outcome}`);
      await sleep(40);
    }
    if (handoffMode === 'success') {
      const child = actions(app.child);
      await child.ready();
      await child.expect('target receives original doc id and renders actual body', `visible(id('${original}')) && !tab('matches.txt') && text(id('log-line-1')).includes('中文🙂')`);
      await main.expect('only the other document remains in the source', `!tab('unicode.txt') && text(id('log-line-2')).includes('MATCH again')`);
      await child.ctrl('f'); await child.wait(`id('text-search-filter-bar')?.contains(active())`); await child.type('alpha');
      await child.expect('search in detached page highlights original text', `text(q('mark',id('log-line-0')))==='alpha'`);
      await main.expect('source focus and search remain independent', `!id('text-search-filter-bar') && text(id('log-line-2')).includes('MATCH again')`);
      if (app.calls.get('doc_open') !== 2 || app.calls.has('doc_close')) throw Error('Unexpected document reopen/close');
      await child.key('Escape');
      for (const [ui, name] of [[child,'unicode.txt'], [main,'matches.txt']]) {
        await ui.right(`tab('${name}')`);
        await ui.hit('ctx-file-actions');
        await ui.hit('ctx-toggle-favorite');
        await ui.right(`tab('${name}')`);
        await ui.hit('ctx-file-actions');
        await ui.expect(`${name} marked as a favorite`, `text(id('ctx-toggle-favorite')).includes('Remove from Favorites')`);
        await ui.key('Escape');
        await ui.key('Escape');
      }
      const shared = join(app.dir, 'two-windows');
      await mkdir(shared, { recursive: true });
      await writeFile(join(shared, 'shared.txt'), 'TWO-WINDOWS');
      for (const ui of [main, child]) {
        app.pick('pick_directory_uri', app.fixture('two-windows/'));
        await ui.click(`q('[role=menubar] [role=menuitem]')`); await ui.button('Open Folder');
        await ui.expect('shared folder opens in each page', `visible(row('shared.txt'))`);
      }
      await child.right(`row('shared.txt')`); await child.hit('explorer-context-collect');
      await child.hit('explorer-collection-toggle');
      await child.expect('child reference is visible', `text(id('explorer-collection-entry')).includes('shared.txt')`);
      await main.hit('explorer-collection-toggle');
      await main.expect('source collection stays empty', `visible(id('explorer-collection')) && !id('explorer-collection-entry')`);
      await main.key('Escape');
      await child.key('Escape'); await child.button('Close folder tab');
      await child.expect('child returns to its own document', `!id('explorer-view') && text(id('log-line-1')).includes('中文🙂')`);
      await main.item('shared.txt');
      await main.expect('source snapshot still previews after child folder close', `text(id('explorer-preview')).includes('TWO-WINDOWS')`);
      await main.button('Close folder tab');
      await main.expect('source returns to its own document', `!id('explorer-view') && text(id('log-line-2')).includes('MATCH again')`);
      await child.click(`id('titlebar-pin-window-btn').parentElement.lastElementChild`);
      for (let n = 0; !app.handoff.includes('host:child-closed'); n++) {
        if (n > 120) throw Error('Secondary close did not complete');
        await sleep(40);
      }
      main.steps.push(...child.steps.map(step=>`child: ${step}`));
      await app.finishChildClose();
      await main.ctrl('f'); await main.wait(`id('text-search-filter-bar')?.contains(active())`); await main.type('again');
      await main.expect('remaining document can still search after child teardown', `text(q('mark',id('log-line-2')))==='again'`);
      await main.key('Escape'); await main.restart();
      await main.expect('restart restores the surviving tab only', `!tab('unicode.txt') && text(id('log-line-2')).includes('MATCH again')`);
      await main.ctrl('w');
      await main.expect('favorites from both windows survive restart', `all('[data-testid=home-favorite-row]').length===2 && ['unicode.txt','matches.txt'].every(name=>find('[data-testid=home-favorite-row]',name))`);
    } else {
      if (handoffMode !== 'build-failure') {
        if (!app.handoff.includes('child:window_rollback_handoff')) throw Error('Target did not roll back');
        if (app.handoff.includes('child:window_accept_handoff') !== (handoffMode === 'accept-rejected')) {
          throw Error('Unexpected handoff phase');
        }
        const child = actions(app.child);
        await child.expect('provisional target tab removed', `visible(q('main h1')) && !q('[role=tab]')`);
        main.steps.push(...child.steps.map(step => `child: ${step}`));
      }
      await main.expect('failed handoff keeps source and both tabs', `visible(id('${original}')) && visible(tab('matches.txt')) && text(id('log-line-1')).includes('中文🙂')`);
      await main.ctrl('f'); await main.wait(`id('text-search-filter-bar')?.contains(active())`); await main.type('alpha');
      await main.expect('original session still searches after rollback', `text(q('mark',id('log-line-0')))==='alpha'`);
      if (app.calls.get('doc_open') !== 2 || app.calls.has('doc_close')) throw Error('Unexpected document reopen/close');
    }
  },
}));

windows.push({ name: 'bookmark-two-windows', handoffMode: 'success', checks: ['BM-01+BM-02+BM-04:1'],
  async run(main, app) {
    await main.open('unicode');
    await main.wait(`visible(id('log-line-1'))`);
    await main.right(`tab('unicode.txt')`); await main.hit('ctx-duplicate-split-btn');
    await main.wait(`all('[data-testid=text-virtual-scroller]').length===2`);
    await main.right(`all('[role=tab]').at(-1)`); await main.hit('ctx-detach-tab-btn');
    for (let i=0; !app.handoff.includes('host:delivered'); i++) {
      if (i>400 || app.issues.length) throw Error('Missing bookmark window'); await sleep(50);
    }
    const child = actions(app.child); await child.ready();
    for (const ui of [main,child]) {
      await ui.wait(`visible(id('log-line-1')) && all('[data-testid=text-virtual-scroller]').length===1`);
      await ui.hit('log-tools-menu-btn'); await ui.hit('bookmarks-toggle-btn');
    }
    await child.hit('bookmark-toggle-1');
    await main.expect('a bookmark created in the other page appears without refocusing', `visible(id('bookmark-jump-1'))`);
    await main.hit('bookmark-note-edit-1'); await main.type('two windows'); await main.key('Enter');
    await child.expect('the original id receives the other window note', `text(id('bookmark-note-text-1'))==='two windows'`);
    await main.hit('bookmark-toggle-1');
    await child.expect('the other window observes the tombstone', `!id('bookmark-jump-1')`);
    main.steps.push(...child.steps.map(step=>`child: ${step}`));
  },
});

windows.push({name:'epub-bookmark-two-windows', handoffMode:'success', checks:['BM-02+BM-04:2'],
  async run(main, app) {
    samples(app, 'book');
    await main.open('standard.epub'); await main.wait(`frameText().includes('multi-chapter EPUB fixture')`);
    await main.right(`tab('standard.epub')`); await main.hit('ctx-duplicate-split-btn');
    await main.expect('both panes render chapter one with a single focused chapter status',
      `['split-pane-primary','split-pane-secondary'].every(pane =>
        all('iframe',id(pane)).some(frame => visible(frame) &&
          frame.contentDocument?.body?.innerText.includes('multi-chapter EPUB fixture'))
      ) && all('[data-testid=epub-current-chapter]').length===1`);
    await main.right(`all('[role=tab]').at(-1)`); await main.hit('ctx-detach-tab-btn');
    for (let i=0; !app.handoff.includes('host:delivered'); i++) {
      if (i>400 || app.issues.length) throw Error('EPUB handoff failed'); await sleep(50);
    }
    const child = actions(app.child); await child.ready();
    const entries = `all('li',id('epub-bookmarks-panel'))`;
    for (const ui of [main,child]) {
      await ui.wait(`frameText().includes('multi-chapter EPUB fixture') && all('[data-testid=epub-current-chapter]').length===1`);
      if (!await ui.read(`visible(id('epub-toc-sidebar'))`)) await ui.hit('epub-toc-toggle-btn');
      await ui.hit('epub-sidebar-tab-bookmarks');
    }
    await child.hit('epub-sidebar-tab-toc'); await child.click(`find('nav button','Chapter 2: Performance')`);
    await child.wait(`frameText().includes('Paragraph 23: Pagination')`); await child.hit('epub-sidebar-tab-bookmarks');
    await child.hit('epub-add-bookmark-btn');
    await main.expect('other window observes addition without moving the first chapter',
      `${entries}.length===1 && text(${entries}[0]).includes('Performance') && frameText().includes('multi-chapter EPUB fixture')`);
    await main.click(`q('button:last-child',${entries}[0])`);
    await child.expect('remote deletion preserves the second reading position',
      `${entries}.length===0 && frameText().includes('Paragraph 23: Pagination')`);
    main.steps.push(...child.steps.map(step=>`child: ${step}`));
  },
});
