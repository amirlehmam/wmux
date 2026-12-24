import { StateCreator } from 'zustand';
import { v4 as uuid } from 'uuid';
import { WorkspaceId, WorkspaceInfo, SplitNode, SavedLayout, SurfaceRef } from '../../shared/types';
import { isPosixPath } from '../../shared/paths';
import { buildWorkspaceTree, WorkspaceLayout, instantiateLayout, freezeSurfaceCwds, dropEphemeralSurfaces, dropCodeContent, mergeStartupCommands } from './split-utils';
import { announceTreeAsleep, killDroppedSurfaces, stopTreeForSleep, killTreeTerminalPtys, notifyWorkspaceClosed } from './pty-teardown';
// The one module that owns every tab-label rule. It is pure (no React), so the
// store importing it pulls in nothing but the label helpers.
import { deriveWorkspaceTitle } from '../components/SplitPane/surface-label';
import type { TranslationKey } from '../i18n/core';

/** Defaults to returning the fallback verbatim so callers that omit `t` still see English. */
type T = (key: TranslationKey, fallback?: string) => string;
const identityT: T = (_key, fallback) => fallback ?? _key;

// Settings live in a sibling slice; this creator is only typed for its own
// slice (same reach-across pattern requestCloseWorkspace already uses below
// for `workspacePrefs`), so pull both out through one cast.
type SettingsReach = {
  workspacePrefs?: {
    restoreAsleep?: boolean;
    defaultLayoutId?: string | null;
    newWorkspacePanes?: number;
    newWorkspaceLayout?: WorkspaceLayout;
  };
  browserPrefs?: { openOnStartup?: boolean };
  savedLayouts?: SavedLayout[];
  setSavedLayouts?: (layouts: SavedLayout[]) => void;
};

/**
 * Resolves what a "new workspace" looks like when the caller hasn't supplied
 * an explicit `splitTree`. Two ranked sources, and no third:
 *
 *  1. a saved layout marked default (`workspacePrefs.defaultLayoutId`) — richer,
 *     since it carries each pane's shell, cwd and startup commands;
 *  2. otherwise the configured pane count and arrangement (issue #212).
 *
 * `fallback` used to default to `createLeaf`, and that default was the bug
 * #212 reported. Callers disagreed about what a new workspace was: App.tsx
 * passed `buildDefaultSplitTree` for the sidebar `+`, while `createWorkspace` —
 * the CLI's path — took the parameter default and made one pane. Same function,
 * two answers, neither configurable. The parameter is gone: there is now one
 * answer and it is a setting.
 */
export function resolveDefaultSplitTree(get: () => unknown): SplitNode {
  return resolveDefaultLayout(get).splitTree;
}

/** `resolveDefaultSplitTree`, plus the saved layout it came from, if any. */
function resolveDefaultLayout(get: () => unknown): { splitTree: SplitNode; layout?: SavedLayout } {
  const settings = get() as SettingsReach;
  const saved = settings.savedLayouts?.find((l) => l.id === settings.workspacePrefs?.defaultLayoutId);
  if (saved) return { splitTree: instantiateLayout(saved.splitTree), layout: saved };
  // A store that has no settings slice at all (a unit test building this slice
  // on its own) still gets the shipped shape rather than a crash.
  return {
    splitTree: buildWorkspaceTree(
      settings.workspacePrefs?.newWorkspacePanes ?? 3,
      settings.workspacePrefs?.newWorkspaceLayout ?? 'grid',
    ),
  };
}

function treeSurfaces(tree: SplitNode): SurfaceRef[] {
  return tree.type === 'leaf' ? tree.surfaces : [...treeSurfaces(tree.children[0]), ...treeSurfaces(tree.children[1])];
}

/** `ws` awake, or `ws` itself when it already is. */
function awake(ws: WorkspaceInfo): WorkspaceInfo {
  return ws.asleep ? { ...ws, asleep: undefined } : ws;
}

/** The awake workspace nearest to `id` in the sidebar, the one after it first. */
function nearestAwake(workspaces: WorkspaceInfo[], id: WorkspaceId): WorkspaceInfo | undefined {
  const from = workspaces.findIndex((w) => w.id === id);
  for (let d = 1; d < workspaces.length; d++) {
    for (const ws of [workspaces[from + d], workspaces[from - d]]) if (ws && !ws.asleep) return ws;
  }
  return undefined;
}

/**
 * Whether a workspace can be put to sleep (#504). The active one hands over to
 * another awake workspace, so it cannot when it is the only one.
 */
export function canSleepWorkspace(workspaces: WorkspaceInfo[], activeId: WorkspaceId | null, id: WorkspaceId): boolean {
  const ws = workspaces.find((w) => w.id === id);
  return !!ws && !ws.asleep && (id !== activeId || !!nearestAwake(workspaces, id));
}

/**
 * The title of the next workspace made from a saved layout: its name plus an
 * instance number, `Work-1`, `Work-2`, … The number is one past the highest
 * `Name-N` among the workspaces open NOW, so it never repeats a live title and
 * starts again at 1 once they are all closed. A plain `Work` (the workspace the
 * layout was saved from) does not count — it is not an instance.
 *
 * Returns '' for a blank name; the caller falls back to the tab-derived title.
 */
export function layoutInstanceTitle(layoutName: string, workspaces: Array<{ title: string }>): string {
  const name = layoutName.trim();
  if (!name) return '';
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^${escaped}-(\\d+)$`);
  let highest = 0;
  for (const ws of workspaces) {
    const match = pattern.exec(ws.title);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return `${name}-${highest + 1}`;
}

// ─── Types ───────────────────────────────────────────────────────────────────

export interface WorkspaceSlice {
  workspaces: WorkspaceInfo[];
  activeWorkspaceId: WorkspaceId | null;
  /**
   * Sessions queued behind the close-confirmation dialog (issue #90). Non-empty
   * only while the dialog is up; "Close others" funnels every victim in here so
   * the user confirms the batch once instead of racing N dialogs. Runtime-only.
   */
  pendingCloseWorkspaceIds: WorkspaceId[];
  /**
   * The open "Save layout preset" naming dialog (#329), or null. `workspaceId`
   * is captured when the dialog OPENS — the workspace right-clicked in the
   * sidebar, or the active one — so switching workspaces while it is up cannot
   * change what gets saved. Runtime-only, like the close queue above.
   */
  pendingLayoutSave: { workspaceId: WorkspaceId; suggestedName: string } | null;
  /**
   * Workspace pending close-confirmation for a Git Worktree (#7).
   * Prompt options: Keep branch (default), Discard (delete branch), Cancel.
   */
  pendingCloseWorktree: WorkspaceInfo | null;
  cancelCloseWorktree(): void;

  createWorkspace(options?: Partial<WorkspaceInfo>, t?: T): WorkspaceId;
  /**
   * A workspace from one saved layout, titled `{layout name}-{n}`. Returns null
   * when the layout no longer exists (deleted between a menu render and the
   * click). Does not select the new workspace.
   */
  createWorkspaceFromLayout(layoutId: string, t?: T): WorkspaceId | null;
  closeWorkspace(id: WorkspaceId): void;
  /**
   * Close a workspace on behalf of a USER gesture (sidebar ×, context menu,
   * Ctrl+Shift+W). Honours the opt-in `confirmWorkspaceClose` pref by parking
   * the id in `pendingCloseWorkspaceIds` for the dialog instead of closing.
   * Programmatic closes (CLI/agents via pipe-bridge) call closeWorkspace()
   * directly and never prompt.
   */
  requestCloseWorkspace(id: WorkspaceId): void;
  /** Dialog "Close" button: close everything queued and dismiss. */
  confirmPendingClose(): void;
  /** Dialog "Cancel" / Escape: drop the queue, close nothing. */
  cancelPendingClose(): void;
  /** Selecting a sleeping workspace wakes it. */
  selectWorkspace(id: WorkspaceId): void;
  /**
   * Stop everything a workspace runs and keep the workspace (#504). Its
   * processes end, as they do when wmux closes. False when it cannot sleep, or
   * when main could not stop its shells.
   */
  sleepWorkspace(id: WorkspaceId): Promise<boolean>;
  /** Start a sleeping workspace without selecting it. */
  wakeWorkspace(id: WorkspaceId): void;
  renameWorkspace(id: WorkspaceId, title: string): void;
  reorderWorkspaces(ids: WorkspaceId[]): void;
  updateWorkspaceMetadata(id: WorkspaceId, partial: Partial<WorkspaceInfo>): void;
  updateSplitTree(id: WorkspaceId, tree: SplitNode): void;
  replaceAllWorkspaces(workspaces: Array<Partial<WorkspaceInfo>>, activeIndex?: number, t?: T): void;
  /**
   * Snapshot the active workspace's (or `workspaceId`'s) current pane arrangement (geometry, plus
   * whatever shell/cwd/startupCommands each pane's surface already has) as a
   * new named entry in `savedLayouts`. Returns the new layout's id, or null
   * if there's no active workspace.
   */
  saveCurrentLayoutAsPreset(name: string, workspaceId?: WorkspaceId): string | null;
  /**
   * Open the naming dialog for a new preset (#329). Captures `workspaceId`
   * (default: the active workspace) right now; returns false, opening nothing,
   * when there is no such workspace — the caller reports that.
   */
  requestLayoutSave(suggestedName: string, workspaceId?: WorkspaceId): boolean;
  /** Dialog Save: create the preset under `name` (trimmed, non-empty) and close. */
  confirmLayoutSave(name: string): string | null;
  /** Dialog Cancel / Escape: close without creating anything. */
  cancelLayoutSave(): void;
  /**
   * Overwrite an existing `savedLayouts` entry's geometry with the active
   * workspace's current arrangement, keeping its id/name in place.
   * Returns false if there's no active workspace or `id` doesn't exist.
   */
  updateLayoutFromCurrent(id: string): boolean;
}

// ─── Slice creator ───────────────────────────────────────────────────────────

export const createWorkspaceSlice: StateCreator<WorkspaceSlice> = (set, get) => ({
  workspaces: [],
  activeWorkspaceId: null,
  pendingCloseWorkspaceIds: [],
  pendingLayoutSave: null,
  pendingCloseWorktree: null,

  cancelCloseWorktree(): void {
    set({ pendingCloseWorktree: null });
  },

  createWorkspace(options = {}, t = identityT): WorkspaceId {
    const id: WorkspaceId = `ws-${uuid()}`;
    const resolved = options.splitTree ? { splitTree: options.splitTree } : resolveDefaultLayout(get);
    const splitTree = resolved.splitTree;
    const workspace: WorkspaceInfo = {
      id,
      // `??`, not `||`: an explicit title — even `--title ""` — is kept as given.
      // Without one, a workspace built from the default saved layout is named
      // after that layout (`Work-2`); otherwise after the tabs it opens with;
      // only a workspace with nothing to name it after gets the numbered title.
      // Computed once: later tab changes never rename it.
      title: options.title
        ?? (layoutInstanceTitle(resolved.layout?.name ?? '', get().workspaces)
          || deriveWorkspaceTitle(splitTree, options.cwd, options.shell, t)
          || t('workspace.defaultTitle', 'Workspace {n}').replace('{n}', String(get().workspaces.length + 1))),
      titleIsDefault: options.title === undefined ? true : options.titleIsDefault,
      pinned: options.pinned ?? false,
      shell: options.shell || '',
      splitTree,
      unreadCount: options.unreadCount ?? 0,
      customColor: options.customColor,
      gitBranch: options.gitBranch,
      gitDirty: options.gitDirty,
      cwd: options.cwd,
      // Seed the WSL fallback from the folder the workspace was opened on
      // ("Open in wmux" on a \\wsl.localhost path, `wmux new-workspace --cwd`,
      // a restored session). Without this seed a workspace whose only reporting
      // pane is pwsh would have no POSIX path at all, and its WSL panes would
      // stay on `--cd ~` for the rest of the session.
      posixCwd: options.posixCwd ?? (options.cwd && isPosixPath(options.cwd) ? options.cwd : undefined),
      prNumber: options.prNumber,
      prStatus: options.prStatus,
      prLabel: options.prLabel,
      // No current caller passes PR fields into createWorkspace, so this is
      // latent — but a workspace created WITH a PR and no recorded owner
      // would have a badge nothing could ever clear (clear_pr is only
      // honoured from ws.prSurfaceId; see pr-metadata.ts). Copying it keeps
      // the PR fields internally consistent regardless.
      prSurfaceId: options.prSurfaceId,
      ports: options.ports,
      notificationText: options.notificationText,
      shellState: options.shellState,
      browserOpen: options.browserOpen ?? (get() as SettingsReach).browserPrefs?.openOnStartup ?? true,
      worktree: options.worktree,
    };

    set((state) => {
      const isFirst = state.workspaces.length === 0;
      return {
        workspaces: [...state.workspaces, workspace],
        activeWorkspaceId: isFirst ? id : state.activeWorkspaceId,
      };
    });

    return id;
  },

  createWorkspaceFromLayout(layoutId: string, t = identityT): WorkspaceId | null {
    const layout = (get() as SettingsReach).savedLayouts?.find((l) => l.id === layoutId);
    if (!layout) return null;
    const title = layoutInstanceTitle(layout.name, get().workspaces);
    return get().createWorkspace({
      splitTree: instantiateLayout(layout.splitTree),
      // A blank layout name gives '' and must not become an explicit empty
      // title: leave it undefined so the tab-derived title applies.
      ...(title ? { title, titleIsDefault: true } : {}),
    }, t);
  },

  closeWorkspace(id: WorkspaceId): void {
    // Reap every shell in the workspace before dropping its subtree (issue #65).
    // Closing a workspace (Ctrl+Shift+W, sidebar ×, `wmux close-workspace`) used
    // to discard the entire split tree WITHOUT killing any of its PTYs, orphaning
    // every pane's wrapper shell for the life of the app.
    const closing = get().workspaces.find((w) => w.id === id);
    if (closing) {
      killTreeTerminalPtys(closing.splitTree);
      notifyWorkspaceClosed(id);
    }

    set((state) => {
      const idx = state.workspaces.findIndex((w) => w.id === id);
      if (idx === -1) return state;

      const next = state.workspaces.filter((w) => w.id !== id);

      let nextActiveId = state.activeWorkspaceId;
      if (state.activeWorkspaceId === id) {
        // Pick neighbour: prefer the one after, then before
        if (next.length === 0) {
          nextActiveId = null;
        } else {
          const newIdx = Math.min(idx, next.length - 1);
          nextActiveId = next[newIdx].id;
        }
      }

      return {
        workspaces: next.map((w) => (w.id === nextActiveId ? awake(w) : w)),
        activeWorkspaceId: nextActiveId,
        pendingCloseWorktree: state.pendingCloseWorktree?.id === id ? null : state.pendingCloseWorktree,
      };
    });
    // Its notifications can no longer be read by focusing a pane, so they
    // would sit in the bell for the life of the window (#385). The notification
    // slice is composed beside this one at runtime; this creator is typed for
    // its own slice only, as with workspacePrefs below.
    (get() as unknown as { clearWorkspaceNotifications?: (wsId: WorkspaceId) => void })
      .clearWorkspaceNotifications?.(id);
  },

  requestCloseWorkspace(id: WorkspaceId): void {
    const ws = get().workspaces.find((w) => w.id === id);
    if (ws?.worktree) {
      set({ pendingCloseWorktree: ws });
      return;
    }
    // The pref lives in the settings slice; the composed store carries both
    // slices at runtime, but this creator is only typed for its own slice.
    const prefs = (get() as unknown as { workspacePrefs?: { confirmWorkspaceClose?: boolean } })
      .workspacePrefs;
    if (!prefs?.confirmWorkspaceClose) {
      get().closeWorkspace(id);
      return;
    }
    set((state) => ({
      pendingCloseWorkspaceIds: state.pendingCloseWorkspaceIds.includes(id)
        ? state.pendingCloseWorkspaceIds
        : [...state.pendingCloseWorkspaceIds, id],
    }));
  },

  confirmPendingClose(): void {
    const ids = get().pendingCloseWorkspaceIds;
    set({ pendingCloseWorkspaceIds: [] });
    ids.forEach((id) => get().closeWorkspace(id));
  },

  cancelPendingClose(): void {
    set({ pendingCloseWorkspaceIds: [] });
  },

  selectWorkspace(id: WorkspaceId): void {
    set((state) => ({
      activeWorkspaceId: id,
      ...(state.workspaces.some((w) => w.id === id && w.asleep)
        ? { workspaces: state.workspaces.map((w) => (w.id === id ? awake(w) : w)) } : {}),
    }));
  },

  async sleepWorkspace(id: WorkspaceId): Promise<boolean> {
    const { workspaces, activeWorkspaceId } = get();
    if (!canSleepWorkspace(workspaces, activeWorkspaceId, id)) return false;
    if (id === activeWorkspaceId) get().selectWorkspace(nearestAwake(workspaces, id)!.id);
    const tree = workspaces.find((w) => w.id === id)!.splitTree;
    let stamped: SplitNode;
    try {
      stamped = await stopTreeForSleep(tree);
    } catch {
      return false;
    }
    const byId = new Map(treeSurfaces(stamped).map((s) => [s.id, s]));
    // The tree may have changed while main answered: take main's surfaces, keep
    // the current shape.
    const merge = (node: SplitNode): SplitNode => node.type === 'leaf'
      ? { ...node, surfaces: node.surfaces.map((s) => byId.get(s.id) ?? s) }
      : { ...node, children: [merge(node.children[0]), merge(node.children[1])] };
    set((state) => ({
      workspaces: state.workspaces.map((w) => (w.id === id ? {
        ...w,
        asleep: true,
        splitTree: freezeSurfaceCwds(merge(w.splitTree)),
        // These described the shells that just stopped.
        shellState: undefined,
        ports: undefined,
      } : w)),
    }));
    announceTreeAsleep(stamped);
    return true;
  },

  wakeWorkspace(id: WorkspaceId): void {
    if (!get().workspaces.some((w) => w.id === id && w.asleep)) return;
    set((state) => ({ workspaces: state.workspaces.map((w) => (w.id === id ? awake(w) : w)) }));
  },

  renameWorkspace(id: WorkspaceId, title: string): void {
    set((state) => ({
      workspaces: state.workspaces.map((w) => {
        if (w.id !== id) return w;
        // A chosen name stops following the window title.
        const rest = { ...w };
        delete rest.titleIsDefault;
        return { ...rest, title };
      }),
    }));
  },

  reorderWorkspaces(ids: WorkspaceId[]): void {
    set((state) => {
      const map = new Map(state.workspaces.map((w) => [w.id, w]));
      const reordered = ids.flatMap((id) => {
        const w = map.get(id);
        return w ? [w] : [];
      });
      return { workspaces: reordered };
    });
  },

  updateWorkspaceMetadata(id: WorkspaceId, partial: Partial<WorkspaceInfo>): void {
    set((state) => ({
      workspaces: state.workspaces.map((w) => (w.id === id ? { ...w, ...partial } : w)),
    }));
  },

  updateSplitTree(id: WorkspaceId, tree: SplitNode): void {
    set((state) => ({
      workspaces: state.workspaces.map((w) => (w.id === id ? { ...w, splitTree: tree } : w)),
    }));
  },

  replaceAllWorkspaces(workspaceConfigs: Array<Partial<WorkspaceInfo>>, activeIndex?: number, t = identityT): void {
    const newWorkspaces: WorkspaceInfo[] = workspaceConfigs.map((config, i) => ({
      id: `ws-${uuid()}` as WorkspaceId,
      title: config.title ?? t('workspace.defaultTitle', 'Workspace {n}').replace('{n}', String(i + 1)),
      titleIsDefault: config.title === undefined ? true : config.titleIsDefault,
      pinned: config.pinned ?? false,
      shell: config.shell || '',
      splitTree: config.splitTree ?? resolveDefaultSplitTree(get),
      unreadCount: 0,
      customColor: config.customColor,
      cwd: config.cwd,
      // Same seed as createWorkspace, which is what repairs a session saved
      // before this field existed: its workspaces come back with `cwd` already
      // rewritten to C:\Users\<user> by a pwsh pane, so falling back to `cwd`
      // when it is POSIX is the only place the project path can still be found.
      posixCwd: config.posixCwd ?? (config.cwd && isPosixPath(config.cwd) ? config.cwd : undefined),
      browserUrl: config.browserUrl,
      browserHistory: config.browserHistory,
      browserWidth: config.browserWidth,
      browserOpen: config.browserOpen ?? (get() as SettingsReach).browserPrefs?.openOnStartup ?? true,
      browserPanelDocked: config.browserPanelDocked,
      explorerOpen: config.explorerOpen,
      explorerDismissed: config.explorerDismissed,
      explorerWidth: config.explorerWidth,
      explorerExpanded: config.explorerExpanded,
      explorerShowHidden: config.explorerShowHidden,
      worktree: config.worktree,
    }));

    // IDs are regenerated above, so a saved activeWorkspaceId is meaningless —
    // callers pass the index of the previously-active workspace instead.
    const clampedIndex =
      typeof activeIndex === 'number' && newWorkspaces.length > 0
        ? Math.max(0, Math.min(activeIndex, newWorkspaces.length - 1))
        : 0;

    // Asleep (#504): saved that way, or every workspace but the active one when
    // the user asked for it. Not one whose terminals are running right now: Load
    // session keeps those alive, and a sleeping workspace has no pane to hold them.
    const restoreAsleep = !!(get() as SettingsReach).workspacePrefs?.restoreAsleep;
    const running = new Set(get().workspaces.filter((w) => !w.asleep)
      .flatMap((w) => treeSurfaces(w.splitTree)).map((s) => s.id));
    newWorkspaces.forEach((ws, i) => {
      if (i === clampedIndex || !(restoreAsleep || workspaceConfigs[i].asleep)) return;
      if (!treeSurfaces(ws.splitTree).some((s) => running.has(s.id))) ws.asleep = true;
    });

    // Load session swaps the whole layout at once, so it is a close path too
    // (#361): whatever the old layout held and the new one does not must lose
    // its shell here, as closeWorkspace does. A startup restore has nothing to
    // drop (the store starts empty), and a surface both layouts hold keeps its
    // live terminal through the keep-alive host (#346).
    killDroppedSurfaces(get().workspaces.map((w) => w.splitTree), newWorkspaces.map((w) => w.splitTree));

    set({
      workspaces: newWorkspaces,
      activeWorkspaceId: newWorkspaces.length > 0 ? newWorkspaces[clampedIndex].id : null,
    });
  },

  requestLayoutSave(suggestedName: string, workspaceId?: WorkspaceId): boolean {
    const state = get();
    const id = workspaceId ?? state.activeWorkspaceId;
    if (!id || !state.workspaces.some((w) => w.id === id)) return false;
    set({ pendingLayoutSave: { workspaceId: id, suggestedName } });
    return true;
  },

  confirmLayoutSave(name: string): string | null {
    const pending = get().pendingLayoutSave;
    const trimmed = name.trim();
    if (!pending || !trimmed) return null;
    const id = get().saveCurrentLayoutAsPreset(trimmed, pending.workspaceId);
    set({ pendingLayoutSave: null });
    return id;
  },

  cancelLayoutSave(): void {
    set({ pendingLayoutSave: null });
  },

  saveCurrentLayoutAsPreset(name: string, workspaceId?: WorkspaceId): string | null {
    const state = get();
    const targetId = workspaceId ?? state.activeWorkspaceId;
    const active = state.workspaces.find((w) => w.id === targetId);
    if (!active) return null;

    const settings = get() as unknown as SettingsReach;
    if (!settings.setSavedLayouts) return null;

    const layout: SavedLayout = {
      id: crypto.randomUUID(),
      name,
      // Same live-field sanitizer named-session save uses (App.tsx's
      // handleSaveSession) — strips nothing but the spawn `cwd`/`currentCwd`
      // reconciliation, keeps shell/startupCommands/colorScheme as-is.
      //
      // dropEphemeralSurfaces is part of that sanitizer, not an extra: a saved
      // layout is a TEMPLATE, and instantiateLayout spreads every surface field
      // through, so an explorer preview tab left in here would be reborn — flag,
      // previewed file and all — in every workspace made from this layout,
      // forever. That is worse than leaking one into a session, which is why
      // SurfaceRef.ephemeral says "never persisted" without qualification.
      splitTree: dropCodeContent(dropEphemeralSurfaces(freezeSurfaceCwds(active.splitTree))),
      createdAt: Date.now(),
    };
    settings.setSavedLayouts([...(settings.savedLayouts ?? []), layout]);
    return layout.id;
  },

  updateLayoutFromCurrent(id: string): boolean {
    const state = get();
    const active = state.workspaces.find((w) => w.id === state.activeWorkspaceId);
    if (!active) return false;

    const settings = get() as unknown as SettingsReach;
    const existing = settings.savedLayouts?.find((l) => l.id === id);
    if (!settings.setSavedLayouts || !existing) return false;

    // Same pair as saveCurrentLayoutAsPreset above — see the note there for why
    // an ephemeral surface must never reach a saved layout.
    const frozen = mergeStartupCommands(
      dropCodeContent(dropEphemeralSurfaces(freezeSurfaceCwds(active.splitTree))),
      existing.splitTree,
    );
    settings.setSavedLayouts(settings.savedLayouts!.map((l) => (l.id === id ? { ...l, splitTree: frozen } : l)));
    return true;
  },
});
