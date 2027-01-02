import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { line, marked, noteOf, noteRuns, noteText } from '../noteText.mjs';
import { join } from 'node:path';
import { root } from '../support/app.mjs';

const CLIP = 'application/x-omniview-canvas+json';
const saveStatus = "text(id('canvas-save-status'))";
const generated = name => join(root, 'tests/.generated/e2e', name);

/** Presses at one screen point and releases at another, with real hit testing on the way. */
async function drag(app, from, to, modifiers = 0) {
  const mouse = (type, p, buttons) => app.send('Input.dispatchMouseEvent', {
    type, x: p.x, y: p.y, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: 1, modifiers,
  });
  await mouse('mouseMoved', from, 0);
  await mouse('mousePressed', from, 1);
  for (let i = 1; i <= 6; i++) {
    await mouse('mouseMoved', { x: from.x + ((to.x - from.x) * i) / 6, y: from.y + ((to.y - from.y) * i) / 6 }, 1);
  }
  await mouse('mouseReleased', to, 0);
}

export async function openCanvas(ui) {
  await ui.click(`id('home-open-notes-btn')`);
  await ui.wait(`visible(id('notes-canvas-stage')) && !!q('[data-testid^="notes-page-item-"]')`);
  const box = await ui.read(`(() => { const r = id('notes-canvas-stage').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`);
  return (x, y) => ({ x: box.x + x, y: box.y + y });
}

const boxOf = expr => `(() => { const e = ${expr}; return { x: e.offsetLeft, y: e.offsetTop, w: e.offsetWidth, h: e.offsetHeight }; })()`;

export async function shape(ui, app, kind, from, to, modifiers) {
  await ui.click(`id('canvas-shape-${kind}-btn')`);
  await drag(app, from, to, modifiers);
  await ui.wait(`!!q('[data-shape-kind="${kind}"]')`);
}

/** Copies or cuts through the page's own handlers without touching the system clipboard. */
const copy = (ui, type) => ui.read(`(() => {
  const data = new DataTransfer();
  id('notes-canvas-stage-root').focus();
  id('notes-canvas-stage-root').dispatchEvent(new ClipboardEvent('${type}', { bubbles: true, cancelable: true, clipboardData: data }));
  window.qaClip = { clip: data.getData('${CLIP}'), text: data.getData('text/plain') };
  return window.qaClip.text;
})()`);
const paste = ui => ui.read(`(() => {
  const data = new DataTransfer();
  data.setData('${CLIP}', window.qaClip.clip);
  data.setData('text/plain', window.qaClip.text);
  id('notes-canvas-stage-root').focus();
  id('notes-canvas-stage-root').dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
})()`);

async function importPicture(ui, app) {
  await ui.read(`(() => { window.qaMade = null; const c = document.createElement('canvas'); c.width = 400; c.height = 200;
    const g = c.getContext('2d'); g.fillStyle = '#ff0000'; g.fillRect(0, 0, 200, 200); g.fillStyle = '#0000ff'; g.fillRect(200, 0, 200, 200);
    window.qaMade = c.toDataURL('image/png'); })()`);
  const data = await ui.read('window.qaMade');
  await writeFile(join(app.dir, 'halves.png'), Buffer.from(data.split(',')[1], 'base64'));
  app.pick('pick_file_uris', [app.fixture('halves.png')]);
  await ui.click(`id('canvas-add-media-btn')`);
  await ui.wait(`painted(q('img', id('canvas-block-image'))) && ${boxOf(`id('canvas-block-image')`)}.w === 400`);
}

export const canvas = [
  {
    name: 'phase2-canvas-lock-and-style',
    checks: ['P2-35:10', 'P2-35:11'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await shape(ui, app, 'rect', at(88, 96), at(248, 192));
      await ui.hit('canvas-style-color-red');
      await ui.hit('canvas-style-filled');
      const shapes = "all('[data-testid=canvas-block-shape]')";
      const paint = `${shapes}.map(b => {
        const el = q('[data-shape-kind] svg > :first-child', b);
        return [el.getAttribute('stroke'), el.getAttribute('fill')];
      })`;
      await shape(ui, app, 'ellipse', at(360, 200), at(512, 304));
      await ui.double(`${shapes}[1]`);
      await ui.type('保留文字');
      await ui.key('Escape');
      await ui.expect('the two shapes start with different paint',
        `(() => { const [a, b] = ${paint}; return a[0] !== b[0] && a[1] !== b[1]; })()`);
      const source = await ui.read(`(${paint})[0]`);
      await ui.right(`${shapes}[0]`);
      await ui.hit('ctx-viewer-canvas-block-copy-style');
      await ui.right(`${shapes}[1]`);
      await ui.hit('ctx-viewer-canvas-block-paste-style');
      await ui.expect('style transfer preserves text and geometry', `(() => {
        const b = ${shapes}[1];
        return (${paint}).every(p => JSON.stringify(p) === '${JSON.stringify(source)}') && text(b) === '保留文字'
          && b.offsetLeft === 360 && b.offsetWidth === 152;
      })()`);
      await ui.hit('canvas-add-text-btn');
      await ui.wait("active() === id('canvas-block-textarea')");
      await ui.type('不能移动');
      await ui.key('Escape');
      const note = "id('canvas-block-text')";
      const pos = await ui.read(boxOf(note));
      await ui.right(note);
      await ui.hit('ctx-viewer-canvas-block-lock');
      await ui.wait("!!id('canvas-block-lock-badge')");
      await ui.right(note);
      await ui.expect('locked text has no edit or delete action',
        "visible(id('ctx-viewer-canvas-block-lock')) && !id('ctx-viewer-canvas-block-edit') && !id('ctx-viewer-canvas-block-delete')");
      await ui.key('Escape');
      await ui.hit('canvas-insert-space-toggle');
      const startY = await ui.read(`${shapes}[0].offsetTop`);
      await drag(app, at(40, 64), at(40, 112));
      await ui.expect('space moves the upper shape but skips locked text',
        `${shapes}[0].offsetTop === ${startY + 48} && ${note}.offsetTop === ${pos.y}`);
      await ui.ctrl('z');
      await ui.expect('undo inserted space', `${shapes}[0].offsetTop === ${startY}`);
      await ui.hit('canvas-tool-select-btn');
      await ui.ctrl('a');
      await ui.right(`${shapes}[0]`);
      await ui.hit('ctx-viewer-canvas-block-delete');
      await ui.expect('only the locked block survives mixed deletion',
        `${shapes}.length === 0 && text(${note}).includes('不能移动') && !!id('canvas-block-lock-badge')`);
      await ui.ctrl('z');
      await ui.expect('undo restores both shapes', `${shapes}.length === 2 && text(${shapes}[1]) === '保留文字'`);
    },
  },
  {
    name: 'phase2-canvas-picture-lightbox',
    checks: ['P2-07:2', 'P2-35:7'],
    async run(ui, app) {
      await openCanvas(ui);
      await importPicture(ui, app);
      const original = await readFile(join(app.dir, 'halves.png'));
      await ui.hit('canvas-image-caption-input');
      await ui.type('左右两色');
      await ui.hit('canvas-image-rotate-btn');
      const rotated = `(() => { const img = q('img', id('canvas-block-image'));
        return painted(img) && img.style.transform === 'rotate(90deg)' && img.alt === '左右两色'; })()`;
      await ui.expect('card rotates the image and retains the caption', rotated);
      await ui.double("q('img', id('canvas-block-image'))");
      await ui.expect('lightbox keeps rotation, caption and close focus', `(() => {
        const box = id('canvas-image-lightbox'), img = q('img', box);
        return visible(box) && painted(img) && img.style.transform === 'rotate(90deg)'
          && text(box).includes('左右两色') && active() === id('canvas-lightbox-close-btn');
      })()`);
      await ui.key('Escape');
      await ui.expect('Escape dismisses the lightbox', "!id('canvas-image-lightbox')");
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved')`);
      await ui.restart();
      await ui.expect('rotated image and caption reopen', rotated, 12000);
      if (!original.equals(await readFile(join(app.dir, 'halves.png')))) throw Error('Source image changed');
      ui.steps.push('source PNG is byte-identical');
    },
  },
  {
    name: 'phase2-canvas-link-and-mixed-find',
    checks: ['P2-07:3', 'P2-12:3'],
    async run(ui, app) {
      await openCanvas(ui);
      await ui.hit('canvas-add-link-btn');
      await ui.wait("active() === id('canvas-link-url-input')");
      await ui.type('file:///invalid');
      await ui.key('Enter');
      await ui.expect('non-web address rejected without closing the form',
        "visible(id('canvas-link-url-error')) && !id('canvas-link-open-btn')");
      await ui.ctrl('a');
      await ui.type('https://example.test/guide');
      await ui.hit('canvas-link-title-input');
      await ui.type('FindMe 资料');
      await ui.key('Enter');
      await ui.expect('corrected address appears in the card',
        "text(id('canvas-block-link')).includes('https://example.test/guide') && !!id('canvas-link-open-btn')");
      const center = await ui.point("id('notes-canvas-stage')");
      for (const kind of ['table', 'text']) {
        await app.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...center, deltaX: 0, deltaY: 2200 });
        await ui.wait("!id('canvas-block-link') && !id('canvas-block-table')");
        await ui.hit(`canvas-add-${kind}-btn`);
        await ui.wait(`active() === id('${kind === 'text' ? 'canvas-block-textarea' : 'canvas-table-cell-0-0'}')`);
        await ui.type('FindMe ' + kind);
        await ui.key('Escape');
      }
      await ui.ctrl('f');
      await ui.wait("active() === id('canvas-search-input')");
      await ui.type('findme');
      for (const [kind, index, modifier] of [['link', 1], ['table', 2, 0], ['text', 3, 0], ['link', 1, 0], ['text', 3, 8]]) {
        if (modifier !== undefined) await ui.key('Enter', modifier);
        await ui.expect(`find and center ${kind} (${index}/3)`, `(() => {
          const b = q('[data-search-match=active]'), stage = id('notes-canvas-stage').getBoundingClientRect();
          if (!b || b !== id('canvas-block-${kind}') || text(id('canvas-search-count')) !== '${index} / 3') return false;
          const r = b.getBoundingClientRect();
          return Math.hypot(r.x + r.width / 2 - stage.x - stage.width / 2, r.y + r.height / 2 - stage.y - stage.height / 2) < 3;
        })()`);
      }
      await ui.key('Escape');
      await ui.expect('Escape clears highlight and returns focus to the canvas',
        "active() === id('notes-canvas-stage-root') && !q('[data-search-match=active]')");
    },
  },
  {
    name: 'phase2-canvas-align-distribute',
    checks: ['P2-21:3', 'P2-17:4'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await shape(ui, app, 'rect', at(80, 80), at(176, 144));
      await shape(ui, app, 'ellipse', at(240, 200), at(368, 280));
      await shape(ui, app, 'diamond', at(560, 448), at(720, 544));
      const positions = `all('[data-testid=canvas-block-shape]').map(b => [b.offsetLeft, b.offsetTop, b.offsetWidth, b.offsetHeight])`;
      const initial = await ui.read(positions);
      const restored = `JSON.stringify(${positions}) === '${JSON.stringify(initial)}'`;
      for (const [action, axis, factor] of [
        ['align-left', 0, 0], ['align-center', 0, 0.5], ['align-right', 0, 1],
        ['align-top', 1, 0], ['align-middle', 1, 0.5], ['align-bottom', 1, 1],
        ['dist-h', 0], ['dist-v', 1],
      ]) {
        await ui.ctrl('a');
        await ui.hit(`canvas-${action}-btn`);
        const check = factor === undefined
          ? `a[0] === start[0][axis] && a[2] === start[2][axis] && a[1]-a[0]-size[0] === a[2]-a[1]-size[1]`
          : `new Set(a.map((v, i) => v + size[i] * ${factor})).size === 1`;
        await ui.expect(`${action} preserves sizes and the other axis`, `(() => {
          const blocks = ${positions}, start = ${JSON.stringify(initial)}, axis = ${axis};
          const a = blocks.map(b => b[axis]), size = blocks.map(b => b[axis + 2]);
          return blocks.length === 3 && blocks.every((b, i) => b.every((v, j) => j === axis || v === start[i][j])) && ${check};
        })()`);
        await ui.ctrl('z');
        await ui.expect(`one undo restores all three after ${action}`, restored);
      }
    },
  },
  {
    name: 'phase2-canvas-resize-grips',
    checks: ['P2-35:3', 'P2-06:2'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await shape(ui, app, 'rect', at(240, 160), at(432, 288));
      const box = boxOf("id('canvas-block-shape')");
      for (const side of ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw']) {
        await ui.hit('canvas-block-shape');
        // The four side midpoints are reserved for connector ports.
        const from = await ui.wait(`(() => {
          const grip = id('canvas-resize-${side}') ?? (${side === 'se'} && id('canvas-block-resize'));
          if (!grip) return;
          const r = grip.getBoundingClientRect();
          const x = r.left + r.width * (r.width > 24 ? 0.25 : 0.5);
          const y = r.top + r.height * (r.height > 24 ? 0.25 : 0.5);
          if (grip.contains(document.elementFromPoint(x,y))) return {x, y};
        })()`, `reachable ${side} grip`);
        const dx = side.includes('w') ? -32 : side.includes('e') ? 32 : 0;
        const dy = side.includes('n') ? -24 : side.includes('s') ? 24 : 0;
        await drag(app, from, { x: from.x + dx, y: from.y + dy });
        await ui.expect(`${side} moves only the dragged edges`, `(() => {
          const b = ${box};
          return b.x === ${240 + Math.min(0, dx)} && b.y === ${160 + Math.min(0, dy)}
            && b.w === ${192 + Math.abs(dx)} && b.h === ${128 + Math.abs(dy)} && !id('canvas-edge-path');
        })()`);
        await ui.ctrl('z');
        await ui.expect(`undo ${side}`, `JSON.stringify(${box}) === '{"x":240,"y":160,"w":192,"h":128}'`);
      }
    },
  },
  {
    name: 'phase2-canvas-table-focus-clearance',
    checks: ['P2-35:4', 'P2-35:6'],
    async run(ui, app) {
      await app.send('Emulation.setDeviceMetricsOverride', { width: 720, height: 560, deviceScaleFactor: 1, mobile: false });
      await openCanvas(ui);
      await ui.hit('canvas-add-table-btn');
      await ui.wait("active() === id('canvas-table-cell-0-0')");
      const position = "({x:id('canvas-block-table').offsetLeft,y:id('canvas-block-table').offsetTop})";
      const start = await ui.read(position);
      for (let row = 0; row < 6; row++) {
        if (row) await ui.key('Enter');
        const cell = `id('canvas-table-cell-${row}-0')`;
        // Check before click helpers have a chance to call scrollIntoView.
        await ui.expect(`focused row ${row} is exposed`, `(() => {
          const e = ${cell};
          if (!e || active() !== e) return false;
          const r = e.getBoundingClientRect();
          return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === e;
        })()`);
        await ui.type('行' + row);
        await ui.click(cell);
        await ui.expect('click stays in the cell without activating pan',
          `active() === ${cell} && active().value === '行${row}' && id('canvas-tool-pan-btn').ariaPressed === 'false'`);
      }
      await ui.expect('only the viewport moved', `${position}.x === ${start.x} && ${position}.y === ${start.y}`);
    },
  },
  {
    name: 'phase2-canvas-table-paste-undo',
    checks: ['P2-16:1', 'P2-43:1'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      for (const type of ['mousePressed', 'mouseReleased']) {
        await app.send('Input.dispatchMouseEvent', { type, ...at(115, 122), button: 'left', clickCount: 1 });
      }
      await ui.wait("active() === id('canvas-block-textarea')");
      await ui.read(`(() => {
        const data = new DataTransfer();
        data.setData('text/plain', '0012\\tName\\r\\n0034\\tAlice');
        data.setData('text/html', '<table><tr><td>0012</td><td>Name</td></tr><tr><td>0034</td><td>Alice</td></tr></table>');
        active().dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
      })()`);
      const table = "all('[data-block-id]').length === 1 && text(id('canvas-block-table')).includes('0012')";
      await ui.expect('spreadsheet replaces the empty typing spot', table);
      await ui.key('Escape');
      await ui.ctrl('z');
      await ui.expect('undo leaves no text placeholder', "!q('[data-block-id]')");
      await ui.ctrl('y');
      await ui.expect('redo restores only the table', table);
      await ui.ctrl('z');
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved')`);
      await ui.restart();
      await ui.expect('empty page survives restart',
        `visible(id('notes-canvas-stage')) && ${saveStatus}.includes('Saved') && !q('[data-block-id]')`, 12000);
    },
  },
  {
    name: 'phase2-canvas-table-navigation',
    checks: ['P2-35:6'],
    async run(ui) {
      await openCanvas(ui);
      await ui.hit('canvas-add-table-btn');
      const focus = (row, col) => `active() === id('canvas-table-cell-${row}-${col}')`;
      await ui.wait(focus(0, 0));
      await ui.type('列名');
      await ui.key('Tab');
      await ui.expect('Tab moves right', focus(0, 1));
      await ui.key('Tab', 8);
      await ui.expect('Shift+Tab returns to the first cell', focus(0, 0));
      await ui.key('Enter');
      await ui.expect('Enter moves down', focus(1, 0));
      await ui.type('保留');
      for (const [axis, row, col] of [['col', 1, 1], ['row', 2, 0]]) {
        await ui.hit(`canvas-table-add_${axis}`);
        await ui.expect(`insert ${axis} and focus new cell`, focus(row, col));
        await ui.type('临时');
        await ui.hit(`canvas-table-delete_${axis}`);
        await ui.expect(`delete only the inserted ${axis}`,
          "id('canvas-table-cell-1-0').value === '保留' && !all('table textarea').some(e => e.value === '临时')");
        await ui.hit('canvas-table-cell-1-0');
      }
      const rows = await ui.read("all('tr', id('canvas-block-table')).length");
      await ui.hit(`canvas-table-cell-${rows - 1}-0`);
      await ui.key('Enter');
      await ui.expect('Enter on the final row appends one row', focus(rows, 0));
      await ui.type('末行');
      await ui.key('Escape');
      const content = `all('tr', id('canvas-block-table')).map(r => text(r.cells[0]))`;
      const intact = `(() => { const c = ${content}; return c.length === ${rows + 1} &&
        c[0] === '列名' && c[1] === '保留' && c.at(-1) === '末行'; })()`;
      await ui.expect('correct cells after editing', intact);
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved')`);
      await ui.restart();
      await ui.expect('table structure and text survive restart', intact, 12000);
    },
  },
  {
    name: 'phase2-canvas-selection-zoom',
    checks: ['P2-17:3', 'P2-35:3', 'P2-35:5'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await ui.hit('canvas-zoom-reset-btn');
      await ui.expect('selection command hidden for empty canvas', "!!q('[role=menuitemradio]') && !id('canvas-zoom-selection')");
      await ui.key('Escape');
      await shape(ui, app, 'rect', at(80, 80), at(224, 176));
      await shape(ui, app, 'rect', at(448, 256), at(640, 384));
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved') && !id('titlebar-dirty-dot')`);
      await ui.hit('canvas-zoom-reset-btn');
      await ui.expect('show shortcut above the zoom button', `(() => {
        const item = id('canvas-zoom-selection');
        return text(item).includes('Shift+2') && item.getBoundingClientRect().top >= id('notes-canvas-stage').getBoundingClientRect().top
          && item.getBoundingClientRect().bottom <= id('canvas-zoom-reset-btn').getBoundingClientRect().top;
      })()`);
      await ui.hit('canvas-zoom-selection');
      const selected = "all('[data-testid=canvas-block-shape]').find(b => id('canvas-resize-n', b))";
      await ui.expect('center the second shape, not the full page', `(() => {
        const r = ${selected}.getBoundingClientRect(), s = id('notes-canvas-stage').getBoundingClientRect();
        return Math.abs(r.width - 288) < 1 && Math.abs(r.x + r.width / 2 - s.x - s.width / 2) < 1
          && Math.abs(r.y + r.height / 2 - s.y - s.height / 2) < 1;
      })()`);
      const shiftDigit = async digit => {
        for (const type of ['keyDown', 'keyUp']) {
          await app.send('Input.dispatchKeyEvent', {
            type, key: digit === 1 ? '!' : '@', code: 'Digit' + digit, modifiers: 8, windowsVirtualKeyCode: 48 + digit,
          });
        }
      };
      await ui.read("id('notes-canvas-stage-root').focus()");
      await shiftDigit(1);
      await ui.expect('Shift+1 fits both shapes', `all('[data-testid=canvas-block-shape]').every(b => {
        const r = b.getBoundingClientRect(), s = id('notes-canvas-stage').getBoundingClientRect();
        return r.left >= s.left && r.top >= s.top && r.right <= s.right && r.bottom <= s.bottom;
      }) && all('[data-testid=canvas-block-shape]').length === 2`);
      await shiftDigit(2);
      await ui.expect('Shift+2 restores the same selection zoom', `Math.abs(${selected}.getBoundingClientRect().width - 288) < 1`);
      for (const percent of [100, 200, 50]) {
        await ui.hit('canvas-zoom-reset-btn');
        await ui.click(`all('[role=menuitemradio]').find(e => text(e).trim() === '${percent}%')`);
        await ui.expect(`ports and grips remain usable at ${percent}%`, `(() => {
          const block = ${selected};
          const hit = (name, w, h, fx = .5, fy = .5) => {
            const e = id(name, block), r = e.getBoundingClientRect();
            return (!w || Math.abs(r.width - w) < .1) && (!h || Math.abs(r.height - h) < .1)
              && e.contains(document.elementFromPoint(r.x + fx * r.width, r.y + fy * r.height));
          };
          return Math.abs(block.getBoundingClientRect().width - ${192 * percent / 100}) < 1
            && ['top','bottom','left','right'].every(p => hit('canvas-block-port-' + p, 16, 16))
            && ['n','s'].every(p => hit('canvas-resize-' + p, 0, 8, .25))
            && ['w','e'].every(p => hit('canvas-resize-' + p, 8, 0, .5, .25))
            && ['nw','ne','sw'].every(p => hit('canvas-resize-' + p, 12, 12))
            && hit('canvas-block-resize', 16, 16) && !id('titlebar-dirty-dot');
        })()`);
      }
      const east = await ui.read(`(() => {
        const r = id('canvas-resize-e', ${selected}).getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 4 };
      })()`);
      await drag(app, east, { x: east.x + 16, y: east.y });
      await ui.expect('at 50% dragging the edge grows width by 32 without a connector',
        `${selected}.offsetWidth === 224 && !id('canvas-edge-path')`);
      const port = await ui.point(`id('canvas-block-port-right', ${selected})`);
      await drag(app, port, { x: port.x + 96, y: port.y + 68 });
      await ui.expect('at 50% dragging the port starts a connected note without resizing',
        `all('[data-testid=canvas-block-shape]').some(b => b.offsetWidth === 224)
          && !!id('canvas-edge-path') && active() === id('canvas-block-textarea')`);
    },
  },
  {
    name: 'phase2-canvas-map-and-paper',
    checks: ['P2-17:3', 'P2-37:4'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await shape(ui, app, 'rect', at(240, 160), at(432, 288));
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved') && !id('titlebar-dirty-dot')`);
      for (const [key, button] of [['h', 'tool-pan-btn'], ['c', 'connect-toggle'], ['v', 'tool-select-btn']]) {
        await ui.key(key);
        await ui.expect(`${key} activates ${button}`, `id('canvas-${button}').ariaPressed === 'true'`);
      }
      for (const paper of ['blank', 'lines', 'grid', 'dots']) {
        await ui.hit('canvas-more-menu-btn');
        await ui.hit(`canvas-paper-${paper}`);
        await ui.hit('canvas-more-menu-btn');
        await ui.expect(`${paper} is the only selected paper`, `id('canvas-paper-${paper}').ariaChecked === 'true'
          && all('[data-testid^=canvas-paper-][aria-checked=true]').length === 1`);
        await ui.key('Escape');
      }
      for (const percent of [50, 75, 125, 150, 200, 100]) {
        await ui.hit('canvas-zoom-reset-btn');
        await ui.click(`all('[role=menuitemradio]').find(e => text(e).trim() === '${percent}%')`);
        await ui.expect(`scale geometry to ${percent}%`,
          `Math.abs(id('canvas-block-shape').getBoundingClientRect().width - ${192 * percent / 100}) < 1`);
      }
      await ui.hit('canvas-minimap-toggle');
      const center = await ui.point("q('canvas', id('canvas-minimap'))");
      const x = "id('canvas-block-shape').getBoundingClientRect().left";
      const left = await ui.read(x);
      await drag(app, center, { x: center.x + 12, y: center.y });
      await ui.expect('dragging the map pans the view without editing the object',
        `${x} < ${left - 40} && id('canvas-block-shape').offsetLeft === 240 && !id('titlebar-dirty-dot')`);
      await ui.hit('canvas-minimap-toggle');
      await ui.expect('map closes', "!id('canvas-minimap') && id('canvas-minimap-toggle').ariaPressed === 'false'");
    },
  },
  {
    name: 'phase2-notebook-fresh-search',
    checks: ['P2-37:10'],
    async run(ui) {
      await openCanvas(ui);
      await ui.hit('canvas-add-text-btn');
      await ui.wait("active() === id('canvas-block-textarea')");
      await ui.type('Fresh 斑斓计划 🌱');
      await ui.hit('notes-notebook-search-input');
      await ui.expect('one click moves focus from a text block to notebook search',
        "active() === id('notes-notebook-search-input')");
      await ui.type('斑斓计划');
      await ui.expect('notebook search finds an edit made just before the query without resubmission',
        "text(id('notes-notebook-search-hit')).includes('Fresh 斑斓计划')");
      await ui.expect('search result reflects saved text', `${saveStatus}.includes('Saved') && !id('titlebar-dirty-dot')`);
    },
  },
  {
    name: 'phase2-notebook-search-after-escape',
    checks: ['P2-37:10'],
    async run(ui) {
      await openCanvas(ui);
      await ui.hit('canvas-add-text-btn');
      await ui.wait("active() === id('canvas-block-textarea')");
      await ui.type('SearchBeforeSave 标记');
      await ui.key('Escape');
      await ui.hit('notes-notebook-search-input');
      await ui.type('SearchBeforeSave');
      await ui.expect('the sidebar does not keep the pre-autosave empty result',
        "text(id('notes-notebook-search-hit')).includes('标记')");
    },
  },
  {
    name: 'phase2-notebook-jump',
    checks: ['P2-37:10'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await ui.hit('canvas-page-title-input');
      await ui.ctrl('a');
      await ui.type('Origin');
      await ui.key('Enter');
      await ui.wait("active() === id('canvas-block-textarea')");
      await ui.type('SearchTarget 远方');
      await ui.key('Escape');
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved') && !!find('[data-testid^=notes-page-item-]', 'Origin')`);
      await ui.hit('notes-pages-add-btn');
      const pages = "all('[data-testid^=notes-page-item-]')";
      await ui.wait(`${pages}.length === 2 && !id('canvas-block-text')`);
      await ui.hit('notes-notebook-search-input');
      await ui.type('searchtarget');
      await ui.hit('notes-notebook-search-hit');
      await ui.expect('the other page opens', "text(id('canvas-richtext-rendered')).includes('远方')");
      const offset = `(() => {
        const b = id('canvas-block-text').getBoundingClientRect();
        const s = id('notes-canvas-stage').getBoundingClientRect();
        return { x: b.left + b.width/2 - s.left - s.width/2, y: b.top + b.height/2 - s.top - s.height/2 };
      })()`;
      await ui.expect('the clicked block is centered in the measured viewport', `Math.hypot(${offset}.x, ${offset}.y) < 2`);
      await ui.hit('notes-notebook-search-input');
      await ui.key('Escape');
      await ui.expect('Escape clears the focused sidebar search on the first press',
        `${pages}.length === 2 && id('notes-notebook-search-input').value === ''`);
      await ui.hit('canvas-tool-pan-btn');
      await drag(app, at(100, 160), at(180, 210));
      await ui.wait(`Math.abs(${offset}.x - 80) < 2`);
      await ui.click(`${pages}.find(b => b.title !== 'Origin')`);
      await ui.wait("!id('canvas-block-text')");
      await ui.click(`${pages}.find(b => b.title === 'Origin')`);
      await ui.wait("visible(id('canvas-block-text'))");
      await ui.expect('a consumed search request never replaces a later pan on returning',
        `Math.abs(${offset}.x - 80) < 2 && Math.abs(${offset}.y - 50) < 2`);
    },
  },
  {
    name: 'phase2-canvas-text-branch',
    checks: ['P2-37:7'],
    async run(ui, app) {
      await openCanvas(ui);
      await ui.hit('canvas-add-text-btn');
      const body = "id('canvas-block-textarea')";
      await ui.wait(`active() === ${body}`);
      await ui.type('Keep');
      await ui.paste(' old');
      await ui.expect('pasted into the active note', `${body}.textContent === 'Keep old'`);
      await ui.ctrl('z');
      await ui.wait(`${body}.textContent === 'Keep'`);
      await ui.type(' new');
      await ui.ctrl('y');
      await ui.expect('typing after undo invalidates the abandoned branch', `${body}.textContent === 'Keep new'`);
      await ui.ctrl('z');
      await ui.expect('one undo returns to the branch point', `${body}.textContent === 'Keep'`);
      await ui.ctrl('y');
      await ui.expect('redo restores only the new branch', `${body}.textContent === 'Keep new'`);
      await app.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
      await ui.expect('the composition starts inside the last paragraph', `${body}.textContent === 'Keep newzhong'`);
      await ui.type('中');
      await ui.expect('the entire composition is replaced', `${body}.textContent === 'Keep new中'`);
      await ui.key('Escape');
      await ui.expect('leaving the note retains the committed character', "text(id('canvas-richtext-rendered')) === 'Keep new中'");
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved')`);
      await ui.restart();
      await ui.expect('committed composition survives restart', "text(id('canvas-richtext-rendered')) === 'Keep new中'", 12000);
    },
  },
  {
    name: 'phase2-canvas-inline-formats',
    checks: ['P2-41:4'],
    async run(ui, app) {
      await openCanvas(ui);
      await ui.hit('canvas-add-text-btn');
      const body = "id('canvas-block-textarea')";
      const reader = "id('canvas-richtext-rendered')";
      const address = 'https://example.org/wiki/Java_(platform)';
      await ui.wait(`active() === ${body}`);
      await ui.type('before mid after');
      await ui.ctrl('a');
      await ui.ctrl('b');
      await ui.key('Home');
      for (let i = 0; i < 7; i++) await ui.key('ArrowRight');
      for (let i = 0; i < 3; i++) await ui.key('ArrowRight', 8);
      await ui.ctrl('i');
      await ui.key('End');
      await ui.type(' see 2 * 3 * 4 ');
      await ui.ctrl('k');
      await ui.hit('canvas-inline-link-url');
      await ui.type(address);
      await ui.hit('canvas-inline-link-label');
      await ui.type('Java]');
      await ui.hit('canvas-inline-link-apply');
      await ui.key('Escape');

      // Computed styles, not tag names: the browser decides how it nests <b> and <i>.
      const shown = root => `(() => {
        if (!${root}) return false;
        const out = [], walk = document.createTreeWalker(${root}, NodeFilter.SHOW_TEXT);
        for (let n; (n = walk.nextNode());) {
          if (!n.data) continue;
          const s = getComputedStyle(n.parentElement), link = n.parentElement.closest('a')?.getAttribute('href');
          const mark = link ?? (s.fontWeight >= 600 ? 'b' : '') + (s.fontStyle === 'italic' ? 'i' : '');
          const data = n.data.replaceAll('\\u00a0', ' ');
          if (out.at(-1)?.[1] === mark) out.at(-1)[0] += data; else out.push([data, mark]);
        }
        return JSON.stringify(out) === ${JSON.stringify(JSON.stringify([
          ['before ', 'b'], ['mid', 'bi'], [' after see 2 * 3 * 4 ', 'b'], ['Java]', address],
        ]))};
      })()`;
      await ui.expect('the reader shows the partial italic and the whole address', shown(reader));
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved')`);
      const pageId = await ui.read(`q('[data-testid^="notes-page-item-"]').dataset.testid.replace('notes-page-item-', '')`);
      const stored = async () => (await ui.read(
        `window.__TAURI_INTERNALS__.invoke('notes_load_page', {pageId:${JSON.stringify(pageId)}})`)).blocks[0].payload_json;
      const saved = await stored();
      const runs = JSON.stringify(noteRuns(saved));
      if (runs !== JSON.stringify([['before ', 'bold'], ['mid', 'bold,italic'], [' after see 2 * 3 * 4 ', 'bold'], ['Java]', `bold,${address}`]])) throw Error(`Unexpected note: ${runs}`);

      await ui.restart();
      await ui.expect('formats and address survive a restart', shown(reader), 12000);
      await ui.click(`q('strong', ${reader})`);
      await ui.wait(`visible(${body})`);
      await ui.expect('the reopened editor shows the same', shown(body));
      await ui.key('End');
      await ui.type('!');
      await ui.key('Backspace');
      await ui.key('Escape');
      await ui.expect('an edit that was taken back changes nothing', shown(reader));
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved')`);
      if (await stored() !== saved) throw Error(`Rewritten: ${JSON.stringify(await stored())}`);
    },
  },
  {
    name: 'phase2-canvas-note-documents',
    checks: ['P2-65:1', 'P2-65:2', 'P2-65:7'],
    async run(ui, app) {
      const editorFile = "performance.getEntriesByType('resource').some(e => /RichTextEditor|prosemirror/.test(e.name))";
      await openCanvas(ui);
      const pageId = await ui.read("id('notes-canvas-stage').dataset.fileCanvas");
      const payloads = async () => (await ui.read(`window.__TAURI_INTERNALS__.invoke('notes_load_page', {pageId:${JSON.stringify(pageId)}})`))
        .blocks.map((b) => b.payload_json);
      const body = "id('canvas-block-textarea')";
      const reader = "id('canvas-richtext-rendered')";
      const add = async () => {
        await ui.hit('canvas-add-text-btn');
        await ui.wait(`active() === ${body}`);
      };
      const enter = async () => {
        const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
        await app.send('Input.dispatchKeyEvent', { ...key, type: 'keyDown', text: '\r' });
        await app.send('Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
      };
      const saved = async () => {
        await ui.key('Escape');
        await ui.ctrl('s');
        await ui.wait(`${saveStatus}.includes('Saved')`);
      };

      // Every line below used to lose its signs to a format when the note was left.
      const lines = ['if a==b && c==d', '2*3*4', '*.ts 和 *.tsx', 'cp ~~a ~~b', '**重点** `x` <u>y</u>', 'C:\\*\\a*'];
      await add();
      for (const [i, value] of lines.entries()) {
        if (i > 0) await enter();
        await ui.type(value);
      }
      await saved();
      const shown = (root) => `JSON.stringify(Array.from(${root}.querySelectorAll('p'), p => p.textContent)) === ${JSON.stringify(JSON.stringify(lines))} && !${root}.querySelector('mark, em, strong, s, del, u, code')`;
      await ui.expect('what was typed is what is read', shown(reader));
      if (noteText((await payloads())[0]) !== lines.join('\n')) throw Error(`Stored: ${(await payloads())[0]}`);
      await ui.click("id('canvas-block-text')");
      await ui.wait(`active() === ${body}`);
      await ui.expect('and what is edited again', shown(body));
      await ui.key('Escape');
      await ui.hit('notes-notebook-search-input');
      await ui.type('a==b && c');
      await ui.expect('the notebook search finds it', "text(id('notes-notebook-search-hit')).includes('if a==b && c==d')");
      await ui.restart();
      await ui.expect('it survives a restart', shown(reader), 12000);
      await ui.expect('reading a page does not load the editor', `!(${editorFile})`);

      // An input method hands over the whole trigger at once.
      await add();
      await ui.expect('writing does', editorFile);
      await app.send('Input.imeSetComposition', { text: '1、', selectionStart: 2, selectionEnd: 2 });
      await ui.type('1、');
      await ui.expect('a composed marker begins a list', `!!${body}.querySelector('ol > li')`);
      for (const [pinyin, word] of [['di yi', '第一'], ['xiang', '项']]) {
        await app.send('Input.imeSetComposition', { text: pinyin, selectionStart: pinyin.length, selectionEnd: pinyin.length });
        await ui.type(word);
      }
      await ui.ctrl('b');
      await app.send('Input.imeSetComposition', { text: 'cu ti', selectionStart: 5, selectionEnd: 5 });
      await ui.type('粗体');
      await ui.expect('composing in a list and in a format leaves no pinyin behind',
        `${body}.textContent === '第一项粗体' && ${body}.querySelector('strong')?.textContent === '粗体'`);
      await saved();
      if (!(await payloads()).some((p) => JSON.stringify(noteRuns(p)) === '[["第一项",""],["粗体","bold"]]')) throw Error('Composed text is stored differently');

      await add();
      await ui.type('x');
      const answer = '## 小结\n- [ ] 核对 **a==b**\n```js\nif (a == b) {}\n```';
      await ui.paste(answer);
      await ui.expect('copied Markdown becomes formats', `${body}.querySelector('[data-ov-todo] strong')?.textContent === 'a==b' && ${body}.querySelector('pre')?.textContent === 'if (a == b) {}'`);
      await ui.ctrl('z');
      await ui.expect('one undo brings back what was copied',
        `Array.from(${body}.querySelectorAll('p'), p => p.textContent).join('\\n') === ${JSON.stringify('x' + answer)}`);
      await ui.ctrl('z');
      await ui.expect('and another takes it away', `${body}.textContent === 'x'`);
      const code = 'def f(*args, **kw):\n    # note\n    return a[0] == b * 2 * c';
      await ui.paste(code);
      await ui.expect('program text stays as it is',
        `Array.from(${body}.querySelectorAll('p'), p => p.textContent).join('\\n') === ${JSON.stringify('x' + code)}`);
      await ui.key('Escape');
    },
  },
  {
    name: 'phase2-canvas-paste-bounds',
    checks: ['P2-37:8'],
    async run(ui) {
      await openCanvas(ui);
      await ui.read("id('notes-canvas-stage-root').focus()");
      const huge = '中'.repeat(720000);
      await ui.paste(huge);
      await ui.expect('oversize plain paste is rejected before creating a block',
        "visible(id('canvas-notice-error')) && !id('canvas-block-text') && !id('titlebar-dirty-dot')");
      const body = '  https://example.org/path\r\n    line two  ';
      await ui.paste(body);
      await ui.wait("visible(id('canvas-block-text')) && !id('canvas-block-link')");
      await copy(ui, 'copy');
      await ui.expect('multiline clipboard content keeps its whitespace and is not a link',
        `JSON.parse(JSON.parse(window.qaClip.clip).blocks[0].payload_json).doc.content.map(p => p.content[0].text).join('\\n') === ${JSON.stringify(body.replace('\r\n', '\n'))}`);
      await ui.hit('canvas-add-text-btn');
      await ui.wait("active() === id('canvas-block-textarea')");
      await ui.type('Do not replace');
      await ui.ctrl('a');
      await ui.paste('"'.repeat(1080000));
      await ui.expect('escaped payload limit preserves the selected text',
        "visible(id('canvas-notice-error')) && id('canvas-block-textarea').textContent === 'Do not replace'");
      await ui.key('Escape');
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved')`);
      await ui.restart();
      await ui.expect('only the two valid notes persist', "all('[data-testid=canvas-block-text]').length === 2 && text(id('notes-canvas-stage')).includes('Do not replace')", 12000);
    },
  },
  {
    name: 'phase2-canvas-pan-resume',
    checks: ['P2-37:4'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await shape(ui, app, 'rect', at(120, 160), at(280, 256));
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved') && !id('titlebar-dirty-dot')`);
      await ui.hit('canvas-tool-pan-btn');
      const origin = await ui.read("id('canvas-block-shape').getBoundingClientRect().left");
      await drag(app, at(310, 330), at(390, 370));
      const shifted = `Math.abs(id('canvas-block-shape').getBoundingClientRect().left - ${origin + 80}) < 1`;
      await ui.expect('pan follows the pointer', shifted);
      await ui.ctrl('n');
      await ui.wait("visible(q('.cm-content'))");
      await ui.click("tab('Untitled Canvas')");
      await ui.wait("visible(id('canvas-block-shape'))");
      await ui.expect('switching tabs before debounce preserves pan without dirtying the document',
        `(${shifted}) && !id('titlebar-dirty-dot')`);
    },
  },
  {
    name: 'phase2-canvas-zoom-burst',
    checks: ['P2-37:4'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await shape(ui, app, 'rect', at(120, 160), at(280, 256));
      const anchor = await ui.point("id('canvas-block-shape')");
      await ui.read(`(() => {
        const stage = id('notes-canvas-stage');
        for (let n = 0; n < 4; n++) stage.dispatchEvent(new WheelEvent('wheel', {
          bubbles: true, cancelable: true, ctrlKey: true, deltaY: -20, clientX: ${anchor.x}, clientY: ${anchor.y}
        }));
      })()`);
      const centered = `(() => { const r = id('canvas-block-shape').getBoundingClientRect();
        return r.width > 230 && r.width < 245 && Math.abs(r.left + r.width / 2 - ${anchor.x}) < 1 &&
          Math.abs(r.top + r.height / 2 - ${anchor.y}) < 1; })()`;
      await ui.expect('all four zoom deltas apply around the pointer', centered);
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved') && !id('titlebar-dirty-dot')`);
      await ui.restart();
      await ui.wait("visible(id('canvas-block-shape'))", 'restored canvas', 12000);
      await ui.expect('zoom and anchor survive a Rust engine restart', centered);
    },
  },
  {
    name: 'phase2-canvas-content-safety',
    checks: ['P2-61:1', 'P2-61:2', 'P2-61:3', 'P2-61:4', 'P2-61:6', 'P2-61:7'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      const pageId = await ui.read("id('notes-canvas-stage').dataset.fileCanvas");
      const load = () => ui.read(`window.__TAURI_INTERNALS__.invoke('notes_load_page', {pageId:${JSON.stringify(pageId)}})`);
      // A real Enter carries text. Without it the browser does not break the line by itself.
      const enter = async () => {
        const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
        await app.send('Input.dispatchKeyEvent', { ...key, type: 'keyDown', text: '\r' });
        await app.send('Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
      };
      const chars = async (value) => {
        for (const c of value) await (/[a-z ]/.test(c) ? ui.key(c) : ui.type(c));
      };
      const stored = async (label, expected) => {
        await ui.key('Escape');
        await ui.ctrl('s');
        await ui.wait(`${saveStatus}.includes('Saved')`);
        const texts = (await load()).blocks.map((b) => noteText(b.payload_json));
        if (!texts.includes(expected)) throw Error(`${label}: ${JSON.stringify(texts)}`);
        ui.steps.push(label);
      };
      const add = async () => {
        await ui.hit('canvas-add-text-btn');
        await ui.wait("active() === id('canvas-block-textarea')");
        // For 200 ms after it gets the focus, the editor takes a caret that jumps to the start
        // for the doing of the browser. No hand is that fast.
        await ui.read('new Promise(done => setTimeout(done, 250))');
      };

      await add();
      await chars('[] milk');
      await enter();
      await chars('eggs');
      // An input method writes through the composition events instead of key presses.
      await enter();
      await app.send('Input.imeSetComposition', { text: 'niu', selectionStart: 3, selectionEnd: 3 });
      await ui.type('牛奶');
      await stored('every checklist line typed after Enter is stored', '- [ ] milk\n- [ ] eggs\n- [ ] 牛奶');
      await ui.ctrl('a');
      await ui.key('Delete');
      await ui.wait("!id('canvas-block-text')");

      await add();
      await ui.paste('para');
      await ui.key('Home');
      await enter();
      await ui.key('ArrowUp');
      await ui.hit('richtext-fmt-code-block');
      await chars('code');
      await ui.key('ArrowDown');
      await ui.key('Home');
      await ui.key('Backspace');
      await ui.expect('the paragraph joins the code', "q('pre', active())?.textContent === 'codepara' && !q('p', active())");
      await stored('text joined to a code block is stored', '```\ncodepara\n```');
      await ui.ctrl('a');
      await ui.key('Delete');
      await ui.wait("!id('canvas-block-text')");

      await add();
      await chars('- one');
      for (const item of ['two', 'three', 'four', 'five']) {
        await enter();
        await chars(item);
      }
      await ui.key('Escape');
      await ui.click("id('canvas-block-text')");
      await ui.wait("active() === id('canvas-block-textarea')");
      await ui.read(`(() => { const li = all('li > p', active());
        getSelection().setBaseAndExtent(li[1].firstChild, 0, li[2].firstChild, 5); })()`);
      await ui.hit('richtext-fmt-code-block');
      await stored('unselected list items survive', '- one\n```\ntwo\nthree\n```\n- four\n- five');

      await add();
      await ui.type('second');
      await ui.key('Escape');
      await ui.ctrl('a');
      const blocks = "all('[data-testid=canvas-block-text]')";
      await ui.wait(`${blocks}.length === 2 && visible(id('canvas-multi-align-bar'))`);
      await ui.click(`find('[data-testid=canvas-block-text]', 'second')`);
      await ui.wait("active() === id('canvas-block-textarea')");
      await ui.key('Escape');
      await ui.key('Delete');
      await ui.expect('only the edited note is deleted', `${blocks}.length === 1 && text(${blocks}[0]).includes('three')`);

      for (let n = 0; n < 6; n++) {
        await app.send('Input.dispatchMouseEvent',
          { type: 'mouseWheel', ...at(400, 300), deltaX: 0, deltaY: n % 2 ? 10 : -20, modifiers: 2 });
        await ui.read('new Promise(done => setTimeout(done, 150))');
      }
      await ui.read('new Promise(done => setTimeout(done, 1500))');
      const shown = await ui.read(`(() => { const m = new DOMMatrix(getComputedStyle(${blocks}[0].parentElement).transform); return [m.a, m.e, m.f]; })()`);
      const { viewport } = await load();
      if ([viewport.zoom, viewport.x, viewport.y].some((v, i) => Math.abs(v - shown[i]) > 0.01)) {
        throw Error(`Stored view ${JSON.stringify(viewport)} differs from ${JSON.stringify(shown)}`);
      }
      ui.steps.push('the view on screen is the stored one after separate zoom steps');

      await ui.read(`(() => { const api = window.__TAURI_INTERNALS__, invoke = api.invoke; window.qaBusy = true;
        api.invoke = (command, ...rest) => window.qaBusy && command === 'notes_save_page_patch'
          ? Promise.reject({ code: 'INTERNAL_ERROR', params: { detail: 'database is locked' } }) : invoke(command, ...rest); })()`);
      await ui.click(blocks + '[0]');
      await ui.key('Escape');
      await ui.ctrl('a');
      await ui.key('ArrowRight');
      await ui.wait(`${saveStatus}.includes('failed')`);
      await ui.read('(() => { window.qaBusy = false; })()');
      await ui.expect('a failed save recovers without any action', `${saveStatus}.includes('Saved') && !id('titlebar-dirty-dot')`, 9000);
    },
  },
  {
    name: 'phase2-canvas-grips-on-demand',
    checks: ['P2-62:2', 'P2-62:3', 'P2-62:4'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      const move = (p) => app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p, button: 'none' });
      const frame = () => ui.read('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
      await shape(ui, app, 'rect', at(120, 160), at(280, 256));
      await shape(ui, app, 'ellipse', at(440, 330), at(600, 426));
      await ui.key('Escape');
      await move(at(40, 40));
      const blocks = "all('[data-testid=canvas-block-shape]')";
      await ui.expect('idle blocks carry no grips', "!q('[data-block-id] button') && !id('canvas-block-resize')");

      for (const zoom of ['100%', '200%', '50%']) {
        if (zoom !== '100%') {
          await ui.hit('canvas-zoom-reset-btn');
          await ui.click(`all('[role=menuitemradio]').find(e => text(e).trim() === '${zoom}')`);
        }
        const box = await ui.read(`(() => { const r = ${blocks}[1].getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width }; })()`);
        // Creep up from the block one pixel at a time, as a careful hand does.
        for (let y = box.y + 6; y > box.y - 14; y -= 1) {
          await move({ x: box.x + 16, y });
          await frame();
        }
        await ui.expect(`the drag handle can be reached from the block at ${zoom}`,
          `document.elementFromPoint(${box.x + 16}, ${box.y - 13})?.closest('[data-testid=canvas-block-drag-handle]')?.parentElement === ${blocks}[1]`);
        await move(at(40, 40));
        await ui.expect('and goes away with the pointer', "!id('canvas-block-drag-handle')");
      }
      await ui.click(`${blocks}[1]`);
      const x = await ui.read(`${blocks}[1].offsetLeft`);
      await ui.read(`id('canvas-block-drag-handle', ${blocks}[1]).focus()`);
      await ui.key('ArrowRight');
      await ui.expect('with the drag handle focused, arrow keys move the block', `${blocks}[1].offsetLeft === ${x + 8}`);
    },
  },
  {
    name: 'phase2-canvas-view-follows',
    checks: ['P2-63:1', 'P2-63:2', 'P2-63:3', 'P2-63:4'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      const wheel = (deltaY, modifiers = 0) => app.send('Input.dispatchMouseEvent',
        { type: 'mouseWheel', ...at(500, 300), deltaX: 0, deltaY, modifiers });
      const settle = () => ui.read('new Promise(done => setTimeout(done, 250))');
      const enter = async () => {
        const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
        await app.send('Input.dispatchKeyEvent', { ...key, type: 'keyDown', text: '\r' });
        await app.send('Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
      };
      const caret = `(() => { const s = getSelection(), r = document.createRange(); r.setStart(s.focusNode, s.focusOffset); r.collapse(true);
        const box = r.getClientRects()[0] ?? (s.focusNode.childNodes?.[s.focusOffset] ?? s.focusNode.parentElement).getBoundingClientRect();
        const stage = id('notes-canvas-stage').getBoundingClientRect(), dock = id('canvas-floating-dock').getBoundingClientRect();
        const covered = box.left > dock.left && box.left < dock.right && box.bottom > dock.top;
        return box.height > 0 && box.top >= stage.top && box.bottom <= stage.bottom && !covered; })()`;

      const spot = at(320, 380);
      for (const type of ['mousePressed', 'mouseReleased']) await app.send('Input.dispatchMouseEvent', { type, ...spot, button: 'left', clickCount: 1 });
      await ui.wait("active() === id('canvas-block-textarea')");
      for (let n = 0; n < 24; n++) { await ui.type('line ' + n); await enter(); }
      await ui.expect('an empty line below the dock is brought into view', caret);
      await app.send('Input.imeSetComposition', { text: 'zui hou', selectionStart: 7, selectionEnd: 7 });
      await ui.type('最后');
      await ui.expect('composed text stays in view', `${caret} && text(active()).endsWith('最后')`);
      await ui.key('Home', 2);
      await ui.expect('the view follows the caret to the first line', caret);
      await wheel(1500);
      await settle();
      await ui.expect('scrolling away to look does not snap back', `!(${caret})`);
      await ui.key('Control');
      await settle();
      await ui.expect('nor does pressing Ctrl alone', `!(${caret})`);
      await ui.type('x');
      await ui.expect('typing goes on where the caret is', caret);
      await ui.key('Escape');

      await wheel(2500);
      await settle();
      await ui.click("id('canvas-page-title-input')");
      await ui.key('Enter');
      await ui.expect('Enter in the title shows the note it continues in', `active() === id('canvas-block-textarea') && ${caret}`);
      await ui.key('Escape');
      await ui.key('Escape');

      await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at(500, 300), button: 'none' });
      await wheel(3000);
      await settle();
      await ui.read("id('notes-canvas-stage-root').focus()");
      await ui.paste('pasted here');
      const near = await ui.wait(`(() => { const b = find('[data-testid=canvas-block-text]', 'pasted here'); if (!b) return;
        const r = b.getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
      const mouse = at(500, 300);
      if (Math.hypot(near.x - mouse.x, near.y - mouse.y) > 24) throw Error(`Pasted at ${JSON.stringify(near)}, mouse at ${JSON.stringify(mouse)}`);
      ui.steps.push('text lands under a mouse that did not move while the page did');

      for (let n = 0; n < 6; n++) await ui.hit('canvas-add-frame-btn');
      await ui.expect('a block that is placed further down is shown', `(() => {
        const frames = all('[data-testid=canvas-block-frame]'), r = frames.at(-1).getBoundingClientRect(), s = id('notes-canvas-stage').getBoundingClientRect();
        return frames.length === 6 && r.top >= s.top && r.top < s.bottom - 80 && r.left >= s.left; })()`);
      await ui.key('Escape');

      const zoom = "parseInt(text(id('canvas-zoom-reset-btn')))";
      for (const [delta, expected] of [[-100, 120], [-100, 143], [100, 120], [100, 100]]) {
        await wheel(delta, 2);
        await ui.expect(`one notch of the wheel zooms to ${expected}%`, `Math.abs(${zoom} - ${expected}) <= 1`);
      }
    },
  },
  {
    name: 'phase2-canvas-wide-code',
    checks: ['P2-77:1'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      const pageId = await ui.read("id('notes-canvas-stage').dataset.fileCanvas");
      const settle = () => ui.read('new Promise(done => setTimeout(done, 250))');
      const code = 'const wide = true; '.repeat(20).trim();
      const view = `(() => { const m = new DOMMatrix(getComputedStyle(id('canvas-block-text').parentElement).transform); return [m.e, m.f]; })()`;
      const inView = `(() => { const b = id('canvas-block-text')?.getBoundingClientRect(), s = id('notes-canvas-stage').getBoundingClientRect();
        return !!b && b.left >= s.left && b.right <= s.right && b.top >= s.top && b.bottom <= s.bottom; })()`;
      const caret = `(() => { const s = getSelection(), r = document.createRange(); r.setStart(s.focusNode, s.focusOffset); r.collapse(true);
        const c = r.getClientRects()[0], p = q('pre', active()).getBoundingClientRect(); return !!c && c.left >= p.left && c.right <= p.right; })()`;

      await ui.hit('canvas-add-text-btn');
      await ui.wait("active() === id('canvas-block-textarea')");
      const before = await ui.read(view);
      await ui.paste('```\n' + code + '\n```');
      // The page moves a frame after the paste, so leaving at once would hide a wrong move.
      await settle();
      await ui.expect('pasting a long line of code leaves the page where it is',
        `${inView} && ${view}[0] === ${before[0]} && q('pre', active()).scrollLeft > 0 && ${caret}`);
      await ui.key('Home');
      await settle();
      await ui.expect('Home scrolls the code back, not the page', `${view}[0] === ${before[0]} && q('pre', active()).scrollLeft < 20 && ${caret}`);
      for (const deltaY of [-100, 100]) {
        await app.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...at(500, 300), deltaX: 0, deltaY, modifiers: 2 });
        await settle();
        await ui.key('End');
        await settle();
        await ui.expect(`End shows the end of the line after zooming ${deltaY < 0 ? 'in' : 'out'}`, `${inView} && ${caret}`);
        await ui.key('Home');
      }
      await ui.key('End');
      await ui.type(' // end');
      await settle();
      await ui.expect('typing at the end stays in view', `${inView} && ${caret}`);
      await ui.key('Escape');
      await ui.expect('the note is still there after leaving it', `${inView} && !!q('.ov-note-codeblock')`);
      await ui.expect('and was saved in full', `window.__TAURI_INTERNALS__.invoke('notes_load_page', {pageId:${JSON.stringify(pageId)}})
        .then(page => JSON.stringify(page).includes(${JSON.stringify(code + ' // end')}))`);
    },
  },
  {
    name: 'phase2-canvas-drag-while-panning',
    checks: ['P2-63:5', 'P2-63:6'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      const mouse = (type, p, held = true, modifiers = 0) => app.send('Input.dispatchMouseEvent', {
        type, ...p, button: held ? 'left' : 'none', buttons: held && type !== 'mouseReleased' ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1, modifiers,
      });
      const wheel = (p, deltaX, deltaY, modifiers = 0) => app.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...p, deltaX, deltaY, modifiers });
      const pause = (ms) => ui.read(`new Promise(done => setTimeout(done, ${ms}))`);
      const view = `(() => { const m = new DOMMatrix(getComputedStyle(id('canvas-block-shape').parentElement).transform); return { x: m.e, y: m.f, zoom: m.a }; })()`;
      const block = "all('[data-testid=canvas-block-shape]')[0]";
      await shape(ui, app, 'rect', at(200, 160), at(360, 256));
      const world = await ui.read(boxOf(block));

      await mouse('mousePressed', at(240, 200));
      await mouse('mouseMoved', at(300, 200));
      await mouse('mouseMoved', at(340, 240));
      const held = (p, zoom = 1) => `(() => { const r = ${block}.getBoundingClientRect();
        return Math.abs(r.x + ${40 * zoom} - ${p.x}) <= 8 && Math.abs(r.y + ${40 * zoom} - ${p.y}) <= 8; })()`;
      await ui.expect('the block is under the mouse', held(at(340, 240)));
      await wheel(at(340, 240), 0, 400);
      await ui.expect('and stays there while the wheel pans', `${view}.y === -400 && ${held(at(340, 240))}`);
      await wheel(at(340, 240), 0, -100, 2);
      await ui.expect('and while it zooms', `${view}.zoom > 1.15 && ${held(at(340, 240), 1.2)}`);
      await ui.key('Escape');
      await ui.expect('Escape puts it back', `JSON.stringify(${boxOf(block)}) === '${JSON.stringify(world)}'`);
      await mouse('mouseReleased', at(340, 240));
      await wheel(at(340, 240), 0, 100, 2);
      await wheel(at(340, 240), 0, -400);
      await pause(250);

      const right = await ui.read("id('notes-canvas-stage').clientWidth");
      const start = await ui.read(view);
      const from = await ui.point(block);
      await mouse('mousePressed', from);
      await mouse('mouseMoved', { x: from.x + 60, y: from.y });
      await mouse('mouseMoved', at(right - 6, 200));
      await pause(700);
      await ui.expect('holding a drag at the edge moves the page', `${view}.x < ${start.x - 120}`);
      await mouse('mouseMoved', at(right - 300, 200));
      await pause(80);
      const rest = await ui.read(view);
      await pause(300);
      await ui.expect('and stops away from it', `${view}.x === ${rest.x}`);
      await mouse('mouseReleased', at(right - 300, 200));
      await ui.expect('the block was carried along', `${boxOf(block)}.x > ${world.x + 300}`);
      await ui.ctrl('z');
      await ui.expect('as a single step', `${boxOf(block)}.x === ${world.x}`);

      // A selection drawn across more than one screen keeps its first corner on the page.
      await wheel(at(340, 240), rest.x - start.x, 0);
      await pause(250);
      await mouse('mousePressed', at(120, 80));
      await mouse('mouseMoved', at(200, 140));
      await wheel(at(200, 140), 0, 300);
      await mouse('mouseMoved', at(460, 60));
      await mouse('mouseReleased', at(460, 60));
      await ui.expect('blocks scrolled past while selecting are selected', "!!id('canvas-resize-n') && !!id('canvas-style-filled')");
      await wheel(at(340, 240), 0, -300);
      await pause(250);
      await ui.key('Delete');

      // Cards and code under a wheel.
      await ui.hit('canvas-add-text-btn');
      await ui.wait("active() === id('canvas-block-textarea')");
      await ui.paste('```\n' + 'const wide = true; '.repeat(20) + '\n```');
      await ui.key('Escape');
      const pre = "q('.ov-note-codeblock')";
      await ui.wait(`!!${pre} && ${pre}.scrollWidth > ${pre}.clientWidth + 100`);
      const code = await ui.read(`(() => { const r = ${pre}.getBoundingClientRect(); return { x: r.x + 80, y: r.y + 12 }; })()`);
      const world2 = `(() => { const m = new DOMMatrix(getComputedStyle(id('canvas-block-text').parentElement).transform); return [m.e, m.f]; })()`;
      const before = await ui.read(world2);
      await wheel(code, 90, 0);
      await ui.expect('sideways movement scrolls wide code, not the page',
        `${pre}.scrollLeft > 0 && JSON.stringify(${world2}) === '${JSON.stringify(before)}'`);
      await pause(250);
      await wheel(code, 0, 60);
      await ui.expect('up and down over it moves the page', `${world2}[1] === ${before[1] - 60}`);
    },
  },
  {
    name: 'phase2-canvas-details',
    checks: ['P2-64:1', 'P2-64:3', 'P2-64:5', 'P2-64:6', 'P2-64:7'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      const pageId = await ui.read("id('notes-canvas-stage').dataset.fileCanvas");
      const load = () => ui.read(`window.__TAURI_INTERNALS__.invoke('notes_load_page', {pageId:${JSON.stringify(pageId)}})`);
      const pause = (ms) => ui.read(`new Promise(done => setTimeout(done, ${ms}))`);
      const count = "all('[data-block-id]').length";

      const ink = `(() => { const c = q('canvas', id('notes-canvas-stage')), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let best = [0, 0]; for (let i = 0; i < d.length; i += 4) if (d[i + 3] > best[1]) best = [d[i], d[i + 3]]; return best[1] ? best[0] : -1; })()`;
      await ui.expect('dots are dark on a light page', `(${ink}) >= 0 && (${ink}) < 100`);
      await ui.ctrl(',');
      await ui.click("id('settings-theme-dark')");
      await ui.key('Escape');
      await ui.expect('and light as soon as the page turns dark', `document.documentElement.dataset.theme === 'dark' && (${ink}) > 150`);

      await ui.hit('canvas-add-text-btn');
      await ui.wait("active() === id('canvas-block-textarea')");
      await ui.key('Escape');
      await ui.expect('an empty note from the toolbar goes away', `${count} === 0 && !id('titlebar-dirty-dot')`);
      for (const [item, field] of [['canvas-add-text', 'canvas-block-textarea'], ['canvas-add-link', 'canvas-link-url-input']]) {
        for (const type of ['mousePressed', 'mouseReleased']) {
          await app.send('Input.dispatchMouseEvent', { type, ...at(600, 300), button: 'right', clickCount: 1 });
        }
        await ui.hit('ctx-viewer-' + item);
        await ui.wait(`active() === id('${field}')`);
        await ui.key('Escape');
        await ui.expect(`so does an empty one from the menu (${item})`, count + ' === 0');
      }

      const names = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt', 'f.txt'];
      for (const name of names) await writeFile(join(app.dir, name), name);
      app.pick('pick_file_uris', names.map((name) => app.fixture(name)));
      await ui.hit('canvas-add-media-btn');
      await ui.expect('six files stand side by side', `(() => { const r = all('[data-testid=canvas-block-file]').map(b => ({ x: b.offsetLeft, y: b.offsetTop, w: b.offsetWidth, h: b.offsetHeight }));
        return r.length === 6 && r.every((a, i) => r.every((b, j) => i === j || a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y)); })()`);
      await ui.expect('and are selected together', "visible(id('canvas-multi-align-bar'))");
      await ui.read("id('notes-canvas-stage-root').focus()");
      await ui.ctrl('z');
      await ui.expect('one undo removes them all', count + ' === 0');

      // A stored height that no longer fits, as after a change of fonts.
      await ui.read(`window.__TAURI_INTERNALS__.invoke('notes_save_page_patch', ${JSON.stringify({
        pageId, viewport: null, deleteBlockIds: [], deleteEdgeIds: [], sourceViewId: null,
        upsertBlocks: [40, 400].map((y, i) => ({
          id: 'look-' + i, page_id: pageId, block_type: 'text', x: 200, y, w: 240, h: 200, z_index: 1,
          payload_json: JSON.stringify({ text: 'only looking ' + i, bg: 'default' }), attachment_ids: [], file_id: null, canonical_key: null,
          source_uri: null, anchor_json: null, source_missing: false, fallback_text: null, schema_version: 1, updated_at: 1,
        })),
        upsertEdges: [{ id: 'look', page_id: pageId, from_block_id: 'look-0', to_block_id: 'look-1', from_port: 'right', to_port: 'right',
          style_json: '{"curve":"bezier"}', label: 'depends on', updated_at: 1 }],
      })})`);
      await ui.wait(count + ' === 2');
      // Wait for ResizeObserver to update block.h in React state (reflected by the SVG edge start Y)
      // before measuring/clicking the edge label.
      await ui.wait(`(() => { const m = /^M\\s+[\\d.]+\\s+([\\d.]+)/.exec(id('canvas-edge-path')?.getAttribute('d') ?? ''); return !!m && Number(m[1]) < 120; })()`, 'seeded edge path settled');
      await ui.expect('the label lies on the curve', `(() => { const p = id('canvas-edge-path'), m = p.getPointAtLength(p.getTotalLength() / 2), t = q('[data-edge-id] text');
        return Math.hypot(m.x - t.getAttribute('x'), m.y - 6 - t.getAttribute('y')) < 3; })()`);
      await ui.click("q('[data-edge-id] text')");
      await ui.expect('and selects the connector', "visible(id('canvas-edge-end-to'))");
      await ui.key('Escape');
      await pause(1200);
      const before = await load();
      await app.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...at(800, 300), deltaX: 0, deltaY: 40 });
      await pause(1600);
      const after = await load();
      if (after.viewport.y !== before.viewport.y - 40) throw Error('The view was not stored');
      if (after.page.updated_at !== before.page.updated_at || JSON.stringify(after.blocks) !== JSON.stringify(before.blocks)) {
        throw Error('Looking at a page changed it');
      }
      ui.steps.push('panning stores the view and leaves notes and date alone');
    },
  },
  {
    name: 'phase2-canvas-drag-blur',
    checks: ['P2-37:5'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await shape(ui, app, 'rect', at(120, 160), at(280, 256));
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved') && !id('titlebar-dirty-dot')`);
      const saves = app.calls.get('notes_save_page_patch') ?? 0;
      await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at(200, 208), button: 'left', buttons: 1, clickCount: 1 });
      await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at(280, 248), buttons: 1 });
      const x = `${boxOf("id('canvas-block-shape')")}.x`;
      await ui.wait(`${x} === 200`);
      await ui.read("window.dispatchEvent(new Event('blur'))");
      await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at(340, 280), button: 'left', clickCount: 1 });
      await ui.read('new Promise(done => setTimeout(done, 1100))');
      if ((app.calls.get('notes_save_page_patch') ?? 0) <= saves) throw Error('Lost drag on window blur');
      await ui.restart();
      await ui.wait("visible(id('canvas-block-shape'))", 'restored canvas', 12000);
      await ui.expect('blur ends the drag and persists the last visible position', `${x} === 200`);
    },
  },
  {
    name: 'phase2-canvas-large-dark-export',
    checks: ['P2-35:8', 'P2-35:9', 'P2-37:6'],
    async run(ui, app) {
      await openCanvas(ui);
      await ui.ctrl(',');
      await ui.click(`id('settings-theme-dark')`);
      await ui.key('Escape');
      await ui.wait(`document.documentElement.dataset.theme === 'dark'`);
      // 1,000 notes and shapes with 200 connectors, pasted in one go.
      await ui.read(`(() => {
        const kinds = [
          i => ['text', { text: 'Note ' + i, bg: i % 6 ? 'default' : 'yellow' }],
          i => ['shape', { kind: 'rect', text: 'Shape ' + i, color: 'blue', filled: true }],
          i => ['table', { rows: [['Row ' + i, 'b'], ['c', 'd']] }],
        ];
        const blocks = Array.from({ length: 1000 }, (_, i) => {
          const [block_type, payload] = kinds[i % 3](i);
          return { id: 'b' + i, block_type, x: (i % 40) * 260, y: Math.floor(i / 40) * 160, w: 220, h: 100, z_index: i,
            payload_json: JSON.stringify(payload), attachment_ids: [], schema_version: 1 };
        });
        const edges = Array.from({ length: 200 }, (_, i) => ({ from_block_id: 'b' + i, to_block_id: 'b' + (i + 1), style_json: '{}' }));
        window.qaClip = { clip: JSON.stringify({ version: 1, pageId: '', blocks, edges }), text: '' };
      })()`);
      await paste(ui);
      await ui.wait(`all('[data-testid=canvas-edge-path]').length > 0 && all('[data-testid=canvas-edge-path]').length < 200`, 'culled visible connectors', 15000);
      const mounted = await ui.read(`all('[data-block-id]').length`);
      await copy(ui, 'copy');
      await ui.expect('copy includes selected objects outside the viewport',
        'JSON.parse(window.qaClip.clip).blocks.length === 1000 && JSON.parse(window.qaClip.clip).edges.length === 200');
      await ui.key('Escape');
      await ui.expect('only blocks near the view are mounted', `all('[data-block-id]').length < 400`);
      await ui.wait(`${saveStatus}.includes('Saved')`, 'saved', 15000);

      // Frame times while dragging the page about.
      await app.send('Performance.enable');
      const taskMs = async () => (await app.send('Performance.getMetrics')).metrics.find(m => m.name === 'TaskDuration').value * 1000;
      const before = await taskMs();
      const pace = await ui.read(`new Promise(done => {
        const stage = id('notes-canvas-stage'), r = stage.getBoundingClientRect(), times = []; let last, n = 0;
        const step = now => { if (last) times.push(now - last); last = now;
          stage.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 40, clientX: r.left + 200, clientY: r.top + 200 }));
          if (++n < 90) requestAnimationFrame(step); else { times.sort((a, b) => a - b); done({ p50: times[44], p95: times[84] }); } };
        requestAnimationFrame(step);
      })`);
      ui.metrics.canvasPanFrameP50 = pace.p50;
      ui.metrics.canvasPanFrameP95 = pace.p95;
      ui.metrics.canvasPanTask90 = Math.round(await taskMs() - before);
      await app.send('Performance.disable');
      if (mounted >= 400) throw Error(`Selection mounted ${mounted} blocks; pan tasks ${ui.metrics.canvasPanTask90} ms`);
      ui.steps.push(`kept ${mounted} blocks mounted with 1,000 selected`);

      // Sample the decoded file at 1/4 logical size, including offscreen cells.
      // A lost GPU surface can produce a valid, full-size, completely blank file.
      await ui.read(`(() => {
        window.qaInspectPng = bitmap => {
          const preview = document.createElement('canvas');
          preview.width = (39 * 260 + 220 + 96) / 4;
          preview.height = (24 * 160 + 100 + 96) / 4;
          const ctx = preview.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(bitmap, 0, 0, preview.width, preview.height);
          const pixels = new Uint32Array(ctx.getImageData(0, 0, preview.width, preview.height).data.buffer);
          const hasInk = i => {
            const left = (48 + (i % 40) * 260) / 4;
            const top = (48 + Math.floor(i / 40) * 160) / 4;
            for (let y = 1; y < 24; y++) {
              for (let x = 1; x < 54; x++) {
                if (pixels[(top + y) * preview.width + left + x] !== pixels[0]) return true;
              }
            }
            return false;
          };
          window.qaPaintedBlocks = Array.from({ length: 1000 }, (_, i) => i).filter(hasInk).length;
        };
      })()`);
      app.pick('pick_directory_uri', app.fixture('.'));
      const started = performance.now();
      await ui.click(`id('canvas-more-menu-btn')`);
      await ui.click(`id('canvas-export-png-btn')`);
      // Poll only for completion. Returning the whole data URL here would transfer it twice.
      await ui.wait(`(!!window.qaPng && !!id('canvas-notice-info')) || !!id('canvas-notice-error')`, 'large PNG', 60000);
      if (await ui.read("!!id('canvas-notice-error')")) throw Error('Large page could not be exported');
      ui.metrics.canvasExport1000 = Math.round(performance.now() - started);
      const timings = await ui.read(`Object.fromEntries(performance.getEntriesByType('measure')
        .filter(e => e.name.startsWith('ov:canvas:export:')).map(e => [e.name.split(':').at(-1), e.duration]))`);
      for (const phase of ['scene', 'decode', 'draw', 'encode', 'save']) {
        if (!Number.isFinite(timings[phase])) throw Error(`Missing PNG phase: ${phase}`);
        ui.metrics['canvasExport.' + phase] = timings[phase];
      }
      ui.metrics.canvasExportBridge = await ui.read('window.qaPng.bridgeMs');
      await ui.expect('high resolution output retains the full scene',
        'window.qaPng.width > 10000 && window.qaPng.height > 3900 && !!id("canvas-notice-info")');
      const png = await ui.read('window.qaPng?.data');
      if (!png) throw Error('Large page could not be exported');
      await writeFile(generated('canvas-large.png'), Buffer.from(png.split(',')[1], 'base64'));
      const painted = await ui.read('window.qaPaintedBlocks');
      if (painted !== 1000) throw Error(`Only ${painted}/1000 exported regions contain ink`);
      ui.steps.push('all 1,000 block regions contain ink');
      await ui.expect('mounts only the view again afterwards', `all('[data-block-id]').length < 400`);

      await ui.read(`(() => { window.print = () => { window.qaSheet = q('.ov-canvas-print').cloneNode(true); window.dispatchEvent(new Event('afterprint')); }; })()`);
      await ui.ctrl('p');
      await ui.wait(`!!window.qaSheet && !q('.ov-canvas-print')`, 'sheet', 60000);
      await ui.read(`(() => { document.body.append(window.qaSheet); document.documentElement.dataset.ovPrint = 'canvas'; })()`);
      await app.send('Emulation.setEmulatedMedia', { media: 'print' });
      await ui.expect('prints dark text on white from the dark theme with all 200 connectors', `window.qaSheet.querySelectorAll('[data-testid=canvas-edge-path]').length === 200 && getComputedStyle(q('.ov-canvas-print')).getPropertyValue('--ov-fg').trim() === '#111827' && getComputedStyle(q('.ov-canvas-print')).getPropertyValue('--ov-hl-0-bg').trim() === '#fef08a'`);
      await app.send('Emulation.setEmulatedMedia', { media: '' });
      await ui.read(`(() => { window.qaSheet.remove(); delete document.documentElement.dataset.ovPrint; })()`);
    },
  },
  {
    name: 'phase2-canvas-reading-order',
    checks: ['P2-46:1'],
    async run(ui, app) {
      await openCanvas(ui);
      // Two frames side by side; the first note on the right starts a little higher.
      await ui.read(`(() => {
        const block = (id, block_type, x, y, w, h, payload) => ({ id, block_type, x, y, w, h, z_index: 1,
          payload_json: JSON.stringify(payload), attachment_ids: [], schema_version: 1 });
        const note = (id, x, y) => block(id, 'text', x, y, 200, 80, { text: 'note ' + id });
        const blocks = [
          block('f1', 'frame', 0, 0, 260, 320, { title: 'Left' }), block('f2', 'frame', 300, 0, 260, 320, { title: 'Right' }),
          note('b1', 320, 56), note('b2', 320, 200), note('a1', 20, 60), note('a2', 20, 200),
        ];
        window.qaClip = { clip: JSON.stringify({ version: 1, pageId: '', blocks, edges: [] }), text: '' };
      })()`);
      await paste(ui);
      await ui.wait(`all('[data-testid=canvas-block-text]').length === 4`);
      const order = ['Left', 'note a1', 'note a2', 'Right', 'note b1', 'note b2'];
      const copied = await copy(ui, 'copy');
      if (copied !== order.join('\n\n')) throw Error(`Copied in another order: ${JSON.stringify(copied)}`);
      ui.steps.push('copies frame by frame');

      await ui.key('Escape');
      await ui.ctrl('f');
      await ui.wait(`active() === id('canvas-search-input')`);
      await ui.type('note');
      for (const name of order.filter(name => name.startsWith('note'))) {
        await ui.expect(`search reaches ${name}`, `text(q('[data-search-match=active]')).includes('${name}')`);
        await ui.key('Enter');
      }
      await ui.key('Escape');

      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved')`);
      await mkdir(join(app.dir, 'reading-order'), { recursive: true });
      app.pick('pick_directory_uri', app.fixture('reading-order/'));
      await ui.click(`id('canvas-more-menu-btn')`);
      await ui.click(`id('canvas-export-markdown-btn')`);
      await ui.wait(`visible(id('canvas-notice-info'))`, 'exported', 8000);
      const [folder] = await readdir(join(app.dir, 'reading-order'));
      const [file] = (await readdir(join(app.dir, 'reading-order', folder))).filter(name => name.endsWith('.md'));
      const written = await readFile(join(app.dir, 'reading-order', folder, file), 'utf8');
      const sections = written.trim().split(/\n\n+/).slice(1);
      const expected = order.map(name => name.startsWith('note') ? name : `## ${name}`);
      if (JSON.stringify(sections) !== JSON.stringify(expected)) throw Error(`Exported in another order: ${JSON.stringify(written)}`);
      ui.steps.push('exports each note under the heading of its frame');
    },
  },
  {
    name: 'phase2-canvas-long-note-typing',
    checks: ['P2-46:3'],
    async run(ui, app) {
      await openCanvas(ui);
      const source = Array.from({ length: 2000 }, (_, i) =>
        line(`第 ${i} 段记录，包含`, marked('粗体内容', 'bold'), '和', marked('高亮文字', 'highlight'), '以及', marked('参考链接', 'link', { href: `https://example.org/${i}` }), '。'));
      await ui.read(`(() => {
        const blocks = [{ id: 'long', block_type: 'text', x: 0, y: 0, w: 460, h: 400, z_index: 1,
          payload_json: ${JSON.stringify(noteOf(...source))}, attachment_ids: [], schema_version: 1 }];
        window.qaClip = { clip: JSON.stringify({ version: 1, pageId: '', blocks, edges: [] }), text: '' };
      })()`);
      await paste(ui);
      await ui.wait(`!!id('canvas-block-text')`, 'long note', 15000);
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved')`, 'saved', 15000);
      await ui.key('Enter');
      if (!await ui.read(`!!id('canvas-block-textarea')`)) {
        await ui.read(`id('canvas-block-text').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))`);
      }
      await ui.wait(`!!id('canvas-block-textarea')`, 'editor', 15000);
      await ui.read(`(() => {
        const body = id('canvas-block-textarea'); body.focus();
        getSelection().collapse(body.children[1000].firstChild, 0);
        window.qaKeys = []; let started = 0;
        addEventListener('input', () => { started = performance.now(); }, true);
        addEventListener('input', () => { window.qaKeys.push(performance.now() - started); });
      })()`);
      const typed = 'abcdefghijklmnopqrstuvwxyzabcd';
      for (const ch of typed) await ui.type(ch);
      const keys = await ui.read('window.qaKeys');
      if (keys.length !== typed.length) throw Error(`Expected ${typed.length} input events, got ${keys.length}`);
      // The first key writes the whole note once.
      ui.metrics.canvasLongNoteFirstKey = keys[0];
      ui.metrics.canvasLongNoteKeyP50 = keys.slice(1).sort((a, b) => a - b)[14];
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved')`, 'saved', 15000);
      const pageId = await ui.read(`q('[data-testid^="notes-page-item-"]').dataset.testid.replace('notes-page-item-', '')`);
      const stored = JSON.parse((await ui.read(
        `window.__TAURI_INTERNALS__.invoke('notes_load_page', {pageId:${JSON.stringify(pageId)}})`)).blocks[0].payload_json).doc.content;
      source[1000].content[0].text = typed + source[1000].content[0].text;
      if (JSON.stringify(stored) !== JSON.stringify(source)) throw Error('The stored note differs from what was typed');
      ui.steps.push('stores what was typed and leaves 1,999 paragraphs unchanged');
    },
  },
  {
    name: 'phase2-canvas-select-past-dock',
    checks: ['P2-46:4'],
    async run(ui, app) {
      await openCanvas(ui);
      await ui.read(`(() => {
        const block = (id, x, y, w, h, text) => ({ id, block_type: 'text', x, y, w, h, z_index: 1,
          payload_json: JSON.stringify({ text }), attachment_ids: [], schema_version: 1 });
        const blocks = [block('long', 0, 0, 460, 400, Array.from({ length: 300 }, (_, i) => 'Line ' + i + ' of the note').join('\\n')),
          block('beside', 500, 60, 200, 60, 'beside')];
        window.qaClip = { clip: JSON.stringify({ version: 1, pageId: '', blocks, edges: [] }), text: '' };
      })()`);
      await paste(ui);
      await ui.wait(`all('[data-testid=canvas-block-text]').length === 2`);
      await ui.key('Escape');
      const note = `all('[data-testid=canvas-block-text]').find(e => e.textContent.startsWith('Line 0'))`;
      // Bring the middle of the note into view, so that it runs on under the toolbar. Until the
      // page has measured the note, it would count as out of view and be unmounted.
      await ui.wait(`${note}.offsetHeight > 6000`, 'measured note');
      await ui.wait(`${saveStatus}.includes('Saved')`, 'saved');
      await ui.read(`id('notes-canvas-stage').dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 3000 }))`);
      await ui.wait(`${note}.getBoundingClientRect().top < -2000`);
      const view = await ui.read(`(() => {
        const stage = id('notes-canvas-stage').getBoundingClientRect(), dock = id('canvas-floating-dock').getBoundingClientRect(), n = ${note}.getBoundingClientRect();
        return { x: n.left + 12, y: stage.top + 40, dockX: Math.max(dock.left + 20, n.left + 20), dockY: dock.top + dock.height / 2, stageRight: stage.right - 30, bottom: stage.bottom };
      })()`);
      const mouse = (type, x, y, buttons) => app.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1 });
      await mouse('mousePressed', view.x, view.y, 1); await mouse('mouseReleased', view.x, view.y, 0);
      await ui.wait(`!!id('canvas-block-textarea')`);
      const line = (x, y) => ui.read(`Number(document.caretRangeFromPoint(${x}, ${y})?.startContainer.textContent.match(/Line (\\d+)/)?.[1])`);
      const first = await line(view.x, view.y);
      const lines = `getSelection().toString().split('\\n').filter(Boolean).length`;
      const places = { 'the toolbar': [view.dockX, view.dockY], 'the empty page': [view.stageRight, view.dockY - 60],
        'the status bar': [view.stageRight, view.bottom + 12] };
      for (const [name, to] of Object.entries(places)) {
        // Without a selection first: pressing on selected text would drag it.
        await ui.read('getSelection().collapseToEnd()');
        await mouse('mousePressed', view.x, view.y, 1);
        for (let i = 1; i <= 8; i++) await mouse('mouseMoved', view.x + (to[0] - view.x) * i / 8, view.y + (to[1] - view.y) * i / 8, 1);
        const height = await ui.read(`id('canvas-block-textarea').children[${first}].getBoundingClientRect().height`);
        const expected = Math.round((Math.min(to[1], view.bottom) - view.y) / height) + 1;
        const check = async when => {
          // The selection is put right before the next paint.
          await ui.read('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
          const count = await ui.read(lines);
          if (Math.abs(count - expected) > 2) throw Error(`Selecting down to ${name} took ${count} lines instead of about ${expected}, ${when}`);
        };
        await check('while dragging');
        await mouse('mouseReleased', ...to, 0);
        await check('after release');
        ui.steps.push(`selecting down to ${name} stops there`);
      }
      const works = `(() => { const r = id('canvas-tool-pan-btn').getBoundingClientRect();
        return id('canvas-tool-pan-btn').contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); })()`;
      // Pressing on the selected text drags it instead, which ends without a mouseup.
      await ui.read(`addEventListener('dragstart', () => { window.qaDragged = true; }, true)`);
      await mouse('mousePressed', view.x + 20, view.y + 60, 1);
      for (let i = 1; i <= 12; i++) await mouse('mouseMoved', view.x + 20 + i * 3, view.y + 60 + i * 3, 1);
      await ui.wait('window.qaDragged', 'text drag');
      await ui.expect('dragging selected text leaves the toolbar usable', works);
      await mouse('mouseReleased', view.x + 60, view.y + 100, 0);
      await ui.hit('canvas-tool-pan-btn');
      await ui.expect('the toolbar works again afterwards', `id('canvas-tool-pan-btn').ariaPressed === 'true'`);
    },
  },
  {
    name: 'phase2-canvas-narrow-window',
    checks: ['P2-35:4', 'P2-35:6'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await app.send('Emulation.setDeviceMetricsOverride', { width: 720, height: 560, deviceScaleFactor: 1, mobile: false });
      const inside = name => `(() => { const s = id('notes-canvas-stage').getBoundingClientRect(), b = id('${name}').getBoundingClientRect(); return b.left >= s.left - 1 && b.right <= s.right + 1; })()`;
      await ui.expect('tools stay inside a narrow canvas', inside('canvas-floating-dock'));
      await shape(ui, app, 'line', at(60, 60), at(260, 160));
      await ui.expect('style bar stays inside', inside('canvas-style-bar'));
      await ui.key('Escape');
      const beside = at(230, 80);
      await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...beside, button: 'left', clickCount: 1 });
      await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...beside, button: 'left', clickCount: 1 });
      await ui.expect('the empty corner beside a slanted line still takes text', `active() === id('canvas-block-textarea')`);
      await ui.type('\`\`\`js ');
      await ui.type('const answer = 42;');
      await ui.key('Escape');
      await ui.expect('code is colored', `all('pre code span[class]', id('canvas-block-text')).length > 1 && text(q('pre', id('canvas-block-text'))).trim() === 'const answer = 42;'`);
      await ui.click(`id('canvas-add-table-btn')`);
      await ui.wait(`active() === id('canvas-table-cell-0-0')`);
      await ui.type('A very long cell without any reason to be this long ' + 'x'.repeat(200));
      await ui.key('Escape');
      await ui.expect('long cells wrap inside the table', `(() => { const t = q('table', id('canvas-block-table')); return t.scrollWidth <= t.clientWidth + 1; })()`);
    },
  },
  {
    name: 'phase2-canvas-frames-and-shapes',
    checks: ['P2-35:1', 'P2-35:3', 'P2-35:4'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await shape(ui, app, 'rect', at(120, 160), at(280, 256));
      await shape(ui, app, 'ellipse', at(360, 160), at(520, 256));
      await ui.expect('drawn at the pointer', `(() => { const b = ${boxOf(`all('[data-testid=canvas-block-shape]')[0]`)}; return b.x === 120 && b.y === 160 && b.w === 160 && b.h === 96; })()`);
      await ui.ctrl('a');
      await ui.ctrl('g');
      await ui.wait(`active() === id('canvas-frame-title-input')`);
      await ui.type('Plan');
      await ui.key('Enter');
      await ui.expect('frame surrounds the selection', `(() => { const b = ${boxOf(`id('canvas-block-frame')`)}; return b.x <= 96 && b.y <= 136 && b.x + b.w >= 544 && text(id('canvas-frame-title')) === 'Plan'; })()`);

      const title = await ui.point(`id('canvas-frame-title')`);
      await drag(app, title, { x: title.x + 80, y: title.y + 40 });
      await ui.expect('frame carries its shapes', `(() => { const b = ${boxOf(`all('[data-testid=canvas-block-shape]')[0]`)}; return b.x === 200 && b.y === 200; })()`);
      await ui.ctrl('z');
      await ui.expect('one undo brings all back', `${boxOf(`all('[data-testid=canvas-block-shape]')[0]`)}.x === 120`);

      const inside = at(320, 208);
      await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...inside, button: 'left', clickCount: 1 });
      await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...inside, button: 'left', clickCount: 1 });
      await ui.expect('single-click inside a frame does not spawn a text box', `!id('canvas-block-textarea')`);
      await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...inside, button: 'left', clickCount: 2 });
      await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...inside, button: 'left', clickCount: 2 });
      await ui.wait(`active() === id('canvas-block-textarea')`);
      await ui.type('Typed inside');
      await ui.key('Escape');
      await ui.expect('double-click inside a frame adds non-overlapping text', `(() => {
        const t = id('canvas-block-text');
        if (!t || !text(t).includes('Typed inside')) return false;
        const tb = ${boxOf(`id('canvas-block-text')`)};
        return all('[data-testid=canvas-block-shape]').every(s => {
          const sb = s.getBoundingClientRect();
          const tr = t.getBoundingClientRect();
          return tr.right <= sb.left || tr.left >= sb.right || tr.bottom <= sb.top || tr.top >= sb.bottom;
        });
      })()`);

      const lowerSpot = at(320, 320);
      await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...lowerSpot, button: 'left', clickCount: 2 });
      await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...lowerSpot, button: 'left', clickCount: 2 });
      await ui.wait(`active() === id('canvas-block-textarea')`);
      await ui.type('士大夫');
      await ui.key('Escape');
      await ui.wait(`!id('canvas-block-textarea') && all('[data-testid=canvas-block-text]').length === 2`);
      await ui.expect('two stacked texts inside frame start separate', `(() => {
        const [t1, t2] = all('[data-testid=canvas-block-text]');
        const r1 = t1.getBoundingClientRect();
        const r2 = t2.getBoundingClientRect();
        return r1.bottom <= r2.top;
      })()`);
      const beforeGrowth = await ui.read(`(() => {
        const [t1, t2] = all('[data-testid=canvas-block-text]');
        const f = id('canvas-block-frame');
        return {
          y1: ${boxOf(`all('[data-testid=canvas-block-text]')[0]`)}.y,
          y2: ${boxOf(`all('[data-testid=canvas-block-text]')[1]`)}.y,
          fh: ${boxOf(`id('canvas-block-frame')`)}.h,
          ok: Boolean(t1 && t2 && f),
        };
      })()`);
      await ui.double(`all('[data-testid=canvas-block-text]')[0]`);
      await ui.wait(`active() === id('canvas-block-textarea')`);
      await ui.key('Enter');
      await ui.type('所发生的士大夫士大夫士大夫士大夫士大夫发范德萨发生的士大夫深度发到第三方大师傅似的手动阀手动阀啊房贷首付撒旦发达发达发大水发射点发士大夫撒地方撒地方的撒放大放大');
      await ui.expect('growing upper text pushes lower text down without overlap inside frame', `(() => {
        const [t1, t2] = all('[data-testid=canvas-block-text]');
        const f = id('canvas-block-frame');
        const r1 = t1.getBoundingClientRect();
        const r2 = t2.getBoundingClientRect();
        const fr = f.getBoundingClientRect();
        return r1.height > 72 && r1.bottom <= r2.top && r2.bottom <= fr.bottom && r1.right <= fr.right;
      })()`);
      await ui.key('Escape');
      await ui.ctrl('z');
      await ui.expect('one undo restores upper text, lower position, and frame height', `(() => {
        const b1 = ${boxOf(`all('[data-testid=canvas-block-text]')[0]`)};
        const b2 = ${boxOf(`all('[data-testid=canvas-block-text]')[1]`)};
        const bf = ${boxOf(`id('canvas-block-frame')`)};
        return b1.y === ${beforeGrowth.y1} && b2.y === ${beforeGrowth.y2} && bf.h === ${beforeGrowth.fh};
      })()`);

      // Double-click inside frame without typing, then click elsewhere -> no lingering placeholder box.
      const beforeEmptyDouble = await ui.read(`all('[data-testid=canvas-block-text]').length`);
      const ephemSpot = at(320, 208);
      await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...ephemSpot, button: 'left', clickCount: 2 });
      await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...ephemSpot, button: 'left', clickCount: 2 });
      await ui.wait(`active() === id('canvas-block-textarea')`);
      await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...ephemSpot, button: 'left', clickCount: 1 });
      await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...ephemSpot, button: 'left', clickCount: 1 });
      await ui.expect('empty double-clicked text box inside frame is discarded', `!id('canvas-block-textarea') && all('[data-testid=canvas-block-text]').length === ${beforeEmptyDouble}`);

      // P2-58: dragging newly created editing text, table, and frame via external drag handles.
      const emptySpot = at(680, 120);
      await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...emptySpot, button: 'left', clickCount: 1 });
      await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...emptySpot, button: 'left', clickCount: 1 });
      await ui.wait(`active() === id('canvas-block-textarea')`);
      // A note being typed in has no connector dots. They appear once it is only selected.
      await ui.expect('empty text shows its drag handle and no connector dots', `(() => {
        const tb = id('canvas-block-textarea').closest('[data-block-id]');
        return visible(id('canvas-block-drag-handle', tb)) && !id('canvas-block-port-top', tb);
      })()`);
      const emptyHandle = await ui.point(`id('canvas-block-drag-handle', id('canvas-block-textarea').closest('[data-block-id]'))`);
      const emptyBefore = await ui.read(boxOf(`id('canvas-block-textarea').closest('[data-block-id]')`));
      await drag(app, emptyHandle, { x: emptyHandle.x + 64, y: emptyHandle.y + 40 });
      await ui.expect('newly spawned empty text box drags via handle while staying in edit mode', `(() => {
        const tb = id('canvas-block-textarea')?.closest('[data-block-id]');
        if (!tb) return false;
        const b = ${boxOf(`id('canvas-block-textarea').closest('[data-block-id]')`)};
        return b.x > ${emptyBefore.x} && b.y > ${emptyBefore.y};
      })()`);
      await ui.key('Escape');

      await ui.click(`id('canvas-add-table-btn')`);
      await ui.wait(`!!id('canvas-block-table')`);
      const tableBefore = await ui.read(boxOf(`id('canvas-block-table')`));
      const tableHandle = await ui.point(`id('canvas-block-drag-handle', id('canvas-block-table'))`);
      await drag(app, tableHandle, { x: tableHandle.x + 64, y: tableHandle.y + 32 });
      await ui.expect('newly created table drags while editing', `${boxOf(`id('canvas-block-table')`)}.x > ${tableBefore.x}`);
      await ui.ctrl('z');
      await ui.ctrl('z');

      await ui.click(`id('canvas-add-frame-btn')`);
      await ui.wait(`all('[data-testid=canvas-block-frame]').length === 2 && active() === id('canvas-frame-title-input')`);
      const newFrameExpr = `all('[data-testid=canvas-block-frame]')[1]`;
      const frameBefore = await ui.read(boxOf(newFrameExpr));
      const frameHandle = await ui.point(`id('canvas-frame-drag-handle', ${newFrameExpr})`);
      await drag(app, frameHandle, { x: frameHandle.x + 64, y: frameHandle.y + 32 });
      await ui.expect('newly created frame drags via handle while editing title', `${boxOf(newFrameExpr)}.x > ${frameBefore.x}`);
      await ui.key('Escape');
      await ui.click(`id('canvas-style-stroke-dashed')`);
      await ui.click(`id('canvas-style-width-thick')`);
      await ui.click(`id('canvas-style-corner-sharp')`);
      await ui.click(`id('canvas-style-filled')`);
      await ui.expect('frame style bar stays inside and applies dashed thick sharp wireframe', `(() => {
        const f = ${newFrameExpr};
        const bar = id('canvas-style-bar').getBoundingClientRect();
        const st = id('notes-canvas-stage').getBoundingClientRect();
        return bar.left >= st.left && bar.right <= st.right
          && f.style.borderStyle === 'dashed'
          && f.style.borderWidth === '4px'
          && f.style.backgroundColor === 'transparent'
          && f.className.includes('rounded-none');
      })()`);
      for (let i = 0; i < 6; i += 1) await ui.ctrl('z');
      await ui.wait(`all('[data-testid=canvas-block-frame]').length === 1 && !id('canvas-block-table')`);

      // P2-59: verify triangle & double_arrow rendering then undo cleanly.
      await shape(ui, app, 'triangle', at(680, 120), at(800, 216));
      await shape(ui, app, 'double_arrow', at(680, 260), at(820, 260));
      await ui.expect('triangle and double_arrow render properly', `(() => {
        const tri = q('[data-shape-kind="triangle"] polygon');
        const da = q('[data-shape-kind="double_arrow"] [data-shape-line]');
        return !!tri && !!da && da.hasAttribute('marker-start') && da.hasAttribute('marker-end');
      })()`);
      // P2-72: selected arrow exposes endpoint handles and drags to slant without box resize grips.
      await ui.expect('selected double_arrow shows line endpoint handles',
        `visible(id('canvas-line-end-from')) && visible(id('canvas-line-end-to')) && !id('canvas-block-resize')`);
      const arrEnd = await ui.point(`id('canvas-line-end-to')`);
      await drag(app, arrEnd, { x: arrEnd.x, y: arrEnd.y + 80 });
      await ui.expect('dragging arrow endpoint updates line box height',
        `q('[data-shape-kind="double_arrow"]').closest('[data-block-id]').offsetHeight > 60`);
      await ui.ctrl('z');
      await ui.ctrl('z');
      await ui.ctrl('z');
      await ui.wait(`all('[data-testid=canvas-block-shape]').length === 2`);

      // P2-60: verify inline code on empty box, clean exit, and code block toolbar button.
      const codeSpot = at(680, 120);
      await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...codeSpot, button: 'left', clickCount: 1 });
      await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...codeSpot, button: 'left', clickCount: 1 });
      await ui.wait(`active() === id('canvas-block-textarea')`);
      await ui.click(`id('richtext-fmt-code')`);
      await ui.type('foo');
      await ui.click(`id('richtext-fmt-code')`);
      await ui.type(' bar');
      await ui.expect('inline code exits cleanly and keeps styled code span', `(() => {
        const ed = id('canvas-block-textarea');
        const c = ed?.querySelector('code');
        return !!c && c.textContent.replace(/\\u200b/g, '') === 'foo'
          && ed.textContent.replace(/\\u200b/g, '') === 'foo bar'
          && getComputedStyle(c).borderTopStyle === 'solid';
      })()`);
      await ui.key('Enter');
      await ui.click(`id('richtext-fmt-code-block')`);
      await ui.type('const n = 1;');
      await ui.expect('code block button creates bordered pre code block', `(() => {
        const pre = id('canvas-block-textarea')?.querySelector('pre');
        return !!pre && pre.textContent.includes('const n = 1;') && getComputedStyle(pre).borderTopStyle === 'solid';
      })()`);
      await ui.key('Escape');
      await ui.ctrl('z');
      await ui.wait(`all('[data-testid=canvas-block-text]').length === 2`);

      await drag(app, await ui.point(`all('[data-testid=canvas-block-shape]')[0]`), at(200, 440), 1);
      await ui.expect('Alt drag leaves the original', `all('[data-testid=canvas-block-shape]').length === 3 && ${boxOf(`all('[data-testid=canvas-block-shape]')[0]`)}.x === 120`);
      await ui.double(`all('[data-testid=canvas-block-shape]')[1]`);
      await ui.type('Oval');
      await ui.key('Escape');
      await ui.expect('shape text', `text(all('[data-testid=canvas-block-shape]')[1]) === 'Oval'`);
      await ui.ctrl('s');
      await ui.wait(`${saveStatus}.includes('Saved')`);
      await ui.restart();
      await ui.expect('frame, shapes and texts survive a restart', `text(id('canvas-frame-title')) === 'Plan' && all('[data-testid=canvas-block-shape]').length === 3 && text(id('notes-canvas-stage')).includes('Oval')`, 12000);
    },
  },
  {
    name: 'phase2-canvas-copy-between-pages',
    checks: ['P2-35:2'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await importPicture(ui, app);
      await shape(ui, app, 'diamond', at(60, 60), at(180, 160));
      await drag(app, await ui.point(`id('canvas-block-port-right', id('canvas-block-shape'))`), await ui.point(`id('canvas-block-image')`));
      await ui.expect('connected', `all('[data-testid=canvas-edge-path]').length === 1`);
      await ui.ctrl('a');
      await copy(ui, 'copy');
      await ui.click(`id('notes-pages-add-btn')`);
      await ui.wait(`!id('canvas-block-image') && all('[data-testid^="notes-page-item-"]').length === 2`);
      await paste(ui);
      await ui.expect('picture copied from another page is shown', `painted(q('img', id('canvas-block-image'))) && all('[data-testid=canvas-edge-path]').length === 1`, 8000);
      await ui.wait(`${saveStatus}.includes('Saved')`);
      await ui.ctrl('a');
      await copy(ui, 'cut');
      await ui.expect('cut empties the page', `!id('canvas-block-image') && !id('canvas-block-shape')`);
      await paste(ui);
      await ui.expect('and pastes back', `painted(q('img', id('canvas-block-image')))`, 8000);
      await ui.key('Escape');
      await ui.read(`(() => { addEventListener('copy', e => { window.qaMenuCopy = e.clipboardData.getData('${CLIP}'); }); })()`);
      await ui.right(`id('canvas-block-shape')`);
      await ui.click(`find('[role=menuitem]', 'Copy')`);
      await ui.expect('menu copy reaches the clipboard', `JSON.parse(window.qaMenuCopy || '{}').blocks?.length === 1 && !id('canvas-notice-error')`);
    },
  },
  {
    name: 'phase2-text-port-resize',
    checks: ['P2-13:4', 'P2-35:5'],
    async run(ui, app) {
      await openCanvas(ui);
      await ui.hit('canvas-add-text-btn');
      await ui.wait("active() === id('canvas-block-textarea')");
      await ui.type('Start');
      await ui.key('Escape');
      const block = "id('canvas-block-text')";
      const width = await ui.read(`${block}.offsetWidth`);
      for (const side of ['top', 'bottom', 'left', 'right']) {
        await ui.point(`id('canvas-block-port-${side}', ${block})`);
      }
      const right = await ui.point("id('canvas-block-port-right')");
      await drag(app, right, { x: right.x + 70, y: right.y + 80 });
      await ui.expect('right port creates a connected note without changing the width',
        `!!id('canvas-edge-path') && active() === id('canvas-block-textarea') && ${block}.offsetWidth === ${width}`);
      await ui.type('End');
      await ui.key('Escape');
      await ui.click(block);
      const edge = await ui.read(`(() => { const r = ${block}.getBoundingClientRect();
        return { x: r.right + 1, y: r.top + 7 }; })()`);
      await drag(app, edge, { x: edge.x - 60, y: edge.y });
      await ui.expect('the rest of the edge still resizes without adding a connector',
        `${block}.offsetWidth < ${width} && all('[data-testid=canvas-edge-path]').length === 1`);
    },
  },
  {
    name: 'phase2-canvas-connectors',
    checks: ['P2-35:5'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await shape(ui, app, 'rect', at(80, 80), at(240, 176));
      await shape(ui, app, 'rect', at(480, 80), at(640, 176));
      await shape(ui, app, 'rect', at(480, 320), at(640, 416));
      const port = side => ui.point(`id('canvas-block-port-${side}', all('[data-testid=canvas-block-shape]')[0])`);
      await ui.click(`all('[data-testid=canvas-block-shape]')[0]`);
      await drag(app, await port('right'), await ui.point(`all('[data-testid=canvas-block-shape]')[1]`));
      await ui.wait(`visible(id('canvas-style-bar'))`);
      await ui.click(`id('canvas-edge-arrows-both')`);
      await ui.click(`id('canvas-edge-dashed')`);
      await ui.click(`id('canvas-style-color-purple')`);
      await ui.click(`id('canvas-edge-curve-step')`);
      await ui.expect('connector look', `(() => { const p = id('canvas-edge-path'); return p.hasAttribute('marker-start') && p.hasAttribute('stroke-dasharray'); })()`);
      await ui.click(`id('canvas-edge-dotted')`);
      await ui.click(`id('canvas-edge-width-medium')`);
      await ui.expect('connector dotted medium look', `(() => { const p = id('canvas-edge-path'); return (p.getAttribute('stroke-dasharray') || '').startsWith('0.5 ') && p.getAttribute('stroke-linecap') === 'round' && Number(p.getAttribute('stroke-width')) >= 3.5; })()`);
      await drag(app, await ui.point(`id('canvas-edge-end-to')`), await ui.point(`all('[data-testid=canvas-block-shape]')[2]`));
      await ui.expect('attached to the lower shape', `(() => { const b = id('canvas-edge-path').getBBox(); return b.y + b.height > 300; })()`);
      await ui.click(`all('[data-testid=canvas-block-shape]')[0]`);
      await drag(app, await port('bottom'), at(160, 380));
      await ui.wait(`active() === id('canvas-block-textarea')`);
      await ui.type('Next step');
      await ui.key('Escape');
      await ui.expect('a line dropped on the page starts a note',
        `text(id('canvas-block-text')).includes('Next step') && all('[data-testid=canvas-edge-path]').length === 2 && getComputedStyle(id('canvas-block-text')).borderStyle === 'solid'`);

      // P2-67: target block displays 4 circular anchors, snaps preview, and accepts drops on the outer halo.
      const mouse = (type, p, buttons) => app.send('Input.dispatchMouseEvent', {
        type, x: p.x, y: p.y, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: 1, modifiers: 0,
      });
      await ui.click(`all('[data-testid=canvas-block-shape]')[0]`);
      const fromPort = await port('right');
      const targetTopOuter = await ui.read(`(() => { const r = all('[data-testid=canvas-block-shape]')[1].getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top - 6 }; })()`);
      await mouse('mouseMoved', fromPort, 0);
      await mouse('mousePressed', fromPort, 1);
      await mouse('mouseMoved', targetTopOuter, 1);
      await ui.expect('four target anchors shown with top highlighted and preview snapped',
        `visible(id('canvas-edge-target-ring'))
          && ['top','right','bottom','left'].every(s => visible(id('canvas-edge-target-port-' + s)))
          && id('canvas-edge-target-port-top').dataset.active === 'true'
          && id('canvas-edge-preview').dataset.snapped === 'true'`);
      await mouse('mouseMoved', at(300, 420), 1);
      await ui.expect('target anchors hide when moving back to empty space',
        `!id('canvas-edge-target-ring') && id('canvas-edge-preview').dataset.snapped === 'false'`);
      await mouse('mouseMoved', targetTopOuter, 1);
      await ui.wait(`visible(id('canvas-edge-target-ring'))`);
      await mouse('mouseReleased', targetTopOuter, 0);
      await ui.expect('outer top halo drop connects to top anchor without adding a note',
        `all('[data-testid=canvas-edge-path]').length === 3 && all('[data-testid=canvas-block-text]').length === 1 && !id('canvas-edge-target-ring') && (() => {
          const endTo = id('canvas-edge-end-to').getBoundingClientRect();
          const b = all('[data-testid=canvas-block-shape]')[1].getBoundingClientRect();
          return Math.abs(endTo.left + endTo.width / 2 - (b.left + b.width / 2)) < 4 && Math.abs(endTo.top + endTo.height / 2 - b.top) < 4;
        })()`);

      // P2-69: double-click connector edits label inline, and Delete removes the selected connector.
      const edgeMid = await ui.read(`(() => {
        const p = all('[data-testid=canvas-edge-path]')[2];
        const m = p.getPointAtLength(p.getTotalLength() / 2);
        const s = p.ownerSVGElement.getBoundingClientRect();
        return { x: s.left + m.x, y: s.top + m.y };
      })()`);
      await mouse('mouseMoved', edgeMid, 0);
      await mouse('mousePressed', edgeMid, 1);
      await mouse('mouseReleased', edgeMid, 0);
      await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: edgeMid.x, y: edgeMid.y, button: 'left', buttons: 1, clickCount: 2, modifiers: 0 });
      await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: edgeMid.x, y: edgeMid.y, button: 'left', buttons: 0, clickCount: 2, modifiers: 0 });
      await ui.wait(`visible(id('canvas-edge-inline-label-input')) && active() === id('canvas-edge-inline-label-input')`);
      await ui.type('Flow');
      await ui.key('Enter');
      await ui.expect('inline label saved and editor closed',
        `!id('canvas-edge-inline-label-input') && Array.from(all('[data-edge-id] text')).some(t => text(t) === 'Flow')`);
      await ui.key('Delete');
      await ui.expect('selected connector deleted via Delete key',
        `all('[data-testid=canvas-edge-path]').length === 2`);
    },
  },
  {
    name: 'phase2-canvas-table-crop-export',
    checks: ['P2-35:6', 'P2-35:7', 'P2-35:8', 'P2-35:9'],
    async run(ui, app) {
      const at = await openCanvas(ui);
      await importPicture(ui, app);
      await ui.click(`id('canvas-image-crop-btn')`);
      const edge = await ui.point(`id('canvas-crop-w')`);
      const right = await ui.point(`id('canvas-crop-e')`);
      await drag(app, edge, { x: (edge.x + right.x) / 2 + 20, y: edge.y });
      await ui.click(`id('canvas-crop-apply')`);
      await ui.expect('cropped to the blue part, box follows', `!!id('canvas-image-cropped') && (() => { const b = ${boxOf(`id('canvas-block-image')`)}; return b.w === 400 && b.h > 380; })()`);
      await ui.key('Escape');

      await ui.click(`id('canvas-add-table-btn')`);
      await ui.wait(`active() === id('canvas-table-cell-0-0')`);
      await ui.type('Name');
      await ui.key('Tab');
      await ui.type('Count');
      await ui.key('Escape');
      await ui.expect('table shows its cells', `text(id('canvas-block-table')).includes('Count')`);
      await ui.ctrl('a');
      await ui.click(`id('canvas-align-top-btn')`);
      await ui.click(`id('canvas-dist-h-btn') ?? id('canvas-align-top-btn')`);

      const stage = await ui.read(`(() => { const r = id('notes-canvas-stage').getBoundingClientRect(); return r.width; })()`);
      await ui.key('Escape');
      await shape(ui, app, 'arrow', at(40, 40), at(Math.min(360, stage - 60), 40));
      await ui.click(`id('canvas-style-color-green')`);
      await ui.key('Escape');

      // A frame, a filled shape and a two-way curved connector, for all kinds of drawing at once.
      await shape(ui, app, 'ellipse', at(40, 100), at(180, 180));
      await ui.click(`id('canvas-style-color-purple')`);
      await ui.click(`id('canvas-style-filled')`);
      await ui.ctrl('g');
      await ui.wait(`active() === id('canvas-frame-title-input')`);
      await ui.type('Overview');
      await ui.key('Enter');
      await ui.click(`id('canvas-block-shape')`);
      await ui.click(`q('[data-shape-kind=ellipse]')`);
      await drag(app, await ui.point(`id('canvas-block-port-bottom', q('[data-shape-kind=ellipse]').closest('[data-block-id]'))`), await ui.point(`id('canvas-block-table')`));
      await ui.click(`id('canvas-edge-arrows-both')`);
      await ui.key('Escape');

      app.pick('pick_directory_uri', app.fixture('.'));
      await ui.click(`id('canvas-more-menu-btn')`);
      await ui.click(`id('canvas-export-png-btn')`);
      await ui.expect('PNG written', `window.qaPng?.width > 400 && text(id('canvas-notice-info')).includes('.png')`, 15000);
      const png = await ui.read('window.qaPng.data');
      await writeFile(generated('canvas-export.png'), Buffer.from(png.split(',')[1], 'base64'));
      const colors = await ui.read(`(async () => {
        const image = new Image(); image.src = window.qaPng.data; await image.decode();
        const c = document.createElement('canvas'); c.width = image.width; c.height = image.height;
        const g = c.getContext('2d'); g.drawImage(image, 0, 0);
        const d = g.getImageData(0, 0, c.width, c.height).data; let blue = 0, red = 0, green = 0, dark = 0;
        for (let i = 0; i < d.length; i += 4) {
          const [r, gr, b] = [d[i], d[i + 1], d[i + 2]];
          if (b > 230 && r < 25 && gr < 25) blue++; else if (r > 230 && gr < 25 && b < 25) red++;
          else if (r < 60 && gr > 100 && b < 100) green++; else if (r < 70 && gr < 70 && b < 80) dark++;
        }
        return { blue, red, green, dark };
      })()`);
      if (colors.blue < 10000 || colors.red > 50 || colors.green < 100 || colors.dark < 100) {
        throw Error(`Exported picture has wrong contents ${JSON.stringify(colors)}`);
      }
      ui.steps.push('picture holds the cropped image, the colored arrow and text');

      // Keep the prepared sheet, then let the browser itself lay it out on paper.
      await ui.read(`(() => { window.print = () => { window.qaSheet = q('.ov-canvas-print').cloneNode(true); window.dispatchEvent(new Event('afterprint')); }; })()`);
      await ui.click(`id('notes-canvas-stage-root')`);
      await ui.key('Escape');
      await ui.ctrl('p');
      await ui.expect('sheet prepared and removed again', `!!window.qaSheet && !q('.ov-canvas-print')`, 15000);
      await ui.expect('arrowheads do not depend on the hidden page', `all('[marker-end]', window.qaSheet).length === 2 && all('[marker-end]', window.qaSheet).every(e => { const name = e.getAttribute('marker-end').slice(5, -1); return q('[id="' + name + '"]', window.qaSheet) && !document.getElementById(name); })`);
      await ui.read(`(() => { document.body.append(window.qaSheet); document.documentElement.dataset.ovPrint = 'canvas'; })()`);
      const { data } = await app.send('Page.printToPDF', { preferCSSPageSize: true, printBackground: true });
      const pdf = Buffer.from(data, 'base64');
      await writeFile(generated('canvas-print.pdf'), pdf);
      await ui.read(`(() => { window.qaSheet.remove(); delete document.documentElement.dataset.ovPrint; })()`);
      const pages = pdf.toString('latin1').match(/\/Type\s*\/Page\b(?!s)/g)?.length;
      if (pages !== 1) throw Error(`Expected one printed page, got ${pages}`);
      ui.steps.push('prints on one page');

      const before = await readFile(join(app.dir, 'halves.png'));
      if (!before.length) throw Error('The original picture must be left alone');
    },
  },
];
