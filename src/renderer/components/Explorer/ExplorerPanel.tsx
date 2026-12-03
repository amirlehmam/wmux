import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../../store';
import { findLeaf, findSurfaceOwner } from '../../store/split-utils';
import { useT } from '../../i18n';
import {
  EXPLORER_MAX_ENTRIES,
  type ExplorerErrorCode, type ExplorerListResult,
} from '../../../shared/types';
import {
  flattenVisible, forgetTree, nextRefillPaths, pathRoot, pickRootSurface, pruneExpanded, recallTree,
  rememberTree, responseKey, toAbsolutePath, toRemotePath, toggleExpanded, treeCacheKey, usableSticky,
  type CachedTree, type ExplorerRow, type ExplorerTreeCache, type ExplorerTreeState, type StickyRoot,
} from './explorer-state';
import { explorerErrorKey } from './explorer-errors';
import { canDragOut, carriesFiles, dropTargetFor } from './explorer-transfer-state';
import { useExplorerTransfers } from './use-explorer-transfers';
import { ExplorerTransferBar } from './ExplorerTransferBar';
import { ExplorerTree } from './ExplorerTree';
import { openInPreviewTab } from './open-preview';
import { useExplorerDiff } from './use-explorer-diff';
import { statFor } from './explorer-diff';
import { openDiffView } from '../Diff/open-diff';
import { openGitView } from '../Git/open-git';
import '../../styles/explorer.css';
import type { PaneId, SurfaceId, WorkspaceId } from '../../../shared/types';

const MAX_ROOTS = 8;

interface ExplorerPanelProps {
  onClose: () => void;
  /** Focused pane id, lifted from App.tsx local state — not store state. */
  focusedPaneId: PaneId | null;
  workspaceId?: WorkspaceId;
  rootSurfaceId?: SurfaceId;
  docked?: boolean;
  onMoveToWorkspace?: (root: SurfaceId) => void;
  onMoveSide?: () => void;
  inSidebar?: boolean;
}

/** How long a drag rests on a closed folder before it opens. */
const DROP_EXPAND_MS = 700;

/** How often a pane that has not reported a cwd yet is asked about again. */
const NO_ROOT_RETRY_MS = 3000;

export function ExplorerPanel({ onClose, focusedPaneId, workspaceId, rootSurfaceId, docked,
  onMoveToWorkspace, onMoveSide, inSidebar }: ExplorerPanelProps): React.JSX.Element {
  const t = useT();
  const activeWorkspaceId = useStore((s) => workspaceId ?? s.activeWorkspaceId);
  const workspace = useStore((s) => s.workspaces.find((w) => w.id === (workspaceId ?? s.activeWorkspaceId)));
  const updateWorkspaceMetadata = useStore((s) => s.updateWorkspaceMetadata);

  // The root follows the FOCUSED PANE's TERMINAL, not the workspace and not
  // whatever tab happens to be active: the workspace cwd is last-reporter-wins
  // across every pane and would thrash, and the active tab is a markdown
  // preview the moment the user clicks a file in this very tree — see
  // pickRootSurface.
  //
  // Which terminal was last active per pane is remembered across renders, so a
  // pane with two shells in different directories goes back to the one the user
  // was actually in rather than to tab 0.
  const lastTerminalByPane = useRef<Map<PaneId, string>>(new Map());

  const focusedSurface = useMemo(() => {
    if (docked) {
      if (!workspace || !rootSurfaceId) return null;
      const owner = findSurfaceOwner([workspace], rootSurfaceId);
      return owner ? findLeaf(workspace.splitTree, owner.paneId)?.surfaces.find(
        (s) => s.id === rootSurfaceId && s.type === 'terminal') ?? null : null;
    }
    if (!workspace || !focusedPaneId) return null;
    const leaf = findLeaf(workspace.splitTree, focusedPaneId);
    if (!leaf) return null;
    return pickRootSurface(
      leaf.surfaces, leaf.activeSurfaceIndex, lastTerminalByPane.current.get(focusedPaneId) ?? null,
    );
  }, [workspace, focusedPaneId, rootSurfaceId, docked]);

  // A pane with no terminal at all (a markdown- or browser-only pane) has no
  // root to offer. Holding the last good one beats blanking the panel: the
  // user's browsing context survives a detour into such a pane.
  //
  // Both of these are refs read during THIS render and written after it: the
  // sticky value has to be usable on the same render that loses the terminal,
  // so the read cannot wait for an effect — but the write must, or the render
  // is impure and StrictMode's double-invoke records a pane visit twice.
  //
  // Scoped to ONE workspace, which is the whole reason it records a workspace
  // id it could otherwise infer. A detour into a terminal-less pane is a
  // detour within the user's current context; switching workspaces is not. A
  // globally sticky root let a markdown-only workspace B keep listing, and
  // revealing, workspace A's folder — and worse, a file clicked there was
  // opened in B while `codeRootSurfaceId` recorded A's terminal, persisting a
  // cross-workspace pointer into B's saved layout.
  const stickyRef = useRef<StickyRoot | null>(null);
  const liveRoot = focusedSurface?.currentCwd ?? focusedSurface?.cwd ?? '';
  const sticky = docked ? null : usableSticky(stickyRef.current, activeWorkspaceId);

  useEffect(() => {
    if (focusedPaneId && focusedSurface) {
      lastTerminalByPane.current.set(focusedPaneId, focusedSurface.id);
    }
    if (activeWorkspaceId && focusedSurface && liveRoot) {
      stickyRef.current = { workspaceId: activeWorkspaceId, surfaceId: focusedSurface.id, root: liveRoot };
    }
  }, [activeWorkspaceId, focusedPaneId, focusedSurface, liveRoot]);

  const surfaceId = (focusedSurface && liveRoot ? focusedSurface.id : sticky?.surfaceId) ?? null;
  // The cwd as REPORTED by the shell. Good enough to identify a fetch, and it
  // is what main resolves a root from — but never good enough to build a path
  // out of, which is what `absRoot` below is for.
  const root = (focusedSurface && liveRoot ? liveRoot : sticky?.root) ?? '';

  const [tree, setTree] = useState<ExplorerTreeState>({});
  const [error, setError] = useState<ExplorerErrorCode | null>(null);
  const [openError, setOpenError] = useState<ExplorerErrorCode | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  // The absolute, realpath'd root main actually listed, taken from the root
  // reply. Main already knows it; before this landed the renderer threw it away
  // and concatenated paths onto the reported cwd instead, which under Git Bash
  // produced `/c/Users/x/repo\README.md` — a string no Windows API accepts, so
  // opening, revealing and copying a path all failed silently.
  const [resolvedRoot, setResolvedRoot] = useState<string | null>(null);
  // The root listing came from a remote host over ssh. Taken from the same
  // reply as `resolvedRoot`, so no second mechanism has to know which
  // workspaces have a target: it decides which actions make sense (the shell
  // ones act on LOCAL paths), how a path is spelled, and whether the Diff tab
  // pins this root as if it were a local folder.
  const [rootRemote, setRootRemote] = useState(false);

  const absRoot = pathRoot(resolvedRoot, root);

  // Hidden-file visibility persists per workspace, for the same reason the
  // expansion does: it is part of the view the user arranged, and a remount —
  // a pane switch, a workspace reload — must not silently re-hide files they
  // asked to see. It reads straight off the workspace rather than mirroring
  // into local state, so there is one value and no resync effect.
  const showHidden = !!workspace?.explorerShowHidden;
  const toggleHidden = useCallback(() => {
    if (!activeWorkspaceId) return;
    updateWorkspaceMetadata(activeWorkspaceId, { explorerShowHidden: !showHidden });
  }, [activeWorkspaceId, showHidden, updateWorkspaceMetadata]);

  // ─── The loaded tree, cached per root ──────────────────────────────────────
  // `tree` used to be torn down and refetched on every pane switch while
  // `expanded` persisted, and the refetch is where the expansion was lost: a
  // child listing dropped as stale left its path marked in `requestedRef` and
  // was never asked for again, so the folder kept an open chevron with nothing
  // under it until the user collapsed and reopened it by hand.
  //
  // `liveRef` is the source of truth the cache is written from; `tree` and
  // `resolvedRoot` are its rendering mirrors, written at the same three places.
  // A ref rather than an effect over `tree`, because the commit right after a
  // pane switch still holds the OLD tree under the NEW cache key — an effect
  // there would file one pane's children under another pane's root.
  const liveRef = useRef<CachedTree>({ tree: {}, resolvedRoot: null });
  const cacheRef = useRef<ExplorerTreeCache>({});
  const cacheKey = treeCacheKey(root, showHidden);

  // Expansion is keyed off the RESOLVED root, so the two spellings of one
  // directory (a junction and its target, `/c/...` and `C:\...`) share a single
  // entry instead of fragmenting into two.
  const expandedByRoot = workspace?.explorerExpanded ?? {};
  const expanded = expandedByRoot[absRoot] ?? [];

  // Everything derived from a SUCCESSFUL root listing, cleared together. The
  // banner and the resolved root are both statements about one specific folder
  // — leaving either behind puts a stale "Showing the first 2000 entries" under
  // a different folder, or lets a click build a path from a root that is no
  // longer the one on screen.
  const resetRootState = useCallback(() => {
    setResolvedRoot(null);
    setRootRemote(false);
    setTruncated(false);
    setOpenError(null);
  }, []);

  // The current identity of this tree. A reply that no longer matches when it
  // lands is dropped — rapid pane switching would otherwise paint one pane's
  // children under another pane's tree.
  const currentKeyRef = useRef('');
  currentKeyRef.current = responseKey(surfaceId ?? '', root, String(showHidden));

  // A reply arrived for a tree that is no longer on screen.
  //
  // Superseded, NOT failed. The attempt record exists to stop a folder that
  // genuinely fails to list being re-queued every time `tree` changes identity
  // — it was never meant to make a dropped request unrecoverable, which is
  // exactly what left an expanded folder showing an open chevron over nothing
  // after a pane switch. Unmark, so the refill can ask again; the key guard
  // keeps this from unmarking a request some LATER pass has already re-issued.
  //
  // Returns whether the caller should stop. Extracted because BOTH the success
  // and the rejection path need it and had drifted into two copies of the same
  // six lines — the second of which is the one nobody would have remembered to
  // update.
  const dropIfStale = useCallback((relPath: string, key: string): boolean => {
    if (currentKeyRef.current === key) return false;
    if (relPath !== '' && requestedRef.current.key === key) {
      requestedRef.current.paths.delete(relPath);
    }
    return true;
  }, []);

  /** Fold one successful listing into the live tree and its cache entry. */
  const applyListing = useCallback((
    result: Extract<ExplorerListResult, { entries: unknown }>,
    relPath: string,
    callCacheKey: string,
  ) => {
    setError(null);
    liveRef.current = {
      tree: { ...liveRef.current.tree, [result.relPath]: result.entries },
      resolvedRoot: relPath === '' ? result.root : liveRef.current.resolvedRoot,
      remote: relPath === '' ? result.remote === true : liveRef.current.remote,
    };
    // Written under the key THIS call was made for — `treeCacheKey(root,
    // showHidden)` off the caller's own closure, never off a later render.
    cacheRef.current = rememberTree(cacheRef.current, callCacheKey, liveRef.current, MAX_ROOTS);
    if (relPath === '') {
      setTruncated(result.truncated);
      setResolvedRoot(result.root);
      setRootRemote(result.remote === true);
    }
    setTree(liveRef.current.tree);
  }, []);

  /** Blank the panel — only ever for a ROOT failure. */
  const failRoot = useCallback((code: ExplorerErrorCode) => {
    setError(code);
    liveRef.current = { tree: {}, resolvedRoot: null };
    setTree({});
    resetRootState();
  }, [resetRootState]);

  const fetchDir = useCallback(async (relPath: string) => {
    if (!surfaceId || !root) return;
    const key = currentKeyRef.current;
    const callCacheKey = treeCacheKey(root, showHidden);
    setLoading(true);
    try {
      const result: ExplorerListResult =
        await window.wmux.explorer.listDir(surfaceId, relPath, { showHidden });
      // Clear loading for THIS call unconditionally, even if stale. A stale
      // reply that skipped this would strand the spinner/empty-state forever
      // if the newer fetch then bailed at the guard above (no surfaceId/root)
      // and never started its own — nothing else would ever clear it.
      setLoading(false);
      if (dropIfStale(relPath, key)) return;
      if ('error' in result) {
        // A failure expanding one child leaves the rest of the tree on screen.
        if (relPath === '') failRoot(result.code);
        return;
      }
      applyListing(result, relPath, callCacheKey);
    } catch {
      // ipcRenderer.invoke rejected — main threw rather than returning a
      // structured ExplorerListError, so there is no `code` to branch on.
      // Fall back to the generic read_failed message rather than leaving an
      // unhandled rejection and a stuck spinner.
      setLoading(false);
      if (dropIfStale(relPath, key)) return;
      if (relPath === '') failRoot('read_failed');
    }
  }, [surfaceId, root, showHidden, dropIfStale, applyListing, failRoot]);

  // Which expanded folders have already been asked for under the CURRENT tree
  // identity. Not a cache — `tree` is that — but a record of attempts, so a
  // folder that fails to list (deleted since it was expanded, or permission
  // denied) is asked for once per reload instead of being re-queued every time
  // some other fetch lands and gives `tree` a new identity.
  const requestedRef = useRef<{ key: string; paths: Set<string> }>({ key: '', paths: new Set() });

  // Drop everything derived from the old tree and ask for the root again.
  // Clearing the attempt record is part of it: a Refresh under an unchanged
  // key must be allowed to retry the very folders that just failed, which is
  // most of what the user is pressing the button for.
  // Refresh means "go and look again", so it drops this root's cache entry
  // first — otherwise the button could serve the user the very tree they are
  // asking to have re-read.
  // The +N/-N column and the agent dots. Passed `absRoot` — the realpath'd
  // spelling main listed — and not `root`, because the hook relativises
  // absolute paths out of hook payloads against it, and the reported cwd can be
  // a Git Bash `/c/...` string that no absolute Windows path will ever prefix.
  const diff = useExplorerDiff(surfaceId, absRoot, true);

  // The drop handling further down reloads the tree when a copy ends; it lives after `rows`.
  const reloadRef = useRef<() => void>(() => undefined);
  const reloadTree = useCallback(() => {
    cacheRef.current = forgetTree(cacheRef.current, cacheKey);
    requestedRef.current = { key: '', paths: new Set() };
    liveRef.current = { tree: {}, resolvedRoot: null };
    setTree({});
    setError(null);
    resetRootState();
    if (surfaceId && root) void fetchDir('');
    // The button means "go and look again", and the numbers are part of what
    // the user is looking at. Refreshing the tree while leaving a stale column
    // beside it is the shape of bug the two-sources rule exists to avoid.
    diff.refresh();
  }, [cacheKey, surfaceId, root, fetchDir, resetRootState, diff]);

  reloadRef.current = reloadTree;

  // Re-root whenever the focused pane, its cwd, or the hidden filter changes.
  //
  // NOT a reload: seed from the per-root cache, then revalidate the root in the
  // background. A hit restores the loaded children AND the resolved root in one
  // commit, so the expansions persisted under that root are on screen
  // immediately with no child fetching at all — and a fetch that is never
  // issued cannot be dropped. Two panes sitting in the same directory share one
  // entry (the key is the cwd, not the surface), so switching between them is
  // now free rather than a full re-listing.
  useEffect(() => {
    setSelected(null);
    liveRef.current = recallTree(cacheRef.current, cacheKey) ?? { tree: {}, resolvedRoot: null };
    requestedRef.current = { key: '', paths: new Set() };
    setTree(liveRef.current.tree);
    setResolvedRoot(liveRef.current.resolvedRoot);
    setRootRemote(liveRef.current.remote === true);
    setError(null);
    setOpenError(null);
    setTruncated(false);
    if (surfaceId && root) void fetchDir('');
  }, [surfaceId, root, cacheKey, fetchDir]);

  // `no_root` is "main has not been told this pane's cwd yet", and that is not
  // permanent: a pane restored after a wmux restart (a devcontainer shell, say)
  // reports its cwd only when its shell next speaks, which can be well after
  // this panel first asked. Nothing re-fetches when that report lands, so
  // without this the error stays on screen until the user presses Refresh.
  // Poll gently, only while this exact error is showing and the panel is
  // mounted; any other outcome clears `error` or changes it and stops the loop.
  // `noRootTries` is what re-arms it: a retry that is told `no_root` again sets
  // the same `error`, which alone would not re-run this effect.
  const [noRootTries, setNoRootTries] = useState(0);
  useEffect(() => {
    if (error !== 'no_root' || !surfaceId || !root) { setNoRootTries(0); return; }
    const timer = setTimeout(() => {
      setNoRootTries((n) => n + 1);
      void fetchDir('');
    }, NO_ROOT_RETRY_MS);
    return () => clearTimeout(timer);
  }, [error, noRootTries, surfaceId, root, fetchDir]);

  // `expanded` is PERSISTED per root and `tree` is not, so the two start out
  // disagreeing after every reload — and an expanded folder with no entry in
  // `tree` renders as an open chevron with nothing beneath it. Refresh made
  // that permanent: it cleared `tree`, re-fetched only the root, and left every
  // folder the user had opened looking empty until they collapsed and reopened
  // it by hand.
  //
  // So the fetching lives HERE, driven by the gap between the two, rather than
  // in the toggle handler. Expanding a folder writes `expanded` and this effect
  // notices; a reload clears `tree` and it notices that too. One rule, and the
  // two states cannot drift apart again.
  useEffect(() => {
    if (!surfaceId || !root) return;
    // Not until the ROOT has listed. Run in parallel with it, a child that
    // succeeds while the root fails takes fetchDir's success path, clears
    // `error`, and writes its entries under a tree that has no root — so a real
    // root failure (denied, deleted, a transient IPC error) is replaced on
    // screen by an empty tree that explains nothing. Children exist only
    // beneath a root that listed.
    if (!tree['']) return;
    const key = responseKey(surfaceId, root, String(showHidden));
    if (requestedRef.current.key !== key) requestedRef.current = { key, paths: new Set() };
    for (const relPath of nextRefillPaths(tree, expanded, requestedRef.current.paths)) {
      requestedRef.current.paths.add(relPath);
      void fetchDir(relPath);
    }
  }, [expanded, tree, surfaceId, root, showHidden, fetchDir]);

  const handleToggleDir = useCallback((relPath: string) => {
    if (!activeWorkspaceId) return;
    const next = toggleExpanded(expanded, relPath);
    // Re-opening a folder is a RETRY. The attempt record exists to stop the
    // effect re-queueing a failed listing every time `tree` changes identity,
    // not to make a failure permanent — and when the fetch lived in this
    // handler, clicking the folder again always tried again. Without this,
    // a folder that failed once (a network share that blinked, a transient
    // denial) stays empty until the whole tree is refreshed.
    if (next.includes(relPath)) requestedRef.current.paths.delete(relPath);
    const map = pruneExpanded({ ...expandedByRoot, [absRoot]: next }, absRoot, MAX_ROOTS);
    updateWorkspaceMetadata(activeWorkspaceId, { explorerExpanded: map });
  }, [activeWorkspaceId, expanded, expandedByRoot, absRoot, updateWorkspaceMetadata]);

  const rows = useMemo(() => flattenVisible(tree, expanded), [tree, expanded]);

  // ─── Dropping files in ──────────────────────────────────────────────────────
  // Files dragged from outside the window are copied into the folder under the
  // cursor (a file row means the folder holding it, anywhere else the root).
  // Main does the copying in the background and reports progress; this only
  // names the destination, shows where a drop would land, and reloads the tree
  // when a copy of THIS pane's folder ends.
  const transfers = useExplorerTransfers(surfaceId, (job) => {
    // A file leaving the folder changes nothing in it.
    if (job.surfaceId === surfaceId && job.direction !== 'out') reloadRef.current();
  });
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const dropEnabled = !!surfaceId && !error;
  const rowsByRelPath = useMemo(() => new Map(rows.map((row) => [row.relPath, row])), [rows]);
  const dropDestination = useCallback((e: React.DragEvent): string => {
    const holder = (e.target as HTMLElement | null)?.closest?.('[data-relpath]');
    const relPath = holder?.getAttribute('data-relpath');
    return dropTargetFor(relPath == null ? null : rowsByRelPath.get(relPath) ?? null);
  }, [rowsByRelPath]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    // Tabs and workspaces drag with their own types and no `Files`: not ours.
    if (!carriesFiles(e.dataTransfer?.types)) return;
    // Always claimed, so the window never opens a dropped file as a page.
    e.preventDefault();
    e.dataTransfer.dropEffect = dropEnabled ? 'copy' : 'none';
    if (!dropEnabled) return;
    const destination = dropDestination(e);
    setDropTarget((current) => (current === destination ? current : destination));
  }, [dropEnabled, dropDestination]);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTarget(null);
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    if (!carriesFiles(e.dataTransfer?.types)) return;
    e.preventDefault();
    setDropTarget(null);
    if (!dropEnabled) return;
    transfers.start(dropDestination(e), Array.from(e.dataTransfer.files));
  }, [dropEnabled, dropDestination, transfers]);

  // ─── Dragging entries out ───────────────────────────────────────────────────
  // The OS drags files that exist on this machine, so the browser's own drag is cancelled here and main is
  // asked to start the OS one (it names the file from the surface and the relative path; this sends nothing
  // else). A Windows or WSL entry is already a file. An ssh file is not: the drag starts its fetch into a
  // private copy and the bar shows it; if the button is still held when the file arrives the drag begins
  // there and then, and if it was let go the next drag goes out at once.
  const dragOut = useMemo(() => (surfaceId && !error ? {
    canDrag: (row: ExplorerRow) => canDragOut(row, rootRemote),
    onDragStart: (row: ExplorerRow, e: React.DragEvent) => {
      e.preventDefault();
      const drag = window.wmux?.explorer?.drag;
      if (!drag) {
        // A preload built before this existed (`npm run dev` does not rebuild main or preload): say so
        // rather than leave a drag that silently does nothing.
        console.warn('[explorer] dragging out needs a current preload: run `npm run build:main` and restart');
        return;
      }
      // An ssh file may have to be fetched first: while it is, the drag begins by itself if the button is still
      // down when the file arrives, so say when it is let go.
      if (rootRemote) window.addEventListener('mouseup', () => drag.release(), { once: true, capture: true });
      drag.start(surfaceId, row.relPath);
    },
  } : undefined), [surfaceId, error, rootRemote]);

  // "Download to…": main asks for the folder in the system's dialog and copies the file there behind the bar.
  const downloadTo = useCallback((relPath: string) => {
    if (!surfaceId) return;
    void window.wmux?.explorer?.download?.(surfaceId, relPath).then((result: { error?: string; code?: ExplorerErrorCode }) => {
      if (result && 'error' in result && result.code) setOpenError(result.code);
    });
  }, [surfaceId]);

  // Hovering a closed folder opens it, so a drop can go to something below it.
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  useEffect(() => {
    if (!dropTarget) return undefined;
    const timer = setTimeout(() => {
      const row = rowsRef.current.find((candidate) => candidate.relPath === dropTarget);
      if (row && row.entry.kind === 'dir' && !row.expanded) handleToggleDir(row.relPath);
    }, DROP_EXPAND_MS);
    return () => clearTimeout(timer);
  }, [dropTarget, handleToggleDir]);

  // The tree's relPath is POSIX; the backing path the markdown surface saves
  // and reveals with must be a real Windows path — built from `absRoot`, never
  // from the reported cwd.
  const absolutePathOf = useCallback(
    (relPath: string) => (rootRemote ? toRemotePath(absRoot, relPath) : toAbsolutePath(absRoot, relPath)),
    [absRoot, rootRemote],
  );

  const handleActivate = useCallback((row: ExplorerRow, opts: { keep: boolean }) => {
    // No `focusedPaneId` bail: openInPreviewTab falls back to the workspace's
    // first pane when the id does not resolve, and dropping the click here
    // meant that recovery path could never run.
    if (!activeWorkspaceId || !absRoot) return;
    const absolute = absolutePathOf(row.relPath);
    setOpenError(null);
    // No `void`: the two-argument `.then` below already handles rejection, so
    // the promise is not floating and the marker was only ever decorative.
    openInPreviewTab(
      activeWorkspaceId, focusedPaneId ?? ('' as PaneId), absolute, row.entry.name,
      // surfaceId + relPath are what a code read is addressed by — the panel is
      // the only place that holds both, and main will not accept an absolute
      // path from here.
      { ...opts, surfaceId: (surfaceId ?? undefined) as SurfaceId | undefined, relPath: row.relPath },
    ).then(setOpenError, () => setOpenError('read_failed'));
  }, [activeWorkspaceId, focusedPaneId, surfaceId, absRoot, absolutePathOf]);

  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; row: ExplorerRow } | null>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);

  const handleContextMenu = useCallback((row: ExplorerRow, event: React.MouseEvent) => {
    setContextMenu({ x: event.clientX, y: event.clientY, row });
  }, []);

  const closeContextMenu = useCallback(() => setContextMenu(null), []);

  useEffect(() => {
    if (!contextMenu) return;
    const handleKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') closeContextMenu(); };
    const handleMouseDown = (e: MouseEvent) => {
      if (contextMenuRef.current && !contextMenuRef.current.contains(e.target as Node)) closeContextMenu();
    };
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handleMouseDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handleMouseDown);
    };
  }, [contextMenu, closeContextMenu]);

  const copyPath = useCallback((relPath: string) => {
    // Optional all the way down, so this can legitimately be `undefined` rather
    // than a promise — hence `?.catch` and not `.catch`. A clipboard write that
    // fails is not worth surfacing: the user sees nothing pasted and retries.
    window.wmux?.clipboard?.writeText?.(absolutePathOf(relPath))?.catch(() => { /* ignore */ });
  }, [absolutePathOf]);

  // Reveal / open-in-app go through the EXPLORER's own jailed channels, not
  // `markdown.*`: those are gated main-side on the markdown extension
  // whitelist, so every ordinary source file the tree offers came back
  // `unsupported_type` and the click did nothing at all. Main answers in
  // ExplorerErrorCode, and a refusal is shown under the tree rather than
  // discarded — a silently dropped shell action is indistinguishable from a
  // dead menu item.
  const runShellAction = useCallback((
    action: 'reveal' | 'openInApp',
    relPath: string,
  ) => {
    if (!surfaceId) { setOpenError('no_root'); return; }
    setOpenError(null);
    // No `void` — the second `.then` argument below is the rejection handler.
    window.wmux.explorer[action](surfaceId, relPath).then(
      (res: { code?: ExplorerErrorCode } | null) => {
        if (res && 'error' in res) setOpenError(res.code ?? 'read_failed');
      },
      () => setOpenError('read_failed'),
    );
  }, [surfaceId]);

  // Open (or focus) the Diff view for THIS root, optionally on one file (#325).
  // `absRoot` rather than the reported cwd: it is what the +N/-N column was
  // computed against, so the tab lists exactly the files the tree marked.
  // A folder row opens the view unselected — it has no single file to show.
  const viewChanges = useCallback((row: ExplorerRow | null) => {
    if (!activeWorkspaceId || !absRoot) return;
    const file = row && row.entry.kind === 'file' ? row.relPath : null;
    // A remote root is not a local folder: the tab is opened without pinning it,
    // and main answers it from the workspace's ssh target.
    openDiffView(useStore.getState(), activeWorkspaceId, focusedPaneId, absRoot, file, { remote: rootRemote });
  }, [activeWorkspaceId, focusedPaneId, absRoot, rootRemote]);

  const rootLabel = absRoot ? (absRoot.split(/[\\/]/).filter(Boolean).pop() ?? absRoot) : '';

  return (
    <div className="explorer-panel">
      <div className="explorer-panel__header">
        <span className="explorer-panel__root" title={absRoot}>
          {rootLabel || t('explorer.title', 'Explorer')}
        </span>
        {(onMoveToWorkspace || onMoveSide) && (
          <select className="explorer-panel__placement" value="" aria-label={t('panel.move', 'Move panel')}
            title={t('panel.move', 'Move panel')} onChange={(event) => {
              if (event.target.value === 'workspace' && surfaceId) onMoveToWorkspace?.(surfaceId as SurfaceId);
              if (event.target.value === 'side') onMoveSide?.();
            }}>
            <option value="" disabled>↗</option>
            {onMoveToWorkspace && <option value="workspace" disabled={!surfaceId}>{t('panel.workspace', 'Move into workspace')}</option>}
            {onMoveSide && <option value="side">{inSidebar ? t('panel.right', 'Move to right panel') : t('panel.sidebar', 'Move below workspaces')}</option>}
          </select>
        )}
        <button
          className="explorer-panel__action"
          title={t('explorer.refresh', 'Refresh')}
          onClick={reloadTree}
        >{'↻'}</button>
        {diff.baseline === 'git' && activeWorkspaceId && (
          <button
            className="explorer-panel__action"
            title={t('shortcutAction.openGitPanel', 'Open Git view')}
            onClick={() => openGitView(useStore.getState(), activeWorkspaceId, focusedPaneId)}
          >{'⑂'}</button>
        )}
        <button
          className="explorer-panel__action"
          title={showHidden
            ? t('explorer.hideHidden', 'Hide hidden files')
            : t('explorer.showHidden', 'Show hidden files')}
          onClick={toggleHidden}
        >{showHidden ? '◉' : '○'}</button>
        <button
          className="explorer-panel__action"
          title={t('explorer.close', 'Close explorer')}
          onClick={onClose}
        >{'×'}</button>
      </div>
      {/* The totals bar, present only when something has actually changed —
          an unchanged tree gets no bar rather than a row of zeroes.

          It carries the baseline label because the two backends answer
          genuinely different questions: in a repo these numbers are everything
          uncommitted, and outside one they are everything since wmux started.
          A column of numbers that silently means one or the other is a column
          the user cannot act on. */}
      {diff.total.files > 0 && (
        <button
          type="button"
          className="explorer-panel__diffbar"
          title={t('shortcutAction.openDiffPanel', 'Open diff panel')}
          onClick={() => viewChanges(null)}
        >
          <span className="explorer-panel__diffbar-count">
            {t('explorer.changedFiles', '{count} changed')
              .replace('{count}', String(diff.total.files))}
          </span>
          <span className="explorer-row__diff">
            {diff.total.additions > 0 && (
              <span className="explorer-row__diff-add">+{diff.total.additions}</span>
            )}
            {diff.total.deletions > 0 && (
              <span className="explorer-row__diff-del">-{diff.total.deletions}</span>
            )}
          </span>
          <span
            className="explorer-panel__diffbar-baseline"
            title={diff.baseline === 'git'
              ? t('explorer.baselineGitHint', 'Compared against the last commit (git HEAD)')
              : t('explorer.baselineSnapshotHint', 'Compared against this folder when the session started')}
          >
            {diff.baseline === 'git'
              ? t('explorer.baselineGit', 'vs HEAD')
              : t('explorer.baselineSnapshot', 'this session')}
          </span>
        </button>
      )}
      <div
        className={`explorer-panel__body${dropTarget === '' ? ' explorer-panel__body--drop' : ''}`}
        onDragEnter={handleDragOver}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {error && (
          <div className="explorer-panel__message">{t(explorerErrorKey(error), error)}</div>
        )}
        {!error && rows.length === 0 && !loading && (
          <div className="explorer-panel__message">{t('explorer.empty', 'This folder is empty')}</div>
        )}
        {!error && (
          <ExplorerTree
            rows={rows}
            selectedRelPath={selected}
            onToggleDir={handleToggleDir}
            onSelect={(row) => setSelected(row.relPath)}
            onActivate={handleActivate}
            onContextMenu={handleContextMenu}
            diffStats={diff.stats}
            touched={diff.touched}
            onViewChanges={viewChanges}
            viewChangesLabel={t('explorer.viewChanges', 'View changes')}
            dropTarget={dropTarget}
            dragOut={dragOut}
          />
        )}
        {truncated && (
          <div className="explorer-panel__message">
            {t('explorer.truncated', 'Showing the first {count} entries')
              .replace('{count}', String(EXPLORER_MAX_ENTRIES))}
          </div>
        )}
        {/* A FAILED OPEN, not a failed listing: it sits under the tree and
            leaves the rows on screen, because the folder is still readable —
            it is one file that could not be shown. Blanking the panel the way
            `error` does would throw away the tree the user is browsing. */}
        {openError && (
          <div className="explorer-panel__message">
            {t(explorerErrorKey(openError), openError)}
          </div>
        )}
      </div>
      <ExplorerTransferBar
        jobs={transfers.jobs}
        onCancel={transfers.cancel}
        onResolve={transfers.resolve}
        onDismiss={transfers.dismiss}
      />
      {contextMenu && (
        <div
          ref={contextMenuRef}
          className="ctx-menu"
          role="menu"
          style={{ position: 'fixed', left: contextMenu.x, top: contextMenu.y }}
        >
          <div
            className="ctx-menu__item"
            role="menuitem"
            onClick={() => { copyPath(contextMenu.row.relPath); closeContextMenu(); }}
          >
            {t('explorer.copyPath', 'Copy path')}
          </div>
          {/* Only on a row the diff actually lists — a "View changes" that
              opens an empty diff is a dead menu item by another name. */}
          {contextMenu.row.entry.kind === 'file' && statFor(diff.stats, contextMenu.row.relPath) && (
            <div
              className="ctx-menu__item"
              role="menuitem"
              onClick={() => { viewChanges(contextMenu.row); closeContextMenu(); }}
            >
              {t('explorer.viewChanges', 'View changes')}
            </div>
          )}
          {/* Enabled for EVERY entry — folders and binaries included. Reveal
              only selects the item in Explorer, and "open in the default app"
              is the one action that is MORE useful on a file wmux cannot
              render itself. `viewable` means "wmux can show this as text",
              which was never the right question for either.
              Neither is offered for a remote host: both act on LOCAL paths.
              Main refuses them with `remote` regardless; this only stops the
              UI from offering what cannot work. */}
          {/* A file of an ssh workspace is not on this machine, so Reveal and Open act on nothing. This is what
              takes their place: pick a folder, and the file is copied there behind the progress bar. */}
          {rootRemote && contextMenu.row.entry.kind === 'file' && (
            <div
              className="ctx-menu__item"
              role="menuitem"
              onClick={() => { downloadTo(contextMenu.row.relPath); closeContextMenu(); }}
            >
              {t('explorer.downloadTo', 'Download to…')}
            </div>
          )}
          {!rootRemote && (
            <div
              className="ctx-menu__item"
              role="menuitem"
              onClick={() => { runShellAction('reveal', contextMenu.row.relPath); closeContextMenu(); }}
            >
              {t('explorer.reveal', 'Reveal in File Explorer')}
            </div>
          )}
          {!rootRemote && (
            <div
              className="ctx-menu__item"
              role="menuitem"
              onClick={() => { runShellAction('openInApp', contextMenu.row.relPath); closeContextMenu(); }}
            >
              {t('explorer.openInApp', 'Open in default app')}
            </div>
          )}
          {!contextMenu.row.entry.viewable && contextMenu.row.entry.kind === 'file' && (
            <div className="explorer-panel__ctx-hint">
              {t('explorer.notViewable', 'wmux can only open text files')}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
