import { setTimeout as sleep } from 'node:timers/promises';

// Expressions read the same DOM a user sees. Input is dispatched to the isolated browser
// (including hit testing and focus), never to the OS or to React internals.
const helpers = `
  const q = (s, root=document) => root?.querySelector(s),
    all = (s, root=document) => [...(root?.querySelectorAll(s) ?? [])],
    id = (name, root) => q('[data-testid="'+name+'"]', root),
    visible = e => e?.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) && e.getClientRects().length>0,
    // Flex layout can insert a line break between the visible name and its suffix.
    text = e => visible(e) ? (e.role === 'tab' ? e.textContent : e.innerText ?? e.textContent) : '',
    find = (s, needle, root) => all(s,root).find(e => text(e).includes(needle)),
    btn = name => all('button').find(e => visible(e) && [e.ariaLabel,e.title,text(e).trim()].includes(name)),
    row = name => find('[data-testid="explorer-item"]',name),
    tab = name => find('[role=tab]',name),
    painted = e => visible(e) && e.complete && e.naturalWidth > 0 && e.naturalHeight > 0,
    active = () => document.activeElement,
    frameText = () => all('iframe').filter(visible).map(e=>e.contentDocument?.body?.innerText ?? '').join(' '),
    pixel = (e,x=.5,y=.5) => {
      if(!painted(e)) return [];
      const ctx=document.createElement('canvas').getContext('2d');
      ctx.drawImage(e,Math.floor(x*e.naturalWidth),Math.floor(y*e.naturalHeight),1,1,0,0,1,1);
      return [...ctx.getImageData(0,0,1,1).data];
    };
`;
const quoted = JSON.stringify;

export function actions(app) {
  const steps = [];
  async function read(expr) {
    const result = await app.send('Runtime.evaluate', {
      expression: `(() => {${helpers}return (${expr});})()`, returnByValue: true, awaitPromise: true,
    });
    if (result.exceptionDetails) throw Error(`DOM query: ${result.exceptionDetails.exception?.description?.split('\n')[0]}`);
    return result.result.value;
  }
  async function wait(expr, label = expr, timeout = 4500) {
    const start = performance.now();
    do {
      if (app.issues.length) throw Error(app.issues[0]);
      const value = await read(expr);
      if (value) return value;
      await sleep(35);
    } while (performance.now() - start < timeout);
    throw Error(`Expected ${label}`);
  }
  async function expect(label, expr, timeout) {
    await wait(expr, label, timeout);
    steps.push(label);
  }
  async function point(expr) {
    return wait(`(() => {
      const e = ${expr}; if (!e) return;
      e.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
      const r=e.getBoundingClientRect(), x=r.left+r.width/2, y=r.top+r.height/2;
      if(r.width && r.height && !e.disabled && e.contains(document.elementFromPoint(x,y))) return {x,y};
    })()`, `clickable ${expr}`);
  }
  async function click(expr, { count = 1, button = 'left', modifiers = 0 } = {}) {
    const pos = await point(expr);
    const mouse = (type, params) => app.send('Input.dispatchMouseEvent', { type, ...pos, ...params, modifiers });
    await mouse('mouseMoved');
    for (let clickCount = 1; clickCount <= count; clickCount++) {
      await mouse('mousePressed', { button, clickCount });
      await mouse('mouseReleased', { button, clickCount });
    }
    steps.push(`${button === 'right' ? 'context' : count === 2 ? 'double' : 'click'} ${expr}`);
  }
  async function key(key, modifiers = 0) {
    const keys = { Enter: 13, Escape: 27, ' ': 32, Tab: 9, Backspace: 8, ArrowLeft: 37, ArrowUp: 38,
      ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, PageUp: 33, PageDown: 34, ContextMenu: 93, ',': 188, '/': 191, '=':187 };
    const code = ({ ' ': 'Space', ',': 'Comma', '/': 'Slash', '=': 'Equal' })[key]
      ?? (key.length === 1 ? `Key${key.toUpperCase()}` : key);
    const windowsVirtualKeyCode = keys[key] ?? (/^F\d+$/.test(key) ? 111 + Number(key.slice(1)) : key.toUpperCase().charCodeAt(0));
    const params = { key, code, windowsVirtualKeyCode, modifiers };
    await app.send('Input.dispatchKeyEvent', { ...params, type: 'keyDown', ...(key.length === 1 && !modifiers ? { text: key } : {}) });
    await app.send('Input.dispatchKeyEvent', { ...params, type: 'keyUp' });
    steps.push(`key ${modifiers}:${key}`);
  }
  async function type(value) {
    await app.send('Input.insertText', { text: value });
    steps.push('type');
  }
  async function ready() {
    await wait(`performance.getEntriesByName('ov:boot:session_ready').length && visible(id('app-titlebar'))`, 'mounted shell and restored session', 12000);
  }
  async function open(...names) {
    app.pick('pick_file_uris', names.map(app.fixture));
    await click(`q('button[aria-label="Open File"]')`);
    steps.push(`choose ${names.join(',')}`);
  }
  async function folder(name) {
    app.pick('pick_directory_uri', app.fixture(name));
    await click(`btn('Open Folder')`);
    await wait(`visible(id('explorer-view'))`);
  }
  async function restart(...names) {
    const before = app.calls.get('window_close') ?? 0;
    await click(`q('#root [role=menubar] [role=menuitem]')`);
    await click(`id('file-menu-quit-btn')`);
    for (let n = 0; (app.calls.get('window_close') ?? 0) === before; n++) {
      if (n > 150) throw Error('File > Quit did not finish flushing the workspace');
      await sleep(30);
    }
    await app.restart(names);
    await ready();
    steps.push(`new page + restarted Rust engine, same SQLite; launch: ${names.join(',')}`);
  }
  async function paste(value) {
    // A page-local ClipboardEvent uses real paste handlers without reading or changing the OS clipboard.
    await read(`(() => {const data=new DataTransfer(); data.setData('text/plain',${quoted(value)});
      active().dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));})()`);
    steps.push('paste synthetic text');
  }
  async function diagnostic() {
    return read(`({controls:[...new Set(all('[data-testid]').filter(visible).map(e=>e.dataset.testid).filter(x=>/^[a-zA-Z0-9_-]{1,60}$/.test(x)))].slice(0,85), focus:active()?.tagName, alert:!!q('[role=alert]')})`);
  }
  return { expect, read, wait, click, key, type, open, folder, restart, ready, diagnostic, steps, point, paste, metrics: {},
    ctrl: keyName => key(keyName, 2), double: expr => click(expr, { count: 2 }),
    right: expr => click(expr, { button: 'right' }), button: name => click(`btn(${quoted(name)})`),
    hit: name => click(`id(${quoted(name)})`), item: name => click(`row(${quoted(name)})`),
  };
}
