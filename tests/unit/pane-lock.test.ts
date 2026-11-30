import { describe, it, expect, beforeEach } from 'vitest';
import { useStore } from '../../src/renderer/store';
import {
  isPaneLocked,
  isPaneSizeLocked,
  resizablePaneIds,
  setLeafLocked,
  setLeafSizeLocked,
  sizeLockedPaneIds,
  unlockedPaneIds,
} from '../../src/renderer/store/pane-lock';
import {
  buildAgentLayout,
  createLeaf,
  dropCodeContent,
  dropEphemeralSurfaces,
  findLeaf,
  freezeSurfaceCwds,
  getAllPaneIds,
  instantiateLayout,
  hasSizeLockedLeaf,
  removeLeaf,
  replaceSoleTerminalSurface,
  splitNode,
  updateRatio,
} from '../../src/renderer/store/split-utils';
import type { PaneId, SplitNode, SurfaceId, WorkspaceId } from '../../src/shared/types';

type Leaf = Extract<SplitNode, { type: 'leaf' }>;

const A = 'pane-a' as PaneId;
const B = 'pane-b' as PaneId;
const C = 'pane-c' as PaneId;

function leafOf(tree: SplitNode, paneId: PaneId): Leaf {
  const leaf = findLeaf(tree, paneId);
  if (!leaf) throw new Error(`no leaf ${paneId}`);
  return leaf;
}

/** A | (B / C), with B and C addressable by id. */
function threePanes(): SplitNode {
  return {
    type: 'branch',
    direction: 'horizontal',
    ratio: 0.5,
    children: [
      createLeaf(A),
      { type: 'branch', direction: 'vertical', ratio: 0.5, children: [createLeaf(B), createLeaf(C)] },
    ],
  };
}

describe('pane-lock helpers', () => {
  it('isPaneLocked is true only for a leaf carrying locked: true', () => {
    const tree = setLeafLocked(threePanes(), B, true);
    expect(isPaneLocked(tree, B)).toBe(true);
    expect(isPaneLocked(tree, A)).toBe(false);
    expect(isPaneLocked(tree, 'pane-missing' as PaneId)).toBe(false);
  });

  it('a leaf with locked: false is not locked', () => {
    const leaf = { ...createLeaf(A), locked: false };
    expect(isPaneLocked(leaf, A)).toBe(false);
    expect(unlockedPaneIds(leaf)).toEqual([A]);
  });

  it('unlockedPaneIds lists unlocked panes in reading order', () => {
    const tree = setLeafLocked(threePanes(), B, true);
    expect(unlockedPaneIds(tree)).toEqual([A, C]);
    expect(unlockedPaneIds(setLeafLocked(setLeafLocked(tree, A, true), C, true))).toEqual([]);
    expect(unlockedPaneIds(threePanes())).toEqual(getAllPaneIds(threePanes()));
  });
});

describe('setLeafLocked', () => {
  it('locks one leaf and leaves its siblings alone', () => {
    const tree = threePanes();
    const locked = setLeafLocked(tree, B, true);
    expect(leafOf(locked, B).locked).toBe(true);
    expect(leafOf(locked, A)).toBe(leafOf(tree, A));
    expect(leafOf(locked, C)).toBe(leafOf(tree, C));
    expect(tree).not.toBe(locked);
    expect(leafOf(tree, B).locked).toBeUndefined();
  });

  it('unlocking removes the key instead of writing false', () => {
    const unlocked = setLeafLocked(setLeafLocked(threePanes(), B, true), B, false);
    expect('locked' in leafOf(unlocked, B)).toBe(false);
    expect(JSON.stringify(unlocked)).not.toContain('locked');
  });

  it('unlocking normalizes a stray locked: false', () => {
    const tree: SplitNode = { ...createLeaf(A), locked: false };
    expect('locked' in (setLeafLocked(tree, A, false) as Leaf)).toBe(false);
  });

  it('returns the same tree when nothing changes', () => {
    const tree = threePanes();
    expect(setLeafLocked(tree, B, false)).toBe(tree);
    expect(setLeafLocked(tree, 'pane-missing' as PaneId, true)).toBe(tree);
    const locked = setLeafLocked(tree, B, true);
    expect(setLeafLocked(locked, B, true)).toBe(locked);
  });
});

describe('the lock survives tree operations', () => {
  it('splitNode on the locked pane keeps it locked and makes the new pane unlocked', () => {
    const tree = setLeafLocked(createLeaf(A), A, true);
    const split = splitNode(tree, A, B, 'terminal', 'horizontal');
    expect(isPaneLocked(split, A)).toBe(true);
    expect(isPaneLocked(split, B)).toBe(false);
    expect('locked' in leafOf(split, B)).toBe(false);
  });

  it('splitNode on a sibling keeps the locked pane locked', () => {
    const tree = setLeafLocked(threePanes(), A, true);
    const split = splitNode(tree, C, 'pane-d' as PaneId, 'terminal', 'vertical');
    expect(isPaneLocked(split, A)).toBe(true);
    expect(isPaneLocked(split, 'pane-d' as PaneId)).toBe(false);
  });

  it('removeLeaf of a sibling keeps the locked pane locked, including through a collapse', () => {
    const tree = setLeafLocked(threePanes(), B, true);
    const withoutC = removeLeaf(tree, C)!;
    expect(isPaneLocked(withoutC, B)).toBe(true);
    const onlyB = removeLeaf(withoutC, A)!;
    expect(onlyB.type).toBe('leaf');
    expect(isPaneLocked(onlyB, B)).toBe(true);
  });

  it('replaceSoleTerminalSurface keeps the lock', () => {
    const tree = setLeafLocked(createLeaf(A), A, true);
    const next = { id: 'surf-new' as SurfaceId, type: 'terminal' as const };
    const { tree: replaced, replacedSurfaceId } = replaceSoleTerminalSurface(tree, A, next);
    expect(replacedSurfaceId).not.toBeNull();
    expect(isPaneLocked(replaced, A)).toBe(true);
  });

  it('buildAgentLayout keeps the anchor locked and makes the new cells unlocked', () => {
    const tree = setLeafLocked(createLeaf(A), A, true);
    const result = buildAgentLayout(tree, A, 3, { width: 1600, height: 900 })!;
    expect(isPaneLocked(result.tree, A)).toBe(true);
    expect(result.newPaneIds).toHaveLength(3);
    for (const id of result.newPaneIds) expect(isPaneLocked(result.tree, id)).toBe(false);
    expect(unlockedPaneIds(result.tree)).toEqual(result.newPaneIds);
  });
});

describe('the lock in the store', () => {
  let workspaceId: WorkspaceId;
  let paneId: PaneId;

  beforeEach(() => {
    for (const w of [...useStore.getState().workspaces]) useStore.getState().closeWorkspace(w.id);
    (useStore.getState() as any).setSavedLayouts?.([]);
    workspaceId = useStore.getState().createWorkspace({ title: 'ws', splitTree: createLeaf() });
    useStore.getState().selectWorkspace(workspaceId);
    paneId = (useStore.getState().workspaces[0].splitTree as Leaf).paneId;
  });

  const tree = () => useStore.getState().workspaces.find((w) => w.id === workspaceId)!.splitTree;

  it('setPaneLocked locks and unlocks, dropping the key on unlock', () => {
    useStore.getState().setPaneLocked(workspaceId, paneId, true);
    expect(isPaneLocked(tree(), paneId)).toBe(true);

    useStore.getState().setPaneLocked(workspaceId, paneId, false);
    expect(isPaneLocked(tree(), paneId)).toBe(false);
    expect('locked' in leafOf(tree(), paneId)).toBe(false);
    expect(JSON.stringify(tree())).not.toContain('locked');
  });

  it('setPaneLocked is a no-op for an unchanged lock, an unknown pane or an unknown workspace', () => {
    const before = tree();
    useStore.getState().setPaneLocked(workspaceId, paneId, false);
    useStore.getState().setPaneLocked(workspaceId, 'pane-missing' as PaneId, true);
    useStore.getState().setPaneLocked('ws-missing' as WorkspaceId, paneId, true);
    expect(tree()).toBe(before);
  });

  it('adding and closing a tab in a locked pane keeps it locked', () => {
    useStore.getState().setPaneLocked(workspaceId, paneId, true);
    const added = useStore.getState().addSurface(workspaceId, paneId, 'terminal')!;
    expect(isPaneLocked(tree(), paneId)).toBe(true);

    useStore.getState().closeSurface(workspaceId, paneId, added);
    expect(isPaneLocked(tree(), paneId)).toBe(true);
    expect(leafOf(tree(), paneId).surfaces).toHaveLength(1);
  });

  it('a never-locked workspace serializes without a locked key', () => {
    useStore.getState().addSurface(workspaceId, paneId, 'terminal');
    expect(JSON.stringify(tree())).not.toContain('locked');
  });

  it('a locked pane survives the persistence passes, a JSON round trip and replaceAllWorkspaces', () => {
    useStore.getState().setPaneLocked(workspaceId, paneId, true);
    useStore.getState().addSurface(workspaceId, paneId, 'markdown', { ephemeral: true });

    const saved = JSON.parse(JSON.stringify(dropCodeContent(dropEphemeralSurfaces(freezeSurfaceCwds(tree())))));
    expect(leafOf(saved, paneId).locked).toBe(true);

    useStore.getState().replaceAllWorkspaces([{ title: 'restored', splitTree: saved }]);
    const restored = useStore.getState().workspaces[0].splitTree;
    expect(isPaneLocked(restored, paneId)).toBe(true);
  });

  it('only the locked pane of a restored tree is locked', () => {
    const mixed = setLeafLocked(threePanes(), B, true);
    const saved = JSON.parse(JSON.stringify(dropCodeContent(dropEphemeralSurfaces(freezeSurfaceCwds(mixed)))));
    useStore.getState().replaceAllWorkspaces([{ title: 'restored', splitTree: saved }]);
    const restored = useStore.getState().workspaces[0].splitTree;
    expect(unlockedPaneIds(restored)).toEqual([A, C]);
    expect(isPaneLocked(restored, B)).toBe(true);
  });

  it('a saved layout keeps the lock, and a workspace made from it starts with the matching pane locked', () => {
    useStore.getState().replaceAllWorkspaces([{ title: 'src', splitTree: setLeafLocked(threePanes(), B, true) }]);
    const sourceId = useStore.getState().workspaces[0].id;
    useStore.getState().selectWorkspace(sourceId);

    const layoutId = useStore.getState().saveCurrentLayoutAsPreset('with-lock')!;
    const layout = (useStore.getState() as any).savedLayouts.find((l: any) => l.id === layoutId);
    expect(isPaneLocked(layout.splitTree, B)).toBe(true);

    const newId = useStore.getState().createWorkspaceFromLayout(layoutId)!;
    const created = useStore.getState().workspaces.find((w) => w.id === newId)!.splitTree;
    const ids = getAllPaneIds(created);
    expect(ids).toHaveLength(3);
    expect(ids).not.toContain(B);
    const lockedIds = ids.filter((id) => isPaneLocked(created, id));
    expect(lockedIds).toHaveLength(1);
    expect(ids.indexOf(lockedIds[0])).toBe(1);
  });
});

describe('instantiateLayout', () => {
  it('carries the lock to the re-minted pane', () => {
    const template = setLeafLocked(threePanes(), B, true);
    const instance = instantiateLayout(template);
    const ids = getAllPaneIds(instance);
    expect(ids.map((id) => isPaneLocked(instance, id))).toEqual([false, true, false]);
  });

  it('writes no locked key for unlocked panes', () => {
    expect(JSON.stringify(instantiateLayout(threePanes()))).not.toContain('locked');
  });
});

// #481: the size lock is a second, independent flag.
describe('the size lock', () => {
  it('is independent of the agents lock in both directions', () => {
    const sized = setLeafSizeLocked(threePanes(), B, true);
    expect(isPaneSizeLocked(sized, B)).toBe(true);
    expect(isPaneLocked(sized, B)).toBe(false);
    expect(unlockedPaneIds(sized)).toEqual([A, B, C]);

    const both = setLeafLocked(sized, B, true);
    const agentsOnly = setLeafSizeLocked(both, B, false);
    expect(isPaneLocked(agentsOnly, B)).toBe(true);
    expect(isPaneSizeLocked(agentsOnly, B)).toBe(false);
    expect('sizeLocked' in leafOf(agentsOnly, B)).toBe(false);
  });

  it('lists size-locked and resizable panes in reading order', () => {
    const tree = setLeafSizeLocked(setLeafLocked(threePanes(), A, true), C, true);
    expect(sizeLockedPaneIds(tree)).toEqual([C]);
    expect(resizablePaneIds(tree)).toEqual([A, B]);
  });

  it('splitNode refuses to split a size-locked pane and still splits its sibling', () => {
    const tree = setLeafSizeLocked(threePanes(), B, true);
    expect(splitNode(tree, B, 'pane-d' as PaneId, 'terminal', 'vertical')).toBe(tree);
    const split = splitNode(tree, C, 'pane-d' as PaneId, 'terminal', 'vertical');
    expect(getAllPaneIds(split)).toEqual([A, B, C, 'pane-d']);
    expect(isPaneSizeLocked(split, B)).toBe(true);
  });

  it('splitNode still splits a pane locked only against agents', () => {
    const tree = setLeafLocked(createLeaf(A), A, true);
    expect(getAllPaneIds(splitNode(tree, A, B, 'terminal', 'horizontal'))).toEqual([A, B]);
  });

  it('updateRatio leaves every divider over a size-locked pane where it is', () => {
    const tree = setLeafSizeLocked(threePanes(), B, true);
    expect(hasSizeLockedLeaf(tree)).toBe(true);
    // The root divider (A | B/C) and the B/C divider both resize B.
    expect(updateRatio(tree, A, B, 0.7)).toBe(tree);
    expect(updateRatio(tree, B, C, 0.7)).toBe(tree);
  });

  it('updateRatio still moves a divider that does not resize the size-locked pane', () => {
    const tree = setLeafSizeLocked(threePanes(), A, true);
    const moved = updateRatio(tree, B, C, 0.7);
    type Branch = Extract<SplitNode, { type: 'branch' }>;
    expect(moved).not.toBe(tree);
    expect((moved as Branch).ratio).toBe(0.5);
    expect(((moved as Branch).children[1] as Branch).ratio).toBe(0.7);
  });

  it('survives a JSON round trip and a saved layout', () => {
    const tree = setLeafSizeLocked(threePanes(), B, true);
    const saved = JSON.parse(JSON.stringify(dropCodeContent(dropEphemeralSurfaces(freezeSurfaceCwds(tree)))));
    expect(isPaneSizeLocked(saved, B)).toBe(true);
    const instance = instantiateLayout(saved);
    expect(getAllPaneIds(instance).map((id) => isPaneSizeLocked(instance, id))).toEqual([false, true, false]);
  });

  it('setPaneSizeLocked toggles it in the store without touching the agents lock', () => {
    for (const w of [...useStore.getState().workspaces]) useStore.getState().closeWorkspace(w.id);
    const workspaceId = useStore.getState().createWorkspace({ title: 'ws', splitTree: createLeaf() });
    const tree = () => useStore.getState().workspaces.find((w) => w.id === workspaceId)!.splitTree;
    const paneId = (tree() as Leaf).paneId;

    useStore.getState().setPaneLocked(workspaceId, paneId, true);
    useStore.getState().setPaneSizeLocked(workspaceId, paneId, true);
    expect(isPaneSizeLocked(tree(), paneId)).toBe(true);
    expect(isPaneLocked(tree(), paneId)).toBe(true);

    useStore.getState().setPaneSizeLocked(workspaceId, paneId, false);
    expect(isPaneSizeLocked(tree(), paneId)).toBe(false);
    expect(isPaneLocked(tree(), paneId)).toBe(true);
    expect(JSON.stringify(tree())).not.toContain('sizeLocked');
  });
});
