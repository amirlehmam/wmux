/**
 * #484: main answers `list-workspaces`, `list-panes`, `list-surfaces`,
 * `current-workspace` and the caller lookup from a copy of each window's
 * layout, so they no longer queue behind a renderer parsing 20+ streaming
 * panes. What is pinned here:
 *   - the copy answers exactly what the renderer bridge answers (one shared
 *     implementation, run on the live store and on the projection);
 *   - the window publishes synchronously and only when the projection changes;
 *   - main drops a window's copy on reload, crash, close or a bad message, and
 *     then asks the renderer as before;
 *   - the bridge uses the copy when there is one, and the renderer otherwise.
 */
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SplitNode } from '../../src/shared/types';

const windows: any[] = [];
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => windows, getFocusedWindow: () => windows[0] ?? null },
}));

const topology = await import('../../src/shared/topology');
const { createTopologyPublisher } = await import('../../src/renderer/topology-publisher');
const mirror = await import('../../src/main/topology-mirror');
const { handleBridgeV2, targetForCaller } = await import('../../src/main/v2-bridge');

const leaf = (paneId: string, surfaces: any[], extra: object = {}): SplitNode =>
  ({ type: 'leaf', paneId, surfaces, activeSurfaceIndex: 0, ...extra }) as any;

/** A store-shaped layout, with the heavy SurfaceRef fields the projection must leave out. */
function store() {
  return {
    activeWorkspaceId: 'ws-a',
    workspaces: [
      {
        id: 'ws-a', title: 'Alpha', cwd: 'C:\\a', shell: 'pwsh', gitBranch: 'main',
        splitTree: {
          type: 'branch', direction: 'horizontal', ratio: 0.5,
          children: [
            leaf('pane-1', [
              { id: 'surf-1', type: 'terminal', currentCwd: 'C:\\a\\x' },
              { id: 'surf-2', type: 'markdown', markdownContent: '# big document' },
            ], { activeSurfaceIndex: 1, locked: true }),
            leaf('pane-2', [{ id: 'surf-3', type: 'browser', url: 'https://example.com' }], { sizeLocked: true }),
          ],
        } as SplitNode,
      },
      {
        id: 'ws-b', title: 'Beta', shell: 'cmd',
        splitTree: leaf('pane-3', [{ id: 'surf-4', type: 'terminal' }]),
      },
    ],
  };
}

describe('shared topology queries', () => {
  const live = store();
  const snap = topology.projectTopology(live.workspaces as any, live.activeWorkspaceId);

  it('answer the same on the projection as on the live store', () => {
    expect(topology.listWorkspaces(snap)).toEqual(topology.listWorkspaces(live as any));
    for (const ws of [undefined, 'ws-a', 'ws-b', 'ws-missing']) {
      expect(topology.listPanes(snap, ws)).toEqual(topology.listPanes(live as any, ws));
      expect(topology.listSurfaces(snap, ws)).toEqual(topology.listSurfaces(live as any, ws));
      expect(topology.listSurfaces(snap, ws, 'pane-2')).toEqual(topology.listSurfaces(live as any, ws, 'pane-2'));
      expect(topology.currentWorkspace(snap, ws, 'surf-1')).toEqual(topology.currentWorkspace(live as any, ws, 'surf-1'));
    }
    for (const id of ['surf-1', 'surf-3', 'surf-4', 'surf-none', '']) {
      expect(topology.locateSurface(snap, id)).toEqual(topology.locateSurface(live as any, id));
    }
  });

  it('keep the answers the bridges gave before', () => {
    expect(topology.listWorkspaces(snap)).toEqual([
      { id: 'ws-a', title: 'Alpha', isActive: true, cwd: 'C:\\a', shell: 'pwsh' },
      { id: 'ws-b', title: 'Beta', isActive: false, cwd: undefined, shell: 'cmd' },
    ]);
    expect(topology.listPanes(snap)).toEqual([
      {
        paneId: 'pane-1', tabCount: 2, activeSurfaceIndex: 1, locked: true, agentsLocked: true,
        surfaces: [{ id: 'surf-1', type: 'terminal' }, { id: 'surf-2', type: 'markdown' }],
      },
      { paneId: 'pane-2', tabCount: 1, activeSurfaceIndex: 0, sizeLocked: true, surfaces: [{ id: 'surf-3', type: 'browser' }] },
    ]);
    expect(topology.listSurfaces(snap, 'ws-a', 'pane-1')).toEqual([
      { id: 'surf-1', type: 'terminal', paneId: 'pane-1', isActive: false },
      { id: 'surf-2', type: 'markdown', paneId: 'pane-1', isActive: true },
    ]);
    expect(topology.locateSurface(snap, 'surf-4')).toEqual({ workspaceId: 'ws-b', paneId: 'pane-3' });
    // No fallback to the active workspace: "I don't know" stays null.
    expect(topology.currentWorkspace(snap, undefined, 'surf-1')).toBeNull();
  });

  it('project only ids, titles, folders and the tree shape', () => {
    const json = JSON.stringify(snap);
    expect(json).not.toContain('big document');
    expect(json).not.toContain('example.com');
    expect(json).not.toContain('gitBranch');
    expect(json).not.toContain('currentCwd');
  });

  it('parse back what was projected, and refuse anything else', () => {
    expect(topology.parseTopologySnapshot(JSON.stringify(snap))).toEqual(snap);
    for (const bad of [
      42, 'not json', 'null', '{}',
      JSON.stringify({ activeWorkspaceId: 7, workspaces: [] }),
      JSON.stringify({ activeWorkspaceId: null, workspaces: [{ id: 'ws', title: 't', splitTree: { type: 'leaf' } }] }),
      JSON.stringify({ activeWorkspaceId: null, workspaces: [{ id: 'ws', title: 't', cwd: 3, splitTree: leaf('p', []) }] }),
      JSON.stringify({ activeWorkspaceId: null, workspaces: [{ id: 'ws', title: 't', splitTree: { type: 'branch', children: [leaf('p', [])] } }] }),
    ]) {
      expect(topology.parseTopologySnapshot(bad), String(bad)).toBeNull();
    }
  });
});

describe('createTopologyPublisher', () => {
  it('sends at once, and again only when the projection changes', () => {
    const send = vi.fn();
    const publish = createTopologyPublisher(send);
    const s = store();
    publish(s as any);
    expect(send).toHaveBeenCalledTimes(1);
    expect(topology.parseTopologySnapshot(send.mock.calls[0][0])).not.toBeNull();

    // Same references: nothing to look at.
    publish(s as any);
    // New array, same projection (a browser navigated, a prompt reported its folder).
    const navigated = { ...s, workspaces: s.workspaces.map((w) => ({ ...w, gitBranch: 'other' })) };
    publish(navigated as any);
    expect(send).toHaveBeenCalledTimes(1);

    publish({ ...navigated, activeWorkspaceId: 'ws-b' } as any);
    expect(send).toHaveBeenCalledTimes(2);
    publish({ ...navigated, activeWorkspaceId: 'ws-b', workspaces: [navigated.workspaces[1]] } as any);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('is synchronous, so a snapshot leaves before the reply of the call that changed the layout', () => {
    const src = require('node:fs').readFileSync(
      require('node:path').join(__dirname, '../../src/renderer/topology-publisher.ts'), 'utf8',
    ) as string;
    const body = src.slice(src.indexOf('export function createTopologyPublisher'), src.indexOf('let started'));
    expect(body).not.toMatch(/setTimeout|queueMicrotask|requestAnimationFrame|Promise|await/);
  });
});

class FakeContents extends EventEmitter {
  constructor(public id: number) { super(); }
}

const valid = (title = 'Alpha') => JSON.stringify(
  topology.projectTopology([{ id: 'ws-a', title, shell: 'pwsh', splitTree: leaf('pane-1', [{ id: 'surf-1', type: 'terminal' }]) }], 'ws-a'),
);

describe('topology mirror', () => {
  beforeEach(() => mirror.resetTopologyMirrors());

  it('keeps the last valid snapshot of each window', () => {
    const wc = new FakeContents(1);
    expect(mirror.recordTopology(wc as any, valid('one'))).toBe(true);
    expect(mirror.recordTopology(wc as any, valid('two'))).toBe(true);
    expect(mirror.topologyFor(1)?.workspaces[0].title).toBe('two');
    expect(mirror.topologyFor(2)).toBeNull();
  });

  it('forgets a window on a bad or oversized message', () => {
    const wc = new FakeContents(1);
    mirror.recordTopology(wc as any, valid());
    expect(mirror.recordTopology(wc as any, '{"workspaces":"no"}')).toBe(false);
    expect(mirror.topologyFor(1)).toBeNull();
    mirror.recordTopology(wc as any, valid());
    expect(mirror.recordTopology(wc as any, ' '.repeat(mirror.MAX_TOPOLOGY_JSON + 1))).toBe(false);
    expect(mirror.topologyFor(1)).toBeNull();
  });

  it('forgets a window that reloads, crashes or closes, but not on an in-page navigation', () => {
    const wc = new FakeContents(1);
    mirror.recordTopology(wc as any, valid());
    wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    wc.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
    expect(mirror.topologyFor(1)).not.toBeNull();
    wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    expect(mirror.topologyFor(1)).toBeNull();

    mirror.recordTopology(wc as any, valid());
    wc.emit('render-process-gone');
    expect(mirror.topologyFor(1)).toBeNull();

    mirror.recordTopology(wc as any, valid());
    wc.emit('destroyed');
    expect(mirror.topologyFor(1)).toBeNull();
    // Listeners are attached once per window, however often it publishes.
    expect(wc.listenerCount('did-start-navigation')).toBe(1);
  });
});

describe('bridge calls answered from the mirror', () => {
  beforeEach(() => {
    mirror.resetTopologyMirrors();
    windows.length = 0;
  });

  function fakeWindow(id: number) {
    const executeJavaScript = vi.fn(async (js: string) => (js.includes('locateSurface') ? null : ['from-renderer']));
    const win = { id, isDestroyed: () => false, webContents: Object.assign(new FakeContents(id), { executeJavaScript }) };
    windows.push(win);
    return win;
  }

  it('lists panes without asking the renderer once the window has published', async () => {
    const win = fakeWindow(1);
    mirror.recordTopology(win.webContents as any, valid());
    const respond = vi.fn();
    handleBridgeV2('pane.list', { caller: 'surf-1' }, respond, vi.fn());
    await vi.waitFor(() => expect(respond).toHaveBeenCalled());
    expect(respond.mock.calls[0][0]).toEqual({
      panes: [{ paneId: 'pane-1', tabCount: 1, activeSurfaceIndex: 0, surfaces: [{ id: 'surf-1', type: 'terminal' }] }],
    });
    expect(win.webContents.executeJavaScript).not.toHaveBeenCalled();
  });

  it('asks the renderer as before when the window has not published', async () => {
    const win = fakeWindow(1);
    const respond = vi.fn();
    handleBridgeV2('workspace.list', {}, respond, vi.fn());
    await vi.waitFor(() => expect(respond).toHaveBeenCalledWith({ workspaces: ['from-renderer'] }));
    expect(win.webContents.executeJavaScript).toHaveBeenCalledWith('window.__wmux_listWorkspaces?.()');
  });

  it('still sends a method without a mirror form to the renderer', async () => {
    const win = fakeWindow(1);
    mirror.recordTopology(win.webContents as any, valid());
    const respond = vi.fn();
    handleBridgeV2('system.tree', { workspaceId: 'ws-a' }, respond, vi.fn());
    await vi.waitFor(() => expect(respond).toHaveBeenCalled());
    expect(win.webContents.executeJavaScript).toHaveBeenCalledWith('window.__wmux_getTree?.("ws-a")');
  });

  it('locates the caller across windows from the mirror', async () => {
    const a = fakeWindow(1);
    const b = fakeWindow(2);
    mirror.recordTopology(a.webContents as any, JSON.stringify(topology.projectTopology([], null)));
    mirror.recordTopology(b.webContents as any, valid());
    const target = await targetForCaller('surf-1');
    expect(target?.win).toBe(b);
    expect(target?.workspaceId).toBe('ws-a');
    expect(a.webContents.executeJavaScript).not.toHaveBeenCalled();
    expect(b.webContents.executeJavaScript).not.toHaveBeenCalled();
  });
});
