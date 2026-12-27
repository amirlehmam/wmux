import { app, BrowserWindow, ipcMain, session, shell } from 'electron';
import { registerIpcHandlers, agentManager, ptyManager, reapOrphanedPtys, sshDetector, agentIdentity, replayRemoteBindings, terminalHistory } from './ipc-handlers';
import { prepareAgentSpawn } from './agent-spawn-window';
import { sequenceFrom, splitSequencedReport } from './ssh-detect';
import { handleDetectionV2 } from './detection-rpc';
import { isPtyCrashGuardInstalled } from './pty-manager';
import { logDiagnostic, getDiagnosticsPath } from './crash-diagnostics';
import { armExitWatchdog } from './exit-watchdog';
import { isChatGPTDictationContents } from './chatgpt-dictation-host';
import { planQuit } from './quit-sequence';
import { handleBrowserV2 } from './v2-browser';
import { pickBrowserSurface } from './browser-engine-surface';
import {
  windowOpenPolicy,
  willNavigatePolicy,
  webviewWindowOpenPolicy,
  needsAppWindowNavigationLock,
  popupWindowTitle,
} from './webview-navigation';
import { correctedDashboardHeaders, DASHBOARD_HEADER_FILTER } from './dashboard-content-type';
import {
  agentBrowserNeedsTeardown,
  agentBrowserTeardownDeps,
  QUIT_TEARDOWN_BUDGET_MS,
  reconcileOrphanSessions,
  teardownAgentBrowser,
  withDeadline,
} from './agent-browser-runtime';
import { verifyRestoredWorktrees } from './git-worktree';
import { handleBridgeV2 } from './v2-bridge';
import { handleSetIndicator } from './workspace-indicator-rpc';
import { handleSetSshTarget, listSshTargets } from './ssh-targets';
import { closeSshMasters } from './ssh-master';
import { anyWindowShowsWorkspace, warmWorkspace } from './exec-warm';
import { pushWorkspaceGit, remoteBranchStatus } from './ssh-branch';
import { noteAgentEdit } from './exec-snapshot';
import { shutdownExecWorkers } from './exec-worker';
import { distributeAgents, PaneLoadInfo } from './agent-manager';
import {
  resolveSpawnTarget,
  resolveSpawnWorkspace,
  resolveSpawnPaneLoads,
  SpawnTargetError,
  type SpawnTargetLookups,
} from './agent-spawn-target';
import { PipeServer } from './pipe-server';
import { PortScanner } from './port-scanner';
import { CDPProxy } from './cdp-proxy';
import { IPC_CHANNELS, SurfaceId, BrowserEngine, PaneId, WorkspaceId } from '../shared/types';
import { getPipePath, getAppDataDir, ensurePipeToken, getAppUserModelId } from '../shared/instance';
import { isFileEditTool } from '../shared/agent-tools';
import { resolveUserDataDir } from './chromium-profile';
import { WORKSPACE_MANIFEST_METHODS, handleWorkspaceManifestV2, pickAndOpenManifest, type ManifestHostDeps } from './workspace-manifest-v2';
import {
  loadSession,
  handleVersionChange,
  savedVersion,
  SessionData,
  DEFAULT_SNAPSHOT_MINUTES,
  layoutFingerprint,
  shouldSnapshot,
  writeSessionSnapshot,
} from './session-persistence';
import { randomUUID } from 'crypto';
import { SessionFlushWaiters, SESSION_FLUSH_TIMEOUT_MS } from './session-flush';
import { hardenWebviewPreferences } from './webview-prefs';
import { ignoreMenuShortcutsInGuest } from './webview-menu-shortcuts';
import { forwardGuestKeys } from './webview-guest-keys';
import { applyHistoryRestore, claimHistoryRestore, forgetHistoryRestore, parkHistoryRestore } from './browser-history-restore';
import { stampAgentSessionIds } from './agent-session-persistence';
import { noteIconRevision } from './icon-cache';
import { installGpuWatchdog } from './gpu-watchdog';
import { getAgentState, currentPromptId, currentPromptView, reportAgentSession, isAnsweringInput, noteHumanInput, onAgentStateBroadcast, onAgentSessionChanged, releaseAgyAtPrompt, listAgentStates, WORKING_TRUST_MS } from './agent-state';
import { getAwakeManager, bindAwakeToAgentStates } from './awake-manager';
import { applyLockToWindow, getAppLock, LOCKED_PIPE_MESSAGE, refusedWhileLocked } from './app-lock';
import {
  pruneDeadClaudeSessions,
  listKnownTranscriptIds,
} from './claude-resume';
import { pruneDeadQwenSessions, listKnownQwenSessionIds } from './qwen-resume';
import { pruneDeadOmpSessions } from './omp-resume';
import { pruneDeadPiSessions } from './pi-resume';
import { sessionWindows, MAX_RESTORED_WINDOWS } from './session-windows';
import { WindowManager, appIconCandidates, getAppIcon } from './window-manager';
import { AppTray } from './app-tray';
import { initAutoUpdater, requestUpdateNow, getUpdateState } from './updater';
import { sweepUpdateLeftovers, UPDATE_SWEEP_DELAY_MS } from './zip-updater';
import { initUpdateChecker, getLatestUpdate } from './update-checker';
import { getChangelog } from './changelog';
import { initAgentIntegration } from './agent-integration';
import {
  applyExternalActivity, markSubagentStop, markAllAgentsDone, reportSubagent, endDeclaredSubagents, endBackgroundTasks,
} from './claude-observer';
import { handleAgentStateV2, setAnswerWriter, deliverAnswer } from './agent-state-rpc';
import { applyHookToAgentState, hookEventName, type HookOrigin } from './agent-hook-bridge';
import { startOrchestrationWatcher } from './orchestration-watcher';
import { readMarkdownFile } from './markdown-file';
import { grantFilePath, clearFileGrants } from './file-grants';
import { directoryFromArgv } from './shell-context-menu';
import { trackGuestContextMenu } from './browser-tools';
import { reportExplorerCwd } from './explorer-roots';
import { ensurePowerShellShim } from './powershell-shim';
import { installPageZoom } from './webcontents-zoom';
import { installAppMenu } from './app-menu';
import { loadSettings } from './settings-store';
import { translateKeyName } from './pty-keys';
import { initRemoteConsole, getRemoteConsole, handleRemoteConsoleV2 } from './remote-console';
import type { ConsoleOps } from './remote-console/contract';
import { pickNoticeTarget } from './remote-console/notice-target';
import type { RemoteConsoleStatus } from '../shared/remote-console-config';
import type { V1Command } from './pipe-server';
import fs from 'fs';
import os from 'os';
import path from 'path';

// ─── browser.get_engine / browser.set_engine ────────────────────────────────
//
// These are handled here rather than in v2-browser.ts's `handleBrowserV2`
// (out of scope for this change) even though their names start with
// `browser.` — `routeSpecialV2` below checks for them BEFORE the generic
// `browser.*` delegation, or they would fall into `runBrowserCommandForTarget`'s
// verb switch and be rejected as `Unknown: browser.get_engine`.

/** What resolving a terminal `caller` to ITS bound browser surface found. */
type CallerBrowserResolution =
  | { kind: 'found'; surfaceId: string }
  // No browser surface exists yet in the caller's workspace. Carries the
  // window + workspaceId so a `set` can create one there; a `get` just
  // answers 'web' without creating anything (see handleBrowserEngineV2).
  | { kind: 'none'; win: BrowserWindow; workspaceId: string }
  | { kind: 'ambiguous' }
  | { kind: 'unresolved' };

/**
 * Resolve which browser surface a terminal `caller` (e.g. $WMUX_SURFACE_ID) is
 * effectively bound to, for `browser.get_engine` / `browser.set_engine`.
 *
 * `wmux browser <verb>` already resolves a caller to ITS OWN browser surface
 * (issue #62) — but that binding (`callerBrowserSurface` in v2-browser.ts) is
 * a private module-level map in a file this change does not touch. So this
 * does NOT read or write that map; it re-derives an answer from the same
 * renderer bridge globals v2-browser.ts's `resolveBrowserWcId` uses
 * (`__wmux_getWorkspaceIdForSurface`, `__wmux_listBrowserSurfaces`,
 * `__wmux_splitPane`) — the ones that actually own the split-tree state.
 *
 * That is safe, not just convenient: a surface this creates is never added to
 * v2-browser.ts's private `boundBrowserSurfaces` set either, so it is still
 * "unowned" and gets adopted normally the first time the same caller runs a
 * REAL browser verb — the two paths agree without sharing state.
 *
 * More than one existing browser surface in the caller's workspace (e.g. two
 * agents that already each own one) is refused rather than guessed at:
 * silently picking one risks flipping the WRONG agent's browser, exactly the
 * cross-talk issue #62 exists to prevent.
 */
async function resolveCallerBrowserSurface(caller: string): Promise<CallerBrowserResolution> {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    const workspaceId: string | null = await win.webContents.executeJavaScript(
      `window.__wmux_getWorkspaceIdForSurface?.(${JSON.stringify(caller)}) ?? null`,
    );
    if (!workspaceId) continue;
    const existing: string[] = await win.webContents.executeJavaScript(
      `window.__wmux_listBrowserSurfaces?.(${JSON.stringify(workspaceId)}) ?? []`,
    );
    const picked = pickBrowserSurface(caller, existing);
    if (picked.kind !== 'none') return picked;
    return { kind: 'none', win, workspaceId };
  }
  return { kind: 'unresolved' };
}

/** Ask every window whether `surfaceId` is a browser surface, and its engine. */
async function readBrowserEngine(surfaceId: string): Promise<BrowserEngine> {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    const engine = await win.webContents.executeJavaScript(
      `window.__wmux_getBrowserEngine?.(${JSON.stringify(surfaceId)}) ?? 'web'`,
    );
    if (engine === 'agent') return 'agent';
  }
  return 'web';
}

/** Ask every window to flip `surfaceId`'s engine. True the moment one takes it. */
async function writeBrowserEngine(surfaceId: string, engine: BrowserEngine): Promise<boolean> {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    const ok = await win.webContents.executeJavaScript(
      `window.__wmux_setBrowserEngine?.(${JSON.stringify(surfaceId)}, ${JSON.stringify(engine)}) ?? false`,
    );
    if (ok) return true;
  }
  return false;
}

/**
 * Failure branches shared by get/set once a `caller` (no explicit
 * `surfaceId`) needs resolving. Split out of the get/set handlers below
 * purely to keep each of THEIR cognitive complexity down — every branch here
 * ends in `respondError` and returns, so the caller only has to check for a
 * truthy return to know whether it already answered.
 */
function respondResolutionFailure(
  method: string,
  caller: string,
  resolution: Extract<CallerBrowserResolution, { kind: 'ambiguous' | 'unresolved' }>,
  respondError: (code: number, message: string) => void,
): void {
  if (resolution.kind === 'ambiguous') {
    respondError(-32000, `${method}: surface ${caller} has more than one browser pane in its workspace — pass --surface <id> to pick one`);
  } else {
    respondError(-32000, `${method}: no workspace found for surface ${caller} — is it a live terminal surface?`);
  }
}

/** `browser.get_engine`. See `handleBrowserEngineV2` for the params contract. */
async function handleGetEngine(
  params: any,
  respond: (result: any) => void,
  respondError: (code: number, message: string) => void,
): Promise<void> {
  let surfaceId: string | undefined = params?.surfaceId;
  if (!surfaceId) {
    const caller: string | undefined = params?.caller;
    if (!caller) {
      respondError(-32602, 'browser.get_engine: surface required — pass --surface <id>, or run from inside a pane so $WMUX_SURFACE_ID is set');
      return;
    }
    const resolution = await resolveCallerBrowserSurface(caller);
    if (resolution.kind === 'found') {
      surfaceId = resolution.surfaceId;
    } else if (resolution.kind === 'none') {
      // Nothing bound yet: the next REAL browser verb from this caller would
      // create a 'web' pane by default, so that is the honest answer — no
      // need to create anything just to answer a query.
      respond({ engine: 'web' });
      return;
    } else {
      respondResolutionFailure('browser.get_engine', caller, resolution, respondError);
      return;
    }
  }
  if (!surfaceId) { respondError(-32000, 'browser.get_engine: could not resolve a browser surface'); return; }
  respond({ engine: await readBrowserEngine(surfaceId) });
}

/** `browser.set_engine`. See `handleBrowserEngineV2` for the params contract. */
async function handleSetEngine(
  params: any,
  respond: (result: any) => void,
  respondError: (code: number, message: string) => void,
): Promise<void> {
  const engine: BrowserEngine | undefined = params?.engine;
  if (engine !== 'web' && engine !== 'agent') {
    respondError(-32602, `browser.set_engine: engine must be "web" or "agent" (got ${JSON.stringify(params?.engine)})`);
    return;
  }

  let surfaceId: string | undefined = params?.surfaceId;
  if (!surfaceId) {
    const caller: string | undefined = params?.caller;
    if (!caller) {
      respondError(-32602, 'browser.set_engine: surface required — pass --surface <id>, or run from inside a pane so $WMUX_SURFACE_ID is set');
      return;
    }
    const resolution = await resolveCallerBrowserSurface(caller);
    if (resolution.kind === 'found') {
      surfaceId = resolution.surfaceId;
    } else if (resolution.kind === 'none') {
      const created = await resolution.win.webContents.executeJavaScript(
        `window.__wmux_splitPane?.({ direction: 'horizontal', type: 'browser', workspaceId: ${JSON.stringify(resolution.workspaceId)} }) ?? null`,
      );
      if (!created?.surfaceId) {
        respondError(-32000, `browser.set_engine: could not create a browser pane for surface ${caller}`);
        return;
      }
      surfaceId = created.surfaceId;
    } else {
      respondResolutionFailure('browser.set_engine', caller, resolution, respondError);
      return;
    }
  }
  if (!surfaceId) { respondError(-32000, 'browser.set_engine: could not resolve a browser surface'); return; }

  const ok = await writeBrowserEngine(surfaceId, engine);
  if (!ok) {
    respondError(-32000, `browser.set_engine: surface ${surfaceId} does not exist or is not a browser surface`);
    return;
  }
  respond({ engine });
}

/**
 * `browser.get_engine` / `browser.set_engine`.
 *
 * Params carry either an explicit `surfaceId` (a known browser surface —
 * always used as-is) or a `caller` (a terminal surface, the shape every other
 * `browser.*` verb already accepts, forwarded here by `cmdBrowser`'s existing
 * `--surface`/`$WMUX_SURFACE_ID` handling with no CLI-side special-casing).
 * Neither present is the one case Part 2 asks for directly: -32602, since
 * there is nothing to resolve.
 */
function handleBrowserEngineV2(
  method: string,
  params: any,
  respond: (result: any) => void,
  respondError: (code: number, message: string) => void,
): void {
  if (params?.panel !== undefined) {
    handleBrowserV2(method, params, respond, respondError);
    return;
  }
  const task = method === 'browser.set_engine'
    ? handleSetEngine(params, respond, respondError)
    : handleGetEngine(params, respond, respondError);
  task.catch((err: any) => respondError(-32000, err?.message ?? String(err)));
}

// Route the V2 methods that live in their own modules: browser.* (per-caller
// isolated routing, issue #62) and the uniform renderer-bridge methods. Returns
// true when the method was handled here so the main switch can be skipped.
// What workspace manifests (#284) need from main: the one typed-delivery path
// into a live PTY (#251), and main.log.
const manifestHost: ManifestHostDeps = {
  deliver: (surfaceId, commands) => !isQuitting && ptyManager.deliverCommands(surfaceId as SurfaceId, commands),
  log: (event, fields) => logDiagnostic(event, fields),
};

function routeSpecialV2(
  request: { method: string; params?: any },
  respond: (result: any) => void,
  respondError: (code: number, message: string) => void,
): boolean {
  // The Remote Console's ONLY pipe method, read-only (#254, I2). An exact
  // match rather than a prefix: pairing, enabling and revoking deliberately
  // have no pipe method, so no other name may ever route there.
  if (request.method === 'remote.status') { handleRemoteConsoleV2(request.method, request.params, respond, respondError); return true; }
  // Workspace manifests (#284). Exact names, matched before the bridge table
  // that owns the other workspace.* methods. None of them can grant trust.
  if (WORKSPACE_MANIFEST_METHODS.has(request.method)) {
    handleWorkspaceManifestV2(request.method, request.params, respond, respondError, manifestHost);
    return true;
  }
  // Asks every window, not the bridge's one, and errors on a miss: see workspace-indicator-rpc.ts.
  if (request.method === 'workspace.set_indicator') {
    handleSetIndicator(request.params, BrowserWindow.getAllWindows(), respond, respondError)
      .catch((err: Error) => respondError(-32000, err.message));
    return true;
  }
  // The remote host a workspace's session lives on. Same shape as the
  // indicator: every window is asked, a miss is an error. See ssh-targets.ts.
  if (request.method === 'workspace.set_ssh_target') {
    // After a target is SET, the sidebar's branch and dirty marker are read from
    // the remote host once (a failure leaves the sidebar as it was). No poller: the
    // Git view refreshes them again whenever it refreshes.
    handleSetSshTarget(request.params, BrowserWindow.getAllWindows(), respond, respondError,
      async (workspaceId, target) => {
        // And the worker is started ahead of the first click, if the workspace is on screen.
        void warmWorkspace(workspaceId, undefined, () => anyWindowShowsWorkspace(BrowserWindow.getAllWindows(), workspaceId));
        await pushWorkspaceGit(BrowserWindow.getAllWindows(), workspaceId, await remoteBranchStatus(target));
      })
      .catch((err: Error) => respondError(-32000, err.message));
    return true;
  }
  // get_engine/set_engine must be caught BEFORE the generic browser.*
  // delegation just below, or they fall into handleBrowserV2's verb switch
  // and are rejected as `Unknown: browser.get_engine` (-32601).
  if (request.method === 'browser.get_engine' || request.method === 'browser.set_engine') {
    handleBrowserEngineV2(request.method, request.params, respond, respondError);
    return true;
  }
  if (request.method.startsWith('browser.')) {
    handleBrowserV2(request.method, request.params, respond, respondError);
    return true;
  }
  if (request.method.startsWith('window.')) {
    return handleWindowV2(request.method, request.params, respond, respondError);
  }
  if (request.method === 'pane.codex_restore_config') {
    const prefs = loadSettings()['wmux-workspace-prefs'] as { restoreCodexSessions?: boolean } | undefined;
    respond({ enabled: !isQuitting && ptyManager.has(request.params?.surfaceId) && prefs?.restoreCodexSessions === true });
    return true;
  }
  // The CLI exiting because wmux is shutting down must not erase recovery IDs.
  // A quitting wmux kills every PTY, and an agent that exits because of it did
  // not choose to end its conversation — keep the handle for restore. Claude's
  // release is `pane.release_agent`, sent by its SessionEnd hook as the PTY
  // dies, and gets the same refusal.
  if ((request.method === 'pane.release_codex_session' || request.method === 'pane.release_opencode_session' ||
       request.method === 'pane.release_omp_session' || request.method === 'pane.release_pi_session' ||
       request.method === 'pane.release_agent') && isQuitting) {
    respond({ released: false });
    return true;
  }
  // Declared agent state (issue #128) — pane.report_agent and friends.
  if (handleAgentStateV2(request.method, request.params, respond, respondError)) return true;
  return handleBridgeV2(request.method, request.params, respond, respondError);
}

// The impure half of agent-spawn-target.ts (#242): every question it asks is a
// round trip into a renderer, because the split tree lives in the Zustand store
// and main has no copy of it.
//
// Two rules, both the ones `engineForSurface` in v2-browser.ts learned:
//
//  - ASK EVERY WINDOW, first real answer wins. A workspace is not a window
//    (#143), so the first window's store knows nothing about a pane in the
//    second — and here a miss is not a benign fallback, it is the -32602 the
//    caller gets told their live pane does not exist.
//  - `?.` and a `.catch` on every call, so a renderer that is reloading, a
//    destroyed webContents, or a window that predates these globals degrades to
//    "this window doesn't have it" instead of failing the whole spawn.
const spawnTargetLookups: SpawnTargetLookups = {
  async workspaceForPane(paneId: string): Promise<string | null> {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      const owner = await win.webContents
        .executeJavaScript(`window.__wmux_getWorkspaceIdForPane?.(${JSON.stringify(paneId)}) ?? null`)
        .catch(() => null);
      if (owner) return owner as string;
    }
    return null;
  },
  // The caller's own workspace (#246), through the same `__wmux_locateSurface`
  // resolveCallerTarget uses for layout/pane verbs, so "the caller's workspace"
  // cannot mean two different things depending on which verb asked.
  async workspaceForSurface(surfaceId: string): Promise<string | null> {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      const found = await win.webContents
        .executeJavaScript(`window.__wmux_locateSurface?.(${JSON.stringify(surfaceId)})?.workspaceId ?? null`)
        .catch(() => null);
      if (found) return found as string;
    }
    return null;
  },
  async activeWorkspaceId(): Promise<string | null> {
    const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
    if (!win) return null;
    return await win.webContents
      .executeJavaScript('window.__wmux_getActiveWorkspaceId?.() ?? null')
      .catch(() => null);
  },
  async paneLoads(workspaceId: string): Promise<PaneLoadInfo[]> {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      const loads = await win.webContents
        .executeJavaScript(`window.__wmux_getPaneLoads?.(${JSON.stringify(workspaceId)}) ?? []`)
        .catch(() => []);
      if (Array.isArray(loads) && loads.length > 0) return loads as PaneLoadInfo[];
    }
    return [];
  },
};

// Pick which pane each agent in a batch lands in, per distribution strategy.
function resolveAgentAssignments(strategy: string, count: number, paneLoads: any[]): string[] {
  if (strategy === 'stack') {
    const sorted = [...paneLoads].sort((a, b) => a.tabCount - b.tabCount);
    return Array.from({ length: count }, () => sorted[0].paneId);
  }
  if (strategy !== 'distribute') {
    console.warn('[wmux] split strategy not yet implemented, falling back to distribute');
  }
  return distributeAgents(count, paneLoads);
}

// Spawn each agent in a batch into its assigned pane, broadcasting updates.
// Per-agent failures are captured as { error } so one bad agent can't fail the batch.
function spawnAgentBatch(
  agentParams: any[],
  assignments: string[],
  workspaceId: any,
  spawnAgent: typeof agentManager.spawn,
): any[] {
  const results: any[] = [];
  agentParams.forEach((p, i) => {
    try {
      const agentCmd = p.cmd || p.prompt; // accept both 'cmd' and 'prompt'
      if (!agentCmd) { results.push({ error: `Agent ${i}: missing required field 'cmd'` }); return; }
      const result = spawnAgent({ ...p, cmd: agentCmd, paneId: assignments[i] as any, workspaceId });
      BrowserWindow.getAllWindows().forEach((w) => {
        if (!w.isDestroyed()) {
          w.webContents.send(IPC_CHANNELS.AGENT_UPDATE, {
            type: 'spawned', ...result, paneId: assignments[i], workspaceId, label: p.label,
          });
        }
      });
      results.push(result);
    } catch (err: any) { results.push({ error: err.message }); }
  });
  return results;
}

const windowManager = new WindowManager();

// Closing a window should forget its saved workspaces — otherwise the merged
// session file keeps them and they reappear as a ghost window next launch
// (issue #118). Two cases deliberately do NOT prune: shutdown, and closing the
// *last* window, which is how most people quit wmux and must still persist
// everything for the next launch.
windowManager.onWindowClosed = (id, webContentsId) => {
  clearFileGrants(webContentsId);
  terminalHistory.closeWindow(id, webContentsId, isQuitting, windowManager.getCount());
};

// Agent exit → renderer. Without this broadcast, sidebar agent lines would
// pulse "running" forever: agentMeta is only written at spawn, and the old
// 3s agent.list poll that used to sync statuses is gone. Mirrors the
// 'spawned' AGENT_UPDATE emissions above.
agentManager.setOnAgentExit((info) => {
  BrowserWindow.getAllWindows().forEach((w) => {
    if (!w.isDestroyed()) {
      w.webContents.send(IPC_CHANNELS.AGENT_UPDATE, {
        type: 'exited', surfaceId: info.surfaceId, exitCode: info.exitCode,
      });
    }
  });
});

// window.* V2 methods (issue #78) run entirely in the main process against
// windowManager — no renderer bridge involved. Returns true when handled so
// the main dispatch switch can be skipped.
function handleWindowV2(
  method: string,
  params: any,
  respond: (result: any) => void,
  respondError: (code: number, message: string) => void,
): boolean {
  switch (method) {
    case 'window.create':
      // Second OS window — lets users spread workspaces across monitors
      // without a second wmux instance. Same code path as the Ctrl+Shift+N
      // shortcut, just reachable from the CLI/agents.
      respond({ windowId: windowManager.createWindow() });
      return true;
    case 'window.list':
      respond({ windows: windowManager.listWindows() });
      return true;
    case 'window.focus': {
      const id = params?.id || params?.windowId;
      if (!id) { respondError(-32602, 'Missing window id'); return true; }
      windowManager.focusWindow(id);
      respond({ ok: true });
      return true;
    }
    default:
      return false;
  }
}
// Per-instance secret that authenticates privileged (V2) pipe requests.
// Generated/persisted once per APPDATA dir and injected into spawned shells
// as WMUX_PIPE_TOKEN so the CLI and hooks can authenticate.
const pipeToken = ensurePipeToken();
process.env.WMUX_PIPE_TOKEN = pipeToken;
const pipeServer = new PipeServer(getPipePath(), pipeToken);
const portScanner = new PortScanner();
const cdpProxy = new CDPProxy();

// Strip MOTW (Mark of the Web) Zone.Identifier ADS from app directory.
// Windows blocks taskbar pinning and shows security warnings for downloaded files.
// Removing the :Zone.Identifier alternate data stream fixes this transparently.
function stripMotw(): void {
  if (process.platform !== 'win32') return;
  const appDir = path.dirname(process.execPath);
  const stripDir = (dir: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stripDir(full);
      } else if (/\.(exe|dll|node|lnk)$/i.test(entry.name)) {
        fs.unlink(full + ':Zone.Identifier', () => {});
      }
    }
  };
  stripDir(appDir);
}

// Auto-save debounce handle
let autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
// Set on before-quit so the final round of session:save replies is merged
// instead of pruned — during shutdown every window is being destroyed, and
// "forget windows that no longer exist" would erase the whole file (issue #118).
let isQuitting = false;
const AUTO_SAVE_INTERVAL_MS = 30_000;
// Closes and quits that wait for a window's last `session:save` (issue #285).
const sessionFlush = new SessionFlushWaiters();
// before-quit's own flush has run; the re-issued quit goes straight through.
let quitFlushDone = false;

/** Ask one window for its state and resolve once it is on disk (or timed out). */
function flushSessionFrom(win: BrowserWindow): Promise<boolean> {
  if (win.isDestroyed()) return Promise.resolve(false);
  const token = randomUUID();
  const deadline = Date.now() + SESSION_FLUSH_TIMEOUT_MS;
  const saved = sessionFlush.wait(win.webContents.id, token);
  win.webContents.send(IPC_CHANNELS.SESSION_REQUEST, { token, deadline });
  return saved;
}

// ─── Scheduled layout snapshots (issue #238) ─────────────────────────────────
//
// No timer of its own. The 30-second auto-save cycle above already asks every
// window for its state and hands the merged result to `saveSession`, which is
// exactly the data a snapshot is made of — so the snapshot rides that tick and
// decides whether this is the one. A second timer would mean a second, slightly
// different idea of what the current layout is, and would have to ask the
// renderer for it all over again.
//
// Both of these are per-run: a snapshot on the first tick after launch is a
// feature, not a bug — that is the state the last run left behind, which is
// precisely what a person goes looking for after losing something.
let lastSnapshotAt = 0;
let lastSnapshotFingerprint = '';

/**
 * The `sessionSnapshotMinutes` pref, read off settings.json at tick time the way
 * `confirmAppClose` and `gpuWatchdog` are — the renderer persists it there
 * synchronously, so no IPC and no restart. An absent key means an install that
 * predates the feature, which gets the default rather than nothing.
 */
function snapshotIntervalMinutes(): number {
  try {
    const prefs = loadSettings()['wmux-workspace-prefs'] as { sessionSnapshotMinutes?: unknown } | undefined;
    const raw = prefs?.sessionSnapshotMinutes;
    return typeof raw === 'number' ? raw : DEFAULT_SNAPSHOT_MINUTES;
  } catch {
    return DEFAULT_SNAPSHOT_MINUTES;
  }
}

/** Snapshot this save, if the clock and the layout both say it is worth one. */
function maybeSnapshotSession(data: SessionData): void {
  const fingerprint = layoutFingerprint(data);
  const now = Date.now();
  if (!shouldSnapshot({
    now,
    lastAt: lastSnapshotAt,
    intervalMinutes: snapshotIntervalMinutes(),
    fingerprint,
    lastFingerprint: lastSnapshotFingerprint,
  })) return;
  if (!writeSessionSnapshot(data, now)) return;
  // Only a snapshot that actually reached disk moves the clock. Otherwise a
  // failing write would sit out the whole interval and try again in five
  // minutes, having protected nothing in between.
  lastSnapshotAt = now;
  lastSnapshotFingerprint = fingerprint;
}

function scheduleAutoSave(): void {
  if (autoSaveTimer !== null) {
    clearTimeout(autoSaveTimer);
  }
  autoSaveTimer = setTimeout(() => {
    autoSaveTimer = null;
    BrowserWindow.getAllWindows().forEach(win => {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.SESSION_REQUEST);
      }
    });
  }, AUTO_SAVE_INTERVAL_MS);
}

// ─── PTY surface resolution + named-key translation (V2 send_text / send_key) ──
// When no surfaceId is provided, the active surface from the renderer can point
// at a pane without a PTY (markdown / browser). Writing into that silently drops
// the input. Return a clear error instead so callers can react.
async function resolvePtySurface(
  id: string | undefined
): Promise<{ ok: true; id: `surf-${string}` } | { ok: false; error: string }> {
  let surfaceId = id;
  if (!surfaceId) {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win || win.isDestroyed()) return { ok: false, error: 'No window' };
    try {
      surfaceId = await win.webContents.executeJavaScript(
        `window.__wmux_getActiveSurfaceId?.()`
      );
    } catch (err: any) {
      return { ok: false, error: `Could not resolve active surface: ${err.message}` };
    }
    if (!surfaceId) return { ok: false, error: 'No active surface' };
  }
  const branded = surfaceId as `surf-${string}`;
  if (!ptyManager.has(branded)) {
    return {
      ok: false,
      error: `surface ${surfaceId} has no PTY (pane is markdown/browser, or surface was closed). Pass an explicit surfaceId pointing at a terminal surface.`,
    };
  }
  return { ok: true, id: branded };
}

// ─── Prompt log (issue #207) ─────────────────────────────────────────────────
// The log lives in the renderer's store, so `surface.list_prompts` delegates the
// way `surface.read_text` does — but the multi-window rule is NOT the same one,
// which is why these are two named functions rather than one inline loop.
//
// read_text can tell "this window does not own that terminal" from "the screen
// is blank", so it takes the first window that answers without an error. A
// prompt log cannot: a surface with nothing recorded and a surface owned by
// another window both answer with an empty list, and both are honestly "no
// prompts". So the targeted query takes the first NON-EMPTY answer — the surface
// may well be in window 2 (issue #143), and asking only the focused window is
// how that bug ends up describing panes the caller has never seen.

/**
 * Default cap on the UNTARGETED form, per surface.
 *
 * The targeted form stays unlimited: the caller named one pane, and that pane's
 * log is bounded by the store itself (MAX_PROMPTS_PER_SURFACE = 200). The
 * untargeted form multiplies that by every tracked surface, and 64 surfaces x
 * 200 entries x 4000 characters is ~51 MB that has to be serialised out of
 * `executeJavaScript`, merged in main, pushed down the named pipe and then
 * printed by a CLI that gives each entry a line. `surface.read_text` faced the
 * same question and answered it the same way — 50 lines by default rather than
 * the whole scrollback — so an untargeted list with no cap at all was the
 * outlier, not the convention.
 *
 * 20 rather than read_text's 50 because this budget is PER SURFACE and the
 * untargeted caller is asking "which panes have prompts, and what are they
 * working on" — reading one pane's history back is what the targeted form is
 * for. 20 is comfortably more than an orchestration wave puts into a pane, so
 * the common case is not truncated at all, and the worst case lands near 5 MB
 * and ~1300 printed lines instead of 51 MB and ~12800. `--limit` raises it, and
 * the reply says when it bit, because a silent cap reads as "that is all there
 * is".
 */
const DEFAULT_ALL_PROMPTS_LIMIT = 20;

/**
 * The renderer's prompt-preference key, spelled here because main cannot import
 * it: STORAGE_KEYS lives in src/renderer/store/settings-slice.ts, a zustand
 * module. The FILE is shared though — the renderer persists through main into
 * %APPDATA%\wmux\settings.json — so reading it back here is reading the same
 * bytes the renderer wrote, not a second copy of the state.
 */
const PROMPT_PREFS_KEY = 'wmux-prompt-prefs';

/**
 * Is the prompt log switched on at all? (issue #207)
 *
 * With `promptPrefs.enabled` off nothing subscribes to the log, so every
 * surface answers with an empty list — indistinguishable, from the caller's
 * side, from a pane that simply has not been asked anything yet. That is the
 * difference between "this feature is off, go turn it on" and "wait a moment",
 * and an agent cannot act on either without being told which one it is.
 *
 * Absent means on, matching DEFAULT_PROMPT_PREFS: the block only exists on disk
 * once the user has touched the settings panel, so treating a missing blob as
 * "disabled" would report the feature off for everyone who never opened it.
 * Only an explicit `false` counts.
 *
 * Read off disk per call rather than cached. This is a CLI-driven path that
 * runs at human frequency, and the alternative is a cached copy that goes stale
 * the moment the user flips the toggle — which is precisely when the answer
 * matters.
 */
function promptLogEnabled(): boolean {
  const prefs = loadSettings()[PROMPT_PREFS_KEY];
  return !(prefs && typeof prefs === 'object' && (prefs as Record<string, unknown>).enabled === false);
}

/** Most recent `limit` entries, and whether keeping only those dropped any. */
function tailOf(list: any[], limit: number): { entries: any[]; truncated: boolean } {
  if (limit > 0 && list.length > limit) return { entries: list.slice(-limit), truncated: true };
  return { entries: list, truncated: false };
}

function liveWindows(): BrowserWindow[] {
  return BrowserWindow.getAllWindows().filter(w => !w.isDestroyed());
}

/**
 * A surface's prompts, or null when NO window had anything for it.
 *
 * Null is not "empty" — it is "nobody answered", which is the point at which
 * the caller still has three possibilities open and has to go and narrow them
 * down (see the case handler). Returning `[]` here is what collapsed them.
 */
async function promptsForSurface(surfaceId: string, limit: number): Promise<{ prompts: any[]; truncated: boolean } | null> {
  const script = `window.__wmux_listPrompts?.(${JSON.stringify(surfaceId)})`;
  for (const win of liveWindows()) {
    const answer = await win.webContents.executeJavaScript(script);
    if (Array.isArray(answer) && answer.length > 0) {
      const { entries, truncated } = tailOf(answer, limit);
      return { prompts: entries, truncated };
    }
  }
  return null;
}

/**
 * Does this surface exist in any window at all?
 *
 * Asked ONLY after every window has answered the prompt query with nothing, so
 * the happy path still costs one `executeJavaScript` per window and this is
 * paid exclusively by the case that is about to be reported as empty. Ordering
 * it that way also settles a race in the caller's favour: a surface that has
 * prompts is answered from its prompts, even if it is being torn down as we
 * ask, rather than being declared missing.
 *
 * `__wmux_locateSurface` and not the prompt store: a closed surface's log is
 * deleted with it, so "no entry in the log" and "no such surface" have to be
 * distinguished by something that outlives neither — the split tree.
 */
async function surfaceExists(surfaceId: string): Promise<boolean> {
  const script = `!!window.__wmux_locateSurface?.(${JSON.stringify(surfaceId)})`;
  for (const win of liveWindows()) {
    if (await win.webContents.executeJavaScript(script) === true) return true;
  }
  return false;
}

/**
 * Every tracked surface, MERGED across windows rather than read off the first
 * one that replies: with no surfaceId the caller is asking a question about the
 * app ("which panes have prompts?"), and each window keeps its own store.
 *
 * `truncated` is one flag for the whole reply rather than one per surface. The
 * question it answers is "is there more than this?", which the CLI turns into a
 * single footer line; a per-surface breakdown would be more precise about
 * something no caller has to act on differently.
 */
async function promptsForAllSurfaces(limit: number): Promise<{ surfaces: Record<string, any[]>; truncated: boolean }> {
  const surfaces: Record<string, any[]> = {};
  let truncated = false;
  for (const win of liveWindows()) {
    const answer = await win.webContents.executeJavaScript('window.__wmux_listPrompts?.()');
    for (const [id, list] of Object.entries(answer ?? {})) {
      if (!Array.isArray(list) || list.length === 0) continue;
      const tail = tailOf(list, limit);
      surfaces[id] = tail.entries;
      truncated = truncated || tail.truncated;
    }
  }
  return { surfaces, truncated };
}

// Named-key → raw PTY bytes live in pty-keys.ts (#254): the Remote Console's
// key bar types from the same table, and two copies would drift.

/**
 * Deliver an answer from `pane.answer_agent` into the pane (issue #128).
 *
 * Wired here rather than in agent-state-rpc.ts because this is where both
 * halves already live: the PTY manager, and the named-key table that
 * `surface.send_key` uses. Sharing that table is the point — a choice declaring
 * `key: "enter"` must reach the terminal as exactly the same bytes it would if
 * the user had asked wmux to send that key by hand, or the back-channel becomes
 * a second, subtly different way to type.
 *
 * An unknown key name throws rather than falling back to writing the name as
 * literal text: silently typing "enter" into a permission prompt would answer
 * the wrong thing.
 */
setAnswerWriter(async (surfaceId, payload) => {
  const resolved = await resolvePtySurface(surfaceId);
  if (!resolved.ok) throw new Error(resolved.error);
  if (payload.key !== undefined) {
    const translated = translateKeyName(payload.key, false);
    if (translated === null) throw new Error(`the agent declared an unknown key name: "${payload.key}"`);
    ptyManager.write(resolved.id, translated);
    return;
  }
  ptyManager.write(resolved.id, payload.text ?? '');
});

/**
 * A shell-integration V1 report (or one of main's own, shaped the same way),
 * forwarded verbatim to every window's metadata listener.
 */
function broadcastMetadataUpdate(cmd: V1Command): void {
  BrowserWindow.getAllWindows().forEach(win => {
    if (!win.isDestroyed()) {
      win.webContents.send(IPC_CHANNELS.METADATA_UPDATE, cmd);
    }
  });
}

// ─── Remote Console (#254) ──────────────────────────────────────────────────
//
// Everything the console may do to the app is the ConsoleOps object built here
// (I1): the runtime never imports ptyManager, agent-state or the pipe server.
// With the console off none of this listens on anything — `start()` is a no-op
// when disabled, and the taps in ipc-handlers.ts stay the no-op defaults.

/** Non-internal IPv4 addresses — the only thing a LAN bind may name (never 0.0.0.0, never IPv6). */
function lanIpv4Addresses(): string[] {
  const out: string[] = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      // `family` is the number 4 on Node 18.0–18.3 and the string elsewhere.
      const isV4 = entry.family === 'IPv4' || (entry.family as unknown) === 4;
      if (isV4 && !entry.internal) out.push(entry.address);
    }
  }
  return out;
}

/**
 * How long one window gets to answer the roster poll. A hung or still-loading
 * renderer leaves `executeJavaScript` pending, and one pending window would
 * hold the whole `Promise.all` — so it counts as having no agents, the way a
 * rejecting one already does, and the other windows' agents still reach the phone.
 */
const REMOTE_ROSTER_WINDOW_MS = 1500;

/**
 * `__wmux_remoteRoster()` in EVERY window, one array per window (#143: window ≠
 * workspace — an agent in window 2 is no less an agent). A window that rejects,
 * or predates the global, contributes an empty list rather than failing the
 * whole roster; the runtime merges and dedupes.
 */
function listRemoteRosters(): Promise<unknown[][]> {
  const windows = BrowserWindow.getAllWindows().filter(w => !w.isDestroyed());
  return Promise.all(windows.map(win =>
    withDeadline(
      win.webContents
        .executeJavaScript('window.__wmux_remoteRoster ? window.__wmux_remoteRoster() : []')
        .then((list: unknown) => (Array.isArray(list) ? list : []))
        .catch(() => [] as unknown[]),
      REMOTE_ROSTER_WINDOW_MS,
      [] as unknown[],
    ),
  ));
}

const remoteConsoleOps: ConsoleOps = {
  listRoster: listRemoteRosters,
  isLivePty: id => ptyManager.has(id as SurfaceId),
  // Declared blocked only — the snapshot carries `state`, not the private
  // `awaitingHuman` field. Detected-blocked is guarded client-side only.
  isBlocked: id => getAgentState(id as SurfaceId)?.state === 'blocked',
  runDepth: id => getAgentState(id as SurfaceId)?.runDepth ?? 0,
  promptId: id => currentPromptId(id as SurfaceId),
  promptView: id => currentPromptView(id as SurfaceId),
  isAnsweringInput,
  noteHumanInput: (id, bytes) => { noteHumanInput(id as SurfaceId, bytes); },
  write: (id, bytes) => ptyManager.write(id as SurfaceId, bytes),
  deliverAnswer,
  // The same METADATA_UPDATE path `wmux notify` takes (a V1 `notify` with no
  // surface), which is the one bell notification that already works without a
  // pane to point at. NOTIFICATION_FIRE is not usable here: it needs a real
  // surfaceId. Facts, not a sentence: the renderer words it in the UI language.
  // ONE window, not a broadcast: each window that receives it raises its own
  // toast, flash and sound, so N windows meant N toasts for one pairing.
  notifyDesktop: (notice) => {
    const win = pickNoticeTarget(BrowserWindow.getAllWindows(), BrowserWindow.getFocusedWindow());
    win?.webContents.send(IPC_CHANNELS.METADATA_UPDATE, {
      command: 'remote_notice', surfaceId: '', args: [notice.kind, notice.name, notice.scope],
    } satisfies V1Command);
  },
  lanAddresses: lanIpv4Addresses,
  hostname: () => os.hostname(),
  log: logDiagnostic,
  appDataDir: getAppDataDir,
  // This file compiles to dist/main/index.js, so this is dist/renderer — fixed
  // here, never derived from anything a request carries.
  staticRoot: () => path.resolve(__dirname, '..', 'renderer'),
};

/** 250 ms trailing: a status burst (a reconfigure closes N sockets) is one push, not N. */
const REMOTE_STATE_PUSH_MS = 250;

function startRemoteConsole(): void {
  const runtime = initRemoteConsole(remoteConsoleOps);
  if (!runtime) return;

  runtime.setRendererSender((wc, req) => {
    if (wc.isDestroyed()) return false;
    wc.send(IPC_CHANNELS.REMOTE_RENDERER_REQUEST, req);
    return true;
  });

  let pending: RemoteConsoleStatus | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let wasRunning = false;
  runtime.onStatus((status) => {
    // The taps are installed when the server starts listening and reset when it
    // stops, so every pane that bound before that — i.e. every pane open when
    // the user flips the switch — would otherwise be unknown to the runtime.
    // Replay on each not-running → running edge; once now and once on the next
    // macrotask, because this contract does not say whether the status is
    // emitted before or after the taps go in, and a replay is idempotent.
    const running = status?.running === true;
    if (running && !wasRunning) {
      replayRemoteBindings();
      setImmediate(replayRemoteBindings);
    }
    wasRunning = running;
    pending = status;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      const latest = pending;
      pending = null;
      if (!latest) return;
      BrowserWindow.getAllWindows().forEach(win => {
        if (!win.isDestroyed()) win.webContents.send(IPC_CHANNELS.REMOTE_CONSOLE_STATE, latest);
      });
    }, REMOTE_STATE_PUSH_MS);
  });

  onAgentStateBroadcast(() => getRemoteConsole()?.notifyAgentStateChanged());

  // Fire and forget: a console that cannot bind reports it in its status
  // (`port-busy`, `bind-failed`, …); it must never hold up or break startup.
  // Replay after it settles too — the status edge above is the general case,
  // this one does not depend on how the runtime orders its emits.
  runtime.start().then(replayRemoteBindings, (err: unknown) => {
    logDiagnostic('remote-console-start-failed', { message: err instanceof Error ? err.message : String(err) });
  });
}

// Set Windows AppUserModelId so taskbar pinning uses the correct icon & identity.
// Suffixed per instance: a WMUX_INSTANCE build must not seize the installed
// app's taskbar identity out from under it (see getAppUserModelId).
app.setAppUserModelId(getAppUserModelId());

// Auto-strip MOTW on startup so users never see security warnings or pinning failures
stripMotw();

// Single-instance lock (issue #32). Outside a wmux-spawned shell, `wmux` on PATH
// resolves to the GUI exe rather than the CLI, so `wmux browser open <url>` (and
// any stray re-launch) would otherwise spawn a SECOND window and ignore its args.
// Holding the lock makes the second launch hand off to the running instance,
// which just focuses its window.
//
// Electron keys that lock on userData, which was `%APPDATA%\wmux` — also the
// default of openwong2kim/wmux, a different app with the same name, so the two
// could not run at once (#282). Electron's profile now lives in its own
// subdirectory of this instance's data dir (WMUX_INSTANCE included, so dev and
// prod still coexist), carried over once; see chromium-profile.ts. Must run
// before anything opens the profile, which is why it is here, at module load.
{
  const { dir, result } = resolveUserDataDir(getAppDataDir());
  app.setPath('userData', dir);
  // logDiagnostic only needs getAppDataDir(), so it works this early.
  if (result.status === 'migrated') logDiagnostic('profile-migrated', { to: dir, copied: result.copied.join('|') });
  if (result.status === 'failed') logDiagnostic('profile-migration-failed', { kept: dir, error: result.error });
}
const gotInstanceLock = app.requestSingleInstanceLock();

/**
 * Open a folder as a new workspace, for the Explorer context-menu verb
 * ("Open in wmux" — see shell-context-menu.ts, which registers
 * `"wmux.exe" "%V"`).
 *
 * Routed through the same `__wmux_createWorkspace` bridge the CLI's
 * `new-workspace --cwd` uses, so Explorer, the CLI and the UI all land on one
 * store action rather than a fourth way to make a workspace.
 */
async function openDirectoryAsWorkspace(dirPath: string): Promise<void> {
  const win = BrowserWindow.getAllWindows()[0];
  if (!win || win.isDestroyed()) return;
  try {
    await win.webContents.executeJavaScript(
      `window.__wmux_createWorkspace?.(${JSON.stringify({ title: path.basename(dirPath) || dirPath, cwd: dirPath })})`,
    );
  } catch {
    // Renderer not ready or bridge missing — the window is still up, which is
    // better than failing the launch outright.
  }
}

const isDirectory = (p: string): boolean => fs.statSync(p).isDirectory();

if (!gotInstanceLock) {
  app.quit();
} else {
  // Explorer launches `wmux.exe "C:\folder"`. With the single-instance lock held
  // that becomes a second-instance event on the RUNNING window, carrying the new
  // process's argv — so the folder has to be read from the event, not from our
  // own process.argv, which still holds the original launch.
  app.on('second-instance', (_event, argv) => {
    // A window hidden to the tray (#442) comes back first; launching wmux
    // again is how most people would look for it.
    const win = BrowserWindow.getAllWindows()[0];
    if (!windowManager.showHiddenWindows() && win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
    const dir = directoryFromArgv(argv, isDirectory);
    if (dir) void openDirectoryAsWorkspace(dir);
  });
}

// ─── Webview / navigation hardening (issue #9) ────────────────────────────────
// The renderer hosts <webview> tags that load arbitrary web content. Lock down
// the attack surface so a compromised/hostile page can't escalate:
//  - strip Node integration & preload from attached webviews
//  - block window.open popups (route http/https to the OS browser instead)
//  - prevent the top-level app window from navigating away from its own UI
function hardenWebContents(): void {
  app.on('web-contents-created', (_event, contents) => {
    const type = contents.getType();
    const dictation = isChatGPTDictationContents(contents);

    // Guest pages zoom through Electron's zoom-changed. The desktop already
    // handles its captured DOM gesture through WINDOW_ZOOM: Electron emits
    // zoom-changed even when that gesture is prevented, so handling both
    // would apply two zoom steps to the same wheel input.
    if (type === 'webview') {
      installPageZoom(contents);
      // Electron's default menu would otherwise take keys the page leaves
      // unhandled: Ctrl+W ran Window → Close and quit wmux. See
      // webview-menu-shortcuts.ts.
      ignoreMenuShortcutsInGuest(contents);
      // ...and the desktop's tab-level shortcuts get them instead (Ctrl+W closes
      // the browser tab). See webview-guest-keys.ts.
      forwardGuestKeys(contents);
      // Where the right-click menu was opened, for its Copy image. See
      // browser-tools.ts.
      trackGuestContextMenu(contents);
    }

    // Enforce safe webview preferences regardless of attributes set in the DOM,
    // plus Chrome's autoplay rule (#287). The event fires on the HOST — the
    // wmux window — so it must be registered there; see webview-prefs.ts.
    if (type === 'window' || type === 'webview') {
      contents.on('will-attach-webview', (_e, webPreferences, params) => {
        hardenWebviewPreferences(webPreferences as Record<string, unknown>, params as Record<string, unknown>);
        // A browser pane mounting on its saved back/forward stack (#315).
        // Order matters: see browser-history-restore.ts.
        if (type === 'window') parkHistoryRestore(params as Record<string, unknown>);
      });
    }
    if (type === 'window') {
      contents.on('did-attach-webview', (_e, guest) => { applyHistoryRestore(guest); });
    }
    if (type === 'webview') {
      claimHistoryRestore(contents.id);
      contents.once('destroyed', () => forgetHistoryRestore(contents.id));
    }

    if (type === 'webview') {
      // The browser panel (#281): a sized popup — popup sign-in — opens as a
      // real window that keeps its opener; a Ctrl+click or middle-click opens
      // a new wmux browser tab; every other http(s) request navigates the
      // panel in place, as the popup bridge has since #126.
      // See webviewWindowOpenPolicy for the measured dispositions.
      contents.setWindowOpenHandler((details) => {
        const decision = webviewWindowOpenPolicy(details);
        if (decision.kind === 'new-tab') {
          // The host window owns the tabs, and the pane hosting this guest
          // adds one. With no host to ask, the link still opens, in place.
          const host = contents.hostWebContents;
          if (host && !host.isDestroyed()) {
            host.send(IPC_CHANNELS.BROWSER_OPEN_IN_NEW_TAB, contents.id, decision.url);
          } else {
            contents.loadURL(decision.url).catch(() => {});
          }
          return { action: 'deny' };
        }
        if (decision.kind === 'navigate-in-place') {
          contents.loadURL(decision.url).catch(() => {});
          return { action: 'deny' };
        }
        if (decision.kind === 'drop') return { action: 'deny' };
        const host = contents.hostWebContents ? BrowserWindow.fromWebContents(contents.hostWebContents) : null;
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            // A child of the wmux window: above it, minimised with it, and
            // never a stray top-level window in the taskbar.
            ...(host ? { parent: host } : {}),
            autoHideMenuBar: true,
            // A popup inherits the opener's webPreferences, which
            // will-attach-webview has already stripped; stated again rather
            // than trusted, because this window is outside the webview tag.
            webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
          },
        };
      });
      contents.on('did-create-window', (child, { url }) => {
        child.setMenu(null);
        // No address bar, so the title says whose page this is.
        child.setTitle(popupWindowTitle(url, ''));
        child.webContents.on('page-title-updated', (e, title) => {
          e.preventDefault();
          child.setTitle(popupWindowTitle(child.webContents.getURL(), title));
        });
        // The popup exists for the page that opened it. When that page's
        // webview goes — the pane closed, the tab removed — the popup has
        // nobody left to hand its result to, so it goes too.
        const closeChild = () => { if (!child.isDestroyed()) child.close(); };
        contents.once('destroyed', closeChild);
        child.once('closed', () => contents.removeListener('destroyed', closeChild));
      });
    } else if (dictation) {
      // Only the dedicated profile, created without a preload, may keep its
      // authentication chain inside wmux. Desktop windows retain their lock.
      contents.setWindowOpenHandler(({url}) => /^https:\/\//i.test(url) ? {
        action:'allow',
        overrideBrowserWindowOptions:{autoHideMenuBar:true,webPreferences:{session:contents.session,nodeIntegration:false,contextIsolation:true,sandbox:true}},
      } : {action:'deny'});
      contents.on('did-create-window', (child) => {
        child.setMenu(null);
        const close=()=>{if(!child.isDestroyed())child.destroy();};
        contents.once('destroyed',close);
        child.once('closed',()=>contents.removeListener('destroyed',close));
        child.webContents.on('page-title-updated',(event,title)=>{
          event.preventDefault();child.setTitle(popupWindowTitle(child.webContents.getURL(),title));
        });
      });
    } else {
      // Open new-window requests externally rather than spawning in-app windows
      // with full privileges. Only http/https go to the OS browser; deny the rest.
      // This and will-navigate below share ONE policy (webview-navigation.ts) so
      // the "open http(s) externally" rule can't drift between them.
      contents.setWindowOpenHandler(({ url }) => {
        const { openExternal, response } = windowOpenPolicy(url);
        if (openExternal) shell.openExternal(url).catch(() => {});
        return response;
      });
    }

    // The main app window (loads localhost in dev, file:// in prod) must never
    // be navigated to remote content. Webviews host their own contents and are
    // exempt — their navigation is the whole point — and so is a popup the
    // panel opened (#281), which has an opener and no wmux UI in it. This
    // handles same-frame navigations only; new-window requests never reach it
    // (setWindowOpenHandler above owns those), so a single gesture is launched
    // by one path, never both.
    if (needsAppWindowNavigationLock(type, !!contents.opener, dictation)) {
      contents.on('will-navigate', (e, url) => {
        const { preventDefault, openExternal } = willNavigatePolicy(url);
        if (preventDefault) e.preventDefault();
        if (openExternal) shell.openExternal(url).catch(() => {});
      });
    }
  });
}

// The agent-browser dashboard answers its own deep link as octet-stream, which
// Chromium turns into a Save dialog over the window (#269). Webviews have no
// partition, so they share the default session. See dashboard-content-type.ts.
function fixDashboardContentType(): void {
  session.defaultSession.webRequest.onHeadersReceived(DASHBOARD_HEADER_FILTER, (details, callback) => {
    const responseHeaders = correctedDashboardHeaders(details.url, details.resourceType, details.responseHeaders);
    callback(responseHeaders ? { responseHeaders } : {});
  });
}

// Lifecycle truth for sidebar agent lines: hooks, not output parsing, decide
// when agents are finished (spec 2026-07-22, issue #81 class). SubagentStop
// marks a single parallel subagent done; Stop marks the whole surface done.
//
// With an `agentId` (Claude Code puts one on every hook fired from inside a
// subagent) the subagent is DECLARED and tracked by id (#272): its tool events
// keep its line alive and say what it is doing, and only its own SubagentStop
// or the session ending finish it — never the parent's Stop, which a
// background subagent outlives.
//
// Some built-in subagents (`web-fetch`) fire no SubagentStart and no
// SubagentStop (#464). Their line, created by their tool events, ends when the
// parent's `Agent` call returns (`agentEnded`), and the parent's Stop is the
// backstop for a line nothing ever announced (`inferred`).
//
// Every report carries the hook's fire time (`at`), because the hooks race to
// the pipe and the async ones can land after the stop they preceded (#483).
function applyHookLifecycle(params: any): void {
  const sid = params?.surfaceId as SurfaceId | undefined;
  if (!sid) return;
  const agentId = typeof params.agentId === 'string' ? params.agentId : '';
  const at = Number.isFinite(params.at) ? Number(params.at) : undefined;
  if (params.event === 'SessionEnd') { endDeclaredSubagents(sid, at); return; }
  // A fresh Claude Code process: whatever the previous one left recorded here
  // ended with it, or at least is no longer this session's to report.
  if (params.event === 'SessionStart' && params.freshSession === '1') endDeclaredSubagents(sid, at);
  applyBackgroundShells(sid, params, at);
  if (typeof params.agentEnded === 'string' && params.agentEnded) reportSubagent(sid, { id: params.agentEnded, done: true, at });
  if (agentId) applySubagentHook(sid, params, agentId, at);
  else if (params.event === 'SubagentStop') markSubagentStop(sid);
  else if (params.event === 'Stop') markAllAgentsDone(sid, at);
}

/** A hook fired from inside a subagent, or naming one: its declared line (#272). */
function applySubagentHook(sid: SurfaceId, params: any, agentId: string, at: number | undefined): void {
  const name = typeof params.agentType === 'string' ? params.agentType : undefined;
  if (params.event === 'SubagentStart') reportSubagent(sid, { id: agentId, name, done: false, inferred: false, at });
  else if (params.event === 'SubagentStop') reportSubagent(sid, { id: agentId, name, done: true, at });
  else if (params.event === 'PreToolUse') {
    reportSubagent(sid, { id: agentId, name, detail: typeof params.tool === 'string' ? params.tool : undefined, toolUse: true, inferred: true, at });
  }
}

/**
 * Background shells (issue #276): a Bash/PowerShell call Claude Code moved to
 * the background keeps running after the turn ends, and the pane used to read
 * "Idle" over a test suite still going. Drawn as a declared line of kind
 * `shell`, keyed `shell:<task id>`.
 *
 * Every signal is a hook, so this works wherever the hooks do — WSL, a
 * devcontainer through `wmux bridge` — with no process polling. The start is
 * the PostToolUse that carries `backgroundTaskId`; the end is the
 * `<task-notification>` Claude Code feeds its next turn (UserPromptSubmit,
 * which it fires mid-turn too), a `TaskStop`, or the session ending. A shell a
 * subagent started reports to that subagent instead, which fires no
 * UserPromptSubmit; the hook reads those off the subagent's transcript. The
 * parent's Stop never ends one, for the same reason it never ends a #272
 * subagent: the shell outlives the turn by design.
 *
 * The same notification announces a background SUBAGENT finishing, with the
 * agent id as its task id, so an ended id ends that subagent's line too (#483).
 */
function applyBackgroundShells(sid: SurfaceId, params: any, at: number | undefined): void {
  if (typeof params.bgTask === 'string' && params.bgTask) {
    reportSubagent(sid, {
      id: `shell:${params.bgTask}`,
      name: 'shell',
      detail: typeof params.bgTaskDetail === 'string' ? params.bgTaskDetail : '',
      kind: 'shell',
      done: false,
      at,
    });
  }
  if (typeof params.bgTasksEnded === 'string' && params.bgTasksEnded) {
    endBackgroundTasks(sid, params.bgTasksEnded.split(','), at);
  }
}

/**
 * `agent.subagent` — `wmux report-subagent` (#272). Any agent declares a
 * subagent of its own (a background task, a worker, a planner) and gets a line
 * under its pane in the sidebar. Display only: it never touches the declared
 * run state, so a subagent can make a row read "Orchestrating" but can neither
 * make it read "Needs you" nor clear one.
 */
function handleSubagentReport(
  params: any,
  respond: (result: unknown) => void,
  respondError: (code: number, message: string) => void,
): void {
  const p = params || {};
  if (!p.surfaceId) { respondError(-32602, 'surfaceId required'); return; }
  const done = typeof p.done === 'boolean' ? p.done : undefined;
  const tracked = reportSubagent(p.surfaceId as SurfaceId, {
    id: p.id,
    name: typeof p.name === 'string' ? p.name : undefined,
    detail: typeof p.detail === 'string' ? p.detail : undefined,
    done,
  });
  // A finish for a subagent wmux never saw start is not an error — the caller
  // may well have started it before wmux did.
  if (!tracked && !done) { respondError(-32602, 'id required'); return; }
  respond({ ok: true, tracked });
}

/** Edit/Write hooks refresh the diff view; delays let the DiffPane mount first. */
function pushDiffUpdate(file: string): void {
  // An agent edited a file: an ssh workspace's polls go back to full cadence (exec-snapshot.ts).
  noteAgentEdit();
  // Stagger updates: 500ms for immediate feedback, 2s to catch slower writes.
  for (const delay of [500, 2000]) {
    setTimeout(() => {
      BrowserWindow.getAllWindows().forEach(w => {
        if (!w.isDestroyed()) w.webContents.send(IPC_CHANNELS.DIFF_UPDATE, { file });
      });
    }, delay);
  }
}

/** The `hook.event` fields that say which thread and which tool call fired it (#399). */
function hookOrigin(params: any): HookOrigin {
  return {
    agentId: typeof params.agentId === 'string' ? params.agentId : null,
    toolUseId: typeof params.toolUseId === 'string' ? params.toolUseId : null,
  };
}

/** One Claude Code hook event, fanned out to every consumer that wants it. */
function handleHookEvent(params: any): void {
  BrowserWindow.getAllWindows().forEach(w => {
    if (!w.isDestroyed()) w.webContents.send(IPC_CHANNELS.HOOK_EVENT, params);
  });
  applyHookLifecycle(params);

  // Same events, second consumer: declared agent run state (issue #128). This
  // is what makes "which pane is parked on me?" work for Claude Code with no
  // plugin to install — wmux already registers these hooks.
  // The event is resolved, not read straight off the payload: the per-tool
  // PostToolUse entries invoke the hook helper by bare tool name, so they arrive
  // with a `tool` and no `event` at all — and gating on `params.event` dropped
  // every one of them. See hookEventName for what that costs.
  const hookEvent = hookEventName(params);
  if (params?.surfaceId && hookEvent) {
    applyHookToAgentState(
      params.surfaceId as SurfaceId,
      hookEvent,
      params.message ?? null,
      Number.isFinite(params.at) ? Number(params.at) : undefined,
      // Tells the idle reminder from a real prompt (issue #253).
      typeof params.notificationType === 'string' ? params.notificationType : null,
      // Whose tool event this is, so a main-thread call moving past a
      // permission prompt can retract the block a hook raised (#399).
      hookOrigin(params),
    );
  }

  // Third consumer: the resumable session handle (issue #186). Every Claude
  // Code hook payload carries session_id, and since wmux registers those hooks
  // this arrives with no plugin to install and no extra process — the same
  // reason the declared-state path above works. reportAgentSession validates.
  //
  // Deliberately NOT gated on a resolved `hookEvent`: a per-tool PostToolUse
  // arrives with a `tool` and no `event`, and those are the majority of hooks a
  // working session fires. Gating on it is the mistake `hookEventName` exists to
  // document, and would have meant only ever learning an id from a Stop.
  //
  // SessionEnd is the one event that must NOT record an id. It carries a
  // session_id like every other hook, but `applyHookToAgentState` above has
  // just called `releaseAgent()` for it — recording here would re-create the
  // record microseconds later and hand the next restore a conversation the user
  // deliberately quit. "Exit Claude, restart wmux, get a plain shell" is the
  // behaviour #186 asked to keep, and this ordering is the only thing enforcing it.
  //
  // Qwen Code runs the same hooks out of its own settings.json, registered with
  // `--provider qwen` (qwen-context.ts) — so its id is filed as Qwen's and comes
  // back as `qwen --resume`, never as a `claude --resume` naming a conversation
  // Claude has never seen. Any other value is Claude, as it always was.
  if (params?.surfaceId && params?.sessionId && hookEvent !== 'SessionEnd') {
    reportAgentSession(params.surfaceId as SurfaceId, {
      sessionId: String(params.sessionId),
      provider: params.provider === 'qwen' ? 'qwen' : undefined,
      // A WSL pane's Claude keeps its transcript in the distro (#428), where the
      // startup prune cannot look; the mark exempts it from that prune.
      host: params.host === 'wsl' ? 'wsl' : undefined,
      configDir: params.configDir,
    });
  }

  // Always refresh the diff for Edit/Write, even without a file path — but only
  // once the write has happened. PreToolUse carries the same tool name and fires
  // BEFORE it, so refreshing on that would render the diff as it was (issue #151).
  // Any agent's spelling of an editing tool, not only Claude's (issue #440).
  const isPost = !params?.event || params.event === 'PostToolUse';
  if (isPost && isFileEditTool(params?.tool)) pushDiffUpdate(params.file || '');
}

// ─── Claude session restore (issue #186) ─────────────────────────────────────

type SavedWindow = SessionData['windows'][number];

/**
 * Bake each terminal's live Claude session id into the copy of the tree that is
 * about to be written, the way `freezeSurfaceCwds` bakes cwd (issue #134).
 *
 * Mutates the window state in place because that state is already a
 * renderer-supplied object on its way to `sessionWindows`; a fresh copy here
 * would have to be threaded through both save paths for no benefit.
 */
function stampWindowAgentSessions(state: SavedWindow | undefined): void {
  if (!state?.workspaces) return;
  for (const ws of state.workspaces) {
    // Its ids were baked in when it went to sleep (#504), and nothing it could
    // report since then is newer.
    if (ws.asleep) continue;
    ws.splitTree = stampAgentSessionIds(ws.splitTree);
  }
}

/**
 * Drop ids whose transcript Claude no longer has, before restore turns them
 * into `claude --resume` on a command line.
 *
 * The transcript index is read ONCE for the whole restore rather than per
 * surface: `~/.claude/projects` is one directory per project and the scan is
 * cheap, but doing it inside the walk would re-list every project directory for
 * every pane, and `create()` is already on the synchronous startup path that
 * #176 was about.
 */
function pruneRestoredClaudeSessions(windows: SavedWindow[]): void {
  if (windows.length === 0) return;
  const known = listKnownTranscriptIds();
  if (!known) return; // Claude not installed / unreadable — keep everything.
  let dropped = 0;
  for (const state of windows) {
    for (const ws of state.workspaces ?? []) {
      const result = pruneDeadClaudeSessions(ws.splitTree, known);
      ws.splitTree = result.tree;
      dropped += result.dropped;
    }
  }
  if (dropped > 0) {
    console.log(`[claude-resume] dropped ${dropped} session id(s) with no transcript`);
  }
}
/**
 * Open one window per saved slot, or a single fresh one when there is none.
 * Each restored window owns its slot and its terminal history, revoked when
 * its renderer goes away.
 */
function openStartupWindows(savedWindows: SavedWindow[]): void {
  if (savedWindows.length === 0) {
    sessionWindows.markStartup(windowManager.createWindow());
    return;
  }
  for (const saved of savedWindows) {
    const id = windowManager.createWindow(saved.bounds, saved.maximized);
    sessionWindows.prime(id, saved);
    sessionWindows.markStartup(id);
    const win = windowManager.getWindow(id);
    if (!win) continue;
    const owner = win.webContents.id;
    terminalHistory.seedWindow(owner);
    win.webContents.once('destroyed', () => terminalHistory.revokeOwner(owner));
  }
}

function pruneRestoredOmpSessions(windows: SavedWindow[]): void {
  if (windows.length === 0) return;
  let dropped = 0;
  for (const state of windows) {
    for (const ws of state.workspaces ?? []) {
      const result = pruneDeadOmpSessions(ws.splitTree);
      ws.splitTree = result.tree;
      dropped += result.dropped;
    }
  }
  if (dropped > 0) {
    console.log(`[omp-resume] dropped ${dropped} session id(s) with no session file`);
  }
}

/**
 * The same for pi (#382), stricter: `pi --session` on a missing OR empty file
 * silently opens a new empty session in its place, so both are dropped.
 */
function pruneRestoredPiSessions(windows: SavedWindow[]): void {
  let dropped = 0;
  for (const state of windows) {
    for (const ws of state.workspaces ?? []) {
      const result = pruneDeadPiSessions(ws.splitTree);
      ws.splitTree = result.tree;
      dropped += result.dropped;
    }
  }
  if (dropped > 0) {
    console.log(`[pi-resume] dropped ${dropped} session file(s) that are gone, empty or invalid`);
  }
}

/** The same pruning for Qwen Code: a `qwen --resume` of a deleted session exits 1. */
function pruneRestoredQwenSessions(windows: SavedWindow[]): void {
  if (windows.length === 0) return;
  const known = listKnownQwenSessionIds();
  if (!known) return; // Qwen never ran here / unreadable — keep everything.
  let dropped = 0;
  for (const state of windows) {
    for (const ws of state.workspaces ?? []) {
      const result = pruneDeadQwenSessions(ws.splitTree, known);
      ws.splitTree = result.tree;
      dropped += result.dropped;
    }
  }
  if (dropped > 0) {
    console.log(`[qwen-resume] dropped ${dropped} session id(s) with no transcript`);
  }
}

/**
 * Delivers a translated notice (an i18n KEY, never English text) to a
 * surface's pane across all windows. Attaches a did-finish-load listener if a
 * window is still loading so startup notices are not lost.
 */
function deliverPaneNotice(surfaceId: string, key: string): void {
  const script = `window.__wmux_paneNoticeKey?.(${JSON.stringify(surfaceId)}, ${JSON.stringify(key)}) === true`;
  const deliverToWindow = (win: BrowserWindow) => {
    if (win.isDestroyed()) return;
    if (win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', () => {
        if (!win.isDestroyed()) {
          win.webContents.executeJavaScript(script).catch(() => {});
        }
      });
    } else {
      win.webContents.executeJavaScript(script).catch(() => {});
    }
  };

  const windows = BrowserWindow.getAllWindows();
  if (windows.length === 0) {
    setImmediate(() => {
      for (const win of BrowserWindow.getAllWindows()) {
        deliverToWindow(win);
      }
    });
  } else {
    for (const win of windows) {
      deliverToWindow(win);
    }
  }
}

/**
 * Record what killed main, when JS is what killed it (issue #214).
 *
 * `main.log` records lifecycle only, which is exactly right for the abort #150
 * and #214 are about — that one never passes through JS, so there is nothing
 * for a JS handler to see. But it meant a crash report could not DISTINGUISH
 * the two: a plain uncaught exception in main and a native `__fastfail` both
 * left the same evidence, namely a `start` line with no `will-quit` after it.
 *
 * `uncaughtExceptionMonitor` rather than `uncaughtException`, deliberately. The
 * latter would SUPPRESS the crash, and "main never dies" is not a change to
 * make as a side effect of adding a log line — it would leave the app running
 * with whatever invariant the throw broke. The monitor observes and Node then
 * proceeds exactly as before, so this is diagnosability at zero behaviour cost.
 *
 * `unhandledRejection` is deliberately NOT listened for, for the same reason
 * inverted: under Node's default mode, a listener there does change the
 * outcome, from a crash to silence.
 *
 * The message is truncated and the stack is dropped: a stack carries file paths,
 * and a Windows path carries the user's name. The rule this file has always
 * followed is that its output must be safe to paste at a stranger, and a
 * crash report that first needs redacting is one nobody sends.
 */
process.on('uncaughtExceptionMonitor', (err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  logDiagnostic('uncaught-exception', {
    name: err instanceof Error ? err.name : typeof err,
    message: message.slice(0, 200).replace(/\s+/g, ' '),
  });
});

app.whenReady().then(async () => {
  // A losing second instance is already quitting; don't run startup side effects.
  if (!gotInstanceLock) return;

  // First line of the run, so a crash report can state what this process was
  // rather than infer it (#150). `guard` in particular: whether the node-pty
  // exit-callback guard actually attached was a design claim nobody could
  // check against a process that had already died.
  logDiagnostic('start', {
    version: app.getVersion(),
    electron: process.versions.electron,
    guard: isPtyCrashGuardInstalled(),
  });

  hardenWebContents();
  // Electron's default menu without its zoom items (#493); see app-menu.ts.
  installAppMenu();
  fixDashboardContentType();

  // Find out whether PowerShell will run the .ps1 shim before the renderer asks
  // for its first PTY (issue #154). Unawaited on purpose: the answer only
  // decides one PATH entry, and a pane that wins the race just gets the old
  // wmux.cmd behaviour rather than a slower startup for everyone.
  ensurePowerShellShim().catch(() => {});

  // IPC: renderer pushes session state (auto-save response or explicit save).
  // Every window answers the same broadcast, each with a one-entry `windows`
  // array describing itself. Merging them through the registry is what stops
  // the last responder from overwriting every other window's workspaces —
  // before this, a second window silently cost you the first one's tabs and
  // browser pages on the next 30s tick (issue #118).
  ipcMain.on(IPC_CHANNELS.SESSION_SAVE, (event, data: SessionData, token?: string) => {
    const state = data?.windows?.[0];
    if (!state) return;
    // Before anything downstream copies this tree (issue #186).
    stampWindowAgentSessions(state);
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) {
      // Persist the maximized flag and the *normal* (pre-maximize) rectangle so a
      // relaunch can re-maximize on the right monitor and un-maximize sanely (issue #57).
      state.maximized = win.isMaximized();
      state.bounds = win.getNormalBounds();
    }

    const windowId = windowManager.idForWebContents(event.sender);
    if (!windowId || !win || win.isDestroyed() || win.webContents !== event.sender) return;
    // Never prune during shutdown, when the slots being destroyed are exactly
    // the ones the next launch must restore.
    if (!isQuitting) {
      sessionWindows.retainOnly(windowManager.getAllWindows().map((w) => w.id));
    }
    const saved = terminalHistory.saveWindow(event.sender.id, state);
    if (saved) maybeSnapshotSession({ version: 1, windows: sessionWindows.toArray() });
    sessionFlush.notifySaved(event.sender.id, token, saved);
    if (!isQuitting) scheduleAutoSave();
  });

  ipcMain.on(IPC_CHANNELS.SESSION_HISTORY_DONE, (event, token: unknown, success: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed() || win.webContents !== event.sender
      || !windowManager.idForWebContents(event.sender) || typeof success !== 'boolean') return;
    sessionFlush.notifyHistory(event.sender.id, token, success);
  });

  registerIpcHandlers(windowManager, cdpProxy);
  // Capture a new conversation promptly, rather than waiting for the 30s tick.
  let sessionSavePending: ReturnType<typeof setTimeout> | undefined;
  onAgentSessionChanged(() => {
    if (isQuitting || sessionSavePending) return;
    sessionSavePending = setTimeout(() => {
      sessionSavePending = undefined;
      if (isQuitting) return;
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send(IPC_CHANNELS.SESSION_REQUEST);
      }
    }, 100);
  });
  // A wedged GPU process freezes every window while every PTY lives on
  // (issue #229); the renderer probes for frames, this restarts the process.
  installGpuWatchdog();

  // The password that opens wmux (#473): every window is told, and a locked
  // window loses the menu accelerators that could get behind the lock screen.
  getAppLock().onStateChange((state) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      applyLockToWindow(win, state.locked, app.isPackaged);
      win.webContents.send(IPC_CHANNELS.APP_LOCK_STATE_CHANGED, state);
    }
  });

  // Keep Windows awake dynamically when coding agents are working
  const awakeManager = getAwakeManager();
  awakeManager.onStateChange((state) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.AWAKE_STATE_CHANGED, state);
      }
    }
  });
  // Counted on every broadcast, and re-counted when the oldest `working`
  // claim outlives WORKING_TRUST_MS — that downgrade is never broadcast.
  bindAwakeToAgentStates(awakeManager, {
    list: listAgentStates,
    subscribe: onAgentStateBroadcast,
    trustMs: WORKING_TRUST_MS,
  });

  // Tree-kill whatever a previously CRASHED instance left running (issue #139).
  // `will-quit` — the only thing that calls killAll() — does not run on a crash,
  // and Windows does not tear down a process tree when its root dies, so every
  // pane's shell, its agent and that agent's MCP servers survive. Restoring the
  // session below then spawns a fresh set beside them, so without this a
  // crash-loop multiplies processes instead of replacing them.
  //
  // Runs before the restore for tidiness only: the orphans are unrelated to the
  // PTYs about to be created, and the reap itself is async and unawaited so
  // startup never blocks on it.
  reapOrphanedPtys();

  // The agent-browser half of the same problem. A crashed wmux leaves its
  // sessions' Chromes resident for exactly the reason its PTY subtrees survive
  // above, and the in-memory SessionRegistry starts empty, so those survivors
  // are invisible to this process — ground truth is `agent-browser session
  // list`. Sessions are ephemeral by design, so every `wmux-` session with no
  // live surface is garbage; nothing without that prefix is ever touched.
  //
  // Unawaited, and it exits immediately when agent-browser is not installed, so
  // a machine that has never used the feature pays one function call. Ordered
  // before the restore below for the same tidiness reason the PTY reap is —
  // and `reconcileOrphanSessions` re-checks the registry immediately before
  // each close, so a pane restored into agent mode while the list is in flight
  // cannot be swept up by it.
  reconcileOrphanSessions(agentBrowserTeardownDeps).catch((err: Error) => {
    console.warn('[wmux] agent-browser session reconcile failed:', err?.message);
  });

  // Clear stale session data on version change (clean start for upgrades/fresh installs)
  const previousVersion = savedVersion();
  handleVersionChange(app.getVersion(), {
    pending: () => terminalHistory.hasUpgrade(loadSession()),
    prepare: (backup, session) => terminalHistory.prepareUpgrade(backup, session),
  });
  // Did this update change the app icon? If so the taskbar may still draw the
  // old one (issues #137/#226) — the renderer asks for this once and turns it
  // into a bell notification pointing at Settings → General.
  noteIconRevision({
    iconPath: appIconCandidates().find((p) => p.toLowerCase().endsWith('.ico')),
    upgraded: previousVersion !== '' && previousVersion !== app.getVersion(),
  });

  // Reopen every window the last session had, not just the first (issue #118).
  // Each gets its own slot in the registry so its renderer restores its own
  // workspaces — `SESSION_LOAD_AUTO` used to hand windows[0] to whoever asked,
  // which made a second window a clone of the first.
  //
  // These are also the only windows allowed to fall back to the newest *named*
  // session when they have no slot: a window opened later in the run must come
  // up empty instead of cloning one, which would duplicate its surface ids —
  // and PTY id is surface id, so the clone would attach to live PTYs (#143).
  const savedSession = loadSession();
  await terminalHistory.cleanupStartup(savedSession);
  const savedWindows = (savedSession?.windows ?? []).slice(0, MAX_RESTORED_WINDOWS);
  pruneRestoredClaudeSessions(savedWindows);
  pruneRestoredQwenSessions(savedWindows);
  pruneRestoredOmpSessions(savedWindows);
  pruneRestoredPiSessions(savedWindows);
  verifyRestoredWorktrees(savedWindows, { showNotice: deliverPaneNotice });
  openStartupWindows(savedWindows);

  // Everything wmux writes into ~/.claude and ~/.config/opencode now runs behind
  // a stored consent decision, and asks for one on first launch (issue #132).
  //
  // Placed AFTER the windows exist, for two reasons. The prompt is a modal
  // dialog, and an ownerless one opens with nothing behind it — a question about
  // an app the user cannot yet see. And it is deliberately not awaited: startup
  // must not block on an answer, so the rest of the launch proceeds and the
  // integration lands whenever the user gets to it.
  void initAgentIntegration(BrowserWindow.getAllWindows()[0]);

  // Cold launch from the Explorer verb: no instance was running, so there is no
  // second-instance event — the folder is in our own argv. Wait for the renderer
  // to finish loading, otherwise the __wmux_* bridge is not defined yet and the
  // folder is silently dropped.
  const launchDir = directoryFromArgv(process.argv, isDirectory);
  if (launchDir) {
    const win = BrowserWindow.getAllWindows()[0];
    if (win && !win.isDestroyed()) {
      win.webContents.once('did-finish-load', () => {
        void openDirectoryAsWorkspace(launchDir);
      });
    }
  }

  // Initialize auto-updater only when packaged (avoids errors in dev)
  if (app.isPackaged) {
    initAutoUpdater();
    initUpdateChecker();

    // Remove what past portable-zip updates left in %TEMP% (#3): the apply
    // helper no longer deletes itself, and nothing else reclaims it. Outside
    // initAutoUpdater() on purpose — that returns early on zip installs and
    // under WMUX_DISABLE_UPDATER, and leftovers from an earlier update are
    // still there either way. Delayed a minute because the helper that just
    // started this process is still running `rmdir` on its payload, and to
    // keep the I/O out of startup (#176). Unawaited and unref'd, so it never
    // holds a quit back. Counts and error codes only in the log, never names.
    if (process.platform === 'win32') {
      setTimeout(() => {
        sweepUpdateLeftovers(os.tmpdir())
          .then(({ removed, failed }) => {
            if (removed.length || failed.length) {
              logDiagnostic('update-sweep', {
                removed: removed.length,
                failed: failed.length,
                codes: [...new Set(failed.map((f) => f.code))].join(','),
              });
            }
          })
          // A code, never the message: the sweep walks %TEMP%, so an opendir
          // failure carries that path — and the path carries the Windows
          // username. Same reason `wmux crash-report` never reads the Event Log
          // properties that hold one (#174). `sweepUpdateLeftovers` spells its
          // per-entry failures the same way.
          .catch((err: unknown) =>
            logDiagnostic('update-sweep-error', {
              code: (err as NodeJS.ErrnoException)?.code ?? 'UNKNOWN',
            }),
          );
      }, UPDATE_SWEEP_DELAY_MS).unref();
    }
  }

  // Late-mounted windows query the cached latest update info so the badge
  // appears even if the GitHub poll fired before the window's renderer attached.
  ipcMain.handle(IPC_CHANNELS.WORKSPACE_FILE_OPEN, (event) =>
    pickAndOpenManifest(BrowserWindow.fromWebContents(event.sender), manifestHost).catch((err: unknown) => {
      logDiagnostic('workspace-manifest-open-failed', { message: err instanceof Error ? err.message : String(err) });
    }));
  ipcMain.handle(IPC_CHANNELS.UPDATE_GET_LATEST, () => getLatestUpdate());
  // Release notes for the Changelog tab (issue #211). Takes only a refresh
  // flag — no repo, no URL, no token: the renderer names nothing about where
  // this comes from, so a compromised one cannot point it somewhere else.
  ipcMain.handle(IPC_CHANNELS.CHANGELOG_GET, (_event, opts?: { refresh?: boolean }) =>
    getChangelog({ refresh: !!opts?.refresh }));
  // Badge click — download + install in place; the renderer falls back to the
  // release page when this says it can't (issue #125).
  ipcMain.handle(IPC_CHANNELS.UPDATE_INSTALL, () => requestUpdateNow());
  ipcMain.handle(IPC_CHANNELS.UPDATE_GET_STATE, () => getUpdateState());
  ipcMain.on(IPC_CHANNELS.UPDATE_OPEN_RELEASE, (_event, url: string) => {
    // Whitelist GitHub release URLs so a hostile renderer can't pivot this
    // channel into an arbitrary openExternal sink.
    if (typeof url === 'string' && /^https:\/\/github\.com\//.test(url)) {
      shell.openExternal(url).catch(() => {});
    }
  });

  // Kick off the first auto-save cycle after the window is ready
  scheduleAutoSave();

  // Start named pipe server
  pipeServer.start();
  cdpProxy.start().catch(() => {}); // CDP proxy is optional — don't crash if ports are busy

  // Remote Console (#254). After the pipe, so `remote.status` never answers for
  // a runtime that has not been created; off by default, in which case start()
  // loads the config and listens on nothing.
  startRemoteConsole();

  // Watch TMPDIR for wmux-orchestrator runs and push state to the sidebar.
  startOrchestrationWatcher();

  portScanner.onResults((portsByPid) => {
    BrowserWindow.getAllWindows().forEach(win => {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.METADATA_UPDATE, {
          command: 'ports_update',
          surfaceId: '',
          args: [JSON.stringify(Object.fromEntries(portsByPid))],
        });
      }
    });
  });

  /**
   * Tell every window which agent a surface is running.
   *
   * The payload is `{ surfaceId, kind, source }` and nothing else. The command
   * line the kind was derived from stays in this process — see the note on the
   * v1 forwarding guard below.
   */
  function broadcastAgentIdentity(surfaceId: string): void {
    const identity = agentIdentity.identify(surfaceId);
    const payload = { surfaceId, kind: identity?.kind ?? null, source: identity?.source ?? null };
    BrowserWindow.getAllWindows().forEach((win) => {
      if (!win.isDestroyed()) win.webContents.send(IPC_CHANNELS.AGENT_IDENTITY, payload);
    });
  }

  /**
   * Apply one shell-integration report to the main-process trackers.
   *
   * Split out of the v1 handler because two independent consumers now read the
   * same two reports — ssh-detect and agent-identity, for the same reason:
   * Windows has no tty foreground process group, so "what is this pane running"
   * has to be told to us rather than asked of the OS. `cmd.args` is mutated in
   * place for the shell-state case, which is why this stays a statement
   * sequence rather than becoming a pure function.
   */
  function applySurfaceReport(cmd: { command: string; surfaceId?: string; args: string[] }): void {
    const surfaceId = cmd.surfaceId;
    if (!surfaceId) return;

    // The preexec hook reporting the command the pane just ran. This is what
    // makes a hand-typed `ssh host` — or `claude` — detectable the instant it
    // is submitted, rather than one background process sweep later.
    if (cmd.command === 'report_command') {
      const raw = cmd.args[0] ?? '';
      sshDetector.reportCommand(surfaceId, raw);
      // A pane may have just become remote, so make sure the probe is awake to
      // back the report up (and to notice when that ssh exits).
      sshDetector.start();

      const { sequence, rest } = splitSequencedReport(raw);
      agentIdentity.reportCommand(surfaceId, rest, sequenceFrom(sequence));
      broadcastAgentIdentity(surfaceId);
      return;
    }

    if (cmd.command === 'report_pwd') {
      sshDetector.reportCwd(surfaceId, cmd.args[0] ?? '');
      // Second consumer of the same report: the explorer panel's tree root
      // resolves from the cwd a shell declares, the same one ssh-detect reads.
      // One report, two readers — not two mechanisms that can disagree about
      // where a pane is.
      reportExplorerCwd(surfaceId, cmd.args[0] ?? '');
      return;
    }

    // Back at a prompt: whatever was running has exited, so both the ssh
    // session and the agent the preexec hook reported are over.
    if (cmd.command === 'report_shell_state') applyShellStateReport(surfaceId, cmd);
  }

  /** `report_shell_state`: back at a prompt, so the ssh session and the agent are over. */
  function applyShellStateReport(surfaceId: string, cmd: { args: string[] }): void {
    const sequenced = /^seq=\d+$/.test(cmd.args[0] ?? '');
    const state = cmd.args[sequenced ? 1 : 0] ?? '';
    const rawSequence = sequenced ? cmd.args[0] : undefined;
    if (state !== 'running') {
      sshDetector.clearReported(surfaceId, rawSequence);
      const ran = agentIdentity.identify(surfaceId);
      // `sequenceFrom`, not `splitSequencedReport`: here the marker is the
      // WHOLE argument (`seq=7`), and splitSequencedReport deliberately reads
      // a bare marker with no payload as a payload.
      const cleared = agentIdentity.clearReported(surfaceId, sequenceFrom(rawSequence));
      broadcastAgentIdentity(surfaceId);
      // agy has no session-end hook: its shell coming back is its exit. A
      // quitting wmux kills the shell rather than returning to it, but keep
      // the same refusal every other release has.
      if (cleared && !isQuitting) {
        releaseAgyAtPrompt(surfaceId as SurfaceId, ran?.source === 'command' && ran.kind === 'agy');
      }
    }
    // The renderer's metadata protocol remains [state]; sequencing is a
    // main-process implementation detail used only by these two detectors.
    if (sequenced) cmd.args = [state];
  }

  pipeServer.on('v1', (cmd) => {
    // Trigger port scan when requested from shell integration
    if (cmd.command === 'ports_kick') {
      portScanner.kick();
    }
    if (cmd.surfaceId) applySurfaceReport(cmd);

    // Forward metadata updates to all windows.
    //
    // `report_command` is deliberately NOT forwarded: its consumers are the ssh
    // detector and the agent-identity tracker, both in THIS process, and its
    // payload is the full command line of everything the user types — which
    // routinely carries secrets (`curl -H 'Authorization: …'`, a psql URL with
    // a password). No renderer code reads it, so broadcasting it would push
    // credentials into a web context for nothing. The agent LABEL derived from
    // it does cross, on its own channel; the command line never does.
    if (cmd.command === 'report_command') return;
    // A notify from a process that outlived its pane (a detached job that
    // inherited WMUX_SURFACE_ID) names a surface no window owns. Since #392
    // each window keeps only notifications for surfaces it owns, so that one
    // would be dropped everywhere; sent surface-less, the active workspace
    // takes it as before. Only main knows which surfaces still exist.
    if (cmd.command === 'notify' && cmd.surfaceId && !ptyManager.has(cmd.surfaceId as SurfaceId)) {
      broadcastMetadataUpdate({ ...cmd, surfaceId: '' });
      return;
    }
    broadcastMetadataUpdate(cmd);
  });

  pipeServer.on('v2', (request, respond, respondError) => {
    // A locked wmux (#473) answers only what app-lock.ts lists, decided here,
    // before anything is routed: the CLI is the other way into a terminal.
    if (refusedWhileLocked(request.method, getAppLock().isLocked())) {
      respondError(-32000, LOCKED_PIPE_MESSAGE);
      return;
    }
    if (handleAppLockV2(request.method, respond, respondError)) return;

    // Browser commands (per-caller isolated routing, #62) and uniform
    // renderer-bridge methods are handled in their own modules.
    if (routeSpecialV2(request, respond, respondError)) return;

    switch (request.method) {
      case 'system.identify':
        respond({ name: 'wmux', version: app.getVersion(), platform: 'win32' });
        break;
      case 'system.capabilities':
        respond({ protocols: ['v1', 'v2'], features: ['workspaces', 'splits', 'notifications'] });
        break;
      // workspace.* and pane.split/close handled by handleBridgeV2 (./v2-bridge).
      // window.* handled by handleWindowV2 above.
      case 'pane.focus': {
        // Focus the first surface in the specified pane
        (async () => {
          try {
            const win = BrowserWindow.getAllWindows()[0];
            if (!win || win.isDestroyed()) { respondError(-32000, 'No window'); return; }
            // Get pane's first surface and focus it
            const panes = await win.webContents.executeJavaScript(
              `window.__wmux_listPanes?.(${JSON.stringify(request.params?.workspaceId)})`
            );
            const pane = (panes || []).find((p: any) => p.paneId === (request.params?.id || request.params?.paneId));
            if (pane && pane.surfaces.length > 0) {
              await win.webContents.executeJavaScript(
                `window.__wmux_focusSurface?.(${JSON.stringify(pane.surfaces[0].id)})`
              );
            }
            respond({ ok: true });
          } catch (err: any) { respondError(-32000, err.message); }
        })();
        break;
      }
      case 'pane.zoom': {
        // Zoom toggles are UI-only; acknowledge for now
        respond({ ok: true, note: 'Zoom toggle is a renderer-only action' });
        break;
      }
      // pane.list, layout.grid, layout.agents, system.tree, surface.create/close/focus/list
      // handled by handleBridgeV2 (./v2-bridge).
      case 'surface.set_color_scheme': {
        // Per-pane color scheme override (issue #4). Pass `scheme: null` to clear.
        (async () => {
          try {
            const win = BrowserWindow.getAllWindows()[0];
            if (!win || win.isDestroyed()) { respondError(-32000, 'No window'); return; }
            const surfaceId = request.params?.surfaceId || request.params?.id;
            const scheme = request.params?.colorScheme ?? request.params?.scheme ?? null;
            if (!surfaceId) { respondError(-32602, 'surfaceId required'); return; }
            const result = await win.webContents.executeJavaScript(
              `window.__wmux_setSurfaceColorScheme?.(${JSON.stringify(surfaceId)}, ${JSON.stringify(scheme)})`
            );
            respond(result || { ok: true });
          } catch (err: any) { respondError(-32000, err.message); }
        })();
        break;
      }
      case 'theme.list': {
        // Report available color schemes so the CLI / external tools can discover
        // valid `--color-scheme` values without touching the filesystem.
        (async () => {
          try {
            const { loadBundledThemes } = await import('./theme-loader');
            const bundled = loadBundledThemes();
            const names = ['Monokai', ...Array.from(bundled.keys())];
            respond({ themes: Array.from(new Set(names)).sort((a, b) => a.localeCompare(b)) });
          } catch (err: any) { respondError(-32000, err.message); }
        })();
        break;
      }
      case 'config.get': {
        // Expose the current ~/.wmux/config.toml state (incl. parse errors).
        (async () => {
          try {
            const { loadUserConfig } = await import('./user-config');
            respond(loadUserConfig());
          } catch (err: any) { respondError(-32000, err.message); }
        })();
        break;
      }
      case 'locales.get': {
        // What ~/.wmux/locales currently yields, including the reasons any file
        // was rejected — a translator's only feedback loop (issue #147).
        (async () => {
          try {
            const { loadUserLocales } = await import('./user-locales');
            const result = loadUserLocales();
            respond({
              dir: result.dir,
              errors: result.errors,
              locales: result.locales.map((l) => ({
                code: l.code,
                label: l.label,
                strings: Object.keys(l.strings).length,
                path: l.path,
              })),
            });
          } catch (err: any) { respondError(-32000, err.message); }
        })();
        break;
      }
      case 'config.reload': {
        // Re-read ~/.wmux/config.toml and live-apply to every open window.
        (async () => {
          try {
            const { loadUserConfig, resetConfigWarnings } = await import('./user-config');
            const { loadUserLocales } = await import('./user-locales');
            // A reload is the user saying "I have edited it" — so re-report the
            // problems the file still has rather than staying quiet because the
            // pre-edit version already warned about them.
            resetConfigWarnings();
            // Same contract as the IPC path: one reload covers all of ~/.wmux,
            // including community translations (issue #147).
            const cfg = { ...loadUserConfig(), locales: loadUserLocales() };
            for (const win of BrowserWindow.getAllWindows()) {
              if (!win.isDestroyed()) {
                win.webContents.send('config:userConfigUpdated', cfg);
              }
            }
            respond(cfg);
          } catch (err: any) { respondError(-32000, err.message); }
        })();
        break;
      }

      // ─── Terminal I/O V2 handlers ─────────────────────────────────────────
      case 'surface.send_text': {
        (async () => {
          try {
            const surfaceId = await resolvePtySurface(request.params?.surfaceId || request.params?.id);
            if (!surfaceId.ok) { respondError(-32000, surfaceId.error); return; }
            ptyManager.write(surfaceId.id, request.params?.text || '');
            respond({ ok: true });
          } catch (err: any) { respondError(-32000, err.message); }
        })();
        break;
      }
      case 'surface.send_key': {
        (async () => {
          try {
            let key = request.params?.key || '';
            const mods: string[] = request.params?.modifiers || [];
            const hasCtrl = mods.includes('ctrl') || request.params?.ctrl;
            const hasAlt = mods.includes('alt') || request.params?.alt;
            const hasShift = mods.includes('shift') || request.params?.shift;

            // Translate named keys to control bytes / ANSI escape sequences.
            // Fallback: length-1 key is treated as literal (Ctrl+letter stays); unknown multi-char → error.
            const translated = translateKeyName(key, hasShift);
            if (translated === null) {
              respondError(-32602, `unknown key name: "${key}" (use one of: enter, tab, esc, backspace, delete, up, down, left, right, home, end, pageup, pagedown, f1..f12, or a single character)`);
              return;
            }
            key = translated;

            if (hasCtrl && key.length === 1) {
              const upper = key.toUpperCase();
              const code = upper.charCodeAt(0) - 64;
              if (code > 0 && code < 27) key = String.fromCharCode(code);
            }
            if (hasAlt) key = '\x1b' + key;

            const surfaceId = await resolvePtySurface(request.params?.surfaceId || request.params?.id);
            if (!surfaceId.ok) { respondError(-32000, surfaceId.error); return; }
            ptyManager.write(surfaceId.id, key);
            respond({ ok: true });
          } catch (err: any) { respondError(-32000, err.message); }
        })();
        break;
      }
      case 'surface.read_text': {
        // Screen content lives in the renderer (xterm owns the buffer), so
        // delegate to the __wmux_readScreen bridge global. It reads the ACTIVE
        // buffer — alt buffer included — so full-screen TUIs return what is
        // actually visible, as plain text (no ANSI escapes).
        (async () => {
          try {
            const surfaceId = await resolvePtySurface(request.params?.surfaceId || request.params?.id);
            if (!surfaceId.ok) { respondError(-32000, surfaceId.error); return; }
            const rawLines = Number(request.params?.lines);
            const lines = Number.isFinite(rawLines)
              ? Math.min(Math.max(Math.floor(rawLines), 1), 10000)
              : 50;
            const events = request.params?.events === true;
            // The surface's terminal is mounted in exactly one window; probe
            // each until one has it, keeping the first miss as the error.
            let result: { text?: string; error?: string } | null = null;
            for (const win of BrowserWindow.getAllWindows()) {
              if (win.isDestroyed()) continue;
              const r = await win.webContents.executeJavaScript(
                `window.__wmux_readScreen?.(${JSON.stringify(surfaceId.id)}, ${lines}, ${events})`
              );
              if (r && !r.error) { result = r; break; }
              if (r && !result) result = r;
            }
            if (!result) { respondError(-32000, 'No window'); return; }
            if (result.error) { respondError(-32000, result.error); return; }
            respond(result);
          } catch (err: any) { respondError(-32000, err.message); }
        })();
        break;
      }
      case 'surface.list_prompts': {
        // What has this pane been asked to do? (issue #207) The answer an agent
        // cannot get any other way: `surface.read_text` returns whatever the TUI
        // is painting now, and a repaint destroys the prompt text permanently.
        //
        // No PTY check and no active-surface fallback, unlike read_text: an
        // empty log is a legitimate answer here, so refusing a surface that has
        // no terminal would turn "nothing recorded" into an error, and guessing
        // at the focused surface would answer about a pane the caller never
        // named. Without a surfaceId the caller gets every tracked pane instead.
        //
        // "Empty" used to be three different situations wearing one answer: the
        // prompt log switched off, a surface id that names nothing, and a pane
        // that genuinely has not been asked anything yet. Each wants a different
        // next move from the caller — turn the feature on, fix the id, wait —
        // and each is now reported as its own thing, following what the sibling
        // methods already do rather than inventing a fourth convention. An
        // unknown surface is a -32000 error the way `surface.read_text` and
        // `workspace.current` report one; `enabled: false` rides along with the
        // (still empty, still same-shaped) result, because a disabled log is a
        // successful answer to the question and not a failure.
        (async () => {
          try {
            const surfaceId: string = request.params?.surfaceId || request.params?.id || '';
            const rawLimit = Number(request.params?.limit);
            const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.floor(rawLimit) : 0;
            if (liveWindows().length === 0) { respondError(-32000, 'No window'); return; }
            const enabled = promptLogEnabled();
            if (surfaceId) {
              const hit = await promptsForSurface(surfaceId, limit);
              if (hit) { respond({ surfaceId, prompts: hit.prompts, truncated: hit.truncated, enabled }); return; }
              if (!(await surfaceExists(surfaceId))) {
                respondError(-32000, `surface ${surfaceId} not found (closed, or never existed). Pass an id from \`wmux list-surfaces\`.`);
                return;
              }
              respond({ surfaceId, prompts: [], truncated: false, enabled });
              return;
            }
            // Only the untargeted form gets a default cap — see
            // DEFAULT_ALL_PROMPTS_LIMIT. `limit` is echoed back so the caller
            // knows which number produced the reply without having to know ours.
            const effective = limit || DEFAULT_ALL_PROMPTS_LIMIT;
            const all = await promptsForAllSurfaces(effective);
            respond({ surfaces: all.surfaces, truncated: all.truncated, limit: effective, enabled });
          } catch (err: any) { respondError(-32000, err.message); }
        })();
        break;
      }
      case 'surface.trigger_flash': {
        BrowserWindow.getAllWindows().forEach(w => {
          if (!w.isDestroyed()) {
            w.webContents.send(IPC_CHANNELS.NOTIFICATION_FIRE, {
              surfaceId: request.params?.surfaceId,
              text: 'Flash triggered via CLI',
            });
          }
        });
        respond({ ok: true });
        break;
      }

      // ─── Markdown V2 handlers ─────────────────────────────────────────────
      // markdown.set_content handled by handleBridgeV2 (./v2-bridge).
      case 'markdown.load_file': {
        (async () => {
          try {
            const requested = request.params?.filePath || request.params?.path || request.params?.file;
            if (!requested) { respondError(-32000, 'No file path provided'); return; }
            // Defense-in-depth: even with a valid pipe token, only render plain
            // text/markdown files and cap the size, so this can't be used to
            // slurp secrets (e.g. id_rsa, .env) into the markdown viewer. The
            // guards live in ./markdown-file so every entry point shares them.
            //
            // Normalize to an absolute path before handing it to the renderer:
            // a path-aware surface (issue #116) has to show and reload something
            // unambiguous. The CLI already resolves against the caller's cwd
            // (src/cli/wmux.ts), so this only normalizes; a raw pipe client that
            // sends a relative path gets the same main-cwd resolution fs would
            // have applied anyway, just made explicit and visible in the pane.
            const filePath = path.resolve(requested);
            const read = readMarkdownFile(filePath);
            if ('error' in read) {
              respondError(-32602, `markdown.load_file: ${read.error}`);
              return;
            }
            const win = BrowserWindow.getAllWindows()[0];
            if (!win || win.isDestroyed()) { respondError(-32000, 'No window'); return; }
            // This method is token-gated, so the caller is an authenticated
            // client that deliberately opened this file — the same standard as
            // a native dialog, and enough to allow editing it back (F3).
            grantFilePath(win.webContents.id, filePath);
            await win.webContents.executeJavaScript(
              `window.__wmux_setMarkdownContent?.(${JSON.stringify(request.params?.surfaceId || '')}, ${JSON.stringify(read.content)}, ${JSON.stringify(path.basename(filePath))}, ${JSON.stringify(filePath)}, ${JSON.stringify(read.mtimeMs)})`
            );
            respond({ ok: true, length: read.content.length, filePath });
          } catch (err: any) { respondError(-32000, err.message); }
        })();
        break;
      }

      // ─── Notification V2 handlers ─────────────────────────────────────────
      // notification.list handled by handleBridgeV2 (./v2-bridge).
      case 'notification.clear': {
        (async () => {
          try {
            const win = BrowserWindow.getAllWindows()[0];
            if (!win || win.isDestroyed()) { respondError(-32000, 'No window'); return; }
            if (request.params?.all) {
              await win.webContents.executeJavaScript(
                `window.__wmux_clearAllNotifications?.()`
              );
            } else {
              await win.webContents.executeJavaScript(
                `window.__wmux_clearNotification?.(${JSON.stringify(request.params?.id || '')})`
              );
            }
            respond({ ok: true });
          } catch (err: any) { respondError(-32000, err.message); }
        })();
        break;
      }

      // ─── Workspace status handler ─────────────────────────────────────────
      case 'workspace.set_status': {
        // Set a named workspace's sidebar status by id (e.g. an orchestration
        // coordinator marking a workspace idle when all waves finish). Keyed on
        // workspaceId, not surfaceId, so it works from outside any pane.
        BrowserWindow.getAllWindows().forEach(w => {
          if (!w.isDestroyed()) {
            w.webContents.send(IPC_CHANNELS.METADATA_UPDATE, {
              command: 'set_workspace_status',
              workspaceId: request.params?.workspaceId,
              args: [request.params?.state || '', request.params?.text || ''],
            });
          }
        });
        respond({ ok: true });
        break;
      }

      // ─── Sidebar V2 handlers ──────────────────────────────────────────────
      case 'sidebar.set_status': {
        // Forward as metadata update to renderer
        BrowserWindow.getAllWindows().forEach(w => {
          if (!w.isDestroyed()) {
            w.webContents.send(IPC_CHANNELS.METADATA_UPDATE, {
              command: 'status',
              surfaceId: request.params?.surfaceId,
              args: [request.params?.key || '', request.params?.value || ''],
            });
          }
        });
        respond({ ok: true });
        break;
      }
      case 'sidebar.set_progress': {
        BrowserWindow.getAllWindows().forEach(w => {
          if (!w.isDestroyed()) {
            w.webContents.send(IPC_CHANNELS.METADATA_UPDATE, {
              command: 'progress',
              surfaceId: request.params?.surfaceId,
              args: [String(request.params?.value ?? 0), request.params?.label || ''],
            });
          }
        });
        respond({ ok: true });
        break;
      }
      case 'sidebar.log': {
        BrowserWindow.getAllWindows().forEach(w => {
          if (!w.isDestroyed()) {
            w.webContents.send(IPC_CHANNELS.METADATA_UPDATE, {
              command: 'log',
              surfaceId: request.params?.surfaceId,
              args: [request.params?.level || 'info', request.params?.message || ''],
            });
          }
        });
        respond({ ok: true });
        break;
      }
      case 'sidebar.get_state': {
        // Return current sidebar metadata — this is stored in the renderer
        (async () => {
          try {
            const win = BrowserWindow.getAllWindows()[0];
            if (!win || win.isDestroyed()) { respond({ state: null }); return; }
            const workspaces = await win.webContents.executeJavaScript(
              `window.__wmux_listWorkspaces?.()`
            );
            respond({ workspaces: workspaces || [] });
          } catch (err: any) { respondError(-32000, err.message); }
        })();
        break;
      }

      // browser.* handled by handleBrowserV2 (./v2-browser) — per-caller isolation (#62).
      case 'agent.spawn': {
        (async () => {
          try {
            const params = request.params;
            // The pane and the workspace are resolved TOGETHER (#242). They used
            // to be independent — active workspace here, `params.paneId`
            // verbatim there — so a pane from a non-active workspace was filed
            // under the active one and every lookup through that record then
            // failed on a live, running agent. See agent-spawn-target.ts.
            let target;
            try {
              target = await resolveSpawnTarget(params, spawnTargetLookups);
            } catch (err) {
              if (err instanceof SpawnTargetError) { respondError(err.code, err.message); return; }
              throw err;
            }
            const { paneId, workspaceId } = target;

            // Accept both 'cmd' and 'prompt' field names (plugins may use either)
            const cmd = params.cmd || params.prompt;
            if (!cmd) { respondError(-32602, 'Missing required field: cmd'); return; }
            // Cast to the branded ids: both were just CONFIRMED against a live
            // split tree by resolveSpawnTarget — the pane because a window
            // claimed it, the workspace because it is either that pane's owner
            // or a renderer's own active id. That is a stronger guarantee than
            // the old code had, which passed `params.paneId` through as `any`.
            const spawnAgent = await prepareAgentSpawn(workspaceId, [paneId]);
            const result = spawnAgent({
              cmd, label: params.label, cwd: params.cwd, env: params.env,
              paneId: paneId as PaneId, workspaceId: workspaceId as WorkspaceId,
            });

            BrowserWindow.getAllWindows().forEach(w => {
              if (!w.isDestroyed()) w.webContents.send(IPC_CHANNELS.AGENT_UPDATE, { type: 'spawned', ...result, paneId, workspaceId, label: params.label, replaceTab: !!params.replaceTab });
            });
            respond(result);
          } catch (err: any) { respondError(-32000, err.message); }
        })();
        break;
      }

      case 'agent.spawn_batch': {
        (async () => {
          try {
            const { agents: agentParams, strategy = 'distribute', workspaceId: wsId, caller } = request.params;
            // The batch half of #242: the panes must come from the workspace
            // this batch is being filed under, not from whichever one happens
            // to be active. `--workspace` used to be honoured for the record
            // and ignored for the panes. With no --workspace, the CALLER's
            // workspace comes before the active one (#246), for the loads too.
            let workspaceId: string;
            let paneLoads;
            try {
              workspaceId = await resolveSpawnWorkspace(wsId, spawnTargetLookups, caller);
              paneLoads = await resolveSpawnPaneLoads(workspaceId, spawnTargetLookups);
            } catch (err) {
              if (err instanceof SpawnTargetError) { respondError(err.code, err.message); return; }
              throw err;
            }

            const assignments = resolveAgentAssignments(strategy, agentParams.length, paneLoads);
            const spawnAgent = await prepareAgentSpawn(workspaceId, assignments);
            respond({ agents: spawnAgentBatch(agentParams, assignments, workspaceId, spawnAgent) });
          } catch (err: any) { respondError(-32000, err.message); }
        })();
        break;
      }

      case 'agent.status': {
        const info = agentManager.getStatus(request.params.agentId);
        if (!info) { respondError(-32000, 'Agent not found'); break; }
        respond(info);
        break;
      }
      case 'agent.list':
        respond({ agents: agentManager.list(request.params.workspaceId) });
        break;
      case 'agent.kill': {
        const killed = agentManager.kill(request.params.agentId);
        if (!killed) { respondError(-32000, 'Agent not found'); break; }
        respond({ ok: true });
        break;
      }

      case 'hook.event': {
        handleHookEvent(request.params);
        respond({ ok: true });
        break;
      }

      case 'agent.activity': {
        const p = request.params || {};
        const surfaceId = p.surfaceId as SurfaceId;
        if (!surfaceId) { respondError(-32602, 'surfaceId required'); break; }
        applyExternalActivity(surfaceId, {
          lastTool: p.tool || undefined,
          activeSkill: p.skill || undefined,
          isDone: typeof p.done === 'boolean' ? p.done : undefined,
        });
        respond({ ok: true });
        break;
      }

      case 'agent.subagent':
        handleSubagentReport(request.params, respond, respondError);
        break;

      case 'diff.refresh': {
        // CLI can trigger a full diff refresh
        noteAgentEdit();
        BrowserWindow.getAllWindows().forEach(w => {
          if (!w.isDestroyed()) w.webContents.send(IPC_CHANNELS.DIFF_UPDATE, { file: request.params?.file || '' });
        });
        respond({ ok: true });
        break;
      }

      default:
        // Routed families before the not-found: `detect.*` owns its own module,
        // the same way `pane.report_agent` and friends do.
        if (handleDetectionV2(request.method, request.params, respond, respondError)) break;
        respondError(-32601, `Method not found: ${request.method}`);
    }
  });
});

app.on('before-quit', (event) => {
  isQuitting = true;
  try {
    getAwakeManager().dispose();
  } catch {
    /* ignore */
  }
  // Cancel pending auto-save timer
  if (autoSaveTimer !== null) {
    clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
  }
  // Pull every window's state onto disk BEFORE Electron starts closing them
  // (issue #285). This used to be a fire-and-forget broadcast, which raced the
  // windows' own teardown — and when quit came from closing the last window
  // there was nobody left to answer it at all. Held once, bounded by
  // SESSION_FLUSH_TIMEOUT_MS, then the quit is re-issued. Never when Windows is
  // ending the session: the OS is on a deadline and owes us nothing.
  if (quitFlushDone || sessionEndHandled) return;
  const wins = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
  quitFlushDone = true;
  if (wins.length === 0) return;
  event.preventDefault();
  const quitAgain = () => app.quit();
  Promise.all(wins.map(flushSessionFrom)).then(quitAgain, quitAgain);
});

// Windows is ending the session — logoff, shutdown, or a Windows Update
// restart (issue #150). This is not cancellable and the OS is already on a
// deadline, so it is the earliest and last honest chance to take the PTYs down
// ourselves.
//
// Why that matters here specifically. Every PTY has a node-pty
// ThreadSafeFunction whose exit callback runs on the main thread and does
// `cb.Call({Napi::Number::New(env, code)})` — two napi calls outside any
// node-addon-api try/catch. When Windows kills the child processes as part of
// tearing the session down, those callbacks all fire at once, against an
// environment that is itself being destroyed. A napi call that fails there
// throws Napi::Error from a frame with no handler above it, which is
// UnhandledExceptionFilter and then __fastfail(7) — the exact signature #150
// has carried since 0.10.
//
// Killing here does not stop the callbacks; it makes them fire while the
// environment is still healthy, instead of racing its teardown. That is a
// narrower window, not a proof, and it is deliberately described that way:
// the throw itself is upstream in node-pty and not something wmux can catch.
// `session-end` is a WINDOW event, not an app one, in current Electron — so it
// is attached centrally here rather than at each creation site, and made
// one-shot: the OS ends the session once, however many windows are open.
let sessionEndHandled = false;

// Close-window guard (issue #227). The pref is read off settings.json at close
// time, not cached: the renderer writes it there synchronously on toggle, and a
// read per × click is nothing. Bypassed whenever the app is quitting on its own
// account — an update installing, a relaunch, Windows ending the session —
// because a modal there blocks an update or a shutdown.
// The last window is about to close (issue #285): hold it until its renderer
// has handed over its state. A non-last window is forgotten on close anyway
// (onWindowClosed), and during a quit before-quit has already flushed.
windowManager.beforeClose = (win, isLastWindow) => {
  if (!isLastWindow || isQuitting || sessionEndHandled) return null;
  return flushSessionFrom(win);
};

/** A boolean workspace pref that is on only when the user turned it on. */
function workspacePrefOn(key: 'confirmAppClose' | 'closeToTray'): boolean {
  try {
    const prefs = loadSettings()['wmux-workspace-prefs'] as Record<string, unknown> | undefined;
    return prefs?.[key] === true;
  } catch { return false; }
}

// Close to tray (issue #442): the icon is up only while a window is hidden to
// it — see app-tray.ts. Restoring is `showHiddenWindows`, and the icon comes
// down through onVisibilityChanged once nothing is hidden any more.
const appTray = new AppTray({
  icon: getAppIcon,
  onShow: () => { windowManager.showHiddenWindows(); },
  onQuit: () => app.quit(),
});
windowManager.onVisibilityChanged = () => {
  if (!windowManager.hasHiddenWindows()) appTray.destroy();
};

windowManager.closeGuard = {
  enabled: () => workspacePrefOn('confirmAppClose'),
  bypass: () => isQuitting || sessionEndHandled,
  ptyCount: () => ptyManager.count(),
  toTray: () => workspacePrefOn('closeToTray'),
  ensureTray: () => appTray.ensure(),
};

/**
 * `app.lock` and `app.lock_state` (#473). There is deliberately no `app.unlock`:
 * a password must never travel in a command line. See app-lock.ts.
 */
function handleAppLockV2(
  method: string,
  respond: (result: any) => void,
  respondError: (code: number, message: string) => void,
): boolean {
  if (method === 'app.lock_state') {
    respond(getAppLock().getState());
    return true;
  }
  if (method !== 'app.lock') return false;
  const result = getAppLock().lock();
  if (result.ok) respond(result.state);
  else respondError(-32000, 'No password is set. Set one in Settings > General first.');
  return true;
}

app.on('browser-window-created', (_event, win) => {
  // A window opened while wmux is locked starts behind the lock screen (#473),
  // and DevTools opened on a locked, packaged window are closed again.
  applyLockToWindow(win, getAppLock().isLocked(), app.isPackaged);
  win.webContents.on('devtools-opened', () => applyLockToWindow(win, getAppLock().isLocked(), app.isPackaged));
  win.on('session-end', () => {
    if (sessionEndHandled) return;
    sessionEndHandled = true;
    logDiagnostic('session-end', { ptys: ptyManager.count(), guard: isPtyCrashGuardInstalled() });
    ptyManager.killAll();
  });
});

/**
 * Whether the agent-browser teardown pass has already been started.
 *
 * `will-quit` is SYNCHRONOUS, and closing an agent-browser session is not: it
 * is a child process per session plus a dashboard stop. The only way to do it
 * at quit is to `preventDefault()` the first pass, run the async teardown, and
 * call `app.quit()` again — so this flag is what keeps the second pass from
 * preventing the quit it was asked to complete. Everything else in the handler
 * is idempotent by inspection (`killAll` on an empty map; every `stop()` here
 * nulls what it closed), so the second pass repeating them is a no-op.
 */
let agentBrowserTornDown = false;

/**
 * Whether a `will-quit` pass has already taken charge of finishing the quit.
 *
 * Separate from `agentBrowserTornDown` since #214: the quit is now deferred for
 * PTY draining too, on machines that have never opened an agent-mode pane, so
 * "is a teardown in flight" and "have the browser sessions been closed" stopped
 * being the same question. Conflating them let a second pass — `app.quit()`
 * from `window-all-closed` arriving mid-drain — fall through to the normal exit
 * and end the drain early, which is the race this all exists to close.
 */
let quitDeferred = false;

app.on('will-quit', (event) => {
  const ptysAtQuit = ptyManager.count();
  logDiagnostic('will-quit', { ptys: ptysAtQuit, guard: isPtyCrashGuardInstalled() });
  // A quit that wedges in native teardown never runs JS again (#289: alive 16 h
  // after `exit via=app.exit`). Another process is the only thing that can end
  // it, so arm one now — it leaves on its own as soon as this process is gone.
  // The deadline is past the longest legitimate quit (teardown budget + the
  // force-quit margin + the PTY drain) by a wide berth.
  armExitWatchdog({
    pid: process.pid,
    execPath: process.execPath,
    deadlineMs: QUIT_TEARDOWN_BUDGET_MS + 15_000,
    logPath: getDiagnosticsPath(),
  });
  // Remote Console (#254): synchronous teardown — this handler cannot wait on
  // anything. Before the PTY drain, so no phone is still being fed (and no tap
  // still bound) while node-pty's exit callbacks land. Never allowed to throw
  // past this line: nothing below may be skipped because a socket misbehaved.
  try { getRemoteConsole()?.stopNow(); } catch { /* quit must go on */ }
  // Kill all PTYs before anything else tears down. Without this, node-pty's
  // libuv async handles (batons) are still pending when the process exits,
  // triggering the "Assertion failed: remove_pty_baton" MSVC runtime error.
  //
  // Deliberately still FIRST, ahead of the deferral below: #150 is about these
  // callbacks firing while the environment is healthy, so nothing may push
  // them later than they happen today.
  ptyManager.killAll();
  pipeServer.stop();
  cdpProxy.stop();
  portScanner.stop();
  sshDetector.stop();
  // The persistent ssh workers (wsl.exe -> ssh -> sh) must not outlive wmux: kill their trees now.
  try { shutdownExecWorkers(); } catch { /* quit must go on */ }
  // And the ssh connection they shared in each distro (`ControlPersist` would keep it five more minutes).
  try { closeSshMasters(listSshTargets()); } catch { /* quit must go on */ }

  // Sessions are ephemeral (agent-browser-session.ts): quit is the moment every
  // one of them stops being legitimate. Not closing them here leaks a Chrome
  // per agent pane — on Windows a dead parent does not take its descendants
  // with it, which is the whole of issue #139.
  const agentBrowserPending = !agentBrowserTornDown && agentBrowserNeedsTeardown();
  const plan = planQuit({ ptysAtQuit, agentBrowserPending, alreadyDeferred: quitDeferred });

  if (!plan.defer) return;   // nothing outstanding — let Electron unwind normally
  event.preventDefault();
  if (!plan.hardExit) return;  // a sequence is already in flight; do not restart or shorten it

  quitDeferred = true;
  if (agentBrowserPending) agentBrowserTornDown = true;

  // The one place the process is allowed to leave once quit has been deferred.
  // `app.exit()` rather than `app.quit()`: quit would re-enter this handler with
  // nothing left for it to do, and — the point of #214 — unwinding is what lets
  // node-pty's outstanding ConPTY exit callbacks race the environment teardown
  // into `__fastfail`. See quit-sequence.ts.
  const leave = (): void => {
    logDiagnostic('exit', { via: 'app.exit', reason: plan.reason, drain: plan.drainMs });
    app.exit(0);
  };

  // Bounded twice over. `teardownAgentBrowser` caps itself, and this timer caps
  // IT — because the one outcome worse than leaking a browser is a wmux the
  // user cannot quit.
  const forceQuit = setTimeout(leave, QUIT_TEARDOWN_BUDGET_MS + 2_000);
  const finish = (): void => {
    clearTimeout(forceQuit);
    // The drain: the PTYs were killed at the top of this handler, so their exit
    // callbacks are already on their way. This is the window in which they can
    // land against a healthy environment instead of a dying one.
    setTimeout(leave, plan.drainMs);
  };
  if (agentBrowserPending) teardownAgentBrowser(agentBrowserTeardownDeps).then(finish, finish);
  else finish();
});

app.on('window-all-closed', () => {
  app.quit();
});
