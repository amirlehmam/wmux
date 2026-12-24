import { contextBridge, ipcRenderer, webUtils } from 'electron';
import * as os from 'os';
import { IPC_CHANNELS, type InsertionResult, type NotificationSoundPickResult, type UpdateTriggerResult,
  type KeepAwakeMode, type KeepAwakeState, type AppLockResult, type AppLockState, type SessionSaveRequest,
  type WorktreeCloseMode, type WorktreeInspectResult, type WorktreeRemoveResult,
  type AgentViewerBridge, type AgentViewerEvent, type AgentInventory,
  type ExplorerConflictAction, type ExplorerListError, type ExplorerTransferProgress, type ExplorerTransferStart, type SplitNode,
} from '../shared/types';
import { createIdDispatcher } from '../shared/id-dispatcher';
import type { BrowserHistory } from '../shared/browser-history';
import type { BrowserMenuAction, BrowserMenuItem } from '../shared/browser-context-menu';
import type { DictationBridge, DictationCommand, DictationState } from '../shared/dictation';
import type { GuestKey } from '../shared/guest-key';
import type { TerminalHistoryBridge, TerminalHistoryState } from '../shared/terminal-history';
import type {
  RemoteConsoleBridge,
  RemoteConsoleStatus,
  RemoteRendererRequest,
} from '../shared/remote-console-config';

const remoteConsole: RemoteConsoleBridge = {
  getState: () => ipcRenderer.invoke(IPC_CHANNELS.REMOTE_CONSOLE_GET_STATE),
  setConfig: (raw) => ipcRenderer.invoke(IPC_CHANNELS.REMOTE_CONSOLE_SET_CONFIG, raw),
  pairStart: (o) => ipcRenderer.invoke(IPC_CHANNELS.REMOTE_CONSOLE_PAIR_START, o),
  pairCancel: () => ipcRenderer.invoke(IPC_CHANNELS.REMOTE_CONSOLE_PAIR_CANCEL),
  revoke: (id) => ipcRenderer.invoke(IPC_CHANNELS.REMOTE_CONSOLE_REVOKE, id),
  revokeAll: () => ipcRenderer.invoke(IPC_CHANNELS.REMOTE_CONSOLE_REVOKE_ALL),
  rename: (id, name) => ipcRenderer.invoke(IPC_CHANNELS.REMOTE_CONSOLE_RENAME, id, name),
  dismissRejectedOrigin: () => ipcRenderer.invoke(IPC_CHANNELS.REMOTE_CONSOLE_DISMISS_ORIGIN),
  onState: (cb) => {
    const handler = (_event: Electron.IpcRendererEvent, status: RemoteConsoleStatus) => cb(status);
    ipcRenderer.on(IPC_CHANNELS.REMOTE_CONSOLE_STATE, handler);
    return () => { ipcRenderer.removeListener(IPC_CHANNELS.REMOTE_CONSOLE_STATE, handler); };
  },
  onRendererRequest: (cb) => {
    const handler = (_event: Electron.IpcRendererEvent, req: RemoteRendererRequest) => cb(req);
    ipcRenderer.on(IPC_CHANNELS.REMOTE_RENDERER_REQUEST, handler);
    return () => { ipcRenderer.removeListener(IPC_CHANNELS.REMOTE_RENDERER_REQUEST, handler); };
  },
  replyRenderer: (reqId, result) => ipcRenderer.send(IPC_CHANNELS.REMOTE_RENDERER_REPLY, reqId, result),
};

const terminalHistory: TerminalHistoryBridge = {
  getState: () => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_HISTORY_GET_STATE),
  setEnabled: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_HISTORY_SET_ENABLED, enabled),
  getBinding: (surface) => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_HISTORY_BINDING, surface),
  read: (surface, binding) => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_HISTORY_READ, surface, binding),
  checkpoint: (surface, binding, revision, record) =>
    ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_HISTORY_CHECKPOINT, surface, binding, revision, record),
  onState: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, state: TerminalHistoryState) => callback(state);
    ipcRenderer.on(IPC_CHANNELS.TERMINAL_HISTORY_STATE, handler);
    return () => { ipcRenderer.removeListener(IPC_CHANNELS.TERMINAL_HISTORY_STATE, handler); };
  },
};

const ptyData = createIdDispatcher<string>((handler) => {
  const listener = (_event: Electron.IpcRendererEvent, ptyId: string, data: string) => handler(ptyId, data);
  ipcRenderer.on(IPC_CHANNELS.PTY_DATA, listener);
  return () => ipcRenderer.removeListener(IPC_CHANNELS.PTY_DATA, listener);
});
const ptyExit = createIdDispatcher<number>((handler) => {
  const listener = (_event: Electron.IpcRendererEvent, ptyId: string, code: number) => handler(ptyId, code);
  ipcRenderer.on(IPC_CHANNELS.PTY_EXIT, listener);
  return () => ipcRenderer.removeListener(IPC_CHANNELS.PTY_EXIT, listener);
});

contextBridge.exposeInMainWorld('wmux', {
  dictation: {
    command: (command: DictationCommand) => ipcRenderer.invoke(IPC_CHANNELS.DICTATION_COMMAND, command),
    onState: (callback: (state: DictationState) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, state: DictationState) => callback(state);
      ipcRenderer.on(IPC_CHANNELS.DICTATION_STATE, handler);
      return () => { ipcRenderer.removeListener(IPC_CHANNELS.DICTATION_STATE, handler); };
    },
  } satisfies DictationBridge,
  terminalHistory,
  pty: {
    create: (options: { shell: string; cwd: string; env: Record<string, string>; surfaceId?: string; startupCommands?: string[]; cols?: number; rows?: number; conptyInheritCursor?: boolean }) =>
      ipcRenderer.invoke(IPC_CHANNELS.PTY_CREATE, options) as Promise<{ id: string; shell: string; launchShell: string; startupCommandsConsumed?: boolean; reused: boolean; shellFallbackFrom?: string }>,
    write: (id: string, data: string) =>
      ipcRenderer.send(IPC_CHANNELS.PTY_WRITE, id, data),
    resize: (id: string, cols: number, rows: number) =>
      ipcRenderer.send(IPC_CHANNELS.PTY_RESIZE, id, cols, rows),
    // ConPTY's own screen copy, cleared alongside xterm's (#434).
    clear: (id: string) =>
      ipcRenderer.send(IPC_CHANNELS.PTY_CLEAR, id),
    kill: (id: string) =>
      ipcRenderer.send(IPC_CHANNELS.PTY_KILL, id),
    // Stops every shell in the tree without closing its surfaces (#504).
    sleep: (tree: SplitNode) =>
      ipcRenderer.invoke(IPC_CHANNELS.PTY_SLEEP, tree) as Promise<SplitNode>,
    has: (id: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.PTY_HAS, id),
    // One channel listener each, dispatching by surface id (#484): with one
    // listener per terminal, every batch of every pane ran N handlers.
    onData: (id: string, callback: (data: string) => void) => ptyData.subscribe(id, callback),
    onExit: (id: string, callback: (code: number) => void) => ptyExit.subscribe(id, callback),
    // How much of a surface's output xterm has parsed (flow control, #484).
    ack: (id: string, chars: number) => ipcRenderer.send(IPC_CHANNELS.PTY_ACK, id, chars),
  },
  system: {
    platform: 'win32' as const,
    // Home directory, read once at preload time. Exposed as a plain string
    // rather than an IPC round-trip because the markdown path chip (issue #116)
    // needs it during render to shorten `C:\Users\me\notes.md` → `~\notes.md`.
    homeDir: os.homedir(),
    // `os.release()` verbatim (e.g. '10.0.26200'), read once at preload time.
    // The renderer needs the Windows build number to hand xterm its ConPTY
    // compatibility block at Terminal-construction time — an async IPC answer
    // would arrive after the terminal already existed. See utils/windows-pty.ts.
    osRelease: os.release(),
    getShells: () => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_GET_SHELLS),
    getFonts: () => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_GET_FONTS) as Promise<string[]>,
    openExternal: (url: string) => ipcRenderer.send(IPC_CHANNELS.SYSTEM_OPEN_EXTERNAL, url),
    getVersion: () => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_GET_VERSION),
    toggleDevTools: () => ipcRenderer.send('toggle-devtools'),
    zoom: (deltaY: number) => ipcRenderer.send(IPC_CHANNELS.WINDOW_ZOOM, deltaY),
    resetZoom: () => ipcRenderer.send(IPC_CHANNELS.WINDOW_ZOOM_RESET),
    pickFolder: () => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_PICK_FOLDER),
    // Restart Explorer with its icon cache cleared (issues #137/#226). Main
    // puts up the confirm itself — the dialog names the cost (File Explorer
    // windows close) and the renderer cannot be trusted to have said it.
    refreshIconCache: (): Promise<{ ran: boolean }> =>
      ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_REFRESH_ICON_CACHE),
    // True exactly once per process, on the first launch after an update that
    // changed the app icon — the renderer turns it into a bell notification.
    takeIconChangeNotice: (): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_TAKE_ICON_CHANGE_NOTICE),
    // The "Open in wmux" Explorer verb (HKCU).
    getContextMenu: () => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_GET_CONTEXT_MENU) as Promise<boolean>,
    setContextMenu: (enabled: boolean, label?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_SET_CONTEXT_MENU, enabled, label) as Promise<{
        ok: boolean; enabled: boolean; error?: string;
      }>,
    getShouldUseDarkColors: () => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_GET_SHOULD_USE_DARK_COLORS) as Promise<boolean>,
    onNativeThemeUpdated: (callback: (shouldUseDarkColors: boolean) => void) => {
      const handler = (_event: any, shouldUseDarkColors: boolean) => callback(shouldUseDarkColors);
      ipcRenderer.on(IPC_CHANNELS.SYSTEM_NATIVE_THEME_UPDATED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SYSTEM_NATIVE_THEME_UPDATED, handler);
    },
  },
  config: {
    getTheme: (name?: string) => ipcRenderer.invoke(IPC_CHANNELS.CONFIG_GET_THEME, name),
    getThemeList: () => ipcRenderer.invoke(IPC_CHANNELS.CONFIG_GET_THEME_LIST),
    importWindowsTerminal: () => ipcRenderer.invoke(IPC_CHANNELS.CONFIG_IMPORT_WT),
    importGhostty: () => ipcRenderer.invoke(IPC_CHANNELS.CONFIG_IMPORT_GHOSTTY),
    getProjectProfiles: (cwd: string) => ipcRenderer.invoke('config:getProjectProfiles', cwd),
    importWindowsTerminalProfiles: () => ipcRenderer.invoke('config:importWindowsTerminalProfiles'),
    getUserConfig: () => ipcRenderer.invoke(IPC_CHANNELS.CONFIG_GET_USER_CONFIG),
    reloadUserConfig: () => ipcRenderer.invoke(IPC_CHANNELS.CONFIG_RELOAD_USER_CONFIG),
    getUserConfigPath: () => ipcRenderer.invoke('config:getUserConfigPath'),
    onUserConfigUpdated: (callback: (cfg: any) => void) => {
      const handler = (_event: any, cfg: any) => callback(cfg);
      ipcRenderer.on(IPC_CHANNELS.CONFIG_USER_CONFIG_UPDATED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CONFIG_USER_CONFIG_UPDATED, handler);
    },
  },
  metadata: {
    onUpdate: (callback: (command: any) => void) => {
      const handler = (_event: any, cmd: any) => callback(cmd);
      ipcRenderer.on(IPC_CHANNELS.METADATA_UPDATE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.METADATA_UPDATE, handler);
    },
  },
  notification: {
    fire: (data: { surfaceId: string; text: string; title?: string }) =>
      ipcRenderer.send(IPC_CHANNELS.NOTIFICATION_FIRE, data),
    pickSound: () => ipcRenderer.invoke(IPC_CHANNELS.NOTIFICATION_SOUND_PICK) as Promise<NotificationSoundPickResult>,
    getCustomSoundDataUrl: (extension: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.NOTIFICATION_SOUND_GET, extension) as Promise<string | null>,
    onFocusSurface: (callback: (surfaceId: string) => void) => {
      const handler = (_event: any, surfaceId: string) => callback(surfaceId);
      ipcRenderer.on('notification:focus-surface', handler);
      return () => ipcRenderer.removeListener('notification:focus-surface', handler);
    },
    onPlaySound: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on('notification:play-sound', handler);
      return () => ipcRenderer.removeListener('notification:play-sound', handler);
    },
  },
  browser: {
    navigate: (surfaceId: string, url: string) => {
      // Dispatch a custom event that BrowserPane listens for
      window.dispatchEvent(new CustomEvent('wmux:browser-navigate', { detail: { url, surfaceId: surfaceId || undefined } }));
    },
    /** The webview's back/forward stack, to persist it (#315). Null for a guest this window does not host. */
    getHistory: (webContentsId: number): Promise<BrowserHistory | null> =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_GET_HISTORY, webContentsId),
    focusDevTools: (webContentsId: number): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_FOCUS_DEVTOOLS, webContentsId),
    /** Shortcut-shaped keys pressed inside a browser pane's page. See webview-guest-keys.ts. */
    onGuestKey: (cb: (webContentsId: number, key: GuestKey) => void) => {
      const handler = (_event: unknown, webContentsId: number, key: GuestKey) => cb(webContentsId, key);
      ipcRenderer.on(IPC_CHANNELS.BROWSER_GUEST_KEY, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.BROWSER_GUEST_KEY, handler);
    },
    /** Pop the right-click menu (#439); answers the chosen action or null. See shared/browser-context-menu.ts. */
    showContextMenu: (items: BrowserMenuItem[]): Promise<BrowserMenuAction | null> =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_CONTEXT_MENU, items),
    /** The menu's Copy image: main copies at the guest's last right-click. See copyGuestImage. */
    copyImage: (webContentsId: number): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_COPY_IMAGE, webContentsId),
    /**
     * A guest asked to open a link in a new tab (Ctrl+click or middle-click).
     * Every pane hears it; the one hosting `webContentsId` acts on it.
     */
    onOpenInNewTab: (callback: (webContentsId: number, url: string) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, webContentsId: unknown, url: unknown) => {
        if (typeof webContentsId === 'number' && typeof url === 'string') callback(webContentsId, url);
      };
      ipcRenderer.on(IPC_CHANNELS.BROWSER_OPEN_IN_NEW_TAB, handler);
      return () => { ipcRenderer.removeListener(IPC_CHANNELS.BROWSER_OPEN_IN_NEW_TAB, handler); };
    },
  },
  agent: {
    list: (workspaceId?: string) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_LIST, workspaceId),
    status: (agentId: string) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_STATUS, agentId),
    onUpdate: (callback: (agent: any) => void) => {
      const handler = (_event: any, agent: any) => callback(agent);
      ipcRenderer.on(IPC_CHANNELS.AGENT_UPDATE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.AGENT_UPDATE, handler);
    },
  },
  remote: {
    /**
     * What should Ctrl+V type into this surface? Main reads its own
     * clipboard, uploads to the remote host if the pane is inside ssh, and
     * returns the finished text.
     */
    resolvePaste: (surfaceId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.REMOTE_RESOLVE_PASTE, surfaceId) as Promise<InsertionResult>,
    /**
     * Same, for files dropped on the pane. Resolve paths here, while the
     * original DOM File objects are still available. Accepting path strings
     * from the renderer would turn this into an arbitrary local-file upload
     * capability if renderer content were ever compromised.
     */
    resolveDrop: (surfaceId: string, files: File[], invert: boolean) => {
      const localPaths: string[] = [];
      if (Array.isArray(files)) {
        for (const file of files) {
          try {
            const localPath = webUtils.getPathForFile(file);
            if (localPath) localPaths.push(localPath);
          } catch {
            // A forged value is not a dropped File and grants no path.
          }
        }
      }
      return ipcRenderer.invoke(
        IPC_CHANNELS.REMOTE_RESOLVE_DROP,
        surfaceId,
        localPaths,
        Boolean(invert),
      ) as Promise<InsertionResult>;
    },
  },
  clipboard: {
    // No pasteImage/readFiles since 1.12.0: reading the clipboard for a paste
    // is main's job now (remote.resolvePaste), because only main can act on what it
    // finds. These remain for copy and older renderer call sites.
    writeText: (text: string) => ipcRenderer.invoke('clipboard:write-text', text),
    readText: () => ipcRenderer.invoke('clipboard:read-text') as Promise<string>,
  },
  shell: {
    // Resolve a dropped File to its real filesystem path. Electron 33 removed
    // File.path, so the renderer can no longer read it directly — webUtils
    // (preload-only) is the supported replacement. Used by terminal drag-and-drop
    // (issue #33).
    getPathForFile: (file: File): string => {
      try {
        return webUtils.getPathForFile(file);
      } catch {
        return '';
      }
    },
  },
  // What wmux may write into ~/.claude and ~/.config/opencode (issue #132).
  // Separate from `settings` because setting it has side effects on disk.
  integration: {
    get: (): Promise<unknown> => ipcRenderer.invoke('integration:get'),
    set: (partial: unknown): Promise<unknown> => ipcRenderer.invoke('integration:set', partial),
  },
  settings: {
    // Synchronous read so the renderer store can hydrate at module-load time.
    getAllSync: (): Record<string, unknown> => {
      try {
        return ipcRenderer.sendSync('settings:get-all-sync') ?? {};
      } catch {
        return {};
      }
    },
    set: (key: string, value: unknown) => ipcRenderer.send('settings:set', key, value),
    // OS display-language list (issue #114) — synchronous for the same reason as
    // getAllSync: first-launch language detection runs at store-creation time.
    getPreferredLanguagesSync: (): string[] => {
      try {
        const langs = ipcRenderer.sendSync('system:get-preferred-languages-sync');
        return Array.isArray(langs) ? langs : [];
      } catch {
        return [];
      }
    },
    // Community translations from ~/.wmux/locales (issue #147). Synchronous:
    // the i18n registry is built at module load, before the store reads the
    // persisted language and validates it against the shipped language set.
    getUserLocalesSync: (): unknown => {
      try {
        return ipcRenderer.sendSync('locales:get-all-sync') ?? { locales: [], errors: [] };
      } catch {
        return { locales: [], errors: [] };
      }
    },
  },
  // Release notes, in the app (issue #211). Deliberately its own namespace
  // rather than a member of `update`: this answers "what changed", including in
  // versions already installed, and works fine when there is no update at all.
  // Takes only a refresh flag: no repo, URL or token, so a compromised renderer
  // cannot point it somewhere else.
  changelog: {
    get: (opts?: { refresh?: boolean }) => ipcRenderer.invoke(IPC_CHANNELS.CHANGELOG_GET, opts),
  },
  update: {
    getLatest: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_GET_LATEST),
    openRelease: (url: string) => ipcRenderer.send(IPC_CHANNELS.UPDATE_OPEN_RELEASE, url),
    onAvailable: (callback: (info: { version: string; url: string; body?: string; publishedAt?: string }) => void) => {
      const handler = (_event: any, info: any) => callback(info);
      ipcRenderer.on(IPC_CHANNELS.UPDATE_AVAILABLE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.UPDATE_AVAILABLE, handler);
    },
    // Issue #125 — download and install without leaving the app. Resolves
    // `handled: false` when this build can't self-update, which is the
    // renderer's cue to fall back to openRelease() — with `url` when main knows
    // which page that is. The shape is the shared UpdateTriggerResult so this
    // bridge cannot go on under-declaring what main returns.
    install: (): Promise<UpdateTriggerResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.UPDATE_INSTALL),
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_GET_STATE),
    onState: (callback: (state: { phase: string; version: string | null; percent: number; message?: string }) => void) => {
      const handler = (_event: any, state: any) => callback(state);
      ipcRenderer.on(IPC_CHANNELS.UPDATE_STATE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.UPDATE_STATE, handler);
    },
  },
  // GPU watchdog (issue #229): the renderer only REPORTS that frames have
  // stopped; main decides (focus + OS idle time) and does the restart.
  gpu: {
    reportStall: (report: { missed: number; stalledForMs: number }) =>
      ipcRenderer.send(IPC_CHANNELS.GPU_STALL, report),
    onRestarted: (callback: (info: { stalledForMs: number }) => void) => {
      const handler = (_event: any, info: any) => callback(info);
      ipcRenderer.on(IPC_CHANNELS.GPU_RESTARTED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.GPU_RESTARTED, handler);
    },
  },
  // Remote Console (#254): Settings → Remote, plus the renderer half of the
  // phone mirror (snapshot/modes requests main sends to the window that hosts
  // a surface's xterm). Every mint of a credential starts here, from a click.
  remoteConsole,
  hook: {
    onEvent: (callback: (event: any) => void) => {
      const handler = (_event: any, data: any) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.HOOK_EVENT, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.HOOK_EVENT, handler);
    },
  },
  claudeActivity: {
    onUpdate: (callback: (data: any) => void) => {
      const handler = (_event: any, data: any) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_ACTIVITY, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_ACTIVITY, handler);
    },
  },
  // Declared agent run state — blocked / working / idle (issue #128).
  agentState: {
    onUpdate: (callback: (data: any) => void) => {
      const handler = (_event: any, data: any) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.AGENT_STATE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.AGENT_STATE, handler);
    },
    // The back-channel: answer a blocked pane without switching to it. Returns
    // { ok } — a refusal (the pane stopped asking, the choice is gone) is a
    // normal outcome the UI reports, not an exception.
    answer: (surfaceId: string, choiceId: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_ANSWER, surfaceId, choiceId),
    // Read-only seed for onUpdate, which is delta-only (see App.tsx).
    list: (): Promise<any[]> => ipcRenderer.invoke(IPC_CHANNELS.AGENT_STATE_LIST),
  },
  awake: {
    getState: (): Promise<KeepAwakeState> => ipcRenderer.invoke(IPC_CHANNELS.AWAKE_GET_STATE),
    setMode: (mode: KeepAwakeMode): Promise<KeepAwakeState> => ipcRenderer.invoke(IPC_CHANNELS.AWAKE_SET_MODE, mode),
    setPreventDisplaySleep: (prevent: boolean): Promise<KeepAwakeState> =>
      ipcRenderer.invoke(IPC_CHANNELS.AWAKE_SET_PREVENT_DISPLAY_SLEEP, prevent),
    onStateChange: (callback: (state: KeepAwakeState) => void) => {
      const handler = (_event: any, state: KeepAwakeState) => callback(state);
      ipcRenderer.on(IPC_CHANNELS.AWAKE_STATE_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.AWAKE_STATE_CHANGED, handler);
    },
  },
  // The password that opens wmux (#473). Main owns the state (app-lock.ts);
  // a password travels in the one call that needs it and is never echoed back.
  appLock: {
    getState: (): Promise<AppLockState> => ipcRenderer.invoke(IPC_CHANNELS.APP_LOCK_GET_STATE),
    unlock: (password: string): Promise<AppLockResult> => ipcRenderer.invoke(IPC_CHANNELS.APP_LOCK_UNLOCK, password),
    lock: (): Promise<AppLockResult> => ipcRenderer.invoke(IPC_CHANNELS.APP_LOCK_LOCK),
    setPassword: (current: string | null, next: string): Promise<AppLockResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.APP_LOCK_SET_PASSWORD, current, next),
    removePassword: (current: string): Promise<AppLockResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.APP_LOCK_REMOVE_PASSWORD, current),
    onStateChange: (callback: (state: AppLockState) => void) => {
      const handler = (_event: any, state: AppLockState) => callback(state);
      ipcRenderer.on(IPC_CHANNELS.APP_LOCK_STATE_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.APP_LOCK_STATE_CHANGED, handler);
    },
  },
  // Which agent each surface runs. Carries the derived KIND only; the command
  // line it came from never leaves the main process (see index.ts).
  agentIdentity: {
    onUpdate: (callback: (data: any) => void) => {
      const handler = (_event: any, data: any) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.AGENT_IDENTITY, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.AGENT_IDENTITY, handler);
    },
    list: (): Promise<any[]> => ipcRenderer.invoke(IPC_CHANNELS.AGENT_IDENTITY_LIST),
  },
  // Screen detection. The renderer owns the loop (that is where the xterm
  // buffer is) and reports its VERDICT here; the screen text never crosses.
  agentDetection: {
    report: (surfaceId: string, result: unknown): void =>
      ipcRenderer.send(IPC_CHANNELS.AGENT_DETECTION, surfaceId, result),
    manifests: (): Promise<{ manifests: unknown[]; warnings: string[] }> =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_DETECTION_MANIFESTS),
  },
  orchestration: {
    onUpdate: (callback: (state: any) => void) => {
      const handler = (_event: any, state: any) => callback(state);
      ipcRenderer.on(IPC_CHANNELS.ORCHESTRATION_UPDATE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.ORCHESTRATION_UPDATE, handler);
    },
    onClear: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on(IPC_CHANNELS.ORCHESTRATION_CLEAR, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.ORCHESTRATION_CLEAR, handler);
    },
  },
  // Workspace manifests (#284): takes nothing — the path comes from a native
  // picker in main, so a renderer cannot point it at a file of its choosing.
  workspaceFile: {
    open: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_FILE_OPEN),
  },
  session: {
    save: (session: any) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_SAVE_NAMED, session),
    load: (name: string) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_LOAD_NAMED, name),
    loadStartupFallback: (name: string): Promise<import('../shared/types').SavedSession | null> =>
      ipcRenderer.invoke(IPC_CHANNELS.SESSION_LOAD_STARTUP_FALLBACK, name),
    list: () => ipcRenderer.invoke(IPC_CHANNELS.SESSION_LIST_NAMED),
    delete: (name: string) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_DELETE_NAMED, name),
    loadAuto: () => ipcRenderer.invoke(IPC_CHANNELS.SESSION_LOAD_AUTO),
    onAutoSaveRequest: (callback: (request?: SessionSaveRequest) => void) => {
      const handler = (_event: unknown, request?: SessionSaveRequest) => callback(request);
      ipcRenderer.on(IPC_CHANNELS.SESSION_REQUEST, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SESSION_REQUEST, handler);
    },
    pushAutoSave: (data: any, token?: string) => ipcRenderer.send(IPC_CHANNELS.SESSION_SAVE, data, token),
    historyDone: (token: string, success: boolean) => ipcRenderer.send(IPC_CHANNELS.SESSION_HISTORY_DONE, token, success),
  },
  markdown: {
    // Manual "open markdown file" entry point (issue #54): native file picker +
    // guarded read in the main process. Returns { filePath, content } | { canceled } | { error }.
    openFile: () => ipcRenderer.invoke(IPC_CHANNELS.MARKDOWN_OPEN_FILE),
    // Path-aware surfaces (issue #116). readFile backs "reload from disk" and
    // drag-and-drop onto a markdown pane; reveal/openInApp are the read-only
    // shell actions on the backing file. All three re-apply the main-process
    // guards — the path travels renderer→main and is never trusted.
    readFile: (filePath: string) => ipcRenderer.invoke(IPC_CHANNELS.MARKDOWN_READ_FILE, filePath),
    reveal: (filePath: string) => ipcRenderer.invoke(IPC_CHANNELS.MARKDOWN_REVEAL, filePath),
    openInApp: (filePath: string) => ipcRenderer.invoke(IPC_CHANNELS.MARKDOWN_OPEN_IN_APP, filePath),
    // Edit & save (issue #116, F3). saveFile writes in place and is refused
    // unless the path is in this window's grant set; saveAs shows a native
    // dialog, which is both the write target and the consent that mints the
    // grant. statFile is the cheap "did it change under me?" re-check.
    statFile: (filePath: string) => ipcRenderer.invoke(IPC_CHANNELS.MARKDOWN_STAT_FILE, filePath),
    saveFile: (filePath: string, content: string, expectedMtimeMs?: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.MARKDOWN_SAVE_FILE, filePath, content, expectedMtimeMs),
    saveAs: (content: string, suggestedName?: string, defaultDir?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.MARKDOWN_SAVE_AS, content, suggestedName, defaultDir),
    // A local image the document names (#380). `documentPath` is only the base
    // a relative src resolves against (null for a pathless surface); main
    // re-checks the image's type and bytes whatever it is given.
    readImage: (documentPath: string | null, src: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.MARKDOWN_READ_IMAGE, documentPath, src),
  },
  /**
   * Skills and MCP servers the agents would load (#492), read-only. Takes a
   * surface, never a folder: main reads the project level for the folder its
   * explorer gate gives that surface, and the user level always.
   */
  agentInventory: {
    get: (surfaceId?: string | null) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_INVENTORY_GET, surfaceId ?? null) as Promise<AgentInventory>,
  },
  explorer: {
    // The renderer sends a surfaceId and a RELATIVE path — never an absolute
    // one. Main derives the root itself; a renderer-supplied root would not be
    // a jail, since a compromised renderer would simply pass 'C:\\'.
    listDir: (surfaceId: string, relPath: string, opts?: { showHidden?: boolean }) =>
      ipcRenderer.invoke(IPC_CHANNELS.EXPLORER_LIST_DIR, surfaceId, relPath, opts),
    // Shell actions on a listed entry. Not the `markdown.*` pair: those are
    // gated on the markdown extension whitelist and silently reject every
    // ordinary source file the tree offers.
    reveal: (surfaceId: string, relPath: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.EXPLORER_REVEAL, surfaceId, relPath),
    openInApp: (surfaceId: string, relPath: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.EXPLORER_OPEN_IN_APP, surfaceId, relPath),
    // Per-file change counts for the tree's +N/-N column. A surfaceId only —
    // main derives the root and calls the same diff provider the DiffPane uses.
    // `poll` marks the column's own timer: on an ssh workspace such a call
    // queues behind a person's clicks (exec-gate.ts). Omitted, it is a click.
    diffStats: (surfaceId: string, poll?: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.EXPLORER_DIFF_STATS, surfaceId, poll),
    // The jailed markdown read, which is the one that mints a write grant.
    // `markdown.readFile` below takes an absolute path and mints nothing.
    readMarkdown: (surfaceId: string, relPath: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.EXPLORER_READ_MARKDOWN, surfaceId, relPath),
    // An exception to the rule above: it takes the path as PRINTED, and
    // main jails it (see terminal-file-link.ts).
    resolveTerminalLink: (surfaceId: string, text: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_RESOLVE_FILE_LINK, surfaceId, text),
    // A pane's own OSC 7 cwd report (#378), forwarded RAW: main decides what
    // it means. Resolves to the accepted Windows path, or null.
    reportOsc7: (surfaceId: string, data: string): Promise<string | null> =>
      ipcRenderer.invoke(IPC_CHANNELS.EXPLORER_REPORT_OSC7, surfaceId, data),
    // Copy files dropped on the explorer into one of its folders. `destRelPath` is
    // RELATIVE to the pane's root ('' = the root itself). The files are real
    // File objects: only the preload can turn one into a path (webUtils), and a
    // renderer that could pass its own path strings would have a way to send any
    // file of this machine anywhere the explorer reaches. Resolves at once with a
    // job id (or the reason nothing started); the copy itself reports through
    // `onTransferProgress`.
    // Dragging an entry OUT of the tree. A surface and a RELATIVE path: main resolves it through the jail (a
    // Windows or WSL entry, dragged by the OS from where it is) or fetches it from the host first (an ssh
    // file, dragged from a temp copy once it has been fetched).
    drag: {
      start: (surfaceId: string, relPath: string): void =>
        ipcRenderer.send(IPC_CHANNELS.EXPLORER_DRAG_START, surfaceId, relPath),
      // The button was let go: a file still being fetched for this drag is no longer waited for.
      release: (): void => ipcRenderer.send(IPC_CHANNELS.EXPLORER_DRAG_RELEASE),
    },
    // "Download to…" for an ssh file: main asks for the folder in the system's own dialog. Resolves with
    // `{ started: true }`, `{ canceled: true }` (the dialog was closed) or the reason nothing started.
    download: (surfaceId: string, relPath: string): Promise<{ started: true } | { canceled: true } | ExplorerListError> =>
      ipcRenderer.invoke(IPC_CHANNELS.EXPLORER_DOWNLOAD, surfaceId, relPath),
    transfer: {
      start: (surfaceId: string, destRelPath: string, files: File[]): Promise<ExplorerTransferStart> => {
        const paths: string[] = [];
        let unreadable = 0;
        for (const file of Array.isArray(files) ? files : []) {
          try {
            const localPath = webUtils.getPathForFile(file);
            if (localPath) paths.push(localPath);
            else unreadable++;
          } catch {
            // Not a dropped File: it names no path.
            unreadable++;
          }
        }
        // An item with no path is one Windows made up for the drop (the contents of an opened zip, an
        // attachment): it is not a file on disk, so it is counted and reported, never silently left out.
        return ipcRenderer.invoke(IPC_CHANNELS.EXPLORER_TRANSFER_START, surfaceId, destRelPath, paths, unreadable);
      },
      cancel: (jobId: string): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.EXPLORER_TRANSFER_CANCEL, jobId),
      resolve: (jobId: string, action: ExplorerConflictAction, applyToAll: boolean): Promise<boolean> =>
        ipcRenderer.invoke(IPC_CHANNELS.EXPLORER_TRANSFER_RESOLVE, jobId, action, applyToAll),
      onProgress: (callback: (progress: ExplorerTransferProgress) => void): (() => void) => {
        const handler = (_event: Electron.IpcRendererEvent, progress: ExplorerTransferProgress) => callback(progress);
        ipcRenderer.on(IPC_CHANNELS.EXPLORER_TRANSFER_PROGRESS, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.EXPLORER_TRANSFER_PROGRESS, handler);
      },
    },
  },
  code: {
    // Same rule as `explorer` above: a surfaceId and a RELATIVE path, never an
    // absolute one. Reads are jailed to the pane's folder, which is what stands
    // in for the extension whitelist markdown reads are gated on.
    readFile: (surfaceId: string, relPath: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.CODE_READ_FILE, surfaceId, relPath),
    // Save. `expectedMtimeMs` is the mtime the buffer was READ at, not the time
    // of the save — main refuses the write if the file moved underneath it,
    // which next to a working agent is a routine outcome rather than an edge
    // case. Omitting it does not "force" the write, it removes the only thing
    // standing between two writers and a silent data loss.
    writeFile: (surfaceId: string, relPath: string, content: string, expectedMtimeMs?: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.CODE_WRITE_FILE, surfaceId, relPath, content, expectedMtimeMs),
  },
  diff: {
    // `surfaceId` is the Diff tab's own. When its workspace lives on a remote host
    // main ignores `cwd` and runs git there against the registered
    // checkout, and answers `{ error, code }` when it cannot be reached.
    // `poll` marks the tab's own timer: on an ssh workspace such a call queues
    // behind a person's clicks (exec-gate.ts). Omitted, it is a click.
    getFiles: (cwd: string, baseRef?: string, surfaceId?: string, poll?: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.DIFF_GET_FILES, cwd, baseRef, surfaceId, poll),
    getFileDiff: (cwd: string, file: string, baseRef?: string, surfaceId?: string, poll?: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.DIFF_GET_DIFF, cwd, file, baseRef, surfaceId, poll),
    onUpdate: (callback: (data: { file?: string }) => void) => {
      const handler = (_event: any, data: any) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.DIFF_UPDATE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.DIFF_UPDATE, handler);
    },
  },
  ssh: {
    // The window closed `workspaceId`: main forgets its ssh target (and ends that host's worker if no other
    // workspace uses it). One-way.
    workspaceClosed: (workspaceId: string): void => ipcRenderer.send(IPC_CHANNELS.SSH_WORKSPACE_CLOSED, workspaceId),
  },
  // The window's layout, sent on every change so main answers list calls
  // without waiting on this thread (#484). One-way, and main validates it.
  topology: {
    publish: (json: string): void => ipcRenderer.send(IPC_CHANNELS.TOPOLOGY_PUBLISH, json),
  },
  workspace: {
    // The window shows `workspaceId` now (`folder`: its folder, when that is on a WSL share). Main starts
    // the persistent worker of its ssh target, or of the folder's WSL distro, if the window is on screen,
    // and does nothing otherwise (exec-warm.ts). One-way: there is no answer to wait for.
    warm: (workspaceId: string, folder?: string): void => ipcRenderer.send(IPC_CHANNELS.WORKSPACE_WARM, workspaceId, folder),
  },
  // The project Git view (#362). One read-only request shape, validated in
  // main; the renderer never names a git sub-command or an argument.
  git: {
    view: (request: unknown) => ipcRenderer.invoke(IPC_CHANNELS.GIT_VIEW, request),
  },
  cdp: {
    attach: (webContentsId: number, surfaceId?: string | null, workspaceId?: string | null) =>
      ipcRenderer.send(IPC_CHANNELS.CDP_ATTACH, webContentsId, surfaceId, workspaceId),
    detach: (webContentsId?: number) => ipcRenderer.send(IPC_CHANNELS.CDP_DETACH, webContentsId),
  },
  // Which engine backs a browser surface, and the setup flow for the one that
  // needs an external binary. Separate from `cdp` above: those verbs act on a
  // surface's engine, these change it.
  agentViewer: {
    attach: (surfaceId, token) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_VIEWER_ATTACH, surfaceId, token),
    reconnect: (surfaceId, previousToken, token) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_VIEWER_RECONNECT, surfaceId, previousToken, token),
    reportFailure: (surfaceId, token, revision, failure) => ipcRenderer.send(IPC_CHANNELS.AGENT_VIEWER_FAILURE, surfaceId, token, revision, failure),
    detach: (surfaceId, token) => ipcRenderer.send(IPC_CHANNELS.AGENT_VIEWER_DETACH, surfaceId, token),
    ack: (surfaceId, token, id, drawn) => ipcRenderer.send(IPC_CHANNELS.AGENT_VIEWER_ACK, surfaceId, token, id, drawn),
    input: (surfaceId, token, revision, input) => ipcRenderer.send(IPC_CHANNELS.AGENT_VIEWER_INPUT, surfaceId, token, revision, input),
    action: (surfaceId, token, revision, action) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_VIEWER_ACTION, surfaceId, token, revision, action),
    onEvent: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, event: AgentViewerEvent) => callback(event);
      ipcRenderer.on(IPC_CHANNELS.AGENT_VIEWER_EVENT, handler);
      return () => { ipcRenderer.removeListener(IPC_CHANNELS.AGENT_VIEWER_EVENT, handler); };
    },
  } satisfies AgentViewerBridge,
  agentBrowser: {
    /** `{ installed, dashboardAvailable }` — asked whenever a pane enters agent mode. */
    status: (): Promise<{ installed: boolean; dashboardAvailable: boolean }> =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_BROWSER_STATUS),
    /**
     * Start this surface's session. `currentUrl` carries the page the <webview>
     * was showing so the flip is not a navigation back to nothing.
     * `{ installed: false }` is a normal answer, not a failure — it is the
     * renderer's cue to show the setup card.
     */
    enable: (
      surfaceId: string,
      currentUrl?: string,
    ): Promise<{ installed: boolean; dashboardUrl?: string; sessionName?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_BROWSER_ENABLE, surfaceId, currentUrl),
    /** Web teardown returns the URL; explicit restart skips readback and rejects a failed close so it can be retried. */
    disable: (surfaceId: string, forRestart?: boolean): Promise<{ url?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_BROWSER_DISABLE, surfaceId, forRestart),
    /** Open a terminal pane running the install, so its output is readable. */
    install: (): Promise<{ started: boolean }> =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENT_BROWSER_INSTALL),
  },
  window: {
    create: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_CREATE),
    close: (id: string) => ipcRenderer.send(IPC_CHANNELS.WINDOW_CLOSE, id),
    focus: (id: string) => ipcRenderer.send(IPC_CHANNELS.WINDOW_FOCUS, id),
    list: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_LIST),
    minimize: () => ipcRenderer.send(IPC_CHANNELS.WINDOW_MINIMIZE),
    maximize: () => ipcRenderer.send(IPC_CHANNELS.WINDOW_MAXIMIZE),
    isMaximized: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_IS_MAXIMIZED),
    isFocused: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_IS_FOCUSED),
    onFocusChange: (callback: (focused: boolean) => void) => {
      const handler = (_event: any, focused: boolean) => callback(focused);
      ipcRenderer.on(IPC_CHANNELS.WINDOW_FOCUS_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.WINDOW_FOCUS_CHANGED, handler);
    },
    // Windows taskbar progress (OSC 9;4 aggregate). value 0-1, or -1 to remove.
    setProgress: (value: number, mode?: string) =>
      ipcRenderer.send(IPC_CHANNELS.WINDOW_SET_PROGRESS, value, mode),
    // Taskbar flash when an agent starts waiting on you. Ignored by main when
    // this window already has focus.
    flash: (on: boolean) => ipcRenderer.send(IPC_CHANNELS.WINDOW_FLASH, on),
    // Window transparency (Win11 acrylic/mica backdrop).
    setBackdrop: (
      enabled: boolean,
      material: 'clear' | 'acrylic' | 'mica',
    ): Promise<{ needsRestart: boolean }> =>
      ipcRenderer.invoke(IPC_CHANNELS.WINDOW_SET_BACKDROP, enabled, material),
    supportsBackdrop: (): Promise<{ transparency: boolean; materials: boolean }> =>
      ipcRenderer.invoke(IPC_CHANNELS.WINDOW_SUPPORTS_BACKDROP),
    // For the renderer-drawn caption buttons a frameless window needs. Clear
    // mode is frameless, and entering or leaving it takes a new window, which
    // is what the restart banner's relaunch is for.
    closeSelf: () => ipcRenderer.send(IPC_CHANNELS.WINDOW_CLOSE_SELF),
    isFrameless: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_IS_FRAMELESS),
    // The native caption buttons (titleBarOverlay) are painted by the OS, so
    // they cannot read the theme's CSS: the renderer sends the colours.
    setTitleBarColors: (colors: { color: string; symbolColor: string }) =>
      ipcRenderer.send(IPC_CHANNELS.WINDOW_SET_TITLEBAR_COLORS, colors),
    relaunch: () => ipcRenderer.send(IPC_CHANNELS.WINDOW_RELAUNCH),
  },
  // Git worktree workspaces (#366). `remove` names a path and a mode and
  // nothing else: main reads the repository and branch from its own record of
  // what it created, so there is no "delete this branch" call to abuse.
  worktree: {
    create: (repoDir: string, branch: string, base?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_WORKTREE_CREATE, repoDir, branch, base),
    inspect: (worktreePath: string): Promise<WorktreeInspectResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_WORKTREE_INSPECT, worktreePath),
    remove: (worktreePath: string, mode: WorktreeCloseMode): Promise<WorktreeRemoveResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_WORKTREE_REMOVE, worktreePath, mode),
    probe: (dir: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_WORKTREE_PROBE, dir),
  },
});
