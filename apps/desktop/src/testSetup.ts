import '@testing-library/jest-dom';
import { act, cleanup, configure, getConfig } from '@testing-library/react';
import { afterEach } from 'vitest';
import projectCss from './index.css?raw';
import epubReaderCss from './styles/epubReader.css?raw';
import { assertNoLayoutViolations, registerProjectStyles } from './__tests__/support/layoutInvariants';
import { installHighlightApi, resetHighlights } from './__tests__/support/highlightApi';

// The Markdown reader highlights page search hits with the CSS Custom Highlight API, which jsdom
// lacks; a stand-in lets tests take the same path as WebView2.
installHighlightApi();

// The note editor asks which element is under the pointer. jsdom has no layout and no answer.
document.elementFromPoint ??= () => null;

// `findBy*` / `waitFor` give up after 1 s by default. That is too tight for waits that run on a
// busy CI runner. A longer budget never changes what is asserted; it only delays the failure of
// an element that is genuinely missing. Keep `testTimeout` in vite.config.ts well above this
// value. (Lazily imported viewers are loaded ahead with `__tests__/support/preloadViewers`.)
configure({ asyncUtilTimeout: 5000 });

// `findBy*` / `waitFor` resolve as soon as the DOM matches, then wait one timer tick. The
// effects React scheduled for that render (key handlers that close over the new state, observers,
// listeners) may still be pending, more so on a busy machine where its scheduler yields. A user
// can never act inside that gap, so a test must not either: flush React's pending work before
// the test continues.
const settleAsyncUtil = getConfig().asyncWrapper;
configure({
  asyncWrapper: async (callback) => {
    const result = await settleAsyncUtil(callback);
    await act(async () => {});
    return result;
  },
});

// The guard only understands Tailwind utilities and inline styles; teach it the layout semantics
// of the hand-written `.ov-*` classes (flex bars, nowrap buttons, capped tabs) from the real
// stylesheets so they can never drift apart: the app's, and the one of EPUB book frames.
registerProjectStyles(`${projectCss}\n${epubReaderCss}`);

// Global layout guard: every test's final DOM is audited for structures that overflow their
// container in a real browser (see layoutInvariants.ts). RTL auto-cleanup is disabled in
// vite.config.ts (`RTL_SKIP_AUTO_CLEANUP`) so the DOM is still mounted when this hook runs.
afterEach(() => {
  try {
    assertNoLayoutViolations(document.body);
  } finally {
    cleanup();
    resetHighlights();
  }
});
