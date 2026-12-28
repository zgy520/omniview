import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it } from 'vitest';
import { JsonTreeView } from '../components/text/JsonTreeView';
import { initI18nWithManifest } from '../i18n';

const noop = () => {};

async function mount(rawJson: string) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  render(
    <I18nextProvider i18n={i18n}>
      <JsonTreeView docId={1} fileSize={rawJson.length} rawJson={rawJson} loading={false} tooLarge={false}
        fontSize={13} onSwitchToSource={noop} onJumpToSourceLine={noop} />
    </I18nextProvider>,
  );
  await act(async () => {});
}

const rows = () =>
  screen.queryAllByTestId(/^json-row-/).map((row) => row.getAttribute('data-testid')!.slice('json-row-'.length));
const row = (path: string, nth = 0) => screen.getAllByTestId(`json-row-${path}`)[nth]!;
const selected = () => screen.queryAllByTestId(/^json-row-/)
  .flatMap((el, i) => (/(^| )bg-\[var\(--ov-accent-soft\)\]/.test(el.className) ? [i] : []));
const tree = () => screen.getByTestId('json-tree-rows').closest('[tabindex="0"]')!;

afterEach(() => cleanup());

describe('JSON tree: keys of the same name are separate nodes (D2)', () => {
  const twins = '{"a":{"foo":1,"in":{"x":1}},"a":{"bar":2,"in":{"y":2}}}';

  it('opens and closes only the one that was clicked', async () => {
    await mount(twins);
    fireEvent.click(screen.getByTestId('json-fold-level-1'));
    expect(rows()).toEqual(['$', '$.a', '$.a']);
    fireEvent.click(row('$.a', 1));
    expect(rows()).toEqual(['$', '$.a', '$.a', '$.a.bar', '$.a.in']);
    fireEvent.click(row('$.a', 0));
    expect(rows()).toEqual(['$', '$.a', '$.a.foo', '$.a.in', '$.a', '$.a.bar', '$.a.in']);
    fireEvent.click(row('$.a', 1));
    expect(rows()).toEqual(['$', '$.a', '$.a.foo', '$.a.in', '$.a']);
  });

  it('expands and collapses one subtree from the node menu', async () => {
    await mount(twins);
    fireEvent.click(screen.getByTestId('json-fold-level-1'));
    fireEvent.contextMenu(row('$.a', 1));
    fireEvent.click(screen.getByTestId('json-ctx-expand-subtree'));
    expect(rows()).toEqual(['$', '$.a', '$.a', '$.a.bar', '$.a.in', '$.a.in.y']);
    fireEvent.click(screen.getByTestId('json-expand-all-btn'));
    fireEvent.contextMenu(row('$.a', 0));
    fireEvent.click(screen.getByTestId('json-ctx-collapse-subtree'));
    expect(rows()).toEqual(['$', '$.a', '$.a', '$.a.bar', '$.a.in', '$.a.in.y']);
  });

  it('returns to its own parent with the left key and the breadcrumb', async () => {
    await mount(twins);
    // Rows: $, a, foo, in, a, bar, in
    fireEvent.click(row('$.a.bar'));
    expect(selected()).toEqual([5]);
    fireEvent.keyDown(tree(), { key: 'ArrowLeft' });
    expect(selected()).toEqual([4]);

    fireEvent.click(row('$.a.bar'));
    fireEvent.click(screen.getByTestId('json-breadcrumb-bar').querySelectorAll('button')[1]!);
    expect(selected()).toEqual([4]);
  });

  it('marks only the bracket pair of the hovered object', async () => {
    await mount(twins);
    fireEvent.mouseEnter(row('$.a', 1));
    const matched = screen.getAllByTestId(/^json-(open|close)-bracket-\$\.a$/)
      .map((el) => el.classList.contains('ov-bracket-match'));
    expect(matched).toEqual([false, false, true, true]);
  });

  it('pages and embedded JSON belong to one node, and stay open while others change', async () => {
    const list = JSON.stringify(Array.from({ length: 250 }, (_, i) => i));
    const embedded = JSON.stringify('{"k":{"z":1}}');
    await mount(`{"s":${embedded},"s":${embedded},"l":${list},"l":${list}}`);
    fireEvent.click(screen.getByTestId('json-fold-level-1'));
    const toggles = () => screen.getAllByTestId('json-embedded-toggle-$.s');
    fireEvent.click(toggles()[1]!);
    expect(rows()).toEqual(['$', '$.s', '$.s', '$.s.k', '$.l', '$.l']);
    fireEvent.click(row('$.s.k'));
    expect(rows()).toEqual(['$', '$.s', '$.s', '$.s.k', '$.s.k.z', '$.l', '$.l']);

    fireEvent.click(row('$.l', 0));
    fireEvent.click(row('$.s', 0));
    expect(rows()).toContain('$.s.k.z');
  });
});
