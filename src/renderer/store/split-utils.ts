import { v4 as uuid } from 'uuid';
import { SplitNode, PaneId, SurfaceId, SurfaceType, SurfaceRef, WorkspaceId, WorkspaceLayout } from '../../shared/types';

// ─── Leaf factory ────────────────────────────────────────────────────────────

export function createLeaf(
  paneId?: PaneId,
  surfaceType: SurfaceType = 'terminal',
): SplitNode & { type: 'leaf' } {
  const resolvedPaneId: PaneId = paneId ?? (`pane-${uuid()}` as PaneId);
  const surfaceId: SurfaceId = `surf-${uuid()}` as SurfaceId;
  return {
    type: 'leaf',
    paneId: resolvedPaneId,
    surfaces: [{ id: surfaceId, type: surfaceType }],
    activeSurfaceIndex: 0,
  };
}

// ─── buildWorkspaceTree (what a new workspace starts as) ─────────────────────
/**
 * How the panes of a fresh workspace are arranged (issue #212).
 *
 * The shape was hard-coded twice, differently: the sidebar `+` built a fixed
 * three-pane T and `wmux new-workspace` built a single leaf. A user with a
 * layout in mind therefore had to rebuild it by hand after every new workspace,
 * and could not tell which entry point they were about to get.
 *
 *  - `grid`    balanced rows. This is the default and, at three panes, is
 *              byte-for-byte the T that shipped: two across the top, one below.
 *  - `columns` all side by side.
 *  - `rows`    all stacked.
 *  - `left`    one full-height pane on the left, the rest stacked to its right.
 *  - `down`    one full-width pane on top, the rest side by side below.
 *
 * `single` is deliberately NOT a layout — it is `panes = 1`, and every layout
 * collapses to one leaf there. It is accepted as a spelling in config.toml
 * (that is the word the issue used) and normalised away before it reaches here,
 * so there is exactly one representation of "one pane" in the tree code.
 *
 * The union itself lives in shared/types.ts, because main validates the config
 * file and the renderer builds the tree.
 */
export type { WorkspaceLayout };

/**
 * Upper bound on a configured pane count.
 *
 * Not a technical limit — the tree is arbitrarily deep. It is a guard on a
 * value that comes from a hand-edited TOML file or over the pipe, and is acted
 * on by SPAWNING A SHELL PER PANE: `panes = 500` is a typo, and honouring it
 * means 500 PTYs on a keypress. Eight is past any layout anyone has asked for.
 */
export const MAX_WORKSPACE_PANES = 8;

/** N panes in a row (or column), all the same size. */
function chainPanes(direction: 'horizontal' | 'vertical', count: number): SplitNode {
  if (count <= 1) return createLeaf();
  return {
    type: 'branch',
    direction,
    // 1/N for the first pane, and the rest split what remains — which is what
    // makes three panes thirds rather than a half and two quarters.
    ratio: 1 / count,
    children: [createLeaf(), chainPanes(direction, count - 1)],
  };
}

function gridPanes(count: number): SplitNode {
  if (count <= 1) return createLeaf();
  if (count === 2) return chainPanes('horizontal', 2);
  // Rows, top-heavy on an odd count. At 3 this is the shipped T exactly, which
  // is the property that lets this replace buildDefaultSplitTree outright.
  const top = Math.ceil(count / 2);
  return {
    type: 'branch',
    direction: 'vertical',
    ratio: 0.5,
    children: [chainPanes('horizontal', top), chainPanes('horizontal', count - top)],
  };
}

export function buildWorkspaceTree(panes: number, layout: WorkspaceLayout = 'grid'): SplitNode {
  // Clamped rather than rejected: this runs on the create path, where the only
  // alternative to a usable number is no workspace at all.
  const n = Math.min(Math.max(Math.round(panes) || 1, 1), MAX_WORKSPACE_PANES);
  if (n === 1) return createLeaf();
  switch (layout) {
    case 'columns': return chainPanes('horizontal', n);
    case 'rows':    return chainPanes('vertical', n);
    case 'left':
      return { type: 'branch', direction: 'horizontal', ratio: 0.5, children: [createLeaf(), chainPanes('vertical', n - 1)] };
    case 'down':
      return { type: 'branch', direction: 'vertical', ratio: 0.5, children: [createLeaf(), chainPanes('horizontal', n - 1)] };
    default:        return gridPanes(n);
  }
}

// wmux's built-in "factory" new-workspace layout: a top row split into two
// panes, plus one pane below. Kept as a name because it is what every caller
// and test already asks for; it is now one point in buildWorkspaceTree's space
// rather than a separate construction that could drift from it.
export function buildDefaultSplitTree(): SplitNode {
  return buildWorkspaceTree(3, 'grid');
}

// ─── instantiateLayout (saved default/preset layouts) ────────────────────────
// A saved layout's pane/surface ids are frozen at the moment it was captured
// from a live workspace, so applying it twice (or to two different new
// workspaces) would otherwise hand out duplicate ids — breaking the PTY id ===
// surface id re-attach invariant. Re-mint fresh ids on every use, the same way
// buildDefaultSplitTree() used to mint fresh ids on every call, while carrying
// every other surface field (type/shell/cwd/startupCommands/colorScheme/...)
// through unchanged.
//
// Two passes rather than one, because re-minting is not the whole job: a `code`
// surface carries `codeRootSurfaceId`, a reference to ANOTHER surface's id, and
// spreading that through unchanged points the restored tab at a terminal from
// the workspace the layout was captured in. That terminal is not in the new
// workspace, so CodePane reads against a surface main will not answer for and
// the tab comes back permanently blank. So: collect every old id with the new
// id it will get, THEN rewrite, so a reference can be resolved no matter which
// pane of the tree its target lives in.
export function instantiateLayout(template: SplitNode): SplitNode {
  const idMap = new Map<SurfaceId, SurfaceId>();
  collectMintedIds(template, idMap);
  return applyMintedIds(template, idMap);
}

function collectMintedIds(template: SplitNode, idMap: Map<SurfaceId, SurfaceId>): void {
  if (template.type === 'leaf') {
    for (const s of template.surfaces) idMap.set(s.id, `surf-${uuid()}` as SurfaceId);
    return;
  }
  collectMintedIds(template.children[0], idMap);
  collectMintedIds(template.children[1], idMap);
}

function applyMintedIds(template: SplitNode, idMap: Map<SurfaceId, SurfaceId>): SplitNode {
  if (template.type === 'leaf') {
    return {
      type: 'leaf',
      paneId: `pane-${uuid()}` as PaneId,
      surfaces: template.surfaces.map((s) => {
        const next: SurfaceRef = { ...s, id: idMap.get(s.id)! };
        delete next.codexSessionId;
        delete next.opencodeSessionId;
        delete next.agySessionId;
        delete next.qwenSessionId;
        delete next.ompSessionId;
        delete next.piSessionFile;
        if (next.codeRootSurfaceId) {
          const root = idMap.get(next.codeRootSurfaceId);
          // An unresolvable root means the captured tree never contained the
          // terminal this tab was rooted at. Dropping the field is the honest
          // outcome — CodePane reports `invalid_path` — where keeping a dead id
          // would look like a file that failed to load for some other reason.
          if (root) next.codeRootSurfaceId = root;
          else delete next.codeRootSurfaceId;
        }
        if (next.explorerRootSurfaceId) {
          const root = idMap.get(next.explorerRootSurfaceId);
          if (root) next.explorerRootSurfaceId = root;
          else delete next.explorerRootSurfaceId;
        }
        return next;
      }),
      activeSurfaceIndex: template.activeSurfaceIndex,
      ...(template.locked ? { locked: true } : {}),
      ...(template.sizeLocked ? { sizeLocked: true } : {}),
    };
  }
  return {
    ...template,
    children: [applyMintedIds(template.children[0], idMap), applyMintedIds(template.children[1], idMap)],
  };
}

/**
 * Keep launch arguments (such as a WSL distribution), including those inherited
 * at spawn time. Non-terminal tabs leave the workspace/default fallback alone.
 */
export function activeTerminalShell(leaf: (SplitNode & { type: 'leaf' }) | undefined): string | undefined {
  const surface = leaf?.surfaces[leaf.activeSurfaceIndex];
  return surface?.type === 'terminal' ? (surface.launchShell || surface.shell || undefined) : undefined;
}

// ─── splitNode ───────────────────────────────────────────────────────────────

export function splitNode(
  tree: SplitNode,
  targetPaneId: PaneId,
  newPaneId: PaneId,
  surfaceType: SurfaceType,
  direction: 'horizontal' | 'vertical',
  // Only the UI split actions pass this: a CLI or agent split types its
  // startup commands, which must never land in an inherited ssh or WSL shell.
  shell?: string,
): SplitNode {
  if (tree.type === 'leaf') {
    // A size-locked pane (#481) is never halved. Answering the same tree is the
    // "nothing was split" every caller already checks for.
    if (tree.paneId !== targetPaneId || tree.sizeLocked === true) return tree;
    const newLeaf = createLeaf(newPaneId, surfaceType);
    if (shell && surfaceType === 'terminal') newLeaf.surfaces[0].shell = shell;
    return {
      type: 'branch',
      direction,
      ratio: 0.5,
      children: [tree, newLeaf],
    };
  }

  // Branch — recurse into children
  const [left, right] = tree.children;
  const newLeft = splitNode(left, targetPaneId, newPaneId, surfaceType, direction, shell);
  const newRight = splitNode(right, targetPaneId, newPaneId, surfaceType, direction, shell);

  if (newLeft === left && newRight === right) return tree; // nothing changed
  return { ...tree, children: [newLeft, newRight] };
}

// ─── removeLeaf ──────────────────────────────────────────────────────────────

export function removeLeaf(tree: SplitNode, paneId: PaneId): SplitNode | null {
  if (tree.type === 'leaf') {
    return tree.paneId === paneId ? null : tree;
  }

  const [left, right] = tree.children;

  const newLeft = removeLeaf(left, paneId);
  const newRight = removeLeaf(right, paneId);

  // If left was removed, collapse to right
  if (newLeft === null) return newRight;
  // If right was removed, collapse to left
  if (newRight === null) return newLeft;
  // Neither changed
  if (newLeft === left && newRight === right) return tree;
  // Both still exist but something changed deeper
  return { ...tree, children: [newLeft, newRight] };
}

// ─── findLeaf ────────────────────────────────────────────────────────────────

export function findLeaf(
  tree: SplitNode,
  paneId: PaneId,
): (SplitNode & { type: 'leaf' }) | undefined {
  if (tree.type === 'leaf') {
    return tree.paneId === paneId ? tree : undefined;
  }
  return findLeaf(tree.children[0], paneId) ?? findLeaf(tree.children[1], paneId);
}

export function findSurfacePane(tree: SplitNode, surfaceId: SurfaceId): PaneId | null {
  if (tree.type === 'leaf') {
    return tree.surfaces.some((s) => s.id === surfaceId) ? tree.paneId : null;
  }
  return findSurfacePane(tree.children[0], surfaceId) ?? findSurfacePane(tree.children[1], surfaceId);
}

export function findSurfaceOwner(
  workspaces: { id: WorkspaceId; splitTree: SplitNode }[],
  surfaceId: SurfaceId,
): { workspaceId: WorkspaceId; paneId: PaneId } | null {
  for (const ws of workspaces) {
    const paneId = findSurfacePane(ws.splitTree, surfaceId);
    if (paneId) return { workspaceId: ws.id, paneId };
  }
  return null;
}

// ─── updateRatio ─────────────────────────────────────────────────────────────

function clampRatio(r: number): number {
  return Math.min(0.9, Math.max(0.1, r));
}

function branchContainsPaneId(node: SplitNode, paneId: PaneId): boolean {
  if (node.type === 'leaf') return node.paneId === paneId;
  return branchContainsPaneId(node.children[0], paneId) ||
    branchContainsPaneId(node.children[1], paneId);
}

/** True when any leaf under `node` is size-locked (#481). */
export function hasSizeLockedLeaf(node: SplitNode): boolean {
  if (node.type === 'leaf') return node.sizeLocked === true;
  return hasSizeLockedLeaf(node.children[0]) || hasSizeLockedLeaf(node.children[1]);
}

export function updateRatio(
  tree: SplitNode,
  leftPaneId: PaneId,
  rightPaneId: PaneId,
  newRatio: number,
): SplitNode {
  if (tree.type === 'leaf') return tree;

  const [left, right] = tree.children;

  // Check if this branch directly contains both panes (one per child subtree)
  const leftHasLeft = branchContainsPaneId(left, leftPaneId);
  const leftHasRight = branchContainsPaneId(left, rightPaneId);
  const rightHasLeft = branchContainsPaneId(right, leftPaneId);
  const rightHasRight = branchContainsPaneId(right, rightPaneId);

  if ((leftHasLeft && rightHasRight) || (leftHasRight && rightHasLeft)) {
    // This divider resizes every leaf under it, so a size-locked one (#481)
    // freezes it. SplitContainer greys the divider out for the same reason.
    if (hasSizeLockedLeaf(tree)) return tree;
    return { ...tree, ratio: clampRatio(newRatio) };
  }

  // Recurse
  const newLeft = updateRatio(left, leftPaneId, rightPaneId, newRatio);
  const newRight = updateRatio(right, leftPaneId, rightPaneId, newRatio);
  if (newLeft === left && newRight === right) return tree;
  return { ...tree, children: [newLeft, newRight] };
}

// ─── getAllPaneIds ────────────────────────────────────────────────────────────

export function getAllPaneIds(tree: SplitNode): PaneId[] {
  if (tree.type === 'leaf') return [tree.paneId];
  return [...getAllPaneIds(tree.children[0]), ...getAllPaneIds(tree.children[1])];
}

// ─── adjustPaneRatio (issue #64: keyboard pane resize) ───────────────────────
// Move the divider adjacent to `paneId` along `orientation` by `delta`. We walk
// to the DEEPEST branch of the matching orientation that contains the pane (its
// nearest enclosing divider) and nudge that branch's ratio. "Move the divider"
// semantics (always +delta = right/down) match tmux `resize-pane` and stay
// predictable regardless of which child the pane sits in.
export function adjustPaneRatio(
  tree: SplitNode,
  paneId: PaneId,
  orientation: 'horizontal' | 'vertical',
  delta: number,
): SplitNode {
  if (tree.type === 'leaf') return tree;

  const [left, right] = tree.children;
  const inLeft = branchContainsPaneId(left, paneId);
  const inRight = branchContainsPaneId(right, paneId);
  if (!inLeft && !inRight) return tree;

  // Prefer a deeper matching divider (nearest to the pane) over this one.
  const childWithPane = inLeft ? left : right;
  const adjustedChild = adjustPaneRatio(childWithPane, paneId, orientation, delta);
  if (adjustedChild !== childWithPane) {
    return inLeft
      ? { ...tree, children: [adjustedChild, right] }
      : { ...tree, children: [left, adjustedChild] };
  }

  // No deeper match — this is the nearest enclosing divider for the pane.
  if (tree.direction === orientation) {
    return { ...tree, ratio: clampRatio(tree.ratio + delta) };
  }
  return tree;
}

// ─── collectActiveTerminalSurfaceIds (issue #64: broadcast input) ────────────
// One id per pane: the pane's ACTIVE surface, if it's a terminal. PTY id ===
// surface id, so callers `pty.write(id, …)` to fan keystrokes across the visible
// terminal of every pane (background keep-alive tabs are intentionally skipped —
// broadcasting to shells the user can't see would be surprising).
export function collectActiveTerminalSurfaceIds(tree: SplitNode): SurfaceId[] {
  if (tree.type === 'leaf') {
    const active = tree.surfaces[tree.activeSurfaceIndex];
    return active && active.type === 'terminal' ? [active.id] : [];
  }
  return [
    ...collectActiveTerminalSurfaceIds(tree.children[0]),
    ...collectActiveTerminalSurfaceIds(tree.children[1]),
  ];
}

/**
 * Whether any terminal in the tree has a directory the explorer could list —
 * the spawn `cwd` or the one shell integration reported. The explorer roots on
 * a terminal's cwd, so without one it can only show its "no working directory"
 * message, and opening it unasked is just noise (#320).
 */
export function workspaceHasTerminalCwd(tree: SplitNode): boolean {
  if (tree.type === 'leaf') {
    return tree.surfaces.some((s) => s.type === 'terminal' && !!(s.currentCwd || s.cwd));
  }
  return workspaceHasTerminalCwd(tree.children[0]) || workspaceHasTerminalCwd(tree.children[1]);
}

// ─── freezeSurfaceCwds (issue #134: save/restore per-terminal directory) ─────
// Rewrite every surface's spawn `cwd` to the directory it is *actually* sitting
// in, for the copy of the tree that goes into a saved session.
//
// A terminal carries two directories: `cwd`, where it was told to start, and
// `currentCwd`, where shell integration last reported it to be. Only the first
// was persisted, and for a tab opened the ordinary way it is undefined — so on
// restore every terminal in a workspace fell back to the single, workspace-level
// `cwd`, which is itself whichever pane reported a prompt most recently. Two
// terminals on D:\ therefore came back on C:\ (the shell's own default when the
// fallback was empty too), which is exactly what #134 hit: with git worktrees on
// separate drives, restoring a session lost the one thing that identified it.
//
// Freezing happens at save time rather than on every prompt because `cwd` is a
// *spawn* argument. Live-updating it would be rewriting the terminal's history
// while it runs, and PaneWrapper passes it as a prop — the store's copy stays
// untouched, so nothing about the running session changes.
//
// `currentCwd` is carried through as well, so a restored tab can label itself
// with the right folder before its shell has reported a first prompt.
export function freezeSurfaceCwds(tree: SplitNode): SplitNode {
  if (tree.type === 'leaf') {
    return {
      ...tree,
      surfaces: tree.surfaces.map((s) => (s.currentCwd ? { ...s, cwd: s.currentCwd } : s)),
    };
  }
  return {
    ...tree,
    children: [freezeSurfaceCwds(tree.children[0]), freezeSurfaceCwds(tree.children[1])],
  };
}

/**
 * Persistence pass: an explorer preview tab is disposable by definition, so it
 * does not survive a restart. A DIRTY one is promoted to a kept tab first,
 * preserving the existing "unsaved edit survives a restart, still marked
 * unsaved" guarantee — only the ephemeral FLAG is dropped, never a buffer.
 */
export function dropEphemeralSurfaces(tree: SplitNode): SplitNode {
  if (tree.type === 'leaf') {
    const kept = tree.surfaces.filter((s) => !s.ephemeral || s.markdownDirty);
    // A leaf whose ONLY surface is a clean ephemeral one would otherwise come
    // back with zero surfaces on restore (no instantiateLayout pass runs on
    // load) — a state surface-slice.ts:489 says a live pane may never reach.
    // Removing the leaf would silently reshape the user's saved layout across
    // a restart; emitting it empty IS the broken state. So this one corner
    // case promotes the last surface (clears `ephemeral`, keeps the tab)
    // instead — the "ephemeral never persists" rule loses exactly this one
    // case, which is the cheapest of the three prices. Do not "fix" this back.
    const survivors = kept.length > 0 ? kept : tree.surfaces.slice(-1);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- destructured to OMIT it
    const surfaces = survivors.map(({ ephemeral, ...rest }) => rest as SurfaceRef);
    const activeSurfaceIndex = Math.max(0, Math.min(tree.activeSurfaceIndex, surfaces.length - 1));
    return { ...tree, surfaces, activeSurfaceIndex };
  }
  return {
    ...tree,
    children: [dropEphemeralSurfaces(tree.children[0]), dropEphemeralSurfaces(tree.children[1])],
  };
}

/**
 * Strip the code viewer's in-memory buffer on the way to disk.
 *
 * Its own function rather than a line inside dropEphemeralSurfaces: that one's
 * name promises exactly one thing, and hiding a second responsibility under it
 * is how the next reader ends up not knowing this happens. Composed at the same
 * four call sites, always outermost.
 *
 * The path fields survive — they are what CodePane re-reads from on mount, and
 * dropping them would turn a restored tab into a blank surface with no way back
 * to its file.
 */
export function dropCodeContent(tree: SplitNode): SplitNode {
  if (tree.type === 'leaf') {
    return {
      ...tree,
      surfaces: tree.surfaces.map((s) => {
        if (s.type !== 'code' || s.codeContent === undefined) return s;
        // eslint-disable-next-line @typescript-eslint/no-unused-vars -- destructured to OMIT it
        const { codeContent, ...rest } = s;
        return rest as SurfaceRef;
      }),
    };
  }
  return {
    ...tree,
    children: [dropCodeContent(tree.children[0]), dropCodeContent(tree.children[1])],
  };
}

// ─── patchLeafPrimarySurface (saved-layout pane editing) ─────────────────────
// This lets the Saved Layouts settings UI set `startupCommands`/ `shell` 
// directly on a stored template's pane, same fields Quick Launch
// profiles already use.
export function patchLeafPrimarySurface(
  tree: SplitNode,
  paneId: PaneId,
  patch: Partial<SurfaceRef>,
): SplitNode {
  if (tree.type === 'leaf') {
    if (tree.paneId !== paneId || tree.surfaces.length === 0) return tree;
    const surfaces = [...tree.surfaces];
    surfaces[0] = { ...surfaces[0], ...patch };
    return { ...tree, surfaces };
  }
  const [left, right] = tree.children;
  const newLeft = patchLeafPrimarySurface(left, paneId, patch);
  const newRight = patchLeafPrimarySurface(right, paneId, patch);
  if (newLeft === left && newRight === right) return tree;
  return { ...tree, children: [newLeft, newRight] };
}

// ─── mergeStartupCommands (Overwrite must not clobber manual pane edits) ─────
// "Overwrite" re-captures a saved layout's `splitTree` wholesale from the
// live workspace (freezeSurfaceCwds(active.splitTree)) — which has no idea
// about a startupCommands the user typed directly into a saved layout's pane
// row in Settings, since nothing live ever set that field. Without this, every
// Overwrite silently threw those edits away. Matches old→new panes by
// position (getAllPaneIds order) rather than requiring identical tree shape,
// since geometry can legitimately change between saves; a live pane that
// already has its own startupCommands (e.g. from a quick-launch profile)
// always wins over a stale settings-panel edit.
export function mergeStartupCommands(newTree: SplitNode, oldTree: SplitNode): SplitNode {
  const oldCommandsByIndex = getAllPaneIds(oldTree).map(
    (pid) => findLeaf(oldTree, pid)?.surfaces[0]?.startupCommands,
  );
  let result = newTree;
  getAllPaneIds(newTree).forEach((paneId, i) => {
    const oldCommands = oldCommandsByIndex[i];
    if (!oldCommands || oldCommands.length === 0) return;
    const newSurface = findLeaf(result, paneId)?.surfaces[0];
    if (newSurface && (!newSurface.startupCommands || newSurface.startupCommands.length === 0)) {
      result = patchLeafPrimarySurface(result, paneId, { startupCommands: oldCommands });
    }
  });
  return result;
}

// ─── replaceSoleTerminalSurface (agent spawn --replace-tab) ──────────────────
// Swap a pane's single default terminal tab for `newSurface`, so an agent can
// occupy a freshly-gridded pane without leaving the idle shell behind as a
// dead tab. Only fires when the leaf has EXACTLY one surface and it's a
// terminal — anything else (user tabs, browser/markdown surfaces) falls back
// to append semantics. Returns the replaced surface id so the caller can kill
// its PTY; `replacedSurfaceId: null` means the tree is unchanged.

export function replaceSoleTerminalSurface(
  tree: SplitNode,
  paneId: PaneId,
  newSurface: { id: SurfaceId; type: SurfaceType },
): { tree: SplitNode; replacedSurfaceId: SurfaceId | null } {
  const leaf = findLeaf(tree, paneId);
  if (!leaf || leaf.surfaces.length !== 1 || leaf.surfaces[0].type !== 'terminal') {
    return { tree, replacedSurfaceId: null };
  }
  const replacedSurfaceId = leaf.surfaces[0].id;

  const replaceInNode = (node: SplitNode): SplitNode => {
    if (node.type === 'leaf') {
      if (node.paneId !== paneId) return node;
      return { ...node, surfaces: [newSurface], activeSurfaceIndex: 0 };
    }
    const [left, right] = node.children;
    const newLeft = replaceInNode(left);
    const newRight = replaceInNode(right);
    if (newLeft === left && newRight === right) return node;
    return { ...node, children: [newLeft, newRight] };
  };

  return { tree: replaceInNode(tree), replacedSurfaceId };
}

// ─── buildGridLayout ──────────────────────────────────────────────────────────
// Replace the ENTIRE workspace split tree with a balanced grid of `count` cells.
//
// Cell [0,0] (top-left) is the anchor pane, keeping its original surfaces plus
// any surfaces absorbed from every other existing pane as extra tabs. This way
// no PTY is killed and no running process is lost when the orchestrator takes
// over the viewport — a dev server that was running in another pane simply
// becomes a tab in the top-left cell of the new grid.
//
// The `count - 1` remaining cells are brand-new leaves, returned in row-major
// order so callers (spawn-agents.sh) can assign agents to them by index.
//
// Grid shape: cols = ceil(sqrt(count)), rows = ceil(count / cols) — wider than
// tall, matching the typical 16:9 workspace aspect ratio.
//
// Why replace-entire-tree instead of wrap-anchor-in-place: the old behaviour
// wrapped the anchor leaf with the grid subtree, which meant the grid only
// occupied the anchor's rectangle. With multiple existing panes, N agents got
// crammed into 1/N-th of the viewport while the rest stayed untouched. The
// orchestrator's goal is to take over the whole workspace, so full replacement
// is the correct semantic — we just have to preserve surfaces as tabs so no
// work is lost in the transition.

export function buildGridLayout(
  tree: SplitNode,
  anchorPaneId: PaneId,
  count: number,
  surfaceType: SurfaceType = 'terminal',
): { tree: SplitNode; newPaneIds: PaneId[]; cols: number; rows: number } {
  const unchanged = { tree, newPaneIds: [], cols: 1, rows: 1 };
  if (count < 2) return unchanged;

  const anchor = findLeaf(tree, anchorPaneId);
  if (!anchor) return unchanged;

  // Absorb surfaces from every OTHER existing pane into the anchor as extra
  // tabs. The anchor's original surfaces come first, so its active tab index
  // still points at the orchestrator's own surface after the merge.
  //
  // A pane locked against agents (#481) is not absorbed: moving its tabs out
  // would dissolve the pane and its lock with it. It keeps a cell of its own,
  // right after the anchor, with its tabs and its lock.
  const absorbedSurfaces: typeof anchor.surfaces = [];
  const keptCells: SplitNode[] = [];
  for (const pid of getAllPaneIds(tree)) {
    if (pid === anchorPaneId) continue;
    const otherLeaf = findLeaf(tree, pid);
    if (!otherLeaf) continue;
    if (otherLeaf.locked === true) keptCells.push(otherLeaf);
    else absorbedSurfaces.push(...otherLeaf.surfaces);
  }

  const mergedAnchor: SplitNode & { type: 'leaf' } = {
    ...anchor,
    surfaces: [...anchor.surfaces, ...absorbedSurfaces],
    activeSurfaceIndex: anchor.activeSurfaceIndex,
  };

  const cells: SplitNode[] = [mergedAnchor, ...keptCells];
  const newPaneIds: PaneId[] = [];
  for (let i = 1; i < count; i++) {
    const id = `pane-${uuid()}` as PaneId;
    newPaneIds.push(id);
    cells.push(createLeaf(id, surfaceType));
  }

  const cols = Math.max(1, Math.ceil(Math.sqrt(cells.length)));
  const rows = Math.ceil(cells.length / cols);

  // Replace the entire workspace tree with the grid. Other unlocked panes'
  // containers are discarded; their surfaces already live inside mergedAnchor.
  return { tree: buildGridFromCells(cells, cols), newPaneIds, cols, rows };
}

// Row-major grid of pre-built cells, `cols` per row; a short last row gets
// wider cells rather than empty ones.
function buildGridFromCells(cells: SplitNode[], cols: number): SplitNode {
  const rows = Math.max(1, Math.ceil(cells.length / cols));

  // Chain each row horizontally (left to right): A | (B | (C | D))
  // ratio[i] = 1 / (rowLen - i) so every cell ends up at 1/rowLen of the row width.
  const rowTrees: SplitNode[] = [];
  for (let r = 0; r < rows; r++) {
    const start = r * cols;
    const end = Math.min(start + cols, cells.length);
    const rowCells = cells.slice(start, end);
    let rowTree: SplitNode = rowCells[rowCells.length - 1];
    for (let c = rowCells.length - 2; c >= 0; c--) {
      rowTree = {
        type: 'branch',
        direction: 'horizontal',
        ratio: 1 / (rowCells.length - c),
        children: [rowCells[c], rowTree],
      };
    }
    rowTrees.push(rowTree);
  }

  // Chain rows vertically (top to bottom) using the same ratio pattern.
  let gridTree: SplitNode = rowTrees[rowTrees.length - 1];
  for (let r = rowTrees.length - 2; r >= 0; r--) {
    gridTree = {
      type: 'branch',
      direction: 'vertical',
      ratio: 1 / (rowTrees.length - r),
      children: [rowTrees[r], gridTree],
    };
  }
  return gridTree;
}

// ─── buildAgentLayout ─────────────────────────────────────────────────────────
// Split ONE pane into [anchor | worker grid]. Unlike buildGridLayout nothing is
// absorbed and no other leaf is touched: the orchestrator lays its agents out
// inside the coordinator's own rectangle and leaves the user's panes alone.

/** w/h, in px, that the grid shape chooser tries to give each worker cell. */
export const TARGET_CELL_ASPECT = 1.6;
export const MAX_AGENT_CELLS = 16;

const DEFAULT_COORDINATOR_RATIO = 0.4;
const MIN_COORDINATOR_RATIO = 0.2;
const MAX_COORDINATOR_RATIO = 0.8;
const FALLBACK_SIZE = { width: 1920, height: 1080 };

function usableSize(width: number, height: number): { width: number; height: number } {
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
    ? { width, height }
    : FALLBACK_SIZE;
}

/**
 * Columns/rows for `n` cells in a `width` x `height` area: the column count
 * whose cells come closest to TARGET_CELL_ASPECT, compared on a log scale so
 * "twice too wide" and "twice too tall" cost the same. Ties go to fewer columns.
 */
export function chooseGridShape(
  n: number,
  width: number,
  height: number,
): { cols: number; rows: number } {
  const count = Math.max(1, Math.floor(Number.isFinite(n) ? n : 1));
  const size = usableSize(width, height);
  let best = { cols: 1, rows: count };
  let bestScore = Infinity;
  for (let cols = 1; cols <= count; cols++) {
    const rows = Math.ceil(count / cols);
    const aspect = size.width / cols / (size.height / rows);
    const score = Math.abs(Math.log(aspect / TARGET_CELL_ASPECT));
    if (score < bestScore - 1e-9) {
      best = { cols, rows };
      bestScore = score;
    }
  }
  return best;
}

function replaceLeaf(tree: SplitNode, paneId: PaneId, replacement: SplitNode): SplitNode {
  if (tree.type === 'leaf') return tree.paneId === paneId ? replacement : tree;
  const [left, right] = tree.children;
  const newLeft = replaceLeaf(left, paneId, replacement);
  const newRight = replaceLeaf(right, paneId, replacement);
  if (newLeft === left && newRight === right) return tree;
  return { ...tree, children: [newLeft, newRight] };
}

/**
 * `size` is the anchor pane's pixel size; the worker area is what is left of it
 * after the coordinator column. Returns null, tree untouched, when the anchor is
 * not in the tree or `count` is not an integer in 1..MAX_AGENT_CELLS.
 * `newPaneIds` is row-major.
 */
export function buildAgentLayout(
  tree: SplitNode,
  anchorPaneId: PaneId,
  count: number,
  size: { width: number; height: number },
  coordinatorRatio: number = DEFAULT_COORDINATOR_RATIO,
  surfaceType: SurfaceType = 'terminal',
): { tree: SplitNode; newPaneIds: PaneId[]; cols: number; rows: number } | null {
  if (!Number.isInteger(count) || count < 1 || count > MAX_AGENT_CELLS) return null;
  const anchor = findLeaf(tree, anchorPaneId);
  if (!anchor) return null;

  const ratio = Number.isFinite(coordinatorRatio)
    ? Math.min(MAX_COORDINATOR_RATIO, Math.max(MIN_COORDINATOR_RATIO, coordinatorRatio))
    : DEFAULT_COORDINATOR_RATIO;

  const area = usableSize(size.width, size.height);
  const { cols, rows } = chooseGridShape(count, area.width * (1 - ratio), area.height);

  const cells: SplitNode[] = [];
  const newPaneIds: PaneId[] = [];
  for (let i = 0; i < count; i++) {
    const id = `pane-${uuid()}` as PaneId;
    newPaneIds.push(id);
    cells.push(createLeaf(id, surfaceType));
  }

  const split: SplitNode = {
    type: 'branch',
    direction: 'horizontal',
    ratio,
    children: [anchor, buildGridFromCells(cells, cols)],
  };
  return { tree: replaceLeaf(tree, anchorPaneId, split), newPaneIds, cols, rows };
}

/**
 * Share of the tree's width (`w`) and height (`h`) a leaf occupies, by ratios
 * alone (dividers ignored). Null when the pane is not in the tree.
 */
export function leafFraction(tree: SplitNode, paneId: PaneId): { w: number; h: number } | null {
  if (tree.type === 'leaf') return tree.paneId === paneId ? { w: 1, h: 1 } : null;
  const [left, right] = tree.children;
  const inLeft = leafFraction(left, paneId);
  const inner = inLeft ?? leafFraction(right, paneId);
  if (!inner) return null;
  const share = inLeft ? tree.ratio : 1 - tree.ratio;
  return tree.direction === 'horizontal'
    ? { w: inner.w * share, h: inner.h }
    : { w: inner.w, h: inner.h * share };
}
