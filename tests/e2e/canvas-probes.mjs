// Standalone reproductions for the canvas audit. Run all widths even if one fails.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { actions } from './support/actions.mjs';
import { bundle, startApp } from './support/app.mjs';
import { openCanvas, shape } from './suites/canvas.mjs';

const files = await bundle();

function check(label, passed, actual) {
  console.log(passed ? 'passed' : 'failed', label, actual);
  if (!passed) process.exitCode = 1;
}

async function probe(run) {
  const app = await startApp(files);
  try {
    const ui = actions(app);
    await ui.ready();
    const at = await openCanvas(ui);
    await run(ui, app, at);
    if (app.issues.length) throw Error(app.issues[0]);
  } finally {
    await app.close();
  }
}

await probe(async (ui, app, at) => {
  await shape(ui, app, 'rect', at(120, 120), at(280, 240));
  await ui.hit('canvas-minimap-toggle');
  await ui.wait("visible(id('canvas-minimap'))");
  for (const width of [1280, 1024, 900, 720]) {
    await app.send('Emulation.setDeviceMetricsOverride', { width, height: 640, mobile: false, deviceScaleFactor: 1 });
    await ui.ctrl('f');
    await ui.wait("active() === id('canvas-search-input')");
    await ui.read('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
    for (const name of ['canvas-style-filled', 'canvas-connect-toggle', 'canvas-insert-space-toggle']) {
      // A scrollable toolbar may legitimately clip its last buttons. Reveal each before checking.
      const actual = await ui.read(`(() => {
        const e = id('${name}');
        if (!visible(e)) return { hit: false, receiver: null };
        e.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: 'instant' });
        const r = e.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
        const top = document.elementFromPoint(x, y);
        return { hit: e.contains(top), receiver: top?.closest('[data-testid]')?.dataset.testid, x, y };
      })()`);
      check(`${width}px ${name}`, actual.hit, actual);
      if (!actual.hit) continue;
      const pressed = `id('${name}').ariaPressed`;
      const before = await ui.read(pressed);
      await ui.hit(name);
      await ui.expect(`activate ${name}`, `${pressed} !== '${before}'`);
      await ui.hit(name);
      await ui.expect(`restore ${name}`, `${pressed} === '${before}'`);
    }
    await ui.key('Escape');
    await ui.wait("!id('canvas-search-bar')");
  }
});

await probe(async (ui, app) => {
  // Eight seconds of silence, mono 8-bit unsigned PCM at 8 kHz.
  const wav = Buffer.alloc(64044, 128);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  await writeFile(join(app.dir, 'silence.wav'), wav);
  app.pick('pick_file_uris', [app.fixture('silence.wav')]);
  await ui.hit('canvas-add-media-btn');
  await ui.wait("id('canvas-audio-element')?.duration === 8");
  await ui.ctrl('s');
  await ui.wait("!id('titlebar-dirty-dot') && text(id('canvas-save-status')).includes('Saved')");
  await ui.hit('canvas-audio-timestamp-input');
  const focused = "active() === q('select', id('canvas-block-audio'))";
  for (let n = 0; n < 14 && !await ui.read(focused); n++) await ui.key('Tab', 8);
  await ui.expect('speed selector has keyboard focus', focused);
  const read = () => ui.read(`({
    y: id('canvas-block-audio').offsetTop, speed: active().value,
    rate: id('canvas-audio-element').playbackRate, focus: active().tagName
  })`);
  const before = await read();
  await ui.key('ArrowDown');
  await ui.read('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
  const after = await read();
  check('Down changes audio speed without moving the block',
    before.rate === 1 && before.y === after.y && after.speed === '1.25' && after.rate === 1.25 &&
      await ui.read(`(${focused}) && !id('titlebar-dirty-dot')`),
    { before, after });
  await ui.key('Tab');
  await ui.expect('native media controls focused', "active() === id('canvas-audio-element')");
  await ui.key('ArrowRight');
  await ui.expect('media keys do not edit the canvas', "!id('titlebar-dirty-dot')");
  await ui.read("id('notes-canvas-stage-root').focus()");
  await ui.ctrl('z');
  await ui.expect('the previous undo step is still audio insertion', "!id('canvas-block-audio')");
  await ui.ctrl('y');
  await ui.wait("!!id('canvas-block-audio')");
  await ui.ctrl('a');
  await ui.key('ArrowDown');
  await ui.expect('canvas still moves 8px', `id('canvas-block-audio').offsetTop === ${before.y + 8}`);
  await ui.key('ArrowUp', 8);
  await ui.expect('Shift moves 24px', `id('canvas-block-audio').offsetTop === ${before.y - 16}`);
});
