// Windows release exercise for P2-52 (docs/manual-qa.md#phase2-stability-1).
// Uses synthetic files only. The system clipboard and the real microphone are never touched.
//   $env:OV_NOTES_QA_TARGET='review-p252'; node tests/e2e/stability-desktop.mjs [case ...]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openNativeQa, openNotes, python } from './support/native.mjs';

const qa = await openNativeQa('--use-fake-device-for-media-stream --use-fake-ui-for-media-stream');
const { runDir, launch, quit, screenshot } = qa;
const stamp = 'p252-' + Date.now();
const only = process.argv.slice(2);
const wanted = name => !only.length || only.includes(name);

const DIRTY = "visible(id('titlebar-dirty-dot'))";
const editorText = "all('.cm-line').map(e => e.textContent).join('\\n')";

/** A click that may end the app before the mouse button is reported as released. */
const hitLast = (ui, name) => ui.hit(name).catch(e => { if (!String(e).includes('closed')) throw e; });
async function sample(name, content) {
  const path = join(runDir, `${stamp}-${name}`);
  await writeFile(path, content, { flag: 'wx' });
  return path;
}
async function onDisk(path, expected, label) {
  for (let n = 0; n < 100; n++) {
    if (await readFile(path, 'utf8') === expected) return;
    await sleep(50);
  }
  assert.equal(await readFile(path, 'utf8'), expected, label);
}
async function edit(ui, name) {
  await ui.click(`tab('${stamp}-${name}')`);
  await ui.wait("visible(id('log-line-0'))", 'text is shown', 12000);
  await ui.ctrl('e');
  await ui.wait("visible(q('.cm-content')) && active() === q('.cm-content')", 'editor has focus', 12000);
}
// The sidebar marks the open page only by its weight.
const OPEN_PAGE = "q('[data-testid^=notes-page-item-] .font-semibold')?.closest('button').dataset.testid";
async function newPage(ui) {
  const before = await ui.read(OPEN_PAGE);
  await ui.hit('notes-pages-add-btn');
  // Typing before the new page opens would still go to the previous one.
  await ui.wait(`${OPEN_PAGE} && ${OPEN_PAGE} !== '${before}' && !q('[data-testid^=canvas-block-]') && visible(id('canvas-save-status'))`, 'an empty page is open', 12000);
  return before;
}
async function save(ui, path, expected, label) {
  await ui.click("q('.cm-line')");
  await ui.ctrl('s');
  await onDisk(path, expected, label);
  await ui.expect(label, `!${DIRTY}`);
}

if (wanted('encoding')) {
  const path = await sample('enc.txt', 'odd');
  await launch('encoding', [path], async ({ ui }) => {
    await edit(ui, 'enc.txt');
    await ui.type('mine ');
    await ui.expect('unsaved', DIRTY);
    await ui.hit('editor-more-menu-btn');
    await ui.hit('editor-reopen-encoding-toggle');
    await ui.hit('editor-reopen-enc-utf16_le');
    await ui.hit('dirty-close-discard');
    await ui.expect('the failure is reported', "visible(id('editor-save-error'))");
    await ui.expect('text is still there and unsaved', `${editorText} === 'mine odd' && ${DIRTY}`);
    await save(ui, path, 'mine odd', 'saved after the failed reopen');
  });
}

if (wanted('quit')) {
  const a = await sample('a.txt', 'a');
  const b = await sample('b.txt', 'b');
  await launch('quit', [a, b], async ({ ui, send, secondWindow, exited, running }) => {
    await ui.wait(`!!tab('${stamp}-a.txt') && !!tab('${stamp}-b.txt')`, 'both files open', 12000);
    await ui.right(`tab('${stamp}-b.txt')`);
    await ui.hit('ctx-detach-tab-btn');
    const second = await secondWindow();
    const other = second.ui;
    await ui.expect('the file moved to its own window', `!tab('${stamp}-b.txt')`, 20000);
    await edit(ui, 'a.txt');
    await ui.type('A1 ');
    await edit(other, 'b.txt');
    await other.type('B1 ');

    // One window agrees, the other refuses.
    await quit(ui);
    await other.wait("visible(id('dirty-close-dialog'))", 'the other window asks', 8000);
    await ui.hit('dirty-close-discard');
    await ui.expect('waits for the other window', "visible(id('quit-hold')) && id('quit-hold').contains(active())");
    await screenshot(send, 'quit-hold');
    // Real key events: `insertText` ignores the focus and writes at the editor's old caret.
    await ui.key('z');
    await ui.key('Backspace');
    await sleep(300);
    await ui.expect('input is held', `${editorText} === 'A1 a'`);
    await other.hit('dirty-close-cancel');
    await ui.expect('input is back and the text is unsaved again', `!id('quit-hold') && ${DIRTY} && ${editorText} === 'A1 a'`);
    assert.ok(running(), 'nothing may exit');
    await save(ui, a, 'A1 a', 'first window can save after the cancelled quit');

    // The window that agreed changes its mind while the other one is still asking.
    await ui.type('A2 ');
    await quit(ui);
    await ui.hit('dirty-close-discard');
    await ui.hit('quit-hold-cancel');
    await ui.expect('called off by the waiting window', `!id('quit-hold') && ${DIRTY}`);
    await other.hit('dirty-close-discard');
    await other.expect('its own discard is taken back as well', `!id('dirty-close-dialog') && !id('quit-hold') && ${DIRTY} && ${editorText} === 'B1 b'`);
    assert.ok(running(), 'nothing may exit');

    // Both agree.
    await quit(ui);
    await ui.hit('dirty-close-save');
    await ui.expect('waits again', "visible(id('quit-hold'))");
    await hitLast(other, 'dirty-close-save');
    assert.equal(await exited(), 0, 'both agreed');
    const [left, right] = [await readFile(a, 'utf8'), await readFile(b, 'utf8')];
    assert.ok(left.includes('A2 ') && left.replace('A2 ', '') === 'A1 a', left);
    assert.equal(right, 'B1 b');
    ui.steps.push('both files saved, exit code 0', ...other.steps.map(s => 'second: ' + s));
    return true;
  });
}

if (wanted('canvas-quit')) {
  const file = await sample('c.txt', 'c');
  await launch('canvas-quit', [file], async ({ ui, secondWindow, send, exited }) => {
    await ui.wait(`!!tab('${stamp}-c.txt')`, 'file opens', 12000);
    await ui.right(`tab('${stamp}-c.txt')`);
    await ui.hit('ctx-detach-tab-btn');
    const { ui: other } = await secondWindow();
    await openNotes(ui);
    await newPage(ui);
    await ui.hit('canvas-record-audio-btn');
    await sleep(1500);
    await edit(other, 'c.txt');
    await quit(other);
    await ui.expect('a recording in progress is not dropped', "visible(id('dirty-close-dialog'))", 8000);
    await screenshot(send, 'recording-quit');
    await hitLast(ui, 'dirty-close-save');
    // The other window has already agreed, so saving here ends the app.
    assert.equal(await exited(), 0, 'quits once the recording is saved');
    return true;
  });
  await launch('canvas-quit-reopen', [], async ({ ui }) => {
    await openNotes(ui);
    await ui.expect('the recording was saved as a block', "visible(id('canvas-block-audio')) || visible(id('canvas-audio-element'))", 12000);
  });
}

if (wanted('canvas-text')) {
  const file = await sample('t.txt', 't');
  const words = `${stamp} unsaved words`;
  await launch('canvas-text', [file], async ({ ui, secondWindow, result, running, exited }) => {
    await ui.wait(`!!tab('${stamp}-t.txt')`, 'file opens', 12000);
    await ui.right(`tab('${stamp}-t.txt')`);
    await ui.hit('ctx-detach-tab-btn');
    const { ui: other } = await secondWindow();
    await openNotes(ui);
    await newPage(ui);
    await ui.hit('canvas-add-text-btn');
    await ui.wait("active() === id('canvas-block-textarea')");
    // The menu is open beforehand, so quitting beats the canvas's own delayed save.
    await other.click("q('#root [role=menubar] [role=menuitem]')");
    await ui.type(words);
    await other.hit('file-menu-quit-btn');
    result.asked = await ui.wait("visible(id('dirty-close-dialog'))", 'asks about the canvas', 3000).catch(error => {
      if (running()) throw error;
      return false;
    });
    if (result.asked) await hitLast(ui, 'dirty-close-save');
    assert.equal(await exited(), 0, 'quits after saving');
    return true;
  });
  await launch('canvas-text-reopen', [], async ({ ui }) => {
    await openNotes(ui);
    await ui.hit('notes-notebook-search-input');
    await ui.type(words);
    await ui.expect('the last words were saved', "!!id('notes-notebook-search-hit')", 12000);
    await ui.hit('notes-notebook-search-input');
    await ui.key('Escape');
  });
}

if (wanted('typing')) {
  const path = await sample('typing.txt', 'x');
  let typed = 0;
  let written = '';
  await launch('typing', [path], async ({ ui, result, kill }) => {
    await edit(ui, 'typing.txt');
    const start = performance.now();
    let longest = 0;
    let last = start;
    while (performance.now() - start < 17000) {
      written += `${typed++} `;
      await ui.type(`${typed - 1} `);
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
      await sleep(100);
    }
    result.longestPauseMs = Math.round(longest);
    assert.ok(longest < 2000, 'typing must not pause long enough for the usual delay');
    result.typedMs = Math.round(performance.now() - start);
    await kill();
    ui.steps.push('terminated while typing');
    return true;
  });
  assert.equal(await readFile(path, 'utf8'), 'x', 'the file itself is untouched');
  const wal = (await readdir(join(qa.data, 'recovery'))).filter(n => n.endsWith('.wal'));
  assert.ok(wal.length >= 1, 'a recovery copy exists');
  await launch('typing-recovery', [], async ({ ui, result }) => {
    await ui.wait(`text(id('editor-recovery-banner')).includes('${stamp}-typing.txt')`, 'recovery is offered', 12000);
    await ui.hit('editor-recovery-restore');
    await ui.wait(`visible(q('.cm-content')) && ${editorText}.endsWith('x')`, 'draft restored', 12000);
    const restored = (await ui.read(editorText)).slice(0, -1);
    assert.ok(restored.length > 0 && written.startsWith(restored), 'restored text is what was typed');
    const kept = restored.trim().split(' ').length;
    const perWord = qa.report.results.find(r => r.label === 'typing').typedMs / typed;
    result.recovery = { typed, kept, lostSeconds: Math.round((typed - kept) * perWord / 100) / 10 };
    console.log('recovery', result.recovery);
    assert.ok(result.recovery.lostSeconds <= 11, 'at most about ten seconds are lost');
    await save(ui, path, restored + 'x', 'the recovered draft can be saved');
  });
}

if (wanted('overwrite')) {
  const path = await sample('ow.txt', 'base');
  await launch('overwrite', [path], async ({ ui, send }) => {
    const rows = "all('[data-testid=editor-conflict-row]').map(e => e.textContent).join('|')";
    await edit(ui, 'ow.txt');
    await ui.type('mine ');
    await writeFile(path, 'second version');
    await ui.ctrl('s');
    await ui.expect('conflict is shown', `visible(id('editor-conflict-modal')) && ${rows}.includes('second version')`);
    await writeFile(path, 'a third, longer version');
    await ui.hit('editor-conflict-force-overwrite');
    await ui.expect('the newer version is shown instead of being replaced', `${rows}.includes('a third, longer version')`);
    await screenshot(send, 'overwrite-again');
    assert.equal(await readFile(path, 'utf8'), 'a third, longer version');
    await ui.hit('editor-conflict-force-overwrite');
    await onDisk(path, 'mine base', 'overwritten after the second confirmation');
    await ui.expect('clean', `!id('editor-conflict-modal') && !${DIRTY}`);

    // Another program changes the file and keeps it to itself.
    await ui.click("q('.cm-line')");
    await ui.type('more ');
    await writeFile(path, 'changed by the program that holds it');
    const holder = spawn('python', ['-B', '-c', [
      'import ctypes, sys',
      'k = ctypes.WinDLL("kernel32", use_last_error=True)',
      'k.CreateFileW.restype = ctypes.c_void_p',
      'k.CreateFileW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p]',
      'h = k.CreateFileW(sys.argv[1], 0xC0000000, 0, None, 3, 0, None)',
      'assert h not in (None, ctypes.c_void_p(-1).value), ctypes.get_last_error()',
      'print("held", flush=True)',
      'sys.stdin.read()',
    ].join('\n'), path], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    try {
      await new Promise((ok, fail) => { holder.stdout.once('data', ok); holder.once('exit', () => fail(Error('not held'))); });
      await ui.ctrl('s');
      await ui.expect('says so instead of showing an empty file', "visible(id('editor-save-error')) && !id('editor-conflict-modal')", 12000);
      ui.steps.push('message: ' + await ui.read("text(id('editor-save-error'))"));
      await screenshot(send, 'unreadable');
      await ui.expect('text is kept', DIRTY);
    } finally {
      holder.stdin.end();
      await new Promise(ok => holder.once('exit', ok));
    }
    assert.equal(await readFile(path, 'utf8'), 'changed by the program that holds it');
    await ui.click("q('.cm-line')");
    await ui.ctrl('s');
    await ui.expect('the difference is shown once it can be read', `${rows}.includes('changed by the program')`);
    await ui.hit('editor-conflict-force-overwrite');
    await ui.expect('saved', `!id('editor-conflict-modal') && !${DIRTY}`);
  });
}

if (wanted('paste')) {
  const pages = [];
  await launch('paste', [], async ({ ui, result, send }) => {
    await openNotes(ui);
    // Noise does not compress, so storing this takes a moment, as a large screenshot would.
    result.pictureBytes = await ui.read(`(async () => {
      const c = document.createElement('canvas'); c.width = 2200; c.height = 1500;
      const x = c.getContext('2d'), d = x.createImageData(c.width, c.height);
      for (let i = 0; i < d.data.length; i += 65536) crypto.getRandomValues(d.data.subarray(i, i + 65536));
      for (let i = 3; i < d.data.length; i += 4) d.data[i] = 255;
      x.putImageData(d, 0, 0);
      window.qaPicture = new File([await new Promise(ok => c.toBlob(ok, 'image/png'))], 'big.png', { type: 'image/png' });
      return window.qaPicture.size;
    })()`);
    for (const leave of ['click', 'page']) {
      const label = `${stamp} ${leave}`;
      const previous = await newPage(ui);
      await ui.hit('canvas-add-text-btn');
      await ui.wait("active() === id('canvas-block-textarea')");
      await ui.type(label);
      const target = leave === 'click'
        ? await ui.read(`(() => { const s = id('notes-canvas-stage').getBoundingClientRect(), b = id('canvas-block-text').getBoundingClientRect();
            for (let y = s.top + 60; y < s.bottom - 60; y += 20) for (let x = s.left + 40; x < s.right - 40; x += 20) {
              if (x > b.left - 60 && x < b.right + 60 && y > b.top - 60 && y < b.bottom + 60) continue;
              const e = document.elementFromPoint(x, y); if (e && (e === id('notes-canvas-stage') || e.tagName === 'CANVAS')) return { x, y };
            } })()`)
        : await ui.point(`id('${previous}')`);
      assert.ok(target, 'somewhere to click');
      await ui.read(`(() => { window.qaLog = []; const t0 = performance.now();
        new MutationObserver(() => {
          const now = { editing: text(id('canvas-block-textarea')).includes('${label}'), picture: !!q('img', find('[data-testid=canvas-richtext-rendered]', '${label}')) };
          const last = window.qaLog.at(-1);
          if (!last || last.editing !== now.editing || last.picture !== now.picture) window.qaLog.push({ ...now, ms: Math.round(performance.now() - t0) });
        }).observe(document.body, { subtree: true, childList: true });
        const data = new DataTransfer(); data.items.add(window.qaPicture);
        active().dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data })); })()`);
      for (const type of ['mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { type, ...target, button: 'left', clickCount: 1 });
      }
      ui.steps.push(`pasted a picture, then ${leave}`);
      if (leave === 'click') {
        // The click on empty space opens the next typing spot, so another editor may be there.
        await ui.expect('the picture arrives in the block that was left', `!!q('img', find('[data-testid=canvas-richtext-rendered]', '${label}'))`, 15000);
        await screenshot(send, 'paste-click');
      } else {
        await ui.expect('the other page opens', `${OPEN_PAGE} === '${previous}'`, 15000);
      }
      await ui.expect('saved', `!${DIRTY}`, 15000);
      result[leave] = await ui.read('window.qaLog');
      pages.push(label);
    }
  });
  await launch('paste-reopen', [], async ({ ui, send }) => {
    await openNotes(ui);
    for (const label of pages) {
      await ui.hit('notes-notebook-search-input');
      await ui.ctrl('a');
      await ui.type(label);
      await ui.click(`find('[data-testid=notes-notebook-search-hit]', '${label}')`);
      await ui.expect(`${label}: picture survives a restart`, `(() => { const b = find('[data-testid=canvas-richtext-rendered]', '${label}'); const i = q('img', b); return b && painted(i) && i.naturalWidth === 2200; })()`, 15000);
    }
    await screenshot(send, 'paste-reopened');
  });
}

/** Fills in the open file dialog of this one process, as a user would. */
function chooseFile(pid, path) {
  python(`
import ctypes, sys, time
from ctypes import wintypes
u = ctypes.WinDLL("user32", use_last_error=True)
pid, path = int(sys.argv[1]), sys.argv[2]
P = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
u.GetDlgItem.restype = u.FindWindowExW.restype = wintypes.HWND
u.GetDlgItem.argtypes = [wintypes.HWND, ctypes.c_int]
u.FindWindowExW.argtypes = [wintypes.HWND, wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR]
u.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPCWSTR]
u.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
def dialog():
    found = []
    def each(h, _):
        owner = wintypes.DWORD(); u.GetWindowThreadProcessId(h, ctypes.byref(owner))
        name = ctypes.create_unicode_buffer(32); u.GetClassNameW(h, name, 32)
        if owner.value == pid and name.value == "#32770" and u.IsWindowVisible(h): found.append(h)
        return True
    u.EnumWindows(P(each), 0)
    return found[0] if found else None
def edit(h):
    combo = u.GetDlgItem(h, 1148)
    inner = u.FindWindowExW(combo, None, "ComboBox", None) if combo else None
    return u.FindWindowExW(inner or combo, None, "Edit", None) if combo else None
end = time.time() + 15
while time.time() < end:
    h = dialog(); e = h and edit(h)
    if e:
        time.sleep(0.5)
        u.SendMessageW(e, 0x000C, 0, path)
        u.PostMessageW(h, 0x0111, 1, 0)
        break
    time.sleep(0.1)
else:
    raise SystemExit("no file dialog")
while time.time() < end and dialog(): time.sleep(0.1)
assert not dialog(), "dialog still open"
print("true")`, pid, path);
}

if (wanted('import')) {
  // A share on this very computer: nothing leaves it, but a visit shows up as a connection.
  const SHARE = `${stamp}-share`;
  const UNC = `file://127.0.0.1/${SHARE}/quoted.txt`;
  const archive = join(runDir, stamp + '.ovnote');
  python(`
import json, sys, zipfile
path, unc, stamp = sys.argv[1:4]
def block(i, kind, payload, atts=()):
    return dict(id=f"b{i}", page_id="p", block_type=kind, x=40.0 + 330 * i, y=60.0, w=300.0, h=160.0, z_index=i,
        payload_json=json.dumps(payload), attachment_ids=list(atts), file_id=None, canonical_key=None,
        source_uri=unc, anchor_json=None, source_missing=False, fallback_text=None, schema_version=1, updated_at=1)
page = dict(id="p", section_id="s", title=stamp + " import", sort_order=0, updated_at=1)
snap = dict(page=page, viewport=dict(x=0, y=0, zoom=1), edges=[], blocks=[
    block(0, "doc_ref", dict(title="quoted.txt", excerpt="kept words", sourceUri=unc)),
    block(1, "file", dict(title="quoted.txt", uri=unc, sizeBytes=3)),
    block(2, "video", dict(title="clip", attachmentId="v", localUri=unc, storageMode="linked", mime="video/mp4"), ["v"])])
manifest = dict(format="omniview.ovnote", format_version=1, exported_at_ms=1, scope="notebook", target_id="n",
    tree=dict(notebooks=[dict(id="n", title=stamp + " NB", sort_order=0, updated_at=1)],
        sections=[dict(id="s", notebook_id="n", title="S", sort_order=0, updated_at=1)], pages=[page]),
    pages=[dict(id="p", section_id="s", title=page["title"], path="pages/p.json", block_count=3, edge_count=0)],
    attachments=[dict(id="v", blake3_hash="0" * 64, mime="video/mp4", size_bytes=1, storage_mode="linked", archive_path=None, local_uri=unc)])
with zipfile.ZipFile(path, "x") as z:
    z.writestr("pages/p.json", json.dumps(snap)); z.writestr("manifest.json", json.dumps(manifest))
print("true")`, archive, UNC, stamp);

  const watch = () => {
    const probe = spawn('python', ['-B', '-c', [
      'import subprocess, sys, threading',
      'stop = threading.Event()',
      'threading.Thread(target=lambda: (sys.stdin.read(), stop.set()), daemon=True).start()',
      'hits = set()',
      'while not stop.is_set():',
      '    out = subprocess.run(["netstat", "-n", "-o", "-p", "TCP"], capture_output=True, creationflags=0x08000000).stdout.decode("ascii", "ignore")',
      '    hits.update(" ".join(l.split()) for l in out.splitlines() if "127.0.0.1:445 " in l)',
      '    stop.wait(0.15)',
      'print(len(hits))',
    ].join('\n')], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    let out = '';
    probe.stdout.on('data', d => { out += d; });
    return async () => { probe.stdin.end(); await new Promise(ok => probe.once('exit', ok)); return Number(out); };
  };

  await launch('import', [], async ({ ui, pid, result, send }) => {
    await openNotes(ui);
    const stop = watch();
    await ui.hit('notes-import-ovnote-btn');
    chooseFile(pid, archive);
    ui.steps.push('chose the archive in the system dialog');
    await ui.expect('imported page opens', "!!id('canvas-block-doc_ref') && !!id('canvas-block-file')", 15000);
    await sleep(6000);
    result.connections = await stop();
    await ui.expect('words are kept', "text(id('notes-canvas-stage')).includes('kept words') && text(id('notes-canvas-stage')).includes('quoted.txt')");
    await screenshot(send, 'imported');
    assert.equal(result.connections, 0, 'importing and opening must not visit the address');

    const source = await sample('source.txt', 'kept words\nsecond line\n');
    await ui.click("id('canvas-relink-btn', id('canvas-block-doc_ref'))");
    chooseFile(pid, source);
    await ui.expect('the card is linked again', "!id('canvas-docref-missing-badge') && !id('canvas-docref-jump-btn').disabled", 12000);
    await ui.expect('saved', `!${DIRTY}`, 12000);
    await screenshot(send, 'relinked');
    await ui.hit('canvas-docref-jump-btn');
    await ui.expect('the card opens the chosen file', "text(id('log-line-0')).includes('kept words')", 12000);
  });
  // Afterwards, because Windows keeps such a connection for a while: the probe does notice a visit.
  const control = watch();
  await sleep(500);
  python('import os\ntry:\n    os.stat(r"\\\\127.0.0.1\\p252-no-such-share\\x")\nexcept OSError:\n    pass\nprint("true")');
  await sleep(1000);
  qa.report.networkProbeControl = await control();
  assert.ok(qa.report.networkProbeControl > 0, 'the network probe must notice a deliberate visit');
  const left = python(`
import json, sqlite3, sys, os
src = os.path.join(sys.argv[1], "omniview.db")
db = sqlite3.connect("file:" + src.replace("\\\\", "/") + "?mode=ro", uri=True)
total = 0
for (t,) in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'canvas_%'").fetchall():
    for row in db.execute(f"SELECT * FROM {t}"):
        total += any(isinstance(v, str) and sys.argv[2] in v for v in row)
print(json.dumps(dict(addresses=total)))`, qa.data, SHARE);
  qa.report.importDatabase = left;
  console.log('database', left);
  assert.equal(left.addresses, 0, 'no address may be stored');
}
await mkdir(runDir, { recursive: true });
await writeFile(join(runDir, 'report.json'), JSON.stringify(qa.report, null, 2));
console.log('Verified', qa.report.results.filter(r => r.passed).length, 'of', qa.report.results.length, 'launches');
