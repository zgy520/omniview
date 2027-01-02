import { mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { noteRuns, noteText } from '../noteText.mjs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

async function lockSquareImage(ui) {
  // Wait for the square fixture to replace the wider placeholder. Its old
  // center can hit the text block below it after the first paint.
  await ui.expect('image painted and fitted to its square aspect ratio', `(() => {
    const block = id('canvas-block-image');
    return painted(block?.querySelector('img')) && block.offsetWidth === block.offsetHeight;
  })()`, 6000);
  await ui.right(`id('canvas-block-image')`);
  await ui.expect('image context menu open',
    `visible(id('ctx-viewer-canvas-block-lock')) && !id('ctx-viewer-canvas-block-export')`, 3000);
  await ui.click(`find('[role="menuitem"]', 'Lock position')`);
  await ui.expect('image lock badge visible', `!!q('[data-testid="canvas-block-image"] [data-testid="canvas-block-lock-badge"]')`, 3000);
}

// Shared WCAG 2.x relative luminance & contrast helper run inside the browser page.
const CONTRAST_CHECK_FN = `
  const parseRgb = (str) => {
    const m = /rgba?\\(([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:[,/\\s]+([\\d.]+))?\\)/.exec(str || '');
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
  };
  const relLum = ([r, g, b]) => {
    const toLin = (c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
  };
  const contrastRatio = (el) => {
    const cs = getComputedStyle(el);
    const fg = parseRgb(cs.color);
    let bg = null;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const parsed = parseRgb(getComputedStyle(cur).backgroundColor);
      if (parsed && parsed[3] >= 0.9) { bg = parsed; break; }
      cur = cur.parentElement;
    }
    if (!fg || !bg) return 21;
    const l1 = relLum(fg), l2 = relLum(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
`;

async function enableDarkTheme(ui, app) {
  await app.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: 'light' }],
  });
  await ui.ctrl(',');
  await ui.click(`id('settings-theme-dark')`);
  await ui.key('Escape');
  await ui.expect('dark theme enabled', `document.documentElement.dataset.theme==='dark'`);
}

async function assertContrast(ui, label, selectorExpr, minRatio = 4.5) {
  const ratio = await ui.read(`(() => { ${CONTRAST_CHECK_FN} const el = ${selectorExpr}; return el ? Math.round(contrastRatio(el) * 100) / 100 : -1; })()`);
  if (ratio < minRatio) {
    throw Error(`${label}: WCAG contrast ${ratio} < ${minRatio}`);
  }
  ui.steps.push(`${label} contrast ${ratio}:1 >= ${minRatio}:1`);
}

async function dragBy(app, fromX, fromY, toX, toY, stepsCount = 8) {
  await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: fromX, y: fromY });
  await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: fromX, y: fromY, button: 'left', clickCount: 1 });
  for (let i = 1; i <= stepsCount; i += 1) {
    const x = fromX + ((toX - fromX) * i) / stepsCount;
    const y = fromY + ((toY - fromY) * i) / stepsCount;
    await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left' });
  }
  await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: toX, y: toY, button: 'left', clickCount: 1 });
}

const saveStatus = "text(id('canvas-save-status'))";

async function editFixture(ui, app, name, text) {
  const uri = new URL(app.fixture(name));
  await writeFile(uri, text, { flag: 'wx' });
  await ui.open(name);
  await ui.wait("visible(id('log-line-0'))");
  await ui.ctrl('e');
  await ui.wait("visible(q('.cm-content')) && active() === q('.cm-content')");
  return uri;
}

export const phase2 = [
  {
    name: 'phase2-close-many-tabs',
    checks: ['P2-76:1'],
    async run(ui, app) {
      const names = Array.from({ length: 130 }, (_, i) => `many-${i}.ts`);
      await Promise.all(names.map((name, i) => writeFile(new URL(app.fixture(name)), `const a = ${i};\n`, { flag: 'wx' })));
      await ui.open(...names);
      await ui.wait("all('[role=tab]').length === 130", 'all tabs', 20000);
      await sleep(800);
      await ui.right("all('[role=tab]').findLast(visible)");
      await ui.hit('ctx-close-all');
      await ui.expect('one command closes every tab', "!q('[role=tab]')", 15000);
    },
  },
  {
    name: 'phase2-editor-outside-change',
    checks: ['P2-75:2'],
    async run(ui, app) {
      const file = await editFixture(ui, app, 'outside.txt', 'version 1');
      const back = () => ui.read("(window.dispatchEvent(new Event('focus')), true)");
      const notice = "id('editor-disk-notice')";
      const content = "q('.cm-content').textContent";
      await ui.key('End', 2);
      await ui.type('!');
      await ui.ctrl('s');
      await ui.wait("!id('titlebar-dirty-dot')");
      await back();
      await sleep(500);
      if (await ui.read(`visible(${notice})`)) throw Error('Our own save was reported as an outside change');

      await writeFile(file, 'version 2 from outside');
      await back();
      await ui.expect('an outside change is announced on return', `visible(${notice}) && ${notice}.dataset.changeKind === 'modified'`);
      await ui.hit('editor-disk-compare');
      await ui.expect('both versions can be compared', "text(id('editor-conflict-modal')).includes('version 2 from outside')");
      await ui.key('Escape');
      await ui.hit('editor-disk-ignore');
      await back();
      await sleep(500);
      if (await ui.read(`visible(${notice})`)) throw Error('An ignored change came back');

      await writeFile(file, 'version 3 from outside, longer');
      await back();
      await ui.wait(`visible(${notice})`);
      await ui.hit('editor-disk-reload');
      await ui.expect('reloading takes the outside version',
        `${content} === 'version 3 from outside, longer' && !visible(${notice}) && !id('titlebar-dirty-dot')`);

      await ui.key('End', 2);
      await ui.type(' mine');
      await rm(file);
      await back();
      await ui.expect('a file that is gone is announced and the text stays',
        `${notice}?.dataset.changeKind === 'missing' && ${content}.endsWith(' mine')`);
    },
  },
  {
    name: 'phase2-editor-handling',
    checks: ['P2-75:1', 'P2-75:3', 'P2-75:4', 'P2-75:5'],
    async run(ui, app) {
      await editFixture(ui, app, 'handling.ts', 'function f() ');
      const size = "parseFloat(getComputedStyle(q('.cm-editor')).fontSize)";
      const wheel = async (deltaY) => {
        const at = await ui.point("q('.cm-content')");
        await app.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...at, deltaX: 0, deltaY, modifiers: 2 });
      };
      await wheel(-120);
      await ui.expect('Ctrl+wheel enlarges the text', `${size} === 14`);
      await wheel(120);
      await ui.wait(`${size} === 13`);
      await ui.ctrl(',');
      await ui.click(`id('settings-category-editor_canvas')`);
      await ui.click(`id('settings-editor-fontsize-input')`);
      await ui.ctrl('a');
      await ui.type('16');
      await ui.key('Tab');
      await ui.key('Escape');
      await ui.wait(`${size} === 16`);
      await wheel(-120);
      await ui.wait(`${size} === 17`);
      await ui.click("q('.cm-content')");
      await ui.ctrl('0');
      await ui.expect('Ctrl+0 returns to the size from the settings', `${size} === 16`);

      await ui.wait("id('lightweight-text-editor').dataset.langLoaded === 'typescript'");
      const lines = "all('.cm-line').map(e => e.textContent).join('\\n')";
      await ui.key('End', 2);
      // One character at a time, as the browser reports typing.
      await ui.type('{');
      await ui.key('Enter');
      for (const ch of 'g("a")') await ui.type(ch);
      await ui.expect('pairs are closed, indented and typed over', `${lines} === 'function f() {\\n  g("a")\\n}'`);
      await ui.key('Enter');
      await ui.type('}');
      await ui.expect('a closing brace goes back one level', `${lines} === 'function f() {\\n  g("a")\\n}\\n}'`);

      const broken = new URL(app.fixture('broken.json'));
      await writeFile(broken, '{\n  "名称": oops\n}\n', { flag: 'wx' });
      await ui.open('broken.json');
      await ui.wait("text(document.body).includes('oops')");
      await ui.ctrl('e');
      await ui.expect('the invalid word is marked where it stands', "q('.ov-cm-diag-error')?.textContent === 'oops' && !!q('.ov-cm-diag-error').title");

      await writeFile(new URL(app.fixture('keys.md')), 'a **bold** b\n', { flag: 'wx' });
      await ui.open('keys.md');
      await ui.wait("text(document.body).includes('bold')");
      await ui.ctrl('e');
      await ui.wait("text(q('.cm-line')) === 'a bold b'");
      await ui.key('Home', 2);
      const caret = "Math.round(q('.cm-cursor-primary').getBoundingClientRect().left * 10)";
      let last = await ui.read(caret);
      for (let i = 0; i < 8; i++) {
        await ui.key('ArrowRight');
        await ui.wait(`${caret} > ${last}`, `visible caret movement at step ${i + 1}`, 1000);
        last = await ui.read(caret);
      }
      ui.steps.push('every arrow key moved the caret');
      for (let i = 0; i < 3; i++) await ui.key('ArrowLeft');
      await ui.key('Delete');
      await ui.expect('Delete takes the visible letter', "text(q('.cm-line')) === 'a bol b'");
    },
  },
  {
    name: 'phase2-editor-long-markdown',
    checks: ['P2-75:6'],
    async run(ui, app) {
      let body = '';
      for (let i = 0; body.length < 300 * 1024; i++) body += `## Part ${i}\n\nSome **bold** text.\n\n`;
      const file = new URL(app.fixture('long.md'));
      await writeFile(file, body + '- item', { flag: 'wx' });
      await ui.open('long.md');
      await ui.wait("text(document.body).includes('Part 0')", 'long text', 10000);
      await ui.ctrl('e');
      await ui.expect('a long Markdown file is edited without the grammar but with the formatted view',
        "id('editor-language-badge')?.dataset.highlight === 'off' && id('editor-language-badge').value === 'markdown' && !!q('.ov-cm-fmt-h2') && !!id('editor-format-bar')", 10000);
      await ui.key('End', 2);
      await ui.key('Enter');
      await ui.type('next');
      await ui.ctrl('s');
      await ui.wait("!id('titlebar-dirty-dot')");
      if (await readFile(file, 'utf8') !== body + '- item\n- next') throw Error('Lists no longer go on in a long file');
      await ui.ctrl('a');
      await ui.type('# short');
      await ui.expect('highlighting returns with a short text', "!id('editor-language-badge').dataset.highlight");
    },
  },
  {
    name: 'phase2-editor-large-find',
    checks: ['P2-74:1', 'P2-74:2'],
    async run(ui, app) {
      const line = (i) => `  {"id": ${i}, "name": "user ${i}"},\n`;
      let body = '';
      for (let i = 0; body.length < 6 * 1024 * 1024; i++) body += line(i);
      body += 'needle one\nneedle two\n';
      const file = new URL(app.fixture('large-find.txt'));
      await writeFile(file, body, { flag: 'wx' });
      await ui.open('large-find.txt');
      await ui.wait("text(document.body).includes('user 0')", 'large text', 10000);
      await ui.ctrl('e');
      await ui.wait("visible(q('.cm-content')) && active() === q('.cm-content')", 'editor', 15000);
      await ui.ctrl('f');
      await ui.hit('editor-search-input');
      // A generous bound: scanning the whole text for every letter took seconds.
      const started = performance.now();
      for (const letter of 'needle') await ui.type(letter);
      await ui.expect('the only matches, at the far end, are found and counted',
        "text(id('editor-search-count')) === '1 / 2' && text(q('.cm-searchMatch-selected')) === 'needle'", 8000);
      ui.metrics.largeFind = performance.now() - started;
      if (ui.metrics.largeFind > 4000) throw Error('Finding in a large text holds up typing');
      await ui.key('Enter');
      await ui.expect('Enter goes on to the next match', "text(id('editor-search-count')) === '2 / 2'");
      await ui.key('Enter', 8);
      await ui.expect('Shift+Enter goes back', "text(id('editor-search-count')) === '1 / 2'");
      await ui.hit('editor-replace-input');
      await ui.type('thread');
      await ui.hit('editor-replace-btn');
      await ui.expect('replacing moves on to the next match',
        "text(id('editor-search-count')) === '1 / 1' && text(q('.cm-content')).includes('thread one')", 8000);
      await ui.hit('editor-save-btn');
      await ui.wait("!id('titlebar-dirty-dot')", 'saved', 10000);
      if (await readFile(file, 'utf8') !== body.replace('needle one', 'thread one')) throw Error('Unexpected text after replacing once');
    },
  },
  {
    name: 'phase2-editor-moved-tables',
    checks: ['P2-74:3'],
    async run(ui, app) {
      const table = (name) => `| ${name} | n |\n| :--- | ---: |\n| ${name}1 | 1 |`;
      const source = `start\n\n${table('a')}\n\nmiddle\n\n${table('b')}\n`;
      const file = new URL(app.fixture('moved.md'));
      await writeFile(file, source, { flag: 'wx' });
      await ui.open('moved.md');
      await ui.wait("text(document.body).includes('middle')");
      await ui.ctrl('e');
      await ui.wait("all('[data-testid=\"editor-live-table\"]').length === 2");
      await ui.key('Home', 2);
      await ui.type('new');
      await ui.key('Enter');
      const cell = (n) => `id('editor-live-table-cell-0-0', all('[data-testid="editor-live-table"]')[${n}])`;
      await ui.click(cell(1));
      await ui.key('End');
      await ui.type('!');
      await ui.click("find('.cm-line', 'middle')");
      await ui.key('Home');
      await ui.type('```');
      await ui.key('Enter');
      await ui.expect('an opened fence shows everything below it as written',
        "all('[data-testid=\"editor-live-table\"]').length === 1 && text(q('.cm-content')).includes('| b1! | 1 |')");
      await ui.ctrl('z');
      await ui.ctrl('z');
      await ui.expect('undoing the fence brings the table back', "all('[data-testid=\"editor-live-table\"]').length === 2");
      await ui.hit('editor-save-btn');
      await ui.wait("!id('titlebar-dirty-dot')");
      const saved = await readFile(file, 'utf8');
      if (saved !== 'new\n' + source.replace('| b1 |', '| b1! |')) throw Error('An edit reached the wrong place');
    },
  },
  {
    name: 'phase2-editor-keeps-position',
    checks: ['P2-73:3', 'P2-73:4'],
    async run(ui, app) {
      const body = Array.from({ length: 800 }, (_, i) => `const v${i + 1} = ${i + 1};`).join('\n');
      const file = new URL(app.fixture('position.ts'));
      await writeFile(file, body, { flag: 'wx' });
      await writeFile(new URL(app.fixture('beside.ts')), 'beside', { flag: 'wx' });
      await ui.ctrl(',');
      await ui.click(`id('settings-category-editor_canvas')`);
      await ui.click(`id('settings-editor-trim-ws-toggle')`);
      await ui.key('Escape');

      await ui.open('position.ts');
      await ui.wait("visible(id('log-line-0'))");
      const { x, y } = await ui.point("id('log-line-3')");
      for (let i = 0; i < 4; i++) {
        await app.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: 900 });
        await sleep(120);
      }
      await sleep(500);
      // First line whose top is inside the scrolled area, in the reader and in the editor.
      const firstIn = (rows, area) => `(() => {
        const top = ${area}.getBoundingClientRect().top - 2;
        const row = all('${rows}').find(e => e.getBoundingClientRect().top >= top);
        return Number(/const v(\\d+) /.exec(row?.textContent)?.[1]);
      })()`;
      const reading = await ui.read(firstIn('[data-testid^="log-line-"]', "q('[data-testid^=\"log-line-\"]').parentElement.parentElement"));
      await ui.ctrl('e');
      await ui.wait("visible(q('.cm-content')) && active() === q('.cm-content')");
      const top = firstIn('.cm-line', "q('.cm-scroller')");
      await ui.expect('the editor opens at the line that was being read',
        `${reading} > 50 && Math.abs(${top} - ${reading}) <= 2`);

      await ui.click(`all('.cm-line')[Math.floor(all('.cm-line').length / 2)]`);
      await ui.key('End');
      await ui.type('  ');
      const scrolled = () => ui.read("Math.round(q('.cm-scroller').scrollTop)");
      const cursor = "text(id('editor-cursor-info')).split(',')[0]";
      const before = [await scrolled(), await ui.read(cursor)];
      await ui.ctrl('s');
      await ui.wait("!id('titlebar-dirty-dot')");
      await ui.expect('saving with trimming keeps line and scroll position',
        `${cursor} === ${JSON.stringify(before[1])} && Math.abs(q('.cm-scroller').scrollTop - ${before[0]}) <= 2`);
      if (await readFile(file, 'utf8') !== body) throw Error('Trimming changed more than the trailing spaces');

      await ui.open('beside.ts');
      await ui.wait("visible(tab('beside.ts')) && !id('lightweight-text-editor')");
      await ui.click("tab('position.ts')");
      await ui.wait("visible(q('.cm-content'))");
      await ui.expect('returning to the tab restores the scroll position',
        `Math.abs(q('.cm-scroller').scrollTop - ${before[0]}) <= 2`);
    },
  },
  {
    name: 'phase2-editor-content-safety',
    checks: ['P2-73:1', 'P2-73:2', 'P2-73:5'],
    async run(ui, app) {
      const script = '#!/bin/sh\n# Install\necho `date` *.tmp\n';
      await editFixture(ui, app, 'setup.sh', script);
      await ui.expect('a script is shown exactly as written, in a fixed-width font',
        `all('.cm-line').map(e => e.textContent).join('\\n') === ${JSON.stringify(script)}
          && getComputedStyle(q('.cm-content')).fontFamily.includes('monospace') && !id('editor-format-bar')`);

      const table = new URL(app.fixture('table.md'));
      await writeFile(table, 'intro\n\n| Name | Qty |\n| :--- | ---: |\n| a | 1 |\n| b | 2 | note |\n', { flag: 'wx' });
      await ui.open('table.md');
      await ui.wait("text(document.body).includes('intro')");
      await ui.ctrl('e');
      await ui.hit('editor-live-table-cell-0-0');
      await ui.key('End');
      for (const letter of 'pple') await ui.type(letter);
      await ui.ctrl('a');
      await ui.hit('editor-fmt-bold-btn');
      await ui.expect('formatting reaches the cell in use', "active().value === '**apple**'");
      await ui.ctrl('z');
      await ui.ctrl('z');
      await ui.expect('bold and the typed word are one undo each', "active().value === 'a'");
      await ui.ctrl('y');
      await ui.ctrl('s');
      await ui.wait("!id('titlebar-dirty-dot')");
      if (await readFile(table, 'utf8') !== 'intro\n\n| Name | Qty |\n| :--- | ---: |\n| apple | 1 |\n| b | 2 | note |\n') {
        throw Error('Editing one cell changed the rest of the table');
      }

      await ui.ctrl(',');
      await ui.click(`id('settings-category-editor_canvas')`);
      await ui.click(`id('settings-editor-autosave-toggle')`);
      await ui.key('Escape');
      const auto = new URL(app.fixture('leaving.ts'));
      await writeFile(auto, 'start', { flag: 'wx' });
      await ui.open('leaving.ts');
      await ui.wait("text(document.body).includes('start')");
      await ui.ctrl('e');
      await ui.wait("active() === q('.cm-content') && q('.cm-content').textContent === 'start'");
      await ui.key('End', 2);
      await ui.type(' edited');
      await ui.click("tab('table.md')");
      for (let i = 0; await readFile(auto, 'utf8') !== 'start edited'; i++) {
        if (i > 60) throw Error('The pending automatic save was dropped with the tab');
        await sleep(50);
      }
      await ui.click("tab('leaving.ts')");
      await ui.expect('the reopened tab is saved and can still undo',
        "q('.cm-content')?.textContent === 'start edited' && !id('titlebar-dirty-dot') && !id('editor-undo-btn').disabled");
    },
  },
  {
    name: 'phase2-editor-selection-replace',
    checks: ['P2-70:1'],
    async run(ui, app) {
      const file = await editFixture(ui, app, 'selection.txt', 'x x\nx y');
      await ui.key('Home', 2);
      await ui.key('End', 8);
      await ui.ctrl('h');
      await ui.hit('editor-search-scope-btn');
      const lines = "all('.cm-line').map(e => e.textContent).join('\\n')";
      for (const [from, to, first] of [['x', 'yyy', 'yyy yyy'], ['y', 'z', 'zzz zzz']]) {
        for (const [field, value] of [['search', from], ['replace', to]]) {
          await ui.hit(`editor-${field}-input`);
          await ui.ctrl('a');
          await ui.type(value);
        }
        await ui.hit('editor-replace-all-btn');
        await ui.expect('selection tracks changed length without consuming the next line',
          `${lines} === '${first}\\nx y'`);
      }
      await ui.hit('editor-search-close-btn');
      await ui.hit('editor-undo-btn');
      await ui.wait(`${lines} === 'yyy yyy\\nx y'`);
      await ui.hit('editor-redo-btn');
      await ui.hit('editor-save-btn');
      await ui.wait("!id('titlebar-dirty-dot')");
      if (await readFile(file, 'utf8') !== 'zzz zzz\nx y') throw Error('Unexpected scoped replacement on disk');
    },
  },
  {
    name: 'phase2-editor-json-fidelity',
    checks: ['P2-05:2', 'P2-70:2'],
    async run(ui, app) {
      const raw = '{"z":1,"z":2,"n":12345678901234567890123456789,"a":1.234567890123456789,"s":"a  b"}';
      const file = new URL(app.fixture('precision.json'));
      await writeFile(file, raw + '\n', { flag: 'wx' });
      await ui.open('precision.json');
      await ui.wait("text(document.body).includes('1234567890')");
      await ui.ctrl('e');
      await ui.hit('editor-json-format-btn');
      const lines = "all('.cm-line').map(e => e.textContent)";
      await ui.expect('duplicate keys occupy separate lines', `${lines}.filter(s => s.includes('"z"')).length === 2`);
      await ui.hit('editor-undo-btn');
      await ui.expect('one undo restores the input', `${lines}.join('\\n') === ${JSON.stringify(raw + '\n')}`);
      await ui.hit('editor-redo-btn');
      await ui.wait(`${lines}.length >= 7`);
      await ui.hit('editor-more-menu-btn');
      await ui.hit('editor-json-minify-btn');
      await ui.wait(`${lines}.join('\\n') === ${JSON.stringify(raw)}`);
      await ui.hit('editor-save-btn');
      await ui.wait("!id('titlebar-dirty-dot')");
      if (await readFile(file, 'utf8') !== raw) throw Error('JSON tokens changed on disk');
    },
  },
  {
    name: 'phase2-editor-conflict-copy',
    checks: ['P2-04:3', 'P2-70:3'],
    async run(ui, app) {
      const file = await editFixture(ui, app, 'original.txt', 'original');
      await ui.ctrl('a');
      await ui.type('my draft');
      await writeFile(file, 'external');
      await ui.ctrl('s');
      await ui.expect('same-length external edit is shown', "text(id('editor-conflict-modal')).includes('external')");
      const copy = app.fixture('new-copy.txt');
      app.pick('editor_pick_save_uri', copy);
      await ui.hit('editor-conflict-save-as');
      await ui.wait("visible(tab('new-copy.txt')) && !id('titlebar-dirty-dot')");
      if (await readFile(new URL(copy), 'utf8') !== 'my draft') throw Error('Draft did not reach the copy');
      await ui.click("q('.cm-line')");
      await ui.key('End', 2);
      await ui.type('!');
      await ui.ctrl('s');
      await ui.wait("!id('titlebar-dirty-dot')");
      if (await readFile(file, 'utf8') !== 'external' || await readFile(new URL(copy), 'utf8') !== 'my draft!') {
        throw Error('Save after resolving the conflict did not isolate the two files');
      }
    },
  },
  {
    name: 'phase2-editor-overwrite-target',
    checks: ['P2-70:4'],
    async run(ui, app) {
      const source = await editFixture(ui, app, 'source.txt', 'original');
      const name = '副本 #1.txt';
      const target = new URL(app.fixture(encodeURIComponent(name)));
      await writeFile(target, 'disk v1', { flag: 'wx' });
      const saveAs = async () => {
        app.pick('editor_pick_save_uri', target.href);
        await ui.hit('editor-more-menu-btn');
        await ui.hit('editor-save-as-btn');
      };
      const dialog = "text(id('editor-conflict-modal'))";
      const checkConflict = async version => {
        await ui.expect('overwrite names the destination and shows its current version',
          `${dialog}.includes(${JSON.stringify(name)}) && ${dialog}.includes('${version}')`);
        if (await readFile(target, 'utf8') !== version) throw Error('Destination overwritten before confirmation');
      };
      await ui.ctrl('a');
      await ui.type('edited');
      await saveAs();
      await checkConflict('disk v1');
      await ui.hit('editor-conflict-cancel');
      await ui.expect('cancel keeps the original draft', "visible(tab('source.txt')) && q('.cm-content').textContent === 'edited'");
      await ui.ctrl('n');
      await ui.wait("active() === q('.cm-content') && !q('.cm-content').textContent");
      await ui.type('from draft');
      await saveAs();
      await checkConflict('disk v1');
      await writeFile(target, 'disk v2');
      await ui.hit('editor-conflict-force-overwrite');
      await checkConflict('disk v2');
      await ui.hit('editor-conflict-force-overwrite');
      await ui.wait(`visible(tab(${JSON.stringify(name)})) && !id('editor-conflict-modal')`);
      if (await readFile(source, 'utf8') !== 'original' || await readFile(target, 'utf8') !== 'from draft') {
        throw Error('Unexpected file contents after overwrite');
      }
    },
  },
  {
    name: 'phase2-editor-hash-filenames',
    checks: ['P2-70:5'],
    async run(ui, app) {
      for (const [name, language] of [
        ['plan #1.md', 'markdown'], ['bad#1.json', 'json'], ['foo#1.ts', 'typescript'], ['foo.md#1.txt', 'plain'],
      ]) {
        const encoded = encodeURIComponent(name);
        await writeFile(new URL(app.fixture(encoded)), '{"missingValue":}', { flag: 'wx' });
        await ui.open(encoded);
        await ui.wait(`visible(tab(${JSON.stringify(name)})) && text(document.body).includes('missingValue')`);
        await ui.ctrl('e');
        await ui.expect(`language for ${name}`, `id('editor-language-badge')?.value === '${language}'`);
        await ui.expect('Markdown tools follow the final extension',
          `!!visible(id('editor-md-preview-toggle')) === ${language === 'markdown'}`);
        if (language === 'json') await ui.hit('editor-diagnostics-pill');
        await ui.ctrl('w');
        await ui.wait("!id('lightweight-text-editor')");
      }
    },
  },
  {
    name: 'phase2-editor-reload-encoding',
    checks: ['P2-13:7', 'P2-49:2'],
    async run(ui, app) {
      const uri = await editFixture(ui, app, 'encoding-change.txt', '\uFEFFold\r\ntext');
      for (const [encoding, format, expected, eol] of [
        ['utf8', 'utf8', '第一版\nplain', 'lf'],
        ['utf16le', 'utf16_le', '\uFEFF第二版\r\nwide', 'crlf'],
        ['utf8', 'utf8_bom', '\uFEFF第三版\r\nmarked', 'crlf'],
      ]) {
        await ui.click("q('.cm-line')");
        await ui.type('local');
        const bytes = Buffer.from(expected, encoding);
        await writeFile(uri, bytes);
        await ui.ctrl('s');
        await ui.expect('conflict preserves the replacement', "visible(id('editor-conflict-modal'))");
        if (!(await readFile(uri)).equals(bytes)) throw Error('Replacement changed before reload');
        await ui.hit('editor-conflict-reload-disk');
        await ui.expect(`reload detects ${format} / ${eol}`,
          `!id('editor-conflict-modal') && !id('titlebar-dirty-dot') &&
           id('editor-encoding-select')?.value === '${format}' && id('editor-eol-select')?.value === '${eol}'`);
        await ui.click("q('.cm-line')");
        await ui.key('End', 2);
        await ui.type('🙂');
        await ui.ctrl('s');
        await ui.expect('next save uses the new baseline', "!id('titlebar-dirty-dot') && !id('editor-conflict-modal')");
        if (!(await readFile(uri)).equals(Buffer.from(expected + '🙂', encoding))) {
          throw Error(`Incorrect bytes after reloading ${format}`);
        }
      }
    },
  },
  {
    name: 'phase2-editor-byte-counts',
    checks: ['P2-37:11'],
    async run(ui, app) {
      const original = '\uFEFFOne\r\n二\r\n';
      const uri = await editFixture(ui, app, 'sizes.txt', original);
      const status = "text(id('app-statusbar'))";
      const bytes = n => `${status}.includes('· ${n} B')`;
      await ui.expect('the initial size includes the BOM and Windows line endings', bytes(Buffer.byteLength(original)));
      const body = 'A中\nB🌱';
      await ui.ctrl('a');
      await ui.type(body);
      await ui.expect('the unsaved size describes the normalized buffer',
        `${bytes(Buffer.byteLength(body))} && id('editor-cursor-info').title.includes('UTF-8')`);
      const onDisk = body.replace('\n', '\r\n');
      for (const enc of ['utf8_bom', 'utf16_le', 'utf16_be', 'gb18030', 'utf8']) {
        if (enc !== 'utf8_bom') {
          await ui.read(`(() => {
            const field = id('editor-encoding-select');
            field.value = '${enc}';
            field.dispatchEvent(new Event('change', { bubbles: true }));
          })()`);
          await ui.expect('changing encoding marks the tab unsaved',
            "!!id('titlebar-dirty-dot') && text(id('app-statusbar')).includes('Unsaved')");
        }
        await ui.ctrl('s');
        await ui.wait(`${status}.includes('Saved') && !id('titlebar-dirty-dot')`);
        const raw = await readFile(uri);
        const bom = { utf8_bom: 'efbbbf', utf16_le: 'fffe', utf16_be: 'feff' }[enc];
        if (bom && !raw.toString('hex').startsWith(bom)) throw Error('Missing BOM for ' + enc);
        const label = { utf16_le: 'utf-16le', utf16_be: 'utf-16be', gb18030: 'gb18030' }[enc] ?? 'utf-8';
        if (new TextDecoder(label, { fatal: true }).decode(raw) !== onDisk) throw Error('Changed text for ' + enc);
        await ui.expect(enc + ' saved size equals actual bytes on disk', bytes(raw.length));
      }
      await ui.read(`(() => {
        const field = id('editor-eol-select');
        field.value = 'lf';
        field.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await ui.expect('changing only line endings marks the tab unsaved',
        "!!id('titlebar-dirty-dot') && text(id('app-statusbar')).includes('Unsaved')");
      await ui.ctrl('s');
      await ui.expect('the saved size accounts for conversion to LF',
        `!id('titlebar-dirty-dot') && ${status}.includes('Saved') && ${bytes(Buffer.byteLength(body))}`);
      if (await readFile(uri, 'utf8') !== body) throw Error('Saved line ending mismatch');
    },
  },
  {
    name: 'phase2-editor-clipboard',
    checks: ['P2-37:1'],
    async run(ui, app) {
      const original = '选区 must survive';
      const uri = await editFixture(ui, app, 'cut.txt', original);
      await ui.read(`(() => {
        const cb = navigator.clipboard;
        window.qaWrite = cb.writeText;
        cb.writeText = async () => { throw new DOMException('Denied', 'NotAllowedError'); };
      })()`);
      await ui.ctrl('a');
      await ui.right("q('.cm-line')");
      await ui.hit('editor-ctx-cut');
      await ui.expect('denied cut leaves original intact and reports the failure',
        `visible(id('editor-save-error')) && q('.cm-content').textContent === ${JSON.stringify(original)} && text(id('app-statusbar')).includes('Saved')`);
      await ui.read('navigator.clipboard.writeText = window.qaWrite');
      await ui.click("q('.cm-line')");
      await ui.ctrl('a');
      await ui.right("q('.cm-line')");
      await ui.hit('editor-ctx-cut');
      await ui.expect('successful cut copies the actual selection before removal',
        `window.qaCopies.at(-1)?.text === ${JSON.stringify(original)} && q('.cm-content').textContent === ''`);
      await ui.ctrl('z');
      await ui.expect('one undo restores the cut', `q('.cm-content').textContent === ${JSON.stringify(original)}`);
      await ui.read(`navigator.clipboard.readText = async () => '第一行\\r\\n🌱\\r\\n末行'`);
      await ui.ctrl('a');
      await ui.right("q('.cm-line')");
      await ui.hit('editor-ctx-paste');
      await ui.wait("all('.cm-line').length === 3");
      await ui.type('!');
      await ui.expect('CRLF paste places the caret after the last character', "all('.cm-line').at(-1).textContent === '末行!'");
      await ui.ctrl('s');
      await ui.wait("text(id('app-statusbar')).includes('Saved')");
      if ((await readFile(uri, 'utf8')).replaceAll('\r\n', '\n') !== '第一行\n🌱\n末行!') throw Error('Missing pasted lines on disk');
      await ui.read(`navigator.clipboard.readText = () => new Promise(resolve => { window.finishRead = resolve; })`);
      await ui.right("q('.cm-line')");
      await ui.hit('editor-ctx-paste');
      await ui.wait('!!window.finishRead');
      await ui.ctrl('a');
      await ui.type('newer draft');
      await ui.read("window.finishRead('late')");
      await ui.expect('late paste cannot modify newer input',
        "visible(id('editor-save-error')) && q('.cm-content').textContent === 'newer draft'");
    },
  },
  {
    name: 'phase2-editor-selection-visible',
    checks: ['P2-47:1', 'P2-47:2', 'P2-47:3'],
    async run(ui, app) {
      const original = 'alpha beta gamma';
      await editFixture(ui, app, 'select.txt', original);
      // The selection is painted below the text, so the caret line's own colour covers it.
      const painted = () => ui.read(`(() => { ${CONTRAST_CHECK_FN}
        const color = (el, prop) => parseRgb(getComputedStyle(el)[prop]);
        const over = (top, base) => top[3] === 0 ? base
          : [0, 1, 2].map(i => top[i] * top[3] + base[i] * (1 - top[3])).concat(1);
        const ratio = (a, b) => { const x = relLum(a), y = relLum(b);
          return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
        const page = color(q('.cm-editor'), 'backgroundColor');
        const mark = q('.cm-selectionBackground'), line = color(q('.cm-activeLine'), 'backgroundColor');
        if (!mark) return null;
        const selected = over(line, over(color(mark, 'backgroundColor'), page));
        return { edge: ratio(selected, over(line, page)), text: ratio(color(q('.cm-content'), 'color'), selected) };
      })()`);
      for (const theme of ['light', 'paper', 'sepia', 'dark']) {
        await ui.ctrl(',');
        await ui.hit(`settings-theme-${theme}`);
        await ui.key('Escape');
        await ui.wait(`document.documentElement.dataset.theme === '${theme}'`);
        await ui.click("q('.cm-line')");
        await ui.ctrl('a');
        for (const state of ['focused', 'menu open']) {
          if (state === 'menu open') await ui.right("q('.cm-line')");
          await ui.wait("!!q('.cm-selectionBackground')", 'selection drawn');
          const seen = await painted();
          if (!seen || seen.edge < 1.2 || seen.text < 4.5) {
            throw Error(`${theme}, ${state}: selection not readable on the caret line: ${JSON.stringify(seen)}`);
          }
        }
        await ui.key('Escape');
        ui.steps.push(`${theme}: selected text stands out and stays readable`);
      }
      // A real drag over the middle word, then copy from the menu opened on that word.
      const word = await ui.read(`(() => { const range = document.createRange();
        const node = document.createTreeWalker(q('.cm-line'), NodeFilter.SHOW_TEXT).nextNode();
        range.setStart(node, 6); range.setEnd(node, 10);
        const r = range.getBoundingClientRect(); return { x1: r.left, x2: r.right, y: r.top + r.height / 2 }; })()`);
      const mouse = (type, x, args) => app.send('Input.dispatchMouseEvent', { type, x, y: word.y, ...args });
      // Pressing on text that is already selected would drag that text instead of selecting.
      await ui.key('End');
      await ui.wait("!q('.cm-selectionBackground')", 'selection cleared');
      await mouse('mousePressed', word.x1 + 1, { button: 'left', buttons: 1, clickCount: 1 });
      for (const x of [(word.x1 + word.x2) / 2, word.x2 - 1]) await mouse('mouseMoved', x, { button: 'left', buttons: 1 });
      await mouse('mouseReleased', word.x2 - 1, { button: 'left', clickCount: 1 });
      const centre = (word.x1 + word.x2) / 2;
      await mouse('mousePressed', centre, { button: 'right', buttons: 2, clickCount: 1 });
      await mouse('mouseReleased', centre, { button: 'right', clickCount: 1 });
      await ui.hit('editor-ctx-copy');
      await ui.wait('window.qaCopies.length > 0', 'copied text');
      const copied = await ui.read('window.qaCopies.at(-1).text');
      if (copied !== 'beta') throw Error(`Dragging over "beta" copied ${JSON.stringify(copied)}`);
      ui.steps.push('dragging over a word copies exactly that word');
      // Toolbar buttons must not take the keyboard away from the text.
      await ui.hit('editor-wrap-toggle-btn');
      await ui.expect('the text keeps the focus after a toolbar click', "active() === q('.cm-content')");
      await ui.ctrl('a');
      await ui.type('replaced');
      await ui.expect('Select All after a toolbar click covers the text only', "q('.cm-content').textContent === 'replaced'");
      await ui.hit('editor-undo-btn');
      await ui.expect('undo from the toolbar restores the text and keeps the focus',
        `q('.cm-content').textContent === ${JSON.stringify(original)} && active() === q('.cm-content')`);
    },
  },
  {
    name: 'phase2-context-menu-dismiss',
    checks: ['P2-47:6'],
    async run(ui, app) {
      const press = async (x, y, button = 'left') => {
        await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: 1 });
        await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: 1 });
      };
      const blank = (expr) => ui.read(`(() => { const r = ${expr}.getBoundingClientRect();
        return { x: r.right - 60, y: r.bottom - 40 }; })()`);
      await editFixture(ui, app, 'menu.txt', 'first line\nsecond line');
      const editorMenu = "id('editor-context-menu')";
      const openMenu = async () => {
        await ui.right("q('.cm-line')");
        await ui.wait(`visible(${editorMenu})`);
      };
      await openMenu();
      const empty = await blank("q('.cm-scroller')");
      await press(empty.x, empty.y);
      await ui.expect('clicking empty editor space closes the menu and returns to the text',
        `!${editorMenu} && active() === q('.cm-content')`);
      await openMenu();
      await ui.click("id('app-statusbar')");
      await ui.expect('clicking the status bar closes the menu', `!${editorMenu}`);
      await openMenu();
      await press(empty.x, empty.y, 'right');
      await ui.expect('a second right click leaves one menu', "all('[data-testid=editor-context-menu]').length === 1");
      await ui.hit('editor-ctx-select-all');
      await ui.expect('menu items still work', `!${editorMenu} && !!q('.cm-selectionBackground')`);
      await ui.ctrl('w');
      await ui.click("id('home-open-notes-btn')");
      await ui.wait(`visible(id('notes-canvas-stage')) && !!q('[data-testid^="notes-page-item-"]')`);
      await ui.right(`q('[data-testid^="notes-page-item-"]')`);
      await ui.wait("visible(id('notes-tree-context-menu-page'))");
      const paper = await blank("id('notes-canvas-stage')");
      await press(paper.x, paper.y);
      await ui.expect('clicking the page closes the menu of the notes list', "!id('notes-tree-context-menu-page')");
    },
  },
  {
    name: 'phase2-editor-autosave-off',
    checks: ['P2-37:2'],
    async run(ui, app) {
      const uri = await editFixture(ui, app, 'autosave.txt', 'disk');
      const toggle = async () => {
        await ui.hit('editor-more-menu-btn');
        await ui.hit('editor-autosave-toggle');
      };
      await toggle();
      await ui.click("q('.cm-line')");
      await ui.ctrl('a');
      await ui.type('draft');
      await ui.wait("text(id('app-statusbar')).includes('Unsaved')");
      await toggle();
      await ui.read('new Promise(done => setTimeout(done, 3000))');
      if (app.calls.get('editor_save') || await readFile(uri, 'utf8') !== 'disk') throw Error('Disabled autosave wrote to disk');
      if (!app.calls.get('editor_write_recovery')) throw Error('Recovery lost when autosave disabled');
      await ui.expect('disabling autosave preserves the dirty buffer', "text(id('app-statusbar')).includes('Unsaved')");
      await toggle();
      await ui.click("q('.cm-line')");
      await ui.key('End');
      await ui.type('-saved');
      await ui.expect('enabled autosave commits the next edit', "text(id('app-statusbar')).includes('Saved')");
      if (await readFile(uri, 'utf8') !== 'draft-saved') throw Error('Autosave missed the new revision');
      await ui.read(`(() => {
        const shell = window.__TAURI_INTERNALS__, invoke = shell.invoke.bind(shell);
        shell.invoke = async (...args) => {
          const result = await invoke(...args);
          if (args[0] === 'editor_save' && !window.releaseWrite) {
            await new Promise(done => { window.releaseWrite = done; });
          }
          return result;
        };
      })()`);
      await ui.type('-one');
      await ui.ctrl('s');
      await ui.wait('!!window.releaseWrite');
      await ui.type('-two');
      await ui.read('new Promise(done => setTimeout(done, 1800))');
      await ui.read('window.releaseWrite()');
      await ui.expect('autosave catches up after a delayed acknowledgement', "text(id('app-statusbar')).includes('Saved')");
      if (await readFile(uri, 'utf8') !== 'draft-saved-one-two') throw Error('Autosave lost an in-flight edit');
    },
  },
  {
    name: 'phase2-editor-large-typing',
    checks: ['P2-37:3'],
    async run(ui, app) {
      const body = ('0123456789'.repeat(50) + '中文🌱\n').repeat(8000);
      await editFixture(ui, app, 'large-typing.txt', body);
      await ui.key('Home', 2);
      const bytes = Buffer.byteLength(body);
      const count = n => `text(id('app-statusbar')).includes('${n.toLocaleString('en-US')} B')`;
      await ui.wait(count(bytes));
      await ui.read(`(() => {
        const encode = TextEncoder.prototype.encode;
        window.qaFullEncodes = 0;
        TextEncoder.prototype.encode = function(text) {
          if (text?.length > 1000000) window.qaFullEncodes++;
          return encode.call(this, text);
        };
      })()`);
      const start = performance.now();
      for (let i = 0; i < 30; i++) await ui.key('ArrowRight');
      ui.metrics.editorMove30 = Math.round(performance.now() - start);
      await ui.type('中🌱');
      await ui.wait(count(bytes + 7));
      await ui.ctrl('z');
      await ui.wait(count(bytes));
      await ui.ctrl('y');
      await ui.wait(count(bytes + 7));
      const scans = await ui.read('window.qaFullEncodes');
      if (scans) throw Error(`Re-encoded the full document ${scans} times for cursor moves and a short edit`);
      ui.steps.push('no whole-document UTF-8 encoding during cursor moves, typing, undo or redo');
    },
  },
  {
    name: 'phase2-canvas-custom-fill',
    checks: ['P2-19a:1', 'P2-19a:2'],
    async run(ui, app) {
      const editor = `id('canvas-block-textarea')`;
      const picker = `id('richtext-bg-custom')`;
      const hex = `id('richtext-bg-hex')`;
      const tint = `${editor}.parentElement.style.backgroundColor`;
      await ui.click(`id('home-open-notes-btn')`);
      await ui.wait(`visible(id('notes-canvas-stage')) && !!q('[data-testid^="notes-page-item-"]')`);
      const page = await ui.read(`q('[data-testid^="notes-page-item-"]').dataset.testid`);
      await ui.click(`id('canvas-add-text-btn')`);
      await ui.wait(`visible(${editor})`);
      await ui.type('Fill this');
      for (let i = 0; i < 4; ++i) await ui.key('ArrowLeft', 8);
      await ui.click(`id('richtext-bg-yellow')`);
      await ui.click(picker);
      await ui.expect('spectrum starts at selected preset', `${hex}.value.toLowerCase() === getComputedStyle(${picker}).getPropertyValue('--ov-hl-0-bg').trim().toLowerCase()`);
      const pad = await ui.point(`id('richtext-color-sv-pad')`);
      const mouse = (type, dx) => app.send('Input.dispatchMouseEvent', {
        type, x: pad.x + dx, y: pad.y, button: 'left', clickCount: 1, buttons: type === 'mouseReleased' ? 0 : 1,
      });
      await mouse('mousePressed', -30);
      const first = await ui.wait(tint);
      await mouse('mouseMoved', 10);
      await ui.expect('preview changes before release, selection preserved',
        `${tint} !== '${first}' && active() === ${editor} && getSelection().toString() === 'this'`);
      await mouse('mouseMoved', 40);
      await mouse('mouseReleased', 40);
      const chosen = await ui.read(tint);
      await ui.expect('drag committed', `${picker}.ariaPressed === 'true' && ${tint} !== ''`);
      await ui.ctrl('z');
      await ui.expect('one undo restores preset', `id('richtext-bg-yellow').ariaPressed === 'true' && !${tint}`);
      await ui.ctrl('y');
      await ui.expect('redo restores custom color', `${tint} === '${chosen}'`);
      await ui.click(hex);
      await ui.ctrl('a');
      await ui.type('#12ABEF');
      await ui.key('Enter');
      await ui.expect('hex input returns focus and selection',
        `active() === ${editor} && getSelection().toString() === 'this' && !${hex} && ${tint} === 'rgba(18, 171, 239, 0.4)'`);
      await ui.click(picker);
      await ui.click(hex);
      await ui.ctrl('a');
      await ui.type('#invalid');
      await ui.key('Escape');
      await ui.expect('invalid input leaves editor and tint intact', `active() === ${editor} && !${hex} && ${tint} === 'rgba(18, 171, 239, 0.4)'`);
      await ui.key('Escape');
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved')`);
      await ui.click(`id('notes-pages-add-btn')`);
      await ui.wait(`!id('canvas-richtext-rendered') && all('[data-testid^="notes-page-item-"]').length === 2`);
      await ui.click(`id('${page}')`);
      await ui.expect('persisted tint and unmodified text', `id('canvas-richtext-rendered')?.style.backgroundColor === 'rgba(18, 171, 239, 0.4)' && text(id('canvas-richtext-rendered')) === 'Fill this'`);
      await ui.click(`id('canvas-block-text')`);
      await ui.click(`id('richtext-bg-default')`);
      await ui.expect('clear returns to default', `!${tint} && ${picker}.ariaPressed === 'false'`);
      await app.send('Emulation.setDeviceMetricsOverride', { width: 760, height: 620, deviceScaleFactor: 1, mobile: false });
      await ui.click(picker);
      await ui.expect('custom fill fits wrapped toolbar in narrow canvas', `(() => {
        const panel = id('richtext-bg-menu'), canvas = id('notes-canvas-stage-root').getBoundingClientRect();
        const bounds = panel.getBoundingClientRect();
        return bounds.left >= canvas.left && bounds.right <= canvas.right && bounds.bottom <= canvas.bottom
          && panel.scrollWidth <= panel.clientWidth && ${hex}.scrollWidth <= ${hex}.clientWidth;
      })()`);
      await ui.click(`id('richtext-color-hue-slider')`);
      await ui.click(`q('button', id('richtext-bg-menu'))`);
      await ui.expect('reset from palette closes it without leaving edit mode', `!${hex} && !${tint} && active() === ${editor}`);
    },
  },
  {
    name: 'phase2-canvas-nested-lists',
    checks: ['P2-21a:1', 'P2-21a:2', 'P2-21a:3'],
    async run(ui, app) {
      const checkMarkers = async expected => {
        const { nodes } = await app.send('Accessibility.getFullAXTree');
        // CDP returns nodes breadth-first; follow childIds to read markers in document order.
        const byId = new Map(nodes.map(n => [n.nodeId, n]));
        const visit = node => node.role?.value === 'ListMarker' ? [node.name.value.trim()]
          : (node.childIds ?? []).flatMap(id => visit(byId.get(id)));
        const markers = visit(nodes[0]).join(' ');
        if (markers !== expected) throw Error(`Expected ${expected}, got ${markers}`);
      };
      await ui.click(`id('home-open-notes-btn')`);
      await ui.wait(`visible(id('notes-canvas-stage')) && !!q('[data-testid^="notes-page-item-"]')`);
      const pageId = await ui.read(`q('[data-testid^="notes-page-item-"]').dataset.testid.replace('notes-page-item-', '')`);
      await ui.click(`id('canvas-add-text-btn')`);
      const editor = `id('canvas-block-textarea')`;
      const preview = `id('canvas-richtext-rendered')`;
      await ui.wait(`visible(${editor})`);
      await ui.type('1. ');
      await ui.type('xx');
      await ui.key('Enter');
      await ui.type('yy');
      await ui.key('ArrowUp');
      await ui.key('End');
      await ui.key('Enter');
      await ui.key('Tab');
      const nested = `${editor}.querySelector('ol ol > li')`;
      await ui.expect('middle item becomes a. without consuming 2.',
        `${editor}.querySelectorAll(':scope > ol > li').length === 2 && getComputedStyle(${nested}).listStyleType === 'lower-alpha'`);
      await ui.type('child');
      await ui.ctrl('z');
      await ui.expect('undo typing keeps indentation', `${nested}?.textContent === ''`);
      await ui.ctrl('y');
      await ui.expect('redo typing keeps text in child', `${nested}?.textContent === 'child'`);
      await ui.key('End', 2);
      await ui.key('ArrowUp');
      await ui.key('End');
      await ui.key('Enter');
      await ui.type('next');
      await checkMarkers('1. a. b. 2.');
      await ui.key('Tab');
      const deep = `ol ol ol > li`;
      await ui.expect('third level is roman', `getComputedStyle(${editor}.querySelector('${deep}')).listStyleType === 'lower-roman'`);
      await ui.key('Tab', 8);
      await ui.expect('shift tab restores second sibling', `${editor}.querySelectorAll(':scope > ol > li > ol > li').length === 2`);
      await ui.ctrl('z');
      await ui.expect('undo restores third level', `!!${editor}.querySelector('${deep}')`);
      await ui.ctrl('y');
      await ui.expect('redo promotes again', `!${editor}.querySelector('${deep}')`);
      await ui.ctrl('z');
      await ui.key('Escape');
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved') && visible(${preview})`);
      const saved = await ui.read(`window.__TAURI_INTERNALS__.invoke('notes_load_page', {pageId:${JSON.stringify(pageId)}})`);
      const md = noteText(saved.blocks[0].payload_json);
      if (md !== '1. xx\n    1. child\n        1. next\n2. yy') throw Error(`Wrong saved hierarchy: ${JSON.stringify(md)}`);
      await ui.expect('preview uses same list markers', `getComputedStyle(${preview}.querySelector('ol ol > li')).listStyleType === 'lower-alpha' && getComputedStyle(${preview}.querySelector('${deep}')).listStyleType === 'lower-roman'`);
      await checkMarkers('1. a. i. 2.');
      await ui.click(`id('notes-pages-add-btn')`);
      await ui.wait(`!${preview} && all('[data-testid^="notes-page-item-"]').length === 2`);
      await ui.click(`id('notes-page-item-${pageId}')`);
      await ui.wait(`visible(${preview})`);
      await checkMarkers('1. a. i. 2.');
      await ui.click(`id('canvas-block-text')`);
      await ui.expect('re-enter edit preserves hierarchy', `${editor}?.querySelector('${deep}')?.textContent === 'next' && ${editor}.querySelector(':scope > ol > li:last-child').textContent === 'yy'`);
      await ui.key('End', 2);
      await ui.key('ArrowUp');
      await ui.key('Home');
      await ui.key('Backspace');
      await checkMarkers('1. a. b. 2.');
      await ui.key('End');
      await ui.key('Enter');
      await ui.key('Enter');
      await checkMarkers('1. a. b. 2. 3.');
      await ui.key('Enter');
      await ui.type('- ');
      await ui.type('bullet');
      await ui.key('Enter');
      await ui.key('Tab');
      await ui.paste('alpha\nbeta');
      await ui.expect('pasted bullets stay at the same nested level',
        `Array.from(${editor}.querySelectorAll('ul ul > li'), li => li.textContent).join() === 'alpha,beta' && getComputedStyle(${editor}.querySelector('ul ul > li')).listStyleType === 'circle'`);
      await ui.key('Home');
      await ui.key('Backspace');
      await ui.expect('bullet promoted at start of line', `${editor}.querySelector(':scope > ul > li:last-child')?.textContent === 'beta'`);
      await ui.key('Tab');
      await ui.key('ArrowUp');
      await ui.key('End');
      await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
      await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
      await ui.expect('deleting the break merges both bullet texts', `${editor}.querySelectorAll('ul ul > li').length === 1 && ${editor}.querySelector('ul ul > li').textContent === 'alphabeta'`);
      await ui.key('Escape');
      await ui.expect('merged content survives blur', `${preview}?.querySelector('ul ul > li')?.textContent === 'alphabeta'`);
    },
  },
  {
    name: 'phase2-canvas-conflict-and-tools',
    checks: ['P2-33:1', 'P2-33:2', 'P2-33:3', 'P2-33:4'],
    async run(ui, app) {
      const call = (command, args = {}) => ui.read(
        `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`);
      await ui.click(`id('home-open-notes-btn')`);
      await ui.wait(`visible(id('notes-canvas-stage')) && !!q('[data-testid^="notes-page-item-"]')`);
      const pageId = await ui.read(`q('[data-testid^="notes-page-item-"]').dataset.testid.replace('notes-page-item-', '')`);
      const stored = async () => (await call('notes_load_page', { pageId })).blocks;

      await ui.click(`id('canvas-add-text-btn')`);
      await ui.wait(`visible(id('canvas-block-textarea'))`);
      await ui.type('hello world');
      for (let i = 0; i < 5; i++) await ui.key('ArrowLeft', 8);
      await ui.ctrl('b');
      await ui.key('Escape');
      await ui.ctrl('s');
      await ui.wait(saveStatus + `.includes('Saved')`);
      const text = async () => noteText((await stored())[0].payload_json);
      const runs = JSON.stringify(noteRuns((await stored())[0].payload_json));
      if (runs !== '[["hello ",""],["world","bold"]]') throw Error(`Unexpected formats: ${runs}`);

      const at = await ui.read(`(() => { const r = id('canvas-block-text').getBoundingClientRect(); return { x: r.left + 40, y: r.top + r.height / 2 }; })()`);
      const [before] = await stored();
      await ui.click(`id('canvas-tool-pan-btn')`);
      await dragBy(app, at.x, at.y, at.x + 80, at.y + 60);
      await ui.wait(`Math.abs(id('canvas-block-text').getBoundingClientRect().left + 40 - ${at.x} - 80) < 2`, 'page panned');
      const [after] = await stored();
      if (after.x !== before.x || after.y !== before.y) throw Error('Pan tool moved the block');
      await ui.click(`id('canvas-tool-select-btn')`);

      // Another window saves the same note while this one is being edited.
      await ui.click(`id('canvas-block-text')`);
      await ui.wait(`visible(id('canvas-block-textarea'))`);
      const other = { ...(await stored())[0], payload_json: JSON.stringify({ text: 'theirs' }) };
      await ui.ctrl('a');
      await ui.type('mine');
      await call('notes_save_page_patch', {
        pageId, viewport: null, upsertBlocks: [other], deleteBlockIds: [], upsertEdges: [], deleteEdgeIds: [],
        sourceViewId: 'other-view',
      });
      await ui.key('Escape');
      await ui.ctrl('s');
      await ui.expect('conflict is explained', `visible(id('canvas-conflict'))`);
      await ui.click(`id('canvas-conflict-theirs')`);
      await ui.expect('other version shown and saved',
        `!id('canvas-conflict') && text(id('canvas-richtext-rendered')) === 'theirs' && ${saveStatus}.includes('Saved')`);
      await ui.click(`id('canvas-undo-btn')`);
      await ui.expect('mine is one undo away', `text(id('canvas-richtext-rendered')) === 'mine'`);
      await ui.ctrl('s');
      await ui.wait(saveStatus + `.includes('Saved')`);
      if (await text() !== 'mine') throw Error('Undone choice was not saved');
    },
  },
  {
    name: 'phase2-empty-trash',
    checks: ['P2-33:5', 'P2-33:7'],
    async run(ui, app) {
      const call = (command, args = {}) => ui.read(
        `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`);
      await writeFile(join(app.dir, 'p2-pic.png'), Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64'));
      await ui.click(`id('home-open-notes-btn')`);
      await ui.wait(`visible(id('notes-canvas-stage')) && !!q('[data-testid^="notes-page-item-"]')`);
      const pageId = await ui.read(`q('[data-testid^="notes-page-item-"]').dataset.testid.replace('notes-page-item-', '')`);
      app.pick('pick_file_uris', [app.fixture('p2-pic.png')]);
      await ui.click(`id('canvas-add-media-btn')`);
      await ui.wait(`painted(q('#root [data-testid="canvas-block-image"] img'))`);
      await ui.ctrl('s');
      await ui.wait(saveStatus + `.includes('Saved')`);
      await call('fs_delete', { uris: [app.fixture('p2-pic.png')], permanent: true });
      await ui.expect('stored copy stays visible without the original',
        `!id('canvas-image-missing-badge') && painted(q('#root [data-testid="canvas-block-image"] img'))`);

      const src = await ui.read(`q('#root [data-testid="canvas-block-image"] img').src`);
      await ui.click(`id('notes-pages-add-btn')`);
      await ui.wait(`all('[data-testid^="notes-page-item-"]').length === 2`);
      await call('notes_delete_page', { pageId });
      await ui.click(`id('notes-trash-open-btn')`);
      await ui.wait(`visible(id('notes-trash-restore-${pageId}'))`);
      await ui.click(`id('notes-trash-empty-btn')`);
      await ui.expect('asks first, with cancel focused', `active() === id('notes-trash-empty-cancel')`);
      await ui.click(`id('notes-trash-empty-cancel')`);
      if ((await call('notes_list_trash')).items.length !== 1) throw Error('Cancel erased the trash');
      await ui.click(`id('notes-trash-empty-btn')`);
      await ui.click(`id('notes-trash-empty-confirm')`);
      await ui.expect('trash is empty', `text(id('notes-trash-modal')).includes('empty') && !id('notes-trash-empty-btn')`);
      if ((await call('notes_list_trash')).items.length) throw Error('Items left in the trash');
      if ((await call('notes_list_tree')).pages.length !== 1) throw Error('A live page was affected');
      const refused = await ui.read(
        `window.__TAURI_INTERNALS__.invoke('notes_restore_page', {pageId: '${pageId}'}).then(() => false, () => true)`);
      if (!refused) throw Error('Erased page could be restored');
      if (await ui.read(`fetch(${JSON.stringify(src)}, {cache: 'reload'}).then(r => r.ok, () => false)`)) {
        throw Error('Erased image is still served');
      }
    },
  },
  {
    name: 'phase2-file-ops-keep-existing-data',
    checks: ['P2-32:1', 'P2-32:2'],
    async run(ui, app) {
      const folder = join(app.dir, 'p2-links');
      const target = join(app.dir, 'p2-link-target');
      await mkdir(folder);
      await mkdir(target);
      await writeFile(join(target, 'precious.txt'), 'keep me');
      await symlink(target, join(folder, 'link'), 'junction');
      await writeFile(join(folder, 'a.txt'), 'from archive');
      await ui.folder('p2-links/');

      // Every one of these used to act on the folder behind the link.
      await ui.click(`row('link')`);
      await ui.key('F2');
      await ui.wait(`visible(id('explorer-inline-rename-input'))`);
      await ui.ctrl('a');
      await ui.type('renamed');
      await ui.key('Enter');
      await ui.expect('link renamed in place', `!!row('renamed') && !row('link')`);
      await ui.click(`row('renamed')`);
      await ui.key('Delete', 8);
      await ui.click(`id('explorer-dialog-confirm-delete')`);
      await ui.expect('link deleted', `!row('renamed') && !visible(q('[role=dialog]'))`);
      if (await readFile(join(target, 'precious.txt'), 'utf8') !== 'keep me') throw Error('Link target changed');

      await ui.right(`row('a.txt')`);
      await ui.click(`id('explorer-context-compress_zip')`);
      await ui.wait(`!!row('a.zip') && text(id('explorer-file-op-notice')).includes('a.zip')`);
      await writeFile(join(folder, 'a.txt'), 'my edits');
      await ui.right(`row('a.zip')`);
      await ui.click(`id('explorer-context-extract_here')`);
      await ui.expect('archive copy added beside the edited file', `!!row('a (2).txt')`);
      if (await readFile(join(folder, 'a.txt'), 'utf8') !== 'my edits') throw Error('Extraction replaced a file');
      if (await readFile(join(folder, 'a (2).txt'), 'utf8') !== 'from archive') throw Error('Extracted copy differs');
    },
  },
  {
    name: 'phase2-canvas-keeps-outside-and-trashed-content',
    checks: ['P2-32:3', 'P2-32:4'],
    async run(ui, app) {
      await writeFile(join(app.dir, 'source.txt'), 'OUTSIDE EXCERPT', { flag: 'wx' });
      await writeFile(join(app.dir, 'p2-dot.png'), Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64'));
      await ui.click(`id('home-open-notes-btn')`);
      await ui.wait(`visible(id('notes-canvas-stage')) && !!q('[data-testid^="notes-page-item-"]')`);
      const pageId = await ui.read(`q('[data-testid^="notes-page-item-"]').dataset.testid.replace('notes-page-item-', '')`);
      const call = (command, args) => ui.read(
        `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`);

      app.pick('pick_file_uris', [app.fixture('p2-dot.png')]);
      await ui.click(`id('canvas-add-media-btn')`);
      await ui.wait(`painted(q('#root [data-testid="canvas-block-image"] img'))`);
      await ui.ctrl('s');
      await ui.wait(`text(id('canvas-save-status')).includes('Saved')`);
      await call('notes_append_doc_ref', {
        pageId, defaultNotebookTitle: 'N', defaultSectionTitle: 'S', defaultPageTitle: 'P',
        title: 'source.txt', sourceUri: app.fixture('source.txt'), excerpt: 'OUTSIDE EXCERPT',
      });
      await ui.expect('excerpt arrives on the open page', `text(id('notes-canvas-stage')).includes('OUTSIDE EXCERPT')`);
      await ui.click(`id('canvas-undo-btn')`);
      await ui.expect('undo removes only the local image',
        `!id('canvas-block-image') && text(id('notes-canvas-stage')).includes('OUTSIDE EXCERPT')`);
      await ui.click(`id('canvas-redo-btn')`);
      await ui.wait(`painted(q('#root [data-testid="canvas-block-image"] img'))`);
      await ui.ctrl('s');
      await ui.wait(`text(id('canvas-save-status')).includes('Saved')`);

      // Exercise the same source check even when the journey beats its startup timer.
      await call('notes_check_sources', { pageId });
      await call('notes_delete_page', { pageId });
      await call('notes_restore_page', { pageId });
      const page = await call('notes_load_page', { pageId });
      if (page.blocks.map(b => b.block_type).sort().join(',') !== 'doc_ref,image' ||
          page.blocks.some(block => block.source_missing)) {
        throw Error('Unexpected restored blocks: ' + JSON.stringify(page.blocks.map(b => [b.block_type, b.source_missing])));
      }
      await ui.expect('image bytes survive the trash',
        `fetch(q('#root [data-testid="canvas-block-image"] img').src, { cache: 'reload' }).then(r => r.ok)`);
    },
  },
  {
    name: 'phase2-workspace-restart',
    checks: ['P2-66:1'],
    async run(ui, app) {
      await mkdir(join(app.dir, 'scratch-folder'));
      await writeFile(join(app.dir, 'scratch-folder', 'inside.txt'), 'inside');
      await ui.hit('home-open-notes-btn');
      await ui.wait("visible(id('notes-canvas-stage'))");
      await ui.hit('canvas-add-text-btn');
      await ui.wait("visible(id('canvas-block-textarea'))");
      await ui.type('canvas marker');
      await ui.key('Escape');
      await ui.ctrl('s');
      await ui.wait("text(id('canvas-save-status')).includes('Saved')");
      await ui.open('unicode');
      await ui.wait("visible(tab('unicode.txt'))");
      app.pick('pick_directory_uri', app.fixture('scratch-folder/'));
      await ui.click("q('[role=menubar] [role=menuitem]')");
      await ui.button('Open Folder');
      await ui.wait("!!row('inside.txt')");
      await ui.right("tab('scratch-folder')");
      await ui.hit('directory-tab-menu-pin');
      await ui.ctrl('n');
      await ui.click("q('.cm-line')");
      await ui.type('draft 你好🙂');
      await ui.wait("visible(id('titlebar-dirty-dot'))");
      await ui.restart();
      await ui.expect('active unsaved draft survives an immediate quit',
        "q('.cm-content')?.textContent === 'draft 你好🙂' && visible(id('titlebar-dirty-dot'))");
      await ui.expect('four tabs survive, folder stays pinned',
        "all('[role=tab]').length === 4 && tab('scratch-folder')?.closest('[data-pinned]')?.dataset.pinned === 'true' && !!tab('unicode.txt')");
      await ui.click("tab('scratch-folder')");
      await ui.expect('the restored folder loads', "!!row('inside.txt')");
      await ui.click("tab('Canvas')");
      await ui.wait("text(id('notes-canvas-stage')).includes('canvas marker')");
      await ui.restart();
      await ui.expect('the selected canvas and the same page survive a second restart',
        "text(id('notes-canvas-stage')).includes('canvas marker') && all('[role=tab]').length === 4");
      await ui.click("tab('untitled.txt')");
      await ui.expect('background draft still contains the text', "q('.cm-content')?.textContent === 'draft 你好🙂'");
    },
  },
  {
    name: 'phase2-workspace-privacy',
    checks: ['P2-66:3'],
    async run(ui, app) {
      await mkdir(join(app.dir, 'privacy-folder'));
      await ui.folder('privacy-folder/');
      await ui.ctrl(',');
      await ui.hit('settings-category-privacy');
      await ui.hit('settings-clear-recent-btn');
      await ui.key('Escape');
      await ui.restart();
      await ui.expect('quit does not republish a cleared folder', "!q('[role=tab]') && visible(id('home-open-notes-btn'))");
      await ui.hit('home-open-notes-btn');
      await ui.wait("visible(id('notes-canvas-stage'))");
      await ui.ctrl(',');
      await ui.hit('settings-category-privacy');
      await ui.hit('restore-session-toggle');
      await ui.wait("id('restore-session-toggle')?.checked === false");
      await ui.key('Escape');
      await ui.restart();
      await ui.expect('disabled restore leaves canvas closed', "!q('[role=tab]') && visible(id('home-open-notes-btn'))");
      await ui.ctrl('n');
      await ui.click("q('.cm-line')");
      await ui.type('keep me');
      await ui.click("q('#root [role=menubar] [role=menuitem]')");
      await ui.hit('file-menu-quit-btn');
      await ui.expect('disabled restore keeps the quit guard', "visible(id('dirty-close-dialog'))");
      await ui.hit('dirty-close-cancel');
      await ui.expect('cancel keeps the draft editable', "q('.cm-content')?.textContent === 'keep me'");
    },
  },
  {
    name: 'phase2-launch-over-canvas',
    checks: ['BOOT-02:6'],
    async run(ui, app) {
      await mkdir(join(app.dir, 'launch-folder'));
      await writeFile(join(app.dir, 'launch-folder', 'requested.txt'), 'requested');
      await ui.hit('home-open-notes-btn');
      await ui.wait("visible(id('notes-canvas-stage'))");
      await ui.restart('launch-folder/');
      await ui.expect('the requested folder stays active with the canvas restored in the background',
        "!!row('requested.txt') && all('[role=tab]').length===2 && !visible(id('notes-canvas-stage'))");
      await ui.click("q('[role=tab][aria-selected=false]')");
      await ui.expect('restored canvas still opens', "visible(id('notes-canvas-stage'))");
      await ui.restart('unicode');
      await ui.expect('the requested document stays active after restoring the canvas',
        "tab('unicode.txt')?.ariaSelected==='true' && text(id('log-line-1')).includes('中文')");
    },
  },
  {
    name: 'phase2-editor-recovery-background',
    checks: ['P2-49:1', 'P2-13:7'],
    async run(ui, app) {
      const files = ['first.txt', 'second.txt'];
      const original = '\uFEFFdisk\r\nold';
      const drafts = ['后台🙂\n第一份', '前台\n第二份'];
      const path = i => join(app.dir, files[i]);
      for (const i of [0, 1]) await writeFile(path(i), original, { flag: 'wx' });
      await ui.open(...files);
      for (const i of [0, 1]) {
        await ui.click(`tab('${files[i]}')`);
        await ui.wait("visible(id('log-line-0'))");
        await ui.ctrl('e');
        await ui.wait("!!q('.cm-content') && active()===q('.cm-content')");
        await ui.ctrl('a');
        await ui.type(drafts[i]);
        const dir = join(app.dir, 'data', 'recovery');
        const deadline = performance.now() + 10000;
        while ((await readdir(dir).catch(() => [])).filter(n => n.endsWith('.wal')).length < i + 1) {
          if (performance.now() > deadline) throw Error('Missing recovery WAL');
          await sleep(50);
        }
      }
      const external = '\uFEFFexternal\r\nupdated';
      await writeFile(path(1), external);
      await app.restart();
      await ui.ready();
      await ui.expect('background tab is restored but not active',
        "!!tab('first.txt') && tab('second.txt')?.ariaSelected==='true'");
      for (const i of [1, 0]) {
        await ui.wait(`text(id('editor-recovery-banner')).includes('${files[i]}')`);
        await ui.hit('editor-recovery-restore');
        await ui.expect(`recovery opens ${files[i]} in its existing tab`,
          `all('[role=tab]').length===2 && tab('${files[i]}')?.ariaSelected==='true' &&
           all('.cm-line').map(e=>e.textContent).join('\\n')===${JSON.stringify(drafts[i])}`);
        await ui.hit('editor-save-btn');
        if (i === 1) {
          await ui.expect('external change blocks save', "visible(id('editor-conflict-modal'))");
          if (await readFile(path(i), 'utf8') !== external) throw Error('Lost external edit');
          await ui.hit('editor-conflict-reload-disk');
          await ui.wait("q('.cm-content')?.textContent.includes('updated') && !id('titlebar-dirty-dot')");
          await ui.click("q('.cm-line')");
          await ui.key('End', 2);
          await ui.type(' saved');
          await ui.ctrl('s');
        }
        await ui.expect('save acknowledged', "!id('titlebar-dirty-dot') && !id('editor-conflict-modal')");
        const expected = i === 1 ? external + ' saved' : '\uFEFF后台🙂\r\n第一份';
        if (await readFile(path(i), 'utf8') !== expected) throw Error(`Restored bytes differ for ${files[i]}`);
      }
      await ui.restart();
      await ui.expect('the saved tab reopens without a duplicate', "all('[role=tab]').length===2 && text(id('log-line-0')).includes('后台🙂')");
    },
  },
  {
    name: 'phase2-editor-recovery-frame',
    checks: ['P2-04:4', 'P2-15:1', 'P2-27:2', 'P2-49:1'],
    async run(ui, app) {
      const uri = await editFixture(ui, app, 'recover.txt', 'disk');
      await ui.click("q('.cm-line')");
      await ui.ctrl('a');
      await ui.type('未保存🙂');
      const recoveryDir = join(app.dir, 'data', 'recovery');
      const deadline = performance.now() + 10000;
      while (!(await readdir(recoveryDir).catch(() => [])).some(name => name.endsWith('.wal'))) {
        if (performance.now() >= deadline) throw Error('No committed recovery WAL');
        await sleep(50);
      }
      const wal = (await readdir(recoveryDir)).find(name => name.endsWith('.wal'));
      const bad = JSON.parse(await readFile(join(recoveryDir, wal), 'utf8'));
      // The summary is readable. The checksum should fail only when selected.
      const corrupt = join(recoveryDir, 'damaged.wal');
      await writeFile(corrupt, JSON.stringify({ ...bad, draft_id: 'damaged', title: 'damaged.txt',
        updated_at_ms: bad.updated_at_ms + 1, content: 'different' }), { flag: 'wx' });
      await writeFile(uri, 'new disk version');
      // Discard the WebView and engine without going through File > Quit.
      await app.restart();
      await ui.ready();
      const mainTopBefore = await ui.read("q('main')?.getBoundingClientRect().top");
      await ui.expect('the latest summary appears first', `text(id('editor-recovery-banner')).includes('damaged.txt')`, 8000);
      const mainTopAfter = await ui.read("q('main')?.getBoundingClientRect().top");
      if (mainTopBefore !== mainTopAfter) {
        throw Error(`Recovery banner shifted main layout: ${mainTopBefore} -> ${mainTopAfter}`);
      }
      if (app.calls.get('editor_create_draft')) throw Error('restored a draft before user selection');
      await ui.hit('editor-recovery-restore');
      await ui.expect('the next file can be restored after a damaged draft', `text(id('editor-recovery-banner')).includes('recover.txt') && !q('.cm-content')`);
      if (JSON.parse(await readFile(corrupt, 'utf8')).content !== 'different') throw Error('Failed recovery altered the WAL');
      await ui.hit('editor-recovery-restore');
      await ui.expect('recovery restores the actual unsaved text', `q('.cm-content')?.textContent === '未保存🙂'`);
      await ui.hit('editor-save-btn');
      await ui.expect('a post-crash disk edit requires user confirmation', `visible(id('editor-conflict-modal'))`);
      if (await readFile(uri, 'utf8') !== 'new disk version') throw Error('Overwrote external change');
    },
  },
  {
    name: 'phase2-save-ack-and-hidden-recovery',
    checks: ['P2-26:2', 'P2-27:2'],
    async run(ui, app) {
      const uri = new URL(app.fixture('late.txt'));
      await writeFile(uri, 'initial', { flag: 'wx' });
      await ui.open('late.txt');
      await ui.wait("visible(id('log-line-0'))");
      await ui.ctrl('e');
      await ui.wait("visible(q('.cm-content'))");
      await ui.read(`(() => {
        const shell = window.__TAURI_INTERNALS__;
        const invoke = shell.invoke.bind(shell);
        shell.invoke = async (command, args, options) => {
          const result = await invoke(command, args, options);
          if (command === 'editor_save') await new Promise(resolve => { window.releaseSave = resolve; });
          if (command === 'editor_write_recovery') {
            const offset = 12 + new DataView(args.buffer, args.byteOffset).getUint32(4, true);
            window.recoveryBody = new TextDecoder().decode(args.subarray(offset));
          }
          return result;
        };
        return true;
      })()`);
      await ui.click("q('.cm-line')");
      await ui.ctrl('a');
      await ui.type('sent');
      await ui.ctrl('s');
      await ui.wait("!!window.releaseSave");
      await ui.type('-late');
      await ui.wait("q('.cm-content').textContent === 'sent-late'");
      await ui.read('window.releaseSave()');
      await ui.wait("!id('editor-save-btn').disabled");
      if (await readFile(uri, 'utf8') !== 'sent') throw Error('Unexpected disk contents');
      await ui.expect('newer edit stays dirty', "text(id('app-statusbar')).includes('Unsaved')");
      await ui.ctrl('n');
      await ui.wait("visible(q('.cm-content')) && !q('.cm-content').textContent.includes('sent')");
      await ui.expect('hidden editor persisted the latest revision', "window.recoveryBody === 'sent-late'", 6500);
      await ui.click("tab('late.txt')");
      await ui.expect('buffer survives switch', "q('.cm-content')?.textContent === 'sent-late'");
      await ui.click("id('editor-back-readonly-btn')");
      await ui.expect('exit still requires confirmation', "visible(id('dirty-close-dialog'))");
    },
  },
  {
    name: 'phase2-detached-draft-recreated-file',
    checks: ['P2-26:1'],
    async run(ui, app) {
      const folder = new URL(app.fixture('replace/'));
      await mkdir(folder);
      const original = new URL('first.txt', folder);
      await writeFile(original, 'original', { flag: 'wx' });
      await ui.folder('replace/');
      await ui.wait("!!row('first.txt')");
      await ui.click("id('shell-home-btn')");
      await ui.open('replace/first.txt');
      await ui.wait("visible(id('log-line-0'))");
      await ui.ctrl('e');
      await ui.wait("visible(q('.cm-content'))");
      await ui.click("q('.cm-line')");
      await ui.ctrl('a');
      await ui.type('old draft');
      await ui.click("all('[role=tab]')[0]");
      await ui.click("row('first.txt')");
      await ui.key('Delete', 8);
      await ui.click("id('explorer-dialog-confirm-delete')");
      await ui.wait("!row('first.txt')");
      await ui.click("tab('first.txt')");
      await ui.expect('deleted draft is detached', "visible(id('editor-missing-banner'))");
      await writeFile(original, 'replacement', { flag: 'wx' });
      await ui.click("all('[role=tab]')[0]");
      await ui.wait("visible(id('explorer-view'))");
      await ui.click("id('explorer-refresh-now')");
      await ui.wait("!!row('first.txt')");
      await ui.click("row('first.txt')");
      await ui.key('F2');
      await ui.wait("visible(id('explorer-inline-rename-input'))");
      await ui.ctrl('a');
      await ui.type('second.txt');
      await ui.key('Enter');
      await ui.wait("!!row('second.txt')");
      await ui.click("all('[role=tab]')[1]");
      await ui.expect('replacement cannot adopt detached buffer',
        "visible(id('editor-missing-banner')) && q('.cm-content')?.textContent === 'old draft'");
      app.pick('editor_pick_save_uri', null);
      await ui.ctrl('s');
      await ui.wait("!id('editor-save-btn').disabled");
      if (!app.calls.get('editor_pick_save_uri')) throw Error('Missing Save As prompt');
      if (await readFile(new URL('second.txt', folder), 'utf8') !== 'replacement') {
        throw Error('Recreated file was overwritten');
      }
    },
  },
  {
    name: 'phase2-excerpt-byte-roundtrip',
    checks: ['P2-28:2'],
    async run(ui, app) {
      await writeFile(new URL(app.fixture('range.txt')), 'abc中文Z\r\nabc中文Z', { flag: 'wx' });
      await ui.open('range.txt');
      await ui.wait("visible(id('log-line-1'))");
      await ui.read(`(() => {
        const shell = window.__TAURI_INTERNALS__;
        const invoke = shell.invoke.bind(shell);
        shell.invoke = async (command, args, options) => {
          const result = await invoke(command, args, options);
          if (command === 'notes_append_doc_ref') window.lastRef = { ...args, range: args.anchor };
          return result;
        };
        return true;
      })()`);
      const point = await ui.read(`(() => {
        const range = document.createRange();
        const node = q('[data-source-content]', id('log-line-0')).firstChild;
        range.setStart(node, 3);
        range.setEnd(node, 5);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        const rect = range.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      })()`);
      for (const type of ['mousePressed', 'mouseReleased']) {
        await app.send('Input.dispatchMouseEvent', { type, ...point, button: 'right', clickCount: 1 });
      }
      await ui.click("id('ctx-excerpt-canvas')");
      await ui.expect('viewer selection preserves exact UTF-8 source bytes',
        "window.lastRef?.fileId && lastRef.excerpt === '中文' && lastRef.range.start_byte === 3 && lastRef.range.end_byte === 9");
      await ui.read('window.firstRef = window.lastRef');
      await ui.ctrl('e');
      await ui.wait("visible(q('.cm-content'))");
      await ui.click("all('.cm-line')[1]");
      await ui.key('Home');
      for (let i = 0; i < 3; i++) await ui.key('ArrowRight');
      await ui.key('ArrowRight', 8);
      await ui.key('ArrowRight', 8);
      await ui.click("id('editor-more-menu-btn')");
      await ui.click("id('editor-excerpt-to-canvas-btn')");
      await ui.expect('CRLF selection retains file identity and source byte offsets',
        "window.lastRef?.fileId === firstRef.fileId && lastRef.excerpt === '中文' && lastRef.range.start_byte === 15 && lastRef.range.end_byte === 21");
      await ui.click("id('shell-home-btn')");
      await ui.click("id('home-open-notes-btn')");
      await ui.wait("all('[data-testid=canvas-docref-jump-btn]').length === 2");
      await ui.click("all('[data-testid=canvas-docref-jump-btn]')[1]");
      await ui.expect('card returns to original column', "text(id('app-statusbar')).includes('Ln 2, Col 4')");
    },
  },
  {
    name: 'phase2-canvas-concurrent-delete',
    checks: ['P2-31:1'],
    async run(ui) {
      await ui.hit('home-open-notes-btn');
      await ui.wait("visible(id('notes-canvas-stage'))");
      await ui.hit('canvas-add-text-btn');
      await ui.wait("visible(id('canvas-block-textarea'))");
      await ui.type('first version');
      await ui.key('Escape');
      await ui.ctrl('s');
      await ui.wait("text(id('canvas-save-status')).includes('Saved') && visible(id('canvas-richtext-rendered'))");

      // Commit a real competing write after the UI preflight and before the original IPC.
      await ui.read(`(() => {
        const shell = window.__TAURI_INTERNALS__;
        const invoke = shell.invoke.bind(shell);
        shell.invoke = async (command, args, options) => {
          if (command === 'notes_save_page_patch' && args.deleteBlockIds.length && !window.racePage) {
            const { pageId } = args;
            const { blocks } = await invoke('notes_load_page', { pageId });
            const target = blocks.find(block => block.id === args.deleteBlockIds[0]);
            window.sentVersion = args.expectedDeletes?.blocks[target.id] === target.updated_at;
            await invoke(command, {
              pageId, viewport: null, sourceViewId: 'second-view', deleteBlockIds: [],
              upsertEdges: [], deleteEdgeIds: [],
              upsertBlocks: [{ ...target, payload_json: JSON.stringify({ text: 'second version' }) }],
            });
            window.racePage = pageId;
          }
          return invoke(command, args, options);
        };
        return true;
      })()`);
      await ui.right("id('canvas-block-text')");
      await ui.hit('ctx-viewer-canvas-block-delete');
      await ui.expect('versioned delete rejected after competing edit',
        "window.sentVersion && window.racePage && text(id('canvas-save-status')).includes('Save failed')");
      await ui.expect('competing edit remains in storage', `window.__TAURI_INTERNALS__
        .invoke('notes_load_page', {pageId: window.racePage})
        .then(page => page.blocks.length === 1 && JSON.parse(page.blocks[0].payload_json).text === 'second version')`);
    },
  },
  {
    name: 'phase2-canvas-failed-switch-retry',
    checks: ['P2-26:3', 'P2-37:10'],
    async run(ui, app) {
      await ui.click("id('home-open-notes-btn')");
      await ui.wait("visible(id('notes-canvas-stage'))");
      const add = "q('[data-testid^=notes-new-page-]')";
      const pages = "all('[data-testid^=notes-page-item-]')";
      const point = await ui.read(`(() => {
        const rect = q('[data-testid^=notes-new-page-]').closest('.group').getBoundingClientRect();
        return { x: rect.left + 10, y: rect.top + rect.height / 2 };
      })()`);
      await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
      await ui.click(add);
      await ui.wait(pages + '.length === 2');
      await ui.read(`(() => {
        const shell = window.__TAURI_INTERNALS__;
        const invoke = shell.invoke.bind(shell);
        window.blockedWrites = 0;
        window.failWrites = true;
        shell.invoke = async (command, args, options) => {
          if (window.failWrites && command === 'notes_save_page_patch') {
            window.blockedWrites++;
            throw { code: 'INTERNAL_ERROR' };
          }
          return invoke(command, args, options);
        };
        return true;
      })()`);
      await ui.click("id('canvas-add-text-btn')");
      await ui.wait("visible(id('canvas-block-textarea'))");
      await ui.type('only-in-buffer');
      await ui.key('Escape');
      const copy = "text(id('canvas-richtext-rendered')).includes('only-in-buffer')";
      await ui.expect('save failure shown', "window.blockedWrites > 0 && text(id('canvas-save-status')).includes('Save failed')");
      await ui.click(pages + '[0]');
      await ui.expect('failed switch preserves working copy', "window.blockedWrites > 1 && " + copy);
      await ui.hit('notes-notebook-search-input');
      await ui.type('only-in-buffer');
      // Searching saves first if it can, but a page that cannot be saved does not block it.
      await ui.expect('search answers despite the failed save and preserves the working copy',
        "text(id('notes-notebook-search-results')).includes('No matches') && text(id('canvas-save-status')).includes('Save failed') && " + copy);
      await ui.key('Escape');
      await ui.read('window.failWrites = false');
      await ui.click(pages + '[0]');
      await ui.expect('switch after retry', "visible(id('notes-canvas-stage')) && !id('canvas-richtext-rendered')");
      await ui.click(pages + '[1]');
      await ui.expect('saved copy survives a round trip', copy + " && text(id('canvas-save-status')).includes('Saved')");
    },
  },
  {
    name: 'phase2-pointer-file-transfer',
    checks: ['P2-03:2', 'P2-46:6'],
    async run(ui, app) {
      const dir = join(app.dir, 'pointer-transfer');
      await mkdir(join(dir, 'dest'), { recursive: true });
      await writeFile(join(dir, 'copy.txt'), 'keep');
      await writeFile(join(dir, 'move.txt'), 'move');
      await ui.folder('pointer-transfer/');
      await ui.hit('explorer-auto-refresh');
      await ui.expect('watcher does not race the controlled copy and move', `id('explorer-auto-refresh')?.ariaPressed==='false'`);
      const drag = async (name, grid, cancel, modifiers) => {
        const item = n => grid ? `find('[data-testid=explorer-grid-item]', '${n}')` : `row('${n}')`;
        await ui.wait(`!!q('[data-file-drop-ready]') && !!${item(name)}`);
        const from = await ui.point(item(name));
        const to = await ui.point(item('dest'));
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...from });
        await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...from, button: 'left', buttons: 1, clickCount: 1 });
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...to, button: 'left', buttons: 1 });
        await ui.expect('the folder under the pointer is highlighted', `${item('dest')}?.dataset.dropTarget === 'true'`);
        if (cancel) await ui.key('Escape');
        await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...to, button: 'left', modifiers, clickCount: 1 });
        await ui.expect('the drop indicator is cleared', `!q('[data-drop-target]')`);
      };
      await drag('copy.txt', false, true, 0);
      if (app.calls.get('fs_transfer')) throw Error('Escape must not start a transfer');
      await drag('copy.txt', false, false, 2);
      await ui.wait(`q('[data-file-drop-ready]') && !visible(id('explorer-dialog-transfer_conflict'))`);
      const deadline = performance.now() + 4500;
      while (!(await readdir(join(dir, 'dest'))).includes('copy.txt')) {
        if (performance.now() > deadline) throw Error('Ctrl drop did not create the copy');
        await sleep(30);
      }
      for (const file of ['copy.txt', 'dest/copy.txt']) {
        if (await readFile(join(dir, file), 'utf8') !== 'keep') throw Error('Ctrl drop lost data');
      }
      // The transfer reply and ResourceMutated arrive independently. Let the
      // bridge deliver the copy event before measuring the next drag's layout.
      const drain = app.eventDrains;
      while (app.eventDrains < drain + 2) {
        if (performance.now() > deadline) throw Error('Copy event drain stalled');
        await sleep(30);
      }
      await ui.hit('explorer-view-grid');
      await drag('move.txt', true, false, 0);
      await ui.expect('grid reflects the move', `!!find('[data-testid=explorer-grid-item]', 'copy.txt') && !find('[data-testid=explorer-grid-item]', 'move.txt')`);
      if ((await readdir(dir)).includes('move.txt') || await readFile(join(dir, 'dest/move.txt'), 'utf8') !== 'move') {
        throw Error('grid did not move the original');
      }
      if (app.calls.get('fs_transfer') !== 2) throw Error('expected exactly one copy and one move');
    },
  },
  {
    name: 'phase2-explorer-write-ops',
    checks: ['P2-10:1', 'P2-10:4'],
    async run(ui, app) {
      await enableDarkTheme(ui, app);
      const workDir = join(app.dir, 'p2-explorer-ops');
      await mkdir(workDir, { recursive: true });
      await writeFile(join(workDir, 'alpha.txt'), 'hello alpha');
      await mkdir(join(workDir, 'sub'), { recursive: true });
      await writeFile(join(workDir, 'sub', 'beta.txt'), 'old beta');

      await ui.folder('p2-explorer-ops/');
      await ui.expect('alpha.txt listed', `!!row('alpha.txt')`);

      // New folder dialog + dark contrast check + Escape dismissal
      await ui.click(`id('explorer-new-folder')`);
      await ui.expect('new folder dialog open', `visible(id('explorer-dialog-create_dir'))`);
      await assertContrast(ui, 'create dir submit button', `id('explorer-dialog-submit')`);
      await ui.key('Escape');
      await ui.expect('new folder dialog closed by Escape', `!visible(id('explorer-dialog-create_dir'))`);

      // Create a real folder
      await ui.click(`id('explorer-new-folder')`);
      await ui.ctrl('a');
      await ui.type('notes-folder');
      await ui.click(`id('explorer-dialog-submit')`);
      await ui.expect('created folder appears', `!!row('notes-folder')`);

      // Create a real file
      await ui.click(`id('explorer-new-file')`);
      await ui.expect('new file dialog open', `visible(id('explorer-dialog-create_file'))`);
      await ui.ctrl('a');
      await ui.type('draft.md');
      await ui.click(`id('explorer-dialog-submit')`);
      await ui.expect('created file appears', `!!row('draft.md')`);

      // Ctrl+Shift+N inside Explorer opens New Folder (OS muscle memory)
      await ui.key('n', 2 | 8);
      await ui.expect('Ctrl+Shift+N opened new folder dialog inside Explorer', `visible(id('explorer-dialog-create_dir'))`);
      await ui.key('Escape');
      await ui.expect('new folder dialog closed by Escape', `!visible(id('explorer-dialog-create_dir'))`);

      // Inline rename (F2) + Ctrl+Z undo back to original name
      await ui.click(`row('draft.md')`);
      await ui.key('F2');
      await ui.expect('inline rename input mounted', `visible(id('explorer-inline-rename-input'))`);
      await ui.ctrl('a');
      await ui.type('renamed.md');
      await ui.key('Enter');
      await ui.expect('file renamed inline', `!!row('renamed.md') && !row('draft.md')`);
      await ui.ctrl('z');
      await ui.expect('Ctrl+Z undid inline rename', `!!row('draft.md') && !row('renamed.md')`);

      // Verify permanent delete confirm dialog contrast & Escape dismissal
      await ui.click(`row('draft.md')`);
      await ui.key('Delete', 8); // Shift+Delete
      await ui.expect('permanent delete dialog open', `visible(id('explorer-dialog-delete_confirm'))`);
      await assertContrast(ui, 'permanent delete confirm button', `id('explorer-dialog-confirm-delete')`);
      await ui.key('Escape');
      await ui.expect('delete cancelled by Escape', `!visible(id('explorer-dialog-delete_confirm')) && !!row('draft.md')`);
    },
  },
  {
    name: 'phase2-editor-lifecycle',
    checks: ['P2-10:2', 'P2-10:4'],
    async run(ui, app) {
      await enableDarkTheme(ui, app);
      const editDir = join(app.dir, 'p2-editor');
      await mkdir(editDir, { recursive: true });
      const filePath = join(editDir, 'sample.js');
      await writeFile(filePath, 'const greeting = "hello";\nconsole.log(greeting);\n');

      await ui.open('p2-editor/sample.js');
      await ui.expect('text viewer shows initial content', `text(id('text-viewer') || document.body).includes('const greeting')`);

      // Switch to edit mode with Ctrl+E
      await ui.ctrl('e');
      await ui.expect('lightweight editor mounted', `visible(id('lightweight-text-editor'))`, 8000);
      await ui.expect('JS language extension loaded', `id('lightweight-text-editor').dataset.langLoaded==='javascript'`, 8000);
      await ui.expect('single bottom statusbar', `all('footer,[data-testid="app-statusbar"]').filter(visible).length===1 && all('[data-testid="viewer-inline-status"]').filter(visible).length===0`);

      // Word wrap toggle + more menu (Save As / Auto-save / Excerpt)
      await ui.click(`id('editor-wrap-toggle-btn')`);
      await ui.expect('word wrap toggled on', `id('editor-wrap-toggle-btn').getAttribute('aria-pressed')==='true'`);
      await ui.click(`id('editor-more-menu-btn')`);
      await ui.expect('editor more menu opened', `visible(id('editor-more-menu')) && visible(id('editor-save-as-btn')) && visible(id('editor-autosave-toggle'))`);
      await ui.key('Escape');

      // Verify Ctrl+/ toggles line comment in CodeMirror instead of opening shortcuts cheatsheet!
      await ui.click(`q('.cm-line')`);
      await ui.ctrl('/');
      await ui.expect('Ctrl+/ did not open shortcuts modal', `!visible(id('shortcuts-modal'))`);
      const cmText = await ui.read(`q('.cm-content').textContent`);
      if (!cmText.includes('//')) throw Error(`Expected JS comment after Ctrl+/, got: ${JSON.stringify(cmText)}`);
      ui.steps.push('Ctrl+/ commented the JS line');

      // Edit content & exit back to read-only via button -> DirtyCloseDialog Save -> assert reloaded content
      await ui.click(`id('editor-back-readonly-btn')`);
      await ui.expect('dirty close dialog opened', `visible(id('dirty-close-dialog'))`);
      await assertContrast(ui, 'dirty close save button', `id('dirty-close-save')`);
      await ui.key('Escape');
      await ui.expect('dirty close dialog closed by Escape', `!visible(id('dirty-close-dialog')) && visible(id('lightweight-text-editor'))`);

      await ui.click(`id('editor-back-readonly-btn')`);
      await ui.expect('dirty close dialog reopened', `visible(id('dirty-close-dialog'))`);
      await ui.click(`id('dirty-close-save')`);
      await ui.expect('returned to read-only viewer', `!visible(id('lightweight-text-editor'))`);
      await ui.expect('read-only viewer shows newly saved comment', `(() => (id('log-line-0')?.textContent || '').includes('//'))()`);

      const onDisk = await readFile(filePath, 'utf8');
      if (!onDisk.includes('//')) throw Error(`Expected commented line on disk, got: ${onDisk}`);
      ui.steps.push('disk file verified updated after dirty exit save');

      // Open File menu on a draft:// tab: shows Save/Save As and hides disk reveal/reload
      await ui.ctrl('n');
      await ui.expect('draft editor opened', `visible(id('lightweight-text-editor'))`);
      await ui.click(`q('#root [role=menubar] [role=menuitem]')`);
      await ui.expect('draft File menu exposes Save/Save As and hides disk reveal/reload', `visible(id('file-menu-save-btn')) && visible(id('file-menu-save-as-btn')) && !visible(id('file-menu-reload-btn')) && !visible(id('file-menu-open-default-btn'))`);
    },
  },
  {
    name: 'phase2-notes-canvas',
    checks: ['P2-10:3', 'P2-10:4'],
    async run(ui, app) {
      await enableDarkTheme(ui, app);
      await ui.click(`id('home-open-notes-btn')`);
      await ui.expect('notes canvas mounted', `visible(id('notes-canvas-workspace')) && visible(id('notes-canvas-stage'))`, 8000);
      await ui.expect('single bottom statusbar on canvas', `all('footer,[data-testid="app-statusbar"]').filter(visible).length===1 && all('[data-testid="viewer-inline-status"]').filter(visible).length===0`);
      await ui.click(`id('canvas-more-menu-btn')`);
      await ui.expect('canvas more menu exposes exports', `visible(id('canvas-more-menu')) && visible(id('canvas-export-ovnote-btn')) && visible(id('canvas-export-markdown-btn'))`);
      await ui.key('Escape');

      // Add a text block and verify toolbar Bold & color swatch work without blur uninstalling!
      await ui.click(`id('canvas-add-text-btn')`);
      await ui.expect('text block editor mounted', `visible(id('canvas-block-textarea'))`);
      await ui.type('Important');
      await ui.ctrl('a');
      await ui.click(`id('richtext-fmt-bold')`);
      await ui.expect('bold formatting kept textarea mounted and wrapped text', `visible(id('canvas-block-textarea')) && !!id('canvas-block-textarea').querySelector('b, strong') && (id('canvas-block-textarea').querySelector('b, strong')?.textContent || '').includes('Important')`);
      await ui.click(`id('richtext-fmt-bold')`);
      await ui.expect('second bold click toggled formatting off', `visible(id('canvas-block-textarea')) && !id('canvas-block-textarea').querySelector('b, strong') && (id('canvas-block-textarea').textContent || '').includes('Important')`);
      await ui.click(`id('richtext-fmt-bold')`);
      await ui.expect('third bold click re-wrapped text', `visible(id('canvas-block-textarea')) && !!id('canvas-block-textarea').querySelector('b, strong') && (id('canvas-block-textarea').querySelector('b, strong')?.textContent || '').includes('Important')`);
      await ui.click(`id('richtext-bg-yellow')`);
      await ui.expect('yellow background swatch stayed active', `visible(id('canvas-block-textarea')) && id('richtext-bg-yellow').getAttribute('aria-pressed')==='true'`);
      await ui.key('Escape');
      await ui.expect('rendered rich text shows bold Important', `visible(id('canvas-richtext-rendered')) && text(id('canvas-richtext-rendered')).includes('Important')`);

      // Undo #1 reverts typing/formatting without deleting the text block!
      await ui.click(`id('canvas-undo-btn')`);
      await ui.expect('canvas undo kept block alive instead of deleting it', `all('[data-testid="canvas-block-text"]').length===1`);
      await ui.click(`id('canvas-redo-btn')`);
      await ui.expect('canvas redo restored formatted block text', `visible(id('canvas-richtext-rendered')) && text(id('canvas-richtext-rendered')).includes('Important')`);

      // Verify File menu on note:// tab hides disk actions
      await ui.click(`q('#root [role=menubar] [role=menuitem]')`);
      await ui.expect('canvas File menu hides disk actions', `!visible(id('file-menu-reload-btn')) && !visible(id('file-menu-open-default-btn'))`);
      await ui.key('Escape');

      // Drag a media (audio) block by its title bar to verify P0-4 drag fix!
      const wavDir = join(app.dir, 'p2-media');
      await mkdir(wavDir, { recursive: true });
      const wavBuf = Buffer.alloc(44 + 800);
      wavBuf.write('RIFF', 0);
      wavBuf.writeUInt32LE(36 + 800, 4);
      wavBuf.write('WAVEfmt ', 8);
      wavBuf.writeUInt32LE(16, 16);
      wavBuf.writeUInt16LE(1, 20);
      wavBuf.writeUInt16LE(1, 22);
      wavBuf.writeUInt32LE(8000, 24);
      wavBuf.writeUInt32LE(8000, 28);
      wavBuf.writeUInt16LE(1, 32);
      wavBuf.writeUInt16LE(8, 34);
      wavBuf.write('data', 36);
      wavBuf.writeUInt32LE(800, 40);
      await writeFile(join(wavDir, 'clip.wav'), wavBuf);

      app.pick('pick_file_uris', [app.fixture('p2-media/clip.wav')]);
      await ui.click(`id('canvas-add-media-btn')`);
      await ui.expect('audio block inserted', `visible(id('canvas-block-audio'))`, 8000);

      const beforePos = await ui.read(`(() => { const r = id('canvas-block-audio').getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width) }; })()`);
      await dragBy(app, beforePos.x + 60, beforePos.y + 18, beforePos.x + 180, beforePos.y + 90);
      const afterPos = await ui.read(`(() => { const r = id('canvas-block-audio').getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top) }; })()`);
      if (Math.abs(afterPos.x - beforePos.x) < 40 || Math.abs(afterPos.y - beforePos.y) < 30) {
        throw Error(`Expected audio block drag to move it, got before=${JSON.stringify(beforePos)} after=${JSON.stringify(afterPos)}`);
      }
      ui.steps.push(`audio block dragged from (${beforePos.x},${beforePos.y}) to (${afterPos.x},${afterPos.y})`);

      // Verify sidebar delete requires confirmation (cancel keeps page, confirm removes)
      const firstDelBtn = await ui.read(`(() => {
        const el = q('[data-testid^="notes-delete-page-"]');
        return el ? el.dataset.testid : null;
      })()`);
      if (!firstDelBtn) throw Error('Expected a sidebar page delete button');
      await ui.read(`q('[data-testid="${firstDelBtn}"]').closest('.group').scrollIntoView()`);
      await app.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        ...(await ui.read(`(() => { const r = q('[data-testid="${firstDelBtn}"]').closest('.group').getBoundingClientRect(); return { x: r.left + 20, y: r.top + r.height/2 }; })()`)),
      });
      await ui.click(`id('${firstDelBtn}')`);
      await ui.expect('delete confirm dialog shown', `visible(id('notes-delete-confirm-dialog'))`);
      await assertContrast(ui, 'notes delete confirm button', `id('notes-delete-confirm-btn')`);
      await ui.click(`id('notes-delete-cancel-btn')`);
      await ui.expect('cancel keeps page', `!visible(id('notes-delete-confirm-dialog')) && !!id('${firstDelBtn}')`);

      // In-canvas Ctrl+F search finds blocks and closes cleanly on Escape
      await ui.click(`id('canvas-search-btn')`);
      await ui.expect('canvas search bar opens', `visible(id('canvas-search-bar'))`);
      await ui.type('Canvas');
      await ui.expect('canvas search input receives query', `id('canvas-search-input')?.value === 'Canvas'`);
      await ui.key('Escape');
      await ui.expect('canvas search bar closes on Escape', `!visible(id('canvas-search-bar'))`);

      // Notebook export menu opens via sidebar export button
      const firstExpBtn = await ui.read(`q('[data-testid^="notes-export-notebook-"]')?.dataset.testid`);
      if (!firstExpBtn) throw Error('notebook export button not found');
      await app.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        ...(await ui.read(`(() => { const r = (q('[data-testid="${firstExpBtn}"]').closest('.group') || q('[data-testid="${firstExpBtn}"]')).getBoundingClientRect(); return { x: r.left + 20, y: r.top + r.height/2 }; })()`)),
      });
      await ui.click(`id('${firstExpBtn}')`);
      await ui.expect('notebook export menu opens', `!!q('[data-testid^="notes-export-notebook-menu-"]')`);
      await ui.key('Escape');
      await ui.expect('notebook export menu closes on Escape', `!q('[data-testid^="notes-export-notebook-menu-"]')`);
    },
  },
  {
    name: 'phase2-a11y-dark-chrome',
    checks: ['P2-10:4'],
    async run(ui, app) {
      await enableDarkTheme(ui, app);
      await app.send('Accessibility.enable');
      const assertNamedControls = async (label) => {
        const tree = await app.send('Accessibility.getFullAXTree');
        const bad = tree.nodes.filter(n =>
          !n.ignored &&
          ['button', 'textbox', 'combobox', 'searchbox'].includes(n.role?.value) &&
          !(n.name?.value ?? '').trim()
        );
        if (bad.length) {
          throw Error(`${label}: ${bad.length} unnamed AX control(s): ${bad.slice(0, 5).map(n => n.role?.value).join(', ')}`);
        }
      };

      // Check editor
      await ui.ctrl('n');
      await ui.expect('draft editor mounted', `visible(id('lightweight-text-editor'))`, 8000);
      await assertNamedControls('Editor');

      // Check canvas
      await ui.key('n', 2 | 8); // Ctrl+Shift+N
      await ui.expect('notes canvas mounted', `visible(id('notes-canvas-workspace'))`, 8000);
      await assertNamedControls('Canvas');
      await ui.click(`id('canvas-add-text-btn')`);
      await ui.expect('text block editor open', `visible(id('canvas-block-textarea'))`);
      await assertNamedControls('Canvas RichText editing');
    },
  },
  {
    name: 'phase2-synergy-and-ux-regressions',
    checks: ['P2-10:1', 'P2-10:2', 'P2-10:3', 'P2-10:4'],
    async run(ui, app) {
      await enableDarkTheme(ui, app);
      const workDir = join(app.dir, 'p2-synergy');
      await mkdir(workDir, { recursive: true });
      await mkdir(join(workDir, 'assets'), { recursive: true });
      const storyLines = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}: synergy body`).join('\n') + '\n';
      await writeFile(join(workDir, 'story.txt'), storyLines);
      await writeFile(join(workDir, 'other.txt'), 'other buffer\n');
      const png = Buffer.from([
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D,
        0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00,
        0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
        0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
      ]);
      await writeFile(join(workDir, 'dot.png'), png);
      await writeFile(join(workDir, 'assets', 'pic.png'), png);

      // P1-1: Canvas Page 2 remains excerpt target after switching to a document tab.
      await ui.click(`id('home-open-notes-btn')`);
      await ui.expect('canvas mounted', `visible(id('notes-canvas-workspace'))`, 8000);
      await ui.expect('new page button ready', `!!q('[data-testid^="notes-new-page-"]')`, 8000);
      const newPageBtn = await ui.read(`q('[data-testid^="notes-new-page-"]')?.dataset.testid`);
      await app.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        ...(await ui.read(`(() => { const r = q('[data-testid="${newPageBtn}"]').closest('.group').getBoundingClientRect(); return { x: r.left + 10, y: r.top + r.height/2 }; })()`)),
      });
      await ui.click(`id('${newPageBtn}')`);
      await ui.expect('2 canvas pages created', `all('[data-testid^="notes-page-item-"]').length === 2`);
      const pageIds = await ui.read(`all('[data-testid^="notes-page-item-"]').map(el => el.dataset.testid.replace('notes-page-item-', ''))`);
      const page2Id = pageIds[1];

      // P1-2: Zooming a clean canvas must NOT trigger dirty-close-dialog.
      await ui.click(`q('[aria-label*="Zoom in"], [aria-label*="放大"]')`);
      await ui.ctrl('w');
      await new Promise((r) => setTimeout(r, 200));
      if (await ui.read(`visible(id('dirty-close-dialog'))`)) {
        throw Error('Zooming a clean canvas erroneously triggered dirty-close-dialog');
      }
      ui.steps.push('clean zoomed canvas closed without spurious dirty dialog');
      // Re-open canvas on Page 2 for remaining checks.
      await ui.click(`id('home-open-notes-btn')`);
      await ui.expect('canvas re-opened', `visible(id('notes-canvas-workspace'))`, 8000);
      await ui.click(`id('notes-page-item-${page2Id}')`);
      // Switching pages remounts the stage and its search controller.
      await ui.wait(`id('notes-canvas-stage')?.dataset.fileCanvas === '${page2Id}'`);
      await ui.ctrl('f');
      await ui.expect('Ctrl+F from sidebar opens canvas search', `visible(id('canvas-search-bar'))`);
      await ui.key('Escape');
      await ui.click(`q('#root [role=menubar] [role=menuitem]')`);
      await ui.expect('Canvas File menu shows Save', `visible(id('file-menu-save-btn'))`);
      await ui.key('Escape');
      await ui.click(`all('#root [role=menubar] [role=menuitem]')[1]`);
      const viewMenuText = await ui.read(`q('[data-testid="view-menu-popover"]')?.textContent || ''`);
      if (!/zoom/i.test(viewMenuText)) throw Error('Expected View menu to include Zoom controls on canvas');
      await ui.key('Escape');
      await ui.ctrl('k');
      await ui.expect('palette open on canvas', `visible(id('command-palette'))`);
      await ui.type('zoom');
      const zoomHits = await ui.read(`all('[data-testid="command-palette"] [role="option"]').length`);
      if (zoomHits < 1) throw Error(`Expected canvas zoom commands in CommandPalette, got ${zoomHits}`);
      await ui.key('Escape');

      // P1-6: Block outer container must NOT clip connection ports.
      await ui.click(`id('canvas-add-text-btn')`);
      await ui.expect('text block editor open', `visible(id('canvas-block-textarea'))`);
      const portOverflow = await ui.read(`getComputedStyle(q('[data-testid="canvas-block-text"]')).overflow`);
      if (portOverflow === 'hidden') throw Error('Expected canvas block outer overflow not to clip connection ports');

      // P1-8: RichTextBlock Ctrl+Z after Bold reverts **Hello** -> Hello; double Enter exits empty checklist.
      await ui.type('Hello');
      await ui.ctrl('a');
      await ui.click(`id('richtext-fmt-bold')`);
      await ui.expect('bold wrapped', `!!id('canvas-block-textarea').querySelector('b, strong') && (id('canvas-block-textarea').querySelector('b, strong')?.textContent || '').trim() === 'Hello'`);
      await ui.ctrl('z');
      await ui.expect('Ctrl+Z inside RichText reverted bold', `!id('canvas-block-textarea').querySelector('b, strong') && (id('canvas-block-textarea').textContent || '').trim() === 'Hello'`);
      await ui.ctrl('a');
      await ui.key('Backspace');
      await ui.type('- [ ] ');
      await ui.type('item1');
      await ui.key('Enter');
      await ui.expect('first Enter continues checklist', `id('canvas-block-textarea').querySelectorAll('input[type="checkbox"]').length === 2`);
      await ui.key('Enter');
      await ui.expect('second Enter exits empty checklist', `id('canvas-block-textarea').querySelectorAll('input[type="checkbox"]').length === 1`);
      await ui.key('Escape');

      // P0-2: Duplicate image block (Ctrl+D) and delete original -> surviving copy remains readable (200 OK).
      app.pick('pick_file_uris', [app.fixture('p2-synergy/dot.png')]);
      await ui.click(`id('canvas-add-media-btn')`);
      await ui.expect('image block inserted', `all('[data-testid="canvas-block-image"]').length === 1`, 8000);
      await new Promise((r) => setTimeout(r, 800));
      await ui.read(`id('notes-canvas-stage-root').focus()`);
      await ui.ctrl('d');
      await ui.expect('image duplicated', `all('[data-testid="canvas-block-image"]').length === 2`, 4000);
      await new Promise((r) => setTimeout(r, 800));
      const [firstImgId, secondImgId] = await ui.read(`all('[data-testid="canvas-block-image"]').map(el => el.dataset.blockId)`);
      const origPt = await ui.read(`(() => { const r = q('[data-block-id="${firstImgId}"]').getBoundingClientRect(); return { x: Math.round(r.left + 8), y: Math.round(r.top + 8) }; })()`);
      await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: origPt.x, y: origPt.y, button: 'left', clickCount: 1 });
      await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: origPt.x, y: origPt.y, button: 'left', clickCount: 1 });
      await ui.key('Delete');
      await ui.expect('original deleted', `all('[data-testid="canvas-block-image"]').length === 1`, 4000);
      await new Promise((r) => setTimeout(r, 900));
      const survivingSrc = await ui.read(`q('[data-block-id="${secondImgId}"] img')?.getAttribute('src')`);
      const survivingOk = await ui.read(`fetch(${JSON.stringify(survivingSrc)}).then(r => r.ok && r.status === 200)`);
      if (!survivingOk) throw Error('Surviving duplicated image asset failed after deleting original block');
      ui.steps.push('duplicated image stayed 200 OK after deleting original');

      // Open Explorer, open story.txt, edit line 40, excerpt to Canvas (Page 2!), keep dirty, switch tabs!
      await ui.click(`id('shell-home-btn')`);
      await ui.folder('p2-synergy/');
      await ui.expect('story.txt listed', `!!row('story.txt')`);
      await ui.click(`id('shell-home-btn')`);
      await ui.open('p2-synergy/story.txt');
      await ui.expect('story.txt opened', `text(document.body).includes('Line 1: synergy body')`, 8000);
      await ui.ctrl('e');
      await ui.expect('editor mounted', `visible(id('lightweight-text-editor')) && visible(q('.cm-content'))`, 8000);
      await ui.ctrl('g');
      await ui.wait(`visible(q('.cm-goto-line input')) && active() === q('.cm-goto-line input')`, 'goto input focused');
      await ui.type('40');
      await ui.key('Enter');
      await ui.expect('cursor moved to line 40', `q('[data-testid="app-statusbar"]')?.textContent?.includes('Ln 40,')`);
      await ui.click(`id('editor-more-menu-btn')`);
      await ui.click(`id('editor-excerpt-to-canvas-btn')`);
      await ui.expect('excerpt toast shown', "text(id('lightweight-text-editor')).includes('Sent to canvas')");
      await ui.click(`q('.cm-content')`);
      await ui.type('KEEP_ME_ACROSS_TABS ');

      // P0-1: Open another file tab, return to story.txt editor, verify unsaved edits survived!
      await ui.click(`id('shell-home-btn')`);
      await ui.open('p2-synergy/other.txt');
      await ui.expect('other.txt opened', `text(document.body).includes('other buffer')`, 8000);
      // Click story tab (index 2: canvas=0, explorer=1, story=2, other=3)
      await ui.click(`all('[role="tab"]')[2]`);
      await ui.expect('editor survived tab switch with unsaved edits', `visible(id('lightweight-text-editor')) && q('.cm-content').textContent.includes('KEEP_ME_ACROSS_TABS')`);
      await ui.expect('dirty flag survived tab switch', `q('[data-testid="app-statusbar"]').textContent.includes('Unsaved')`);

      // Rename story.txt -> story.md in Explorer while editor is in background -> verify P1-4, P0-1 language sync & P2 undo persistence!
      await ui.click(`all('[role="tab"]')[1]`);
      await ui.expect('explorer back', `!!row('story.txt')`);
      await ui.click(`row('story.txt')`);
      await ui.key('F2');
      await ui.expect('inline rename active', `visible(id('explorer-inline-rename-input'))`);
      await ui.ctrl('a');
      await ui.type('story.md');
      await ui.key('Enter');
      await ui.expect('renamed to story.md', `!!row('story.md')`);

      // Back to editor: language switched to markdown, cursor back to line 1, save cleanly!
      await ui.click(`all('[role="tab"]')[2]`);
      await ui.expect('background rename updated editor language to markdown', `id('lightweight-text-editor').dataset.langLoaded === 'markdown'`, 5000);
      await ui.ctrl('s');
      await ui.expect('saved cleanly after background rename', `q('[data-testid="app-statusbar"]').textContent.includes('Saved')`, 5000);
      await ui.ctrl('g');
      await ui.wait(`visible(q('.cm-goto-line input')) && active() === q('.cm-goto-line input')`, 'goto input focused');
      await ui.type('1');
      await ui.key('Enter');
      await ui.expect('cursor moved to line 1', `q('[data-testid="app-statusbar"]')?.textContent?.includes('Ln 1,')`);

      // Back to Canvas Page 2: excerpt landed on Page 2 (P1-1), title updated to story.md (P1-4), Jump focuses line 40 in Edit mode (P1-3)!
      await ui.click(`all('[role="tab"]')[0]`);
      await ui.expect('doc_ref landed on Page 2', `visible(id('canvas-block-doc_ref'))`, 5000);
      await ui.expect('doc_ref title synced to story.md', `q('[data-testid="canvas-block-docref-inner"]').textContent.includes('story.md')`);
      // The excerpt can be below the viewport after restoring the zoomed page.
      await ui.hit('excerpt-open-card');
      await ui.click(`id('canvas-docref-jump-btn')`);
      await ui.expect('Jump switched to editor at line 40', `visible(id('lightweight-text-editor')) && q('[data-testid="app-statusbar"]').textContent.includes('Ln 40,')`, 5000);

      // P2: Explorer Ctrl+Z undo survives tab switch & Ctrl+Y redo works!
      await ui.click(`all('[role="tab"]')[1]`);
      await ui.expect('explorer visible', `!!row('story.md')`);
      await ui.ctrl('z');
      await ui.expect('Explorer undo survived tab switch', `!!row('story.txt') && !row('story.md')`, 5000);
      await ui.ctrl('y');
      await ui.expect('Explorer redo restored story.md', `!!row('story.md') && !row('story.txt')`, 5000);

      // P1-7: Ctrl+N inside CodeMirror opens new draft; saving as .md promotes tab & renders relative image cleanly!
      await ui.click(`all('[role="tab"]')[2]`);
      await ui.expect('editor focused', `visible(id('lightweight-text-editor'))`);
      await ui.click(`q('.cm-content')`);
      const tabsBefore = await ui.read(`all('[role="tab"]').length`);
      await ui.ctrl('n');
      await ui.expect('Ctrl+N inside CodeMirror opened new draft', `all('[role="tab"]').length === ${tabsBefore + 1}`, 5000);
      await ui.click(`q('.cm-content')`);
      await ui.type('# Draft');
      await ui.key('Enter');
      await ui.key('Enter');
      await ui.type('![pic](assets/pic.png)');
      await ui.key('Enter');
      app.pick('editor_pick_save_uri', app.fixture('p2-synergy/newdoc.md'));
      await ui.click(`id('editor-save-btn')`);
      await ui.expect('draft promoted and markdown grammar loaded', `id('lightweight-text-editor').dataset.langLoaded === 'markdown'`, 5000);
      await ui.click(`id('editor-md-preview-toggle')`);
      await ui.expect('md split preview image rewritten to asset protocol', `(() => { const s = q('[data-testid="editor-md-preview"] img')?.getAttribute('src') || ''; return s.includes('omniview-asset'); })()`, 5000);
      await ui.click(`q('#root [role=menubar] [role=menuitem]')`);
      await ui.expect('saved draft File menu exposes Reload (UI-10 moved disk actions to context menu)', `visible(id('file-menu-reload-btn'))`);
      await ui.key('Escape');
      await ui.right(`tab('newdoc.md')`);
      await ui.expect('saved draft tab menu exposes Reload, Open Default, Open Containing Folder, and Copy File Path', `visible(id('ctx-reload-file-btn')) && visible(id('ctx-open-default-app-btn')) && visible(id('ctx-copy-path-btn')) && id('file-context-menu').textContent.includes('Open Containing Folder')`);
      await ui.key('Escape');
    },
  },
  {
    name: 'phase2-deep-details-regression',
    checks: ['P2-10:1', 'P2-10:2', 'P2-10:3', 'P2-10:4'],
    async run(ui, app) {
      await enableDarkTheme(ui, app);
      const workDir = join(app.dir, 'p2-deep');
      await rm(workDir, { recursive: true, force: true });
      await mkdir(join(workDir, 'dest'), { recursive: true });
      await writeFile(join(workDir, 'a.txt'), 'CONTENT_A');
      await writeFile(join(workDir, 'b.txt'), 'CONTENT_B');
      await writeFile(join(workDir, 'cutme.txt'), 'CUT_BODY');
      await writeFile(join(workDir, 'doc.md'), '# Heading\r\nBody\r\n', 'utf8');
      await writeFile(join(workDir, 'bad.json'), '{ "broken": }\n', 'utf8');
      const png = Buffer.from([
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D,
        0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00,
        0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
        0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
      ]);
      await writeFile(join(workDir, 'dot.png'), png);

      // 1. Settings -> Editor defaults (wordWrap & autoSave) propagate to newly opened editors
      await ui.ctrl(',');
      await ui.click(`id('settings-category-editor_canvas')`);
      await ui.expect('editor settings visible', `visible(id('settings-editor-section'))`);
      await ui.click(`id('settings-editor-wrap-toggle')`);
      await ui.click(`id('settings-editor-autosave-toggle')`);
      await ui.expect('defaults toggled on', `id('settings-editor-wrap-toggle').checked && id('settings-editor-autosave-toggle').checked`);
      await ui.key('Escape');

      // 2. Explorer P2-24: right-click batch_rename (separator + Enter submit + Ctrl+Z undo), compress_zip & extract menu, and Cut+Paste OS clipboard cleanup
      await ui.folder('p2-deep/');
      await ui.expect('a.txt listed', `!!row('a.txt')`);
      await ui.click(`row('a.txt')`);
      await ui.click(`row('b.txt')`, { modifiers: 2 });
      await ui.right(`row('a.txt')`);
      await ui.expect('batch_rename & compress_zip visible', `visible(id('explorer-context-batch_rename')) && visible(id('explorer-context-compress_zip'))`);
      await ui.click(`id('explorer-context-batch_rename')`);
      await ui.expect('batch rename modal open', `visible(id('explorer-batch-rename-modal'))`);
      await ui.click(`id('batch-rename-numbering-toggle')`);
      await ui.click(`id('batch-rename-num-sep')`);
      await ui.ctrl('a');
      await ui.type('-');
      await ui.key('Enter');
      await ui.expect('batch rename applied via Enter with custom separator', `!visible(id('explorer-batch-rename-modal')) && !!row('a-01.txt') && !!row('b-02.txt')`);
      await ui.ctrl('z');
      await ui.expect('Ctrl+Z undid batch rename', `!!row('a.txt') && !!row('b.txt')`);

      // Compress to ZIP and verify right-click extract options
      await ui.click(`row('a.txt')`);
      await ui.right(`row('a.txt')`);
      await ui.click(`id('explorer-context-compress_zip')`);
      await ui.expect('a.zip created', `!!row('a.zip')`, 5000);
      await ui.right(`row('a.zip')`);
      await ui.expect('extract options visible', `visible(id('explorer-context-extract_here')) && visible(id('explorer-context-extract_to_folder'))`);
      await ui.key('Escape');

      // Cut + Paste into dest/ clears OS CF_HDROP clipboard
      await ui.click(`row('cutme.txt')`);
      const writes = () => app.calls.get('explorer_write_os_file_clipboard') ?? 0;
      const beforeCut = writes();
      await ui.ctrl('x');
      // A row with a lazy URI has to resolve it first. Changing the selection while
      // this is pending intentionally cancels the operation.
      for (let i = 0; writes() === beforeCut; i++) {
        if (i >= 150) throw Error('The selected file was never staged for cutting');
        await sleep(30);
      }
      await ui.right(`row('dest')`);
      await ui.click(`id('explorer-context-paste_into')`);
      await ui.expect('cutme.txt moved out', `!row('cutme.txt')`, 4000);
      if (await readFile(join(workDir, 'dest', 'cutme.txt'), 'utf8') !== 'CUT_BODY' || writes() < beforeCut + 2) {
        throw Error('Missing file contents or clipboard cleanup after moving');
      }

      // 3. Editor: Settings wrap honored, Ctrl+K Markdown link, JSON localized diagnostic, and Reload from Disk .wal cleanup + wrap preservation
      await ui.click(`id('shell-home-btn')`);
      await ui.open('p2-deep/bad.json');
      await ui.expect('bad.json opened', `text(document.body).includes('broken')`, 6000);
      await ui.ctrl('e');
      await ui.expect('editor mounted with saved wrap preference', `visible(id('lightweight-text-editor')) && id('editor-wrap-toggle-btn').getAttribute('aria-pressed') === 'true'`, 6000);
      await ui.expect('JSON diagnostic pill active', `visible(id('editor-diagnostics-pill')) && !id('editor-diagnostics-pill').disabled`, 4000);
      await ui.click(`id('editor-diagnostics-pill')`);
      await ui.expect('localized JSON diagnostic shown', `text(id('editor-diagnostics-panel')).includes('Invalid JSON syntax')`, 3000);

      // Turn auto-save off before testing manual OCC conflict Reload from Disk
      await ui.ctrl(',');
      await ui.click(`id('settings-category-editor_canvas')`);
      await ui.click(`id('settings-editor-autosave-toggle')`);
      await ui.key('Escape');

      await ui.click(`id('shell-home-btn')`);
      await ui.open('p2-deep/doc.md');
      await ui.expect('doc.md opened', `text(document.body).includes('Heading')`, 6000);
      await ui.ctrl('e');
      await ui.expect('markdown editor loaded', `id('lightweight-text-editor')?.dataset.langLoaded === 'markdown'`, 8000);
      await ui.click(`q('.cm-content')`);
      await ui.key('End');
      await ui.ctrl('k');
      await ui.expect('Ctrl+K opens the editor link form, not CommandPalette',
        `!visible(id('command-palette')) && visible(id('editor-fmt-link-popover'))`);
      await ui.hit('editor-fmt-link-text');
      await ui.ctrl('a');
      await ui.type('Guide');
      await ui.hit('editor-fmt-link-url');
      await ui.ctrl('a');
      await ui.type('https://example.org/guide');
      await ui.hit('editor-fmt-link-confirm');
      await ui.expect('the formatted link has the entered destination',
        `text(q('.cm-content [data-ov-link-url="https://example.org/guide"]')) === 'Guide'`);
      await ui.hit('editor-more-menu-btn');
      await ui.hit('editor-live-format-toggle');
      await ui.expect('the Markdown source contains the complete link',
        `q('.cm-content').textContent.includes('[Guide](https://example.org/guide)')`);
      await ui.click(`q('.cm-content')`);
      await new Promise((r) => setTimeout(r, 2700)); // flush recovery .wal
      await writeFile(join(workDir, 'doc.md'), '# Heading\r\nEXTERNAL_DISK\r\n', 'utf8');
      await ui.ctrl('s');
      await ui.expect('OCC conflict modal opened', `visible(id('editor-conflict-modal'))`, 4000);
      await ui.click(`id('editor-conflict-reload-disk')`);
      await ui.expect('reloaded external disk text & preserved wordWrap', `q('.cm-content').textContent.includes('EXTERNAL_DISK') && id('editor-wrap-toggle-btn').getAttribute('aria-pressed') === 'true'`, 4000);
      const allSandboxFiles = await readdir(app.dir, { recursive: true });
      const leftoverWal = allSandboxFiles.filter((f) => f.endsWith('.wal'));
      if (leftoverWal.length > 0) {
        throw Error(`Expected 0 zombie .wal files after Reload from Disk, got: ${JSON.stringify(leftoverWal)}`);
      }

      // 4. Canvas: bare first-line text coloring, partial sub-selection re-coloring (zero raw HTML leak), Ctrl+K inline link, locked text/image blocks, and tag-free search
      await ui.key('n', 2 | 8); // Ctrl+Shift+N -> open notes canvas
      await ui.expect('canvas mounted', `visible(id('notes-canvas-workspace'))`, 8000);
      await ui.click(`id('canvas-add-text-btn')`);
      await ui.expect('text editor open', `visible(id('canvas-block-textarea'))`);
      await ui.type('Hello World ');

      // Select bare first-line "Hello World" and color Red
      await ui.read(`(() => {
        const root = id('canvas-block-textarea');
        const tn = document.createTreeWalker(root, NodeFilter.SHOW_TEXT).nextNode();
        const r = document.createRange();
        r.setStart(tn, 0);
        r.setEnd(tn, 11);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
      })()`);
      await ui.click(`id('richtext-text-color-btn')`);
      await ui.expect('color menu open', `visible(id('richtext-text-color-menu'))`, 2000);
      await ui.read(`all('[data-testid="richtext-text-color-menu"] button')[1]?.click()`);
      await ui.expect('bare first-line wrapped in red color span', `!!q('#root [data-testid="canvas-block-textarea"] span[data-ov-color="red"]')`, 2000);

      // Select ONLY "World" inside Red span and re-color Blue -> must split flat, NEVER leak raw <span data-ov-color> tags!
      await ui.read(`(() => {
        const root = id('canvas-block-textarea');
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let tn;
        while ((tn = walker.nextNode())) {
          const idx = tn.data.indexOf('World');
          if (idx >= 0) {
            const r = document.createRange();
            r.setStart(tn, idx);
            r.setEnd(tn, idx + 5);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(r);
            return true;
          }
        }
      })()`);
      await ui.click(`id('richtext-text-color-btn')`);
      await ui.expect('color menu open 2', `visible(id('richtext-text-color-menu'))`, 2000);
      await ui.read(`all('[data-testid="richtext-text-color-menu"] button')[5]?.click()`);

      // Place caret at end, Ctrl+K inline link, center-align line
      await ui.read(`(() => {
        const root = id('canvas-block-textarea');
        const sel = window.getSelection();
        const r = document.createRange();
        r.selectNodeContents(root);
        r.collapse(false);
        sel.removeAllRanges();
        sel.addRange(r);
      })()`);
      await ui.ctrl('k');
      await ui.expect('inline link popover opened without palette', `visible(id('canvas-inline-link-popover')) && !visible(id('command-palette'))`, 3000);
      await ui.expect('url input focused', `active() === id('canvas-inline-link-url')`, 2000);
      await ui.type('example.com');
      await ui.key('Enter');
      await ui.click(`id('richtext-align-btn')`);
      await ui.click(`id('richtext-align-center')`);
      await ui.key('Escape');
      await ui.expect('rendered rich text clean with zero raw HTML tags', `visible(id('canvas-richtext-rendered')) && !text(id('canvas-richtext-rendered')).includes('<span') && !text(id('canvas-richtext-rendered')).includes('<div')`, 3000);
      await ui.expect('rendered inline link has https://example.com', `q('[data-testid="canvas-richtext-rendered"] a')?.getAttribute('href') === 'https://example.com'`, 2000);

      // Lock text block -> verify click & double-click do NOT enter edit mode
      const txtBox = await ui.read(`(() => { const r = q('[data-testid="canvas-block-text"]').getBoundingClientRect(); return { x: Math.round(r.left + 14), y: Math.round(r.top + r.height / 2) }; })()`);
      await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...txtBox });
      await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...txtBox, button: 'right', clickCount: 1 });
      await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...txtBox, button: 'right', clickCount: 1 });
      await ui.expect('block context menu open', `!!q('[role="menu"]')`, 3000);
      await ui.read(`all('[role="menuitem"]').find(el => el.textContent.trim() === 'Lock position')?.click()`);
      await ui.expect('text lock badge visible', `!!q('[data-testid="canvas-block-text"] [data-testid="canvas-block-lock-badge"]')`, 3000);
      await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...txtBox, button: 'left', clickCount: 1 });
      await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...txtBox, button: 'left', clickCount: 1 });
      await new Promise((r) => setTimeout(r, 120));
      if (await ui.read(`visible(id('canvas-block-textarea'))`)) {
        throw Error('Locked text block unexpectedly entered edit mode');
      }

      // Locked images disallow rotation. Unlock, rotate, and re-lock the same image.
      app.pick('pick_file_uris', [app.fixture('p2-deep/dot.png')]);
      await ui.click(`id('canvas-add-media-btn')`);
      await lockSquareImage(ui);
      await ui.expect('locked image cannot rotate', `!id('canvas-image-rotate-btn')`);
      await ui.right(`id('canvas-block-image')`);
      await ui.hit('ctx-viewer-canvas-block-lock');
      await ui.hit('canvas-image-rotate-btn');
      await ui.expect('unlocked image rotates',
        `id('canvas-block-image').querySelector('img')?.style.transform === 'rotate(90deg)'`);
      await lockSquareImage(ui);
      await ui.expect('re-locking preserves rotation',
        `id('canvas-block-image').querySelector('img')?.style.transform === 'rotate(90deg)' &&
          !!q('[data-testid="canvas-block-image"] [data-testid="canvas-block-lock-badge"]')`);

      // Flush canvas save & verify Notebook Search finds text, not the names of its formats.
      await ui.ctrl('s');
      await new Promise((r) => setTimeout(r, 350));
      await ui.click(`id('notes-notebook-search-input')`);
      await ui.type('paragraph');
      await new Promise((r) => setTimeout(r, 350));
      if ((await ui.read(`all('[data-testid="notes-notebook-search-hit"]').length`)) !== 0) {
        throw Error('Notebook search matched the name of a format');
      }
      await ui.ctrl('a');
      await ui.type('Hello World');
      await ui.expect('clean search hit found', `all('[data-testid="notes-notebook-search-hit"]').length === 1`, 4000);
      const hitText = await ui.read(`text(q('[data-testid="notes-notebook-search-hit"]'))`);
      if (hitText.includes('<div') || hitText.includes('<span')) {
        throw Error(`Search snippet leaked internal HTML tags: ${JSON.stringify(hitText)}`);
      }
    },
  },
  {
    name: 'phase2-roundtrips-i18n-and-corner-cases',
    checks: ['P2-10:1', 'P2-10:2', 'P2-10:3', 'P2-10:4'],
    async run(ui, app) {
      await enableDarkTheme(ui, app);
      const workDir = join(app.dir, 'p2-corner');
      await rm(workDir, { recursive: true, force: true });
      await mkdir(workDir, { recursive: true });
      await writeFile(join(workDir, 'item_1.txt'), 'BODY_ONE', 'utf8');
      await writeFile(join(workDir, 'item_2.txt'), 'BODY_TWO', 'utf8');
      await writeFile(join(workDir, 'raw.json'), '{"b":1,"a":2}', 'utf8');
      await writeFile(join(workDir, 'corrupt.ovnote'), 'NOT_A_VALID_ZIP_ARCHIVE', 'utf8');
      const png = Buffer.from([
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D,
        0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00,
        0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
        0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
      ]);
      await writeFile(join(workDir, 'dot.png'), png);

      // 1. Explorer: 2-phase collision-safe chain batch rename (item_1.txt -> item_2.txt, item_2.txt -> item_3.txt) + Undo + Redo + ZIP extract_to_folder byte check
      await ui.folder('p2-corner/');
      await ui.expect('item_1.txt & item_2.txt listed', `!!row('item_1.txt') && !!row('item_2.txt')`);
      await ui.click(`row('item_1.txt')`);
      await ui.click(`row('item_2.txt')`, { modifiers: 2 });
      await ui.right(`row('item_1.txt')`);
      await ui.click(`id('explorer-context-batch_rename')`);
      await ui.expect('batch rename modal open', `visible(id('explorer-batch-rename-modal'))`);
      await ui.click(`q('[data-testid="explorer-batch-rename-modal"] input[type="checkbox"]')`); // Regex ON
      await ui.click(`id('batch-rename-find')`);
      await ui.type('_\\d+');
      await ui.click(`id('batch-rename-numbering-toggle')`);
      await ui.expect('numbering inputs mounted', `visible(id('batch-rename-num-start')) && visible(id('batch-rename-num-pad'))`);
      // Set start=2, pad=1 -> item_1.txt -> item_2.txt, item_2.txt -> item_3.txt (direct sibling collision chain!)
      await ui.read(`(() => {
        const setNum = (el, val) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(el, String(val));
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        setNum(id('batch-rename-num-start'), 2);
        setNum(id('batch-rename-num-pad'), 1);
      })()`);
      await ui.expect(
        'batch rename preview shows exact item_2.txt & item_3.txt chain',
        `id('batch-rename-num-start').value === '2' && id('batch-rename-num-pad').value === '1' && text(id('explorer-batch-rename-modal')).includes('item_2.txt') && text(id('explorer-batch-rename-modal')).includes('item_3.txt')`,
        3000,
      );
      await ui.click(`id('batch-rename-apply-btn')`);
      await ui.expect(
        '2-phase chain rename completed',
        `!visible(id('explorer-batch-rename-modal')) && visible(id('explorer-file-op-notice')) && !row('item_1.txt') && !!row('item_2.txt') && !!row('item_3.txt')`,
        5000,
      );
      if ((await readFile(join(workDir, 'item_2.txt'), 'utf8')) !== 'BODY_ONE') throw Error('2-phase rename clobbered item_2.txt');
      if ((await readFile(join(workDir, 'item_3.txt'), 'utf8')) !== 'BODY_TWO') throw Error('2-phase rename clobbered item_3.txt');

      // Undo & Redo 2-phase chain rename without collision
      await ui.ctrl('z');
      await ui.expect('undo restored item_1 & item_2', `!!row('item_1.txt') && !!row('item_2.txt') && !row('item_3.txt')`, 5000);
      if ((await readFile(join(workDir, 'item_1.txt'), 'utf8')) !== 'BODY_ONE') throw Error('undo corrupted item_1.txt');
      if ((await readFile(join(workDir, 'item_2.txt'), 'utf8')) !== 'BODY_TWO') throw Error('undo corrupted item_2.txt');
      await ui.ctrl('y');
      await ui.expect('redo re-applied item_2 & item_3', `!row('item_1.txt') && !!row('item_2.txt') && !!row('item_3.txt')`, 5000);

      // Compress item_2.txt -> item_2.zip, then Extract to folder -> item_2/item_2.txt
      await ui.click(`row('item_2.txt')`);
      await ui.right(`row('item_2.txt')`);
      await ui.click(`id('explorer-context-compress_zip')`);
      await ui.expect(
        'item_2.zip created',
        `all('[data-testid="explorer-item"]').length === 6 && !!row('item_2.zip') && (text(id('explorer-file-op-notice')) || '').includes('item_2.zip')`,
        5000,
      );
      await ui.right(`row('item_2.zip')`);
      await ui.click(`id('explorer-context-extract_to_folder')`);
      await ui.expect(
        'extracted folder item_2 created',
        `all('[data-testid="explorer-item"]').length === 7 && (text(id('explorer-file-op-notice')) || '').includes('item_2')`,
        5000,
      );
      if ((await readFile(join(workDir, 'item_2', 'item_2.txt'), 'utf8')) !== 'BODY_ONE') {
        throw Error('Extracted ZIP content mismatch');
      }

      // 2. Editor: JSON Format + UTF-8 BOM encoding write verification
      await ui.click(`id('shell-home-btn')`);
      await ui.open('p2-corner/raw.json');
      await ui.expect('raw.json loaded', `text(document.body).includes('"b"')`, 6000);
      await ui.ctrl('e');
      await ui.expect('json editor mounted', `id('lightweight-text-editor')?.dataset.langLoaded === 'json'`, 8000);
      await ui.right(`q('.cm-content')`);
      await ui.click(`id('editor-ctx-format-json')`);
      await ui.expect('JSON pretty-formatted across multiple lines', `q('.cm-content').textContent.includes('  "b": 1,  "a": 2')`, 3000);
      await ui.read(`(() => {
        const sel = id('editor-encoding-select');
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        setter.call(sel, 'utf8_bom');
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await ui.ctrl('s');
      await ui.expect('saved JSON with UTF-8 BOM', `q('[data-testid="app-statusbar"]').textContent.includes('Saved')`, 4000);
      const rawBuf = await readFile(join(workDir, 'raw.json'));
      if (rawBuf[0] !== 0xef || rawBuf[1] !== 0xbb || rawBuf[2] !== 0xbf) {
        throw Error(`Expected UTF-8 BOM bytes EF BB BF, got: ${rawBuf.subarray(0, 3).toString('hex')}`);
      }

      // 3. Canvas: Save-to-File (.txt) tag cleanliness, Page Trash & Restore, Corrupt .ovnote rejection, and Full .ovnote Export/Import round-trip
      await ui.key('n', 2 | 8);
      await ui.expect('canvas mounted', `visible(id('notes-canvas-workspace'))`, 8000);
      await ui.click(`id('canvas-add-text-btn')`);
      await ui.expect('text editor open', `visible(id('canvas-block-textarea'))`);
      await ui.type('ExportCleanSentence');
      await ui.ctrl('a');
      await ui.click(`id('richtext-text-color-btn')`);
      await ui.read(`all('[data-testid="richtext-text-color-menu"] button')[1]?.click()`);
      await ui.click(`id('richtext-align-btn')`);
      await ui.click(`id('richtext-align-center')`);
      await ui.key('Escape');
      await ui.expect('formatted text block rendered', `visible(id('canvas-richtext-rendered'))`);

      // Save text block to .txt -> must NOT contain <div data-ov-align> or <span data-ov-color>!
      app.pick('editor_pick_save_uri', app.fixture('p2-corner/exported_note.txt'));
      await ui.right(`id('canvas-block-text')`);
      await ui.click(`find('[role="menuitem"]', 'Save to File')`);
      await ui.expect('exported_note.txt opened in editor', `visible(id('lightweight-text-editor'))`, 6000);
      const exportedTxt = await readFile(join(workDir, 'exported_note.txt'), 'utf8');
      if (exportedTxt.includes('<div') || exportedTxt.includes('<span') || !exportedTxt.includes('ExportCleanSentence')) {
        throw Error(`Save to File (.txt) leaked internal markup: ${JSON.stringify(exportedTxt)}`);
      }

      // Return to canvas tab, insert locked image, flush save
      await ui.click(`tab('Untitled Canvas')`);
      await ui.expect('back on canvas', `visible(id('notes-canvas-workspace'))`, 4000);
      app.pick('pick_file_uris', [app.fixture('p2-corner/dot.png')]);
      await ui.click(`id('canvas-add-media-btn')`);
      await lockSquareImage(ui);
      await ui.ctrl('s');
      await new Promise((r) => setTimeout(r, 350));

      // Create Page 2, delete Page 1 -> restore Page 1 from Trash modal
      const origPageId = await ui.read(`q('[data-testid^="notes-page-item-"]').dataset.testid.replace('notes-page-item-', '')`);
      await ui.click(`id('notes-pages-add-btn')`);
      await ui.expect('2 pages exist', `all('[data-testid^="notes-page-item-"]').length === 2`, 4000);
      await app.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        ...(await ui.read(`(() => { const r = id('notes-page-item-${origPageId}').closest('.group').getBoundingClientRect(); return { x: r.left + 16, y: r.top + r.height / 2 }; })()`)),
      });
      await ui.click(`id('notes-delete-page-${origPageId}')`);
      await ui.expect('delete confirm open', `visible(id('notes-delete-confirm-dialog'))`);
      await ui.click(`id('notes-delete-confirm-btn')`);
      await ui.expect('page 1 moved to trash', `all('[data-testid^="notes-page-item-"]').length === 1`, 4000);
      await ui.click(`id('notes-trash-open-btn')`);
      await ui.expect('restore button visible in trash', `visible(id('notes-trash-restore-${origPageId}'))`, 4000);
      await ui.click(`id('notes-trash-restore-${origPageId}')`);
      await ui.expect('restored item removed from trash modal', `!visible(id('notes-trash-restore-${origPageId}'))`, 4000);
      await ui.key('Escape');
      await ui.expect('trash modal closed & page 1 restored with locked image', `!visible(id('notes-trash-modal')) && all('[data-testid^="notes-page-item-"]').length === 2 && visible(id('canvas-block-image')) && !!id('canvas-block-lock-badge')`, 5000);

      // Export notebook to Markdown dir -> exported .md must contain clean Markdown without internal data-ov-* wrappers!
      const mdOutDir = join(workDir, 'md-export');
      await mkdir(mdOutDir, { recursive: true });
      const expBtn = await ui.read(`q('[data-testid^="notes-export-notebook-"]')?.dataset.testid`);
      await ui.click(`id('${expBtn}')`);
      app.pick('pick_directory_uri', app.fixture('p2-corner/md-export/'));
      await ui.click(`q('[data-testid^="notes-export-notebook-md-"]')`);
      await ui.expect('markdown export succeeded', `visible(id('notes-workspace-notice'))`, 6000);
      const mdSubDirs = await readdir(mdOutDir);
      const mdFiles = (await readdir(join(mdOutDir, mdSubDirs[0]), { withFileTypes: true }))
        .filter((d) => d.isFile() && d.name.endsWith('.md'));
      const mdCombined = (
        await Promise.all(mdFiles.map((f) => readFile(join(mdOutDir, mdSubDirs[0], f.name), 'utf8')))
      ).join('\n');
      if (!mdCombined.includes('ExportCleanSentence') || mdCombined.includes('data-ov-')) {
        throw Error(`Markdown export leaked internal data-ov-* markup: ${JSON.stringify(mdCombined)}`);
      }

      // Export notebook to .ovnote, reject corrupt .ovnote without creating partial notebook, then import valid .ovnote
      await ui.click(`id('${expBtn}')`);
      app.pick('notes_pick_export_ovnote_uri', app.fixture('p2-corner/roundtrip.ovnote'));
      await ui.click(`q('[data-testid^="notes-export-notebook-ovnote-"]')`);
      await ui.expect('ovnote export succeeded', `visible(id('notes-workspace-notice'))`, 6000);

      app.pick('pick_file_uri', app.fixture('p2-corner/corrupt.ovnote'));
      await ui.click(`id('notes-import-ovnote-btn')`);
      await ui.expect('corrupt ovnote shows error alert without partial notebook', `!!q('#root [data-testid="notes-canvas-workspace"] [role="alert"]') && !q('[data-testid="notes-sidebar-tree"] select')`, 4000);

      app.pick('pick_file_uri', app.fixture('p2-corner/roundtrip.ovnote'));
      await ui.click(`id('notes-import-ovnote-btn')`);
      await ui.expect('valid ovnote imported as 2nd notebook', `visible(id('notes-workspace-notice')) && !!q('[data-testid="notes-sidebar-tree"] select')`, 6000);

      // 4. Switch to German (de) at narrow 760x600 viewport -> assert zero horizontal window overflow
      await ui.ctrl(',');
      await ui.click(`id('settings-category-appearance')`);
      await ui.read(`(() => {
        const sel = id('settings-language-select');
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        setter.call(sel, 'de');
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await ui.expect('German locale active', `document.documentElement.lang === 'de'`, 3000);
      await ui.key('Escape');
      await app.send('Emulation.setDeviceMetricsOverride', { width: 760, height: 600, deviceScaleFactor: 1, mobile: false });
      await new Promise((r) => setTimeout(r, 150));
      await ui.expect('no horizontal overflow on Canvas in German at 760px', `document.documentElement.scrollWidth <= innerWidth`, 2000);
      await app.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    },
  },
];
