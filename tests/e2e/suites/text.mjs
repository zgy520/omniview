import { appendFile, open as openFs, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { samples } from './desktop.mjs';

const search = `q('input',id('text-search-filter-bar'))`;

export const text = [
  {
    name: 'gzip-budget', checks: ['LOG-02:2'], heavy: true,
    async run({ open, expect, ctrl }, app) {
      samples(app,'gzip');
      await writeFile(join(app.dir,'next.log.gz'), gzipSync('2026-01-01 INFO restored-after-close'));
      await open('over.log.gz');
      await expect('memory cap disclosed alongside recovered lines; no live tail', `text(id('gzip-incomplete')).includes('memory limit') && visible(id('log-line-0')) && !id('tail-toggle-btn')`,30000);
      await open('next.log.gz');
      await expect('second gzip is refused while the first owns the budget', `visible(id('shell-error-banner')) && !tab('next.log.gz') && visible(id('gzip-incomplete'))`);
      await ctrl('w'); await expect('large file closed', `visible(q('main h1'))`);
      await open('next.log.gz');
      await expect('released budget allows second file to render', `text(id('log-line-0')).includes('restored-after-close') && !id('gzip-incomplete')`);
    },
  },
  {
    name: 'markdown-refresh', checks: ['MD-01+MD-02:4','MD-01+MD-02:5'],
    async run({ open, hit, expect, click, read, ctrl }, app) {
      const path = join(app.dir,'refresh.md');
      await writeFile(path, '# First\n\n```js\nconst book = 1;\n```\n\n'+('paragraph '.repeat(210)+'\n\n').repeat(3200));
      await open('refresh.md'); await hit('md-open-chunked-btn');
      await expect('initial chunk renders', `text(id('md-chunked-scroller')).includes('const book')`);
      await hit('md-width-toggle-btn');
      await hit('md-open-chunked-btn');
      await expect('return to preview restores formatted code', `visible(id('md-code-lang-badge')) && text(id('md-article')).includes('const book') && !id('md-chunked-scroller')`);
      await hit('md-open-chunked-btn');
      await expect('second entry works', `text(id('md-chunked-scroller')).includes('const book')`);
      const previous = await read(`q('[data-testid^=open-tab-]').dataset.testid`);
      await appendFile(path,'\n# Appended chapter\n\nNew edition marker.\n');
      await ctrl('r');
      await expect('reload keeps segmented mode', `!id('${previous}') && id('md-open-chunked-btn')?.ariaPressed==='true' && visible(id('md-toc-toggle-btn')) && text(id('md-chunked-scroller')).includes('const book')`);
      if (!await read(`visible(id('markdown-toc-panel'))`)) await hit('md-toc-toggle-btn');
      await click(`find('button','Appended chapter',id('markdown-toc-panel'))`);
      await expect('new heading reaches the appended text beyond the initial preview', `text(id('md-chunked-scroller')).includes('New edition marker.')`);
    },
  },
  {
    name: 'diff-over-limit', checks: ['TXT-04:1','TXT-04:2'],
    async run({ open, hit, expect, click }, app) {
      await writeFile(join(app.dir,'long-peer.txt'), 'A repeated row\n'.repeat(51000));
      await open('unicode','long-peer.txt');
      await expect('first document readable', `text(id('log-line-1')).includes('中文🙂')`);
      await hit('log-tools-menu-btn'); await hit('diff-open-btn');
      await click(`find('[data-testid=diff-pick-tab-btn]','long-peer.txt')`);
      await expect('over-budget peer displays a bounded diff warning', `visible(id('diff-too-large-banner')) && text(id('diff-too-large-banner')).length>0`);
      await hit('diff-exit-btn');
      await expect('exit restores original source', `!id('text-diff-view') && text(id('log-line-1')).includes('中文🙂')`);
    },
  },
  {
    name: 'markdown-limit', checks: ['MD-01+MD-02:6'],
    async run({ open, hit, expect }, app) {
      await writeFile(join(app.dir,'limits.md'), '# Start\n\n'+'paragraph with enough content for the streaming path\n\n'.repeat(126000)+'# Beyond limit\n');
      await open('limits.md'); await hit('md-open-chunked-btn');
      await expect('reader discloses line cap and still renders indexed paragraphs', `visible(id('md-chunk-truncated')) && text(id('md-chunked-scroller')).includes('paragraph')`, 12000);
      await hit('md-truncated-switch-source-btn');
      await expect('source is still accessible beyond preview budget', `visible(id('text-virtual-scroller'))`);
    },
  },
  {
    name: 'text-outline', checks: ['UI-01:4','UI-01:2'],
    async run({ open, hit, expect, click, key }, app) {
      const lines = ['第一章 少年', ...Array(600).fill('第一章的内容是关于少年成长的故事。'), '第二章：远行', '幸好带了指南针', ...Array(100).fill('后文')];
      await writeFile(join(app.dir,'novel.txt'), lines.join('\n'));
      await open('novel.txt'); await hit('code-outline-toggle-btn');
      await expect('only real chapter headings appear', `all('[data-testid^=code-outline-item-]').length===2`);
      await click(`find('button','远行',id('code-outline-panel'))`);
      await expect('selecting the second chapter reveals its first sentence', `text(id('log-line-602')).includes('幸好带了指南针') && !id('log-line-0')`);
      await key('Escape'); await expect('outline closes, not the book', `!id('code-outline-panel') && visible(id('log-line-602'))`);
    },
  },
  {
    name: 'json-partial', checks: ['JSON-01:3'],
    async run({ open, wait, hit, type, expect, read }, app) {
      await writeFile(join(app.dir,'partial.json'), `{"key":{"id":90071992547409931},"key":{"id":90071992547409932},"padding":"${'j'.repeat(5*1024*1024)}","tail":`);
      await open('partial.json'); await wait(`visible(id('json-tree-toggle-btn'))`);
      if (!await read(`id('json-tree-toggle-btn').ariaPressed==='true'`)) await hit('json-tree-toggle-btn');
      await hit('large-json-search-input'); await type('9007199254740993'); await hit('large-json-search-btn');
      await expect('incomplete JSON reports error while retaining two hits', `visible(id('large-json-search-error')) && visible(id('large-json-search-hit-1'))`);
      await hit('large-json-search-hit-1');
      await expect('second duplicate resolves to its exact integer', `text(id('large-json-tree-body')).includes('90071992547409932')`);
    },
  },
  {
    name: 'unicode-find', checks: ['TXT-05:1','TXT-05:2'],
    async run({ open, ctrl, hit, type, click, expect, key }) {
      await open('unicode');
      await expect('Chinese and emoji visible', `text(id('log-line-1')).includes('中文🙂')`);
      await ctrl('f'); await hit('search-regex-toggle'); await click(search);
      await type('\\p{Script=Han}+');
      await expect('one match and a highlight on the Chinese characters', `text(id('search-results-count-trigger')).includes('1 / 1') && text(q('mark',id('log-line-1')))==='中文'`);
      await ctrl('a'); await type('[unclosed');
      await expect('bad expression reports an error in the search bar', `visible(q('[role=alert]',id('text-search-filter-bar')))`);
      await ctrl('a'); await type('🙂');
      await expect('next valid query replaces error and highlights the whole emoji', `!q('[role=alert]',id('text-search-filter-bar')) && text(q('mark',id('log-line-1')))==='🙂'`);
      await key('Escape');
      await expect('search closes with document intact', `!id('text-search-filter-bar') && text(id('log-line-1')).includes('中文🙂')`);
    },
  },
  {
    name: 'log-wrap-tall-line', checks: ['LOG-23:1'],
    async run({ open, hit, key, expect, read }, app) {
      const tallLine = '2026-12-04T10:00:00Z INFO ' + 'wrapped-segment-'.repeat(500) + 'END-OF-WRAPPED-LINE';
      const lines = [
        tallLine,
        '2026-12-04T10:00:00Z INFO second-record-line',
        ...Array.from({ length: 2000 }, (_, i) => `2026-12-04T10:00:00Z INFO filler-${i + 3}`),
      ];
      await writeFile(join(app.dir, 'scroll-wrap.log'), lines.join('\n') + '\n');
      await open('scroll-wrap.log');
      await expect('first record renders before wrapping', `text(id('log-line-0')).includes('wrapped-segment-')`, 10000);
      await hit('text-wrap-toggle-btn');
      await expect('wrap makes the first row taller than the viewport', `(() => {
        const row = id('log-line-0'), sc = id('text-virtual-scroller');
        return row && sc && row.offsetHeight > sc.clientHeight * 1.5;
      })()`, 10000);
      for (let i = 0; i < 6; i += 1) await key('ArrowDown');
      await expect('sub-line offset exposes the middle of the tall row', `(() => {
        const layer = id('text-viewport-layer'), row = id('log-line-0');
        return Number(id('text-viewport-offset').dataset.offsetPx) > 0 && visible(row) &&
          row.getBoundingClientRect().top < layer.getBoundingClientRect().top - 100;
      })()`);
      let leftTallRow = false;
      for (let i = 0; i < 160 && !leftTallRow; i += 1) {
        await key('ArrowDown');
        // Wait for this key to either advance the sub-line offset or finish
        // loading the next window after leaving the tall row.
        for (let poll = 0; poll < 20; poll += 1) {
          const state = await read(`(() => {
            const first = q('[data-testid="text-viewport-layer"] [data-testid^="log-line-"]');
            return { first: first?.dataset.testid ?? '',
              offset: Number(id('text-viewport-offset')?.dataset.offsetPx ?? 0) };
          })()`);
          if (state.first === 'log-line-1') { leftTallRow = true; break; }
          if (state.offset > 0) break;
          await sleep(25);
        }
      }
      await expect('leaving the tall row shows the next line and resets offset', `visible(id('log-line-1')) &&
        text(id('log-line-1')).includes('second-record-line') &&
        Number(id('text-viewport-offset').dataset.offsetPx) === 0`);
      await hit('text-wrap-toggle-btn');
      await key('ArrowDown');
      await expect('wrap-off scrolling still advances one logical line per key', `visible(id('log-line-2')) &&
        text(id('log-line-2')).includes('filler-3') &&
        Number(id('text-viewport-offset').dataset.offsetPx) === 0`);
    },
  },
  {
    name: 'log-scroll-drag', checks: ['LOG-23:2','LOG-23:3'],
    async run({ open, expect, read }, app) {
      const total = 200_000;
      const lines = new Array(total);
      lines[0] = '2026-12-04T10:00:00Z INFO FIRST-LINE-MARKER';
      lines[total - 1] = '2026-12-04T10:00:00Z INFO LAST-LINE-MARKER';
      for (let i = 1; i < total - 1; i += 1) lines[i] = `2026-12-04T10:00:00Z INFO record-${i}`;
      await writeFile(join(app.dir, 'scroll-drag.log'), lines.join('\n') + '\n');
      await open('scroll-drag.log');
      await expect('first log line renders', `visible(id('log-line-0')) &&
        text(id('log-line-0')).includes('FIRST-LINE-MARKER')`, 15000);
      const geo = await read(`(() => {
        const s = id('text-virtual-scroller'), r = s.getBoundingClientRect();
        const track = s.offsetWidth - s.clientWidth;
        // Chromium on Windows reserves scrollbar arrow buttons at both ends;
        // the draggable thumb sits inside them even at scrollTop 0/max.
        return { x: r.left + s.clientWidth + track / 2, top: r.top + 20,
          bottom: r.top + s.clientHeight - 26, track, virtual: s.scrollHeight };
      })()`);
      if (geo.track <= 0) throw Error(`Expected a native scrollbar, got track width ${geo.track}`);
      const mouse = (type, y, buttons) => app.send('Input.dispatchMouseEvent', {
        type, x: geo.x, y, button: 'left', buttons, clickCount: 1,
      });
      const readHint = () => read(`(() => {
        const h = id('scroll-drag-target'), s = id('text-virtual-scroller');
        return { text: text(h), top: s.scrollTop,
          first: q('[data-testid="text-viewport-layer"] [data-testid^="log-line-"]')?.dataset.testid ?? '' };
      })()`);
      const midY = Math.round((geo.top + geo.bottom) / 2);
      await mouse('mouseMoved', geo.top, 0);
      await mouse('mousePressed', geo.top, 1);
      for (let y = geo.top + 20; y < midY; y += 20) await mouse('mouseMoved', y, 1);
      await mouse('mouseMoved', midY, 1);
      await sleep(140);
      const mid = await readHint();
      if (!/Line [\d,]+/.test(mid.text) || mid.top <= 0 || /^log-line-0$/.test(mid.first)) {
        throw Error(`Mid-drag hint/position missing: ${JSON.stringify(mid)}`);
      }
      // Dragging past the track end clamps the thumb to the true bottom.
      const pageBottom = await read(`innerHeight - 1`);
      for (let y = midY + 40; y < pageBottom; y += 40) await mouse('mouseMoved', y, 1);
      await mouse('mouseMoved', pageBottom, 1);
      await sleep(160);
      const bottom = await readHint();
      const bottomLine = Number((bottom.text.match(/[\d,]+/) ?? ['0'])[0].replaceAll(',', ''));
      if (!bottomLine || bottomLine < total - 100) {
        throw Error(`Bottom drag did not reach the tail hint: ${JSON.stringify(bottom)}`);
      }
      await expect('bottom drag shows the matching target-line hint', `(() => {
        const h = id('scroll-drag-target');
        return visible(h) && h.textContent.replace(/\\D/g, '') === '${bottomLine}';
      })()`);
      await mouse('mouseReleased', pageBottom, 0);
      await expect('releasing at the bottom lands on the hinted row and last line is reachable', `(() => {
        const first = q('[data-testid="text-viewport-layer"] [data-testid^="log-line-"]');
        const last = id('log-line-${total - 1}');
        return first?.dataset.testid === 'log-line-${bottomLine - 1}' &&
          text(first).includes('record-') && visible(last) && text(last).includes('LAST-LINE-MARKER');
      })()`, 10000);
      const bottomThumbY = geo.bottom + 6;
      await mouse('mouseMoved', bottomThumbY, 0);
      await mouse('mousePressed', bottomThumbY, 1);
      for (let y = bottomThumbY - 40; y > 0; y -= 40) await mouse('mouseMoved', y, 1);
      await mouse('mouseMoved', 1, 1);
      await sleep(160);
      const topHint = await readHint();
      if (!/Line 1$/.test(topHint.text)) {
        throw Error(`Top drag hint did not return to line 1: ${JSON.stringify(topHint)}`);
      }
      await mouse('mouseReleased', 1, 0);
      await expect('releasing at the top reaches the first line', `visible(id('log-line-0')) &&
        text(id('log-line-0')).includes('FIRST-LINE-MARKER') &&
        id('text-virtual-scroller').scrollTop === 0`, 10000);
      await expect('drag hint clears shortly after settling', `!id('scroll-drag-target')`, 3000);
    },
  },
  {
    name: 'log-minimap-distribution', checks: ['LOG-18:1'],
    async run({ open, expect }, app) {
      const total = 150_000;
      const pad = 'p'.repeat(90);
      const lines = new Array(total);
      for (let i = 0; i < total; i += 1) {
        const level = i % 100 === 99 ? 'ERROR' : 'INFO';
        lines[i] = `2026-12-04T10:00:00Z ${level} line-${String(i).padStart(6, '0')} ${pad}`;
      }
      await writeFile(join(app.dir, 'minimap-uniform.log'), lines.join('\n') + '\n');
      await open('minimap-uniform.log');
      await expect('sampled minimap spreads sparse uniform errors across the whole file', `(() => {
        const ruler = id('log-minimap-ruler');
        if (!ruler || !ruler.getAttribute('aria-label').includes('Sampled')) return false;
        const bars = all('svg rect', ruler).filter(r => r.getAttribute('fill') === 'var(--ov-log-error)');
        if (bars.length < 90) return false;
        const ys = bars.map(r => Number(r.getAttribute('y')));
        return Math.min(...ys) <= 6 && Math.max(...ys) >= 89;
      })()`, 15000);
    },
  },
  {
    name: 'log-tail-incremental', checks: ['LOG-19:3','LOG-20:1'],
    async run({ open, hit, key, expect, read }, app) {
      const total = 50_000;
      const pad = 'x'.repeat(55);
      const lines = Array.from({ length: total }, (_, i) =>
        `2026-12-04T10:00:00Z INFO record-${String(i).padStart(6, '0')} ${pad}`);
      const path = join(app.dir, 'tail-incremental.log');
      await writeFile(path, lines.join('\n') + '\n');
      await open('tail-incremental.log');
      await expect('large log opens at its first line', `visible(id('log-line-0'))`, 15000);
      await hit('tail-toggle-btn');
      await expect('tail follow reaches the end', `visible(id('log-line-49999'))`, 15000);
      for (let i = 0; i < 8; i += 1) {
        await appendFile(path, `2026-12-04T10:00:01Z ERROR appended-follow-${i}\n`);
        await sleep(20);
      }
      await expect('concurrent appends surface without error banner', `visible(id('log-line-50007')) &&
        text(id('log-line-50007')).includes('appended-follow-7') &&
        !visible(id('shell-error-banner'))`, 15000);
      await key('PageUp');
      await expect('scrolling up pauses tail follow', `visible(id('tail-paused-banner'))`, 5000);
      await sleep(250);
      const topBefore = await read(`q('[data-testid="text-viewport-layer"] [data-testid^="log-line-"]')?.dataset.testid`);
      for (let i = 0; i < 5; i += 1) {
        await appendFile(path, `2026-12-04T10:00:02Z ERROR appended-paused-${i}\n`);
        await sleep(50);
      }
      await sleep(1500);
      await expect('paused reading stays stable while appends land', `(() => {
        const first = q('[data-testid="text-viewport-layer"] [data-testid^="log-line-"]');
        return first?.dataset.testid === '${topBefore}' && visible(id('tail-paused-banner')) &&
          !visible(id('shell-error-banner'));
      })()`, 5000);
      await hit('tail-resume-btn');
      await expect('resume reaches the newest appended line', `visible(id('log-line-50012')) &&
        text(id('log-line-50012')).includes('appended-paused-4')`, 15000);
    },
  },
  {
    name: 'log-filter-roundtrip', checks: ['LOG-21:1','LOG-21:3'],
    async run({ open, ctrl, hit, click, expect, double }, app) {
      const rows = [
        '{"timestamp":"2026-12-04T10:00:00Z","level":"ERROR","service":"billing","trace_id":"req-1","msg":"boom-billing"}',
        '  at worker.go:1',
        '{"timestamp":"2026-12-04T10:00:01Z","level":"INFO","service":"api","trace_id":"req-2","msg":"ok-api"}',
        '{"timestamp":"2026-12-04T10:00:02Z","level":"ERROR","service":"api","trace_id":"req-2","msg":"boom-api"}',
        '  at worker.go:2',
        '{"timestamp":"2026-12-04T10:00:03Z","level":"INFO","service":"billing","trace_id":"req-3","msg":"ok-billing"}',
      ];
      await writeFile(join(app.dir, 'filter-roundtrip.log'), rows.join('\n') + '\n');
      await open('filter-roundtrip.log');
      await expect('JSON log line renders', `text(id('log-line-0')).includes('boom-billing')`);
      await ctrl('f');
      await hit('search-mode-filter');
      await hit('level-facet-error');
      await expect('ERROR filter attaches stack traces in forward mode', `text(id('filter-match-count')).includes('2 / 6') &&
        text(id('filter-attached-stacks-count')).includes('2') &&
        text(id('text-virtual-scroller')).includes('worker.go:1') &&
        !text(id('text-virtual-scroller')).includes('ok-api')`);
      // Trace from the inspector keeps the user's stack switch and preserves
      // the filtered scene for return.
      await double(`id('log-line-0')`);
      await expect('inspector opens for the error record', `visible(id('log-inspector-drawer')) &&
        visible(id('trace-trace_id'))`, 5000);
      await hit('trace-trace_id');
      await expect('trace attaches the matching stack trace', `visible(id('log-trace-bar')) &&
        text(id('text-virtual-scroller')).includes('boom-billing') &&
        text(id('text-virtual-scroller')).includes('worker.go:1') &&
        !text(id('text-virtual-scroller')).includes('boom-api')`, 8000);
      await hit('trace-return');
      await expect('returning from trace restores the ERROR filter', `text(id('filter-match-count')).includes('2 / 6') &&
        text(id('text-virtual-scroller')).includes('worker.go:1') &&
        !visible(id('log-trace-bar'))`, 8000);
      // Bookmark jump from the active filter offers a return entry.
      await hit('bookmark-toggle-0');
      await expect('bookmark panel lists the saved line', `visible(id('log-bookmarks-panel')) &&
        visible(id('bookmark-jump-0'))`, 5000);
      await hit('bookmark-jump-0');
      await expect('bookmark jump clears filter and offers return-to-filter', `visible(id('return-to-filter')) &&
        visible(id('log-line-0')) && !id('filter-match-count')`, 8000);
      await hit('return-to-filter');
      await expect('return-to-filter restores conditions and position', `!visible(id('return-to-filter')) &&
        text(id('filter-match-count')).includes('2 / 6') &&
        text(id('text-virtual-scroller')).includes('worker.go:1')`, 8000);
    },
  },
  {
    name: 'log-field-filter', checks: ['LOG-20:3'],
    async run({ open, ctrl, hit, expect, double }, app) {
      const rows = [
        '{"timestamp":"2026-12-04T10:00:00Z","level":"ERROR","service":"billing","trace_id":"req-1","msg":"boom-billing"}',
        '  at worker.go:1',
        '{"timestamp":"2026-12-04T10:00:01Z","level":"INFO","service":"api","trace_id":"req-2","msg":"ok-api"}',
        '{"timestamp":"2026-12-04T10:00:02Z","level":"ERROR","service":"api","trace_id":"req-2","msg":"boom-api"}',
        '  at worker.go:2',
        '{"timestamp":"2026-12-04T10:00:03Z","level":"INFO","service":"billing","trace_id":"req-3","msg":"ok-billing"}',
      ];
      await writeFile(join(app.dir, 'field-filter.log'), rows.join('\n') + '\n');
      await open('field-filter.log');
      await expect('log renders before opening find', `visible(id('log-line-0'))`, 10000);
      await ctrl('f');
      await expect('search bar opens before filtering', `visible(id('text-search-filter-bar'))`);
      await double(`id('log-line-2')`);
      await expect('inspector opens on an INFO record', `visible(id('log-inspector-drawer')) &&
        visible(id('inspector-include-service'))`, 5000);
      await hit('inspector-include-service');
      await expect('structured field filter alone shows only api records', `text(id('filter-match-count')).includes('2 / 6') &&
        text(id('text-virtual-scroller')).includes('ok-api') &&
        text(id('text-virtual-scroller')).includes('boom-api') &&
        !text(id('text-virtual-scroller')).includes('boom-billing')`, 8000);
      await hit('filter-clear-all-btn');
      await expect('clearing the field filter restores the source at its anchor line', `text(id('filter-match-count')).includes('6 / 6') &&
        text(id('text-virtual-scroller')).includes('ok-api') &&
        text(id('text-virtual-scroller')).includes('boom-api') &&
        text(id('text-virtual-scroller')).includes('worker.go:2')`, 8000);
    },
  },
  {
    name: 'log-deep-jump-locating', checks: ['LOG-22:2'], heavy: true,
    async run({ open, ctrl, type, hit, expect }, app) {
      const path = join(app.dir, 'deep-jump.log');
      const header = Array.from({ length: 100 }, (_, i) =>
        `2026-12-04T10:00:00Z INFO short-${String(i).padStart(3, '0')}\n`).join('');
      const handle = await openFs(path, 'w');
      try {
        await handle.write(header);
        // Sparse tail (no newlines): indexing the multi-hundred-MB zero extent
        // keeps the index incomplete long enough for the UI jump to race it.
        await handle.truncate(1024 * 1024 * 1024);
      } finally {
        await handle.close();
      }
      await open('deep-jump.log');
      await expect('large log mounts at its first line', `visible(id('log-line-0'))`, 15000);
      await ctrl('g');
      await hit('goto-input');
      await ctrl('a');
      await type('500001');
      await hit('goto-submit-btn');
      await expect('unconfident density estimate shows locating only, not approximate rows', `visible(id('viewport-locating')) &&
        !visible(id('viewport-approximate')) && !id('log-line-500000')`, 8000);
      await expect('index completion replaces the locating placeholder with the exact last line', `!visible(id('viewport-locating')) &&
        !visible(id('viewport-approximate')) &&
        visible(id('log-line-100'))`, 45000);
    },
  },
  {
    name: 'log-filter', checks: ['LOG-01:1','LOG-01:2'],
    async run({ open, ctrl, hit, expect, type }) {
      await open('logs');
      await expect('all log records present', `text(id('log-line-5')).includes('INFO end')`);
      await ctrl('f'); await hit('search-mode-filter'); await hit('level-facet-error');
      await expect('only two matching error records', `text(id('filter-match-count')).includes('2 / 6') && !text(id('text-virtual-scroller')).includes('INFO end')`);
      await expect('associated stack frame visible under the error', `text(id('text-virtual-scroller')).includes('at worker.go:1') && visible(id('filter-attached-stacks-count'))`);
      await hit('filter-keep-stacks-toggle');
      await expect('turning off stacks removes only the frame', `!text(id('text-virtual-scroller')).includes('worker.go:1') && text(id('text-virtual-scroller')).includes('failed again')`);
      await hit('search-exclude-input'); await type('again');
      await expect('exclusion narrows the viewport and count together', `text(id('filter-match-count')).includes('1 / 6') && text(id('text-virtual-scroller')).includes('ERROR') && !text(id('text-virtual-scroller')).includes('again')`);
    },
  },
  {
    name: 'line-endings', checks: ['LOG-02:1'],
    async run({ open, ctrl, expect, type, click, hit }, app) {
      const lines = Array.from({ length: 6000 }, (_, i) => `2026-12-01 INFO batch-${i}`);
      lines.push('EOF-NEEDLE');
      for (const [name, contents] of [['classic.log',lines.join('\r')],['regular.log',lines.join('\n')],['compact.log.gz',gzipSync(lines.join('\n'))]]) {
        await writeFile(join(app.dir,name), contents);
        await open(name);
        await expect('first record visible', `text(id('log-line-0')).includes('batch-0')`);
        await ctrl('f'); await click(search); await ctrl('a'); await type('EOF-NEEDLE');
        await expect('exactly one result', `text(id('search-results-count-trigger')).includes('1 / 1')`);
        await hit('search-results-count-trigger'); await hit('search-result-row-6000');
        await expect('search result jumps to final physical line 6001', `text(id('log-line-6000')).includes('EOF-NEEDLE')`);
        await ctrl('w'); await expect('file closes to Home', `visible(q('main h1'))`);
      }
    },
  },
  {
    name: 'json-deep-search', checks: ['JSON-01:1','JSON-01:2'],
    async run({ open, hit, ctrl, type, expect, wait, read }, app) {
      const data = { padding: 'a'.repeat(5 * 1024 * 1024), nested: { details: { leaf: 'z'.repeat(9000)+'FOUND-DEEP' } },
        entries: Array.from({ length: 501 }, (_, i) => i < 500 ? 'COMMON EXACT' : 'COMMON') };
      await writeFile(join(app.dir,'deep.json'), JSON.stringify(data));
      await open('deep.json'); await wait(`visible(id('json-tree-toggle-btn'))`);
      if (!await read(`id('json-tree-toggle-btn').ariaPressed==='true'`)) await hit('json-tree-toggle-btn');
      await expect('tree starts collapsed before searching', `visible(id('large-json-search-input')) && !id('lazy-json-node-$.nested.details.leaf')`);
      const query = async value => {
        await hit('large-json-search-input'); await ctrl('a'); await type(value); await hit('large-json-search-btn');
      };
      await query('FOUND-DEEP'); await hit('large-json-search-hit-0');
      await expect('result expands and selects the actual nested leaf', `text(id('large-json-selected-path')).includes('nested.details.leaf') && visible(id('lazy-json-node-$.nested.details.leaf'))`);
      await query('COMMON');
      await expect('501 results capped with truncation notice', `visible(id('large-json-search-truncated')) && id('large-json-search-hit-499') && !id('large-json-search-hit-500')`);
      await query('EXACT');
      await expect('exactly 500 matches have no truncation notice', `!id('large-json-search-truncated') && text(id('large-json-search-hit-499')).includes('499')`);
    },
  },
  {
    name: 'markdown-deep', checks: ['MD-01+MD-02:1','MD-01+MD-02:2','MD-01+MD-02:3','MD-03:1'],
    async run({ open, hit, expect, click, ctrl, type, read, restart }, app) {
      const body = ('Measured content. '.repeat(110)+'\n\n').repeat(1100);
      await writeFile(join(app.dir,'long.md'), `# Entry\n\n\`\`\`js\nlet example = 42;\n\`\`\`\n\n${body}# Repeat\n\n${body}# Repeat\n\nMiddle search needle\n\n${body}# Repeat\n\nEND-OF-BOOK\n`);
      await open('long.md'); await hit('md-open-chunked-btn');
      await expect('start of the chunked book shows code, not the tail', `text(id('md-chunked-scroller')).includes('example = 42') && !text(id('md-chunked-scroller')).includes('END-OF-BOOK')`);
      if (!await read(`visible(id('markdown-toc-panel'))`)) await hit('md-toc-toggle-btn');
      await expect('all repeated headings have distinct targets', `new Set(all('[data-testid^=md-toc-item-]').filter(e=>text(e)==='Repeat').map(e=>e.dataset.testid)).size===3`);
      await click(`all('[data-testid^=md-toc-item-]').filter(e=>text(e)==='Repeat').at(-1)`);
      await expect('last repeated heading displays the final paragraph', `id('md-chunked-scroller').scrollTop>0 && text(id('md-chunked-scroller')).includes('END-OF-BOOK')`);
      await ctrl('f'); await click(search); await type('Middle search needle');
      await expect('search mounts and highlights the distant paragraph', `text(id('md-chunked-scroller')).includes('Middle search needle') && [...CSS.highlights.values()].some(h=>[...h].some(r=>r.toString()==='Middle search needle'))`);
      await restart();
      await expect('restart reopens in chunked mode near the search result', `id('md-chunked-scroller')?.scrollTop>0 && text(id('md-chunked-scroller')).includes('Middle search needle')`, 8000);
    },
  },
  {
    name: 'print-scope', checks: ['TXT-03:1','UI-01:3'],
    async run({ open, ctrl, hit, expect, click }) {
      await open('unicode','matches'); await hit('shell-split-toggle-btn');
      await expect('two different documents render before printing', `text(q('main')).includes('中文') && text(q('main')).includes('MATCH again')`);
      await click(`id('log-line-1',id('split-pane-primary'))`);
      await ctrl('p');
      await expect('print settings show the focused document', `text(id('text-print-modal')).includes('unicode.txt')`);
      await hit('text-print-line-numbers');
      await expect('print line numbering is off', `id('text-print-line-numbers')?.checked===false`);
      await hit('text-print-confirm');
      await expect('only the exact focused body reaches print', `window.qaPrint?.length===1 && window.qaPrint[0]==='alpha\\n中文🙂\\nend'`);
      await expect('return from print leaves both documents in place', `!id('text-print-modal') && text(q('main')).includes('中文') && text(q('main')).includes('MATCH again')`);
    },
  },
];
