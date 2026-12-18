import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ImageViewer } from '../components/ImageViewer';
import {
  clearImageDirectoryCache,
  getHeldSiblingWindow,
  heldAfterAnswer,
  noteSiblingStep,
  siblingAt,
  siblingCandidates,
  siblingPosition,
  siblingWindowKey,
  takeSkippedSiblingStep,
  type HeldSiblingWindow,
} from '../components/image/imageDirectoryCache';
import { useImageSessionPrefs } from '../components/image/imageSessionPrefs';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse, ImageDocumentInfo, ImageSiblingItem, ImageSiblingWindow } from '../types/engine';
import { mockImageSiblings } from './support/imageSiblings';

const ALBUM = 'file:///D:/album/';

/** `count` photos named by number: `IMG_2` comes before `IMG_10` only in a numeric order. */
function album(count: number): ImageSiblingItem[] {
  return Array.from({ length: count }, (_, n) => ({
    uri: `${ALBUM}IMG_${n}.jpg`,
    display_name: `IMG_${n}.jpg`,
    size_bytes: 1000 + ((n * 37) % 500),
    modified_at: 1_700_000_000 + ((n * 101) % 900),
  }));
}

function tabOf(n: number, docId = n + 1): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `img-${n}`,
    uri: `${ALBUM}IMG_${n}.jpg`,
    viewer_kind: 'image',
    capabilities: { read: true, search: false, outline: false, text_extract: false, edit: false, export: false },
    metadata: { title: `IMG_${n}.jpg`, mime_or_ext: 'jpg', size_bytes: 1024 },
    fast_fingerprint: `fp-${n}`,
    canonical_key: null,
    identity_verified: false,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 1,
  };
}

/** The image a document is, for the stand-in engine: documents are numbered after their image. */
const uriOfDoc = (docId: number) => `${ALBUM}IMG_${docId - 1}.jpg`;

function held(items: ImageSiblingItem[], start: number, total: number): HeldSiblingWindow {
  return { version: 1, sort: 'name', locale: 'en', start, total, items, scanTruncated: false, collation: 'platform' };
}

describe('image siblings: a window of the order the engine keeps', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearImageDirectoryCache();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
    useImageSessionPrefs.setState({
      filmstripOpen: false,
      infoOpen: false,
      sortMode: 'name',
      wheelAction: 'zoom',
      wheelActionHydrated: true,
      lastNavDirection: 1,
    });
    vi.spyOn(engineClient, 'imageGetInfo').mockResolvedValue({
      width: 800, height: 600, format: 'JPEG', color_space: 'Rgb8', color_profile: null, bit_depth: 8,
      has_alpha: false, file_size: 1024, is_animated: false, is_svg: false, is_tiled: false,
      tile_size: 512, tile_cols: 0, tile_rows: 0, preview_width: 800, preview_height: 600,
      exif: { orientation: 1 },
    } as ImageDocumentInfo);
    vi.spyOn(engineClient, 'imagePrefetch').mockResolvedValue();
  });

  async function renderViewer(n: number, onNavigate = vi.fn()) {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const view = render(
      <I18nextProvider i18n={i18n}>
        <ImageViewer key={n} tab={tabOf(n)} onNavigateUri={onNavigate} />
      </I18nextProvider>,
    );
    const open = (next: number) =>
      view.rerender(
        <I18nextProvider i18n={i18n}>
          <ImageViewer key={next} tab={tabOf(next)} onNavigateUri={onNavigate} />
        </I18nextProvider>,
      );
    return { onNavigate, open };
  }

  it('opens in the middle of a large album holding 200 images on each side, and steps to the true neighbours', async () => {
    const siblings = mockImageSiblings(album(2600), uriOfDoc);
    const { onNavigate } = await renderViewer(1000);

    expect(await screen.findByTestId('image-sibling-counter')).toHaveTextContent('1,001 / 2,600');
    expect(siblings.spy).toHaveBeenCalledTimes(1);
    expect(siblings.spy).toHaveBeenCalledWith(
      1001,
      { sort: 'name', locale: 'en', radius: 200, held: undefined, refresh: false },
      expect.any(Number),
    );
    const heldWindow = getHeldSiblingWindow(`${ALBUM}IMG_1000.jpg`, 'name', 'en');
    expect(heldWindow).toMatchObject({ start: 800, total: 2600 });
    expect(heldWindow?.items).toHaveLength(401);
    // The neighbours on both sides are warmed, as before.
    expect(engineClient.imagePrefetch).toHaveBeenCalledWith([
      `${ALBUM}IMG_999.jpg`,
      `${ALBUM}IMG_1001.jpg`,
      `${ALBUM}IMG_998.jpg`,
      `${ALBUM}IMG_1002.jpg`,
    ]);

    // The strip shows the window, and says how much of the album lies beyond its ends.
    fireEvent.click(screen.getByTestId('image-filmstrip-toggle'));
    expect(await screen.findByTestId('image-filmstrip-active')).toHaveAttribute('title', 'IMG_1000.jpg');
    expect(screen.getByTestId('image-filmstrip-more-before')).toHaveTextContent('+800');
    expect(screen.getByTestId('image-filmstrip-more-before')).toHaveAttribute('title', '800 more images before these');
    expect(screen.getByTestId('image-filmstrip-more-after')).toHaveTextContent('+1,399');

    // A step names the neighbour, and the images after it to fall back on.
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    const [next, nextFallbacks] = onNavigate.mock.calls.at(-1) as [string, string[]];
    expect(next).toBe(`${ALBUM}IMG_1001.jpg`);
    expect(nextFallbacks.slice(0, 2)).toEqual([`${ALBUM}IMG_1002.jpg`, `${ALBUM}IMG_1003.jpg`]);
    expect(nextFallbacks).toHaveLength(63);
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    const [prev, prevFallbacks] = onNavigate.mock.calls.at(-1) as [string, string[]];
    expect(prev).toBe(`${ALBUM}IMG_999.jpg`);
    expect(prevFallbacks.slice(0, 2)).toEqual([`${ALBUM}IMG_998.jpg`, `${ALBUM}IMG_997.jpg`]);
    // Neither needed the engine: both neighbours were in the window.
    expect(siblings.spy).toHaveBeenCalledTimes(1);
  });

  it('keeps the window while stepping inside it and is sent another near its edge', async () => {
    const siblings = mockImageSiblings(album(2600), uriOfDoc);
    const { open } = await renderViewer(1000);
    expect(await screen.findByTestId('image-sibling-counter')).toHaveTextContent('1,001 / 2,600');
    const first = getHeldSiblingWindow(`${ALBUM}IMG_1000.jpg`, 'name', 'en')!;

    // The next image: the engine is told which window is held, and sends no images again.
    open(1001);
    expect(await screen.findByText('1,002 / 2,600')).toBeInTheDocument();
    expect(siblings.spy).toHaveBeenLastCalledWith(
      1002,
      expect.objectContaining({ held: siblingWindowKey(first), refresh: false }),
      expect.any(Number),
    );
    const kept = (await siblings.spy.mock.results.at(-1)!.value) as ImageSiblingWindow;
    expect(kept).toMatchObject({ unchanged: true, items: [] });
    expect(getHeldSiblingWindow(`${ALBUM}IMG_1001.jpg`, 'name', 'en')).toBe(first);

    // Fewer than 50 images ahead in the window held: another, around the open image.
    open(1151);
    expect(await screen.findByText('1,152 / 2,600')).toBeInTheDocument();
    const moved = getHeldSiblingWindow(`${ALBUM}IMG_1151.jpg`, 'name', 'en')!;
    expect(moved).not.toBe(first);
    expect(moved).toMatchObject({ start: 951, total: 2600 });
    expect(siblingAt(moved, 1152)?.display_name).toBe('IMG_1152.jpg');
  });

  it('asks for the window at the other end to step past an end, and for Home and End', async () => {
    const siblings = mockImageSiblings(album(2600), uriOfDoc);
    const { onNavigate } = await renderViewer(2599);
    expect(await screen.findByTestId('image-sibling-counter')).toHaveTextContent('2,600 / 2,600');
    expect(getHeldSiblingWindow(`${ALBUM}IMG_2599.jpg`, 'name', 'en')).toMatchObject({ start: 2399 });

    // After the last image comes the first, which the window held does not reach.
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(onNavigate).not.toHaveBeenCalled();
    await waitFor(() => expect(onNavigate).toHaveBeenCalledTimes(1));
    const atStart = { sort: 'name', locale: 'en', center: 0, radius: 200, refresh: false };
    expect(siblings.spy).toHaveBeenLastCalledWith(2600, atStart, expect.any(Number));
    const [first, fallbacks] = onNavigate.mock.calls[0] as [string, string[]];
    expect(first).toBe(`${ALBUM}IMG_0.jpg`);
    expect(fallbacks[0]).toBe(`${ALBUM}IMG_1.jpg`);
    // The window around the first image is held for the image about to open.
    expect(getHeldSiblingWindow(`${ALBUM}IMG_0.jpg`, 'name', 'en')).toMatchObject({ start: 0 });

    // Home is that image and no other, asked of the engine again: this viewer still shows
    // the window around its own image. End is in that window.
    onNavigate.mockClear();
    siblings.spy.mockClear();
    fireEvent.keyDown(window, { key: 'Home' });
    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith(`${ALBUM}IMG_0.jpg`, []));
    expect(siblings.spy).toHaveBeenCalledTimes(1);
    expect(siblings.spy).toHaveBeenLastCalledWith(2600, atStart, expect.any(Number));
    onNavigate.mockClear();
    fireEvent.keyDown(window, { key: 'End' });
    expect(onNavigate).toHaveBeenCalledWith(`${ALBUM}IMG_2599.jpg`, []);
    expect(siblings.spy).toHaveBeenCalledTimes(1);
  });

  it('does not step in a window of another order while the order asked for is on its way', async () => {
    const siblings = mockImageSiblings(album(2600), uriOfDoc);
    const { onNavigate } = await renderViewer(1000);
    expect(await screen.findByTestId('image-sibling-counter')).toHaveTextContent('1,001 / 2,600');

    // The next answer is held back.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    siblings.spy.mockImplementationOnce(async (docId, args) => {
      await gate;
      return siblings.answer(docId, args);
    });
    act(() => useImageSessionPrefs.getState().setSortMode('size_desc'));
    await waitFor(() =>
      expect(siblings.spy).toHaveBeenLastCalledWith(
        1001,
        expect.objectContaining({ sort: 'size_desc', held: undefined }),
        expect.any(Number),
      ),
    );
    // The window by name is still on screen, but its neighbours are not those by size.
    expect(screen.getByTestId('image-sibling-counter')).toHaveTextContent('1,001 / 2,600');
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    fireEvent.keyDown(window, { key: 'End' });
    expect(onNavigate).not.toHaveBeenCalled();

    await act(async () => { release(); });
    await waitFor(() => expect(getHeldSiblingWindow(`${ALBUM}IMG_1000.jpg`, 'size_desc', 'en')).not.toBeNull());
    const bySize = getHeldSiblingWindow(`${ALBUM}IMG_1000.jpg`, 'size_desc', 'en')!;
    const position = siblingPosition(bySize, `${ALBUM}IMG_1000.jpg`);
    await waitFor(() =>
      expect(screen.getByTestId('image-sibling-counter')).toHaveTextContent(
        `${(position + 1).toLocaleString('en')} / 2,600`,
      ),
    );
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(onNavigate).toHaveBeenLastCalledWith(siblingAt(bySize, position + 1)!.uri, expect.any(Array));
    // No image is larger than the first of this order.
    fireEvent.keyDown(window, { key: 'Home' });
    await waitFor(() => expect(onNavigate).toHaveBeenLastCalledWith(expect.any(String), []));
    const [firstUri] = onNavigate.mock.calls.at(-1) as [string];
    const sizes = album(2600).map((item) => item.size_bytes ?? 0);
    expect(album(2600).find((item) => item.uri === firstUri)?.size_bytes).toBe(Math.max(...sizes));
  });

  it('lands on the last image when the folder has fewer images than the window held says', async () => {
    const siblings = mockImageSiblings(album(2600), uriOfDoc);
    const { onNavigate } = await renderViewer(1000);
    expect(await screen.findByTestId('image-sibling-counter')).toHaveTextContent('1,001 / 2,600');

    // Ten images are gone; the viewer has not heard of it.
    siblings.setItems(album(2590));
    fireEvent.keyDown(window, { key: 'End' });
    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith(`${ALBUM}IMG_2589.jpg`, []));
    expect(siblings.spy).toHaveBeenLastCalledWith(
      1001,
      expect.objectContaining({ center: 2599 }),
      expect.any(Number),
    );
  });

  it('gives up what the engine is still doing for an image that is left, and only that', async () => {
    const cancel = vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    // An answer that never comes, as from a folder that takes long to go through.
    const asked = vi.spyOn(engineClient, 'imageSiblingWindow').mockReturnValue(new Promise(() => {}));
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const slow = render(
      <I18nextProvider i18n={i18n}>
        <ImageViewer tab={tabOf(7)} onNavigateUri={vi.fn()} />
      </I18nextProvider>,
    );
    await waitFor(() => expect(asked).toHaveBeenCalledTimes(1));
    const requestId = asked.mock.calls[0][2] as number;
    expect(requestId).toBeGreaterThan(0);
    expect(cancel).not.toHaveBeenCalled();
    slow.unmount();
    expect(cancel).toHaveBeenCalledWith(requestId);

    // A request the engine has answered is not cancelled afterwards.
    cancel.mockClear();
    const siblings = mockImageSiblings(album(3), uriOfDoc);
    const answered = render(
      <I18nextProvider i18n={i18n}>
        <ImageViewer tab={tabOf(1)} onNavigateUri={vi.fn()} />
      </I18nextProvider>,
    );
    expect(await screen.findByTestId('image-sibling-counter')).toHaveTextContent('2 / 3');
    const answeredId = siblings.spy.mock.calls[0][2] as number;
    expect(answeredId).toBeGreaterThan(requestId);
    answered.unmount();
    expect(cancel).not.toHaveBeenCalledWith(answeredId);
  });

  it('shows no neighbours of another order when the order asked for cannot be had', async () => {
    const siblings = mockImageSiblings(album(30), uriOfDoc);
    const { onNavigate, open } = await renderViewer(10);
    expect(await screen.findByTestId('image-sibling-counter')).toHaveTextContent('11 / 30');

    // The window by name still serves the next image when the engine fails to answer it.
    siblings.spy.mockRejectedValueOnce(new Error('cancelled'));
    open(11);
    expect(await screen.findByText('12 / 30')).toBeInTheDocument();
    await waitFor(() => expect(siblings.spy).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(screen.getByTestId('image-sibling-counter')).toHaveTextContent('12 / 30');
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(onNavigate).toHaveBeenLastCalledWith(`${ALBUM}IMG_12.jpg`, expect.any(Array));

    // It does not serve an order it was not cut from.
    onNavigate.mockClear();
    siblings.spy.mockRejectedValueOnce(new Error('unreadable folder'));
    act(() => useImageSessionPrefs.getState().setSortMode('mtime_desc'));
    await waitFor(() => expect(screen.queryByTestId('image-sibling-counter')).toBeNull());
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(onNavigate).not.toHaveBeenCalled();

    // Asked for another order, the engine answers, and the neighbours are those of it.
    act(() => useImageSessionPrefs.getState().setSortMode('size_desc'));
    expect(await screen.findByTestId('image-sibling-counter')).toHaveTextContent('/ 30');
    const bySize = getHeldSiblingWindow(`${ALBUM}IMG_11.jpg`, 'size_desc', 'en')!;
    const position = siblingPosition(bySize, `${ALBUM}IMG_11.jpg`);
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(onNavigate).toHaveBeenLastCalledWith(
      siblingAt(bySize, (position + 1) % 30)!.uri,
      expect.any(Array),
    );
  });

  it('moves nowhere for End on the last image, and leaves no step to be asked about', async () => {
    const siblings = mockImageSiblings(album(3), uriOfDoc);
    const { onNavigate } = await renderViewer(2);
    expect(await screen.findByTestId('image-sibling-counter')).toHaveTextContent('3 / 3');
    fireEvent.keyDown(window, { key: 'End' });
    expect(onNavigate).toHaveBeenCalledWith(`${ALBUM}IMG_2.jpg`, []);
    expect(siblings.spy).toHaveBeenCalledTimes(1);
    // Had it counted as a step, an image opened next in this folder would look skipped to.
    expect(takeSkippedSiblingStep(`${ALBUM}IMG_1.jpg`)).toBe(false);

    // A real step is remembered until the image it led to asks.
    fireEvent.keyDown(window, { key: 'Home' });
    expect(onNavigate).toHaveBeenLastCalledWith(`${ALBUM}IMG_0.jpg`, []);
    expect(takeSkippedSiblingStep(`${ALBUM}IMG_1.jpg`)).toBe(true);
  });

  it('says when the folder is listed in part and when names are not in the order of the language', async () => {
    mockImageSiblings(album(300), uriOfDoc, { scanTruncated: true, collation: 'fallback' });
    await renderViewer(10);
    expect(await screen.findByTestId('image-sibling-counter')).toHaveTextContent('11 / 300');
    expect(screen.getByTestId('image-siblings-truncated')).toHaveTextContent('Partial list');
    expect(screen.getByTestId('image-siblings-truncated')).toHaveAttribute(
      'title',
      expect.stringContaining('more entries than are examined at once'),
    );
    expect(screen.getByTestId('image-sort-collation-badge')).toHaveTextContent('Not in language order');

    // Largest first is an order of numbers; the partial listing is still partial.
    act(() => useImageSessionPrefs.getState().setSortMode('size_desc'));
    await waitFor(() => expect(screen.queryByTestId('image-sort-collation-badge')).toBeNull());
    expect(screen.getByTestId('image-siblings-truncated')).toBeInTheDocument();
  });

  it('shows no notice for a folder listed whole and ordered by the language', async () => {
    mockImageSiblings(album(3), uriOfDoc);
    await renderViewer(1);
    expect(await screen.findByTestId('image-sibling-counter')).toHaveTextContent('2 / 3');
    expect(screen.queryByTestId('image-siblings-truncated')).toBeNull();
    expect(screen.queryByTestId('image-sort-collation-badge')).toBeNull();
    fireEvent.click(screen.getByTestId('image-filmstrip-toggle'));
    expect(await screen.findByTestId('image-filmstrip')).toBeInTheDocument();
    expect(screen.queryByTestId('image-filmstrip-more-before')).toBeNull();
    expect(screen.queryByTestId('image-filmstrip-more-after')).toBeNull();
  });

  it('names the images to try for a move, inside the window held', () => {
    const all = album(1000);
    const uri = (n: number) => `${ALBUM}IMG_${n}.jpg`;
    // Images 300..=700 of 1,000.
    const part = held(all.slice(300, 701), 300, 1000);
    expect(siblingPosition(part, uri(300))).toBe(300);
    expect(siblingPosition(part, uri(299))).toBe(-1);
    expect(siblingAt(part, 700)?.uri).toBe(uri(700));
    expect(siblingAt(part, 701)).toBeNull();
    expect(siblingAt(part, -1)).toBeNull();

    // A step: the neighbour and the images after it, a few dozen at most.
    const forward = siblingCandidates(part, 501, 1, 500);
    expect(forward.slice(0, 3)).toEqual([uri(501), uri(502), uri(503)]);
    expect(forward).toHaveLength(64);
    // They end where the window does.
    expect(siblingCandidates(part, 699, 1, 698)).toEqual([uri(699), uri(700)]);
    expect(siblingCandidates(part, 301, -1, 302)).toEqual([uri(301), uri(300)]);
    // Outside the window there is nothing to try: the engine is asked first.
    expect(siblingCandidates(part, 701, 1, 700)).toEqual([]);
    expect(siblingCandidates(part, 0, 1, 999)).toEqual([]);
    // A jump is that image and no other.
    expect(siblingCandidates(part, 450, 0, -1)).toEqual([uri(450)]);

    // A window holding the whole order goes on at the other end, round to where it began.
    const whole = held(all.slice(0, 5), 0, 5);
    expect(siblingCandidates(whole, 4, 1, 3)).toEqual([uri(4), uri(0), uri(1), uri(2)]);
    expect(siblingCandidates(whole, 4, -1, 0)).toEqual([uri(4), uri(3), uri(2), uri(1)]);
    expect(siblingCandidates(held([], 0, 0), 0, 1, -1)).toEqual([]);
  });

  it('keeps the window held when the engine says so, and remembers a step only until it is asked about', () => {
    const before = held(album(3), 0, 3);
    const answer: ImageSiblingWindow = {
      version: 9, start: 40, count: 2, total: 100, current: 41, unchanged: false,
      items: album(2), scan_truncated: true, collation: 'fallback',
    };
    expect(heldAfterAnswer(before, { ...answer, unchanged: true, items: [] }, 'name', 'en')).toBe(before);
    expect(heldAfterAnswer(null, { ...answer, unchanged: true, items: [] }, 'name', 'en')).toBeNull();
    expect(heldAfterAnswer(before, answer, 'mtime_desc', 'de')).toEqual({
      version: 9, sort: 'mtime_desc', locale: 'de', start: 40, total: 100,
      items: answer.items, scanTruncated: true, collation: 'fallback',
    });
    expect(siblingWindowKey(before)).toEqual({ version: 1, start: 0, count: 3 });

    // A step that landed where it aimed is nothing to act on.
    noteSiblingStep(`${ALBUM}IMG_5.jpg`);
    expect(takeSkippedSiblingStep(`${ALBUM}IMG_5.jpg`)).toBe(false);
    // One that landed elsewhere in the folder is, once.
    noteSiblingStep(`${ALBUM}IMG_5.jpg`);
    expect(takeSkippedSiblingStep('file:///D:/other/IMG_6.jpg')).toBe(false);
    expect(takeSkippedSiblingStep(`${ALBUM}IMG_6.jpg`)).toBe(true);
    expect(takeSkippedSiblingStep(`${ALBUM}IMG_6.jpg`)).toBe(false);
    // An old one is not.
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    noteSiblingStep(`${ALBUM}IMG_5.jpg`);
    now.mockReturnValue(1_000_000 + 31_000);
    expect(takeSkippedSiblingStep(`${ALBUM}IMG_6.jpg`)).toBe(false);
  });
});
