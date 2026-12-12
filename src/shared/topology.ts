/**
 * topology.ts — The workspace / pane / surface layout of one window, and the
 * read-only questions the pipe asks about it (#484).
 *
 * Why it exists: `list-workspaces`, `list-panes`, `list-surfaces`,
 * `current-workspace` and the caller lookup every caller-scoped call starts
 * with used to be answered by the renderer through `executeJavaScript`. That
 * queues them on the window's thread behind xterm parsing the output of every
 * streaming pane, so with 20+ agents they timed out while `wmux ping` (answered
 * by main) stayed instant. The window now publishes a `TopologySnapshot` to
 * main whenever the layout changes, and main answers those calls from it.
 *
 * Two rules keep the two answers identical:
 *   1. The renderer's own `window.__wmux_*` bridges call the SAME functions
 *      below on the live store, so there is one implementation, not two.
 *   2. The renderer publishes SYNCHRONOUSLY from its store subscription (see
 *      `renderer/topology-publisher.ts`). A pipe call that changes the layout
 *      therefore sends its snapshot before its own `executeJavaScript` reply,
 *      on the same IPC channel, so a script that creates a pane and then lists
 *      panes never reads the layout from before.
 *
 * The snapshot is a projection: only what these questions read. Surfaces carry
 * `{ id, type }` and nothing else, because a `SurfaceRef` can hold a whole
 * markdown document or a browser history, and `wmux tree` (which returns the
 * raw tree) stays on the renderer for that reason.
 */
import type { SplitNode } from './types';

export interface TopologySurface { id: string; type: string }

export type TopologyNode =
  | {
    type: 'leaf';
    paneId: string;
    surfaces: TopologySurface[];
    activeSurfaceIndex: number;
    locked?: boolean;
    sizeLocked?: boolean;
  }
  | { type: 'branch'; children: [TopologyNode, TopologyNode] };

export interface TopologyWorkspace {
  id: string;
  title: string;
  cwd?: string;
  shell?: string;
  splitTree: TopologyNode;
}

export interface TopologySnapshot {
  workspaces: TopologyWorkspace[];
  activeWorkspaceId: string | null;
}

/**
 * Anything shaped like the store's workspaces: the full `WorkspaceInfo` (on
 * the renderer) or a `TopologyWorkspace` (in main) both fit.
 */
interface WorkspaceLike {
  id: string;
  title: string;
  cwd?: string;
  shell?: string;
  splitTree: TopologyNode | SplitNode;
}

interface TopologyLike {
  workspaces: readonly WorkspaceLike[];
  activeWorkspaceId: string | null | undefined;
}

type Leaf = Extract<TopologyNode | SplitNode, { type: 'leaf' }>;

/** Leaves in the order `getAllPaneIds` gives their ids: depth first, first child first. */
function leavesOf(tree: TopologyNode | SplitNode | undefined, out: Leaf[] = []): Leaf[] {
  if (!tree) return out;
  if (tree.type === 'leaf') out.push(tree);
  else { leavesOf(tree.children[0], out); leavesOf(tree.children[1], out); }
  return out;
}

function projectNode(node: SplitNode): TopologyNode {
  if (node.type === 'branch') return { type: 'branch', children: [projectNode(node.children[0]), projectNode(node.children[1])] };
  return {
    type: 'leaf',
    paneId: node.paneId,
    surfaces: (node.surfaces ?? []).map((s) => ({ id: s.id, type: s.type })),
    activeSurfaceIndex: node.activeSurfaceIndex ?? 0,
    ...(node.locked === true ? { locked: true } : {}),
    ...(node.sizeLocked === true ? { sizeLocked: true } : {}),
  };
}

/** The part of the store these questions read, as plain JSON. */
export function projectTopology(
  workspaces: readonly { id: string; title: string; cwd?: string; shell?: string; splitTree: SplitNode }[],
  activeWorkspaceId: string | null | undefined,
): TopologySnapshot {
  return {
    workspaces: workspaces.map((ws) => ({
      id: ws.id,
      title: ws.title,
      cwd: ws.cwd,
      shell: ws.shell,
      splitTree: projectNode(ws.splitTree),
    })),
    activeWorkspaceId: activeWorkspaceId ?? null,
  };
}

function workspaceOf(t: TopologyLike, workspaceId?: string): WorkspaceLike | undefined {
  const id = workspaceId || t.activeWorkspaceId;
  return id ? t.workspaces.find((ws) => ws.id === id) : undefined;
}

/** `workspace.list`. */
export function listWorkspaces(t: TopologyLike) {
  return t.workspaces.map((ws) => ({
    id: ws.id,
    title: ws.title,
    isActive: ws.id === t.activeWorkspaceId,
    cwd: ws.cwd,
    shell: ws.shell,
  }));
}

/**
 * `workspace.current`: the caller's own workspace, by the id main resolved
 * from the caller's surface. No fallback to the active workspace, so a caller
 * can tell "I don't know" (null) from "it's this one".
 */
export function currentWorkspace(t: TopologyLike, workspaceId: string | undefined, surfaceId: string | undefined) {
  if (!workspaceId) return null;
  const ws = t.workspaces.find((x) => x.id === workspaceId);
  if (!ws) return null;
  return { id: ws.id, title: ws.title, cwd: ws.cwd, shell: ws.shell, surfaceId: surfaceId || null };
}

/** `pane.list`: the named workspace's panes, else the active one's. */
export function listPanes(t: TopologyLike, workspaceId?: string) {
  const ws = workspaceOf(t, workspaceId);
  if (!ws) return [];
  return leavesOf(ws.splitTree).map((leaf) => ({
    paneId: leaf.paneId,
    surfaces: leaf.surfaces?.map((s) => ({ id: s.id, type: s.type })) || [],
    tabCount: leaf.surfaces?.length || 0,
    activeSurfaceIndex: leaf.activeSurfaceIndex ?? 0,
    // `locked` is kept for scripts written before #481; it is `agentsLocked`.
    ...(leaf.locked === true ? { locked: true, agentsLocked: true } : {}),
    ...(leaf.sizeLocked === true ? { sizeLocked: true } : {}),
  }));
}

/** `surface.list`: every surface of the workspace, or of one of its panes. */
export function listSurfaces(t: TopologyLike, workspaceId?: string, paneId?: string) {
  const ws = workspaceOf(t, workspaceId);
  if (!ws) return [];
  const surfaces: Array<{ id: string; type: string; paneId: string; isActive: boolean }> = [];
  for (const leaf of leavesOf(ws.splitTree)) {
    if (paneId && leaf.paneId !== paneId) continue;
    leaf.surfaces?.forEach((s, idx) => {
      surfaces.push({ id: s.id, type: s.type, paneId: leaf.paneId, isActive: idx === leaf.activeSurfaceIndex });
    });
  }
  return surfaces;
}

/** Where `surfaceId` lives in this window, or null when the window does not hold it. */
export function locateSurface(t: TopologyLike, surfaceId: string | undefined): { workspaceId: string; paneId: string } | null {
  if (!surfaceId) return null;
  for (const ws of t.workspaces) {
    for (const leaf of leavesOf(ws.splitTree)) {
      if (leaf.surfaces?.some((s) => s.id === surfaceId)) return { workspaceId: ws.id, paneId: leaf.paneId };
    }
  }
  return null;
}

// ─── Validation of what a window sends main ────────────────────────────────

const MAX_DEPTH = 64;

function isNode(v: unknown, depth: number): v is TopologyNode {
  if (depth > MAX_DEPTH || !v || typeof v !== 'object') return false;
  const n = v as Record<string, unknown>;
  if (n.type === 'branch') {
    return Array.isArray(n.children) && n.children.length === 2
      && isNode(n.children[0], depth + 1) && isNode(n.children[1], depth + 1);
  }
  if (n.type !== 'leaf' || typeof n.paneId !== 'string' || typeof n.activeSurfaceIndex !== 'number') return false;
  return Array.isArray(n.surfaces)
    && n.surfaces.every((s) => !!s && typeof s === 'object' && typeof (s as any).id === 'string' && typeof (s as any).type === 'string');
}

const optionalString = (v: unknown): boolean => v === undefined || typeof v === 'string';

function isWorkspace(v: unknown): v is TopologyWorkspace {
  if (!v || typeof v !== 'object') return false;
  const w = v as Record<string, unknown>;
  return typeof w.id === 'string' && typeof w.title === 'string'
    && optionalString(w.cwd) && optionalString(w.shell) && isNode(w.splitTree, 0);
}

/**
 * Parse a snapshot a window sent, or null when it is not one. Main answers
 * pipe calls from it, so a malformed one is dropped rather than half-trusted;
 * the calls then go to the renderer as they did before.
 */
export function parseTopologySnapshot(json: unknown): TopologySnapshot | null {
  if (typeof json !== 'string') return null;
  let v: unknown;
  try { v = JSON.parse(json); } catch { return null; }
  if (!v || typeof v !== 'object') return null;
  const s = v as Record<string, unknown>;
  if (s.activeWorkspaceId !== null && typeof s.activeWorkspaceId !== 'string') return null;
  if (!Array.isArray(s.workspaces) || !s.workspaces.every(isWorkspace)) return null;
  return s as unknown as TopologySnapshot;
}
