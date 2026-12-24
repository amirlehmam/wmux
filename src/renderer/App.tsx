import React, { useEffect, useLayoutEffect, useState, useCallback, useRef } from 'react';
import { startGpuProbe } from './utils/gpu-watchdog';
import { installWheelZoom, nextPaneZoom, paneIdAt } from './utils/wheel-zoom';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from './store';
import type { NotificationSlice } from './store/notification-slice';
import { fireNotification } from './utils/notifications';
import { getStoredWorkspaceLabel, useWorkspaceLabels } from './components/SplitPane/use-osc-title';
import { PaneId, SurfaceId, SurfaceRef, WorkspaceId, WorkspaceInfo, SplitNode, type SessionSaveRequest } from '../shared/types';
import { cwdReportPatch } from '../shared/paths';
import { uiColorVars } from '../shared/ui-colors';
import { classifyClaudeNotification } from '../shared/claude-notification';
import SplitContainer from './components/SplitPane/SplitContainer';
import { TerminalHost } from './components/Terminal/KeptAliveTerminal';
import { updateRatio, getAllPaneIds, findLeaf, replaceSoleTerminalSurface, freezeSurfaceCwds, dropEphemeralSurfaces, dropCodeContent, workspaceHasTerminalCwd } from './store/split-utils';
import { forgetProgressTurn } from './utils/progress-turn';
import { type ShellState, forgetSurfaceShellState, previousSurfaceShellState, recordSurfaceShellState, treeSurfaceIds, workspaceShellState } from './utils/surface-shell-state';
import { DEFAULT_DEV_PORTS, mergeDevPorts, matchDevPorts, firstNewDevPort } from './dev-ports';
import { aggregateProgress } from './store/progress-slice';
import { isDiffTabDismissed } from './store/surface-slice';
import { autoOpenDiffPane } from './utils/auto-open-diff';
import Sidebar from './components/Sidebar/Sidebar';
import { applyPrCommand } from './pr-metadata';
import Titlebar from './components/Titlebar/Titlebar';
import { dictationDelivery } from './utils/dictation-delivery';
import type { DictationResult } from '../shared/dictation';
import { useKeyboardShortcuts, matchesBinding } from './hooks/useKeyboardShortcuts';
import SettingsWindow, { type SettingsTab } from './components/Settings/SettingsWindow';
import CommandPalette from './components/CommandPalette/CommandPalette';
import { lockAppNow, OPEN_SETTINGS_EVENT } from './utils/app-lock';
import AgentNavigator from './components/AgentNavigator/AgentNavigator';
import HubView from './components/Hub/hub-view';
import { focusAgentTarget } from './store/focus-agent';
import { useAgentDetection } from './hooks/useAgentDetection';
import { useBlockedAlert } from './hooks/useBlockedAlert';
import type { AgentRosterEntry } from './store/agent-rollup';
import ShortcutCheatSheet from './components/CheatSheet/ShortcutCheatSheet';
import ConfirmCloseDialog from './components/ConfirmCloseDialog';
import ConfirmWorktreeCloseDialog from './components/ConfirmWorktreeCloseDialog';
import SaveLayoutDialog from './components/SaveLayoutDialog';
import ConfirmCloseSurfaceDialog from './components/ConfirmCloseSurfaceDialog';
import HibernatingBrowserPane from './components/Browser/HibernatingBrowserPane';
import { BROWSER_BLANK_PAGE, rememberedPanelUrl, shouldRememberPanelUrl } from './utils/browser-start-page';
import { activeHistoryUrl } from '../shared/browser-history';
import { inactivePaneDimAlpha } from '../shared/inactive-pane-dim';
import { focusedPaneBorderPct } from '../shared/focused-pane-border';
import { ExplorerPanel } from './components/Explorer/ExplorerPanel';
import Tutorial from './components/Tutorial/Tutorial';
import SplitPreviewOverlay from './components/SplitPane/SplitPreviewOverlay';
import { initPipeBridge } from './pipe-bridge';
import {
  TERMINAL_MIN_WIDTH, PANEL_HANDLE_WIDTH, EXPLORER_MIN_WIDTH, BROWSER_MIN_WIDTH,
  panelReservedWidth, clampPanelWidth,
} from './panel-layout';
import { setKeyRemaps } from './key-remaps';
import { useUiTheme } from './hooks/useUiTheme';
import { useTitleBarOverlayColors } from './hooks/useTitleBarOverlayColors';
import { useUiMode } from './hooks/useUiMode';
import { useWindowTransparency } from './hooks/useWindowTransparency';
import { useWorkspaceWarm } from './hooks/useWorkspaceWarm';
import { usePaneFill } from './hooks/usePaneFill';
import { customBgLayerAlpha, hasCustomBackground } from './store/backdrop';
import type {
  SurfaceDragCommitOptions,
  SurfaceDragPayload,
  SurfaceDragPreview,
  SurfaceDragPreviewTarget,
} from './components/SplitPane/drag-preview-types';
import { buildSurfaceDragPreview } from './components/SplitPane/surface-drag-preview';
import WorkspaceDropZones from './components/SplitPane/WorkspaceDropZones';
import { dockPanelInWorkspace } from './components/SplitPane/panel-docking';
import { forgetClosedTerminal, forgetSleepingTerminal, surfaceTerminalRegistry, terminalHistoryCheckpoints } from './hooks/useTerminal';
import { subscribeTerminalHistoryState } from './utils/terminal-history-state';
import { onTerminalHistoryFailure, reportTerminalHistoryFailure, terminalHistoryWarningText } from './utils/terminal-history-feedback';
import { forgetSurface as forgetPromptLog, hookEventSurface, recordAgentPrompt } from './utils/prompt-log';
import { forgetAlternateScreen, RESET_TERMINAL_LEAVE_ALT_ACTION } from './utils/alt-screen-owner';
import { SURFACE_ASLEEP_EVENT, SURFACE_CLOSED_EVENT } from './store/pty-teardown';
import { installRemoteRendererHandler } from './utils/remote-snapshot';
import { formatRemoteNotice } from './utils/remote-notice';
import { SESSION_SAVE_NOW_EVENT } from './utils/session-save-now';
import { followOutputFor, togglePinnedPromptFor, togglePromptOutlineFor } from './store/prompt-actions';
import { v4 as uuid } from 'uuid';
import { FOCUS_SURFACE_EVENT, gitSurfacesIn, openGitView, toggleGitView } from './components/Git/open-git';
import { useT } from './i18n';
import type { TranslationKey } from './i18n';

const DEFAULT_SIDEBAR_WIDTH = 240;

/** Get all surface IDs from a split tree */
function getAllSurfaces(tree: SplitNode): string[] {
  if (tree.type === 'leaf') return tree.surfaces.map(s => s.id);
  return [...getAllSurfaces(tree.children[0]), ...getAllSurfaces(tree.children[1])];
}

function findLeafFromTree(node: SplitNode, paneId: PaneId): (SplitNode & { type: 'leaf' }) | null {
  if (node.type === 'leaf') return node.paneId === paneId ? node : null;
  return findLeafFromTree(node.children[0], paneId) || findLeafFromTree(node.children[1], paneId);
}

/** Apply `~/.wmux/config.toml`'s `[terminal]` section onto the terminal prefs slice. */
function applyUserConfigTerminal(state: ReturnType<typeof useStore.getState>, terminal: any): void {
  if (!terminal) return;
  const patch: Partial<typeof state.terminalPrefs> = {};
  if (terminal.fontFamily !== undefined) patch.fontFamily = terminal.fontFamily;
  if (terminal.fontSize !== undefined) patch.fontSize = terminal.fontSize;
  if (terminal.theme !== undefined) patch.theme = terminal.theme;
  if (terminal.cursorStyle !== undefined) patch.cursorStyle = terminal.cursorStyle;
  if (terminal.cursorBlink !== undefined) patch.cursorBlink = terminal.cursorBlink;
  if (terminal.scrollbackLines !== undefined) patch.scrollbackLines = terminal.scrollbackLines;
  if (terminal.touchPanGain !== undefined) patch.touchPanGain = terminal.touchPanGain;
  // Parsed by user-config.ts since #221 but never applied, so the documented
  // `osc-title-tabs = false` did nothing.
  if (terminal.oscTitleTabs !== undefined) patch.oscTitleTabs = terminal.oscTitleTabs;
  if (terminal.oscTitleWorkspaces !== undefined) patch.oscTitleWorkspaces = terminal.oscTitleWorkspaces;
  if (terminal.userColorSchemes) {
    // Merge: file-defined schemes replace by-name but don't clobber others.
    patch.userColorSchemes = {
      ...state.terminalPrefs.userColorSchemes,
      ...terminal.userColorSchemes,
    };
  }
  if (Object.keys(patch).length) state.setTerminalPrefs(patch);
}

// ─── Shell-integration / hook metadata handlers (issue #53) ───────────────────
// Extracted from the metadata + hook listeners so each function stays under the
// cognitive-complexity budget. `fireNotification` is the single place that both
// adds the in-app bell entry and raises the OS toast (via the renderer → main
// NOTIFICATION_FIRE chokepoint).

// Effective runtime values — seeded from the built-in defaults, then widened/
// toggled by ~/.wmux/config.toml at startup and on `wmux reload-config`.
let activeDevPorts: number[] = DEFAULT_DEV_PORTS;

/**
 * Apply `~/.wmux/config.toml`'s `[browser]` section: dev-port detection + auto-open.
 * Resets to the built-in defaults first so `wmux reload-config` is idempotent —
 * deleting a key (or the whole section) from the file reverts its effect instead
 * of leaving the previous run's values sticky until restart.
 */
function applyUserConfigBrowser(state: any, browser: any): void {
  activeDevPorts = DEFAULT_DEV_PORTS;
  if (!browser) return;
  if (Array.isArray(browser.devPorts) && browser.devPorts.length) {
    activeDevPorts = mergeDevPorts(DEFAULT_DEV_PORTS, browser.devPorts);
  }
  // Like defaultUrl below, auto-open is a persisted PREF (Settings offers it too),
  // so file-wins-at-startup and app-wins-at-runtime both fall out of writing it
  // to the same place rather than to a module-level runtime value.
  if (typeof browser.autoOpen === 'boolean') state.setBrowserPrefs({ autoOpenDevServer: browser.autoOpen });
  // The start page (#212) is a persisted PREF, not a module-level runtime value
  // like the two above, because Settings offers it too — so file-wins-at-startup
  // and app-wins-at-runtime both fall out of writing it to the same place.
  if (typeof browser.defaultUrl === 'string') state.setBrowserPrefs({ defaultUrl: browser.defaultUrl });
}

/**
 * Apply `[workspace]` (issue #212): how many panes a new workspace opens with
 * and how they sit. Same file-wins-at-startup contract as the sections above —
 * written into the pref every entry point already reads, so the sidebar `+`,
 * Ctrl+N, first launch and `wmux new-workspace` cannot diverge again.
 */
function applyUserConfigWorkspace(state: any, workspace: any): void {
  if (!workspace) return;
  const patch: any = {};
  if (typeof workspace.panes === 'number') patch.newWorkspacePanes = workspace.panes;
  if (typeof workspace.layout === 'string') patch.newWorkspaceLayout = workspace.layout;
  // `snapshot-minutes` (#238) rides here rather than in a section of its own:
  // it is a property of a workspace's lifetime, and main reads it out of the
  // same pref block. 0 is a legitimate value — it means "never" — so the guard
  // is on the TYPE, not on truthiness.
  if (typeof workspace.snapshotMinutes === 'number') patch.sessionSnapshotMinutes = workspace.snapshotMinutes;
  // Keep-awake is MAIN's state (issue #363): pushed there, never into the
  // store. Main persists it and tells every window.
  if (workspace.keepAwake?.mode) {
    (window as any).wmux?.awake?.setMode?.(workspace.keepAwake.mode);
  }
  if (typeof workspace.keepAwake?.preventDisplaySleep === 'boolean') {
    (window as any).wmux?.awake?.setPreventDisplaySleep?.(workspace.keepAwake.preventDisplaySleep);
  }
  if (Object.keys(patch).length) state.setWorkspacePrefs(patch);
}

type StoreAction = (...args: any[]) => void;
type T = (key: TranslationKey, fallback?: string) => string;
type MetaDeps = {
  updateWorkspaceMetadata: StoreAction;
  addNotification: NotificationSlice['addNotification'];
  runningStartTimes: React.MutableRefObject<Record<string, number>>;
  t: T;
};

type SetWidth = (width: number) => void;

/**
 * Rehydrate from the rolling auto-save (the file main writes every 30s + on quit).
 *
 * `'fresh'` is main saying "this window was opened during the run — come up
 * empty". It is distinct from `'none'` ("nothing saved for you") precisely
 * because the caller must NOT fall through to a named session in that case:
 * doing so cloned the session's workspace, pane and surface ids into a second
 * window, and PTY id is surface id, so the clone re-attached to live PTYs and
 * every id-based CLI lookup had two equally valid answers (issue #143).
 */
async function restoreAutoSaved(t: T, setWidth: SetWidth): Promise<'restored' | 'fresh' | 'none'> {
  try {
    const autoSaved = await window.wmux?.session?.loadAuto?.();
    if (autoSaved && Array.isArray(autoSaved.workspaces) && autoSaved.workspaces.length > 0) {
      useStore.getState().replaceAllWorkspaces(autoSaved.workspaces, autoSaved.activeIndex, t);
      if (autoSaved.sidebarWidth) setWidth(autoSaved.sidebarWidth);
      return 'restored';
    }
    return (autoSaved as { fresh?: boolean } | null | undefined)?.fresh ? 'fresh' : 'none';
  } catch {
    return 'none';
  }
}

/**
 * Fall back to the most recent manually-saved session. Returns whether it
 * restored one.
 *
 * This is also the post-update path (the version change clears the auto-session
 * and leaves an "Auto-backup vX" named session behind), so it has to restore
 * exactly what the Sessions menu's Load does — including terminalPrefs, which
 * it used to skip (issue #145).
 */
async function restoreNamedSession(t: T, setWidth: SetWidth): Promise<boolean> {
  try {
    const sessions = await window.wmux?.session?.list();
    const name = sessions?.[0]?.name;
    if (!name) return false;
    const session = await window.wmux?.session?.loadStartupFallback(name);
    if (!session) return false;
    useStore.getState().replaceAllWorkspaces(session.workspaces, undefined, t);
    if (session.sidebarWidth) setWidth(session.sidebarWidth);
    if (session.terminalPrefs) useStore.getState().setTerminalPrefs(session.terminalPrefs);
    return true;
  } catch {
    return false;
  }
}

/** The palette's two Reset terminal state entries (#175, #357). */
function isPaletteResetAction(action: string): boolean {
  return action === 'resetTerminal' || action === RESET_TERMINAL_LEAVE_ALT_ACTION;
}

/** Reset the focused terminal from the palette; nothing when it is not a terminal. */
function dispatchPaletteReset(action: string, terminalSurfaceId: string | null): void {
  if (!terminalSurfaceId) return;
  // The palette's second entry skips the keep-then-press-again step
  // (#357): choosing it by name already says "leave it anyway".
  const leaveAlternateScreen = action === RESET_TERMINAL_LEAVE_ALT_ACTION;
  document.dispatchEvent(new CustomEvent('wmux:reset-terminal', { detail: { surfaceId: terminalSurfaceId, leaveAlternateScreen } }));
}

/** Resolve the workspace that owns a surface, or undefined. */
function workspaceForSurface(surfaceId: string): WorkspaceInfo | undefined {
  if (!surfaceId) return undefined;
  return useStore.getState().workspaces.find(ws => getAllSurfaces(ws.splitTree).includes(surfaceId));
}

type HookActivityMap = Record<string, { lastTool: string; toolCount: number; lastSeen: number }>;

/**
 * Stop hook = the turn is over. Zero out lastSeen so the last tool label (and
 * the `unknown`-state working fallback) expires immediately instead of waiting
 * out the activity TTL window. The idle claim itself comes from the agent
 * roster, not from this entry (issue #81 is answered there now).
 *
 * Keyed by SURFACE, not workspace: two Claude sessions split inside one
 * workspace must not zero each other's freshness. Only surfaceId-less legacy
 * events fall back to the active workspace's id as key.
 */
function markSessionIdleOnStop(
  surfaceId: string,
  setHookActivity: React.Dispatch<React.SetStateAction<HookActivityMap>>,
): void {
  const key = surfaceId || useStore.getState().activeWorkspaceId;
  if (!key) return;
  setHookActivity(prev => {
    const existing = prev[key] || { lastTool: '', toolCount: 0, lastSeen: 0 };
    return { ...prev, [key]: { ...existing, lastSeen: 0 } };
  });
}

/**
 * Auto-open a diff tab in the workspace's BOTTOM pane when an agent edits/writes
 * files. Opt-out via Settings → Workspace (issue #66): users who find the tab
 * popping up and stealing focus disruptive can turn it off entirely.
 */
function maybeAutoOpenDiffTab(tool: string, ownerWs: WorkspaceInfo): void {
  const state = useStore.getState();
  // A diff tab the user closed stays closed (issue #141). Without this, every
  // Edit/Write put it back minutes later with no user action — and on a large
  // repo its polling is what made typing lag, so "close it" was not a fix.
  const paneId = autoOpenDiffPane(tool, ownerWs, {
    enabled: state.workspacePrefs.autoOpenDiffTab,
    dismissed: isDiffTabDismissed(ownerWs.id),
  });
  if (paneId) state.addSurface(ownerWs.id, paneId, 'diff', { auto: true });
}

function handlePortsUpdate(cmd: any, updateWorkspaceMetadata: StoreAction): void {
  try {
    const portsByPid = JSON.parse(cmd.args?.[0] || '{}');
    const allPorts = Object.values(portsByPid).flat() as number[];
    const devPorts = matchDevPorts(allPorts, activeDevPorts);
    if (devPorts.length > 0) {
      const currentWs = useStore.getState().activeWorkspaceId;
      const ws = useStore.getState().workspaces.find(w => w.id === currentWs);
      // Auto-navigate to a newly-appeared dev port — one this workspace hasn't seen
      // yet — rather than blindly devPorts[0]. Otherwise a freshly-started server
      // never opens when other recognized ports are already listening (netstat order
      // is arbitrary), and the guard permanently suppresses navigation thereafter.
      const newPort = firstNewDevPort(devPorts, ws?.ports || []);
      const autoOpenDevPort = useStore.getState().browserPrefs.autoOpenDevServer;
      if (autoOpenDevPort && currentWs && newPort !== undefined) {
        window.wmux?.browser?.navigate?.(`browser-${currentWs}`, `http://localhost:${newPort}`);
      }
    }
    for (const ws of useStore.getState().workspaces) {
      updateWorkspaceMetadata(ws.id, { ports: devPorts.length > 0 ? devPorts : undefined });
    }
  } catch { /* best effort */ }
}

/** `wmux notify <text>` — works even outside a pane (falls back to active workspace). */
function handleNotifyCommand(cmd: any, addNotification: NotificationSlice['addNotification'], t: T): void {
  const text = (cmd.args || []).join(' ').trim() || t('app.notificationDefault', 'Notification');
  const ws = workspaceForSurface(cmd.surfaceId);
  const wsId = cmd.surfaceId ? ws?.id ?? null : useStore.getState().activeWorkspaceId;
  fireNotification(cmd.surfaceId, wsId, text, addNotification);
}

/** Remote Console bells (#254): main sends the facts, the UI language words them. */
function handleRemoteNotice(cmd: any, addNotification: NotificationSlice['addNotification'], t: T): void {
  const text = formatRemoteNotice(cmd.args, t);
  if (!text) return;
  fireNotification('', useStore.getState().activeWorkspaceId, text, addNotification);
}

/**
 * report_shell_state: record it for THIS surface, derive the workspace's state
 * from all of them (#294), and notify when a foreground command ran ≥ 5s.
 */
function applyShellState(cmd: any, ws: WorkspaceInfo, deps: MetaDeps): void {
  const newState = cmd.args?.[0] as ShellState;
  const surfaceId: string = cmd.surfaceId;
  // The surface's OWN previous state: the workspace's could be another pane's.
  const prevState = previousSurfaceShellState(surfaceId);
  recordSurfaceShellState(surfaceId, newState);
  deps.updateWorkspaceMetadata(ws.id, { shellState: workspaceShellState(treeSurfaceIds(ws.splitTree), newState) });

  if (newState === 'running') {
    deps.runningStartTimes.current[surfaceId] = Date.now();
    return;
  }
  // Back at a prompt: the program that announced turns over OSC 9;4 is gone.
  forgetProgressTurn(surfaceId);
  if (prevState !== 'running' || (newState !== 'idle' && newState !== 'interrupted')) return;

  const startTime = deps.runningStartTimes.current[surfaceId];
  const elapsed = startTime ? (Date.now() - startTime) / 1000 : 0;
  delete deps.runningStartTimes.current[surfaceId];
  if (elapsed < 5) return;

  // Round to whole seconds BEFORE splitting into minutes — rounding the
  // remainder independently yields "3m60s" for 239.6s elapsed.
  const totalSeconds = Math.round(elapsed);
  const duration = totalSeconds >= 60
    ? `${Math.floor(totalSeconds / 60)}m${totalSeconds % 60}s`
    : `${totalSeconds}s`;
  const label = getStoredWorkspaceLabel(ws);
  const msg = newState === 'interrupted'
    ? deps.t('app.interruptedIn', 'Interrupted in {workspace} ({duration})').replace('{workspace}', label).replace('{duration}', duration)
    : deps.t('app.finishedIn', 'Finished in {workspace} ({duration})').replace('{workspace}', label).replace('{duration}', duration);
  fireNotification(cmd.surfaceId, ws.id, msg, deps.addNotification);
}

/** Apply a patch to one surface of `ws`, wherever in the split tree it lives. */
function patchSurface(ws: WorkspaceInfo, surfaceId: SurfaceId, patch: Partial<Omit<SurfaceRef, 'id' | 'type' | 'shell'>>): void {
  const { updateSurface } = useStore.getState();
  for (const paneId of getAllPaneIds(ws.splitTree)) {
    const leaf = findLeaf(ws.splitTree, paneId);
    if (leaf?.surfaces.some((s) => s.id === surfaceId)) {
      updateSurface(ws.id, paneId, surfaceId, patch);
      return;
    }
  }
}

/** Dispatch a surface-scoped metadata command to the owning workspace. */
function handleSurfaceMetadata(cmd: any, ws: WorkspaceInfo, deps: MetaDeps): void {
  switch (cmd.command) {
    case 'report_pwd': {
      const pwd = cmd.args?.[0];
      // Records the POSIX path separately so a pwsh report cannot erase the
      // WSL fallback its neighbours depend on — without this, the next WSL
      // pane in the workspace gets `--cd ~`.
      deps.updateWorkspaceMetadata(ws.id, cwdReportPatch(pwd));
      // Also store cwd at the surface level so the tab label can show the project folder.
      if (pwd && cmd.surfaceId) patchSurface(ws, cmd.surfaceId, { currentCwd: pwd });
      break;
    }
    case 'report_startup_command': {
      // A shell declares how to bring its own surface back after a restart —
      // a devcontainer shell reports the launcher that re-enters the container,
      // so a restored pane starts in WSL and runs it (issue #19). Reported per
      // surface, stored per surface: two containers in one pane restore to two
      // different containers. No argument clears it.
      //
      // The command must be cwd-independent (`cd '<path>' && …`): the restored
      // pane's shell is a fresh login shell whose rc files have had their say,
      // so nothing guarantees it starts where the reporting shell was.
      if (!cmd.surfaceId) break;
      const command = cmd.args?.[0];
      patchSurface(ws, cmd.surfaceId, { startupCommands: command ? [command] : undefined });
      break;
    }
    case 'report_git_branch':
      deps.updateWorkspaceMetadata(ws.id, { gitBranch: cmd.args?.[0], gitDirty: cmd.args?.[1] === 'dirty' });
      break;
    case 'clear_git_branch':
      deps.updateWorkspaceMetadata(ws.id, { gitBranch: undefined, gitDirty: undefined });
      break;
    case 'report_pr':
    case 'clear_pr': {
      // See pr-metadata.ts: `clear_pr` is gated on the surface that reported
      // the PR still being the one asking to clear it, so one pane's poller
      // can't wipe another pane's PR out of a shared workspace row.
      const patch = applyPrCommand(cmd, ws);
      if (patch) deps.updateWorkspaceMetadata(ws.id, patch);
      break;
    }
    case 'report_shell_state':
      applyShellState(cmd, ws, deps);
      break;
  }
}

/**
 * Claude Code UserPromptSubmit → the pane's prompt log (issue #207); since
 * #304 the same event arrives from OpenCode v2's prompt-admission hook via
 * `wmux hook --prompt`, which spells the pane `caller` rather than `surfaceId`
 * — `hookEventSurface` resolves both.
 *
 * Needs the surface's live terminal, because a prompt boundary is only useful
 * as a POSITION in a buffer: the marker has to be registered against the
 * emulator, now, while the cursor is still where the submission left it.
 *
 * Silently does nothing without one. A hook can arrive for a surface this
 * window does not own — `handleHookEvent` broadcasts to every window, since a
 * surface may live in a second one (issue #143) — and for a pane whose terminal
 * is mid-remount. Neither is an error; the window that owns the surface handles
 * it, and a prompt lost to a remount is one line in an outline.
 */
function recordPromptSubmission(event: any): void {
  const surfaceId = hookEventSurface(event);
  const prompt = typeof event.prompt === 'string' ? event.prompt : '';
  if (!surfaceId || !prompt) return;
  // Claude Code feeds a finished background task back as the next turn's input
  // (#276). The hook helper keeps it out already; this holds for an older copy.
  if (/^\s*<task-notification>/.test(prompt)) return;
  const terminal = surfaceTerminalRegistry.get(surfaceId);
  if (!terminal) return;
  // `at` is stamped at hook PROCESS START, not on arrival — hook processes race
  // each other, and the outline is ordered by this.
  const at = typeof event.at === 'number' ? event.at : Date.now();
  recordAgentPrompt(terminal, surfaceId, prompt, at);
}

/** Agent Notification (needs input) / Stop (turn finished) hook events — Claude Code, Grok, anything on its hooks. */
function handleAgentLifecycleEvent(event: any, addNotification: NotificationSlice['addNotification'], t: T): void {
  const state = useStore.getState();
  const prefs = state.notificationPrefs;
  if (event.event === 'Notification' && prefs.agentInputNotify === false) return;
  // The idle reminder ("Claude is waiting for your input") and informational
  // notices are not questions (issue #253). Declared state in main already
  // refuses to call them "Needs you"; the bell has to agree, or a pane reads idle
  // while a notification claims it is waiting on the user. A turn that really
  // ended already posted its own "finished" notification on Stop, so the
  // reminder a minute later adds nothing — and after a BACKGROUND subagent it
  // was the only thing posted, pointing at a pane with nothing to answer.
  if (event.event === 'Notification') {
    const kind = classifyClaudeNotification(event.notificationType, event.message);
    if (kind === 'idle' || kind === 'info') return;
  }
  if (event.event === 'Stop' && prefs.agentStopNotify === false) return;

  const sid = (event.surfaceId as string) || '';
  const ws = workspaceForSurface(sid);
  const wsId = sid ? ws?.id ?? null : state.activeWorkspaceId;
  const labelled = ws ?? state.workspaces.find(w => w.id === wsId);
  const wsTitle = labelled ? getStoredWorkspaceLabel(labelled) : '';

  let text: string;
  if (event.event === 'Notification') {
    text = event.message || t('app.agentNeedsInput', 'An agent needs your input');
  } else {
    text = wsTitle
      ? t('app.agentFinishedIn', 'Agent finished in {workspace}').replace('{workspace}', wsTitle)
      : t('app.agentFinished', 'Agent finished');
  }
  fireNotification(sid, wsId, text, addNotification);
}

/**
 * --replace-tab agent spawn (PR #85): swap the pane's sole idle default
 * terminal for the agent surface instead of appending, so orchestration panes
 * don't keep an unused shell tab. Guards: exactly one surface, terminal type
 * (enforced in replaceSoleTerminalSurface), and not itself an agent surface.
 * Returns true when the spawn was handled via replacement.
 */
export function tryReplaceTabSpawn(event: any, ws: WorkspaceInfo, setAgentMeta: (surfaceId: any, meta: any) => void): boolean {
  if (!event.replaceTab) return false;
  const state = useStore.getState();
  const leaf = findLeaf(ws.splitTree, event.paneId);
  const sole = leaf?.surfaces.length === 1 ? leaf.surfaces[0] : undefined;
  if (!sole || state.agentMeta.get(sole.id)) return false;
  const { tree, replacedSurfaceId } = replaceSoleTerminalSurface(
    ws.splitTree, event.paneId, { id: event.surfaceId, type: 'terminal' },
  );
  if (!replacedSurfaceId) return false;
  state.updateSplitTree(event.workspaceId, tree);
  setAgentMeta(event.surfaceId, { agentId: event.agentId, label: event.label, status: 'running' });
  // Intentionally not pushed onto the reopen-closed stack — the replaced
  // surface is an idle default shell, not user work.
  window.wmux?.pty?.kill(replacedSurfaceId);
  // This kills the PTY directly instead of routing through closeSurface, so
  // it must run the same ownership-gated PR-badge clear closeSurface would
  // have run — otherwise a replaced tab that happened to hold the PR badge
  // leaves `prSurfaceId` pointing at a surface that no longer exists, and
  // since clear_pr is only honoured from its owner (see pr-metadata.ts), the
  // badge becomes unclearable by anything, ever.
  state.clearPrIfSurfaceOwner(event.workspaceId, [replacedSurfaceId]);
  return true;
}

// CSS vars the last `[appearance.colors]` load set on <html>, so a reload can clear dropped keys.
let appliedUiColorVars: string[] = [];

export default function App() {
  const [paneZooms, setPaneZooms] = useState<Record<string, number>>({});
  // Per-pane zoom, like Windows Terminal's per-pane font size (#420): Ctrl+wheel
  // and the font-size shortcuts change one pane, and a deltaY of 0 resets it.
  // Not persisted, also like Windows Terminal.
  const adjustPaneZoom = useCallback((paneId: PaneId, deltaY: number) => {
    setPaneZooms((previous) => {
      const next = { ...previous };
      if (deltaY === 0) delete next[paneId];
      else next[paneId] = nextPaneZoom(previous[paneId] ?? 1, deltaY);
      return next;
    });
  }, []);
  // Field-scoped store subscription. A bare `useStore()` subscribes App to the
  // WHOLE store, so every set() anywhere — one pane's OSC 9;4 progress, an
  // agent verdict, a settings write — re-rendered App and with it the sidebar
  // and every workspace's split container. That is #141's shape one level up:
  // the per-chunk paths stay out of the store, but any store write that DID
  // land still cost a full-App render. useShallow pins the subscription to the
  // fields App actually reads; the actions are identity-stable, so App now
  // re-renders only when workspaces/active/sidebar/shortcuts/notifications move.
  const {
    workspaces,
    activeWorkspaceId,
    createWorkspace,
    requestCloseWorkspace,
    selectWorkspace,
    renameWorkspace,
    reorderWorkspaces,
    updateWorkspaceMetadata,
    updateSplitTree,
    sidebarVisible,
    shortcuts,
    notifications,
    markRead,
    markAllRead,
    selectSurface,
    setAgentMeta,
    addNotification,
    toggleSidebar,
  } = useStore(useShallow((s) => ({
    workspaces: s.workspaces,
    activeWorkspaceId: s.activeWorkspaceId,
    createWorkspace: s.createWorkspace,
    requestCloseWorkspace: s.requestCloseWorkspace,
    selectWorkspace: s.selectWorkspace,
    renameWorkspace: s.renameWorkspace,
    reorderWorkspaces: s.reorderWorkspaces,
    updateWorkspaceMetadata: s.updateWorkspaceMetadata,
    updateSplitTree: s.updateSplitTree,
    sidebarVisible: s.sidebarVisible,
    shortcuts: s.shortcuts,
    notifications: s.notifications,
    markRead: s.markRead,
    markAllRead: s.markAllRead,
    selectSurface: s.selectSurface,
    setAgentMeta: s.setAgentMeta,
    addNotification: s.addNotification,
    toggleSidebar: s.toggleSidebar,
  })));

  useUiTheme();
  useTitleBarOverlayColors();
  useUiMode();
  useWindowTransparency();
  usePaneFill();
  useWorkspaceWarm(activeWorkspaceId);
  const t = useT();

  const [focusedPaneId, setFocusedPaneId] = useState<PaneId | null>(null);
  useEffect(() => installWheelZoom(
    document,
    // The pane under the pointer, as in Windows Terminal; the focused one when
    // the wheel is over no pane.
    (deltaY, target) => {
      const paneId = (paneIdAt(target) as PaneId | null) ?? focusedPaneId;
      if (paneId) adjustPaneZoom(paneId, deltaY);
    },
    (deltaY) => window.wmux?.system?.zoom?.(deltaY),
    () => useStore.getState().terminalPrefs.wheelZoom !== false,
  ), [adjustPaneZoom, focusedPaneId]);
  const [zoomedPaneId, setZoomedPaneId] = useState<PaneId | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Which tab Settings opens on. Only "Manage layouts…" sets one; every other
  // opener clears it, so they keep opening on the default tab.
  const [settingsTab, setSettingsTab] = useState<SettingsTab | undefined>(undefined);
  const openSettings = useCallback((tab?: SettingsTab) => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);
  // "Lock now" with no password set opens the place where one is set (#473).
  useEffect(() => {
    const onOpen = (e: Event) => openSettings((e as CustomEvent<{ tab?: SettingsTab }>).detail?.tab);
    document.addEventListener(OPEN_SETTINGS_EVENT, onOpen);
    return () => document.removeEventListener(OPEN_SETTINGS_EVENT, onOpen);
  }, [openSettings]);
  const setSettingsOpenFromShortcut = useCallback((open: boolean) => {
    if (open) openSettings();
    else setSettingsOpen(false);
  }, [openSettings]);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [agentNavigatorOpen, setAgentNavigatorOpen] = useState(false);
  const [hubOpen, setHubOpen] = useState(false);
  const hubEnabled = useStore((s) => s.appearancePrefs.hubEnabled);
  // Focus mode: a class on <html> deepens the dim every unfocused pane already
  // has (`.pane-wrapper__unfocused-overlay`). CSS-only on purpose — no pane
  // re-renders when it flips. Remembered per window in localStorage, which can
  // throw or come back empty, so it degrades to "off".
  const [focusMode, setFocusMode] = useState(() => {
    try { return localStorage.getItem('wmux-focus-mode') === '1'; } catch { return false; }
  });
  useEffect(() => {
    document.documentElement.classList.toggle('wmux-focus-mode', focusMode);
    try { localStorage.setItem('wmux-focus-mode', focusMode ? '1' : '0'); } catch { /* storage unavailable: keep the in-memory state */ }
  }, [focusMode]);
  // A window without OS focus shows no focused pane, so two windows side by
  // side do not both claim the keyboard. A class for the same reason as focus
  // mode: no pane re-renders, and which pane is focused does not change.
  useEffect(() => {
    const api = window.wmux?.window;
    if (!api?.onFocusChange) return;
    const apply = (focused: boolean) =>
      document.documentElement.classList.toggle('wmux-window-inactive', !focused);
    const off = api.onFocusChange(apply);
    api.isFocused?.().then(apply, () => { /* keep the default: active */ });
    return () => {
      off?.();
      document.documentElement.classList.remove('wmux-window-inactive');
    };
  }, []);
  // The everyday strength of that same overlay, as a custom property for the
  // same reason: dragging the Settings slider re-renders no pane.
  const inactivePaneDim = useStore((s) => s.appearancePrefs.inactivePaneDim);
  useEffect(() => {
    document.documentElement.style.setProperty('--wmux-inactive-pane-dim', String(inactivePaneDimAlpha(inactivePaneDim)));
  }, [inactivePaneDim]);
  // The focused pane's border strength (#471), published the same way. The
  // class is for the transparent window, whose ring is an opaque mix: at 0 it
  // must be the translucent gutter an unfocused pane has, not that mix.
  const focusedPaneBorder = useStore((s) => s.appearancePrefs.focusedPaneBorder);
  useEffect(() => {
    const pct = focusedPaneBorderPct(focusedPaneBorder);
    document.documentElement.style.setProperty('--wmux-focus-ring', `${pct}%`);
    document.documentElement.classList.toggle('wmux-no-focus-ring', pct === 0);
  }, [focusedPaneBorder]);
  // Screen detection for agents that report no state of their own. One loop for
  // the whole window; it skips every surface whose agent IS reporting.
  useAgentDetection(useStore((s) => s.workspacePrefs.detectAgentScreens));
  // Taskbar flash when an agent starts waiting on you. Gated on the EXISTING
  // notification prefs rather than a new one — `taskbarFlash` had a Settings
  // toggle and translations in 18 languages and nothing read it, so this is
  // what that switch has been promising all along.
  useBlockedAlert(useStore((s) => s.notificationPrefs.taskbarFlash && s.notificationPrefs.agentInputNotify));
  // Shortcut cheat-sheet overlay (issue #64, toggled by F1 via wmux:toggle-cheatsheet).
  const [cheatSheetOpen, setCheatSheetOpen] = useState(false);
  // Closing the overlay must hand focus back to the terminal it was opened
  // from. The sheet focuses its own filter box on mount, so without this the
  // caret is left on <body> and the next keystroke goes nowhere — the user has
  // to click the pane again. Only reachable now that F1 escapes a focused
  // terminal at all; before that the overlay could only be opened from
  // somewhere that was not a terminal.
  const closeCheatSheet = useCallback(() => {
    setCheatSheetOpen(false);
    const st = useStore.getState();
    const ws = st.workspaces.find((w) => w.id === st.activeWorkspaceId);
    const leaf = ws && focusedPaneId ? findLeaf(ws.splitTree, focusedPaneId) : undefined;
    const surface = leaf?.surfaces[leaf.activeSurfaceIndex];
    if (surface?.type !== 'terminal') return;
    // After the overlay unmounts, or the focus lands on an element about to go.
    requestAnimationFrame(() => {
      try { surfaceTerminalRegistry.get(surface.id)?.focus(); } catch { /* disposed */ }
    });
  }, [focusedPaneId]);
  // F1 toggles, so it is also the most natural way to CLOSE the sheet — and
  // that path has to restore focus exactly like the x, the backdrop and Esc do.
  // A bare `setCheatSheetOpen(o => !o)` here silently skipped closeCheatSheet,
  // which is why the caret was still stranded on <body> after F1-F1 even with
  // the focus-return fix in place: every close route was covered except the one
  // the keyboard user actually takes.
  useEffect(() => {
    const toggle = () => {
      if (cheatSheetOpen) closeCheatSheet();
      else setCheatSheetOpen(true);
    };
    document.addEventListener('wmux:toggle-cheatsheet', toggle);
    return () => document.removeEventListener('wmux:toggle-cheatsheet', toggle);
  }, [cheatSheetOpen, closeCheatSheet]);
  // Broadcast-input mode banner (issue #64): mirror the runtime store flag.
  const broadcastInputActive = useStore((s) => s.broadcastInputActive);
  // Custom background parallel to theming (issue #89): rendered as a layer
  // behind the split tree. Panes with a custom background drop their own theme
  // colour to fully transparent (see `terminalBgAlpha`), so this layer IS the
  // terminal background rather than something glimpsed through it.
  const appearancePrefs = useStore((s) => s.appearancePrefs);
  const customBgActive = hasCustomBackground(appearancePrefs);
  // Same guard as useTerminal: until the window is rebuilt there is nothing
  // behind this layer to fade toward.
  const transparencyPending = useStore((s) => s.transparencyNeedsRestart);
  // With a transparent window the custom background is no longer the bottom
  // layer — the desktop is. Ghostty composites its background image onto the
  // background colour and applies `background-opacity` to the RESULT, so this
  // layer takes the window opacity directly.
  //
  // Only when transparency is on: with an opaque window there is nothing behind
  // this layer but --ui-bg-1, and fading toward the app's own chrome colour is
  // not a look anyone asked for.
  const customBgOpacity = customBgLayerAlpha(appearancePrefs, transparencyPending);
  // Subscribed rather than read once: the start page (#212) can change under a
  // `wmux reload-config`, and a panel already mounted for a workspace that has
  // been nowhere should pick it up.
  const browserPrefs = useStore((s) => s.browserPrefs);
  const [browserWidth, setBrowserWidth] = useState(420);
  const [isResizingBrowser, setIsResizingBrowser] = useState(false);
  const [explorerOpen, setExplorerOpen] = useState(false);
  const [explorerWidth, setExplorerWidth] = useState(260);
  const explorerPosition = useStore((s) => s.workspacePrefs.explorerPosition);
  const explorerInSidebar = explorerPosition === 'sidebar' && sidebarVisible;
  const [isResizingExplorer, setIsResizingExplorer] = useState(false);
  const [tutorialOpen, setTutorialOpen] = useState(false);
  const [notifPanelOpen, setNotifPanelOpen] = useState(false);
  // Per-workspace hook activity: workspaceId → { lastTool, toolCount, lastSeen }
  const [hookActivity, setHookActivity] = useState<Record<string, { lastTool: string; toolCount: number; lastSeen: number }>>({});
  // Per-surface Claude activity (parsed from terminal output)
  const [claudeActivity, setClaudeActivity] = useState<Record<string, any>>({});
  // surfaceId → declared agent state (blocked / working / idle), issue #128.
  // Lives in the store, not in local state: consumers outside this subtree —
  // the keyboard shortcuts, the agent navigator — need to read it too.
  const agentStates = useStore(s => s.agentStates);
  // Track when each workspace entered "running" state (for notification threshold)
  const runningStartTimes = useRef<Record<string, number>>({});
  // Browser URL tracking is now per-workspace via WorkspaceInfo.browserUrl

  // Remote console (#254): answer main's terminal snapshot / modes requests for
  // the surfaces this window hosts. One IPC listener, no store subscription —
  // it does nothing until a phone attaches.
  useEffect(() => installRemoteRendererHandler(), []);
  useEffect(() => {
    const bridge = window as unknown as { __wmux_deliverDictation?: (result: DictationResult) => boolean };
    const deliver = (result: DictationResult) => dictationDelivery.deliver(result);
    bridge.__wmux_deliverDictation = deliver;
    return () => { if (bridge.__wmux_deliverDictation === deliver) delete bridge.__wmux_deliverDictation; };
  }, []);

  // Global keyboard listener for command palette toggle (Ctrl+Shift+P)
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent): void {
      // matchesBinding lowercases single-letter keys before comparing — Shift
      // uppercases e.key (Ctrl+Shift+P fires with e.key='P'), but bindings are
      // stored lowercase. A naive e.key === binding.key here never matched.
      const matches = matchesBinding(e, shortcuts.commandPalette);

      if (matches) {
        e.preventDefault();
        setCommandPaletteOpen((open) => !open);
        return;
      }

      // Also close palette on Escape when open
      if (e.key === 'Escape' && commandPaletteOpen) {
        setCommandPaletteOpen(false);
      }
    }

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [shortcuts, commandPaletteOpen]);
  // Viewport width as state, not a bare window.innerWidth read: the panel
  // clamps below are render-time, and a resize (or a monitor change on a
  // restored session) has to re-run them. Nothing else re-renders on resize.
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    // Read once on mount too: the first paint can precede the window settling
    // into its restored bounds, and no resize event follows if it doesn't.
    onResize();
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const [sidebarWidth, setSidebarWidth] = useState(DEFAULT_SIDEBAR_WIDTH);
  // Session writes read the width through this ref, not the state value.
  // As a dependency, `sidebarWidth` re-subscribed the auto-save listener and
  // rebuilt the save callback on every intermediate value of a drag; the ref
  // keeps those stable, so only the settled width matters (issue 07).
  const sidebarWidthRef = useRef(sidebarWidth);
  useEffect(() => { sidebarWidthRef.current = sidebarWidth; }, [sidebarWidth]);

  // Open tutorial on first launch, unless the welcome screen is disabled in
  // Settings (issue #22). The "seen" flag still prevents re-showing it.
  useEffect(() => {
    const showWelcome = useStore.getState().workspacePrefs.showWelcomeScreen;
    if (showWelcome && !localStorage.getItem('wmux-tutorial-seen')) {
      setTutorialOpen(true);
    }
  }, []);

  const handleTutorialClose = useCallback(() => {
    localStorage.setItem('wmux-tutorial-seen', '1');
    setTutorialOpen(false);
  }, []);

  // Initialize workspaces: prefer the rolling auto-saved session (the file
  // main writes every 30s + on quit), fall back to the most recent named
  // session, then to a fresh default. The auto-save is the user's actual last
  // state — earlier versions only restored named sessions, so on every
  // restart users with no manually-saved snapshot lost their workspaces.
  useEffect(() => {
    (async () => {
      const outcome = await restoreAutoSaved(t, setSidebarWidth);
      if (outcome === 'restored') return;
      // 'fresh' means main deliberately wants this window empty — a named
      // session must not be cloned into it (issue #143).
      if (outcome !== 'fresh' && await restoreNamedSession(t, setSidebarWidth)) return;
      // Nothing to restore — create the default workspace. No splitTree here on
      // purpose: createWorkspace resolves it, and since #212 that resolution is
      // the SAME one every other entry point gets (the default layout if one is
      // marked, else the configured pane count/arrangement). Passing a shape in
      // is what let first launch, the sidebar `+` and the CLI disagree.
      if (useStore.getState().workspaces.length === 0) {
        createWorkspace(undefined, t);
      }
    })();
  }, []);

  // Expose helpers for main process queries + pipe bridge
  useEffect(() => {
    (window as any).__wmux_getActiveWorkspaceId = () => useStore.getState().activeWorkspaceId;
    // Pane loads for one workspace — the ACTIVE one only when none is named.
    //
    // It used to read the active workspace unconditionally, which is half of
    // #242: `agent spawn_batch --workspace <other>` honoured the flag for the
    // record it wrote and ignored it for the panes it picked, so every agent
    // landed in the active workspace's panes while being filed under the other.
    // A named workspace this window does not have answers `[]`, so main can ask
    // the next one — a workspace is not a window (#143).
    (window as any).__wmux_getPaneLoads = (workspaceId?: string) => {
      const state = useStore.getState();
      const wsId = workspaceId || state.activeWorkspaceId;
      const ws = state.workspaces.find((w) => w.id === wsId);
      if (!ws) return [];
      return getAllPaneIds(ws.splitTree).map((pid) => {
        const leaf = findLeafFromTree(ws.splitTree, pid);
        return {
          paneId: pid,
          tabCount: leaf ? leaf.surfaces.length : 0,
          ...(leaf?.locked ? { locked: true } : {}),
        };
      });
    };
    // Which workspace owns this pane (#242). The split tree lives here and main
    // has no copy, so this is the only thing that can answer it — the same
    // reason `__wmux_getBrowserEngine` exists. Returns null rather than the
    // active workspace when the pane is unknown: "I don't have it" and "it's
    // this one" must stay distinguishable, or main cannot tell a pane in
    // another window from a stale id.
    (window as any).__wmux_getWorkspaceIdForPane = (paneId: string) => {
      if (!paneId) return null;
      for (const ws of useStore.getState().workspaces) {
        if (getAllPaneIds(ws.splitTree).includes(paneId as any)) return ws.id;
      }
      return null;
    };
    // Initialize pipe bridge — exposes store operations for V2 pipe handlers
    initPipeBridge();
    return () => {
      delete (window as any).__wmux_getActiveWorkspaceId;
      delete (window as any).__wmux_getPaneLoads;
      delete (window as any).__wmux_getWorkspaceIdForPane;
    };
  }, []);

  // Load ~/.wmux/config.toml on startup and listen for `wmux reload-config`.
  // File-wins-at-startup, app-wins-at-runtime: file values are applied over
  // persisted Zustand state, then in-app edits take over until reload/restart.
  useEffect(() => {
    const cfg = (window as any).wmux?.config;
    if (!cfg?.getUserConfig) return;

    const apply = (result: any) => {
      const state = useStore.getState();
      applyUserConfigTerminal(state, result?.terminal);
      applyUserConfigBrowser(state, result?.browser);
      applyUserConfigWorkspace(state, result?.workspace);
      // `[keys]` remaps (issue #146) — main has already parsed and validated
      // them, so this is a straight hand-off to the terminal key handler.
      setKeyRemaps(result?.keys);

      // App UI theme override (issue #67): `[appearance] ui-theme = "..."`.
      const uiTheme = result?.appearance?.uiTheme;
      if (uiTheme) state.setAppearancePrefs({ uiTheme });
      // `!== undefined`, not truthiness: 0 is the value that turns dimming off.
      const inactivePaneDim = result?.appearance?.inactivePaneDim;
      if (inactivePaneDim !== undefined) state.setAppearancePrefs({ inactivePaneDim });
      const focusedPaneBorder = result?.appearance?.focusedPaneBorder;
      if (focusedPaneBorder !== undefined) state.setAppearancePrefs({ focusedPaneBorder });
      // `[appearance.colors]`: inline vars on <html> beat the theme blocks. Clear what an
      // earlier load set first so deleting a key + `wmux reload-config` restores the stock color.
      const rootStyle = document.documentElement.style;
      for (const k of appliedUiColorVars) rootStyle.removeProperty(k);
      const uiVars = uiColorVars(result?.appearance?.colors ?? {});
      appliedUiColorVars = Object.keys(uiVars);
      for (const [k, v] of Object.entries(uiVars)) rootStyle.setProperty(k, v);
      // `[sidebar] wrap-titles` (issue #342); false is a real value, so no truthiness test.
      const wrapTitles = result?.sidebar?.wrapTitles;
      if (typeof wrapTitles === 'boolean') state.setSidebarPrefs({ wrapTitles });

      // Community translations from ~/.wmux/locales (issue #147) ride the same
      // reload so `wmux reload-config` refreshes everything under ~/.wmux, not
      // just config.toml. Absent on the startup read — the registry already
      // loaded them synchronously before the store existed.
      if (result?.locales) state.reloadUserLocales(result.locales);
    };

    cfg.getUserConfig().then(apply).catch(() => { /* no-op */ });
    const unsub = cfg.onUserConfigUpdated?.(apply);
    return () => { try { unsub?.(); } catch { /* no-op */ } };
  }, []);

  // First launch after an update that changed the app icon (issues #137/#226):
  // the taskbar may keep drawing the old one until Explorer restarts, and the
  // person who can trigger that needs to know the button exists. Asked once,
  // here, rather than pushed from main — main decided at startup, before this
  // page existed, and a push would have raced the listener.
  useEffect(() => {
    const take = window.wmux?.system?.takeIconChangeNotice;
    if (!take) return;
    let cancelled = false;
    take().then((due: boolean) => {
      if (!due || cancelled) return;
      const st = useStore.getState();
      const ws = st.workspaces.find((w) => w.id === st.activeWorkspaceId) ?? st.workspaces[0];
      if (!ws) return;
      addNotification({
        surfaceId: '' as SurfaceId,
        workspaceId: ws.id,
        title: t('notification.iconChanged.title', 'wmux has a new icon'),
        text: t('notification.iconChanged.text',
          'If the taskbar or a pinned button still shows the old one, use Settings → General → Refresh taskbar icons.'),
      });
    }).catch(() => { /* no main, or an old preload */ });
    return () => { cancelled = true; };
  }, []);

  // GPU watchdog (issue #229). A wedged GPU process stops every frame while
  // the renderer stays perfectly healthy, so the probe is a race between
  // requestAnimationFrame (driven by the GPU process) and a timer (not).
  // The renderer only reports; main decides on focus + OS idle time and
  // restarts the process. The bell notice is the one trace the user sees.
  useEffect(() => {
    const gpu = window.wmux?.gpu;
    if (!gpu?.reportStall) return;
    const stop = startGpuProbe({
      requestFrame: (cb) => { requestAnimationFrame(cb); },
      isVisible: () => document.visibilityState === 'visible',
      report: (stall) => gpu.reportStall(stall),
    });
    const unsub = gpu.onRestarted?.(() => {
      const st = useStore.getState();
      const ws = st.workspaces.find((w) => w.id === st.activeWorkspaceId) ?? st.workspaces[0];
      if (!ws) return;
      addNotification({
        surfaceId: '' as SurfaceId,
        workspaceId: ws.id,
        title: t('notification.gpuRestarted.title', 'wmux restarted its graphics process'),
        text: t('notification.gpuRestarted.text',
          'The window had stopped painting while you were using it. Terminals and agents were not affected.'),
      });
    });
    return () => { stop(); unsub?.(); };
  }, []);

  useEffect(() => {
    if (workspaces.length === 0) return;
    const offWarnings = onTerminalHistoryFailure((category) => {
      const st = useStore.getState();
      const ws = st.workspaces.find((w) => w.id === st.activeWorkspaceId) ?? st.workspaces[0];
      if (!ws) return;
      addNotification({
        surfaceId: '' as SurfaceId,
        workspaceId: ws.id,
        title: t('terminalHistory.title', 'Terminal output history'),
        text: terminalHistoryWarningText(category, t),
      });
    });
    const offState = subscribeTerminalHistoryState(window.wmux?.terminalHistory,
      (state) => reportTerminalHistoryFailure(state.error),
      () => reportTerminalHistoryFailure('state'));
    return () => { offState(); offWarnings(); };
  }, [workspaces.length > 0]);

  // Listen for agent spawn events from main process
  useEffect(() => {
    if (!window.wmux?.agent?.onUpdate) return;
    const unsub = window.wmux.agent.onUpdate((event: any) => {
      if (event.type === 'exited') {
        // Flip the sidebar agent line to done; no-op for unknown surfaces.
        const existing = useStore.getState().agentMeta.get(event.surfaceId);
        if (existing && existing.status !== 'exited') {
          setAgentMeta(event.surfaceId, { ...existing, status: 'exited', exitCode: event.exitCode });
        }
        return;
      }
      if (event.type === 'spawned') {
        const { surfaceId, paneId, workspaceId, label } = event;
        const state = useStore.getState();
        const ws = state.workspaces.find((w) => w.id === workspaceId);
        if (!ws) return;

        // Its shell already runs in main; only an awake workspace shows it (#504).
        state.wakeWorkspace(workspaceId);

        if (tryReplaceTabSpawn(event, ws, setAgentMeta)) return;

        const addSurfaceToLeaf = (node: SplitNode): SplitNode => {
          if (node.type === 'leaf' && node.paneId === paneId) {
            return { ...node, surfaces: [...node.surfaces, { id: surfaceId, type: 'terminal' }], activeSurfaceIndex: node.surfaces.length };
          }
          if (node.type === 'branch') {
            return { ...node, children: [addSurfaceToLeaf(node.children[0]), addSurfaceToLeaf(node.children[1])] as [SplitNode, SplitNode] };
          }
          return node;
        };
        state.updateSplitTree(workspaceId, addSurfaceToLeaf(ws.splitTree));
        setAgentMeta(surfaceId, { agentId: event.agentId, label, status: 'running' });
      }
    });
    return unsub;
  }, [setAgentMeta]);

  // Listen for real-time metadata updates from shell integration (pipe server → IPC → here)
  useEffect(() => {
    if (!window.wmux?.metadata?.onUpdate) return;
    const deps: MetaDeps = { updateWorkspaceMetadata, addNotification, runningStartTimes, t };
    const unsub = window.wmux.metadata.onUpdate((cmd: any) => {
      if (!cmd) return;
      // ports_update and notify have no (required) surfaceId — handle globally.
      if (cmd.command === 'ports_update') { handlePortsUpdate(cmd, updateWorkspaceMetadata); return; }
      if (cmd.command === 'notify') { handleNotifyCommand(cmd, addNotification, t); return; }
      if (cmd.command === 'remote_notice') { handleRemoteNotice(cmd, addNotification, t); return; }
      // set_workspace_status is keyed on workspaceId (not surfaceId) — a
      // coordinator setting a named workspace's status via `wmux set-status
      // --workspace`. Handle before the surfaceId guard below.
      if (cmd.command === 'set_workspace_status') {
        const [state, text] = cmd.args || [];
        if (state === 'idle' || state === 'running' || state === 'interrupted') {
          const target = useStore.getState().workspaces.find((w) => w.id === cmd.workspaceId);
          if (target) {
            updateWorkspaceMetadata(target.id, { shellState: state, notificationText: text || undefined });
          }
        }
        return;
      }

      if (!cmd.surfaceId) return;
      const ws = workspaceForSurface(cmd.surfaceId);
      if (ws) handleSurfaceMetadata(cmd, ws, deps);
    });
    return unsub;
  }, []);

  // Forget a closed surface's prompt log (issue #207) and window title (#221).
  //
  // Bound to the destructive-close chokepoint in pty-teardown.ts, not to React
  // unmount: a split-tree restructure unmounts and remounts a pane that is still
  // very much open, and dropping its prompts there would empty the outline
  // whenever the user closed an ADJACENT pane.
  //
  // Without this the log outlived the pane for the life of the window: `wmux
  // prompts` reported closed panes as live ones, and the user's prompt text
  // stayed queryable by any other pane's agent long after they closed the tab it
  // belonged to.
  useEffect(() => {
    const handler = (e: Event) => {
      const surfaceId = (e as CustomEvent).detail?.surfaceId;
      if (typeof surfaceId !== 'string' || !surfaceId) return;
      forgetPromptLog(surfaceId);
      useStore.getState().clearPromptsForSurface(surfaceId);
      // Both halves, in this order: the module map AND its pending throttle
      // timer first, or a flush already armed re-publishes the title into the
      // store a moment after the store entry was dropped. forgetClosedTerminal
      // does the title first, then the rest of the terminal's per-surface maps
      // (#385) — mouse modes, wheel/touch remainders, output counter, parked
      // notices, a stale remount snapshot.
      forgetClosedTerminal(surfaceId);
      useStore.getState().clearOscTitle(surfaceId);
      useStore.getState().clearBrowserTitle(surfaceId);
      // Reset terminal state's record of the alternate screen (#357).
      forgetAlternateScreen(surfaceId);
      // The PTY-exit path clears these too, but a closed pane's exit handler
      // is unsubscribed before the exit of its PTY comes back (#385).
      forgetProgressTurn(surfaceId);
      forgetSurfaceShellState(surfaceId);
      setClaudeActivity((prev) => {
        if (!(surfaceId in prev)) return prev;
        const next = { ...prev };
        delete next[surfaceId];
        return next;
      });
    };
    document.addEventListener(SURFACE_CLOSED_EVENT, handler);
    return () => document.removeEventListener(SURFACE_CLOSED_EVENT, handler);
  }, []);

  // A surface whose workspace went to sleep (#504) is still open: only what
  // described its stopped process goes.
  useEffect(() => {
    const handler = (e: Event) => {
      const surfaceId = (e as CustomEvent).detail?.surfaceId;
      if (typeof surfaceId !== 'string' || !surfaceId) return;
      forgetSleepingTerminal(surfaceId);
      forgetAlternateScreen(surfaceId);
      forgetProgressTurn(surfaceId);
      forgetSurfaceShellState(surfaceId);
      const drop = <V,>(prev: Record<string, V>): Record<string, V> => {
        if (!(surfaceId in prev)) return prev;
        const next = { ...prev };
        delete next[surfaceId];
        return next;
      };
      setClaudeActivity(drop);
      setHookActivity(drop);
    };
    document.addEventListener(SURFACE_ASLEEP_EVENT, handler);
    return () => document.removeEventListener(SURFACE_ASLEEP_EVENT, handler);
  }, []);

  // Listen for Claude Code hook events — tie to active workspace
  // Also auto-create diff surface when Edit/Write tools fire
  useEffect(() => {
    if (!window.wmux?.hook?.onEvent) return;
    const unsub = window.wmux.hook.onEvent((event: any) => {
      // Agent lifecycle (issue #53): Notification = agent needs input/permission,
      // Stop = agent finished its turn. These have no `tool`, so handle first.
      if (event?.event === 'Notification' || event?.event === 'Stop') {
        handleAgentLifecycleEvent(event, addNotification, t);
        if (event.event === 'Stop') markSessionIdleOnStop(event.surfaceId, setHookActivity);
        return;
      }
      // The user's own prompt, straight from Claude Code's UserPromptSubmit
      // hook (issue #207). This is the authoritative boundary source for an
      // agent pane and the only one that knows the TEXT — an agent TUI repaints
      // over its own input box, so nothing that reads the screen afterwards can
      // recover it. Handled here, before the `tool` guard below, because it has
      // no tool and would otherwise be dropped like every other body-carrying
      // event.
      if (event?.event === 'UserPromptSubmit') {
        recordPromptSubmission(event);
        return;
      }
      if (!event?.tool) return;
      const state = useStore.getState();
      // Key hook activity by SURFACE when the event carries one — each Claude
      // session (pane) tracks its own freshness, so two sessions in the same
      // workspace can't clobber each other into a stuck "Running"/false "Idle".
      // Legacy events without surfaceId fall back to the active workspace id.
      const key = event.surfaceId || state.activeWorkspaceId;
      if (!key) return;

      // PreToolUse says the same tool is STARTING (issue #151). It refreshes the
      // label and the freshness stamp — that is the whole point, a three-minute
      // Bash used to show nothing until it ended — but it must not touch the
      // counter: `toolCount` is TRACE mode's odometer of completed tool calls,
      // and counting each tool at both ends would double every reading.
      const starting = event.event === 'PreToolUse';
      setHookActivity(prev => {
        const existing = prev[key] || { lastTool: '', toolCount: 0, lastSeen: 0 };
        return {
          ...prev,
          [key]: {
            lastTool: event.tool,
            toolCount: existing.toolCount + (starting ? 0 : 1),
            lastSeen: Date.now(),
          },
        };
      });
      if (starting) return;

      // Diff tab opens in the workspace that OWNS the pane (issue #63). A
      // surfaceId that doesn't resolve here belongs to another window —
      // opening a diff tab in whatever workspace is focused would misfire.
      const ownerWs = event.surfaceId
        ? workspaceForSurface(event.surfaceId)
        : state.workspaces.find(w => w.id === state.activeWorkspaceId);
      if (ownerWs) maybeAutoOpenDiffTab(event.tool, ownerWs);
    });
    return unsub;
  }, []);

  // NOTE: hookActivity entries are not cleaned up, but they no longer decide
  // whether a pane hosts an agent or whether it is idle: the shared agent
  // roster owns membership and idle claims. Keys are surface ids (per Claude
  // session) or workspace ids (legacy events). WorkspaceRow reads an entry only
  // while its lastSeen is inside the activity TTL, for the tool label and for a
  // roster member whose state is `unknown`, and sums toolCount for the trace
  // odometer. A stale entry is therefore inert.

  // Listen for Claude Code activity parsed from terminal output
  useEffect(() => {
    if (!window.wmux?.claudeActivity?.onUpdate) return;
    const unsub = window.wmux.claudeActivity.onUpdate((data: any) => {
      if (!data?.surfaceId || !data?.activity) return;
      setClaudeActivity(prev => ({ ...prev, [data.surfaceId]: data.activity }));
    });
    return unsub;
  }, []);

  // Declared agent state pushed by the agent itself (issue #128). Unlike the
  // scraped/heuristic signals above this is authoritative, so it is kept in its
  // own map and given precedence in claude-session-view.
  //
  // AGENT_STATE is a delta channel, so a window that opens while agents are
  // already running would see nothing until each next reported — a new window
  // showed an empty sidebar next to three busy panes. Seed once at mount, then
  // apply deltas. The seed is fired first but applied through `replace`, so a
  // delta that lands during the await is not silently overwritten by an older
  // snapshot: the listener is attached before the request goes out, and any
  // surface it touched is re-applied after.
  useEffect(() => {
    if (!window.wmux?.agentState?.onUpdate) return;
    let seeded = false;
    const pending: any[] = [];

    const unsub = window.wmux.agentState.onUpdate((data: any) => {
      if (!data?.surfaceId) return;
      if (!seeded) pending.push(data);
      useStore.getState().setAgentState(data);
    });

    void (async () => {
      const states = await window.wmux?.agentState?.list?.();
      if (Array.isArray(states)) useStore.getState().replaceAgentStates(states);
      seeded = true;
      for (const data of pending) useStore.getState().setAgentState(data);
      pending.length = 0;
    })();

    return unsub;
  }, []);

  // Which agent runs in each surface (phase 2). Same delta-plus-seed shape as
  // the state channel above, and needed for the same reason: a pane whose shell
  // spec named an agent at create time never emits again, so a window opened
  // afterwards would never learn about it.
  useEffect(() => {
    if (!window.wmux?.agentIdentity?.onUpdate) return;
    const unsub = window.wmux.agentIdentity.onUpdate((data: any) => {
      if (data?.surfaceId) useStore.getState().setAgentIdentity(data);
    });
    void (async () => {
      const list = await window.wmux?.agentIdentity?.list?.();
      if (Array.isArray(list) && list.length > 0) {
        // Merge, never replace: a delta may already have landed for a surface
        // the seed does not know about, and the seed is the older view.
        for (const entry of list) useStore.getState().setAgentIdentity(entry);
      }
    })();
    return unsub;
  }, []);

  // ── Windows taskbar progress (OSC 9;4) ──────────────────────────────────
  // Fold every surface's progress into one value for this window's taskbar
  // button — the same convention Windows Terminal follows for the sequence.
  const surfaceProgress = useStore((s) => s.surfaceProgress);
  useEffect(() => {
    const api = window.wmux?.window;
    if (!api?.setProgress) return;
    const agg = aggregateProgress(Object.values(surfaceProgress));
    if (!agg) {
      api.setProgress(-1, 'none');
      return;
    }
    const MODES: Record<number, string> = { 1: 'normal', 2: 'error', 3: 'indeterminate', 4: 'paused' };
    const value = agg.state === 3 ? 1 : Math.min(1, Math.max(0, agg.value / 100));
    api.setProgress(value, MODES[agg.state]);
  }, [surfaceProgress]);

  // Respond to main process auto-save requests (30s timer + on quit)
  useEffect(() => {
    if (!window.wmux?.session?.onAutoSaveRequest) return;
    const stopHistory = terminalHistoryCheckpoints.start();
    const pushLayout = (token?: string) => {
      const state = useStore.getState();
      const data = {
        version: 1,
        windows: [{
          bounds: { x: 0, y: 0, width: 0, height: 0 }, // main process fills real bounds
          sidebarWidth: sidebarWidthRef.current,
          activeWorkspaceId: state.activeWorkspaceId,
          workspaces: state.workspaces.map(ws => ({
            id: ws.id,
            title: ws.title,
            titleIsDefault: ws.titleIsDefault,
            customColor: ws.customColor,
            pinned: ws.pinned,
            shell: ws.shell,
            cwd: ws.cwd, // issue #20 — restore so new terminals reopen in the workspace folder
            // The WSL half of that: ws.cwd is whichever pane reported last, so a
            // pwsh pane leaves a Win32 path behind and every restored WSL pane
            // falls through to `--cd ~`. Persist the POSIX one alongside it.
            posixCwd: ws.posixCwd,
            // Per-tab directories, frozen at save time (issue #134): ws.cwd above
            // is a single value for the whole workspace, so on its own it sends
            // every restored terminal to the same place.
            splitTree: dropCodeContent(dropEphemeralSurfaces(freezeSurfaceCwds(ws.splitTree))),
            browserUrl: ws.browserUrl,
            browserHistory: ws.browserHistory,
            browserWidth: ws.browserWidth,
            browserOpen: ws.browserOpen,
            browserPanelDocked: ws.browserPanelDocked,
            explorerOpen: ws.explorerOpen,
            explorerDismissed: ws.explorerDismissed,
            explorerWidth: ws.explorerWidth,
            explorerExpanded: ws.explorerExpanded,
            explorerShowHidden: ws.explorerShowHidden,
            asleep: ws.asleep,
            worktree: ws.worktree,
          })),
        }],
      };
      window.wmux.session.pushAutoSave(data, token);
    };
    const onRequest = (request?: SessionSaveRequest) => {
      pushLayout(request?.token);
      void terminalHistoryCheckpoints.request(request?.deadline).then((success) => {
        if (request) window.wmux.session.historyDone(request.token, success);
      });
    };
    const pushNow = () => pushLayout();
    const unsub = window.wmux.session.onAutoSaveRequest(onRequest);
    // An edit the user made on purpose — a startup command (#285) — is written
    // now rather than on the next 30 s tick, so not even a crash can lose it.
    window.addEventListener(SESSION_SAVE_NOW_EVENT, pushNow);
    return () => {
      unsub();
      stopHistory();
      window.removeEventListener(SESSION_SAVE_NOW_EVENT, pushNow);
    };
  }, []);

  // Auto-focus first pane whenever the active workspace changes or gains its first pane
  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId) ?? null;
  // Selected while main was still stopping its shells (#504): it fell asleep
  // under the user, so start it again.
  const activeAsleep = !!activeWorkspace?.asleep;
  useEffect(() => {
    if (activeAsleep && activeWorkspaceId) useStore.getState().wakeWorkspace(activeWorkspaceId);
  }, [activeAsleep, activeWorkspaceId]);
  const dictationLeaf = activeWorkspace && focusedPaneId ? findLeaf(activeWorkspace.splitTree, focusedPaneId) : undefined;
  const dictationSurface = dictationLeaf?.surfaces[dictationLeaf.activeSurfaceIndex];
  const sideBrowserVisible = !!activeWorkspace?.browserOpen && !activeWorkspace.browserPanelDocked;
  const openBrowserWorkspaces = workspaces.filter((ws) => !ws.asleep && ws.browserOpen && !ws.browserPanelDocked);
  const toggleSideBrowser = () => {
    if (!activeWorkspace) return;
    updateWorkspaceMetadata(activeWorkspace.id, {
      browserOpen: !sideBrowserVisible,
      browserPanelStartBlank: false,
      browserPanelDocked: false,
    });
  };
  // The titlebar Git button's lit state: derived from the tree, so a Git tab
  // closed with its own × turns the button off as well.
  const gitViewOpen = !!activeWorkspace && gitSurfacesIn(activeWorkspace).length > 0;
  const handleToggleGit = useCallback(() => {
    if (!activeWorkspaceId) return;
    toggleGitView(useStore.getState(), activeWorkspaceId, focusedPaneId, `pane-${uuid()}` as PaneId);
  }, [activeWorkspaceId, focusedPaneId]);
  // During drag use live browserWidth state; otherwise use the persisted value from the
  // workspace (falls back to browserWidth for workspaces that have never been resized).
  //
  // A persisted width is clamped AGAIN here, against the window as it is right
  // now. The drag clamp only ever saw the monitor the drag happened on: a width
  // chosen at 3840px comes back verbatim at 1366px, flexShrink:0, with a second
  // unclamped panel next to it — and restore is the one path where the user did
  // not choose the bad width. Same reservation arithmetic as the drag (see
  // panel-layout.ts), so the two can never disagree.
  const rawBrowserWidth = activeWorkspace?.browserWidth ?? browserWidth;
  const rawExplorerWidth = activeWorkspace?.explorerWidth ?? explorerWidth;
  const displayBrowserWidth = isResizingBrowser ? browserWidth : clampPanelWidth(rawBrowserWidth, {
    reserved: panelReservedWidth({
      sidebarWidth: sidebarVisible ? sidebarWidth : 0,
      otherPanelOpen: explorerOpen && !explorerInSidebar,
      otherPanelWidth: rawExplorerWidth,
    }),
    min: BROWSER_MIN_WIDTH,
    viewportWidth,
  });
  const displayExplorerWidth = isResizingExplorer ? explorerWidth : clampPanelWidth(rawExplorerWidth, {
    reserved: panelReservedWidth({
      sidebarWidth: sidebarVisible ? sidebarWidth : 0,
      otherPanelOpen: sideBrowserVisible,
      otherPanelWidth: rawBrowserWidth,
    }),
    min: EXPLORER_MIN_WIDTH,
    viewportWidth,
  });

  // Open/closed is per-workspace and persisted, so the toggle writes both.
  // The store write is deliberately OUTSIDE the setState updater: an updater
  // must be pure, and StrictMode double-invokes it — which made one toggle
  // write the workspace twice.
  //
  // Under `explorerOpenByDefault` the toggle writes `explorerDismissed`, not
  // `explorerOpen`: the pref already says "open", and a close the user made
  // must survive the next workspace switch and restart (#320 — before, the
  // panel came back every time it was dismissed).
  const handleToggleExplorer = useCallback((next?: boolean) => {
    const value = next ?? !explorerOpen;
    setExplorerOpen(value);
    if (!activeWorkspaceId) return;
    if (useStore.getState().workspacePrefs.explorerOpenByDefault) {
      updateWorkspaceMetadata(activeWorkspaceId, { explorerDismissed: !value });
    } else {
      updateWorkspaceMetadata(activeWorkspaceId, { explorerOpen: value });
    }
  }, [explorerOpen, activeWorkspaceId, updateWorkspaceMetadata]);

  // Restore per-workspace on switch. Deps include explorerOpen itself, not just
  // the id: session restore can set activeWorkspaceId before (or in a separate
  // commit from) the workspace object landing in `workspaces`, so an id-only
  // dep would sample `undefined` once and never re-fire since the id didn't
  // change again.
  //
  // With `explorerOpenByDefault` on, a workspace shows the explorer unless the
  // user dismissed it there — and only once one of its terminals has a working
  // directory: before that the panel can show nothing but "this pane has not
  // reported a working directory yet" (#320). Opening it by hand still works
  // anywhere. Off, each workspace's own remembered state applies as before.
  const explorerOpenByDefault = useStore((s) => s.workspacePrefs.explorerOpenByDefault);
  const workspaceHasRoot = useStore((s) => {
    const ws = s.workspaces.find((w) => w.id === s.activeWorkspaceId);
    return !!ws && workspaceHasTerminalCwd(ws.splitTree);
  });
  useEffect(() => {
    const byDefault = explorerOpenByDefault && workspaceHasRoot && !activeWorkspace?.explorerDismissed;
    setExplorerOpen(byDefault || !!activeWorkspace?.explorerOpen);
  }, [activeWorkspaceId, activeWorkspace?.explorerOpen, activeWorkspace?.explorerDismissed, explorerOpenByDefault, workspaceHasRoot]);

  // The pane each workspace last had focused (#449). Focus is one value per
  // window, so a switch always lands on a pane the new workspace doesn't have;
  // without this the reset below sent every return trip to the first pane.
  // Recorded only while the pane belongs to the active workspace: on the render
  // that switches, `focusedPaneId` is still the previous workspace's pane.
  const lastFocusedPaneRef = useRef(new Map<WorkspaceId, PaneId>());
  useEffect(() => {
    if (!activeWorkspace || !focusedPaneId) return;
    if (findLeaf(activeWorkspace.splitTree, focusedPaneId)) {
      lastFocusedPaneRef.current.set(activeWorkspace.id, focusedPaneId);
    }
  }, [activeWorkspace?.id, activeWorkspace?.splitTree, focusedPaneId]);

  useEffect(() => {
    if (!activeWorkspace) return;
    const paneIds = getAllPaneIds(activeWorkspace.splitTree);
    if (paneIds.length > 0 && (focusedPaneId === null || !paneIds.includes(focusedPaneId))) {
      const remembered = lastFocusedPaneRef.current.get(activeWorkspace.id);
      setFocusedPaneId(remembered && paneIds.includes(remembered) ? remembered : paneIds[0]);
    }
  }, [activeWorkspace?.id, activeWorkspace?.splitTree]);

  /**
   * Publish focus before notifications can arrive after a commit. Non-terminal
   * selections clear notification focus but preserve the prompt pane's source.
   */
  useLayoutEffect(() => {
    const leaf = activeWorkspace && focusedPaneId
      ? findLeaf(activeWorkspace.splitTree, focusedPaneId)
      : undefined;
    const surface = leaf?.surfaces[leaf.activeSurfaceIndex];
    const terminalId = surface?.type === 'terminal' ? surface.id : null;
    // Keyboard navigation can select a pane that zoom keeps off-screen.
    const visible = !zoomedPaneId || zoomedPaneId === focusedPaneId;
    useStore.getState().setNotificationFocusedSurface(visible ? terminalId : null);
    if (terminalId) useStore.getState().setPromptSourceSurface(terminalId);
    return () => useStore.getState().setNotificationFocusedSurface(null);
  }, [activeWorkspace?.id, activeWorkspace?.splitTree, focusedPaneId, zoomedPaneId]);

  const handleRatioChange = useCallback(
    (leftPaneId: PaneId, rightPaneId: PaneId, ratio: number) => {
      if (!activeWorkspace) return;
      const newTree = updateRatio(activeWorkspace.splitTree, leftPaneId, rightPaneId, ratio);
      updateSplitTree(activeWorkspace.id, newTree);
    },
    [activeWorkspace, updateSplitTree],
  );

  const handlePaneFocus = useCallback((paneId: PaneId) => {
    setFocusedPaneId(paneId);
  }, []);

  const handleSidebarWidthChange = useCallback((newWidth: number) => {
    setSidebarWidth(newWidth);
  }, []);

  const handleCreateWorkspace = useCallback(() => {
    // No splitTree: createWorkspace resolves the one shared answer (#212). No
    // title either: it names the workspace after the tabs it opens with.
    const newId = createWorkspace(undefined, t);
    selectWorkspace(newId);
  }, [createWorkspace, selectWorkspace, t]);

  // Same result as the palette's `New Workspace: {name}`.
  const handleCreateWorkspaceFromLayout = useCallback((layoutId: string) => {
    // null: the layout was deleted between the menu rendering and the click.
    const newId = useStore.getState().createWorkspaceFromLayout(layoutId, t);
    if (newId) selectWorkspace(newId);
  }, [selectWorkspace, t]);

  const handleManageLayouts = useCallback(() => openSettings('Workspace'), [openSettings]);

  const handleSaveSession = useCallback(async (name: string) => {
    const state = useStore.getState();
    const session = {
      name,
      savedAt: Date.now(),
      workspaces: state.workspaces.map(ws => ({
        title: ws.title,
        titleIsDefault: ws.titleIsDefault,
        customColor: ws.customColor,
        // Pinning is part of the layout the user arranged — the auto-save has
        // always kept it, so a named save must too (issue #145).
        pinned: ws.pinned,
        shell: ws.shell,
        cwd: ws.cwd || '',
        posixCwd: ws.posixCwd || '',
        // See the auto-save path below — a named session is the case #134
        // reported, where losing a worktree's drive makes the session
        // unidentifiable after a restore.
        splitTree: dropCodeContent(dropEphemeralSurfaces(freezeSurfaceCwds(ws.splitTree))),
        browserUrl: ws.browserUrl || '',
        browserHistory: ws.browserHistory,
        browserWidth: ws.browserWidth,
        browserOpen: ws.browserOpen,
        browserPanelDocked: ws.browserPanelDocked,
        explorerOpen: ws.explorerOpen,
        explorerDismissed: ws.explorerDismissed,
        explorerWidth: ws.explorerWidth,
        explorerExpanded: ws.explorerExpanded,
        explorerShowHidden: ws.explorerShowHidden,
        asleep: ws.asleep,
        // The worktree binding survives a named save like every other field
        // (#366): dropping it turned a live checkout into an anonymous folder.
        worktree: ws.worktree,
      })),
      sidebarWidth: sidebarWidthRef.current,
      terminalPrefs: { ...state.terminalPrefs },
    };
    await window.wmux?.session?.save(session);
    window.wmux?.notification?.fire({ surfaceId: '', text: t('app.sessionSaved', 'Session "{name}" saved').replace('{name}', name), title: 'wmux' });
    // sidebarWidth is read through sidebarWidthRef (PR #131), so it is
    // deliberately not a dependency — a drag must not rebuild this callback.
  }, [t]);

  const handleLoadSession = useCallback(async (name: string) => {
    const session = await window.wmux?.session?.load(name);
    if (!session) return;
    const { replaceAllWorkspaces, setTerminalPrefs } = useStore.getState();
    replaceAllWorkspaces(session.workspaces, undefined, t);
    if (session.sidebarWidth) setSidebarWidth(session.sidebarWidth);
    if (session.terminalPrefs) setTerminalPrefs(session.terminalPrefs);
  }, [t]);

  const handleUpdateMetadata = useCallback(
    (id: WorkspaceId, partial: Partial<WorkspaceInfo>) => {
      updateWorkspaceMetadata(id, partial);
    },
    [updateWorkspaceMetadata],
  );

  const handlePaletteClose = useCallback(() => {
    setCommandPaletteOpen(false);
  }, []);

  // The palette's Actions category has always been a stub that logs and closes
  // — every entry is listed, none of them run. Fixing that wholesale means
  // hoisting useKeyboardShortcuts' handler table out of its effect, which is a
  // bigger change than #175 justifies and would put 40 untested paths into a
  // patch release.
  //
  // resetTerminal is wired anyway, because it is a *recovery* command: the
  // pane it exists for is one where the mouse is dead and the keyboard may be
  // going somewhere unexpected, and "open the palette and pick it" is the one
  // route that still works when the shortcut itself is what the user cannot
  // remember. Listing it and not running it would be worse than not listing it.
  const handlePaletteAction = useCallback((action: string) => {
    const ws = workspaces.find((w) => w.id === activeWorkspaceId);
    const leaf = ws && focusedPaneId ? findLeaf(ws.splitTree, focusedPaneId) : undefined;
    const surface = leaf?.surfaces[leaf.activeSurfaceIndex];
    const terminalSurfaceId = surface?.type === 'terminal' ? surface.id : null;

    if (isPaletteResetAction(action)) {
      dispatchPaletteReset(action, terminalSurfaceId);
    } else if (action === 'clearTerminalBuffer') {
      if (terminalSurfaceId) {
        document.dispatchEvent(new CustomEvent('wmux:clear-terminal-buffer', { detail: { surfaceId: terminalSurfaceId } }));
      }
    } else if (action === 'togglePromptOutline') {
      togglePromptOutlineFor(
        terminalSurfaceId,
        activeWorkspaceId && focusedPaneId ? { workspaceId: activeWorkspaceId, paneId: focusedPaneId } : null,
      );
    } else if (action === 'togglePinnedPrompt') {
      togglePinnedPromptFor(terminalSurfaceId);
    } else if (action === 'followOutput') {
      followOutputFor(terminalSurfaceId);
    } else if (action === 'toggleExplorer') {
      handleToggleExplorer();
    } else if (action === 'toggleDictation') {
      document.dispatchEvent(new CustomEvent('wmux:dictation-toggle'));
    } else if (action === 'lockApp') {
      void lockAppNow();
    } else if (action === 'openGitPanel') {
      if (activeWorkspaceId) openGitView(useStore.getState(), activeWorkspaceId, focusedPaneId);
    } else {
      console.log(`[wmux] Command palette action: ${action}`);
    }
    setCommandPaletteOpen(false);
  }, [workspaces, activeWorkspaceId, focusedPaneId, handleToggleExplorer]);

  const workspaceNames = useWorkspaceLabels(workspaces);

  const handleNotificationJump = useCallback(
    (workspaceId: WorkspaceId, surfaceId: SurfaceId, _paneId?: PaneId) => {
      selectWorkspace(workspaceId);
      const ws = useStore.getState().workspaces.find((w) => w.id === workspaceId);
      if (!ws) return;
      function findPaneForSurface(node: SplitNode): { paneId: PaneId; index: number } | null {
        if (node.type === 'leaf') {
          const idx = node.surfaces.findIndex((s) => s.id === surfaceId);
          if (idx !== -1) return { paneId: node.paneId, index: idx };
          return null;
        }
        return findPaneForSurface(node.children[0]) || findPaneForSurface(node.children[1]);
      }
      const found = findPaneForSurface(ws.splitTree);
      if (found) {
        setFocusedPaneId(found.paneId);
        selectSurface(workspaceId, found.paneId, found.index);
      }
      markRead(surfaceId);
    },
    [selectWorkspace, markRead, selectSurface],
  );

  /**
   * Go to one agent — the roster banner, the navigator and the jumpToBlocked
   * shortcut all land here, so "jump" means exactly one thing.
   *
   * Reads the workspaces off the store rather than the render closure: the
   * shortcut fires from a document listener whose closure can be a tick stale,
   * and a split that just happened would otherwise resolve against the old tree.
   */
  const focusAgent = useCallback((entry: AgentRosterEntry) => {
    const state = useStore.getState();
    const paneId = focusAgentTarget(
      { workspaces: state.workspaces, selectWorkspace: state.selectWorkspace, selectSurface: state.selectSurface },
      entry,
    );
    if (paneId) setFocusedPaneId(paneId);
  }, []);

  // "Go to worktree terminal" from the Git view (#362): it can switch the
  // workspace and tab through the store, but the focused PANE is this
  // component's state, so it asks through the same document-event relay.
  useEffect(() => {
    const onFocus = (e: Event) => {
      const { workspaceId, surfaceId } = (e as CustomEvent<{ workspaceId: WorkspaceId; surfaceId: SurfaceId }>).detail ?? {};
      if (!workspaceId || !surfaceId) return;
      const state = useStore.getState();
      const ws = state.workspaces.find((w) => w.id === workspaceId);
      if (!ws) return;
      for (const paneId of getAllPaneIds(ws.splitTree)) {
        const index = findLeaf(ws.splitTree, paneId)?.surfaces.findIndex((s) => s.id === surfaceId) ?? -1;
        if (index < 0) continue;
        state.selectWorkspace(workspaceId);
        state.selectSurface(workspaceId, paneId, index);
        setFocusedPaneId(paneId);
        return;
      }
    };
    document.addEventListener(FOCUS_SURFACE_EVENT, onFocus);
    return () => document.removeEventListener(FOCUS_SURFACE_EVENT, onFocus);
  }, []);

  // The shortcut lives in useKeyboardShortcuts, which has no way to reach this
  // component's state — same document-event relay as rename-surface and
  // reset-terminal use.
  useEffect(() => {
    const open = () => setAgentNavigatorOpen(true);
    document.addEventListener('wmux:open-agent-navigator', open);
    return () => document.removeEventListener('wmux:open-agent-navigator', open);
  }, []);

  // Agent office hub. The CustomEvent relay serves the keyboard shortcut
  // (useKeyboardShortcuts cannot reach this component's state); the titlebar
  // button sets the state directly via its prop.
  useEffect(() => {
    const open = () => setHubOpen(true);
    document.addEventListener('wmux:open-hub', open);
    return () => document.removeEventListener('wmux:open-hub', open);
  }, []);

  const handleToggleNotifPanel = useCallback(() => {
    setNotifPanelOpen((o) => !o);
  }, []);

  const [surfaceDrag, setSurfaceDrag] = useState<SurfaceDragPayload | null>(null);
  const [surfaceDragPreview, setSurfaceDragPreview] = useState<SurfaceDragPreview | null>(null);
  const surfaceDragRef = useRef<SurfaceDragPayload | null>(null);
  const surfaceDragPreviewRef = useRef<SurfaceDragPreview | null>(null);
  const previewFrameRef = useRef<number | null>(null);
  const pendingPreviewTargetRef = useRef<{ targetPaneId: PaneId; target: SurfaceDragPreviewTarget } | null>(null);

  const handleToggleZoom = useCallback(() => {
    setZoomedPaneId((prev) => (prev ? null : focusedPaneId));
  }, [focusedPaneId]);

  useEffect(() => {
    surfaceDragRef.current = surfaceDrag;
  }, [surfaceDrag]);

  useEffect(() => {
    surfaceDragPreviewRef.current = surfaceDragPreview;
  }, [surfaceDragPreview]);

  useEffect(() => {
    return () => {
      if (previewFrameRef.current !== null) {
        cancelAnimationFrame(previewFrameRef.current);
        previewFrameRef.current = null;
      }
    };
  }, []);

  const handleSurfaceDragStart = useCallback((payload: SurfaceDragPayload) => {
    surfaceDragRef.current = payload;
    setSurfaceDrag(payload);
  }, []);

  const handleSurfaceDragEnd = useCallback(() => {
    pendingPreviewTargetRef.current = null;
    if (previewFrameRef.current !== null) {
      cancelAnimationFrame(previewFrameRef.current);
      previewFrameRef.current = null;
    }
    surfaceDragRef.current = null;
    surfaceDragPreviewRef.current = null;
    setSurfaceDrag(null);
    setSurfaceDragPreview(null);
    document.body.classList.remove('wmux-dragging');
  }, []);

  const handleSurfaceDragPreviewTarget = useCallback((targetPaneId: PaneId, target: SurfaceDragPreviewTarget) => {
    pendingPreviewTargetRef.current = { targetPaneId, target };

    if (previewFrameRef.current !== null) return;

    previewFrameRef.current = requestAnimationFrame(() => {
      previewFrameRef.current = null;

      const pending = pendingPreviewTargetRef.current;
      const drag = surfaceDragRef.current;
      if (!pending || !drag) {
        surfaceDragPreviewRef.current = null;
        setSurfaceDragPreview(null);
        return;
      }

      const nextPreview = buildSurfaceDragPreview({
        workspaces: useStore.getState().workspaces,
        activeWorkspaceId,
        drag,
        pendingTarget: pending,
      });
      surfaceDragPreviewRef.current = nextPreview;
      setSurfaceDragPreview(nextPreview);
    });
  }, [activeWorkspaceId]);

  const handleClearSurfaceDragPreview = useCallback(() => {
    pendingPreviewTargetRef.current = null;
    if (previewFrameRef.current !== null) {
      cancelAnimationFrame(previewFrameRef.current);
      previewFrameRef.current = null;
    }
    surfaceDragPreviewRef.current = null;
    setSurfaceDragPreview(null);
  }, []);

  const handleSurfaceDragCommit = useCallback((options?: SurfaceDragCommitOptions) => {
    if (options?.clearZoom || surfaceDragPreviewRef.current) setZoomedPaneId(null);
    pendingPreviewTargetRef.current = null;
    if (previewFrameRef.current !== null) {
      cancelAnimationFrame(previewFrameRef.current);
      previewFrameRef.current = null;
    }
    surfaceDragRef.current = null;
    surfaceDragPreviewRef.current = null;
    setSurfaceDrag(null);
    setSurfaceDragPreview(null);
    document.body.classList.remove('wmux-dragging');
  }, []);

  useEffect(() => {
    if (!surfaceDrag) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') handleSurfaceDragEnd();
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [surfaceDrag, handleSurfaceDragEnd]);

  // Clear zoom when the zoomed pane no longer exists
  useEffect(() => {
    if (!zoomedPaneId || !activeWorkspace) return;
    const paneIds = getAllPaneIds(activeWorkspace.splitTree);
    if (!paneIds.includes(zoomedPaneId)) setZoomedPaneId(null);
  }, [zoomedPaneId, activeWorkspace]);

  useKeyboardShortcuts(focusedPaneId, setSettingsOpenFromShortcut, toggleSideBrowser, handleToggleNotifPanel, setFocusedPaneId, handleToggleZoom, () => handleToggleExplorer(), adjustPaneZoom);

  // Derive a title for the titlebar: active workspace title or blank
  const titlebarText = (activeWorkspace && workspaceNames.get(activeWorkspace.id)) ?? '';

  const dockExplorer = (root: SurfaceId) => {
    const st = useStore.getState();
    const ws = st.workspaces.find((w) => w.id === st.activeWorkspaceId);
    if (!ws) return;
    const paneId = `pane-${uuid()}` as PaneId;
    const surface: SurfaceRef = { id: `surf-${uuid()}`, type: 'explorer', explorerRootSurfaceId: root };
    st.updateWorkspaceMetadata(ws.id, {
      splitTree: dockPanelInWorkspace(ws.splitTree, surface, paneId),
      explorerOpen: false, explorerDismissed: true,
    });
    setExplorerOpen(false);
    setZoomedPaneId(null);
    setFocusedPaneId(paneId);
  };
  const moveExplorerSide = () => {
    useStore.getState().setWorkspacePrefs({ explorerPosition: explorerInSidebar ? 'right' : 'sidebar' });
    if (!explorerInSidebar && !sidebarVisible) toggleSidebar();
  };
  const explorerPanel = <ExplorerPanel onClose={() => handleToggleExplorer(false)} focusedPaneId={focusedPaneId}
    onMoveToWorkspace={dockExplorer} onMoveSide={moveExplorerSide} inSidebar={explorerInSidebar} />;
  const dockBrowser = (workspaceId: WorkspaceId) => {
    const st = useStore.getState();
    const ws = st.workspaces.find((w) => w.id === workspaceId);
    if (!ws) return;
    const paneId = `pane-${uuid()}` as PaneId;
    const surface: SurfaceRef = { id: `surf-${uuid()}`, type: 'browser',
      url: rememberedPanelUrl(ws.browserUrl) || st.browserPrefs.defaultUrl || undefined,
      browserHistory: ws.browserHistory };
    st.updateWorkspaceMetadata(ws.id, {
      splitTree: dockPanelInWorkspace(ws.splitTree, surface, paneId),
      browserPanelDocked: true,
      browserOpen: false,
    });
    setZoomedPaneId(null);
    setFocusedPaneId(paneId);
  };

  return (
    <div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
      {tutorialOpen && <Tutorial onClose={handleTutorialClose} />}
      {settingsOpen && (
        <SettingsWindow
          initialTab={settingsTab}
          onClose={() => setSettingsOpen(false)}
          onOpenTutorial={() => { setSettingsOpen(false); setTutorialOpen(true); }}
          inventorySurfaceId={dictationSurface?.id ?? null}
        />
      )}
      <Titlebar
        dictationSurfaceId={dictationSurface?.type === 'terminal' ? dictationSurface.id : undefined}
        title={titlebarText}
        sidebarVisible={sidebarVisible}
        onToggleSidebar={toggleSidebar}
        onSettingsClick={() => openSettings()}
        onHubClick={() => setHubOpen(true)}
        hubEnabled={hubEnabled}
        notifications={notifications}
        workspaceNames={workspaceNames}
        notificationPanelOpen={notifPanelOpen}
        onToggleNotificationPanel={handleToggleNotifPanel}
        onNotificationJump={handleNotificationJump}
        onMarkAllNotificationsRead={() => markAllRead()}
        focusMode={focusMode}
        onToggleFocusMode={() => setFocusMode((on) => !on)}
        explorerOpen={explorerOpen}
        onToggleExplorer={() => handleToggleExplorer()}
        browserOpen={sideBrowserVisible}
        onToggleBrowser={toggleSideBrowser}
        gitOpen={gitViewOpen}
        onToggleGit={handleToggleGit}
      />

      <div style={{ flex: 1, display: 'flex', overflow: 'hidden', position: 'relative' }}>
        {sidebarVisible ? (
          <Sidebar
            dockedPanel={explorerOpen && explorerInSidebar ? explorerPanel : undefined}
            workspaces={workspaces}
            activeWorkspaceId={activeWorkspaceId}
            sidebarWidth={sidebarWidth}
            onWidthChange={handleSidebarWidthChange}
            onSelect={selectWorkspace}
            onClose={requestCloseWorkspace}
            onCreate={handleCreateWorkspace}
            onCreateFromLayout={handleCreateWorkspaceFromLayout}
            onManageLayouts={handleManageLayouts}
            onRename={renameWorkspace}
            onReorder={reorderWorkspaces}
            onUpdateMetadata={handleUpdateMetadata}
            hookActivity={hookActivity}
            claudeActivity={claudeActivity}
            agentStates={agentStates}
            onSaveSession={handleSaveSession}
            onLoadSession={handleLoadSession}
            onCollapse={toggleSidebar}
            onFocusAgentPane={(wsId, paneId) => {
              selectWorkspace(wsId);
              setFocusedPaneId(paneId);
            }}
            onFocusAgent={focusAgent}
            onOpenAgentNavigator={() => setAgentNavigatorOpen(true)}
          />
        ) : (
          <div
            className="sidebar-expand-strip"
            onClick={toggleSidebar}
            onMouseDown={(e) => {
              // Allow drag-to-expand: start listening for mousemove
              e.preventDefault();
              const onMove = (ev: MouseEvent) => {
                if (ev.clientX > 20) {
                  toggleSidebar();
                  setSidebarWidth(Math.max(180, ev.clientX));
                  document.removeEventListener('mousemove', onMove);
                  document.removeEventListener('mouseup', onUp);
                }
              };
              const onUp = () => {
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onUp);
              };
              document.addEventListener('mousemove', onMove);
              document.addEventListener('mouseup', onUp);
            }}
            title={t('app.expandSidebar', 'Expand sidebar (Ctrl+B)')}
          >
            <svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor">
              <path d="M6.22 3.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L9.94 8 6.22 4.28a.75.75 0 0 1 0-1.06z"/>
            </svg>
          </div>
        )}

        {/* Middle: terminals — every AWAKE workspace stays mounted, only active is visible */}
        {/* This keeps PTYs alive when switching sessions (Claude Code etc. keep running) */}
        <div className="workspace-stage" style={{ flex: 1, overflow: 'hidden', position: 'relative', minWidth: TERMINAL_MIN_WIDTH }}>
          {customBgActive && (
            <div
              aria-hidden
              style={{
                position: 'absolute',
                inset: 0,
                background: appearancePrefs.customBackground,
                opacity: customBgOpacity,
                pointerEvents: 'none',
              }}
            />
          )}
          {workspaces.filter((ws) => !ws.asleep).map((ws) => (
            <div
              key={ws.id}
              data-workspace-id={ws.id}
              data-hidden-layer={ws.id === activeWorkspaceId ? undefined : ''}
              style={{
                position: 'absolute',
                inset: 0,
                visibility: ws.id === activeWorkspaceId ? 'visible' : 'hidden',
                pointerEvents: ws.id === activeWorkspaceId ? 'auto' : 'none',
              }}
            >
              <SplitContainer
                node={
                  ws.id === activeWorkspaceId && zoomedPaneId
                    ? (findLeaf(ws.splitTree, zoomedPaneId) ?? ws.splitTree)
                    : ws.splitTree
                }
                workspaceId={ws.id}
                focusedPaneId={ws.id === activeWorkspaceId ? focusedPaneId : null}
                onRatioChange={ws.id === activeWorkspaceId ? handleRatioChange : undefined}
                onPaneFocus={handlePaneFocus}
                paneZooms={paneZooms}
                surfaceDrag={ws.id === activeWorkspaceId ? surfaceDrag : null}
                onSurfaceDragStart={handleSurfaceDragStart}
                onSurfaceDragEnd={handleSurfaceDragEnd}
                onSurfaceDragPreviewTarget={handleSurfaceDragPreviewTarget}
                onClearSurfaceDragPreview={handleClearSurfaceDragPreview}
                onSurfaceDragCommit={handleSurfaceDragCommit}
              />
              {surfaceDrag?.workspaceId === ws.id && ws.id === activeWorkspaceId && (
                <WorkspaceDropZones workspace={ws} drag={surfaceDrag}
                  onEnd={handleSurfaceDragEnd} onClearPreview={handleClearSurfaceDragPreview}
                  onCommit={() => handleSurfaceDragCommit({ clearZoom: true })} />
              )}
              {surfaceDragPreview?.workspaceId === ws.id && ws.id === activeWorkspaceId && (
                <SplitPreviewOverlay
                  tree={surfaceDragPreview.previewTree}
                  destinationPaneId={surfaceDragPreview.destinationPaneId}
                  draggedSurfaceId={surfaceDragPreview.surfaceId}
                  workspaceShell={ws.shell}
                />
              )}
            </div>
          ))}
          {/* Every terminal in the window, mounted once and moved into the
              pane slot that shows it (#346). Renders no DOM of its own here. */}
          <TerminalHost />
        </div>

        {/* Right: file explorer panel — before the browser so the order is
            terminals │ explorer │ browser. The explorer sits adjacent to the
            terminals because that is what it acts on. */}
        {explorerOpen && !explorerInSidebar && (
          <>
            <div
              className="explorer-resize-handle"
              style={{ width: PANEL_HANDLE_WIDTH, cursor: 'col-resize', flexShrink: 0, position: 'relative' }}
              onMouseDown={(e) => {
                e.preventDefault();
                setIsResizingExplorer(true);
                const startX = e.clientX;
                const startWidth = activeWorkspace?.explorerWidth ?? explorerWidth;
                setExplorerWidth(startWidth);
                let finalWidth = startWidth;
                const onMove = (ev: MouseEvent) => {
                  const delta = startX - ev.clientX;
                  // Reserve the terminal floor, the sidebar (if visible), and
                  // the browser panel + its handle (if open) — a bare 400px
                  // ignored both and let this drag alone crush the terminal.
                  // Shared with the render clamp above via panel-layout.ts.
                  const reserved = panelReservedWidth({
                    sidebarWidth: sidebarVisible ? sidebarWidth : 0,
                    otherPanelOpen: sideBrowserVisible,
                    otherPanelWidth: activeWorkspace?.browserWidth ?? browserWidth,
                  });
                  finalWidth = clampPanelWidth(startWidth + delta, {
                    reserved, min: EXPLORER_MIN_WIDTH, viewportWidth: window.innerWidth,
                  });
                  setExplorerWidth(finalWidth);
                };
                const onUp = () => {
                  setIsResizingExplorer(false);
                  document.removeEventListener('mousemove', onMove);
                  document.removeEventListener('mouseup', onUp);
                  // Commit on mouse-up only — a store write per mousemove is
                  // what browserWidth avoids the same way.
                  if (activeWorkspaceId) {
                    updateWorkspaceMetadata(activeWorkspaceId, { explorerWidth: finalWidth });
                  }
                };
                document.addEventListener('mousemove', onMove);
                document.addEventListener('mouseup', onUp);
              }}
            />
            <div style={{ width: displayExplorerWidth, flexShrink: 0, overflow: 'hidden', position: 'relative' }}>
              {isResizingExplorer && (
                <div style={{ position: 'absolute', inset: 0, zIndex: 10, cursor: 'col-resize', background: 'transparent' }} />
              )}
              {explorerPanel}
            </div>
          </>
        )}

        {/* Keep other workspaces' open browsers mounted when this one's is closed. */}
        {openBrowserWorkspaces.length > 0 && (
          <>
            <div
              className="browser-resize-handle"
              style={{
                width: sideBrowserVisible ? PANEL_HANDLE_WIDTH : 0,
                visibility: sideBrowserVisible ? 'visible' : 'hidden',
                cursor: 'col-resize',
                flexShrink: 0,
                position: 'relative',
              }}
              onMouseDown={(e) => {
                e.preventDefault();
                setIsResizingBrowser(true);
                const startX = e.clientX;
                const startWidth = activeWorkspace?.browserWidth ?? browserWidth;
                setBrowserWidth(startWidth);
                let finalWidth = startWidth;
                const onMove = (ev: MouseEvent) => {
                  const delta = startX - ev.clientX;
                  // Same reservation as the explorer handle, mirrored: the
                  // terminal floor, the sidebar (if visible), and the
                  // explorer panel + its handle (if open).
                  const reserved = panelReservedWidth({
                    sidebarWidth: sidebarVisible ? sidebarWidth : 0,
                    otherPanelOpen: explorerOpen && !explorerInSidebar,
                    otherPanelWidth: activeWorkspace?.explorerWidth ?? explorerWidth,
                  });
                  finalWidth = clampPanelWidth(startWidth + delta, {
                    reserved, min: BROWSER_MIN_WIDTH, viewportWidth: window.innerWidth,
                  });
                  setBrowserWidth(finalWidth);
                };
                const onUp = () => {
                  setIsResizingBrowser(false);
                  document.removeEventListener('mousemove', onMove);
                  document.removeEventListener('mouseup', onUp);
                  if (activeWorkspaceId) updateWorkspaceMetadata(activeWorkspaceId as any, { browserWidth: finalWidth });
                };
                document.addEventListener('mousemove', onMove);
                document.addEventListener('mouseup', onUp);
              }}
            >
              <div style={{
                position: 'absolute',
                left: '50%',
                top: 0,
                bottom: 0,
                width: 1,
                background: 'rgba(255,255,255,0.04)',
                transform: 'translateX(-50%)',
              }} />
            </div>
            <div style={{
              width: displayBrowserWidth, flexShrink: 0, overflow: 'hidden',
              position: sideBrowserVisible ? 'relative' : 'absolute', right: 0, top: 0, bottom: 0,
              visibility: sideBrowserVisible ? 'visible' : 'hidden',
            }}>
              {isResizingBrowser && (
                <div style={{
                  position: 'absolute', inset: 0, zIndex: 10,
                  cursor: 'col-resize', background: 'transparent',
                }} />
              )}
              {/* Browser close button */}
              <button
                onClick={() => {
                  if (activeWorkspaceId) updateWorkspaceMetadata(activeWorkspaceId, { browserOpen: false });
                }}
                style={{
                  position: 'absolute', top: 6, right: 8, zIndex: 20,
                  background: 'rgba(0,0,0,0.5)', border: 'none', color: '#999',
                  cursor: 'pointer', fontSize: 14, padding: '2px 6px', lineHeight: 1,
                  borderRadius: 3, backdropFilter: 'blur(4px)',
                }}
                onMouseEnter={(e) => { (e.target as HTMLElement).style.color = '#fff'; (e.target as HTMLElement).style.background = 'rgba(220,50,50,0.7)'; }}
                onMouseLeave={(e) => { (e.target as HTMLElement).style.color = '#999'; (e.target as HTMLElement).style.background = 'rgba(0,0,0,0.5)'; }}
                title={t('app.closeBrowserPanel', 'Close browser panel')}
              >×</button>
              {/* Keep open panels mounted across switches, with only the active one visible.
                  Hidden with `visibility`, not `display: none`, like a
                  workspace's own panes: a webview under `display: none` cannot
                  be kept painting, so an agent driving another workspace's
                  panel could not take a screenshot. */}
              {openBrowserWorkspaces.map((ws) => (
                <div
                  key={`browser-${ws.id}`}
                  style={{
                    position: 'absolute',
                    inset: 0,
                    visibility: ws.id === activeWorkspaceId ? 'visible' : 'hidden',
                  }}
                >
                  <HibernatingBrowserPane
                    hibernateAfterMinutes={browserPrefs.hibernateHiddenAfterMinutes}
                    onMoveToWorkspace={() => dockBrowser(ws.id)}
                    surfaceId={`browser-${ws.id}`}
                    visible={ws.id === activeWorkspaceId}
                    // `|| undefined`, not `??` (issue #212). A workspace that has
                    // never opened its browser is saved with `browserUrl: ''`,
                    // and `''` is a value — it satisfies `??` and defeats
                    // BrowserPane's default parameter, so a RESTORED workspace
                    // opened the panel blank while a new one showed the start
                    // page. Falling through empty is what makes the two agree,
                    // and what gives `defaultUrl` somewhere to apply.
                    //
                    // `rememberedStartPage` drops a remembered URL that is
                    // wmux's OWN GitHub repo (#232). Nobody chose that value —
                    // it is the old hardcoded default, written back here by
                    // `onUrlChange` firing for the initial load, which is how
                    // the panel ended up reopening github.com/amirlehmam/wmux
                    // (and, one click later, its issue tracker) on every launch.
                    initialUrl={ws.browserPanelStartBlank ? BROWSER_BLANK_PAGE : rememberedPanelUrl(ws.browserUrl) || browserPrefs.defaultUrl || undefined}
                    // Guarded the way the split-tree pane already guards it: a
                    // blank surface and the vendor page are not places the user
                    // navigated to, so neither is remembered as one.
                    onUrlChange={(url) => {
                      if (shouldRememberPanelUrl(url)) updateWorkspaceMetadata(ws.id, { browserUrl: url, browserPanelStartBlank: false });
                    }}
                    // Back/Forward across a restart (#315). BrowserPane uses it
                    // only when its active page is the initialUrl above, so the
                    // #232 rules keep deciding which page opens.
                    initialHistory={ws.browserHistory}
                    onHistoryChange={(history) => {
                      if (shouldRememberPanelUrl(activeHistoryUrl(history))) {
                        updateWorkspaceMetadata(ws.id, { browserHistory: history });
                      }
                    }}
                  />
                </div>
              ))}
            </div>
          </>
        )}
      </div>

      {commandPaletteOpen && (
        <CommandPalette
          onClose={handlePaletteClose}
          onAction={handlePaletteAction}
        />
      )}

      {agentNavigatorOpen && (
        <AgentNavigator
          onClose={() => setAgentNavigatorOpen(false)}
          onFocusAgent={focusAgent}
        />
      )}

      {hubOpen && (
        <HubView
          onClose={() => setHubOpen(false)}
          onFocusAgent={focusAgent}
        />
      )}

      {cheatSheetOpen && <ShortcutCheatSheet onClose={closeCheatSheet} />}

      <ConfirmCloseDialog />
      <ConfirmWorktreeCloseDialog />
      <ConfirmCloseSurfaceDialog />
      <SaveLayoutDialog />

      {broadcastInputActive && (
        <div className="broadcast-input-banner" title={t('app.broadcastInputTooltip', 'Typed input is sent to every terminal pane in this workspace')}>
          {t('app.broadcastInputBanner', 'Broadcast input ON — typing goes to all panes (Ctrl+Alt+B to stop)')}
        </div>
      )}

      {/* Transparency changes that need the window rebuilt. Actionable rather
          than informational: the setting is already saved, so the only thing
          left between the user and seeing it is the relaunch. */}
      {transparencyPending && (
        <div className="restart-banner" role="status">
          <span>{t('app.transparencyRestartBanner', 'Transparency change needs a restart to take effect.')}</span>
          <button
            className="restart-banner__btn"
            onClick={() => window.wmux?.window?.relaunch?.()}
          >
            {t('app.restartNow', 'Restart now')}
          </button>
        </div>
      )}
    </div>
  );
}
