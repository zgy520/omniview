import { fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ShellFileContextMenu } from '../components/shell/ShellFileContextMenu';
import type { DocOpenResponse } from '../types/engine';
import {
  parseWindowLaunchContext,
  WindowHandoffGuard,
} from '../utils/windowHandoff';

const sampleTab: DocOpenResponse = {
  doc_id: 77,
  file_id: 'file-77',
  uri: 'file:///D:/docs/notes.txt',
  viewer_kind: 'text',
  capabilities: {
    read: true,
    search: true,
    outline: false,
    text_extract: true,
    edit: false,
    export: false,
  },
  metadata: { title: 'notes.txt', mime_or_ext: 'txt', size_bytes: 128 },
  fast_fingerprint: 'fp-77',
  canonical_key: null,
  identity_verified: false,
  last_anchor: null,
  zoom_scale: 1,
  view_state: null,
  open_ms: 1,
};

describe('WS-03 window handoff & detach UI', () => {
  it('parses main and detached secondary window query contexts', () => {
    expect(parseWindowLaunchContext('')).toEqual({
      windowId: 'main',
      handoffToken: null,
    });
    expect(
      parseWindowLaunchContext('?windowId=win-3&handoffToken=handoff-9-3'),
    ).toEqual({
      windowId: 'win-3',
      handoffToken: 'handoff-9-3',
    });
  });

  it('isolates request and view identifiers between independent WebViews', async () => {
    const start = async (query: string) => {
      window.history.replaceState(null, '', '/' + query);
      vi.resetModules();
      const { nextEngineRequestId } = await import('../services/transport');
      const { allocateViewId } = await import('../utils/viewIdentity');
      return { ids: [nextEngineRequestId(), nextEngineRequestId()], view: allocateViewId() };
    };
    try {
      const windows = [
        await start(''), await start('?windowId=win-1'), await start('?windowId=win-2'),
      ];
      const ids = windows.flatMap(w => w.ids);
      expect(ids.every(Number.isSafeInteger)).toBe(true);
      expect(new Set(ids).size).toBe(6);
      expect(new Set(windows.map(w => w.view)).size).toBe(3);
    } finally {
      window.history.replaceState(null, '', '/');
      vi.resetModules();
    }
  });

  it('rejects stale-window and stale-epoch writes after remote handoff', () => {
    const guard = new WindowHandoffGuard('main');
    const epoch1 = guard.claim('view-77', 'main', 1);
    const oldStamp = guard.nextWriteStamp('view-77');
    expect(guard.canWrite(oldStamp)).toBe(true);

    expect(guard.acceptRemoteHandoff('view-77', 'win-1', epoch1 + 1)).toBe(true);
    expect(guard.canWrite(oldStamp)).toBe(false);
    expect(
      guard.acceptRemoteHandoff('view-77', 'main', epoch1),
    ).toBe(false);
  });

  it('renders Detach Tab menu action and invokes onDetachTab with target docId', () => {
    const onDetachTab = vi.fn();
    const onCloseMenu = vi.fn();
    render(
      <ShellFileContextMenu
        menu={{ origin: 'tab', x: 10, y: 10, uri: sampleTab.uri, docId: 77, viewerItems: [] }}
        menuRef={createRef<HTMLDivElement>()}
        tabs={[sampleTab]}
        pinnedDocIds={[]}
        onCloseMenu={onCloseMenu}
        onReloadTab={vi.fn()}
        onRevealInFolder={vi.fn()}
        onOpenWithDefaultApp={vi.fn()}
        onCopyFilePath={vi.fn()}
        onTogglePinTab={vi.fn()}
        onDetachTab={onDetachTab}
        onCloseTab={vi.fn()}
        onCloseTabsToRight={vi.fn()}
        onCloseOtherTabs={vi.fn()}
        onCloseAllTabs={vi.fn()}
      />,
    );

    const detachBtn = screen.getByTestId('ctx-detach-tab-btn');
    fireEvent.click(detachBtn);
    expect(onCloseMenu).toHaveBeenCalledTimes(1);
    expect(onDetachTab).toHaveBeenCalledWith(77);
  });
});
