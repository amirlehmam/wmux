import type { PaneId, SplitNode } from '../../shared/types';
import { findLeaf } from './split-utils';

// Two independent locks per pane (issue #481):
//
// - `locked` keeps agents and moved tabs out. Agent spawns, `new-surface` and
//   tab drops skip or refuse the pane. It says nothing about the pane's size.
// - `sizeLocked` keeps the pane's size and place. Splitting it, a divider whose
//   move would resize it, `layout grid` and `layout agents` anchored on it all
//   refuse, with the pane named. Agents may still be spawned into it. The two
//   tree-level checks live in split-utils (`splitNode`, `updateRatio` via
//   `hasSizeLockedLeaf`), so every caller of those gets them.
//
// `locked` keeps its pre-#481 key, so a session saved before the split reads
// back as "locked against agents", which is exactly what it meant then.

type Leaf = Extract<SplitNode, { type: 'leaf' }>;
type LockKey = 'locked' | 'sizeLocked';

export function isPaneLocked(tree: SplitNode, paneId: PaneId): boolean {
  return findLeaf(tree, paneId)?.locked === true;
}

export function isPaneSizeLocked(tree: SplitNode, paneId: PaneId): boolean {
  return findLeaf(tree, paneId)?.sizeLocked === true;
}

function leaves(tree: SplitNode): Leaf[] {
  if (tree.type === 'leaf') return [tree];
  return [...leaves(tree.children[0]), ...leaves(tree.children[1])];
}

/** Pane ids in reading order, panes locked against agents left out. */
export function unlockedPaneIds(tree: SplitNode): PaneId[] {
  return leaves(tree).filter((leaf) => leaf.locked !== true).map((leaf) => leaf.paneId);
}

/** Size-locked pane ids in reading order. */
export function sizeLockedPaneIds(tree: SplitNode): PaneId[] {
  return leaves(tree).filter((leaf) => leaf.sizeLocked === true).map((leaf) => leaf.paneId);
}

/** Pane ids in reading order whose size may change, i.e. that may be split. */
export function resizablePaneIds(tree: SplitNode): PaneId[] {
  return leaves(tree).filter((leaf) => leaf.sizeLocked !== true).map((leaf) => leaf.paneId);
}

function setLeafFlag(tree: SplitNode, paneId: PaneId, key: LockKey, on: boolean): SplitNode {
  if (tree.type === 'leaf') {
    if (tree.paneId !== paneId) return tree;
    if (on) return tree[key] === true ? tree : { ...tree, [key]: true };
    if (!(key in tree)) return tree;
    const rest = { ...tree };
    delete rest[key];
    return rest;
  }
  const [left, right] = tree.children;
  const newLeft = setLeafFlag(left, paneId, key, on);
  const newRight = setLeafFlag(right, paneId, key, on);
  if (newLeft === left && newRight === right) return tree;
  return { ...tree, children: [newLeft, newRight] };
}

/**
 * Unlocking removes the key rather than writing `locked: false`, so a tree
 * that was never locked serializes exactly as it did before the feature.
 * Returns the same tree when nothing changes.
 */
export function setLeafLocked(tree: SplitNode, paneId: PaneId, locked: boolean): SplitNode {
  return setLeafFlag(tree, paneId, 'locked', locked);
}

/** As `setLeafLocked`, for the size lock. */
export function setLeafSizeLocked(tree: SplitNode, paneId: PaneId, sizeLocked: boolean): SplitNode {
  return setLeafFlag(tree, paneId, 'sizeLocked', sizeLocked);
}

/** The error every layout verb answers when a size-locked pane is in its way. */
export function sizeLockedError(paneId: PaneId): string {
  return `Pane ${paneId} has a locked size; unlock its size first`;
}
