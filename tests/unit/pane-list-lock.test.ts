import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaneId, SplitNode, SurfaceId, WorkspaceId, WorkspaceInfo } from '../../src/shared/types';

vi.mock('../../src/renderer/hooks/useTerminal', () => ({
  surfaceTerminalRegistry: new Map(),
  showPaneNotice: () => {},
}));

import { useStore } from '../../src/renderer/store';
import { initPipeBridge } from '../../src/renderer/pipe-bridge';
import { getAllPaneIds } from '../../src/renderer/store/split-utils';

const WS = 'ws-lock' as WorkspaceId;
const leaf = (id: string, locked = false, sizeLocked = false): SplitNode => ({
  type: 'leaf',
  paneId: id as PaneId,
  activeSurfaceIndex: 0,
  surfaces: [{ id: `surf-${id}` as SurfaceId, type: 'terminal' }],
  ...(locked ? { locked: true } : {}),
  ...(sizeLocked ? { sizeLocked: true } : {}),
});
const split = (a: SplitNode, b: SplitNode): SplitNode => ({
  type: 'split', direction: 'horizontal', ratio: 0.5, children: [a, b],
} as SplitNode);

const workspace = (splitTree: SplitNode): WorkspaceInfo => ({
  id: WS, title: 'W', titleIsDefault: true, pinned: false, shell: 'pwsh', unreadCount: 0, cwd: 'C:\\repo', splitTree,
});

interface Bridge {
  __wmux_listPanes: (workspaceId?: string) => Array<Record<string, unknown>>;
  __wmux_layoutGrid: (params: { count: number }) => Record<string, unknown> | null;
  __wmux_layoutAgents: (params: { count: number; anchorPaneId?: string }) => Record<string, unknown> | null;
  __wmux_createSurface: (params?: { type?: string; paneId?: string; workspaceId?: string }) => Record<string, unknown> | null;
  __wmux_splitPane: (params?: { direction?: string }) => Record<string, unknown> | null;
}
const bridge = () => globalThis.window as unknown as Bridge;
const tree = () => useStore.getState().workspaces[0].splitTree;

function load(splitTree: SplitNode): void {
  useStore.setState({ workspaces: [workspace(splitTree)], activeWorkspaceId: WS });
}

beforeEach(() => {
  (globalThis as Record<string, unknown>).window = {};
  (globalThis as Record<string, unknown>).document = { querySelector: () => null };
  initPipeBridge();
});

describe('pane list lock flag (AC20)', () => {
  it('marks a locked pane and leaves the key off an unlocked one', () => {
    load(split(leaf('pane-a', true), leaf('pane-b')));
    const [a, b] = bridge().__wmux_listPanes();
    expect(a.locked).toBe(true);
    expect(a.agentsLocked).toBe(true);
    expect('locked' in b).toBe(false);
    expect('agentsLocked' in b).toBe(false);
    expect('sizeLocked' in b).toBe(false);
  });

  it('reports the size lock on its own (#481)', () => {
    load(split(leaf('pane-a', false, true), leaf('pane-b', true, true)));
    const [a, b] = bridge().__wmux_listPanes();
    expect(a).toMatchObject({ sizeLocked: true });
    expect('locked' in a).toBe(false);
    expect(b).toMatchObject({ locked: true, agentsLocked: true, sizeLocked: true });
  });
});

describe('layout grid on locked panes (AC18, #481)', () => {
  it('keeps a pane locked against agents as its own cell, tabs and lock included', () => {
    load(split(leaf('pane-a'), split(leaf('pane-b', true), leaf('pane-c'))));
    const result = bridge().__wmux_layoutGrid({ count: 3 });
    expect(result).not.toHaveProperty('error');
    expect(result?.newPaneIds).toHaveLength(2);
    expect(result).toMatchObject({ cols: 2, rows: 2 });
    const panes = bridge().__wmux_listPanes();
    expect(panes.map((p) => p.paneId).slice(0, 2)).toEqual(['pane-a', 'pane-b']);
    expect(panes.filter((p) => p.locked === true).map((p) => p.paneId)).toEqual(['pane-b']);
    // pane-c was not locked, so its tab moved into the anchor as before.
    expect(panes[0].surfaces).toEqual([
      { id: 'surf-pane-a', type: 'terminal' },
      { id: 'surf-pane-c', type: 'terminal' },
    ]);
    expect(panes[1].surfaces).toEqual([{ id: 'surf-pane-b', type: 'terminal' }]);
  });

  it('refuses an anchor locked against agents when other panes would move into it', () => {
    load(split(leaf('pane-a', true), leaf('pane-b')));
    const before = tree();
    const result = bridge().__wmux_layoutGrid({ count: 3 });
    expect(result?.error).toMatch(/Pane pane-a is locked/);
    expect(tree()).toBe(before);
  });

  it('refuses, naming the pane, when any pane has a locked size', () => {
    load(split(leaf('pane-a'), leaf('pane-b', false, true)));
    const before = tree();
    const result = bridge().__wmux_layoutGrid({ count: 4 });
    expect(result).toEqual({ error: 'Pane pane-b has a locked size; unlock its size first, or use layout agents' });
    expect(tree()).toBe(before);
  });

  it('still builds the grid when nothing is locked', () => {
    load(split(leaf('pane-a'), leaf('pane-b')));
    const result = bridge().__wmux_layoutGrid({ count: 4 });
    expect(result).not.toHaveProperty('error');
    expect(getAllPaneIds(tree()).length).toBeGreaterThan(2);
  });
});

const surfaceCount = (paneId: string) =>
  (bridge().__wmux_listPanes().find((p) => p.paneId === paneId)?.tabCount as number);

describe('new-surface placement (AC25, AC26)', () => {
  it('skips a locked first pane and opens in the first unlocked one', () => {
    load(split(leaf('pane-a', true), split(leaf('pane-b'), leaf('pane-c'))));
    const result = bridge().__wmux_createSurface();
    expect(result?.paneId).toBe('pane-b');
    expect(surfaceCount('pane-a')).toBe(1);
    expect(surfaceCount('pane-b')).toBe(2);
    expect(surfaceCount('pane-c')).toBe(1);
  });

  it('opens in the first pane when nothing is locked, as before', () => {
    load(split(leaf('pane-a'), leaf('pane-b')));
    expect(bridge().__wmux_createSurface()?.paneId).toBe('pane-a');
  });

  it('answers an error and creates nothing when every pane is locked', () => {
    load(split(leaf('pane-a', true), leaf('pane-b', true)));
    const before = tree();
    const result = bridge().__wmux_createSurface();
    expect(result).toEqual({ error: `No unlocked panes in workspace ${WS}` });
    expect(tree()).toBe(before);
  });

  it('still opens in a locked pane that is named explicitly', () => {
    load(split(leaf('pane-a', true), leaf('pane-b')));
    const result = bridge().__wmux_createSurface({ paneId: 'pane-a' });
    expect(result?.paneId).toBe('pane-a');
    expect(surfaceCount('pane-a')).toBe(2);
  });
});

describe('layout agents and split with a size-locked pane (#481)', () => {
  it('layout agents refuses a size-locked anchor', () => {
    load(leaf('pane-a', false, true));
    const before = tree();
    const result = bridge().__wmux_layoutAgents({ count: 2, anchorPaneId: 'pane-a' });
    expect(result).toEqual({ error: 'Pane pane-a has a locked size; unlock its size first' });
    expect(tree()).toBe(before);
  });

  it('split skips a size-locked first pane', () => {
    load(split(leaf('pane-a', false, true), leaf('pane-b')));
    const result = bridge().__wmux_splitPane();
    expect(result).toHaveProperty('paneId');
    const ids = getAllPaneIds(tree());
    expect(ids).toHaveLength(3);
    expect(ids.slice(0, 2)).toEqual(['pane-a', 'pane-b']);
  });

  it('split answers an error when every pane has a locked size', () => {
    load(leaf('pane-a', false, true));
    const before = tree();
    expect(bridge().__wmux_splitPane()?.error).toMatch(/has a locked size/);
    expect(tree()).toBe(before);
  });

  it('agents may still land in a size-locked pane', () => {
    load(split(leaf('pane-a', false, true), leaf('pane-b')));
    expect(bridge().__wmux_createSurface()?.paneId).toBe('pane-a');
  });
});

describe('layout agents with a locked anchor (AC19)', () => {
  it('succeeds and keeps the anchor locked', () => {
    load(leaf('pane-a', true));
    const result = bridge().__wmux_layoutAgents({ count: 2, anchorPaneId: 'pane-a' });
    expect(result).not.toBeNull();
    expect(result).not.toHaveProperty('error');
    const paneIds = getAllPaneIds(tree());
    expect(paneIds.length).toBeGreaterThan(1);
    const locked = bridge().__wmux_listPanes().filter((p) => p.locked === true);
    expect(locked.map((p) => p.paneId)).toEqual(['pane-a']);
  });
});
