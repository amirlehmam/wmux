import { ipcMain, BrowserWindow, clipboard, shell, dialog, app, nativeTheme, webContents } from 'electron';
import { nextZoomFactor } from './zoom-factor';
import { applyTitleBarColors, parseTitleBarColors, syncTitleBarOverlay } from './titlebar-overlay';
import { registerDictationIpc } from './chatgpt-dictation-ipc';
import { copyGuestImage, focusBrowserDevTools, hostedGuest } from './browser-tools';
import { readAgentInventory } from './agent-inventory';
import { popupBrowserContextMenu } from './browser-context-menu-popup';
import { isSystemBrowserUrl } from '../shared/browser-context-menu';
import * as path from 'path';
import { promises as fsp } from 'fs';
import { IPC_CHANNELS, SurfaceId, WindowId, WorkspaceId, AgentId, type SplitNode, type InsertionResult, type ExplorerListError } from '../shared/types';
import { observePtyData, clearActivity } from './claude-observer';
import { createPtyDataBatcher } from './pty-data-batcher';
import { createPtyFlowControl, type PtyFlowControl } from './pty-flow-control';
import { clearAgentState, noteHumanInput, listAgentStates } from './agent-state';
import { PtyManager } from './pty-manager';
import { PtyLedger, reapOrphans } from './pty-ledger';
import { SshDetector } from './ssh-detect';
import { agentIdentity } from './agent-identity';
import { setDetection, forgetDetection, activeManifests } from './detection-store';
import {
  readClipboardSource,
  materializeClipboard,
  regularFilePaths,
  resolveInsertion,
  SurfaceInsertionQueue,
  uploadEnabled,
  type PasteSource,
} from './remote-insert';
import { getAppDataDir } from '../shared/instance';
import { NotificationManager } from './notification-manager';
import { detectShells } from './shell-detector';
import { listSystemFonts } from './font-detector';
import { isContextMenuInstalled, installContextMenu, uninstallContextMenu } from './shell-context-menu';
import { getDefaultTheme, getThemeByName, loadBundledThemes } from './theme-loader';
import { parseWindowsTerminalConfig, parseGhosttyConfig, loadProjectProfiles, importWindowsTerminalProfiles } from './config-loader';
import { loadUserConfig, getConfigPath, resetConfigWarnings } from './user-config';
import { loadUserLocales } from './user-locales';
import { WindowManager, getAppIcon, supportsBackdropMaterial, supportsTransparency, toWindowMaterial } from './window-manager';
import { refreshShellIconCache, takeIconChangeNotice } from './icon-cache';
import { CDPBridge } from './cdp-bridge';
import { CDPProxy } from './cdp-proxy';
import { keepRenderingLeases } from './browser-keep-rendering';
import { AgentManager } from './agent-manager';
import { saveNamedSession, loadNamedSession, listNamedSessions, deleteNamedSession, loadSession } from './session-persistence';
import { listDir, resolveInRoot, isExecutablePath } from './explorer-fs';
import { readCodeFile, writeCodeFile } from './code-file';
import { warmWorkspace, windowShowsWorkspace } from './exec-warm';
import { forgetClosedWorkspace, listSshTargets, sshTargetForSurface, type SshTarget } from './ssh-targets';
import { runWithSshGit } from './ssh-git';
import { branchStatusFromRepo, pushWorkspaceGit } from './ssh-branch';
import { diffTargetFor, remoteChangedFiles, remoteFileDiff } from './ssh-diff';
import { runForPoll, splitPollFlag } from './exec-gate';
import {
  defaultRemoteMarkdownDeps,
  isRemoteIdentity,
  readRemoteMarkdown,
  saveRemoteMarkdown,
} from './ssh-markdown';
import { remoteListDir, remoteReadRange, remoteRelSegments, remoteStatFile } from './ssh-explorer';
import { remoteFilePath } from './ssh-command';
import {
  cancelTransfer,
  cancelTransfersOf,
  localBackend,
  resolveTransferConflict,
  sshBackend,
  startOutboundJob,
  startTransfer,
} from './explorer-transfer';
import { DragCache, startLocalDrag } from './explorer-drag-out';
import { downloadToFolder } from './explorer-download';
import type { TransferBackend } from './explorer-transfer-backend';
import {
  ownedRemoteTarget,
  readRemoteFile,
  saveGrantedRemoteFile,
  senderLocationFor,
  serveRemoteFirst,
  sshRunners,
} from './ssh-access';
import { resolveTerminalFileLink } from './terminal-file-link';
import { getExplorerRoot, forgetExplorerRoot, reportExplorerCwd } from './explorer-roots';
import { parseOsc7Cwd } from '../shared/osc7';
import * as os from 'os';
import { sessionWindows, toRestorePayload, restoreAnswerFor } from './session-windows';
import { loadSettings, saveSetting } from './settings-store';
import { TerminalHistoryStore, TERMINAL_HISTORY_SETTINGS_KEY } from './terminal-history';
import { TerminalHistoryIntegration } from './terminal-history-integration';
import { TerminalHistoryHandoff } from './terminal-history-handoff';
import { notificationEffects } from './notification-effects';
import { stampAgentSessionIds } from './agent-session-persistence';
import { readIntegrationState, updateConsent } from './agent-integration';
import { handleAgentStateV2 } from './agent-state-rpc';
import { remoteTaps } from './remote-console/taps';
import { logDiagnostic } from './crash-diagnostics';
import { getRemoteConsole } from './remote-console';
import type { RemoteConsoleRuntime } from './remote-console/contract';
import type { RemoteModesResult, RemoteSnapshotResult } from '../shared/remote-console-config';
import { getChangedFiles, getFileDiff, getChangedFilesWithBaseline } from './diff-provider';
import { createWorktree, removeWorktree, probeRepo, inspectWorktree } from './git-worktree';
import { handleGitView, isSafeRev, noteWslWrite } from './git-view';
import type { GitRepoInfo, GitViewRequest } from '../shared/git-view';
import {
  readMarkdownFile,
  isAllowedMarkdownPath,
  statMarkdownFile,
  writeMarkdownFile,
  MD_DIALOG_EXTENSIONS,
} from './markdown-file';
import { grantFilePath, isFilePathGranted } from './file-grants';
import { readMarkdownImage } from './markdown-image';
import { getAwakeManager, isKeepAwakeMode } from './awake-manager';
import { getAppLock } from './app-lock';
import { agentBrowserPath, unwrapAgentData, observedBrowserReplacement, type RunResult } from './agent-browser-cli';
// The process-wide singletons. Constructing a second SessionRegistry or
// DashboardDaemon here would hand the same stream port to two surfaces and let
// either daemon stop the dashboard out from under the other — see the header of
// agent-browser-runtime.ts.
import {
  acquireDashboardFor,
  agentBrowserTeardownDeps,
  closeSessionFor,
  dashboardDaemon,
  ensureBindableSession,
  ensureStartedSession,
  initializeAgentBrowserControl,
  prepareAgentBrowserLaunch,
  runManagedAgentBrowser,
  withAgentSessionTeardown,
  SESSION_CLOSE_TIMEOUT_MS,
  releaseDashboardFor,
  sessionRegistry,
} from './agent-browser-runtime';
import { SURFACE_ID_RE, type AgentSession } from './agent-browser-session';
import { createAgentBrowserViewer } from './agent-browser-viewer';
import { resolveSurfaceEnv } from './surface-env';
import { readGuestHistory } from './browser-history-restore';
import { recordTopology } from './topology-mirror';

// Claimed at module load, before anything can spawn a PTY, so the candidate
// list is strictly what a PREVIOUS instance left behind (issue #139). The
// killing half is async and driven from index.ts once the app is up.
const ptyLedger = new PtyLedger(path.join(getAppDataDir(), 'pty-ledger.json'));
const orphanCandidates = ptyLedger.takeOver();

const ptyManager = new PtyManager(ptyLedger);
const notificationManager = new NotificationManager();
const cdpBridge = new CDPBridge();
const agentManager = new AgentManager(ptyManager);
const insertionQueue = new SurfaceInsertionQueue();
const surfaceOwners = new Map<SurfaceId, number>();
const observedWebContents = new Set<number>();

let historyWindowManager: WindowManager | undefined;

// One process-wide store; the desktop manager becomes available at IPC setup.
export const terminalHistory = new TerminalHistoryIntegration({
  handoff: new TerminalHistoryHandoff(),
  store: new TerminalHistoryStore({ settings: { load: loadSettings, save: saveSetting } }),
  ownerWindow: (owner) => {
    if (!historyWindowManager) return null;
    const wc = webContents.fromId(owner);
    if (!wc || wc.isDestroyed()) return null;
    const id = historyWindowManager.idForWebContents(wc);
    const win = id ? historyWindowManager.getWindow(id) : null;
    return win && !win.isDestroyed() && win.webContents === wc ? id : null;
  },
  broadcast: (state) => {
    for (const { id } of historyWindowManager?.getAllWindows() ?? []) {
      const win = historyWindowManager!.getWindow(id);
      if (win && !win.isDestroyed()) win.webContents.send(IPC_CHANNELS.TERMINAL_HISTORY_STATE, state);
    }
  },
});

const CUSTOM_NOTIFICATION_SOUND_EXTENSIONS = ['aac', 'flac', 'm4a', 'mp3', 'oga', 'ogg', 'opus', 'wav', 'webm'] as const;
const MAX_CUSTOM_NOTIFICATION_SOUND_BYTES = 10 * 1024 * 1024;
const CUSTOM_NOTIFICATION_SOUND_MIME_TYPES: Record<typeof CUSTOM_NOTIFICATION_SOUND_EXTENSIONS[number], string> = {
  aac: 'audio/aac',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  mp3: 'audio/mpeg',
  oga: 'audio/ogg',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  webm: 'audio/webm',
};

function isCustomNotificationSoundExtension(extension: unknown): extension is typeof CUSTOM_NOTIFICATION_SOUND_EXTENSIONS[number] {
  return typeof extension === 'string' && (CUSTOM_NOTIFICATION_SOUND_EXTENSIONS as readonly string[]).includes(extension);
}

function customNotificationSoundPath(extension: string): string {
  return path.join(getAppDataDir(), 'notification-sounds', `custom.${extension}`);
}

async function customNotificationSoundDataUrl(soundPath: string, extension: typeof CUSTOM_NOTIFICATION_SOUND_EXTENSIONS[number]): Promise<string | null> {
  const content = await fsp.readFile(soundPath);
  if (content.byteLength > MAX_CUSTOM_NOTIFICATION_SOUND_BYTES) return null;
  return `data:${CUSTOM_NOTIFICATION_SOUND_MIME_TYPES[extension]};base64,${content.toString('base64')}`;
}

/**
 * surfaceId → the webContents its PTY_DATA goes to, kept HERE and not only in
 * the Remote Console runtime (#254).
 *
 * The taps are no-ops until the console starts listening, and a forwarder binds
 * exactly once — when its PTY is created. So every pane that existed before the
 * user switched the console on (or before an async start() finished, or across
 * a reconfigure, whose stop resets the taps) announced its binding to a no-op
 * and was never announced again: the runtime had no webContents to ask for a
 * snapshot, and every one of those panes answered `no-terminal` on the phone.
 * main is the only side that knows the binding for the whole process lifetime,
 * so it keeps it and `replayRemoteBindings()` hands it over whenever the
 * console comes up. A Map set per PTY create is the whole cost with it off.
 */
/**
 * surfaceId → its flow control and the window whose acks it trusts (#484).
 * One per forwarder, made with it and disposed at PTY exit. See
 * `pty-flow-control.ts` for why a PTY can never be left paused.
 */
const flowControls = new Map<string, { wc: Electron.WebContents; fc: PtyFlowControl }>();

function startFlowControl(id: string, wc: Electron.WebContents): PtyFlowControl {
  flowControls.get(id)?.fc.dispose();
  const fc = createPtyFlowControl({
    pause: () => ptyManager.pause(id as SurfaceId),
    resume: () => ptyManager.resume(id as SurfaceId),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) => clearTimeout(handle as NodeJS.Timeout),
  });
  flowControls.set(id, { wc, fc });
  return fc;
}

function stopFlowControl(id: string, fc: PtyFlowControl): void {
  fc.dispose();
  // Only our own entry: a later forwarder for the same id owns the slot now.
  if (flowControls.get(id)?.fc === fc) flowControls.delete(id);
}

const remoteBindings = new Map<string, Electron.WebContents>();

function bindRemoteSurface(id: string, wc: Electron.WebContents): void {
  remoteBindings.set(id, wc);
  remoteTaps.bindSurface(id, wc);
}

function unbindRemoteSurface(id: string): void {
  remoteBindings.delete(id);
  remoteTaps.unbindSurface(id);
}

/**
 * Re-announce every live binding to the (possibly just installed) taps.
 * Idempotent — `bindSurface` is last-wins — so calling it more often than
 * needed costs a loop and nothing else. A dead PTY or a destroyed window is
 * dropped rather than replayed: it could only ever answer `no-terminal`.
 */
export function replayRemoteBindings(): void {
  for (const [id, wc] of remoteBindings) {
    if (wc.isDestroyed() || !ptyManager.has(id as SurfaceId)) {
      remoteBindings.delete(id);
      continue;
    }
    remoteTaps.bindSurface(id, wc);
  }
}

function ownSurface(surfaceId: SurfaceId, webContents: Electron.WebContents): void {
  surfaceOwners.set(surfaceId, webContents.id);
  terminalHistory.associate(webContents.id, surfaceId);
  if (observedWebContents.has(webContents.id)) return;
  observedWebContents.add(webContents.id);
  webContents.once('destroyed', () => {
    observedWebContents.delete(webContents.id);
    terminalHistory.revokeOwner(webContents.id);
    for (const [ownedSurfaceId, ownerId] of surfaceOwners) {
      if (ownerId !== webContents.id) continue;
      surfaceOwners.delete(ownedSurfaceId);
      insertionQueue.cancel(ownedSurfaceId);
    }
  });
}

/**
 * Close this surface's agent-browser session, if it has one. Fire-and-forget.
 *
 * Every caller is a teardown path — a PTY exiting, a pane closing, a renderer
 * being destroyed — so this must never throw into one and must never make one
 * wait. `closeSessionFor` drops the registry entry before it spawns anything,
 * so calling this twice for one surface closes once.
 *
 * A session is a real Chrome. Sessions are ephemeral by design (see
 * agent-browser-session.ts), which is exactly what makes NOT closing one here a
 * leak rather than a cache: nothing will ever legitimately reattach to it, and
 * on Windows it does not die with wmux either (issue #139).
 */
export function closeAgentBrowserSession(surfaceId: SurfaceId): void {
  agentViewer.forget(surfaceId);
  void releaseDashboardFor(surfaceId).catch(() => {});
  closeSessionFor(surfaceId, agentBrowserTeardownDeps).catch(() => {
    /* teardown is best-effort by construction; see closeSessionByName */
  });
}

function forgetSurface(surfaceId: SurfaceId): void {
  surfaceOwners.delete(surfaceId);
  insertionQueue.cancel(surfaceId);
  sshDetector.forget(surfaceId);
  forgetExplorerRoot(surfaceId);
  agentIdentity.forget(surfaceId);
  forgetDetection(surfaceId);
  // Same teardown moment, same reasoning as clearing the ssh/agent state above:
  // whatever this surface owned outside the renderer is now unreachable.
  closeAgentBrowserSession(surfaceId);
}

/**
 * Surfaces with a live agent session, and which renderer they belong to.
 *
 * Browser surfaces never reach `ownSurface` — that is the PTY create path — so
 * without this a window closed while a pane sat in agent mode leaks its Chrome:
 * the renderer is killed outright, and `BrowserPane`'s unmount effect (the
 * renderer-side `disable`) does not get to run. `webContents 'destroyed'` is
 * the only teardown signal main receives for that case.
 */
const agentViewer = createAgentBrowserViewer({
  readClipboard: () => clipboard.readText(),
  writeClipboard: (text) => clipboard.writeText(text),
});
const agentBrowserOwners = new Map<SurfaceId, number>();
const observedAgentWebContents = new Set<number>();

function ownAgentBrowserSurface(surfaceId: SurfaceId, webContents: Electron.WebContents): void {
  agentBrowserOwners.set(surfaceId, webContents.id);
  if (observedAgentWebContents.has(webContents.id)) return;
  observedAgentWebContents.add(webContents.id);
  webContents.once('destroyed', () => {
    observedAgentWebContents.delete(webContents.id);
    for (const [ownedSurfaceId, ownerId] of agentBrowserOwners) {
      if (ownerId !== webContents.id) continue;
      agentBrowserOwners.delete(ownedSurfaceId);
      closeAgentBrowserSession(ownedSurfaceId);
    }
  });
}

function terminalIds(node: SplitNode): SurfaceId[] {
  if (node.type === 'leaf') return node.surfaces.filter((s) => s.type === 'terminal').map((s) => s.id);
  return [...terminalIds(node.children[0]), ...terminalIds(node.children[1])];
}

/**
 * The PTY that just exited (`pid`) is no longer the one behind this surface: it
 * was put to sleep and woken before the exit arrived (#504). Its exit must not
 * clear the state, or announce the end, of the shell that replaced it.
 */
function surfaceTakenOver(id: SurfaceId, pid: number | undefined): boolean {
  const current = ptyManager.getPid(id);
  return current !== undefined && current !== pid;
}

function ownsLiveSurface(surfaceId: unknown, webContents: Electron.WebContents): surfaceId is SurfaceId {
  return typeof surfaceId === 'string'
    && ptyManager.has(surfaceId as SurfaceId)
    && surfaceOwners.get(surfaceId as SurfaceId) === webContents.id;
}

/**
 * Tracks which panes are sitting inside an ssh session, so a pasted image or a
 * dropped file can be scp'd to the host the pane is actually on instead of
 * having a local Windows path typed into a remote shell that cannot open it.
 *
 * Module-scoped alongside ptyManager because the surface -> pid mapping it
 * needs lives there. Exported the same way ptyManager and agentManager are,
 * so index.ts can feed it the shell-integration reports directly.
 */
export const sshDetector = new SshDetector(
  {
    getPid: (surfaceId) => ptyManager.getPid(surfaceId as SurfaceId),
    liveSurfaceIds: () => ptyManager.liveSurfaceIds(),
  },
  undefined,
  // The sweep's other half. One ~550ms PowerShell spawn now answers both "is
  // this pane in ssh?" and "what agent is this pane running?" — the process
  // table already carried every row's name and was throwing all but ssh.exe away.
  (found, liveSurfaceIds) => agentIdentity.applyProbe(found, liveSurfaceIds),
);

/**
 * Which agent, if any, each surface is running.
 *
 * Fed from the same two report paths as sshDetector, and for the same reason:
 * Windows has no tty foreground process group, so the authoritative answer has
 * to come from what wmux launched or what the shell hook says was submitted.
 *
 * Re-exported rather than constructed here — see the note on the singleton in
 * agent-identity.ts for why it cannot live in this module.
 */
export { agentIdentity };



/**
 * Tree-kill the PTY subtrees a previously crashed wmux left running (issue
 * #139). Best-effort and unawaited by design — see reapOrphans().
 */
export function reapOrphanedPtys(): void {
  reapOrphans(orphanCandidates).then(
    () => { /* reaped, or nothing to reap */ },
    (err) => { console.warn('[wmux] orphan reap failed:', err?.message); },
  );
}

// ─── agent-browser engine control ──────────────────────────────────────────
//
// Flipping one browser surface between the `web` <webview> and the `agent`
// engine. The renderer owns the decision (it is a per-surface toggle in the
// pane) but owns none of the machinery: the binary, the session registry and
// the dashboard refcount all live here.
//
// Everything below the argv builders is dependency-INJECTED rather than reading
// the module singletons directly, for the same reason `agent-browser-verbs.ts`
// is pure: the sequencing (acquire, ensure, open, bind stream / read-back,
// close, release) is the part most likely to be wrong, and it must be testable
// with no Chrome, no dashboard and no ports.

export function agentBrowserCloseArgv(sessionName: string): string[] {
  return ['--session', sessionName, 'close'];
}

/**
 * Schemes the read-back url may carry into the webview.
 *
 * This value comes from whatever page the agent navigated to, and its only
 * consumer sets it as a `<webview>` src — so `javascript:` (and `data:`) would
 * be script execution inside the pane chrome, sourced from a page nobody
 * audited. Anything unrecognised is dropped and the pane falls back to its own
 * default, which is a worse handoff but never an exploit.
 */
const READBACK_SCHEMES = /^(https?|file|about):/i;

/**
 * The url from a `get url` invocation, or undefined.
 *
 * Reads through `unwrapAgentData` rather than off `res.data` directly. The argv
 * wmux sends carries no `--json`, so what arrives today is the bare line
 * `https://example.com/` and stdout is the whole answer — but with `--json` the
 * url sits at `data.url` INSIDE a `{success, data, error}` envelope, where a
 * direct `res.data.url` finds nothing and the stdout fallback then hands the
 * scheme test an entire JSON blob. Unwrapping first makes both forms work, so
 * adding `--json` later cannot silently break the web handoff.
 */
export function readBackUrl(res: RunResult): string | undefined {
  if (!res.ok) return undefined;
  const payload = unwrapAgentData(res) as { url?: unknown } | null;
  const raw = (typeof payload?.url === 'string' ? payload.url : res.stdout).trim();
  return raw && READBACK_SCHEMES.test(raw) ? raw : undefined;
}

export interface AgentBrowserEnableResult {
  installed: boolean;
  dashboardUrl?: string;
  sessionName?: string;
}

export interface AgentBrowserDisableResult {
  url?: string;
}

/**
 * Everything enable/disable touch that is not pure.
 *
 * `acquireDashboard`/`releaseDashboard` take a surfaceId because the daemon is
 * refcounted per LIVE AGENT-MODE SURFACE, and the renderer may legitimately
 * call enable twice for one pane (a re-enable, a remount) or disable a pane
 * that was never enabled. Making the pair surface-scoped is what keeps the
 * refcount balanced regardless.
 */
export interface AgentBrowserDeps {
  binary: () => string | null;
  run: (binary: string, argv: string[], env?: NodeJS.ProcessEnv) => Promise<RunResult>;
  acquireDashboard: (surfaceId: SurfaceId) => Promise<void>;
  releaseDashboard: (surfaceId: SurfaceId) => Promise<void>;
  /**
   * Awaited, because the real one is async: it probes the stream port before
   * committing to it (`SessionRegistry.ensureBindable`). A synchronous stub is
   * still a valid implementation, which is what keeps the tests port-free.
   */
  ensureSession: (surfaceId: SurfaceId) => AgentSession | Promise<AgentSession>;
  getSession: (surfaceId: SurfaceId) => AgentSession | undefined;
  releaseSession: (surfaceId: SurfaceId) => AgentSession | undefined;
  initializeControl?: (session: AgentSession, binary: string) => Promise<void>;
  prepareLaunch?: (binary: string, sessionName: string) => Promise<void>;
}

export async function enableAgentBrowser(
  surfaceId: SurfaceId,
  currentUrl: string | undefined,
  deps: AgentBrowserDeps,
): Promise<AgentBrowserEnableResult> {
  const binary = deps.binary();
  // Not an error: the renderer answers a missing binary with the setup card,
  // and throwing here would turn an offer to install into a broken pane.
  if (!binary) return { installed: false };

  void deps.acquireDashboard(surfaceId).catch((err: Error) => {
    console.warn('[wmux] agent-browser dashboard did not start:', err?.message);
  });
  const session = await ensureStartedSession(surfaceId, currentUrl, deps);
  return { installed: true, dashboardUrl: session.dashboardUrl, sessionName: session.sessionName };
}

export async function disableAgentBrowser(
  surfaceId: SurfaceId,
  deps: AgentBrowserDeps,
  forRestart = false,
  skipReadback = false,
): Promise<AgentBrowserDisableResult> {
  return withAgentSessionTeardown(surfaceId, async (startup) => {
    if (forRestart && startup?.closeError) throw new Error(startup.closeError);
    // Explicit fresh-start retries must not lose the close target on failure.
    const session = forRestart ? deps.getSession(surfaceId) : deps.releaseSession(surfaceId);
    if (!session) {
      if (startup) await deps.releaseDashboard(surfaceId);
      return {};
    }

    const binary = deps.binary();
    if (forRestart) {
      if (!binary) throw new Error('agent-browser is not installed; the existing session could not be closed.');
      if (!startup?.closed) {
        const result = await deps.run(binary, agentBrowserCloseArgv(session.sessionName));
        if (!result.ok) throw new Error(result.stderr.trim() || 'Could not close the existing browser session. Retry Start new session.');
      }
      deps.releaseSession(surfaceId);
      await deps.releaseDashboard(surfaceId);
      return {};
    }
    let url: string | undefined;
    // A cancelled startup already closed Chrome. Reading its URL now can
    // launch another browser; the renderer's known URL is the safe fallback.
    if (binary && !startup?.closed) {
      let replaced = false;
      if (!startup && !skipReadback) {
        try {
          const result = await deps.run(binary, ['--session', session.sessionName, '--json', 'get', 'url']);
          replaced = observedBrowserReplacement(result);
          url = readBackUrl(result);
        } catch { /* Readback must not prevent the close. */ }
      }
      // A read may itself relaunch Chrome. Never chain a close of that replacement.
      if (!replaced) {
        try {
          await deps.run(binary, agentBrowserCloseArgv(session.sessionName));
        } catch { /* Teardown remains best-effort. */ }
      }
    }

    await deps.releaseDashboard(surfaceId);
    return url ? { url } : {};
  });
}

/**
 * The real machine behind `AgentBrowserDeps`. Every production call uses this.
 *
 * The per-surface dashboard reference is NOT tracked here. It used to be, in a
 * Set local to this module — but `v2-browser.ts` independently kept its own for
 * the same surfaces, and a pane enabled from the UI and then driven by
 * `wmux browser open` took two references and gave back one, so the dashboard
 * outlived every agent pane. `acquireDashboardFor`/`releaseDashboardFor` own
 * that bookkeeping for the whole process; both call paths go through them.
 */
const agentBrowserDeps: AgentBrowserDeps = {
  binary: () => agentBrowserPath(),
  run: (binary, argv, env) => runManagedAgentBrowser(binary, argv, argv.at(-1) === 'close' ? SESSION_CLOSE_TIMEOUT_MS : undefined, env),
  initializeControl: initializeAgentBrowserControl,
  prepareLaunch: (binary, sessionName) => prepareAgentBrowserLaunch(binary, sessionName),
  acquireDashboard: (surfaceId) => acquireDashboardFor(surfaceId),
  releaseDashboard: (surfaceId) => releaseDashboardFor(surfaceId),
  // UI enable joins the same bindable startup as CLI-first routing.
  ensureSession: (surfaceId) => ensureBindableSession(surfaceId),
  getSession: (surfaceId) => sessionRegistry.get(surfaceId),
  releaseSession: (surfaceId) => sessionRegistry.release(surfaceId),
};

export function isAgentDesktopSender(
  event: Pick<Electron.IpcMainInvokeEvent, 'sender' | 'senderFrame'>,
  manager: WindowManager,
): boolean {
  const id = manager.idForWebContents(event.sender);
  const win = id ? manager.getWindow(id) : null;
  return !!win && !win.isDestroyed() && win.webContents === event.sender
    && event.senderFrame === event.sender.mainFrame && !event.sender.isDestroyed();
}

/** The renderer owns the split tree; an affirmative engine lookup also proves surface ownership. */
export async function authorizeAgentBrowserSurface(
  event: Pick<Electron.IpcMainInvokeEvent, 'sender' | 'senderFrame'>,
  manager: WindowManager,
  id: unknown,
): Promise<void> {
  if (!isAgentDesktopSender(event, manager) || typeof id !== 'string' || !SURFACE_ID_RE.test(id)) {
    throw new Error('Unauthorized browser owner');
  }
  const engine = await event.sender.executeJavaScript(`window.__wmux_getBrowserEngine?.(${JSON.stringify(id)}) ?? 'web'`);
  if (engine !== 'agent' || !isAgentDesktopSender(event, manager)) throw new Error('Unauthorized browser owner');
}

export function registerIpcHandlers(windowManager: WindowManager, cdpProxyInstance?: CDPProxy): void {
  registerDictationIpc({
    desktop: (wc) => {
      const id=windowManager.idForWebContents(wc);
      return !!id && windowManager.getWindow(id)?.webContents===wc;
    },
    owns: ownsLiveSurface,
    pid: (id) => ptyManager.getPid(id),
  });
  historyWindowManager = windowManager;
  terminalHistory.registerIpc(ipcMain);
  // Ctrl+wheel captured by the desktop before terminal scrolling consumes it.
  ipcMain.on(IPC_CHANNELS.WINDOW_ZOOM, (event, deltaY: unknown) => {
    if (typeof deltaY !== 'number' || !Number.isFinite(deltaY)) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed() || win.webContents !== event.sender) return;
    const zoom = nextZoomFactor(event.sender.getZoomFactor(), deltaY);
    event.sender.setZoomFactor(zoom);
    syncTitleBarOverlay(win, zoom);
  });
  // Ctrl+0 (#493): a window left zoomed out had no way back, since Ctrl+wheel
  // and Ctrl+0 zoom the pane. The renderer sends this with the pane reset.
  ipcMain.on(IPC_CHANNELS.WINDOW_ZOOM_RESET, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed() || win.webContents !== event.sender) return;
    if (event.sender.getZoomFactor() === 1) return;
    event.sender.setZoomFactor(1);
    syncTitleBarOverlay(win, 1);
  });

  // Toggle DevTools for the renderer window
  ipcMain.on('toggle-devtools', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    // DevTools on the lock screen would be a way to delete it (#473).
    if (win && !getAppLock().isLocked()) {
      if (win.webContents.isDevToolsOpened()) {
        win.webContents.closeDevTools();
      } else {
        win.webContents.openDevTools({ mode: 'detach' });
      }
    }
  });

  ipcMain.handle(IPC_CHANNELS.PTY_CREATE, async (_event, options) => {
    const desktopId = windowManager.idForWebContents(_event.sender);
    const desktop = desktopId ? windowManager.getWindow(desktopId) : null;
    if (!desktop || desktop.isDestroyed() || desktop.webContents !== _event.sender) throw new Error('Unauthorized terminal owner');
    try {
      const resolvedOptions = {
        ...options,
        cwd: options.cwd || process.env.USERPROFILE || 'C:\\',
        // A renderer's env is a surface's (#284): valid keys only, never a
        // WMUX_* identity key, `${env:NAME}` resolved here and only here.
        env: resolveSurfaceEnv(options?.env, process.env),
      };
      const created = ptyManager.create(resolvedOptions);
      const id = created.id;
      const existingOwner = surfaceOwners.get(id);
      // StrictMode may repeat create from the same renderer, and a replacement
      // window may reclaim a surface after the old webContents was destroyed.
      // A different live renderer must not steal an existing surface merely by
      // invoking idempotent PTY_CREATE with its id.
      const acceptedOwner = !created.reused
        || existingOwner === undefined
        || existingOwner === _event.sender.id;
      if (acceptedOwner) {
        ownSurface(id, _event.sender);
        // `wmux ssh user@host` puts the whole ssh command line in the REQUESTED
        // shell spec, which is the one detection source that is authoritative
        // rather than inferred.
        //
        // Deliberately `resolvedOptions.shell` and not `created.shell`: create()
        // returns the resolved executable with the arguments split off into
        // `shellExtraArgs`, so `created.shell` is a bare `…\ssh.exe` with no
        // destination left in it — which parses to nothing at all.
        // Keep this mutation behind the ownership decision: a different window
        // can call idempotent PTY_CREATE with a known id, but must not rewrite
        // where the legitimate owner's next file upload will go.
        sshDetector.setSurfaceShell(id, resolvedOptions.shell, created.shell, resolvedOptions.cwd);
        // Same spec, same reason: `wmux agent spawn --cmd claude` and
        // `--shell "claude --resume"` put the agent's own command line here, so
        // this pane IS that agent for as long as it lives. Pure string work —
        // nothing added to the synchronous create path's budget (issue #176).
        agentIdentity.setSurfaceShell(id, resolvedOptions.shell);
      }
      // Reused PTY (idempotent create — e.g. StrictMode's double create() race):
      // the original create already wired data/exit forwarding. Re-wiring here
      // would forward every chunk twice and double everything in the renderer.
      if (created.reused) {
        return created;
      }
      const window = BrowserWindow.fromWebContents(_event.sender);
      // Batch the per-chunk stream before it crosses IPC: one send per ~4ms
      // window per pane instead of one per ConPTY chunk, which is what kept
      // keystroke echo waiting behind other panes' output under load. The
      // observer reads the same batched bytes — identical lines in identical
      // order — so its ANSI-strip/regex pass drops to the same cadence.
      const flow = window ? startFlowControl(id, window.webContents) : null;
      const batcher = createPtyDataBatcher((data) => {
        if (window && !window.isDestroyed()) {
          window.webContents.send(IPC_CHANNELS.PTY_DATA, id, data);
          flow?.sent(data.length);
        }
        // Remote Console (#254): the same batch, right behind the renderer's
        // copy, so a phone mirror sees exactly the bytes the pane does and in
        // the same order. A no-op call while the console is off.
        remoteTaps.deliver(id, data);
        // Feed Claude Code observer for sidebar activity display
        try { observePtyData(id, data); } catch {}
      });
      // The webContents this surface's PTY_DATA goes to — where the console
      // must ask for a snapshot, or the snapshot and the stream disagree about
      // which bytes came first (#254). Last-wins across forwarders.
      if (window) bindRemoteSurface(id, window.webContents);
      const unsubData = ptyManager.onData(id, (data) => batcher.push(data));
      const pid = ptyManager.getPid(id);
      const unsubExit = ptyManager.onExit(id, (code) => {
        if (surfaceTakenOver(id, pid)) {
          batcher.dispose();
          if (flow) stopFlowControl(id, flow);
          unsubData();
          unsubExit();
          return;
        }
        // Trailing output must land before the exit notification, or the
        // renderer paints the exit over bytes still sitting in the window.
        batcher.flush();
        batcher.dispose();
        if (flow) stopFlowControl(id, flow);
        // After the flush, for the same reason: a phone must see the last
        // bytes before it sees the exit.
        remoteTaps.exit(id, code);
        unbindRemoteSurface(id);
        if (window && !window.isDestroyed()) {
          window.webContents.send(IPC_CHANNELS.PTY_EXIT, id, code);
        }
        // The process that owned this surface is gone, so any state it declared
        // is now a lie. Drop it rather than leave a `working`/`blocked` pane
        // pointing at a dead PID (issue #128); the observer's scraped activity
        // goes with it, since it describes the same dead process.
        clearAgentState(id);
        clearActivity(id);
        // Same reasoning for the remote session: the ssh that made this pane
        // remote has exited (dropped connection, or the user typed `exit`), so
        // a later paste must not still be offered an upload to that host.
        // PTY_KILL covers the pane being closed; this covers it dying on its own.
        forgetSurface(id);
        // Clean up listeners when PTY exits
        unsubData();
        unsubExit();
      });
      return created;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to create terminal: ${msg}`);
    }
  });

  ipcMain.on(IPC_CHANNELS.PTY_WRITE, (_event, id: SurfaceId, data: string) => {
    // This channel is the HUMAN's keyboard, and only that: it originates in the
    // terminal component. wmux's own relayed answers (pane.answer_agent) go
    // straight to ptyManager.write in main, so they cannot reach here — which is
    // what keeps answerAgent's "answering never clears blocked" rule intact
    // while still letting a human who typed the answer themselves clear it
    // (issue #151).
    noteHumanInput(id, data);
    // Typing at the desktop is "seen" for the Remote Console's Done marker (#254).
    remoteTaps.noteDesktopInput(id);
    ptyManager.write(id, data);
  });

  // xterm parsed this much of a surface's output (#484). Only the window the
  // output goes to may pay it down; anything else could unpause a PTY its
  // real consumer is still behind on.
  ipcMain.on(IPC_CHANNELS.PTY_ACK, (event, id: unknown, chars: unknown) => {
    if (typeof id !== 'string' || typeof chars !== 'number') return;
    const entry = flowControls.get(id);
    if (entry?.wc === event.sender) entry.fc.ack(chars);
  });

  // A window's layout, so main answers the pipe's list calls without waiting
  // on that window's thread (#484). Only a desktop window's own page counts.
  ipcMain.on(IPC_CHANNELS.TOPOLOGY_PUBLISH, (event, json: unknown) => {
    if (!isAgentDesktopSender(event, windowManager)) return;
    recordTopology(event.sender, json);
  });

  ipcMain.on(IPC_CHANNELS.PTY_RESIZE, (_event, id: SurfaceId, cols: number, rows: number) => {
    ptyManager.resize(id, cols, rows);
    // A reflowed desktop terminal invalidates a phone's snapshot (#254); the
    // console debounces and resnapshots. The phone itself never resizes a PTY.
    remoteTaps.noteResize(id);
  });

  // Clear terminal buffer (#434). Only the window that owns the pane may clear
  // its ConPTY; any other sender, or a pane with no live PTY, is ignored.
  ipcMain.on(IPC_CHANNELS.PTY_CLEAR, (event, id: unknown) => {
    if (!ownsLiveSurface(id, event.sender)) return;
    ptyManager.clear(id);
  });

  ipcMain.on(IPC_CHANNELS.PTY_KILL, (_event, id: SurfaceId) => {
    const closedHistory = terminalHistory.closeSurface(_event.sender.id, id);
    const owner = surfaceOwners.get(id);
    // An exited terminal's history grants no authority over another window's replacement child.
    if (owner !== undefined ? owner !== _event.sender.id : !closedHistory) return;
    ptyManager.kill(id);
    forgetSurface(id);
  });

  // Put a workspace to sleep (#504): its shells stop, its surfaces stay. Unlike
  // PTY_KILL this is not a close, so saved terminal output is kept. The ids are
  // read BEFORE the kill, while main still knows which conversation each pane
  // holds, and go back in the tree for the next spawn to resume.
  ipcMain.handle(IPC_CHANNELS.PTY_SLEEP, (event, tree: SplitNode) => {
    if (!isAgentDesktopSender(event, windowManager)) throw new Error('Unauthorized terminal owner');
    const stamped = stampAgentSessionIds(tree);
    for (const id of terminalIds(tree)) {
      if (!ownsLiveSurface(id, event.sender)) continue;
      ptyManager.kill(id);
      // Now rather than on the exit event, which a quick wake can overtake.
      clearAgentState(id);
      clearActivity(id);
      forgetSurface(id);
    }
    return stamped;
  });

  ipcMain.handle(IPC_CHANNELS.PTY_HAS, (_event, id: SurfaceId) => {
    return ptyManager.has(id);
  });

  registerRemoteConsoleHandlers();

  ipcMain.handle(IPC_CHANNELS.SYSTEM_GET_SHELLS, async () => {
    return detectShells();
  });

  // Installed font families for the Settings font picker (issue #89).
  ipcMain.handle(IPC_CHANNELS.SYSTEM_GET_FONTS, async () => {
    return listSystemFonts();
  });

  // http(s), plus mailto since the browser panel's "Open link in system
  // browser" (#439) offers it for an email link. Parsed, never prefix-matched;
  // nothing else may reach openExternal (see isSystemBrowserUrl).
  ipcMain.on(IPC_CHANNELS.SYSTEM_OPEN_EXTERNAL, (_event, url: unknown) => {
    if (typeof url === 'string' && isSystemBrowserUrl(url)) {
      shell.openExternal(url).catch(() => {});
    }
  });

  ipcMain.handle(IPC_CHANNELS.SYSTEM_GET_VERSION, () => app.getVersion());

  // App UI theme (issue #67): report the Windows light/dark setting so the
  // renderer can follow it when appearance mode is "system", and push updates
  // when the user flips it in Windows Settings while wmux is running.
  ipcMain.handle(IPC_CHANNELS.SYSTEM_GET_SHOULD_USE_DARK_COLORS, () => nativeTheme.shouldUseDarkColors);
  nativeTheme.on('updated', () => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.SYSTEM_NATIVE_THEME_UPDATED, nativeTheme.shouldUseDarkColors);
      }
    }
  });

  // Config / Theme handlers
  ipcMain.handle(IPC_CHANNELS.CONFIG_GET_THEME, async (_event, name?: string) => {
    // Passing a name resolves a specific bundled theme; no name returns the default.
    return name ? getThemeByName(name) : getDefaultTheme();
  });

  ipcMain.handle(IPC_CHANNELS.CONFIG_GET_THEME_LIST, async () => {
    const bundled = loadBundledThemes();
    const names = ['Monokai', ...Array.from(bundled.keys())];
    return Array.from(new Set(names)).sort((a, b) => a.localeCompare(b));
  });

  ipcMain.handle(IPC_CHANNELS.CONFIG_IMPORT_WT, async () => {
    return parseWindowsTerminalConfig();
  });

  ipcMain.handle(IPC_CHANNELS.CONFIG_IMPORT_GHOSTTY, async () => {
    return parseGhosttyConfig();
  });

  // Quick-launch profiles (issue #32): read project `.wmux.json` and import WT profiles.
  ipcMain.handle('config:getProjectProfiles', async (_event, cwd: string) => {
    return loadProjectProfiles(cwd);
  });
  ipcMain.handle('config:importWindowsTerminalProfiles', async () => {
    return importWindowsTerminalProfiles();
  });

  // User config (~/.wmux/config.toml) — read on startup, reloadable at runtime.
  ipcMain.handle(IPC_CHANNELS.CONFIG_GET_USER_CONFIG, async () => {
    return loadUserConfig();
  });

  ipcMain.handle(IPC_CHANNELS.CONFIG_RELOAD_USER_CONFIG, async () => {
    // See the config.reload pipe handler in index.ts: a reload re-reports the
    // file's remaining problems instead of staying quiet about pre-edit ones.
    resetConfigWarnings();
    // A reload covers everything under ~/.wmux, so edited community
    // translations (issue #147) apply without a restart too.
    const cfg = { ...loadUserConfig(), locales: loadUserLocales() };
    // Broadcast to every open window so all surfaces live-apply the new prefs.
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.CONFIG_USER_CONFIG_UPDATED, cfg);
      }
    }
    return cfg;
  });

  // Exposed so diagnostics (and the CLI) can report which path was read.
  ipcMain.handle('config:getUserConfigPath', async () => getConfigPath());

  ipcMain.handle(IPC_CHANNELS.NOTIFICATION_SOUND_PICK, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const result = await dialog.showOpenDialog(win as BrowserWindow, {
      title: 'Choose Notification Sound',
      properties: ['openFile'],
      filters: [{ name: 'Audio Files', extensions: [...CUSTOM_NOTIFICATION_SOUND_EXTENSIONS] }],
    });
    if (result.canceled || result.filePaths.length === 0) return { canceled: true };

    const source = result.filePaths[0];
    const extension = path.extname(source).slice(1).toLowerCase();
    if (!isCustomNotificationSoundExtension(extension)) return { error: 'unsupported_type' };

    try {
      const stat = await fsp.stat(source);
      if (!stat.isFile()) return { error: 'unreadable' };
      if (stat.size > MAX_CUSTOM_NOTIFICATION_SOUND_BYTES) return { error: 'too_large' };

      const destination = customNotificationSoundPath(extension);
      await fsp.mkdir(path.dirname(destination), { recursive: true });
      await fsp.copyFile(source, destination);
      // Only one custom sound is ever in use: drop a previous pick saved under
      // another extension rather than leave it in %APPDATA% for good.
      await Promise.all(CUSTOM_NOTIFICATION_SOUND_EXTENSIONS
        .filter((other) => other !== extension)
        .map((other) => fsp.rm(customNotificationSoundPath(other), { force: true }).catch(() => undefined)));
      const dataUrl = await customNotificationSoundDataUrl(destination, extension);
      if (!dataUrl) return { error: 'too_large' };
      return { dataUrl, extension, name: path.basename(source) };
    } catch {
      return { error: 'unreadable' };
    }
  });

  ipcMain.handle(IPC_CHANNELS.NOTIFICATION_SOUND_GET, async (_event, extension: unknown) => {
    if (!isCustomNotificationSoundExtension(extension)) return null;
    const soundPath = customNotificationSoundPath(extension);
    try {
      const stat = await fsp.stat(soundPath);
      if (!stat.isFile() || stat.size > MAX_CUSTOM_NOTIFICATION_SOUND_BYTES) return null;
      return await customNotificationSoundDataUrl(soundPath, extension);
    } catch {
      return null;
    }
  });

  ipcMain.on(IPC_CHANNELS.NOTIFICATION_FIRE, (_event, data: { surfaceId: string; text: string; title?: string }) => {
    const window = BrowserWindow.fromWebContents(_event.sender);
    // The Settings toggles for both, which this handler used to ignore (#335).
    const effects = notificationEffects(loadSettings()['wmux-notification-prefs']);
    if (effects.toast) {
      notificationManager.showToast(data.title || 'wmux', data.text, () => {
        if (window && !window.isDestroyed()) {
          // Hidden to the tray (#442): a click on its toast brings it back.
          if (window.isMinimized()) window.restore();
          if (!window.isVisible()) window.show();
          window.moveTop();
          window.focus();
          window.webContents.send('notification:focus-surface', data.surfaceId);
        }
      });
    }
    // Flash taskbar (a no-op while the window is focused)
    if (effects.taskbarFlash && window && !window.isDestroyed()) {
      notificationManager.flashTaskbar(window);
    }
    // Ask the renderer to play the notification sound. The main process can't
    // play audio (no Web Audio API), and only the renderer knows the user's
    // `notificationPrefs.sound` preference — it decides whether to actually
    // play. Sending here makes this the single chokepoint for every fired
    // notification (OSC 9/99/777 + App.tsx) regardless of call-site (issue #32).
    if (window && !window.isDestroyed()) {
      window.webContents.send('notification:play-sound');
    }
  });

  // Window management handlers
  ipcMain.handle(IPC_CHANNELS.WINDOW_CREATE, () => windowManager.createWindow());
  ipcMain.handle(IPC_CHANNELS.WINDOW_LIST, () => windowManager.listWindows());
  ipcMain.on(IPC_CHANNELS.WINDOW_CLOSE, (_e, id: WindowId) => windowManager.closeWindow(id));
  ipcMain.on(IPC_CHANNELS.WINDOW_FOCUS, (_e, id: WindowId) => windowManager.focusWindow(id));
  ipcMain.on(IPC_CHANNELS.WINDOW_MINIMIZE, (e) => BrowserWindow.fromWebContents(e.sender)?.minimize());
  ipcMain.on(IPC_CHANNELS.WINDOW_MAXIMIZE, (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (win?.isMaximized()) win.unmaximize(); else win?.maximize();
  });
  ipcMain.handle(IPC_CHANNELS.WINDOW_IS_MAXIMIZED, (e) =>
    BrowserWindow.fromWebContents(e.sender)?.isMaximized() ?? false
  );
  ipcMain.handle(IPC_CHANNELS.WINDOW_IS_FOCUSED, (e) =>
    BrowserWindow.fromWebContents(e.sender)?.isFocused() ?? true
  );
  // Window transparency (Win11 backdrop material). Applied to every window, not
  // just the sender: the pref is global, and a second window left opaque while
  // the first turned translucent reads as a bug.
  // `handle`, not `on`: entering or leaving plain-alpha mode cannot be applied
  // to a live window, and the renderer needs that answer to tell the user.
  ipcMain.handle(IPC_CHANNELS.WINDOW_SET_BACKDROP, (e, enabled: boolean, material?: string) => {
    const safe = toWindowMaterial(material);
    // The enum was validated; the CAPABILITY was not. A blur material on a host
    // that has none leaves a zero-alpha window with nothing drawn behind it —
    // a black window, which is precisely what supportsBackdropMaterial() exists
    // to prevent. Today's only caller pre-gates, but the guard belongs at the
    // boundary rather than in the callers that happen to exist right now.
    const available = safe === 'clear' ? supportsTransparency() : supportsBackdropMaterial();
    // e.sender, so the restart answer describes the window that asked.
    return windowManager.setBackdrop(enabled === true && available, safe, e.sender);
  });
  // Two separate capabilities: plain alpha needs only DWM, the blur materials
  // need Win11. Reporting one flag for both would hide transparency from every
  // Windows 10 user for the sake of a mode they were not asking for.
  // Frameless (clear) windows have no native caption buttons, so the renderer
  // draws its own and needs a way to close the window it is running in.
  ipcMain.on(IPC_CHANNELS.WINDOW_CLOSE_SELF, (e) => {
    BrowserWindow.fromWebContents(e.sender)?.close();
  });
  // Switching into or out of clear mode rebuilds the window, so the pref can
  // only land on a fresh process.
  ipcMain.handle(IPC_CHANNELS.WINDOW_IS_FRAMELESS, (e) =>
    windowManager.isFramelessFor(e.sender),
  );
  // The native caption buttons follow the UI theme. Trust boundary: only a
  // pair of #rrggbb strings reaches setTitleBarOverlay, which throws on bad input.
  ipcMain.on(IPC_CHANNELS.WINDOW_SET_TITLEBAR_COLORS, (e, raw: unknown) => {
    const colors = parseTitleBarColors(raw);
    const win = BrowserWindow.fromWebContents(e.sender);
    if (colors && win) applyTitleBarColors(win, colors);
  });
  ipcMain.on(IPC_CHANNELS.WINDOW_RELAUNCH, () => {
    app.relaunch();
    app.quit();
  });
  ipcMain.handle(IPC_CHANNELS.WINDOW_SUPPORTS_BACKDROP, () => ({
    transparency: supportsTransparency(),
    materials: supportsBackdropMaterial(),
  }));
  // Taskbar progress: renderer sends its OSC 9;4 aggregate for this window.
  ipcMain.on(IPC_CHANNELS.WINDOW_SET_PROGRESS, (e, value: number, mode?: string) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win || win.isDestroyed()) return;
    const validModes = ['none', 'normal', 'indeterminate', 'error', 'paused'];
    const safeMode = (validModes.includes(mode ?? '') ? mode : 'normal') as
      'none' | 'normal' | 'indeterminate' | 'error' | 'paused';
    win.setProgressBar(typeof value === 'number' ? value : -1, { mode: safeMode });
  });

  /**
   * Flash the taskbar button when an agent starts waiting on the user.
   *
   * Delegated to NotificationManager, which already owned both halves and
   * already refuses to flash a FOCUSED window — the point is to reach a user
   * looking elsewhere, and blinking the window they are in is noise they cannot
   * act on any faster for. Windows clears the flash itself on focus, so the off
   * path is mostly for a block that resolves while the user is still away.
   */
  ipcMain.on(IPC_CHANNELS.WINDOW_FLASH, (e, on: boolean) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win || win.isDestroyed()) return;
    if (on) notificationManager.flashTaskbar(win);
    else notificationManager.stopFlash(win);
  });

  ipcMain.on(
    IPC_CHANNELS.CDP_ATTACH,
    (event, webContentsId: number, surfaceId?: string | null, workspaceId?: string | null) => {
      // surfaceId/workspaceId let main route per-caller browser commands to the
      // right pane so concurrent agents don't collide (issue #62).
      if (!Number.isInteger(webContentsId) || webContentsId <= 0) return;
      const guest = webContents.fromId(webContentsId);
      if (!guest || guest.isDestroyed() || guest.getType() !== 'webview' || guest.hostWebContents !== event.sender) return;
      cdpBridge.attach(webContentsId, surfaceId, workspaceId);
      cdpProxyInstance?.setWebContentsId(webContentsId);
    },
  );
  ipcMain.on(IPC_CHANNELS.CDP_DETACH, (_event, webContentsId?: number) => {
    // Detach only this pane's own target — other open browsers keep their
    // independent connections (issues #27, #62).
    cdpBridge.detach(webContentsId);
    if (webContentsId === undefined || cdpProxyInstance?.currentWebContentsId === webContentsId) {
      cdpProxyInstance?.setWebContentsId(null);
    }
  });
  // A CDP client driving a hidden pane keeps it painting, as `wmux browser`
  // does (browser-keep-rendering.ts).
  cdpProxyInstance?.onBeforeCommand((wcId) => keepRenderingLeases.touch(wcId, cdpBridge.surfaceIdFor(wcId)));

  /**
   * Cheap enough to call on every entry into agent mode and from the setup
   * card's 2s install poll — `agentBrowserPath()` is memoised (#176) with a
   * short TTL on "not installed", so a pane-side install finishing mid-run is
   * noticed without a restart (and without a sweep per tick), and
   * `isAvailable` is a boolean field.
   */
  ipcMain.handle(IPC_CHANNELS.AGENT_BROWSER_STATUS, () => ({
    installed: agentBrowserPath() !== null,
    dashboardAvailable: dashboardDaemon.isAvailable,
  }));

  ipcMain.handle(
    IPC_CHANNELS.AGENT_BROWSER_ENABLE,
    async (event, surfaceId: string, currentUrl?: string) => {
      await authorizeAgentBrowserSurface(event, windowManager, surfaceId);
      if (!agentViewer.canEnable(surfaceId as SurfaceId)) {
        throw new Error('Browser session is paused. Retry Start new session before enabling it.');
      }
      ownAgentBrowserSurface(surfaceId as SurfaceId, event.sender);
      const result = await enableAgentBrowser(surfaceId as SurfaceId, currentUrl, agentBrowserDeps);
      try { await authorizeAgentBrowserSurface(event, windowManager, surfaceId); }
      catch (err) { closeAgentBrowserSession(surfaceId as SurfaceId); throw err; }
      return result;
    },
  );

  ipcMain.handle(IPC_CHANNELS.AGENT_BROWSER_DISABLE, async (event, surfaceId: string, forRestart?: boolean) => {
    if (!isAgentDesktopSender(event, windowManager) || agentBrowserOwners.get(surfaceId as SurfaceId) !== event.sender.id) {
      throw new Error('Unauthorized browser owner');
    }
    if (forRestart !== undefined && typeof forRestart !== 'boolean') throw new Error('Invalid restart request');
    if (forRestart) {
      const session = sessionRegistry.get(surfaceId as SurfaceId);
      await authorizeAgentBrowserSurface(event, windowManager, surfaceId);
      if (agentBrowserOwners.get(surfaceId as SurfaceId) !== event.sender.id || sessionRegistry.get(surfaceId as SurfaceId) !== session) {
        throw new Error('Browser session changed before restart. Retry Start new session.');
      }
    }
    // Loss evidence must survive forgetting the viewer: native URL reads can launch Chrome.
    const skipReadback = !agentViewer.canAct(surfaceId as SurfaceId);
    if (forRestart) {
      const completeRestart = agentViewer.pauseForRestart(surfaceId as SurfaceId);
      const result = await disableAgentBrowser(surfaceId as SurfaceId, agentBrowserDeps, true, skipReadback);
      completeRestart();
      return result;
    }
    agentViewer.forget(surfaceId as SurfaceId);
    agentBrowserOwners.delete(surfaceId as SurfaceId);
    return disableAgentBrowser(surfaceId as SurfaceId, agentBrowserDeps, false, skipReadback);
  });

  ipcMain.handle(IPC_CHANNELS.AGENT_VIEWER_ATTACH, async (event, id: string, token: string) => {
    if (!isAgentDesktopSender(event, windowManager) || typeof id !== 'string' || !SURFACE_ID_RE.test(id)) {
      throw new Error('Unauthorized browser owner');
    }
    await agentViewer.attachAuthorized(id as SurfaceId, event.sender.id, token, async () => {
      await authorizeAgentBrowserSurface(event, windowManager, id);
      ownAgentBrowserSurface(id as SurfaceId, event.sender);
    }, (message) => {
      if (!event.sender.isDestroyed()) event.sender.send(IPC_CHANNELS.AGENT_VIEWER_EVENT, message);
    });
  });
  ipcMain.handle(IPC_CHANNELS.AGENT_VIEWER_RECONNECT, async (event, id: SurfaceId, previousToken: string, token: string) => {
    if (!isAgentDesktopSender(event, windowManager) || agentBrowserOwners.get(id) !== event.sender.id) {
      throw new Error('Unauthorized browser owner');
    }
    if (typeof previousToken !== 'string') throw new Error('Invalid viewer recovery');
    await agentViewer.attachAuthorized(id, event.sender.id, token, async () => {
      await authorizeAgentBrowserSurface(event, windowManager, id);
      if (agentBrowserOwners.get(id) !== event.sender.id) throw new Error('Unauthorized browser owner');
    }, (message) => {
      if (!event.sender.isDestroyed()) event.sender.send(IPC_CHANNELS.AGENT_VIEWER_EVENT, message);
    }, previousToken);
  });
  const viewerSender = (event: Pick<Electron.IpcMainEvent, 'sender' | 'senderFrame'>, id: SurfaceId): boolean =>
    isAgentDesktopSender(event, windowManager) && agentBrowserOwners.get(id) === event.sender.id;
  ipcMain.on(IPC_CHANNELS.AGENT_VIEWER_DETACH, (event, id: SurfaceId, token: string) => {
    if (isAgentDesktopSender(event, windowManager)) agentViewer.detach(id, event.sender.id, token);
  });
  ipcMain.on(IPC_CHANNELS.AGENT_VIEWER_FAILURE, (event, id: SurfaceId, token: string, revision: number, failure: unknown) => {
    if (viewerSender(event, id)) agentViewer.reportFailure(id, event.sender.id, token, revision, failure);
  });
  ipcMain.on(IPC_CHANNELS.AGENT_VIEWER_ACK, (event, id: SurfaceId, token: string, frame: number, drawn: boolean) => {
    if (viewerSender(event, id)) agentViewer.ack(id, event.sender.id, token, frame, drawn);
  });
  ipcMain.on(IPC_CHANNELS.AGENT_VIEWER_INPUT, (event, id: SurfaceId, token: string, revision: number, input: unknown) => {
    if (viewerSender(event, id)) agentViewer.input(id, event.sender.id, token, revision, input);
  });
  ipcMain.handle(IPC_CHANNELS.AGENT_VIEWER_ACTION, (event, id: SurfaceId, token: string, revision: number, action: unknown) => {
    // Attach already verified the live surface. Keep actions in the same IPC
    // receive order as input, then recheck subscription/session at dispatch.
    if (!viewerSender(event, id)) throw new Error('Unauthorized browser owner');
    return agentViewer.action(id, event.sender.id, token, revision, action);
  });

  /**
   * A browser pane's back/forward stack (#315). The id comes from the renderer,
   * so it must name a webview guest that THIS window hosts — never another
   * window's pane, and never a window's own webContents.
   */
  ipcMain.handle(IPC_CHANNELS.BROWSER_GET_HISTORY, (event, webContentsId: unknown) => {
    const guest = hostedGuest(event.sender, webContentsId);
    return guest ? readGuestHistory(guest) : null;
  });

  // The browser panel's right-click menu (#439): main only pops it and
  // answers the choice. See browser-context-menu-popup.ts.
  ipcMain.handle(IPC_CHANNELS.BROWSER_CONTEXT_MENU, (event, items: unknown) =>
    popupBrowserContextMenu(event.sender, items));

  ipcMain.handle(IPC_CHANNELS.BROWSER_COPY_IMAGE, (event, webContentsId: unknown) =>
    copyGuestImage(event.sender, webContentsId));

  // The browser toolbar button is also a focus button. Electron's
  // openDevTools() is a no-op when the detached window already exists, so
  // clicking it again used to leave DevTools behind wmux (#413).
  ipcMain.handle(IPC_CHANNELS.BROWSER_FOCUS_DEVTOOLS, (event, webContentsId: unknown) => {
    const guest = hostedGuest(event.sender, webContentsId);
    if (!guest) return false;
    try {
      focusBrowserDevTools(guest);
      return true;
    } catch {
      return false;
    }
  });

  /**
   * Install agent-browser in a REAL terminal pane, not a hidden child process.
   *
   * This is ~240 MB of npm plus a Chrome-for-Testing download, and every way it
   * fails — a corporate proxy, EACCES on the global prefix, no network — is
   * only diagnosable from the output. A spinner that ends in "install failed"
   * would be strictly less useful than the scrollback the user can read, paste
   * into an issue, and retry from.
   */
  ipcMain.handle(IPC_CHANNELS.AGENT_BROWSER_INSTALL, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return { started: false };
    const created = await win.webContents.executeJavaScript(`
      window.__wmux_splitPane?.({
        direction: 'vertical',
        type: 'terminal',
        startupCommands: ['npm i -g agent-browser', 'agent-browser install'],
      }) ?? null
    `);
    // `{ error }` when every pane has a locked size (#481): nothing was started.
    return { started: Boolean(created?.surfaceId) };
  });

  ipcMain.handle(IPC_CHANNELS.AGENT_LIST, async (_event, workspaceId?: string) => {
    return agentManager.list(workspaceId as WorkspaceId | undefined);
  });
  ipcMain.handle(IPC_CHANNELS.AGENT_STATUS, async (_event, agentId: string) => {
    return agentManager.getStatus(agentId as AgentId);
  });

  // Clipboard text write: used by the OSC 52 handler in the renderer.
  // navigator.clipboard.writeText() requires a user-gesture context; PTY data
  // callbacks don't qualify, so we route through Electron's clipboard module.
  ipcMain.handle('clipboard:write-text', (_event, text: string) => {
    clipboard.writeText(text);
  });

  // Use Electron's clipboard for reads too — navigator.clipboard.readText() can
  // return garbled text on Windows when the source app wrote a non-UTF-8 format.
  ipcMain.handle('clipboard:read-text', () => clipboard.readText());

  /**
   * What should a paste or a drop type into this surface?
   *
   * Main owns every input to that question — the clipboard, the detector, the
   * filesystem, scp, the config — so it answers the whole thing rather than
   * handing the renderer several round trips worth of raw material.
   *
   * The session is looked up here rather than accepted from the renderer: a
   * destination arriving over IPC is renderer-supplied data, and this path
   * spawns a process with it. Re-detecting means the only reachable hosts are
   * ones main already determined the pane is connected to.
   */
  const resolveFor = async (
    surfaceId: SurfaceId,
    source: PasteSource,
    mode: 'paste' | 'drop',
    invert = false,
    signal?: AbortSignal,
  ): Promise<InsertionResult> => {
    // Only arm the ssh probe when there is something uploadable. It spawns a
    // PowerShell enumeration of every process on the machine (~550ms) and then
    // re-runs on a timer, and `start()` resets its idle counter — so waking it
    // from a plain text paste would keep that sweep alive for as long as the
    // user keeps pasting, to answer a question text can never ask.
    if (source.kind !== 'files') return resolveInsertion(source, null, false, signal);
    const mayUpload = !invert && uploadEnabled(loadUserConfig().remote, mode);
    if (!mayUpload) return resolveInsertion(source, null, false, signal);
    // Only arm the probe for a pane something already says is remote. `start()`
    // resets the idle counter, so waking it for a local pane would keep a
    // ~550ms process sweep running every 3s for as long as the user keeps
    // pasting files — and `refresh()` cannot answer anything but null there.
    const remoteHint = sshDetector.remoteHint(surfaceId);
    if (!remoteHint) return resolveInsertion(source, null, true, signal);
    sshDetector.start();
    const session = await sshDetector.refresh(surfaceId);
    if (!session) {
      return {
        text: null,
        failure: {
          destination: remoteHint,
          detail: 'wmux could not safely verify the active SSH destination',
        },
      };
    }
    return resolveInsertion(source, session, true, signal);
  };

  ipcMain.handle(
    IPC_CHANNELS.REMOTE_RESOLVE_PASTE,
    (event, surfaceId: SurfaceId) => {
      if (!ownsLiveSurface(surfaceId, event.sender)) return { text: null };
      // Snapshot before queueing: a slow earlier upload must not make this
      // gesture read whatever happens to be on the clipboard later.
      const snapshot = readClipboardSource({
        downscaleImages: loadUserConfig().paste?.downscaleImages !== false,
      });
      // The image is encoded and written now, not behind an earlier gesture's
      // upload — but only the queue decides when its path is typed (#381).
      // The catch only keeps a failed write that a cancelled queue never
      // awaits from being an unhandled rejection; the task still sees it.
      const ready = materializeClipboard(snapshot);
      ready.catch(() => undefined);
      return insertionQueue.enqueue(
        surfaceId,
        async (signal) => resolveFor(surfaceId, await ready, 'paste', false, signal),
      );
    },
  );

  /**
   * Files dropped on a pane — the renderer already resolved those to real paths
   * via webUtils, so they arrive here rather than being read from the clipboard.
   */
  ipcMain.handle(
    IPC_CHANNELS.REMOTE_RESOLVE_DROP,
    (event, surfaceId: SurfaceId, localPaths: unknown, invert: boolean) => {
      if (!ownsLiveSurface(surfaceId, event.sender)) return { text: null };
      const source: PasteSource = { kind: 'files', localPaths: regularFilePaths(localPaths) };
      return insertionQueue.enqueue(
        surfaceId,
        (signal) => resolveFor(surfaceId, source, 'drop', Boolean(invert), signal),
      );
    },
  );

  ipcMain.handle(IPC_CHANNELS.SESSION_SAVE_NAMED, (_event, session: any) => {
    for (const workspace of session.workspaces ?? []) {
      if (workspace.asleep) continue; // stamped when it went to sleep (#504)
      workspace.splitTree = stampAgentSessionIds(workspace.splitTree);
    }
    saveNamedSession(session);
    return { ok: true };
  });
  ipcMain.handle(IPC_CHANNELS.SESSION_LOAD_NAMED, (event, name: string) => {
    const session = loadNamedSession(name);
    if (session) terminalHistory.selectNamed(event.sender.id, session);
    return session;
  });
  ipcMain.handle(IPC_CHANNELS.SESSION_LIST_NAMED, () => {
    return listNamedSessions();
  });
  // Return the auto-saved session in the flattened shape the renderer's restore
  // code already understands. Used on app launch so the workspaces / splits /
  // tabs persisted by the 30s rolling save are actually rehydrated (instead of
  // the renderer falling back to a fresh "Session 1").
  //
  // Answered per window (issue #118): main primes each restored window's slot
  // at creation, so a window gets back its own workspaces. Returning windows[0]
  // to every caller — the old behaviour — meant a window opened during the run
  // came up as a clone of the first window's tabs, and multi-window sessions
  // could never restore more than one window's worth of state.
  ipcMain.handle(IPC_CHANNELS.SESSION_LOAD_AUTO, (event) => {
    const windowId = windowManager.idForWebContents(event.sender);
    if (windowId) {
      return restoreAnswerFor(sessionWindows.get(windowId), {
        startup: sessionWindows.isStartup(windowId),
      });
    }
    // Unattributable sender: fall back to the file's first window rather than
    // leaving a legitimately-restored window empty.
    return toRestorePayload(loadSession()?.windows?.[0] ?? null);
  });
  // Settings persistence (issue #19) — file-backed in %APPDATA%\wmux so prefs
  // survive portable-zip updates. get-all is synchronous so the renderer's
  // Zustand settings slice can hydrate at module-load time (no async flash).
  ipcMain.on('settings:get-all-sync', (event) => {
    event.returnValue = loadSettings();
  });
  ipcMain.on(IPC_CHANNELS.SETTINGS_SET, (_event, key: string, value: unknown) => {
    if (key === TERMINAL_HISTORY_SETTINGS_KEY) return;
    saveSetting(key, value);
  });

  // Community translations (~/.wmux/locales/*.json, issue #147). Synchronous
  // for the same reason as settings:get-all-sync, plus one of its own: the
  // persisted-language guard rejects any code the registry doesn't know, so a
  // user-defined language has to be merged in *before* the store initializes or
  // it would reset to English on every restart.
  ipcMain.on('locales:get-all-sync', (event) => {
    try {
      event.returnValue = loadUserLocales();
    } catch {
      event.returnValue = { locales: [], errors: [], dir: '' };
    }
  });

  // The #128 back-channel from the sidebar: answer a blocked pane in place.
  // Routed through the same V2 handler the CLI and pipe clients use, so there
  // is exactly one implementation of "what does answering mean" — including the
  // refusals (pane no longer asking, choice already consumed).
  ipcMain.handle(IPC_CHANNELS.AGENT_ANSWER, (_event, surfaceId: string, choiceId: string) =>
    new Promise((resolve) => {
      const handled = handleAgentStateV2(
        'pane.answer_agent',
        { surfaceId, choiceId },
        (result: any) => resolve({ ok: true, ...result }),
        (_code: number, message: string) => resolve({ ok: false, error: message }),
      );
      if (!handled) resolve({ ok: false, error: 'answer_agent not routed' });
    }),
  );

  // Seed for the delta-only AGENT_STATE channel. A window opened after agents
  // were already running received nothing until each next reported — a fresh
  // window showed an empty roster beside three busy panes, and a blocked agent
  // that is waiting reports nothing at all, so it could stay invisible forever.
  ipcMain.handle(IPC_CHANNELS.AGENT_STATE_LIST, () => listAgentStates());

  // Keep Awake controls
  ipcMain.handle(IPC_CHANNELS.AWAKE_GET_STATE, () => {
    return getAwakeManager().getState();
  });
  // Anything but a known mode / a real boolean is ignored: the reply is the
  // unchanged state, never a coerced one.
  ipcMain.handle(IPC_CHANNELS.AWAKE_SET_MODE, (_event, mode: unknown) => {
    if (isKeepAwakeMode(mode)) getAwakeManager().setMode(mode);
    return getAwakeManager().getState();
  });
  ipcMain.handle(IPC_CHANNELS.AWAKE_SET_PREVENT_DISPLAY_SLEEP, (_event, prevent: unknown) => {
    if (typeof prevent === 'boolean') getAwakeManager().setPreventDisplaySleep(prevent);
    return getAwakeManager().getState();
  });

  // The password that opens wmux (#473). Thin wiring: app-lock.ts validates every
  // argument itself, and no handler here logs or returns what it was given.
  ipcMain.handle(IPC_CHANNELS.APP_LOCK_GET_STATE, () => getAppLock().getState());
  ipcMain.handle(IPC_CHANNELS.APP_LOCK_UNLOCK, (_event, password: unknown) => getAppLock().unlock(password));
  ipcMain.handle(IPC_CHANNELS.APP_LOCK_LOCK, () => getAppLock().lock());
  ipcMain.handle(IPC_CHANNELS.APP_LOCK_SET_PASSWORD, (_event, current: unknown, next: unknown) =>
    getAppLock().setPassword(current, next));
  ipcMain.handle(IPC_CHANNELS.APP_LOCK_REMOVE_PASSWORD, (_event, current: unknown) => getAppLock().removePassword(current));

  // Same bootstrap problem, same shape: AGENT_IDENTITY is delta-only, and a
  // pane whose shell spec named an agent at create time never emits again.
  ipcMain.handle(IPC_CHANNELS.AGENT_IDENTITY_LIST, () => agentIdentity.list());

  // The detection loop's mirror. `on`, not `handle`: the renderer is reporting,
  // not asking, and making it await an ack would put the loop's cadence on the
  // far side of an IPC round trip.
  ipcMain.on(IPC_CHANNELS.AGENT_DETECTION, (_event, surfaceId: string, result: any) => {
    if (typeof surfaceId === 'string') setDetection(surfaceId, result ?? null);
  });

  // Manifests flow the other way: main owns the config directory, the renderer
  // owns the loop that uses them.
  ipcMain.handle(IPC_CHANNELS.AGENT_DETECTION_MANIFESTS, () => activeManifests());

  // Agent-integration consent (issue #132). Deliberately NOT routed through the
  // generic settings:set above: changing this decision has to reconcile the files
  // in the user's home right away — switching a feature off has to remove what it
  // wrote, or the toggle would only stop future writes and leave the current ones
  // in place, which is the original complaint one level down.
  ipcMain.handle('integration:get', () => readIntegrationState());
  ipcMain.handle('integration:set', (_event, partial: Parameters<typeof updateConsent>[0]) => {
    updateConsent(partial ?? {});
    return readIntegrationState();
  });

  // OS display-language list for first-launch UI language detection (issue #114).
  // navigator.language follows Chromium's locale resolution, which on Windows can
  // pick up regional-format/Accept-Language settings and disagree with the actual
  // display language — an English Windows reported French. GetUserPreferredUILanguages
  // (what getPreferredSystemLanguages wraps) is the authoritative signal. Synchronous
  // because the Zustand settings slice hydrates at module-load time.
  ipcMain.on('system:get-preferred-languages-sync', (event) => {
    try {
      event.returnValue = app.getPreferredSystemLanguages();
    } catch {
      event.returnValue = [];
    }
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_DELETE_NAMED, (_event, name: string) => {
    return deleteNamedSession(name);
  });

  // Diff viewer handlers
  // Fallback: prefer process.cwd() (often the project dir) over USERPROFILE (never a git repo)
  // `baseRef` is a worktree workspace's base commit (#366). It lands in git's
  // argv, so anything that is not one safe revision is dropped, not passed.
  const diffBaseRef = (baseRef: unknown): string | undefined =>
    isSafeRev(baseRef) ? baseRef : undefined;
  // A request may name a `surfaceId` (the Diff tab's own). When that surface's
  // workspace has an ssh target the request runs on the remote host against
  // the TARGET's path and the renderer's `cwd` is ignored (ssh-diff.ts); an
  // unreachable host answers `{ error, code }`, never an empty list. Without a
  // target, or for a surface the sender's window does not hold, nothing changes.
  // A `poll` flag (true, from the tab's own timer) makes the remote spawns
  // background work, queued behind a person's clicks (exec-gate.ts).
  ipcMain.handle(IPC_CHANNELS.DIFF_GET_FILES, async (event, cwd: string, baseRef?: unknown, surfaceId?: unknown, poll?: unknown) => {
    const ref = diffBaseRef(baseRef);
    const target = await diffTargetFor(surfaceId, BrowserWindow.fromWebContents(event.sender));
    if (target) return runForPoll(poll, () => remoteChangedFiles(target, ref));
    const resolvedCwd = cwd || process.cwd();
    // A poll of a folder on a WSL share is background work there too (exec-gate.ts); for any other folder the flag does nothing.
    const files = await runForPoll(poll, () => getChangedFiles(resolvedCwd, ref));
    return { files };
  });

  ipcMain.handle(
    IPC_CHANNELS.DIFF_GET_DIFF,
    async (event, cwd: string, file: string, baseRef?: unknown, surfaceId?: unknown, poll?: unknown) => {
      const ref = diffBaseRef(baseRef);
      const target = await diffTargetFor(surfaceId, BrowserWindow.fromWebContents(event.sender));
      if (target) return runForPoll(poll, () => remoteFileDiff(target, file, ref));
      const resolvedCwd = cwd || process.cwd();
      const diff = await runForPoll(poll, () => getFileDiff(resolvedCwd, file, ref));
      return { diff };
    },
  );

  // Project Git view (#362). Read-only; every argument is validated in
  // git-view.ts, which never throws across IPC.
  //
  // A request may name a `surfaceId`. When that surface's workspace has an ssh
  // target the request runs on the remote host against the TARGET's path and
  // its `cwd` is ignored; the sidebar's branch and dirty marker are refreshed
  // from the same `repo` answer, so a refreshing view costs no second query.
  //
  // `poll: true` (the pane's own timer) makes an ssh request background work,
  // queued behind a person's clicks (exec-gate.ts). It is removed here, so a
  // poll and a click for the same view still share one run.
  ipcMain.handle(IPC_CHANNELS.GIT_VIEW, async (event, sent: GitViewRequest) => {
    const { request, poll } = splitPollFlag(sent);
    const surfaceId = (request as { surfaceId?: unknown } | null)?.surfaceId;
    // The sender's own window only, as the Diff tab does (diffTargetFor).
    const win = BrowserWindow.fromWebContents(event.sender);
    const windows = win ? [win] : [];
    const located = await senderLocationFor(surfaceId, win);
    // A poll of a folder on a WSL share is background work there too (exec-gate.ts); for any other folder the flag does nothing.
    if (!located) return runForPoll(poll, () => handleGitView(request));
    const result = await runForPoll(poll, () => handleGitView(request, { target: located.target }));
    if (result.ok && request.op === 'repo') {
      void pushWorkspaceGit(windows, located.workspaceId, branchStatusFromRepo(result.data as GitRepoInfo, located.target.path));
    }
    return result;
  });

  // Markdown viewer (issue #54): manual "open markdown file" entry point.
  // Shows a native file picker filtered to the allowed extensions, then reads
  // the file applying the SAME guards as the markdown.load_file pipe handler
  // (extension whitelist + 5 MB cap) so the manual path can't slurp secrets.
  ipcMain.handle(IPC_CHANNELS.MARKDOWN_OPEN_FILE, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const result = await dialog.showOpenDialog(win as BrowserWindow, {
      title: 'Open Markdown File',
      properties: ['openFile'],
      filters: [
        { name: 'Markdown / Text', extensions: MD_DIALOG_EXTENSIONS },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true };
    }
    // The "All Files" filter lets the user pick anything, so the whitelist still
    // has to be enforced after the dialog — the filter is a convenience, not a guard.
    const read = readMarkdownFile(result.filePaths[0]);
    // The user chose this file in a native dialog, so editing and saving it back
    // is what they asked for. That consent is what the grant set records (F3).
    if (!('error' in read)) grantFilePath(event.sender.id, read.filePath);
    return read;
  });

  // Markdown viewer (issue #116): re-read a file the pane already knows about.
  // Backs "Reload from disk" (agents rewrite files under the pane constantly)
  // and drag-and-drop of a file onto a markdown pane. Same guards as every
  // other read — the renderer supplies the path, so it is treated as untrusted.
  //
  // A remote file's identity (`ssh://dest/abs/path`) is not a local path:
  // it is re-read from the remote host, behind the same registered-target and grant
  // gates as its save (ssh-markdown.ts), and NEVER handed to the local fs.
  ipcMain.handle(IPC_CHANNELS.MARKDOWN_READ_FILE, async (event, filePath: string) => {
    if (isRemoteIdentity(filePath)) return readRemoteMarkdown(filePath, remoteMarkdownDeps(event.sender.id));
    return readMarkdownFile(filePath);
  });

  // Markdown viewer (issue #116): the two read-only shell actions on the backing
  // file. Both are gated on the extension whitelist — without it, `openPath` on
  // a renderer-supplied path is an arbitrary-program launcher, which is a much
  // bigger capability than "open the doc I'm reading in Typora".
  // Both refuse a remote file's identity: `openPath` on an `ssh://` string would
  // hand it to the OS's protocol handler, and there is no local file to reveal.
  ipcMain.handle(IPC_CHANNELS.MARKDOWN_REVEAL, async (_event, filePath: string) => {
    if (isRemoteIdentity(filePath)) return { error: 'Not available for a remote file', code: 'remote' };
    if (!isAllowedMarkdownPath(filePath)) return { error: 'Unsupported file type', code: 'unsupported_type' };
    shell.showItemInFolder(filePath);
    return { ok: true };
  });

  ipcMain.handle(IPC_CHANNELS.MARKDOWN_OPEN_IN_APP, async (_event, filePath: string) => {
    if (isRemoteIdentity(filePath)) return { error: 'Not available for a remote file', code: 'remote' };
    if (!isAllowedMarkdownPath(filePath)) return { error: 'Unsupported file type', code: 'unsupported_type' };
    const err = await shell.openPath(filePath);
    return err ? { error: err, code: 'action_failed' } : { ok: true };
  });

  // Markdown editing (issue #116, F3). Re-stat only — backs the on-focus
  // "changed on disk?" check, which needs the mtime and not the content.
  ipcMain.handle(IPC_CHANNELS.MARKDOWN_STAT_FILE, async (_event, filePath: string) => {
    // No ssh round trip per window focus: a remote file's conflict is found by the save.
    if (isRemoteIdentity(filePath)) return { error: 'Not available for a remote file', code: 'remote' };
    return statMarkdownFile(filePath);
  });

  // Markdown images (issue #380). Read-only, mints nothing, and image types
  // only — markdown-image.ts holds the whole policy, including why the
  // renderer-supplied document path is a base and not a permission.
  ipcMain.handle(IPC_CHANNELS.MARKDOWN_READ_IMAGE, async (_event, documentPath: unknown, src: unknown) => {
    if (typeof src !== 'string') return { error: 'No image path', code: 'no_path' };
    return readMarkdownImage(typeof documentPath === 'string' ? documentPath : null, src);
  });

  // ─── File explorer and code viewer ─────────────────────────────────────────
  // Every one of these takes a surfaceId and a RELATIVE path; main owns the
  // root. A renderer-supplied root would not be a jail at all — a compromised
  // renderer would simply pass 'C:\'.
  //
  // The gate below is written once and shared by all five handlers rather than
  // pasted into each: it is the security boundary, and five copies of a
  // boundary is five chances for one of them to drift.
  const explorerRootFor = (
    surfaceId: unknown,
    sender: Electron.WebContents,
  ): { realRoot: string } | ExplorerListError => {
    // The ownership gate every other surface-addressed handler in this file
    // uses: a window may only ask about a live surface it owns. `no_root` is
    // the reply on purpose — it is the honest, already-translated "nothing to
    // show for this pane", and it leaks nothing about whether the surface
    // exists in another window.
    if (!ownsLiveSurface(surfaceId, sender)) {
      return { error: 'No working directory reported for this pane', code: 'no_root' };
    }
    const root = getExplorerRoot(surfaceId);
    if (!root) return { error: 'No working directory reported for this pane', code: 'no_root' };
    // A pane inside ssh reports a cwd on the OTHER machine. Acting on it
    // locally would touch whatever coincidentally exists at that path on
    // Windows. detect() and not refresh(): refresh() runs a Win32_Process
    // sweep, and this runs on the pane-switch path.
    //
    // detect() returns null (i.e. "local") in two states where the pane is
    // actually remote or ambiguous: the nested-ssh disagreement between a
    // managed and a reported destination, and probe-only evidence with no
    // authoritative source. Neither is exploitable today ONLY because no
    // remote shell runs wmux's report_pwd integration, so no remote cwd ever
    // reaches explorer-roots' map in the first place — that is a property of
    // today's report_pwd sources, not of this gate. If a future cwd source
    // ever feeds a remote path in here, this check would need to widen past
    // detect()'s null to catch that too. OSC 7 (#378) is such a source, and is
    // why EXPLORER_REPORT_OSC7 refuses any host but this machine and any path
    // but a local drive or a WSL root before it reaches the map.
    if (sshDetector.detect(surfaceId)) {
      return { error: 'This pane is inside an SSH session', code: 'remote' };
    }
    // realRoot, never cwd: cwd is what the shell reported and is display-only.
    // realRoot is the realpath'd value the jail is defined in terms of.
    return { realRoot: root.realRoot };
  };

  // Skills and MCP servers the agents would load (#492), read-only. The project
  // folder comes from the same gate as the explorer, never from the window: a
  // surface it does not own, or one inside ssh, lists the user level only.
  ipcMain.handle(IPC_CHANNELS.AGENT_INVENTORY_GET, async (event, surfaceId: unknown) => {
    const root = surfaceId === undefined || surfaceId === null ? null : explorerRootFor(surfaceId, event.sender);
    return readAgentInventory({
      home: os.homedir(),
      projectRoot: root && !('error' in root) ? root.realRoot : null,
    });
  });

  /** Gate + jail in one step: the absolute path, or the error to hand back. */
  const resolveExplorerPath = async (
    surfaceId: unknown,
    relPath: unknown,
    sender: Electron.WebContents,
    leaf: 'dir' | 'file' | 'any',
  ): Promise<{ abs: string } | ExplorerListError> => {
    const root = explorerRootFor(surfaceId, sender);
    if ('error' in root) return root;
    return resolveInRoot(root.realRoot, typeof relPath === 'string' ? relPath : '', leaf);
  };

  // A workspace whose session lives on a remote host (`wmux set-ssh-target`)
  // has its explorer served over ssh by ssh-explorer.ts, and the handlers that
  // can do that ask HERE first, before the local gate (`explorerRootFor`). The order is the
  // point: an ssh pane reports no cwd, so the local gate would answer
  // `no_root` (or `remote`) and the target would never be consulted.
  //
  // Everything that cannot be served remotely must refuse a remote surface
  // rather than fall through to the local gate, which would act on a Windows
  // path that merely shares its spelling with the remote host one.
  const remoteTargetFor = (
    surfaceId: unknown,
    sender: Electron.WebContents,
  ): Promise<SshTarget | undefined> => ownedRemoteTarget(surfaceId, {
    ownsLiveSurface: (id) => ownsLiveSurface(id, sender),
    targetForSurface: (id) => sshTargetForSurface(id, BrowserWindow.getAllWindows()),
  });
  // The remote half of the code and markdown reads and of `code:write-file`:
  // THIS window's grants and the ssh runners (ssh-access.ts has the gates).
  const remoteFileDeps = (webContentsId: number) => sshRunners(
    (key) => isFilePathGranted(webContentsId, key),
    (key) => grantFilePath(webContentsId, key),
  );
  // The +N/-N column for a remote host: the same provider, with its git run there
  // (ssh-git.ts). An unreachable host is an error, never "no changes".
  const remoteDiffStats = async (target: SshTarget, poll?: unknown) => {
    try {
      const { files, baseline } = await runForPoll(poll, () =>
        runWithSshGit({ target }, () => getChangedFilesWithBaseline(target.path)));
      return { root: target.path, files, baseline };
    } catch (err: any) {
      console.error('[explorer] remote diff stats failed:', err?.message ?? err);
      return { error: 'Failed to read changes', code: 'read_failed' };
    }
  };
  // The remote half of `markdown:read-file` and `markdown:save-file`:
  // targets from the registry, the grant from THIS window's set, the ssh runners
  // of the code editor (ssh-markdown.ts has the gates).
  const remoteMarkdownDeps = (webContentsId: number) =>
    defaultRemoteMarkdownDeps(listSshTargets, (key) => isFilePathGranted(webContentsId, key));
  const REMOTE_NOT_SUPPORTED: ExplorerListError = {
    error: 'Not available for a remote workspace',
    code: 'remote',
  };

  ipcMain.handle(
    IPC_CHANNELS.EXPLORER_LIST_DIR,
    async (event, surfaceId: unknown, relPath: unknown, opts?: { showHidden?: boolean }) => {
      return serveRemoteFirst(
        () => remoteTargetFor(surfaceId, event.sender),
        (target) => remoteListDir(target, relPath, { showHidden: !!opts?.showHidden }),
        () => {
          const root = explorerRootFor(surfaceId, event.sender);
          if ('error' in root) return root;
          return listDir(root.realRoot, typeof relPath === 'string' ? relPath : '', {
            showHidden: !!opts?.showHidden,
          });
        },
      );
    },
  );

  // Copies of ssh files made so that they can be dragged out (explorer-drag-out.ts). Made on the first drag
  // of an ssh file, not here: registering the handlers must not touch the disk or need more of `app`.
  let dragCacheInstance: DragCache | undefined;
  const dragCache = (): DragCache => {
    if (!dragCacheInstance) {
      const created = new DragCache({ root: path.join(app.getPath('temp'), 'wmux-drag') });
      created.sweepStale();
      app.once('will-quit', () => created.dispose());
      dragCacheInstance = created;
    }
    return dragCacheInstance;
  };
  const dragIcon = (): Electron.NativeImage | undefined => getAppIcon()?.resize({ width: 32, height: 32 });

  // Files dropped on the explorer, copied into the folder it shows (explorer-transfer.ts). The
  // window names a surface, a RELATIVE destination folder and the dropped files' paths (which only
  // the preload could read off real File objects); main picks the root or the ssh target itself,
  // exactly as for a listing, and answers with a job id while the copy runs in the background.
  const transferOwners = new WeakSet<Electron.WebContents>();
  // Nobody is left to answer a conflict or to see the result: stop what this window started, and remove
  // its drag copies. Every handler that can start a job or a copy registers it, not only the drop: a window
  // that only dragged out or used Download to… left up to 4 GB of copies in %TEMP% until quit.
  const watchTransferOwner = (sender: Electron.WebContents): void => {
    if (transferOwners.has(sender)) return;
    transferOwners.add(sender);
    sender.once('destroyed', () => {
      cancelTransfersOf(sender.id);
      dragCacheInstance?.forgetOwner(sender.id);
    });
  };
  ipcMain.handle(
    IPC_CHANNELS.EXPLORER_TRANSFER_START,
    async (event, surfaceId: unknown, destRelPath: unknown, paths: unknown, unreadable: unknown) => {
      const sender = event.sender;
      const target = await remoteTargetFor(surfaceId, sender);
      let backend: TransferBackend;
      if (target) {
        backend = sshBackend(target);
      } else {
        const root = explorerRootFor(surfaceId, sender);
        if ('error' in root) return root;
        backend = localBackend(root.realRoot, (inside) => noteWslWrite(inside)); // a drop into a WSL folder starts its polls' back-off over
      }
      watchTransferOwner(sender);
      return startTransfer({
        ownerId: sender.id,
        surfaceId: surfaceId as string,
        destRelPath: typeof destRelPath === 'string' ? destRelPath : '',
        sources: paths,
        unreadable: typeof unreadable === 'number' && Number.isSafeInteger(unreadable) && unreadable > 0 ? unreadable : 0,
        backend,
        send: (progress) => {
          if (!sender.isDestroyed()) sender.send(IPC_CHANNELS.EXPLORER_TRANSFER_PROGRESS, progress);
        },
      });
    },
  );
  ipcMain.handle(IPC_CHANNELS.EXPLORER_TRANSFER_CANCEL, (event, jobId: unknown) => cancelTransfer(event.sender.id, jobId));
  ipcMain.handle(
    IPC_CHANNELS.EXPLORER_TRANSFER_RESOLVE,
    (event, jobId: unknown, action: unknown, applyToAll: unknown) =>
      resolveTransferConflict(event.sender.id, jobId, action, applyToAll),
  );

  // Dragging an entry out of the tree (explorer-drag-out.ts). The OS drags files that exist here: a Windows
  // or WSL entry is dragged from its own path, which comes from the jail and never from the window; an ssh
  // file is first fetched into a private temp copy, behind the bar, and the drag starts from the copy.
  // Drags that are waiting for their file: the user pressed, moved, and is still holding. When the fetch ends the
  // drag begins there and then; let go first and the copy just waits for the next drag.
  const waitingDrags = new Set<string>();
  // The press each window is still holding, recorded BEFORE the first await of a drag start: a release that
  // lands while main is still asking the window for the ssh target would otherwise find no waiting drag to
  // clear, and a long fetch would then start a drag with the button already up, dropping the file wherever
  // the cursor happened to be.
  const heldPress = new Map<number, number>();
  let pressSeq = 0;
  const stillHeld = (senderId: number, press: number): boolean => heldPress.get(senderId) === press;
  ipcMain.on(IPC_CHANNELS.EXPLORER_DRAG_RELEASE, (event) => {
    heldPress.delete(event.sender.id);
    const mine = `${event.sender.id}\0`;
    for (const key of [...waitingDrags]) if (key.startsWith(mine)) waitingDrags.delete(key);
  });
  ipcMain.on(IPC_CHANNELS.EXPLORER_DRAG_START, async (event, surfaceId: unknown, relPath: unknown) => {
    const sender = event.sender;
    const press = ++pressSeq;
    heldPress.set(sender.id, press);
    watchTransferOwner(sender);
    try {
      const target = await remoteTargetFor(surfaceId, sender);
      if (target) {
        const segments = remoteRelSegments(relPath);
        if (!Array.isArray(segments) || segments.length === 0) return;
        // The file as the host knows it, and the window that asked: the same file asked twice is one copy.
        const key = `${sender.id}\0${remoteFilePath(target, segments)}`;
        // Released during the await: still fetch, so the next drag goes out at once, but start none now.
        if (stillHeld(sender.id, press)) waitingDrags.add(key);
        const answer = dragCache().request(
          key,
          sender.id,
          {
            stat: () => remoteStatFile(target, relPath),
            read: (offset, length) => remoteReadRange(target, relPath, offset, length),
          },
          (name, size, cancel) => startOutboundJob({
            ownerId: sender.id,
            surfaceId: surfaceId as string,
            name,
            bytesTotal: size,
            send: (progress) => {
              if (!sender.isDestroyed()) sender.send(IPC_CHANNELS.EXPLORER_TRANSFER_PROGRESS, progress);
            },
            onCancel: cancel,
          }),
          // The fetch ended well: begin the drag now if the user is still holding for it.
          (copy) => waitingDrags.delete(key) && !sender.isDestroyed() && startLocalDrag(sender, copy, dragIcon()),
        );
        if (answer.state === 'ready' && waitingDrags.delete(key)) {
          startLocalDrag(sender, answer.path, dragIcon());
        }
        return;
      }
      // `explorerRootFor` refuses an ssh pane, so a remote entry can never be dragged from a local path.
      const resolved = await resolveExplorerPath(surfaceId, relPath, sender, 'any');
      if ('error' in resolved || !stillHeld(sender.id, press)) return;
      startLocalDrag(sender, resolved.abs, dragIcon());
    } catch (err) {
      console.error('[explorer-drag] drag-start failed:', err instanceof Error ? err.message : err);
    }
  });

  // "Download to…" for an ssh file. The folder is chosen here, in the system's own dialog, so nothing the window
  // sends says where a file lands; the window names the surface and the relative path of the file.
  ipcMain.handle(IPC_CHANNELS.EXPLORER_DOWNLOAD, async (event, surfaceId: unknown, relPath: unknown) => {
    const sender = event.sender;
    watchTransferOwner(sender);
    const target = await remoteTargetFor(surfaceId, sender);
    if (!target) return { error: 'Not available for a local workspace', code: 'invalid_path' as const };
    const segments = remoteRelSegments(relPath);
    if (!Array.isArray(segments)) return segments;
    if (segments.length === 0) return { error: 'Invalid path', code: 'invalid_path' as const };
    const owner = BrowserWindow.fromWebContents(sender);
    const picked = owner
      ? await dialog.showOpenDialog(owner, { properties: ['openDirectory', 'createDirectory'] })
      : await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] });
    const destDir = picked.filePaths[0];
    if (picked.canceled || !destDir) return { canceled: true as const };
    const abort = new AbortController();
    void downloadToFolder({
      source: {
        stat: () => remoteStatFile(target, relPath),
        read: (offset, length) => remoteReadRange(target, relPath, offset, length),
      },
      destDir,
      signal: abort.signal,
      startJob: (name, size) => startOutboundJob({
        ownerId: sender.id,
        surfaceId: surfaceId as string,
        name,
        bytesTotal: size,
        purpose: 'save',
        send: (progress) => {
          if (!sender.isDestroyed()) sender.send(IPC_CHANNELS.EXPLORER_TRANSFER_PROGRESS, progress);
        },
        onCancel: () => abort.abort(),
      }),
    }).catch((err) => console.error('[explorer-download] failed:', (err as NodeJS.ErrnoException | undefined)?.code ?? 'error'));
    return { started: true as const };
  });

  // OSC 7 (#378): a shell announcing its directory through its own output —
  // the only cwd a `wsl` typed into a PowerShell pane can report. Anything the
  // terminal prints can forge it, so parseOsc7Cwd admits only this machine's
  // drives and the WSL roots (a UNC path to another host would make Windows
  // try SMB auth on realpath). Never inside ssh: that output is the remote's.
  ipcMain.handle(
    IPC_CHANNELS.EXPLORER_REPORT_OSC7,
    (event, surfaceId: unknown, data: unknown): string | null => {
      if (!ownsLiveSurface(surfaceId, event.sender) || typeof data !== 'string') return null;
      if (sshDetector.detect(surfaceId)) return null;
      const cwd = parseOsc7Cwd(data, os.hostname());
      if (!cwd) return null;
      reportExplorerCwd(surfaceId, cwd);
      return cwd;
    },
  );

  // A workspace came on screen: start the worker of its ssh target, or of its WSL distro when its
  // folder is on a WSL share, ahead of the first click (exec-warm.ts). A workspace id and, for a WSL
  // folder, that folder; main checks that this window is shown and that the workspace is the one it shows.
  ipcMain.on(IPC_CHANNELS.WORKSPACE_WARM, (event, workspaceId: unknown, folder?: unknown) => {
    if (typeof workspaceId !== 'string' || !workspaceId) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    void warmWorkspace(workspaceId, folder, () => windowShowsWorkspace(win, workspaceId));
  });

  // A workspace was closed in this window: drop its ssh target (ssh-targets.ts), which also ends the
  // host's worker unless another workspace still uses the host.
  ipcMain.on(IPC_CHANNELS.SSH_WORKSPACE_CLOSED, (_event, workspaceId: unknown) => {
    forgetClosedWorkspace(workspaceId);
  });

  // Code viewer. This handler is where the code viewer's security boundary
  // actually lives — code-file.ts's deny-list is a UX filter, and resolveInRoot
  // is what keeps a renderer-supplied path inside the pane's folder.
  //
  // A successful read MINTS A WRITE GRANT. #210 shipped this handler without
  // that line and argued against adding it; see file-grants.ts for the argument
  // and for why the editor's transaction is a different one. In short: the path
  // came through the jail, the user clicked a row in a tree to get here, and
  // the grant is what lets Ctrl+S write back to this file and nothing else.
  ipcMain.handle(
    IPC_CHANNELS.CODE_READ_FILE,
    async (event, surfaceId: unknown, relPath: unknown) => {
      // A remote read mints its grant under a key no local path can equal (ssh-access.ts).
      return serveRemoteFirst(
        () => remoteTargetFor(surfaceId, event.sender),
        (target) => readRemoteFile(remoteFileDeps(event.sender.id), target, relPath, false),
        async () => {
          const resolved = await resolveExplorerPath(surfaceId, relPath, event.sender, 'file');
          if ('error' in resolved) return resolved;
          const read = readCodeFile(resolved.abs);
          if (!('error' in read)) grantFilePath(event.sender.id, read.filePath);
          return read;
        },
      );
    },
  );

  // Write it back. Three gates, and all three are load-bearing:
  //
  //   1. resolveInRoot  — inside the pane's folder, no symlinked segment
  //   2. the grant set  — and opened into a live pane in THIS window
  //   3. expectedMtimeMs — and unchanged on disk since it was read
  //
  // (2) is what the jail alone does not give: without it a compromised renderer
  // gets arbitrary write access across the user's whole project, which is
  // precisely what #210 refused. (3) is what makes the feature usable at all
  // next to a working agent — see writeCodeFile.
  ipcMain.handle(
    IPC_CHANNELS.CODE_WRITE_FILE,
    async (event, surfaceId: unknown, relPath: unknown, content: unknown, expectedMtimeMs?: unknown) => {
      const expected = Number.isFinite(expectedMtimeMs) ? Number(expectedMtimeMs) : undefined;
      return serveRemoteFirst(
        () => remoteTargetFor(surfaceId, event.sender),
        (target) => saveGrantedRemoteFile(remoteFileDeps(event.sender.id), target, relPath, content, expected),
        async () => {
          const resolved = await resolveExplorerPath(surfaceId, relPath, event.sender, 'file');
          if ('error' in resolved) return resolved;
          if (!isFilePathGranted(event.sender.id, resolved.abs)) {
            return { error: 'This file was not opened in a pane in this window', code: 'not_granted' };
          }
          const saved = writeCodeFile(resolved.abs, typeof content === 'string' ? content : '', expected);
          noteWslWrite(resolved.abs); // a save into a WSL folder starts its polls' back-off over
          return saved;
        },
      );
    },
  );

  // A markdown read that goes THROUGH the jail — and therefore mints, where
  // MARKDOWN_READ_FILE does not.
  //
  // #210 wrote this handler, then deleted it on review, on the grounds that
  // "jailed to a pane root" is not consent. It is reinstated deliberately, with
  // the consequence #210 declined, because the alternative is the gap that
  // reasoning predicted verbatim: "I opened it in wmux, why can't I save it?".
  // What makes it acceptable now is that it is not the whole answer — the write
  // side adds the grant check AND the mtime guard, so the blast radius is
  // "files the user opened into a pane in this window", not "the project root".
  //
  // Still narrower than the code read in one way that matters: readMarkdownFile
  // keeps its extension whitelist. The jail is added to that guard, not swapped
  // in for it.
  ipcMain.handle(
    IPC_CHANNELS.EXPLORER_READ_MARKDOWN,
    async (event, surfaceId: unknown, relPath: unknown) => {
      // Remote: the same extension whitelist and the same grant as `code:read-file`;
      // `markdown:save-file` resolves the identity back to this target (ssh-access.ts).
      return serveRemoteFirst(
        () => remoteTargetFor(surfaceId, event.sender),
        (target) => readRemoteFile(remoteFileDeps(event.sender.id), target, relPath, true),
        async () => {
          const resolved = await resolveExplorerPath(surfaceId, relPath, event.sender, 'file');
          if ('error' in resolved) return resolved;
          const read = readMarkdownFile(resolved.abs);
          if (!('error' in read)) grantFilePath(event.sender.id, read.filePath);
          return read;
        },
      );
    },
  );

  // The tree's +N/-N column. Reuses the explorer's root gate rather than
  // `diff:get-files`, which takes an absolute cwd straight from the renderer —
  // that channel predates the jail and carries the pattern #210 exists to
  // reject. Same provider underneath either way, so the DiffPane and the tree
  // cannot disagree about what changed.
  ipcMain.handle(
    IPC_CHANNELS.EXPLORER_DIFF_STATS,
    async (event, surfaceId: unknown, poll?: unknown) => {
      return serveRemoteFirst(
        () => remoteTargetFor(surfaceId, event.sender),
        (remote) => remoteDiffStats(remote, poll),
        async () => {
          const root = explorerRootFor(surfaceId, event.sender);
          if ('error' in root) return root;
          try {
            const { files, baseline } = await runForPoll(poll, () => getChangedFilesWithBaseline(root.realRoot));
            return { root: root.realRoot, files, baseline };
          } catch (err: any) {
            // A git spawn can fail for reasons that are not the user's problem (no
            // git on PATH, a repo mid-rebase). The tree simply shows no numbers
            // rather than an error banner over a working file list.
            console.error('[explorer] diff stats failed:', err?.message ?? err);
            return { error: 'Failed to read changes', code: 'read_failed' };
          }
        },
      );
    },
  );

  // Reveal in File Explorer. Every listed entry qualifies, folders and binaries
  // included: showItemInFolder only selects the item, it executes nothing.
  // Gating this on the markdown extension whitelist (which is what the tree
  // used to call) made it a silent no-op for every ordinary source file.
  ipcMain.handle(
    IPC_CHANNELS.EXPLORER_REVEAL,
    async (event, surfaceId: unknown, relPath: unknown) => {
      if (await remoteTargetFor(surfaceId, event.sender)) return REMOTE_NOT_SUPPORTED;
      const resolved = await resolveExplorerPath(surfaceId, relPath, event.sender, 'any');
      if ('error' in resolved) return resolved;
      shell.showItemInFolder(resolved.abs);
      return { ok: true };
    },
  );

  // Open in the default app. Unlike reveal, this one RUNS things — for an
  // .exe or a .ps1 the "default app" is the file itself or an interpreter — so
  // the jail is not sufficient on its own and EXEC_EXT refuses those outright.
  ipcMain.handle(
    IPC_CHANNELS.EXPLORER_OPEN_IN_APP,
    async (event, surfaceId: unknown, relPath: unknown) => {
      if (await remoteTargetFor(surfaceId, event.sender)) return REMOTE_NOT_SUPPORTED;
      const resolved = await resolveExplorerPath(surfaceId, relPath, event.sender, 'any');
      if ('error' in resolved) return resolved;
      // FILES only. The deny-list reads an extension off a basename, and a
      // DIRECTORY may perfectly well be called `tools.exe` or `scripts.py` —
      // opening one just shows it in Explorer and runs nothing, so refusing it
      // would be the same wrong-predicate mistake `viewable` made on this menu.
      // The lstat cannot be skipped by trusting the tree's `kind`: that came
      // from the renderer, and this is the branch that decides whether a path
      // reaches the shell.
      let isDir: boolean;
      try {
        isDir = (await fsp.lstat(resolved.abs)).isDirectory();
      } catch {
        return { error: 'File not found', code: 'not_found' };
      }
      if (!isDir && isExecutablePath(resolved.abs)) {
        return { error: 'Refusing to launch an executable', code: 'executable' };
      }
      const failure = await shell.openPath(resolved.abs);
      // openPath resolves with a MESSAGE on failure and '' on success — it does
      // not reject, so an unchecked call reports success for a file no app can
      // open. The message is path-bearing, so it is logged, never returned.
      if (failure) {
        console.error('[explorer] openPath failed:', failure);
        return { error: 'Failed to open file', code: 'read_failed' };
      }
      return { ok: true };
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.TERMINAL_RESOLVE_FILE_LINK,
    async (event, surfaceId: unknown, text: unknown) => {
      // explorerRootFor answers `no_root` BEFORE it asks about ssh, and a
      // managed `wmux ssh` pane never reports a cwd — so a pane with no root
      // is checked for ownership and ssh here, or its remote output would be
      // probed as local absolute paths.
      if (!ownsLiveSurface(surfaceId, event.sender)) {
        return { error: 'No working directory reported for this pane', code: 'no_root' };
      }
      if (sshDetector.detect(surfaceId as SurfaceId)) {
        return { error: 'This pane is inside an SSH session', code: 'remote' };
      }
      // A remote workspace's terminal output names remote host paths: never probe
      // them on this machine, whether or not the detector noticed the ssh.
      if (await remoteTargetFor(surfaceId, event.sender)) return REMOTE_NOT_SUPPORTED;
      const root = explorerRootFor(surfaceId, event.sender);
      if ('error' in root && root.code !== 'no_root') return root;
      return resolveTerminalFileLink('error' in root ? null : root.realRoot, text);
    },
  );

  // Git worktree workspaces (#366). Removal takes a PATH and a mode, nothing
  // else: main reads the repository and branch from its own registry, so the
  // renderer cannot name a branch to delete or a directory to remove.
  ipcMain.handle(
    IPC_CHANNELS.GIT_WORKTREE_CREATE,
    async (_event, repoDir: unknown, branch: unknown, base: unknown) => {
      if (
        typeof repoDir !== 'string' ||
        typeof branch !== 'string' ||
        (base !== undefined && typeof base !== 'string')
      ) {
        return { ok: false, code: 'invalid_argument', error: 'Invalid argument types' };
      }
      try {
        return await createWorktree({ repoRoot: repoDir, branch, base });
      } catch (err) {
        return { ok: false, code: 'git_failed', error: (err as Error).message };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.GIT_WORKTREE_INSPECT, async (_event, worktreePath: unknown) => {
    try {
      return await inspectWorktree(worktreePath);
    } catch (err) {
      return { outcome: 'error', message: (err as Error).message };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.GIT_WORKTREE_REMOVE,
    async (_event, worktreePath: unknown, mode: unknown) => {
      if (mode !== 'keep' && mode !== 'discard') {
        return { outcome: 'error', message: 'invalid mode' };
      }
      try {
        const result = await removeWorktree(worktreePath, { mode });
        // Outcome only — never the path (#174).
        if (result.outcome !== 'removed') console.warn(`[worktree] ${mode} close: ${result.outcome}`);
        return result;
      } catch (err) {
        return { outcome: 'error', message: (err as Error).message };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.GIT_WORKTREE_PROBE,
    async (_event, dir: unknown) => {
      if (typeof dir !== 'string') return null;
      try {
        return await probeRepo(dir);
      } catch {
        return null;
      }
    },
  );

  // Save in place. The path comes from the renderer's store, so it is only
  // honoured if it is in this window's grant set — see ./markdown-grants for
  // why a renderer-supplied write path is treated as attacker-controlled.
  ipcMain.handle(
    IPC_CHANNELS.MARKDOWN_SAVE_FILE,
    async (event, filePath: string, content: string, expectedMtimeMs?: number) => {
      // A remote file (`ssh://` identity) is written ON the remote host, behind
      // the remote jail, grant and mtime gates; never to a local path.
      if (isRemoteIdentity(filePath)) {
        return saveRemoteMarkdown(filePath, content, expectedMtimeMs, remoteMarkdownDeps(event.sender.id));
      }
      if (!isFilePathGranted(event.sender.id, filePath)) {
        return { error: 'This file was not opened in wmux — use Save As', code: 'not_granted' };
      }
      const saved = writeMarkdownFile(filePath, content, expectedMtimeMs);
      noteWslWrite(filePath); // a save into a WSL folder starts its polls' back-off over
      return saved;
    },
  );

  // Save As: the native dialog is the user's consent, so a confirmed
  // destination both gets written and becomes a grant for later in-place saves.
  ipcMain.handle(
    IPC_CHANNELS.MARKDOWN_SAVE_AS,
    async (event, content: string, suggestedName?: string, defaultDir?: string) => {
      const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
      const result = await dialog.showSaveDialog(win as BrowserWindow, {
        title: 'Save Markdown File',
        defaultPath: suggestedName
          ? path.join(defaultDir || '', suggestedName)
          : path.join(defaultDir || '', 'untitled.md'),
        filters: [{ name: 'Markdown / Text', extensions: MD_DIALOG_EXTENSIONS }],
      });
      if (result.canceled || !result.filePath) return { canceled: true };
      const written = writeMarkdownFile(result.filePath, content);
      noteWslWrite(result.filePath);
      if ('ok' in written) {
        grantFilePath(event.sender.id, result.filePath);
        return { ...written, filePath: result.filePath };
      }
      return written;
    },
  );

  // Folder picker (issue #64): backs the `openFolder` shortcut (Ctrl+O). Shows a
  // native directory dialog and returns the chosen path; the renderer opens a new
  // workspace rooted there. Previously `openFolder` was a bound-but-no-op stub.
  // "Open in wmux" Explorer verb (HKCU shell keys — see shell-context-menu.ts).
  ipcMain.handle(IPC_CHANNELS.SYSTEM_GET_CONTEXT_MENU, () => {
    try {
      return isContextMenuInstalled();
    } catch {
      return false;
    }
  });

  ipcMain.handle(IPC_CHANNELS.SYSTEM_SET_CONTEXT_MENU, (_event, enabled: boolean, label?: string) => {
    try {
      if (enabled) {
        // app.getPath('exe') is Electron's own binary in dev, which is correct:
        // the verb then launches the dev build, and the user gets what they see.
        installContextMenu(app.getPath('exe'), label || 'Open in wmux');
      } else {
        uninstallContextMenu();
      }
      // Report the state actually achieved, not the state requested — a partial
      // registry write must not leave the toggle claiming success.
      return { ok: true, enabled: isContextMenuInstalled() };
    } catch (err) {
      return { ok: false, enabled: isContextMenuInstalled(), error: (err as Error).message };
    }
  });

  // Windows shell icon cache (issues #137/#226). The confirm lives HERE, not in
  // the renderer: the action closes every File Explorer window the user has
  // open, and the process that does it must be the one that said so.
  ipcMain.handle(IPC_CHANNELS.SYSTEM_REFRESH_ICON_CACHE, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const { response } = await dialog.showMessageBox(win as BrowserWindow, {
      type: 'warning',
      title: 'wmux',
      message: 'Restart Windows Explorer to refresh the icon cache?',
      detail:
        'The taskbar disappears for a second and any open File Explorer windows close. ' +
        'Your terminals and wmux itself are not affected. This is the only way Windows ' +
        'lets a taskbar or pinned button pick up a changed icon.',
      buttons: ['Restart Explorer', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (response !== 0) return { ran: false };
    refreshShellIconCache();
    return { ran: true };
  });
  ipcMain.handle(IPC_CHANNELS.SYSTEM_TAKE_ICON_CHANGE_NOTICE, () => takeIconChangeNotice());

  ipcMain.handle(IPC_CHANNELS.SYSTEM_PICK_FOLDER, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const result = await dialog.showOpenDialog(win as BrowserWindow, {
      title: 'Open Folder as Workspace',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true };
    }
    return { path: result.filePaths[0] };
  });
}

/**
 * Settings → Remote (#254). Every channel here is a HUMAN in the desktop UI —
 * the only place a credential may be minted (I2) — so each one first requires
 * the sender to be one of wmux's own windows (a webview guest is not), and
 * answers `{error:'unavailable'}` when the runtime did not load rather than
 * throwing into the renderer.
 */
export function registerRemoteConsoleHandlers(): void {
  type Handler = (rt: RemoteConsoleRuntime, ...args: unknown[]) => unknown;
  const handle = (channel: string, fn: Handler): void => {
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      if (!BrowserWindow.fromWebContents(event.sender)) return { error: 'forbidden' };
      const rt = getRemoteConsole();
      if (!rt) return { error: 'unavailable' };
      // A runtime bug answers `{error}` like every other refusal here, rather
      // than surfacing in Settings as an unhandled rejection carrying whatever
      // the thrown message happened to say. The message goes to main.log only.
      try {
        return await fn(rt, ...args);
      } catch (err) {
        logDiagnostic('remote-console-ipc-failed', { channel, message: err instanceof Error ? err.message : String(err) });
        return { error: 'failed' };
      }
    });
  };
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');

  handle(IPC_CHANNELS.REMOTE_CONSOLE_GET_STATE, rt => rt.getStatus());
  // setConfig restarts the server (and so re-installs the taps) — replay the
  // bindings once it has, like startup does (see replayRemoteBindings).
  handle(IPC_CHANNELS.REMOTE_CONSOLE_SET_CONFIG, async (rt, raw) => {
    const result = await rt.setConfig(raw);
    replayRemoteBindings();
    return result;
  });
  handle(IPC_CHANNELS.REMOTE_CONSOLE_PAIR_START, (rt, o) => {
    const opts = (o ?? {}) as { name?: unknown; scope?: unknown };
    if (opts.scope !== 'viewer' && opts.scope !== 'operator') return { error: 'bad-scope' };
    return rt.pairStart({ name: str(opts.name), scope: opts.scope });
  });
  handle(IPC_CHANNELS.REMOTE_CONSOLE_PAIR_CANCEL, rt => rt.pairCancel());
  handle(IPC_CHANNELS.REMOTE_CONSOLE_REVOKE, (rt, id) => rt.revoke(str(id)));
  handle(IPC_CHANNELS.REMOTE_CONSOLE_REVOKE_ALL, rt => rt.revokeAll());
  handle(IPC_CHANNELS.REMOTE_CONSOLE_RENAME, (rt, id, name) => rt.rename(str(id), str(name)));
  handle(IPC_CHANNELS.REMOTE_CONSOLE_DISMISS_ORIGIN, rt => rt.dismissRejectedOrigin());

  // The renderer's answer to a snapshot/modes request. The runtime matches it
  // on `reqId` and ignores anything stale or unknown. The same window gate as
  // the invokes: a snapshot reply IS what the phone renders as the pane's
  // screen, so only one of wmux's own windows may supply one — the runtime's
  // `handleRendererReply` takes no sender and cannot check this itself.
  ipcMain.on(IPC_CHANNELS.REMOTE_RENDERER_REPLY, (event, reqId: unknown, result: RemoteSnapshotResult | RemoteModesResult) => {
    if (!BrowserWindow.fromWebContents(event.sender)) return;
    if (typeof reqId !== 'string') return;
    getRemoteConsole()?.handleRendererReply(reqId, result);
  });
}

export function setupAgentPtyForwarding(surfaceId: string, window: BrowserWindow): void {
  ownSurface(surfaceId as SurfaceId, window.webContents);
  // Same batching as the PTY_CREATE forwarder — agent panes are the panes most
  // likely to stream hard, so they need it most.
  const flow = startFlowControl(surfaceId, window.webContents);
  const batcher = createPtyDataBatcher((data) => {
    if (window && !window.isDestroyed()) {
      window.webContents.send(IPC_CHANNELS.PTY_DATA, surfaceId, data);
      flow.sent(data.length);
    }
    // Remote Console (#254) — MANDATORY here too: agent panes are the ones a
    // phone most wants to watch, and they never pass through PTY_CREATE.
    remoteTaps.deliver(surfaceId, data);
  });
  bindRemoteSurface(surfaceId, window.webContents);
  const unsubData = ptyManager.onData(surfaceId as SurfaceId, (data) => batcher.push(data));
  const pid = ptyManager.getPid(surfaceId as SurfaceId);
  const unsubExit = ptyManager.onExit(surfaceId as SurfaceId, (code) => {
    if (surfaceTakenOver(surfaceId as SurfaceId, pid)) {
      batcher.dispose();
      stopFlowControl(surfaceId, flow);
      unsubData();
      unsubExit();
      return;
    }
    batcher.flush();
    batcher.dispose();
    stopFlowControl(surfaceId, flow);
    remoteTaps.exit(surfaceId, code);
    unbindRemoteSurface(surfaceId);
    if (window && !window.isDestroyed()) {
      window.webContents.send(IPC_CHANNELS.PTY_EXIT, surfaceId, code);
    }
    // Clean up listeners when PTY exits
    unsubData();
    unsubExit();
  });
}

export { ptyManager, cdpBridge, agentManager };
