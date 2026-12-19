import epubReaderCss from '../../styles/epubReader.css?raw';
import themeCss from '../../styles/theme.css?raw';
import { toTopClientPoint } from '../../utils/frameGeometry';
import { markForwardedEventOrigin, originalTargetOf } from '../../utils/shortcut';
import { isElementNode } from './epubDom';

/**
 * Book frames (ADR-006): every chapter document on screen lives in its own sandboxed, script-less
 * iframe. The app writes the frame document itself and works on its DOM directly (same origin);
 * this module builds that document and bridges the events the app needs out of it.
 */

/**
 * Role of a frame, written to `data-ov-frame` on its root element (see styles/epubReader.css):
 * - `stage`: reading stage of the main view or the split view (scrolls in its own element);
 * - `page`: one fixed-layout page, clipped to its viewport;
 * - `flow`: a fixed-layout chapter without a viewport size, scrolling the frame;
 * - `note`: body of a footnote / cross-reference pop-up;
 * - `media`: a figure in the lightbox.
 */
export type EpubFrameVariant = 'stage' | 'page' | 'flow' | 'note' | 'media';

/** Same origin (so the app can reach the DOM) and modals (so the frame can print); no scripts. */
export const EPUB_FRAME_SANDBOX = 'allow-same-origin allow-modals';

/**
 * Policy of a book document: nothing but the book's own images, media, fonts and stylesheets
 * (plus `data:` URLs) may load, and no script may run. It narrows the inherited app policy.
 */
export function buildEpubFrameCsp(resourceSource: string): string {
  const resources = `${resourceSource} data:`;
  return [
    "default-src 'none'",
    `img-src ${resources}`,
    `media-src ${resources}`,
    `font-src ${resources}`,
    `style-src 'unsafe-inline' ${resourceSource}`,
  ].join('; ');
}

function escapeAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

const preparedDocuments = new WeakSet<Document>();

/**
 * Writes the skeleton of a book document into the frame's initial empty document: standards
 * mode, left-to-right root (pagination relies on positive scroll offsets), the book policy as a
 * parser-inserted `<meta>`, then the theme palettes and the reader stylesheet. Content is added
 * later by React portals. Runs once per document.
 */
export function prepareEpubFrameDocument(
  doc: Document,
  variant: EpubFrameVariant,
  resourceSource: string,
): void {
  if (preparedDocuments.has(doc)) return;
  const csp = escapeAttribute(buildEpubFrameCsp(resourceSource));
  doc.open();
  doc.write(
    `<!DOCTYPE html><html dir="ltr" data-ov-frame="${variant}"><head>` +
      `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
      '<style data-ov-frame-style="theme"></style><style data-ov-frame-style="reader"></style>' +
      '</head><body></body></html>',
  );
  doc.close();
  const [theme, reader] = Array.from(doc.head.querySelectorAll('style'));
  theme.textContent = themeCss;
  reader.textContent = epubReaderCss;
  preparedDocuments.add(doc);
}

export { originalTargetOf };

/** Links the app hands to the system browser (the same allow-list as the app's own links). */
const EXTERNAL_HREF_RE = /^(https?:|mailto:)/i;

/** Custom event dispatched on the parent window when a user scrolls the wheel inside a book frame (`EPUB-02`). */
export const EPUB_FRAME_WHEEL_EVENT = 'omniview:epub-frame-wheel';

export interface EpubFrameBridgeOptions {
  onExternalLink: (href: string) => void;
}

/**
 * Connects a book frame to the app:
 * - key events are re-dispatched on the app document, so the window-level shortcuts of the app
 *   and the reader keep working while focus is in the book (with the same capture / bubble order
 *   as keys typed in the app); a handler that cancels the copy cancels the original. They are not
 *   dispatched on the frame element, where React would deliver them a second time to the
 *   handlers the portal already reached;
 * - mouse presses are re-dispatched on the frame element (in app coordinates), so pop-ups and
 *   menus that close on outside clicks see them;
 * - no link may navigate the frame: every link click is cancelled, and external links open in
 *   the system browser. In-book links are handled by the reader's own click handlers.
 *
 * Clicks, context menus, hovers and wheel turns need no bridge: React portals deliver them to the
 * reader's handlers. Returns a function that removes the bridge.
 */
export function bridgeEpubFrameEvents(
  frame: HTMLIFrameElement,
  doc: Document,
  options: EpubFrameBridgeOptions,
): () => void {
  const parentDoc = frame.ownerDocument;
  const parentView = parentDoc.defaultView ?? window;

  const forwardKey = (e: KeyboardEvent) => {
    const copy = new parentView.KeyboardEvent(e.type, {
      key: e.key,
      code: e.code,
      location: e.location,
      repeat: e.repeat,
      isComposing: e.isComposing,
      ctrlKey: e.ctrlKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      metaKey: e.metaKey,
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    markForwardedEventOrigin(copy, e.target);
    parentDoc.dispatchEvent(copy);
    if (copy.defaultPrevented) e.preventDefault();
  };

  const forwardPress = (e: MouseEvent) => {
    const point = toTopClientPoint(doc, e.clientX, e.clientY);
    const copy = new parentView.MouseEvent(e.type, {
      button: e.button,
      buttons: e.buttons,
      detail: e.detail,
      clientX: point.x,
      clientY: point.y,
      screenX: e.screenX,
      screenY: e.screenY,
      ctrlKey: e.ctrlKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      metaKey: e.metaKey,
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    markForwardedEventOrigin(copy, e.target);
    frame.dispatchEvent(copy);
  };

  const forwardPointer = (e: PointerEvent) => {
    const rawX = Number.isFinite(e.clientX) ? e.clientX : 0;
    const rawY = Number.isFinite(e.clientY) ? e.clientY : 0;
    const point = toTopClientPoint(doc, rawX, rawY);
    const PointerCtor = parentView.PointerEvent ?? parentView.MouseEvent;
    const copy = new PointerCtor(e.type, {
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      isPrimary: e.isPrimary,
      button: e.button,
      buttons: e.buttons,
      clientX: Number.isFinite(point.x) ? point.x : rawX,
      clientY: Number.isFinite(point.y) ? point.y : rawY,
      screenX: Number.isFinite(e.screenX) ? e.screenX : 0,
      screenY: Number.isFinite(e.screenY) ? e.screenY : 0,
      ctrlKey: e.ctrlKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      metaKey: e.metaKey,
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    if (!parentView.PointerEvent) {
      Object.assign(copy, {
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        isPrimary: e.isPrimary,
      });
    }
    markForwardedEventOrigin(copy, e.target);
    frame.dispatchEvent(copy);
  };

  const interceptLink = (e: MouseEvent) => {
    if (e.type === 'auxclick' && e.button !== 1) return;
    const anchor = isElementNode(e.target) ? e.target.closest('a[href]') : null;
    if (!anchor) return;
    e.preventDefault();
    const href = anchor.getAttribute('href')?.trim() ?? '';
    if (EXTERNAL_HREF_RE.test(href)) {
      e.stopPropagation();
      options.onExternalLink(href);
    }
  };

  const forwardWheelSignal = () => {
    parentView.dispatchEvent(new parentView.CustomEvent(EPUB_FRAME_WHEEL_EVENT));
  };

  doc.addEventListener('keydown', forwardKey);
  doc.addEventListener('keyup', forwardKey);
  doc.addEventListener('mousedown', forwardPress, true);
  doc.addEventListener('pointerdown', forwardPointer, true);
  doc.addEventListener('pointermove', forwardPointer, true);
  doc.addEventListener('pointerup', forwardPointer, true);
  doc.addEventListener('pointercancel', forwardPointer, true);
  doc.addEventListener('wheel', forwardWheelSignal, { passive: true, capture: true });
  doc.addEventListener('click', interceptLink, true);
  doc.addEventListener('auxclick', interceptLink, true);
  return () => {
    doc.removeEventListener('keydown', forwardKey);
    doc.removeEventListener('keyup', forwardKey);
    doc.removeEventListener('mousedown', forwardPress, true);
    doc.removeEventListener('pointerdown', forwardPointer, true);
    doc.removeEventListener('pointermove', forwardPointer, true);
    doc.removeEventListener('pointerup', forwardPointer, true);
    doc.removeEventListener('pointercancel', forwardPointer, true);
    doc.removeEventListener('wheel', forwardWheelSignal, true);
    doc.removeEventListener('click', interceptLink, true);
    doc.removeEventListener('auxclick', interceptLink, true);
  };
}
