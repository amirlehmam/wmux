import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { create } from 'zustand';
import { canSleepWorkspace, createWorkspaceSlice, type WorkspaceSlice } from '../../src/renderer/store/workspace-slice';
import { resolveStatusText, stateDotClassFor, statusClassFor, type StatusTextInputs } from '../../src/renderer/components/Sidebar/workspace-status';
import type { PaneId, SplitNode, SurfaceId, SurfaceRef } from '../../src/shared/types';

// #504: sixty workspaces meant sixty sets of shells, all started at launch. A
// workspace can sleep: it keeps its row and layout, and runs nothing.

const leaf = (id: string, extra: Partial<SurfaceRef> = {}): SplitNode => ({
  type: 'leaf',
  paneId: `pane-${id}` as PaneId,
  surfaces: [{ id: `surf-${id}` as SurfaceId, type: 'terminal', ...extra }],
  activeSurfaceIndex: 0,
});
const surface = (tree: SplitNode): SurfaceRef => {
  if (tree.type !== 'leaf') throw new Error('expected a leaf');
  return tree.surfaces[0];
};

type Store = WorkspaceSlice & { workspacePrefs?: { restoreAsleep?: boolean } };
const makeStore = (workspacePrefs?: Store['workspacePrefs']) =>
  create<Store>()((...args) => ({ ...createWorkspaceSlice(...(args as Parameters<typeof createWorkspaceSlice>)), workspacePrefs }));

describe('workspace sleep (#504)', () => {
  let kill: ReturnType<typeof vi.fn>;
  let sleep: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    kill = vi.fn();
    sleep = vi.fn(async (tree: SplitNode) => tree);
    (globalThis as any).window = { wmux: { pty: { kill, sleep } } };
  });
  afterEach(() => { delete (globalThis as any).window; });

  const three = (prefs?: Store['workspacePrefs']) => {
    const store = makeStore(prefs);
    store.getState().replaceAllWorkspaces(['a', 'b', 'c'].map((id) => ({ title: id, splitTree: leaf(id) })), 1);
    return store;
  };
  const asleep = (store: ReturnType<typeof makeStore>) => store.getState().workspaces.map((w) => !!w.asleep);

  it('starts every workspace by default, and only the active one when asked', () => {
    expect(asleep(three())).toEqual([false, false, false]);
    expect(asleep(three({ restoreAsleep: true }))).toEqual([true, false, true]);
  });

  it('restores a sleeping workspace asleep, but never the active one', () => {
    const store = makeStore();
    store.getState().replaceAllWorkspaces([
      { title: 'a', splitTree: leaf('a'), asleep: true },
      { title: 'b', splitTree: leaf('b'), asleep: true },
    ], 0);
    expect(asleep(store)).toEqual([false, true]);
  });

  it('does not put a running workspace to sleep when a session holding it is loaded', () => {
    const store = three({ restoreAsleep: true });
    store.getState().replaceAllWorkspaces([
      { title: 'x', splitTree: leaf('x') },
      { title: 'b', splitTree: leaf('b') },
      { title: 'c', splitTree: leaf('c') },
    ], 0);
    expect(asleep(store)).toEqual([false, false, true]);
  });

  it('selecting wakes it, and only it', () => {
    const store = three({ restoreAsleep: true });
    store.getState().selectWorkspace(store.getState().workspaces[0].id);
    expect(asleep(store)).toEqual([false, false, true]);
  });

  it('keeps the conversation main reports and the folder the shell was in', async () => {
    const store = makeStore();
    store.getState().replaceAllWorkspaces([
      { title: 'a', splitTree: leaf('a') },
      { title: 'b', splitTree: leaf('b', { cwd: 'C:\\start', currentCwd: 'C:\\repo' }) },
    ], 0);
    const id = store.getState().workspaces[1].id;
    store.getState().updateWorkspaceMetadata(id, { shellState: 'running', ports: [3000] });
    sleep.mockImplementation(async (tree: any) => ({ ...tree, surfaces: [{ ...tree.surfaces[0], claudeSessionId: 'abc' }] }));

    expect(await store.getState().sleepWorkspace(id)).toBe(true);

    const ws = store.getState().workspaces[1];
    expect(ws).toMatchObject({ asleep: true, shellState: undefined, ports: undefined });
    expect(surface(ws.splitTree)).toMatchObject({ claudeSessionId: 'abc', cwd: 'C:\\repo' });
    // Not a close: that path would also drop the saved output.
    expect(kill).not.toHaveBeenCalled();
  });

  it('stays awake when main could not stop its shells', async () => {
    const store = three();
    sleep.mockRejectedValue(new Error('no'));
    expect(await store.getState().sleepWorkspace(store.getState().workspaces[0].id)).toBe(false);
    expect(asleep(store)).toEqual([false, false, false]);
  });

  it('hands the selection to an awake workspace, and refuses the last awake one', async () => {
    const store = three();
    const [a, b, c] = store.getState().workspaces.map((w) => w.id);
    await store.getState().sleepWorkspace(c);
    await store.getState().sleepWorkspace(b);
    expect(store.getState().activeWorkspaceId).toBe(a);
    expect(asleep(store)).toEqual([false, true, true]);
    expect(canSleepWorkspace(store.getState().workspaces, a, a)).toBe(false);
    expect(await store.getState().sleepWorkspace(a)).toBe(false);
  });

  it('wakes the neighbour that closing the active workspace selects', () => {
    const store = three({ restoreAsleep: true });
    store.getState().closeWorkspace(store.getState().workspaces[1].id);
    expect(asleep(store)).toEqual([true, false]);
  });

  it('reads asleep in all three status chains, over any leftover signal', () => {
    const s: StatusTextInputs = {
      asleep: true, statusOverride: 'running', runningAgentCount: 1, sessionCount: 1,
      workingSessions: 1, blockedSessions: 1, currentToolLabel: 'x', shellState: 'running',
    };
    expect(resolveStatusText(s, ((k: string, f?: string) => f ?? k) as never)).toBe('Asleep');
    expect(statusClassFor(s)).toBe('workspace-row__status--idle');
    expect(stateDotClassFor(s, true)).toBe('');
  });
});
