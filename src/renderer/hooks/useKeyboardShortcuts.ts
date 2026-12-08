import { useEffect, useRef } from 'react';
import { useStore } from '../store';
import { ShortcutBinding, ShortcutAction } from '../store/settings-slice';
import { activeTerminalShell, splitNode, removeLeaf, getAllPaneIds, findLeaf, adjustPaneRatio } from '../store/split-utils';
import { rollupAgents } from '../store/agent-rollup';
import { focusAgentTarget } from '../store/focus-agent';
import { PaneId, SplitNode } from '../../shared/types';
import { trimTrailingWhitespace } from '../utils/copy-text';
import { GLOBAL_IN_EDITOR, GLOBAL_IN_PAGE, IGNORES_KEY_REPEAT, isEditableTarget } from './shortcut-target';
import { paneOfGuest } from '../utils/guest-pane';
import type { GuestKey } from '../../shared/guest-key';
import { matchIndexShortcut, resolveIndexTarget } from '../utils/index-shortcuts';
import { isSafeToIntercept } from '../utils/shortcut-binding';
import { followOutputFor, togglePinnedPromptFor, togglePromptOutlineFor } from '../store/prompt-actions';
import { openGitView } from '../components/Git/open-git';
import { v4 as uuid } from 'uuid';
import { useT } from '../i18n';
import { lockAppNow } from '../utils/app-lock';

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Unshifted character for each punctuation key, by physical code.
 *
 * Only consulted when the direct e.key comparison already failed AND Shift is
 * held, so a non-US layout is unaffected: there the recorder stored whatever
 * e.key produced, and that matches directly. This exists to rescue the
 * US-layout surface-cycling defaults shipped through 2.13.x (`Ctrl+Shift+[` /
 * `Ctrl+Shift+]`, replaced by Ctrl+Tab in #249 but still held by anyone who
 * chose them), which are written as the unshifted character but can only ever
 * arrive as the shifted one.
 */
const UNSHIFTED_BY_CODE: Readonly<Record<string, string>> = {
  BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'",
  Comma: ',', Period: '.', Slash: '/', Backquote: '`',
  Minus: '-', Equal: '=', Backslash: '\\',
};

export function matchesBinding(
  e: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'shiftKey' | 'altKey'>,
  binding: ShortcutBinding,
): boolean {
  if (!binding.key) return false;
  // Case-insensitive compare for single-letter keys: Shift uppercases e.key on Windows,
  // but bindings are stored lowercase. Without toLowerCase, Ctrl+Shift+letter combos
  // never match (e.g. Ctrl+Shift+N fires with e.key='N' vs binding.key='n').
  const eventKey = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const bindingKey = binding.key.length === 1 ? binding.key.toLowerCase() : binding.key;
  // toLowerCase covers Shift on a LETTER ('N' -> 'n'). It does nothing for
  // punctuation, where Shift produces a different character entirely: Ctrl+
  // Shift+] arrives as e.key '}' while DEFAULT_SHORTCUTS stores ']', so
  // nextSurface/prevSurface could never fire. Fall back to the physical key,
  // the same way isLetterKey does in ./terminal-keys — e.code is stable under
  // Shift, so BracketRight identifies ']' whether it produced ']' or '}'.
  const keyMatch = eventKey === bindingKey
    || (e.shiftKey && bindingKey.length === 1 && UNSHIFTED_BY_CODE[e.code] === bindingKey);
  const ctrlMatch = !!binding.ctrl === e.ctrlKey;
  const shiftMatch = !!binding.shift === e.shiftKey;
  const altMatch = !!binding.alt === e.altKey;
  return keyMatch && ctrlMatch && shiftMatch && altMatch;
}

/**
 * The action a key forwarded from a browser pane's page should run, or null.
 *
 * Decided by the first of the user's bindings the key matches: when that
 * action is not GLOBAL_IN_PAGE the key stays with the page, even if a later
 * binding would also match, exactly as the document-level handler stops at
 * the first match. An auto-repeat never answers, so a held Ctrl+W closes one
 * tab, not one per repeat.
 */
export function guestShortcutAction(
  key: GuestKey,
  shortcuts: Readonly<Record<ShortcutAction, ShortcutBinding>>,
): ShortcutAction | null {
  if (key.repeat) return null;
  for (const [action, binding] of Object.entries(shortcuts) as [ShortcutAction, ShortcutBinding][]) {
    if (!matchesBinding(key, binding)) continue;
    return GLOBAL_IN_PAGE.has(action) ? action : null;
  }
  return null;
}

// ─── Spatial pane navigation ─────────────────────────────────────────────────

interface PaneRect {
  paneId: PaneId;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Compute approximate fractional rectangles for all panes from the split tree */
function computePaneRects(tree: SplitNode): PaneRect[] {
  const rects: PaneRect[] = [];

  function walk(node: SplitNode, x: number, y: number, w: number, h: number) {
    if (node.type === 'leaf') {
      rects.push({ paneId: node.paneId, x, y, w, h });
      return;
    }
    const { ratio, direction, children } = node;
    if (direction === 'horizontal') {
      walk(children[0], x, y, w * ratio, h);
      walk(children[1], x + w * ratio, y, w * (1 - ratio), h);
    } else {
      walk(children[0], x, y, w, h * ratio);
      walk(children[1], x, y + h * ratio, w, h * (1 - ratio));
    }
  }

  walk(tree, 0, 0, 1, 1);
  return rects;
}

function findAdjacentPane(
  tree: SplitNode,
  currentPaneId: PaneId,
  direction: 'left' | 'right' | 'up' | 'down',
): PaneId | null {
  const rects = computePaneRects(tree);
  const current = rects.find((r) => r.paneId === currentPaneId);
  if (!current) return null;

  const cx = current.x + current.w / 2;
  const cy = current.y + current.h / 2;
  const eps = 0.001;

  let candidates: PaneRect[];
  switch (direction) {
    case 'left':
      candidates = rects.filter((r) => r.paneId !== currentPaneId && r.x + r.w <= current.x + eps);
      break;
    case 'right':
      candidates = rects.filter((r) => r.paneId !== currentPaneId && r.x >= current.x + current.w - eps);
      break;
    case 'up':
      candidates = rects.filter((r) => r.paneId !== currentPaneId && r.y + r.h <= current.y + eps);
      break;
    case 'down':
      candidates = rects.filter((r) => r.paneId !== currentPaneId && r.y >= current.y + current.h - eps);
      break;
  }

  if (candidates.length === 0) return null;

  // Pick closest by center-to-center distance
  candidates.sort((a, b) => {
    const distA = Math.hypot(a.x + a.w / 2 - cx, a.y + a.h / 2 - cy);
    const distB = Math.hypot(b.x + b.w / 2 - cx, b.y + b.h / 2 - cy);
    return distA - distB;
  });

  return candidates[0].paneId;
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

export function useKeyboardShortcuts(
  focusedPaneId: PaneId | null,
  onOpenSettings?: (open: boolean) => void,
  onToggleBrowser?: () => void,
  onToggleNotifications?: () => void,
  onFocusPane?: (paneId: PaneId) => void,
  onToggleZoom?: () => void,
  onToggleExplorer?: () => void,
  /** Zoom one pane (#420): deltaY < 0 in, > 0 out, 0 resets. */
  onPaneZoom?: (paneId: PaneId, deltaY: number) => void,
): void {
  const {
    shortcuts,
    keyboardPrefs,
    workspaces,
    activeWorkspaceId,
    createWorkspace,
    requestCloseWorkspace,
    selectWorkspace,
    updateSplitTree,
    toggleSidebar,
    addSurface,
    nextSurface,
    prevSurface,
    closeSurface,
    requestCloseSurface,
  } = useStore();
  const t = useT();
  const pendingGuestKey = useRef<{ paneId: PaneId; key: GuestKey; at: number } | null>(null);

  useEffect(() => {
    // ── Shared action helpers (kept small so each stays well under Sonar's
    //    cognitive-complexity budget; the dispatch table below maps actions to
    //    these instead of one giant switch). ──────────────────────────────────
    const activeWs = () => useStore.getState().workspaces.find((w) => w.id === activeWorkspaceId);

    const doSplit = (type: 'terminal' | 'browser', dir: 'horizontal' | 'vertical') => {
      if (!activeWorkspaceId || !focusedPaneId) return;
      const ws = activeWs();
      if (!ws) return;
      const newPaneId = `pane-${uuid()}` as PaneId;
      const newTree = splitNode(ws.splitTree, focusedPaneId, newPaneId, type, dir,
        activeTerminalShell(findLeaf(ws.splitTree, focusedPaneId)));
      // splitNode hands back the SAME tree when the target is not in it; focusing
      // newPaneId then would point focus at a pane that does not exist, and the
      // fallback effect in App only re-runs on a tree change, so nothing repairs it.
      if (newTree === ws.splitTree) return;
      updateSplitTree(activeWorkspaceId, newTree);
      // The pane the user just asked for is the one they mean to type into.
      onFocusPane?.(newPaneId);
    };

    const doFocus = (dir: 'left' | 'right' | 'up' | 'down') => {
      if (!activeWorkspaceId || !focusedPaneId) return;
      const ws = activeWs();
      if (!ws) return;
      const target = findAdjacentPane(ws.splitTree, focusedPaneId, dir);
      if (target) onFocusPane?.(target);
    };

    // Move the divider adjacent to the focused pane (issue #64 keyboard resize).
    const doResize = (orientation: 'horizontal' | 'vertical', delta: number) => {
      if (!activeWorkspaceId || !focusedPaneId) return;
      const ws = activeWs();
      if (!ws) return;
      const newTree = adjustPaneRatio(ws.splitTree, focusedPaneId, orientation, delta);
      if (newTree !== ws.splitTree) updateSplitTree(activeWorkspaceId, newTree);
    };

    const cycleWorkspace = (dir: 1 | -1) => {
      if (workspaces.length === 0 || !activeWorkspaceId) return;
      const idx = workspaces.findIndex((w) => w.id === activeWorkspaceId);
      const nextIdx = (idx + dir + workspaces.length) % workspaces.length;
      selectWorkspace(workspaces[nextIdx].id);
    };

    const closeFocusedSurfaceOrPane = () => {
      if (!activeWorkspaceId || !focusedPaneId) return;
      const ws = activeWs();
      if (!ws) return;
      const leaf = findLeaf(ws.splitTree, focusedPaneId);
      const activeSurface = leaf?.surfaces[leaf.activeSurfaceIndex];
      if (activeSurface) {
        // Close the active surface; if it's the last, closeSurface removes the
        // pane. Via requestCloseSurface so unsaved markdown edits confirm first.
        requestCloseSurface(activeWorkspaceId, focusedPaneId, activeSurface.id);
        return;
      }
      // Fallback: no surfaces — remove the pane directly (guard: keep last pane).
      if (getAllPaneIds(ws.splitTree).length <= 1) return;
      const newTree = removeLeaf(ws.splitTree, focusedPaneId);
      if (newTree) updateSplitTree(activeWorkspaceId, newTree);
    };

    const jumpToUnread = () => {
      const state = useStore.getState();
      const unread = state.notifications.find((n) => !n.read);
      if (!unread) return;
      state.selectWorkspace(unread.workspaceId);
      const ws = state.workspaces.find((w) => w.id === unread.workspaceId);
      for (const pid of ws ? getAllPaneIds(ws.splitTree) : []) {
        const leaf = findLeaf(ws!.splitTree, pid);
        const surfIdx = leaf ? leaf.surfaces.findIndex((s) => s.id === unread.surfaceId) : -1;
        if (surfIdx !== -1) {
          state.selectSurface(unread.workspaceId, pid, surfIdx);
          onFocusPane?.(pid);
          break;
        }
      }
      state.markRead(unread.surfaceId);
    };

    /**
     * Go to the agent that has been waiting longest — and on a second press, to
     * the next one.
     *
     * Cycling matters more than it looks: with three blocked agents, a jump
     * that always lands on the same one is useless the moment you answer it,
     * because the answer does NOT clear `blocked` (the agent must confirm), so
     * the pane you just dealt with stays top of the queue for a beat and eats
     * every further press. Skipping past the pane already focused sidesteps
     * that without wmux having to guess whether the answer took.
     */
    const jumpToBlocked = () => {
      const state = useStore.getState();
      const { blocked } = rollupAgents(state.workspaces, state.agentStates, Date.now(), state.agentIdentities, state.agentDetections);
      if (blocked.length === 0) return;

      const currentIdx = blocked.findIndex((e) => e.paneId === focusedPaneId);
      const next = blocked[(currentIdx + 1) % blocked.length];
      const paneId = focusAgentTarget(
        { workspaces: state.workspaces, selectWorkspace: state.selectWorkspace, selectSurface: state.selectSurface },
        next,
      );
      if (paneId) onFocusPane?.(paneId);
    };

    const copySelection = () => {
      // Same line-end trim as the terminal Ctrl+C path (issue #102) — DOM
      // selections over xterm rows carry the same ConPTY padding spaces.
      const selection = window.getSelection()?.toString();
      if (selection) navigator.clipboard.writeText(trimTrailingWhitespace(selection));
    };

    const pasteIntoFocusedTerminal = () => {
      if (!focusedPaneId || !activeWorkspaceId) return;
      const ws = activeWs();
      const leaf = ws ? findLeaf(ws.splitTree, focusedPaneId) : undefined;
      const activeSurf = leaf?.surfaces[leaf.activeSurfaceIndex];
      // Delegate to the focused terminal (see TerminalPane) instead of reading the
      // clipboard here: navigator.clipboard.readText() garbles non-UTF-8 Windows
      // formats and a raw pty.write strips bracketed-paste markers.
      if (activeSurf?.type === 'terminal') {
        document.dispatchEvent(new CustomEvent('wmux:paste-terminal', { detail: { surfaceId: activeSurf.id } }));
      }
    };

    // Force the focused terminal back into a usable state (issue #175). Same
    // delegation shape as paste, and for the same reason: the fix belongs to
    // the xterm instance, which only useTerminal holds a reference to.
    const resetFocusedTerminal = () => {
      if (!focusedPaneId || !activeWorkspaceId) return;
      const ws = activeWs();
      const leaf = ws ? findLeaf(ws.splitTree, focusedPaneId) : undefined;
      const activeSurf = leaf?.surfaces[leaf.activeSurfaceIndex];
      if (activeSurf?.type === 'terminal') {
        document.dispatchEvent(new CustomEvent('wmux:reset-terminal', { detail: { surfaceId: activeSurf.id } }));
      }
    };

    /**
     * The terminal surface the user is looking at, or null.
     *
     * The prompt-log actions below act on the store and on the xterm instance
     * directly rather than through a CustomEvent like paste/reset do: what they
     * change is per-SURFACE state the store already owns, so there is nothing
     * that only the mounted component could do. Only `followOutput` needs the
     * emulator, and the registry hands it over without a round trip.
     */
    const focusedTerminalSurfaceId = (): string | null => {
      if (!focusedPaneId || !activeWorkspaceId) return null;
      const ws = activeWs();
      const leaf = ws ? findLeaf(ws.splitTree, focusedPaneId) : undefined;
      const surface = leaf?.surfaces[leaf.activeSurfaceIndex];
      return surface?.type === 'terminal' ? surface.id : null;
    };

    // The font-size shortcuts zoom the focused pane only, as in Windows
    // Terminal (#420); the default size for every terminal stays in Settings.
    const zoomFocusedPane = (deltaY: number) => {
      if (focusedPaneId) onPaneZoom?.(focusedPaneId, deltaY);
    };

    const togglePinWorkspace = () => {
      if (!activeWorkspaceId) return;
      const state = useStore.getState();
      const ws = state.workspaces.find((w) => w.id === activeWorkspaceId);
      if (ws) state.updateWorkspaceMetadata(activeWorkspaceId, { pinned: !ws.pinned });
    };

    const markWorkspaceRead = () => {
      if (!activeWorkspaceId) return;
      const state = useStore.getState();
      state.updateWorkspaceMetadata(activeWorkspaceId, { unreadCount: 0, notificationText: undefined });
      const ws = state.workspaces.find((w) => w.id === activeWorkspaceId);
      for (const pid of ws ? getAllPaneIds(ws.splitTree) : []) {
        const leaf = findLeaf(ws!.splitTree, pid);
        for (const s of leaf ? leaf.surfaces : []) state.markRead(s.id);
      }
    };

    const openFolderAsWorkspace = () => {
      void (async () => {
        const res = await window.wmux?.system?.pickFolder?.();
        if (!res || res.canceled || !res.path) return;
        const segments = String(res.path).split(/[\\/]/).filter(Boolean);
        selectWorkspace(createWorkspace({ cwd: res.path, title: segments[segments.length - 1] || res.path }));
      })();
    };

    const fire = (eventName: string, detail?: unknown) =>
      document.dispatchEvent(new CustomEvent(eventName, detail ? { detail } : undefined));

    // ── Action → handler dispatch table. Replaces the previous 35-case switch;
    //    new actions just add an entry. `find`/`copyMode` are handled at the
    //    PaneWrapper level and short-circuited before this lookup. ─────────────
    const handlers: Partial<Record<ShortcutAction, () => void>> = {
      newWorkspace: () => selectWorkspace(createWorkspace(undefined, t)),
      newWindow: () => window.wmux?.window?.create?.(),
      // Routed through the close guard (issue #90): prompts when the opt-in
      // confirmWorkspaceClose pref is on, closes immediately otherwise.
      closeWorkspace: () => { if (activeWorkspaceId) requestCloseWorkspace(activeWorkspaceId); },
      closeWindow: () => window.close(),
      openFolder: openFolderAsWorkspace,
      toggleSidebar: () => toggleSidebar(),
      nextWorkspace: () => cycleWorkspace(1),
      prevWorkspace: () => cycleWorkspace(-1),
      renameSurface: () => fire('wmux:rename-surface'),
      renameWorkspace: () => fire('wmux:rename-workspace'),
      splitRight: () => doSplit('terminal', 'horizontal'),
      splitDown: () => doSplit('terminal', 'vertical'),
      splitBrowserRight: () => doSplit('browser', 'horizontal'),
      splitBrowserDown: () => doSplit('browser', 'vertical'),
      toggleZoom: () => onToggleZoom?.(),
      focusLeft: () => doFocus('left'),
      focusRight: () => doFocus('right'),
      focusUp: () => doFocus('up'),
      focusDown: () => doFocus('down'),
      closeSurfaceOrPane: closeFocusedSurfaceOrPane,
      newSurface: () => {
        if (!activeWorkspaceId || !focusedPaneId) return;
        const ws = activeWs();
        const shell = activeTerminalShell(ws && findLeaf(ws.splitTree, focusedPaneId));
        addSurface(activeWorkspaceId, focusedPaneId, 'terminal', { shell });
      },
      nextSurface: () => { if (activeWorkspaceId && focusedPaneId) nextSurface(activeWorkspaceId, focusedPaneId); },
      prevSurface: () => { if (activeWorkspaceId && focusedPaneId) prevSurface(activeWorkspaceId, focusedPaneId); },
      jumpToUnread,
      jumpToBlocked,
      openAgentNavigator: () => fire('wmux:open-agent-navigator'),
      // Easter egg: inert until enabled in Settings → General.
      openHub: () => { if (useStore.getState().appearancePrefs.hubEnabled) fire('wmux:open-hub'); },
      showNotifications: () => onToggleNotifications?.(),
      flashFocused: () => { if (focusedPaneId) fire('wmux:trigger-flash', { paneId: focusedPaneId }); },
      openBrowser: () => onToggleBrowser?.(),
      browserDevTools: () => window.wmux?.system?.toggleDevTools?.(),
      browserConsole: () => window.wmux?.system?.toggleDevTools?.(),
      copy: copySelection,
      paste: pasteIntoFocusedTerminal,
      resetTerminal: resetFocusedTerminal,
      clearTerminalBuffer: () => {
        const surfaceId = focusedTerminalSurfaceId();
        if (surfaceId) fire('wmux:clear-terminal-buffer', { surfaceId });
      },
      // Issue #207. The bodies live in store/prompt-actions.ts so the command
      // palette runs the same code — see the note there.
      // The pane context is what lets `outlineMode: 'pane'` put the outline in
      // the split tree instead of over the terminal; without it the action
      // silently falls back to the overlay.
      togglePromptOutline: () => togglePromptOutlineFor(
        focusedTerminalSurfaceId(),
        activeWorkspaceId && focusedPaneId ? { workspaceId: activeWorkspaceId, paneId: focusedPaneId } : null,
      ),
      togglePinnedPrompt: () => togglePinnedPromptFor(focusedTerminalSurfaceId()),
      followOutput: () => followOutputFor(focusedTerminalSurfaceId()),
      refreshSurface: () => {
        if (!activeWorkspaceId || !focusedPaneId) return;
        const state = useStore.getState();
        const ws = state.workspaces.find((w) => w.id === activeWorkspaceId);
        const leaf = ws && findLeaf(ws.splitTree, focusedPaneId);
        const surface = leaf?.surfaces[leaf.activeSurfaceIndex];
        if (surface) fire('wmux:refresh-surface', { surfaceId: surface.id });
      },
      fontSizeIncrease: () => zoomFocusedPane(-1),
      fontSizeDecrease: () => zoomFocusedPane(1),
      // Ctrl+0 also returns the WINDOW to 100 % (#493): a window shrunk by
      // Ctrl+Shift+wheel had no other way back, and Ctrl+0 is the key people try.
      fontSizeReset: () => { zoomFocusedPane(0); window.wmux?.system?.resetZoom?.(); },
      openSettings: () => onOpenSettings?.(true),
      openMarkdownPanel: () => { if (activeWorkspaceId && focusedPaneId) addSurface(activeWorkspaceId, focusedPaneId, 'markdown'); },
      // Focus-or-create: the diff panel is a singleton view of the working tree,
      // so if the focused pane already has a diff tab, jump to it rather than
      // stacking a duplicate (the auto-open hook in App.tsx dedups the same way).
      openDiffPanel: () => {
        if (!activeWorkspaceId || !focusedPaneId) return;
        const st = useStore.getState();
        const ws = st.workspaces.find((w) => w.id === activeWorkspaceId);
        const leaf = ws && findLeaf(ws.splitTree, focusedPaneId);
        const existingIdx = leaf ? leaf.surfaces.findIndex((s) => s.type === 'diff') : -1;
        if (leaf && existingIdx >= 0) st.selectSurface(activeWorkspaceId, focusedPaneId, existingIdx);
        else st.addSurface(activeWorkspaceId, focusedPaneId, 'diff');
      },
      openGitPanel: () => {
        if (activeWorkspaceId) openGitView(useStore.getState(), activeWorkspaceId, focusedPaneId);
      },
      toggleExplorer: () => onToggleExplorer?.(),
      toggleDictation: () => fire('wmux:dictation-toggle'),
      lockApp: () => { void lockAppNow(); },
      // commandPalette is opened by App.tsx's own listener; keep a no-op so we
      // still preventDefault on the combo. find/copyMode are short-circuited above.
      commandPalette: () => {},
      // ── issue #64 additions ──────────────────────────────────────────────
      reopenClosedSurface: () => { if (activeWorkspaceId && focusedPaneId) useStore.getState().reopenClosedSurface(activeWorkspaceId, focusedPaneId); },
      findNext: () => fire('wmux:find-next'),
      findPrevious: () => fire('wmux:find-prev'),
      resizePaneLeft: () => doResize('horizontal', -0.05),
      resizePaneRight: () => doResize('horizontal', 0.05),
      resizePaneUp: () => doResize('vertical', -0.05),
      resizePaneDown: () => doResize('vertical', 0.05),
      broadcastInput: () => useStore.getState().toggleBroadcastInput(),
      togglePinWorkspace,
      markWorkspaceRead,
      toggleShortcutCheatSheet: () => fire('wmux:toggle-cheatsheet'),
      // ── issue #116 ───────────────────────────────────────────────────────
      // View mode lives on the SurfaceRef, so this flips store state directly
      // rather than going through a CustomEvent. A no-op unless the focused
      // pane's *active* surface is markdown — toggling a background tab the
      // user can't see would be invisible and confusing.
      toggleMarkdownSource: () => {
        if (!activeWorkspaceId || !focusedPaneId) return;
        const st = useStore.getState();
        const ws = st.workspaces.find((w) => w.id === activeWorkspaceId);
        const leaf = ws && findLeaf(ws.splitTree, focusedPaneId);
        const surface = leaf?.surfaces[leaf.activeSurfaceIndex];
        if (!surface || surface.type !== 'markdown') return;
        st.updateSurface(activeWorkspaceId, focusedPaneId, surface.id, {
          markdownViewMode: surface.markdownViewMode === 'source' ? 'preview' : 'source',
        });
      },
    };

    function handleKeyDown(e: KeyboardEvent): void {
      // isSafeToIntercept protects shell muscle-memory keys (Ctrl+R, Ctrl+A...)
      // from being stolen — a concern that only exists while a terminal has
      // focus, matching xterm's own claimsKeyEvent check in useTerminal.ts.
      // Applied unconditionally here it also blocked non-whitelisted bare-Ctrl
      // bindings (openFolder's default Ctrl+O) from firing ANYWHERE, including
      // the sidebar and Settings, where there is no shell to protect.
      const overTerminal = !!(e.target as { closest?: (s: string) => unknown } | null)?.closest?.('.xterm');
      if (overTerminal && !isSafeToIntercept(e)) return;

      const inEditor = isEditableTarget(e.target as HTMLElement | null);
      const inPage = !!(e.target as HTMLElement | null)?.closest?.('.agent-browser-viewer');
      const shortcutEntries = Object.entries(shortcuts) as [ShortcutAction, ShortcutBinding][];

      for (const [action, binding] of shortcutEntries) {
        if (!matchesBinding(e, binding)) continue;

        // Typing in a text field wins over all but a few global actions, and we
        // must return *without* preventDefault so the field still gets the key.
        if (inPage ? !GLOBAL_IN_PAGE.has(action) : inEditor && !GLOBAL_IN_EDITOR.has(action)) return;

        // find and copyMode are handled at PaneWrapper level — don't block them
        if (action === 'find' || action === 'copyMode') return;

        const handler = handlers[action];
        if (!handler) return;

        // Found a matching action — prevent default and handle it. A repeat of
        // a run-once action is still claimed, so the held chord reaches nothing.
        e.preventDefault();
        if (e.repeat && (inPage || IGNORES_KEY_REPEAT.has(action))) return;
        handler();
        return;
      }
    }

    // A key pressed inside a browser pane's page never reaches the document:
    // main forwards it instead (shared/guest-key.ts). The page has already
    // had it, so only GLOBAL_IN_PAGE actions answer, which is what lets Ctrl+W
    // close the browser tab without a web app's Ctrl+B also toggling the
    // sidebar.
    function handleGuestKey(webContentsId: number, key: GuestKey): void {
      // A held Ctrl+W must close one tab, not one per auto-repeat.
      if (key.repeat) return;
      const paneId = paneOfGuest(webContentsId) as PaneId | null;
      if (!paneId) return;
      // Clicking into the page focuses its pane (#388), but focus can reach a
      // page without that click, and every action below works on the focused
      // pane, so Ctrl+W would close a tab in whichever pane had focus before.
      // Focus the page's pane first; this effect re-runs for the new pane and
      // replays the key there (below).
      if (paneId !== focusedPaneId) {
        pendingGuestKey.current = { paneId, key, at: Date.now() };
        onFocusPane?.(paneId);
        return;
      }
      runGuestKey(key);
    }

    function runGuestKey(key: GuestKey): void {
      const action = guestShortcutAction(key, shortcuts);
      if (action) handlers[action]?.();
    }

    // The key handleGuestKey parked while it moved focus to the page's pane.
    // Short-lived on purpose: a focus change that never lands must not leave
    // a Ctrl+W waiting to close a tab later.
    const pending = pendingGuestKey.current;
    if (pending) {
      pendingGuestKey.current = null;
      if (pending.paneId === focusedPaneId && Date.now() - pending.at < 1000) runGuestKey(pending.key);
    }

    document.addEventListener('keydown', handleKeyDown);
    const offGuestKey: (() => void) | undefined = window.wmux?.browser?.onGuestKey?.(handleGuestKey);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      offGuestKey?.();
    };
  }, [
    shortcuts,
    workspaces,
    activeWorkspaceId,
    focusedPaneId,
    createWorkspace,
    requestCloseWorkspace,
    selectWorkspace,
    updateSplitTree,
    toggleSidebar,
    addSurface,
    nextSurface,
    prevSurface,
    closeSurface,
    onOpenSettings,
    onToggleBrowser,
    onToggleNotifications,
    onFocusPane,
    onToggleZoom,
    onToggleExplorer,
    onPaneZoom,
    t,
  ]);

  // ── Numeric index shortcuts — select workspace N / tab N (issue #202) ───────
  // One listener for both families, not two. They compete for the same digit
  // row, and `reconcileIndexModifiers` guarantees they never hold the same
  // modifiers — but only a single handler can *also* guarantee that a matched
  // digit is consumed once, whichever family claimed it.
  //
  // Which modifiers each family answers to now comes from `keyboardPrefs`, so
  // both are rebindable, swappable and switchable off in Settings. The defaults
  // are the old hardcoded Ctrl+1–9 / Ctrl+Alt+1–9.
  useEffect(() => {
    const selectWorkspaceByIndex = (digit: number): void => {
      const idx = resolveIndexTarget(digit, workspaces.length);
      if (idx !== null) selectWorkspace(workspaces[idx].id);
    };

    const selectSurfaceByIndex = (digit: number): void => {
      if (!activeWorkspaceId || !focusedPaneId) return;
      const state = useStore.getState();
      const ws = state.workspaces.find((w) => w.id === activeWorkspaceId);
      const leaf = ws ? findLeaf(ws.splitTree, focusedPaneId) : undefined;
      // Tab count is read live rather than from a dep — a pane's surfaces
      // change far more often than the pane itself, and re-registering the
      // listener on every tab open would be pure churn.
      const idx = resolveIndexTarget(digit, leaf?.surfaces.length ?? 0);
      if (idx !== null) state.selectSurface(activeWorkspaceId, focusedPaneId, idx);
    };

    function handleIndexKey(e: KeyboardEvent): void {
      const wsDigit = matchIndexShortcut(e, keyboardPrefs.workspaceIndexModifiers);
      const surfDigit = wsDigit === null ? matchIndexShortcut(e, keyboardPrefs.surfaceIndexModifiers) : null;
      if (wsDigit === null && surfDigit === null) return;

      // preventDefault unconditionally once a family claims the combo: the
      // digit must not also reach the terminal just because the target index
      // happens to be empty right now. Only 'off' lets a digit through.
      e.preventDefault();
      if (wsDigit !== null) selectWorkspaceByIndex(wsDigit);
      else if (surfDigit !== null) selectSurfaceByIndex(surfDigit);
    }

    document.addEventListener('keydown', handleIndexKey);
    return () => {
      document.removeEventListener('keydown', handleIndexKey);
    };
  }, [workspaces, selectWorkspace, activeWorkspaceId, focusedPaneId, keyboardPrefs]);
}
