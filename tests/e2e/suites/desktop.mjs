import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';

export function samples(app, kind = 'sections') {
  execFileSync('python', ['-B', fileURLToPath(new URL('../support/samples.py', import.meta.url)), app.dir, kind],
    { windowsHide: true, timeout: 15000 });
}

export const desktop = [
  {
    name: 'settings-navigation', checks: ['UI-09:1','UI-09:2'],
    async run({ ctrl, hit, key, click, read, expect }, app) {
      const resize = (width, height) => app.send('Emulation.setDeviceMetricsOverride', {
        width, height, deviceScaleFactor: 1, mobile: false,
      });
      const reachable = expr => `(() => {
        const el = ${expr};
        if (!visible(el)) return false;
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      })()`;
      await resize(1024, 460);
      await ctrl(',');
      await expect('appearance opens with About directly reachable',
        `visible(id('settings-language-select')) && !id('about-section') && ${reachable("id('settings-category-about')")}`);
      await hit('settings-category-shortcuts');
      const center = await read(`(() => {
        const r = id('settings-content').getBoundingClientRect();
        return {x: r.x + r.width / 2, y: r.y + r.height / 2};
      })()`);
      await app.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...center, deltaX: 0, deltaY: 800 });
      await expect('scrolling shortcuts leaves the categories and close button reachable',
        `id('settings-content').scrollTop > 0 && id('settings-modal').scrollTop === 0 &&
          ${reachable("id('settings-category-about')")} && ${reachable("find('button','Close',id('settings-modal'))")}`);
      await hit('settings-category-about');
      await expect('About starts at the top with the update action in view',
        `!id('shortcut-bindings-section') && id('settings-content').scrollTop === 0 && ${reachable("id('about-update-check-btn')")}`);
      await key('Escape');
      await click(`btn('Plan: Free')`);
      await expect('status bar opens the current subscription', `text(id('settings-content')).includes('Current Plan: Free')`);
      await key('Escape');

      await resize(360, 420);
      await ctrl(',');
      await expect('narrow window opens on appearance with a top category picker',
        `visible(id('settings-language-select')) && !visible(id('settings-category-about')) && ${reachable("id('settings-category-select')")}`);
      await key('Tab');
      await expect('Tab reaches the category picker', `active() === id('settings-category-select')`);
      await key('End');
      await expect('keyboard switches directly to About in the narrow window',
        `!id('settings-language-select') && ${reachable("id('about-update-check-btn')")} && ${reachable("find('button','Close',id('settings-modal'))")} &&
          id('settings-content').scrollWidth === id('settings-content').clientWidth`);
      await key('Escape');
      await resize(1024, 600);
    },
  },
  {
    name: 'update-retry', checks: ['UI-03:1','UI-03:3'],
    async run({ ctrl, hit, key, expect, restart }, app) {
      app.simulateUpdate('offline');
      await ctrl(','); await hit('settings-category-about'); await hit('about-update-check-btn');
      await expect('manual offline check offers retry', `visible(id('about-update-retry-btn')) && !id('update-toast')`);
      app.simulateUpdate('update_available');
      await hit('about-update-retry-btn');
      await expect('retry shows local version and notes', `text(id('about-update-status')).includes('99.0.1') && text(id('about-update-notes')).includes('Local QA sample')`);
      await key('Escape');
      await expect('one nonmodal notification', `all('[data-testid=update-toast]').length===1 && !q('[aria-modal=true]')`);
      await hit('update-toast-later-btn'); await restart();
      await expect('later persists notification dismissal but preserves banner', `text(id('home-update-banner')).includes('99.0.1') && !id('update-toast')`);
      await hit('home-update-ignore-btn');
      await expect('ignore hides banner', `!id('home-update-banner')`);
      await restart(); await ctrl(','); await hit('settings-category-about');
      await expect('ignored version stays hidden after loading saved preferences', `visible(id('about-update-section')) && !id('home-update-banner') && !id('update-toast')`);
    },
  },
  {
    name: 'docx-outline', checks: ['DOC-01:1','DOC-01:2'],
    async run({ open, hit, read, click, expect, ctrl, type, key }, app) {
      samples(app);
      await open('chapters.docx');
      await expect('chunked article starts at Overview', `text(id('docx-chunked-scroller')).includes('Overview') && !text(id('docx-chunked-scroller')).includes('Last heading')`);
      if (!await read(`visible(id('docx-outline-sidebar'))`)) await hit('docx-toc-toggle-btn');
      for (const title of ['Last heading','Late heading','Last heading']) {
        await click(`find('button','${title}',id('docx-outline-sidebar'))`);
        await expect(`visible paragraph: ${title}`, `(() => {const s=id('docx-chunked-scroller'),h=find('[id^=ov-p-]','${title}',s);
          return h && s.scrollTop>0 && Math.abs(h.getBoundingClientRect().top-s.getBoundingClientRect().top)<50})()`);
      }
      await ctrl('f'); await click(`q('input',id('office-search-bar'))`); await type('Cell 1'); await key('Enter');
      await expect('full-text search reaches a table in the first block', `text(q('main')).includes('Cell 1') && text(id('office-search-bar')).includes('1 / 1')`);
    },
  },
  {
    name: 'slide-presentation', checks: ['PPT-03:1','PPT-03:2'],
    async run({ open, hit, expect, key }, app) {
      await open('officePptx');
      await expect('title slide loaded', `text(id('pptx-slide-stage')).includes('Architecture Deck')`);
      await hit('pptx-present-btn');
      await expect('presentation starts with actual slide content', `text(id('pptx-presentation-overlay')).includes('Slide one summary')`);
      await key('b');
      await expect('black curtain covers the screen', `id('pptx-blank-black')?.clientWidth===innerWidth && getComputedStyle(id('pptx-blank-black')).backgroundColor==='rgb(0, 0, 0)'`);
      await key(' ');
      await expect('first space restores the same slide', `!id('pptx-blank-black') && text(id('pptx-presentation-overlay')).includes('Slide one summary')`);
      await key(' ');
      await expect('second space advances to slide two', `text(id('pptx-presentation-overlay')).includes('Second slide body')`);
      await key('l');
      await app.send('Input.dispatchMouseEvent', {type:'mouseMoved',x:354,y:259});
      await expect('laser follows the pointer', `id('pptx-laser-pointer')?.style.left==='354px' && id('pptx-laser-pointer').style.top==='259px'`);
      await key('w'); await expect('white hides laser', `visible(id('pptx-blank-white')) && !id('pptx-laser-pointer')`);
      await key('Escape'); await expect('first Escape clears white only', `!id('pptx-blank-white') && visible(id('pptx-presentation-overlay'))`);
      await key('Escape'); await expect('second Escape returns to slide two', `!id('pptx-presentation-overlay') && text(id('pptx-slide-stage')).includes('Second slide body')`);
      await hit('pptx-present-btn');
      await expect('no stale curtain or laser on reentry', `visible(id('pptx-presentation-overlay')) && !id('pptx-blank-white') && !id('pptx-laser-pointer')`);
    },
  },
  {
    name: 'settings-about', checks: ['UI-02:1','UI-03:2','QA-05:1','BOOT-02:5'],
    async run({ hit, key, expect, restart }) {
      const { version } = JSON.parse(await readFile(new URL('../../../apps/desktop/package.json', import.meta.url)));
      await hit('shell-settings-btn'); await hit('settings-category-about');
      await expect('about identifies actual build and local PDF engine', `text(id('about-section')).includes('${version}') && text(id('about-pdfium-status')).includes('PDFium ready')`);
      await hit('about-update-auto-toggle');
      await expect('auto-check switch turned off', `id('about-update-auto-toggle')?.checked===false`);
      await key('Escape'); await restart(); await hit('shell-settings-btn'); await hit('settings-category-about');
      await expect('saved switch remains off after restart', `id('about-update-auto-toggle')?.checked===false`);
      await key('Escape'); await hit('help-menu-btn'); await hit('help-menu-about-btn');
      await expect('Help opens About in Settings with version, plan, saved update preference and focus',
        `text(id('about-section')).includes('${version}') && visible(id('about-tier')) &&
          id('about-update-auto-toggle')?.checked===false && id('settings-modal').contains(active())`);
      await key('Escape'); await expect('Escape returns to unobstructed Home', `visible(q('main h1')) && !q('[role=dialog]')`);
    },
  },
];
