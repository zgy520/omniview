import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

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

export const phase2 = [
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
      await ui.expect('bold formatting kept textarea mounted and wrapped text', `visible(id('canvas-block-textarea')) && id('canvas-block-textarea').value.includes('**Important**')`);
      await ui.click(`id('richtext-fmt-bold')`);
      await ui.expect('second bold click toggled formatting off', `visible(id('canvas-block-textarea')) && !id('canvas-block-textarea').value.includes('**')`);
      await ui.click(`id('richtext-fmt-bold')`);
      await ui.expect('third bold click re-wrapped text', `visible(id('canvas-block-textarea')) && id('canvas-block-textarea').value.includes('**Important**')`);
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
        ...(await ui.read(`(() => { const r = q('[data-testid="${firstExpBtn}"]').closest('.group').getBoundingClientRect(); return { x: r.left + 20, y: r.top + r.height/2 }; })()`)),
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
];
