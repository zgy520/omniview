import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildMultiPageTiff } from '../../../apps/desktop/src/__tests__/support/d1E2eFixtures.mjs';
import { samples } from './desktop.mjs';

const img = `q('img',id('image-transform-layer'))`;
const first = { width: 400, height: 200, rgb: [32, 112, 210] };
const second = { width: 240, height: 360, rgb: [224, 96, 48] };

export const readers = [
  {
    name: 'epub-header-clearance', checks: ['QA-08:4'],
    async run({ open, hit, expect, ctrl, click, key }, app) {
      await open('epubRich');
      for (const [width, side] of [[1280,'left'], [760,'left'], [760,'right'], [1280,'right']]) {
        await app.send('Emulation.setDeviceMetricsOverride',{width,height:520,deviceScaleFactor:1,mobile:false});
        if (width===760 && side==='right') {
          await ctrl(',');
          await click(`q('select:has(option[value="right"]):has(option[value="left"])')`);
          await key('End'); await key('Enter'); await key('Escape');
        }
        await expect('collapsed '+side+' handle clears book title and progress at '+width,`(() => {
          const header=id('epub-running-header'), handle=id('epub-toc-toggle-btn');
          if (!visible(header) || handle?.ariaExpanded!=='false') return false;
          if (handle.parentElement.dataset.side!=='${side}') return false;
          const a=handle.getBoundingClientRect();
          return [...header.children].every(el=>{
            const b=el.getBoundingClientRect();
            return a.right<=b.left || b.right<=a.left;
          });
        })()`);
        await hit('epub-toc-toggle-btn');
        await expect('contents open', "visible(id('epub-toc-sidebar'))");
        await hit('epub-toc-toggle-btn');
      }
    },
  },
  {
    name:'epub-bookmark-races', checks:['BM-02+BM-04:1','BM-02+BM-04:3'],
    async run({open, expect, hit, ctrl, click, read, wait},app) {
      samples(app,'book');
      // Delay delivery only: Rust and SQLite still execute each operation normally.
      await read(`(() => {const api=window.__TAURI_INTERNALS__, invoke=api.invoke.bind(api);
        window.qaSaved=()=>invoke('doc_list_bookmarks',{docId:window.qaDoc});
        api.invoke=async(cmd,args)=>{const res=await invoke(cmd,args);
          if(cmd==='doc_list_bookmarks'){window.qaDoc=args.docId;
            if(!window.qaListSeen){window.qaListSeen=true; await new Promise(r=>window.qaReleaseList=r);}}
          if(cmd==='doc_invoke' && args.action==='epub.resolve_cfi' && window.qaHold){window.qaHold=false; await new Promise(r=>window.qaReleaseJump=r);}
          return res;};return true;})()`);
      await open('standard.epub'); await wait(`frameText().includes('multi-chapter EPUB fixture') && !!window.qaReleaseList`);
      await hit('epub-toc-toggle-btn'); await hit('epub-sidebar-tab-bookmarks'); await ctrl('d');
      const entries = `all('li',id('epub-bookmarks-panel'))`;
      await expect('add commits during initial list read',`${entries}.length===1 && qaSaved().then(r=>r.length===1)`);
      await read(`(window.qaReleaseList(),true)`);
      await hit('epub-sidebar-tab-toc'); await click(`find('nav button','Chapter 2: Performance')`);
      await wait(`frameText().includes('Paragraph 23: Pagination')`); await hit('epub-sidebar-tab-bookmarks');
      await expect('late empty reply does not erase the first bookmark',`${entries}.length===1 && qaSaved().then(r=>r.length===1)`);
      await hit('epub-add-bookmark-btn'); await wait(`${entries}.length===2`);
      await read(`(window.qaHold=true)`); await click(`q('button',${entries}[0])`); await wait(`!!window.qaReleaseJump`);
      await click(`q('button',${entries}[1])`); await read(`(window.qaReleaseJump(),true)`);
      await read(`new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))`);
      await expect('late first jump cannot reclaim chapter from second', `frameText().includes('Paragraph 23: Pagination') && ${entries}.length===2`);
      await ctrl('w'); await wait(`!id('viewer-document-bar')`);
      const reads = app.calls.get('doc_list_bookmarks');
      await read(`(window.dispatchEvent(new Event('focus')), true)`);
      await read(`new Promise(r=>setTimeout(()=>r(true),120))`);
      if (reads!==app.calls.get('doc_list_bookmarks')) throw Error('Closed reader kept a bookmark consumer');
    },
  },
  {
    name:'epub-bookmark-migration', checks:['BM-02+BM-04:1','BM-02+BM-04:3'],
    async run({open, hit, click, expect, wait, read, ctrl, key, restart}, app) {
      samples(app,'book');
      const panel = `id('epub-bookmarks-panel')`;
      const list = `all('li',${panel})`;
      const doc = `Number(q('[data-testid^=open-tab-]').dataset.testid.slice(9))`;
      const saved = `window.__TAURI_INTERNALS__.invoke('doc_list_bookmarks',{docId:${doc}})`;
      const show = async () => {
        await wait(`frameText().includes('multi-chapter EPUB fixture') || frameText().includes('Paragraph 23: Pagination')`);
        if (!await read(`visible(id('epub-toc-sidebar'))`)) await hit('epub-toc-toggle-btn');
        await hit('epub-sidebar-tab-bookmarks');
      };
      await open('standard.epub'); await show();
      // Seed an actual old record, as left on disk by an earlier release.
      const legacy = await read(`window.__TAURI_INTERNALS__.invoke('doc_upsert_bookmark',{docId:${doc},bookmarkId:null,title:'Old note',
        anchor:{kind:'epub_cfi',spine_index:1,cfi:'epubcfi(/6/4!/4/1:4[;ov=1])'}})`);
      await ctrl('w'); await wait(`!id('viewer-document-bar')`); await open('standard.epub'); await show();
      await click(`find('button','Old note',${panel})`);
      await expect('old CFI reaches the second chapter and upgrades the same SQLite row',
        `frameText().includes('Paragraph 23: Pagination') && ${saved}.then(r=>r.length===1 && r[0].id===${JSON.stringify(legacy.id)} && r[0].title==='Old note' && !r[0].anchor.cfi.includes('ov=1'))`);
      const upgraded = (await read(saved))[0];
      // Native legacy calls are for fixture setup only; all user actions must use intents.
      if (app.calls.get('doc_upsert_bookmark')!==1) throw Error('EPUB wrote through legacy upsert');
      await restart('standard.epub'); await show();
      await expect('migration and note survive engine restart', `${saved}.then(r=>r[0].anchor.cfi===${JSON.stringify(upgraded.anchor.cfi)} && r[0].title==='Old note')`);
      const frame = `all('iframe').find(f=>f.contentDocument?.querySelector('[data-testid=epub-chapter-article]'))`;
      await read(`(() => {const d=${frame}.contentDocument,p=q('p[data-ov-block]',d);const w=d.createTreeWalker(p,NodeFilter.SHOW_TEXT),n=w.nextNode();
        const r=d.createRange();r.setStart(n,1);r.setEnd(n,Math.min(12,n.length));const sel=d.getSelection();sel.removeAllRanges();sel.addRange(r);
        window.qaExcerpt=sel.toString().trim();p.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));return true;})()`);
      await hit('epub-ctx-bookmark');
      await expect('selection contributes its excerpt and a second original CFI', `${list}.length===2 && ${saved}.then(r=>r.some(b=>b.id!==${JSON.stringify(legacy.id)} && b.title.includes(window.qaExcerpt) && b.anchor.cfi.includes(':1'))) `);
      await read(`(() => {const api=window.__TAURI_INTERNALS__,invoke=api.invoke.bind(api);api.invoke=(cmd,args)=>{
        if(cmd==='doc_apply_bookmark_intent' && args.intent.kind==='remove'){api.invoke=invoke;return Promise.reject({code:'INTERNAL_ERROR',params:{}})}return invoke(cmd,args)};return true;})()`);
      const del = `q('button:last-child',find('li','Old note',${panel}))`;
      await click(del); await expect('failed delete is visible and both records remain', `visible(id('epub-bookmark-toast')) && text(id('epub-bookmark-toast')).includes('Failed') && ${saved}.then(r=>r.length===2)`);
      await click(del); await expect('retry removes only selected id', `${list}.length===1 && ${saved}.then(r=>r.length===1 && r[0].id!==${JSON.stringify(legacy.id)})`);
    },
  },
  {
    name:'epub-bookmark-panes', checks:['BM-02+BM-04:2'],
    async run({open, hit, ctrl, type, key, expect, wait, read, click}, app) {
      samples(app,'book'); await open('standard.epub'); await wait(`frameText().includes('multi-chapter EPUB fixture')`);
      await ctrl('k'); await type('Split'); await key('Enter');
      await hit('epub-split-next');
      const split = `id('epub-split-frame')?.contentDocument?.body`;
      await wait(`text(${split}).includes('Paragraph 23: Pagination')`);
      await ctrl('d'); await hit('epub-toc-toggle-btn'); await hit('epub-sidebar-tab-bookmarks');
      const list = `all('li',id('epub-bookmarks-panel'))`;
      await expect('comparison chapter bookmarked',`${list}.length===1 && text(${list}[0]).includes('Performance')`);
      await ctrl('k'); await type('Add bookmark here'); await key('Enter');
      await expect('palette add preserves the comparison bookmark',`${list}.length===1 && text(id('epub-bookmark-toast')).includes('already exists')`);
      await hit('epub-split-prev'); await wait(`text(${split}).includes('multi-chapter EPUB fixture')`);
      await click(`q('button',${list}[0])`);
      await expect('jump affects comparison only',`text(${split}).includes('Paragraph 23: Pagination') && !text(id('epub-current-chapter')).includes('Performance')`);
      await hit('epub-split-close'); await hit('epub-add-bookmark-btn');
      await expect('main chapter independent after closing comparison',`${list}.length===2`);
    },
  },
  {
    name: 'pdf-bookmark-surfaces', checks: ['BM-03:1','BM-03:2'],
    async run({ open, hit, expect, click, read, ctrl, key, type, wait }) {
      const entries = `all('[data-testid^=pdf-bookmark-item-]')`;
      const state = (main, split) => `text(id('pdf-page-jump-trigger')).includes('Page ${main} / 3') && text(id('pdf-split-page-indicator'))==='${split} / 3'`;
      await open('pdfRich'); await wait(`painted(id('pdf-page-hi-0'))`);
      await hit('pdf-split-toggle'); await hit('pdf-split-next'); await ctrl('d');
      await hit('pdf-toc-toggle-btn'); await hit('pdf-sidebar-tab-bookmarks');
      await expect('Ctrl+D in comparison adds physical page two only', `${entries}.length===1 && text(${entries}[0]).includes('ii') && ${state(1,2)}`);
      await hit('pdf-bookmark-add-btn');
      await expect('sidebar retains comparison context and reports duplicate', `text(id('pdf-toast')).includes('already exists') && ${entries}.length===1`);
      await hit('pdf-split-next'); await ctrl('k'); await type('Add bookmark here'); await key('Enter');
      await expect('palette adds third page without moving main', `${entries}.length===2 && ${state(1,3)}`);
      await click(`q('button',${entries}[0])`);
      await expect('list jumps only in last focused comparison', state(1,2));
      await click(`id('pdf-viewport-stage')`); await hit('pdf-bookmark-add-btn');
      await expect('sidebar adds main first page when main has focus', `${entries}.length===3 && ${state(1,2)}`);
      await click(`q('button',${entries}[2])`);
      await expect('main jump leaves comparison on second page', state(3,2));
      await click(`q('[data-testid^=pdf-bookmark-delete-]',${entries}[1])`);
      await expect('second page bookmark removed before adding a selection', `${entries}.length===2 && !${entries}.some(e=>text(e).includes('ii'))`);
      const splitText = `q('[data-pdf-span="1"]',id('pdf-split-pane'))`;
      await wait(`visible(${splitText}) && ${splitText}.textContent.includes('Rotated Page Two')`);
      await read(`(() => {const r=document.createRange();r.selectNodeContents(${splitText});getSelection().removeAllRanges();getSelection().addRange(r);return true;})()`);
      await click(splitText, {button:'right'}); await hit('pdf-ctx-bookmark');
      await expect('selection in the comparison becomes the saved title at its page', `${entries}.length===3 && text(${entries}[1]).includes('Rotated Page Two')`);
      await ctrl('d');
      await expect('adding that page again preserves its selected text', `text(id('pdf-toast')).includes('already exists') && text(${entries}[1]).includes('Rotated Page Two')`);
      await hit('pdf-split-close'); await ctrl('w'); await wait(`!id('pdf-viewport-stage')`);
      await open('pdfRich'); await wait(`visible(id('pdf-viewport-stage'))`);
      if (!await read(`visible(id('pdf-sidebar'))`)) await hit('pdf-toc-toggle-btn');
      // The progressive initial toolbar is replaced once permissions/attachments arrive.
      await wait(`visible(id('pdf-sidebar-tab-attachments'))`);
      if (!await read(`id('pdf-sidebar-tab-bookmarks')?.ariaSelected==='true'`)) await hit('pdf-sidebar-tab-bookmarks');
      await expect('three distinct pages survive reopening', `${entries}.length===3 && text(${entries}[1]).includes('Rotated Page Two')`);
      await click(`q('[data-testid^=pdf-bookmark-delete-]',${entries}[1])`);
      await expect('only the selected comparison bookmark is removed', `${entries}.length===2 && !${entries}.some(e=>text(e).includes('ii'))`);
    },
  },
  {
    name: 'epub-narration', checks: ['EPUB-05:1','EPUB-05:2','EPUB-09:1'],
    async run({ open, expect, hit }, app) {
      samples(app,'audio');
      const highlighted = `q('iframe')?.contentDocument?.querySelector('.ov-epub-media-active')`;
      await open('audio.epub');
      await expect('synthetic audiobook opens with narration off', `frameText().includes('Hello needle') && id('epub-media-overlay-toggle')?.ariaPressed==='false'`);
      await hit('epub-media-overlay-toggle');
      await expect('the heading is narrated first', `${highlighted}?.textContent==='第一章'`);
      await expect('audio clock advances to the next highlighted phrase', `${highlighted}?.textContent.includes('Hello needle') && id('epub-media-overlay-toggle')?.ariaPressed==='true'`);
      await hit('epub-media-overlay-prev');
      await expect('previous segment returns to the heading', `${highlighted}?.textContent==='第一章'`);
      await hit('epub-next-chapter-btn');
      await expect('manual jump stops playback and clears highlight', `frameText().includes('AlphaWord') && !${highlighted} && id('epub-media-overlay-toggle')?.ariaPressed==='false'`);
    },
  },
  {
    name: 'engineering-zoom', checks: ['PDF-05:2','PDF-06:1'],
    async run({ open, hit, expect, read }, app) {
      samples(app,'sheet');
      await open('engineering.pdf');
      await expect('engineering sheet rendered', `painted(id('pdf-page-hi-0'))`,12000);
      const width = await read(`id('pdf-page-0').clientWidth`);
      for (let i=0; i<8; i++) await hit('docbar-zoom-in');
      await expect('enlargement renders a decoded surface for fine detail', `id('pdf-page-0').clientWidth>${width}*2 && (painted(id('pdf-page-crop-0')) || painted(id('pdf-page-hi-0')))`,12000);
      for (let i=0; i<8; i++) await hit('docbar-zoom-out');
      await expect('returning to overview leaves no blank sheet', `id('pdf-page-0').clientWidth<${width}*1.2 && painted(id('pdf-page-hi-0'))`,12000);
    },
  },
  {
    name: 'svg-local', checks: ['IMG-07:2'],
    async run({ open, expect }, app) {
      await writeFile(join(app.dir,'static.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><rect width="64" height="32" fill="#3465a4"/><image href="https://example.invalid/test.png" width="64" height="32"/></svg>');
      await open('static.svg');
      await expect('static colored rectangle is painted without loading an external resource', `pixel(${img}).join(',')==='52,101,164,255'`);
    },
  },
  {
    name: 'epub-toc', checks: ['EPUB-01+EPUB-04:2','EPUB-08:1','EPUB-04:3'],
    async run({ open, expect, hit, click }, app) {
      samples(app, 'book');
      await open('standard.epub');
      await expect('first chapter contains generated introduction', `frameText().includes('multi-chapter EPUB fixture')`);
      await hit('epub-toc-toggle-btn');
      for (const title of ['Chapter 2: Performance','2.1 Zero-Copy Latency']) {
        await click(`find('nav button','${title}')`);
        await expect(`heading, footer and content agree at ${title}`, `text(id('epub-current-chapter')).includes('${title}') && text(id('epub-running-header')).includes('${title}') && frameText().includes('Paragraph 23: Pagination') && !!find('nav [aria-current=location]','${title}')`);
      }
      await open('vertical.epub');
      await expect('vertical book paints ruby in vertical writing mode', `tab('vertical.epub')?.ariaSelected==='true' && all('iframe').some(e=>{const ruby=e.contentDocument?.querySelector('ruby');return ruby && ruby.getBoundingClientRect().height>0 && getComputedStyle(ruby).writingMode.startsWith('vertical')}) && !id('epub-continuous-toggle')`);
    },
  },
  {
    name: 'broken-image-recovery', checks: ['IMG-08:2'],
    async run({ open, expect }, app) {
      await writeFile(join(app.dir,'incomplete.psd'),Buffer.from('8BPS'));
      await open('incomplete.psd');
      await expect('damaged PSD has a visible local error and no invented pixels', `visible(id('shell-error-banner')) && !id('image-stage')`);
      await open('imagePng');
      await expect('next image opens correctly', `painted(${img}) && ${img}.naturalWidth===2 && tab('alpha.png')?.ariaSelected==='true'`);
    },
  },
  {
    name: 'pdf-region', checks: ['PDF-01:1','PDF-01:3','PDF-06:2','UI-01:1'],
    async run({ open, expect, hit, key, click, read }, app) {
      await open('pdfRich');
      await expect('first page is ready', `painted(id('pdf-page-hi-0')) && visible(id('pdf-link-0-0'))`);
      await hit('pdf-toc-toggle-btn');
      const tabs = `all('[role=tab]',id('pdf-sidebar'))`;
      await click(`${tabs}[0]`); await key('End');
      await expect('End moves focus and selection to last PDF sidebar tab', `active()===${tabs}.at(-1) && active().ariaSelected==='true'`);
      await key('Home');
      await expect('Home moves focus and selection back', `active()===${tabs}[0] && active().ariaSelected==='true'`);
      await hit('pdf-toc-toggle-btn'); await hit('pdf-more-tools-btn'); await hit('pdf-region-copy-btn');
      await expect('region overlay active', `visible(id('pdf-region-overlay-0'))`);
      const box = await read(`id('pdf-region-overlay-0').getBoundingClientRect().toJSON()`);
      const x = box.left+box.width*.08, y = box.top+box.height*.08;
      async function select(dx,dy) {
        await app.send('Input.dispatchMouseEvent',{type:'mousePressed',x,y,button:'left',clickCount:1});
        await app.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:x+dx,y:y+dy,buttons:1,button:'left'});
        await app.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:x+dx,y:y+dy,button:'left',clickCount:1});
      }
      await select(3,3);
      await expect('micro-drag leaves copy mode active with no data', `visible(id('pdf-region-overlay-0')) && !window.qaCopies.length`);
      await select(box.width*.32,box.height*.1);
      await expect('PNG has first-line ink and dimensions for 32% x 10% of 612x792 pt at 300dpi', `window.qaCopies.length===1 && window.qaCopies[0].mime==='image/png' && window.qaCopies[0].ink && Math.abs(window.qaCopies[0].width-816)<8 && Math.abs(window.qaCopies[0].height-330)<8`);
    },
  },
  {
    name: 'image-formats', checks: ['IMG-06:1','IMG-06:2','IMG-07:1','IMG-08:1'],
    async run({ open, expect, ctrl, key }, app) {
      const jpeg = await readFile(join(app.dir,'images/photo.jpg'));
      const raf = Buffer.alloc(1024);
      raf.write('FUJIFILMCCD-RAW'); raf.writeUInt32BE(1024,84); raf.writeUInt32BE(jpeg.length,88);
      const psd = Buffer.alloc(40);
      psd.write('8BPS'); psd.writeUInt16BE(1,4); psd.writeUInt16BE(3,12);
      psd.writeUInt32BE(8,14); psd.writeUInt32BE(16,18); psd.writeUInt16BE(8,22); psd.writeUInt16BE(3,24);
      await mkdir(join(app.dir,'album'));
      await writeFile(join(app.dir,'album/a-camera.raf'), Buffer.concat([raf,jpeg]));
      await writeFile(join(app.dir,'album/b-composite.psd'), Buffer.concat([psd,...[56,157,210].map(v=>Buffer.alloc(128,v))]));
      await open('album/a-camera.raf');
      await expect('embedded camera preview decoded with RAW badge', `painted(${img}) && text(id('app-statusbar')).includes('RAW preview') && visible(id('image-next-btn'))`);
      await key('ArrowRight');
      await expect('sibling JPEG-independent PSD composite has expected RGB', `text(id('app-statusbar')).includes('PSD composite') && pixel(${img}).join(',')==='56,157,210,255'`);
      await key('ArrowLeft');
      await expect('return to RAW preview shows the correct file', `tab('a-camera.raf')?.ariaSelected==='true' && painted(${img}) && text(id('app-statusbar')).includes('RAW preview')`);
      await ctrl('w');
      await expect('album closes before opening a new file', `visible(q('main h1')) && !id('image-stage')`);
      await open('imageSvg');
      await expect('vector resource renders as an image', `painted(${img}) && text(id('app-statusbar')).includes('Vector')`);
    },
  },
  {
    name: 'pdf-middle-scroll', checks: ['PDF-02:1'],
    async run({ open, expect, click, read, key }, app) {
      await open('pdfRich');
      await expect('page ready before scrolling', `painted(id('pdf-page-hi-0'))`);
      await click(`id('pdf-viewport-stage')`,{button:'middle'});
      await expect('middle click places anchor', `visible(id('pdf-autoscroll-anchor'))`);
      await app.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:640,y:665});
      await expect('page scroll position advances', `id('pdf-viewport-stage').scrollTop>60`);
      await key('Escape');
      await expect('Escape removes the anchor', `!id('pdf-autoscroll-anchor')`);
      const top = await read(`id('pdf-viewport-stage').scrollTop`);
      await app.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:700,y:730});
      await expect('viewport remains stopped after further pointer movement', `new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(id('pdf-viewport-stage').scrollTop===${top}))))`);
    },
  },
  {
    name: 'epub-scroll', checks: ['EPUB-02:1','EPUB-02:2','EPUB-02:4','EPUB-04:1','EPUB-04:2','EPUB-04:3'],
    async run({ open, expect, hit, key, restart }, app) {
      samples(app);
      const stage = `id('epub-reading-stage',id('epub-stage-frame')?.contentDocument)`;
      await app.send('Emulation.setEmulatedMedia', {features:[{name:'prefers-reduced-motion',value:'reduce'}]});
      await open('scroll.epub');
      await expect('long chapter starts still', `${stage}?.scrollTop===0 && ${stage}.scrollHeight>3000 && id('epub-autoscroll-toggle')?.ariaPressed==='false'`);
      await hit('epub-autoscroll-speed'); await key('End'); await key('Enter');
      await hit('epub-autoscroll-toggle');
      await expect('explicit start moves chapter even under reduced motion', `${stage}.scrollTop>80 && id('epub-autoscroll-speed').value==='5'`);
      await key(' ');
      await expect('Space pauses auto-scroll', `id('epub-autoscroll-toggle')?.ariaPressed==='false'`);
      await hit('epub-continuous-toggle');
      await expect('continuous mode contains next linear text, not notes', `id('epub-continuous-toggle').ariaPressed==='true' && frameText().includes('AlphaWord') && !frameText().includes('Hidden footnote')`);
      await restart();
      await expect('continuous mode and speed survive restart, autoplay stays off', `id('epub-continuous-toggle')?.ariaPressed==='true' && id('epub-autoscroll-speed').value==='5' && id('epub-autoscroll-toggle').ariaPressed==='false' && frameText().includes('Hello needle')`);
    },
  },
  {
    name: 'tiff-pixels', checks: ['IMG-04:1','IMG-04:2','IMG-02:1'],
    async run({ open, expect, hit, key, read }, app) {
      await writeFile(join(app.dir,'pages.tif'), buildMultiPageTiff([first, second]));
      await open('pages.tif');
      await expect('first sheet decodes blue with disabled previous button', `id('image-tiff-prev')?.disabled && pixel(${img})[2]===210`);
      await key('PageDown');
      await expect('last sheet decodes orange with new dimensions', `id('image-tiff-next')?.disabled && pixel(${img})[0]===224 && ${img}.naturalHeight===360`);
      await key('PageUp');
      await expect('back to blue, not stale second page', `pixel(${img})[2]===210 && ${img}.naturalWidth===400`);
      await hit('image-ruler-toggle');
      const { x,y } = await read(`(() => {const r=${img}.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      await app.send('Input.dispatchMouseEvent',{ type:'mousePressed', x,y, button:'left', clickCount:1 });
      await app.send('Input.dispatchMouseEvent',{ type:'mouseMoved', x:x+60,y:y+30, buttons:1 });
      await app.send('Input.dispatchMouseEvent',{ type:'mouseReleased', x:x+60,y:y+30, button:'left', clickCount:1 });
      await expect('drag leaves a real line and a non-zero measurement', `visible(id('image-ruler-line')) && /[1-9]/.test(text(id('image-ruler-readout')))`);
      await hit('image-rotate-cw');
      await expect('rotation preserves the measurement', `visible(id('image-ruler-line')) && ${img}.getBoundingClientRect().height > ${img}.getBoundingClientRect().width`);
    },
  },
  {
    name: 'tiff-corrupt', checks: ['IMG-04:2'],
    async run({ open, expect, hit }, app) {
      await writeFile(join(app.dir,'broken.tif'), buildMultiPageTiff([first, { ...first, corruptStrip:true }, second]));
      await open('broken.tif');
      await expect('first page is intact', `pixel(${img})[2]===210`);
      await hit('image-tiff-next');
      await expect('corrupt middle sheet has a local retry action', `visible(id('image-tiff-error-retry'))`);
      await hit('image-tiff-next');
      await expect('third sheet renders past the error', `pixel(${img})[0]===224 && !id('image-tiff-page-error')`);
    },
  },
  {
    name: 'image-compare', checks: ['IMG-03:1','IMG-03:2'],
    async run({ open, hit, expect, click, key, read }, app) {
      const bytes = buildMultiPageTiff([first]);
      await writeFile(join(app.dir,'blue.tif'), bytes);
      await writeFile(join(app.dir,'orange.tif'), buildMultiPageTiff([second]));
      await open('blue.tif','orange.tif'); await hit('shell-split-toggle-btn');
      await expect('each pane renders its own image pixels', `pixel(q('img',id('split-pane-primary')))[2]===210 && pixel(q('img',id('split-pane-secondary')))[0]===224`);
      await click(`id('image-stage',id('split-pane-primary'))`); await key('y');
      await expect('Y marks only the focused picture', `id('image-compare-pick-primary')?.ariaPressed==='true' && !id('image-compare-mark-secondary')`);
      await hit('image-compare-reject-secondary');
      await expect('independent reject label on second image', `visible(id('image-compare-mark-primary')) && visible(id('image-compare-mark-secondary')) && id('image-compare-reject-secondary').ariaPressed==='true'`);
      await hit('image-compare-copy-picked');
      await expect('only the picked name reaches the private clipboard', `window.qaCopies.at(-1)?.text==='blue.tif'`);
      if (!await read(`id('image-compare-sync-toggle').ariaPressed==='true'`)) await hit('image-compare-sync-toggle');
      await hit('image-compare-zoom-actual');
      const width = `id('image-transform-layer',id('split-pane-secondary')).getBoundingClientRect().width`;
      const before = await read(width);
      await click(`id('docbar-zoom-in',id('split-pane-primary'))`);
      await expect('zoom in the primary pane grows the secondary bitmap', `${width}>${before}`);
      if (!bytes.equals(await readFile(join(app.dir,'blue.tif')))) throw Error('Image was modified');
    },
  },
  {
    name: 'epub-fold-search', checks: ['EPUB-07:2','EPUB-09:2'],
    async run({ open, ctrl, expect, hit, type, key },app) {
      samples(app);
      await open('scroll.epub'); await expect('chapter loaded', `frameText().includes('café')`);
      for (let n=0; n<3; n++) {
        await hit('epub-next-chapter-btn'); await expect('chapter two rendered', `frameText().includes('AlphaWord only here')`);
        await hit('epub-prev-chapter-btn'); await expect('first chapter remounted', `frameText().includes('café') && !frameText().includes('AlphaWord')`);
      }
      await ctrl('f');
      for (const [query,word] of [['cafe','café'],['strasse','Straße'],['かたかな','カタカナ']]) {
        await hit('epub-search-input'); await ctrl('a'); await type(query); await key('Enter');
        await expect(`folded query selects original ${word}`, `text(id('epub-search-status')).includes('1 / 1') && all('iframe').some(e=>[...e.contentWindow.CSS.highlights.values()].some(h=>[...h].some(r=>r.toString()==='${word}')) || [...e.contentDocument.querySelectorAll('mark')].some(m=>m.textContent==='${word}'))`);
      }
    },
  },
  {
    name: 'pdf-page-search', checks: ['PDF-04:1','PDF-06:1','PDF-03:2'],
    async run({ open, expect, hit, ctrl, type, key, read }, app) {
      await open('pdfRich');
      await expect('first high-res page decodes in portrait', `painted(id('pdf-page-hi-0')) && id('pdf-page-hi-0').naturalHeight>id('pdf-page-hi-0').naturalWidth`,10000);
      await hit('pdf-overview-btn');
      await expect('three page overview shows loaded thumbnails', `all('[data-testid^=pdf-overview-page-] img').filter(painted).length===3`);
      await hit('pdf-overview-page-1');
      await expect('second page is rendered in landscape', `!id('pdf-overview') && painted(id('pdf-page-hi-1')) && id('pdf-page-hi-1').naturalWidth>id('pdf-page-hi-1').naturalHeight`);
      const width = await read(`id('pdf-page-hi-1').getBoundingClientRect().width`);
      await hit('docbar-zoom-in'); await hit('docbar-zoom-in');
      await expect('zoom enlarges the rendered page without blanking it', `painted(id('pdf-page-hi-1')) && id('pdf-page-hi-1').getBoundingClientRect().width>${width}`);
      await ctrl('f'); await hit('pdf-search-input'); await type('Page One Link'); await key('Enter');
      await expect('search returns to the matching first page', `visible(id('pdf-active-hit-0')) && painted(id('pdf-page-hi-0')) && id('pdf-page-hi-0').getBoundingClientRect().bottom>100`);
      const before = app.eventDrains;
      for (let i=0; app.eventDrains < before+2; i++) {
        if (i>=100) throw Error('PDF search events did not settle');
        await read('new Promise(resolve=>requestAnimationFrame(()=>resolve(true)))');
      }
      await expect('final result remains exactly one after the last progress batch', `text(id('pdf-search-status')).includes('1 / 1') && visible(id('pdf-active-hit-0'))`);
      await key('Escape'); await hit('docbar-properties-btn');
      await expect('document properties identify this unsigned PDF', `text(id('pdf-properties-modal')).includes('Contract Rich PDF') && text(id('pdf-signatures-section')).includes('No digital signatures found')`);
    },
  },
  {
    name: 'epub-navigation', checks: ['EPUB-01:1','EPUB-01:2','EPUB-01:3','EPUB-01+EPUB-04:1','EPUB-07:1','EPUB-05:1','EPUB-08:2'],
    async run({ open, expect, hit, ctrl, type, key, point, read, click }, app) {
      await open('epubRich');
      await expect('chapter iframe displays the first text without narration controls', `frameText().includes('Hello needle') && !id('epub-media-overlay-controls')`);
      const pos = await point(`id('epub-progress-slider')`);
      pos.x = await read(`id('epub-progress-slider').getBoundingClientRect().left+6`);
      await app.send('Input.dispatchMouseEvent', { type:'mouseMoved', ...pos });
      await app.send('Input.dispatchMouseEvent', { type:'mousePressed', ...pos, button:'left', clickCount:1 });
      const x = await read(`id('epub-progress-slider').getBoundingClientRect().right-2`);
      for (let i=1; i<=5; i++) await app.send('Input.dispatchMouseEvent', { type:'mouseMoved', x:pos.x+(x-pos.x)*i/5,y:pos.y, button:'left', buttons:1 });
      await expect('while dragging to the end the current chapter remains', `Number(id('epub-progress-slider').value)>=99 && frameText().includes('Hello needle')`);
      await app.send('Input.dispatchMouseEvent', { type:'mouseReleased', x,y:pos.y, button:'left',clickCount:1 });
      await expect('release lands on second linear chapter, skipping notes', `frameText().includes('AlphaWord only here') && !frameText().includes('Hidden footnote') && text(id('epub-current-chapter')).includes('Chapter Two')`);
      await hit('epub-nav-back'); await expect('back restores chapter one', `frameText().includes('Hello needle')`);
      await hit('epub-nav-forward'); await expect('forward restores chapter two', `frameText().includes('AlphaWord only here')`);
      await ctrl('f'); await hit('epub-search-input'); await type('Searchable'); await key('Enter');
      await expect('search navigates to the actual matching text in the first iframe', `frameText().includes('Searchable term here') && text(id('epub-search-status')).includes('1 / 1')`);
      await key('Escape');
      await hit('epub-next-chapter-btn');
      await expect('next chapter skips non-linear notes', `frameText().includes('AlphaWord only here')`);
      await hit('epub-toc-toggle-btn');
      if (!await read(`id('epub-landmarks-toggle')?.ariaExpanded==='true'`)) await hit('epub-landmarks-toggle');
      await click(`find('button','正文',id('epub-landmarks-section'))`);
      await expect('landmark returns to the actual body', `frameText().includes('Hello needle') && text(id('epub-current-chapter')).includes('第一章')`);
    },
  },
  {
    name: 'epub-typeset', checks: ['EPUB-06:1','EPUB-06:2'],
    async run({ open, hit, expect, read, key, restart }) {
      await open('epubRich');
      await expect('paragraph mounted', `frameText().includes('Hello needle')`);
      const spacing = `getComputedStyle(q('iframe').contentDocument.querySelector('p')).marginBottom`;
      const initial = await read(spacing);
      await hit('epub-typography-btn'); await hit('epub-spacing-relaxed');
      await expect('paragraph spacing changes in the rendered chapter', `${spacing}!==${JSON.stringify(initial)}`);
      await key('Escape'); await restart();
      await expect('reopened paragraph keeps its new spacing', `frameText().includes('Hello needle') && ${spacing}!==${JSON.stringify(initial)}`);
      await open('epubFixedLayout');
      await expect('fixed-layout book exposes no continuous scroll toggle', `tab('fixed_sample.epub')?.ariaSelected==='true' && frameText().length>0 && !id('epub-continuous-toggle')`);
    },
  },
];
