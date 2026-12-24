/**
 * Auto-save and restore of window state: the live `session.json` (written
 * atomically, #214), the named sessions, the version-change Auto-backups
 * (#113, #145) and the scheduled `Auto-save …` snapshots (#238).
 */
import fs from 'fs';
import { createHash } from 'crypto';
import path from 'path';
import { getAppDataDir } from '../shared/instance';
import type { BrowserHistory } from '../shared/browser-history';
import type { WorktreeMetadata } from '../shared/types';
import type { TerminalHistoryReference } from '../shared/terminal-history';
import { terminalSurfaceIds, withoutTerminalHistory } from './session-windows';
import { isTerminalHistoryReference } from './terminal-history';

const APPDATA_DIR = getAppDataDir();
const SESSIONS_DIR = path.join(APPDATA_DIR, 'sessions');
const SESSION_FILE = path.join(SESSIONS_DIR, 'session.json');
const VERSION_FILE = path.join(APPDATA_DIR, 'app-version.txt');
const SAVED_DIR = path.join(APPDATA_DIR, 'sessions', 'saved');
const LAST_SESSION_FILE = path.join(APPDATA_DIR, 'sessions', 'last-session.txt');

export interface SessionData {
  version: 1;
  windows: Array<{
    bounds: { x: number; y: number; width: number; height: number };
    maximized?: boolean; // restore full-size state on relaunch (issue #57)
    /** Main-stamped references, never output bytes or part of a named layout. */
    terminalHistory?: Record<string, TerminalHistoryReference>;
    sidebarWidth: number;
    activeWorkspaceId: string | null;
    workspaces: Array<{
      id: string;
      title: string;
      // wmux picked the title, so it may follow the terminal's window title.
      // Declared so the backup and snapshot copies below cannot drop it (#145).
      titleIsDefault?: boolean;
      customColor?: string;
      pinned: boolean;
      shell: string;
      cwd?: string; // last reported working dir — restored so new terminals reopen here (issue #20)
      // The POSIX/WSL directory. `cwd` is last-writer-wins across both
      // filesystems, so a pwsh pane leaves a Win32 path there and restored WSL
      // panes get `--cd ~`; this one is only ever written by a POSIX report.
      posixCwd?: string;
      splitTree: any; // SplitNode serialized
      // The renderer has always written these two; the interface omitting them
      // is what let backupAutoSession drop them without tsc noticing (#145).
      browserUrl?: string;
      browserHistory?: BrowserHistory;
      browserWidth?: number;
      browserOpen?: boolean;
      browserPanelDocked?: boolean;
      // Same lifecycle as browserWidth: written by the renderer, and dropped
      // by backupAutoSession until the interface named it (#145).
      explorerOpen?: boolean;
      explorerDismissed?: boolean;
      explorerWidth?: number;
      explorerExpanded?: Record<string, string[]>;
      explorerShowHidden?: boolean;
      asleep?: boolean; // #504
      // Which wmux-created worktree this workspace is (#366). Carried through
      // EVERY copy — auto-session, the version-change Auto-backup, named
      // sessions, snapshots — because a restore that drops it turns a live
      // checkout into an anonymous folder. Nothing sweeps on the strength of a
      // missing binding any more, but the [WT] identity and the close dialog
      // depend on it surviving an update.
      worktree?: WorktreeMetadata;
    }>;
  }>;
}

export function ensureDirectories(): void {
  if (!fs.existsSync(SESSIONS_DIR)) {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  }
}

/**
 * Replace atomically or keep the last layout and its history linkage intact.
 * Node's Windows rename already replaces the target. Unlinking after a sharing
 * violation would destroy the only restore authority if the retry also failed.
 */
export function saveSession(data: SessionData): boolean {
  const tmpFile = SESSION_FILE + '.tmp';
  try {
    ensureDirectories();
    const safe = withoutTerminalHistory(data);
    for (let i = 0; i < safe.windows.length; i++) {
      const members = terminalSurfaceIds(safe.windows[i]);
      const refs = Object.entries(data.windows[i].terminalHistory ?? {})
        .filter(([surface, ref]) => members.has(surface) && isTerminalHistoryReference(ref))
        .map(([surface, ref]) => [surface, { recordId: ref.recordId, generation: ref.generation }]);
      if (refs.length) safe.windows[i].terminalHistory = Object.fromEntries(refs);
    }
    fs.writeFileSync(tmpFile, JSON.stringify(safe, null, 2), 'utf-8');
    fs.renameSync(tmpFile, SESSION_FILE);
    return true;
  } catch (err) {
    try { fs.unlinkSync(tmpFile); } catch { /* Best-effort temp cleanup; never remove the live file. */ }
    console.error('Failed to save session:', err);
    return false;
  }
}

export function loadSession(): SessionData | null {
  try {
    if (!fs.existsSync(SESSION_FILE)) return null;
    const raw = fs.readFileSync(SESSION_FILE, 'utf-8');
    const data = JSON.parse(raw) as SessionData;
    if (data.version !== 1) return null;
    return data;
  } catch {
    // Corrupted file — fall back to default
    return null;
  }
}

export function getSessionPath(): string {
  return SESSION_FILE;
}

// Auto-backups created by handleVersionChange share this name prefix so they
// can be recognized and pruned without touching user-named sessions.
const AUTO_BACKUP_PREFIX = 'Auto-backup';
const AUTO_BACKUP_KEEP = 3;

export interface AutoSessionBackup {
  name: string;
  fingerprint: string;
}

/** Exact content provenance, independent of the automatic backup's display name. */
export function sessionBackupFingerprint(session: unknown): string {
  return createHash('sha256').update(JSON.stringify(withoutTerminalHistory(session))).digest('hex');
}

/**
 * Archive the volatile auto-session as a *named* session before it is cleared
 * on a version change (issue #113: a user lost 20+ renamed tabs by updating
 * without hitting Save). The auto-session's PTYs died with the old process,
 * but its layout — titles, colors, splits, cwds — is exactly what a named
 * session stores, and loading a named session re-spawns fresh PTYs. Because
 * the post-update startup path already auto-restores the most recent named
 * session when no auto-session exists, this backup brings the user's tabs
 * back on the first launch of the new version with zero action on their part.
 *
 * Fidelity is the whole contract (issue #145): this file is what the user gets
 * restored after an update, so it must carry everything a manual Save does. It
 * previously copied a subset — no browserUrl, browserWidth or pinned — and only
 * ever looked at windows[0]. Users experienced that as "the autobackup does its
 * own thing": browsers back on the default page, pinned tabs unpinned, and a
 * second window's workspaces simply gone.
 */
export function backupAutoSession(previousVersion: string): AutoSessionBackup | null {
  try {
    if (!fs.existsSync(SESSION_FILE)) return null;
    const data = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf-8')) as SessionData;
    const windows = Array.isArray(data?.windows) ? data.windows : [];
    // Every window's workspaces, in window order. A named session restores into
    // a single window, so a multi-window layout comes back flattened — losing
    // the window split is a far smaller surprise than losing the tabs.
    const workspaces = windows.flatMap(w => (Array.isArray(w?.workspaces) ? w.workspaces : []));
    if (workspaces.length === 0) return null;

    const backup = {
      name: previousVersion ? `${AUTO_BACKUP_PREFIX} v${previousVersion}` : AUTO_BACKUP_PREFIX,
      savedAt: Date.now(),
      workspaces: workspaces.map(w => ({
        title: w.title,
        titleIsDefault: w.titleIsDefault,
        customColor: w.customColor,
        pinned: !!w.pinned,
        shell: w.shell,
        cwd: w.cwd || '',
        posixCwd: w.posixCwd || '',
        splitTree: w.splitTree,
        browserUrl: w.browserUrl || '',
        browserHistory: w.browserHistory,
        browserWidth: w.browserWidth,
        browserOpen: w.browserOpen,
        browserPanelDocked: w.browserPanelDocked,
        explorerOpen: w.explorerOpen,
        explorerDismissed: w.explorerDismissed,
        explorerWidth: w.explorerWidth,
        explorerExpanded: w.explorerExpanded,
        explorerShowHidden: w.explorerShowHidden,
        asleep: w.asleep,
        worktree: w.worktree,
      })),
      sidebarWidth: windows[0]?.sidebarWidth ?? 260,
    };

    // Write directly instead of via saveNamedSession: a safety net must not
    // hijack the user's last-session pointer.
    if (!fs.existsSync(SAVED_DIR)) fs.mkdirSync(SAVED_DIR, { recursive: true });
    const file = path.join(SAVED_DIR, sanitizeName(backup.name) + '.json');
    const temp = file + '.tmp';
    try {
      fs.writeFileSync(temp, JSON.stringify(withoutTerminalHistory(backup), null, 2), 'utf-8');
      fs.renameSync(temp, file);
    } finally {
      try { fs.unlinkSync(temp); } catch { /* only our abandoned temporary file */ }
    }
    pruneAutoBackups();
    return { name: backup.name, fingerprint: sessionBackupFingerprint(backup) };
  } catch {
    return null;
  }
}

/**
 * Keep only the newest `keep` sessions whose name starts with `prefix`, so a
 * family of automatic saves stays a ring instead of a pile.
 *
 * Shared by the version-change backups and the scheduled snapshots (#238).
 * The two prefixes do not collide, and sharing the pruner is what keeps them
 * from drifting into two subtly different definitions of "newest".
 */
function pruneByPrefix(prefix: string, keep: number): void {
  try {
    const backups = fs.readdirSync(SAVED_DIR)
      .filter(f => f.startsWith(prefix) && f.endsWith('.json'))
      .map(f => {
        const full = path.join(SAVED_DIR, f);
        try { return { full, savedAt: Number(JSON.parse(fs.readFileSync(full, 'utf-8')).savedAt) || 0 }; }
        catch { return { full, savedAt: 0 }; }
      })
      .sort((a, b) => b.savedAt - a.savedAt);
    for (const stale of backups.slice(keep)) {
      try { fs.unlinkSync(stale.full); } catch {}
    }
  } catch {}
}

/** Keep only the newest AUTO_BACKUP_KEEP auto-backups so updates don't pile up clutter. */
function pruneAutoBackups(): void {
  pruneByPrefix(AUTO_BACKUP_PREFIX, AUTO_BACKUP_KEEP);
}

/**
 * Returns true if the app version changed (or first launch).
 *
 * Clears only the *auto-restored* session (`session.json`) so the user gets a
 * clean Session 1 on the first launch of a new version — that file can hold a
 * live layout whose PTYs died with the previous process. Its layout is first
 * archived as an "Auto-backup vX.Y.Z" named session (issue #113) so nothing
 * the user arranged is ever lost to an update. Explicitly **named** saved
 * sessions (issue #35) are layout-only snapshots that the user chose to
 * keep, so they MUST survive updates; loading one always re-spawns fresh PTYs
 * (useTerminal calls pty.create when pty.has(surfaceId) is false), so there are
 * no stale handles to freeze. The last-session pointer is preserved too, so the
 * user can reload their last named session after an update.
 */
/**
 * The version that last ran on this machine, '' on a fresh install. Read it
 * BEFORE `handleVersionChange`, which overwrites the file — the stale-icon
 * notice (#226) needs "was this an upgrade" and that is the only record.
 */
export function savedVersion(): string {
  try {
    return fs.existsSync(VERSION_FILE) ? fs.readFileSync(VERSION_FILE, 'utf-8').trim() : '';
  } catch { return ''; }
}

export function handleVersionChange(currentVersion: string, history?: {
  pending(): boolean;
  prepare(backup: AutoSessionBackup | null, session: SessionData): boolean;
}): boolean {
  ensureDirectories();
  try {
    const saved = fs.existsSync(VERSION_FILE) ? fs.readFileSync(VERSION_FILE, 'utf-8').trim() : '';
    if (saved === currentVersion) return false;
    // Archive, then reset, only the volatile auto-session. Named sessions
    // (SAVED_DIR) and the last-session pointer are intentionally preserved.
    // A crash after auto-session removal must not overwrite the durable handoff
    // with an empty backup on the next launch, even before the version stamp.
    if (!history?.pending()) {
      const session = loadSession();
      const backup = backupAutoSession(saved);
      if (session && history && !history.prepare(backup, session)) return false;
    }
    if (fs.existsSync(SESSION_FILE)) fs.unlinkSync(SESSION_FILE);
    fs.writeFileSync(VERSION_FILE, currentVersion, 'utf-8');
    return true;
  } catch { return false; }
}

function sanitizeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_\- ]/g, '_').substring(0, 100);
}

export function saveNamedSession(session: import('../shared/types').SavedSession): void {
  if (!fs.existsSync(SAVED_DIR)) fs.mkdirSync(SAVED_DIR, { recursive: true });
  const filePath = path.join(SAVED_DIR, sanitizeName(session.name) + '.json');
  fs.writeFileSync(filePath, JSON.stringify(withoutTerminalHistory(session), null, 2), 'utf-8');
  setLastSessionName(session.name);
}

export function loadNamedSession(name: string): import('../shared/types').SavedSession | null {
  try {
    const filePath = path.join(SAVED_DIR, sanitizeName(name) + '.json');
    if (!fs.existsSync(filePath)) return null;
    return withoutTerminalHistory(JSON.parse(fs.readFileSync(filePath, 'utf-8')));
  } catch { return null; }
}

export function listNamedSessions(): Array<{ name: string; savedAt: number; workspaceCount: number }> {
  if (!fs.existsSync(SAVED_DIR)) return [];
  try {
    return fs.readdirSync(SAVED_DIR)
      .filter(f => f.endsWith('.json'))
      .map(f => {
        try {
          const data = JSON.parse(fs.readFileSync(path.join(SAVED_DIR, f), 'utf-8'));
          return { name: data.name, savedAt: data.savedAt, workspaceCount: data.workspaces?.length || 0 };
        } catch { return null; }
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => b.savedAt - a.savedAt);
  } catch { return []; }
}

export function deleteNamedSession(name: string): boolean {
  try {
    const filePath = path.join(SAVED_DIR, sanitizeName(name) + '.json');
    if (fs.existsSync(filePath)) { fs.unlinkSync(filePath); return true; }
    return false;
  } catch { return false; }
}

export function getLastSessionName(): string | null {
  try {
    if (!fs.existsSync(LAST_SESSION_FILE)) return null;
    return fs.readFileSync(LAST_SESSION_FILE, 'utf-8').trim() || null;
  } catch { return null; }
}

export function setLastSessionName(name: string): void {
  if (!fs.existsSync(SAVED_DIR)) fs.mkdirSync(SAVED_DIR, { recursive: true });
  fs.writeFileSync(LAST_SESSION_FILE, name, 'utf-8');
}

// ─── Scheduled snapshots (issue #238) ────────────────────────────────────────

/**
 * Periodic snapshots of the live layout, kept as named sessions (issue #238).
 *
 * `session.json` is rewritten in place every 30 seconds, so it only ever holds
 * the CURRENT state. That is the right thing for a restore-on-launch file and
 * the wrong thing for a mistake: the reporter asked an agent to clean up orphan
 * pwsh processes, lost 28 browser panes to it, and recovered what they could —
 * from an *older* file, which is the only reason there was anything to recover.
 * An "Auto-backup" existed already but only fires on a version change, so
 * between two updates there is nothing behind the live file at all.
 *
 * Snapshots have no timer of their own: index.ts calls `maybeSnapshotSession`
 * on every `session:save` it writes, and the 30 s auto-save tick is what drives
 * those. A second timer would have a second idea of what the layout is.
 *
 * Three decisions, each of which the obvious implementation gets wrong:
 *
 * **It is a ring, not one entry.** The request was for a single snapshot
 * overwritten every few minutes, to avoid a list of thousands. A single slot
 * bounds the clutter and also bounds the recovery to "whatever the state was up
 * to five minutes ago" — which, in the incident that prompted this, is the state
 * *after* the panes were destroyed. Three keeps the clutter at three and keeps
 * the depth that actually did the saving.
 *
 * **Only a CHANGED layout is snapshotted.** Otherwise a lunch break rotates
 * three identical copies into the ring and destroys every distinct state behind
 * them — the clock would be quietly deleting exactly what this feature exists to
 * hold. With the fingerprint, the ring holds the last three layouts that were
 * actually different, so an idle machine keeps its history indefinitely.
 *
 * **It never touches the last-session pointer.** `saveNamedSession` sets it,
 * because a person choosing Save means "this is the one". A safety net that
 * silently became the session your next launch restores would be a second way to
 * lose a layout.
 */
const AUTO_SNAPSHOT_PREFIX = 'Auto-save';
const AUTO_SNAPSHOT_KEEP = 3;

/** Default cadence, and the floor a hand-edited pref is clamped to. */
export const DEFAULT_SNAPSHOT_MINUTES = 5;
export const MIN_SNAPSHOT_MINUTES = 1;
export const MAX_SNAPSHOT_MINUTES = 240;

/**
 * What a snapshot decision is made of. All of it is passed in so the rule is
 * testable without a clock, a filesystem or a settings file.
 */
export interface SnapshotDecisionInput {
  now: number;
  /** When the last snapshot was taken, or 0 if none has been this run. */
  lastAt: number;
  /** The `sessionSnapshotMinutes` pref; 0 or less means the feature is off. */
  intervalMinutes: number;
  /** Fingerprint of the layout being considered. */
  fingerprint: string;
  /** Fingerprint of what the last snapshot holds, or '' if none. */
  lastFingerprint: string;
}

/**
 * Whether to write a snapshot now.
 *
 * Both gates have to pass, and they fail for different reasons: the clock stops
 * this running on every 30-second auto-save tick, and the fingerprint stops an
 * idle machine from rotating its own history out of the ring.
 */
export function shouldSnapshot(input: SnapshotDecisionInput): boolean {
  // Number.isFinite first, and not `<= 0`: the pref comes out of a JSON file a
  // user may hand-edit, and NaN compares false against every bound — so the
  // tidier inverted form would read a garbled value as "on, at the floor".
  if (!Number.isFinite(input.intervalMinutes) || input.intervalMinutes <= 0) return false;
  if (!input.fingerprint) return false;
  if (input.fingerprint === input.lastFingerprint) return false;
  const minutes = Math.min(Math.max(input.intervalMinutes, MIN_SNAPSHOT_MINUTES), MAX_SNAPSHOT_MINUTES);
  return input.lastAt === 0 || input.now - input.lastAt >= minutes * 60_000;
}

/**
 * Split-tree keys that move with no layout change at all. Each surface's `cwd`
 * and `currentCwd` are rewritten on every prompt (#134). `resolvedShell` moves
 * when a Store update reinstalls PowerShell under a new versioned folder.
 * `activeSurfaceIndex` moves whenever a pane switches tabs. Counted, they turned
 * the ring into the last fifteen minutes of ordinary use: three slots, each
 * spent on a `cd` or a tab click, and the state worth recovering was rotated
 * out behind them.
 */
const TREE_VIEW_STATE = new Set(['cwd', 'currentCwd', 'resolvedShell', 'launchShell', 'activeSurfaceIndex', 'terminalHistory']);

/**
 * What "the layout changed" means, as one string.
 *
 * Deliberately NOT the whole session blob. `bounds` moves when the window is
 * nudged, `sidebarWidth` on a drag, and `cwd` every time a shell cds — none of
 * which is a layout worth spending a ring slot on, and all of which would make
 * the fingerprint differ on essentially every tick, i.e. no gate at all. What is
 * here is what a person would call losing something: which workspaces exist,
 * what they are called, and the shape and contents of their split trees.
 *
 * The split tree carries the same kind of noise one level down, so
 * `TREE_VIEW_STATE` keys are left out of it too.
 */
export function layoutFingerprint(data: SessionData | null | undefined): string {
  const windows = Array.isArray(data?.windows) ? data!.windows : [];
  const workspaces = windows.flatMap(w => (Array.isArray(w?.workspaces) ? w.workspaces : []));
  if (workspaces.length === 0) return '';
  try {
    return JSON.stringify(
      workspaces.map(w => [w.id, w.title, w.pinned, w.splitTree]),
      (key, value) => (TREE_VIEW_STATE.has(key) ? undefined : value),
    );
  } catch {
    // A cyclic or otherwise unserialisable tree. Returning '' means "do not
    // snapshot" rather than "snapshot every tick", which is the safe way round:
    // this is a best-effort safety net and must never become a write loop.
    return '';
  }
}

/** `2026-09-17 05-21` — sortable, and free of the characters sanitizeName eats. */
function snapshotStamp(at: number): string {
  const d = new Date(at);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}`;
}

/**
 * Write one snapshot of the live layout as a named session, and prune the ring.
 *
 * Carries exactly what a manual Save carries — the fidelity rule #145 set for
 * `backupAutoSession`, for the same reason: this is what the user gets restored,
 * so a snapshot that quietly drops `browserUrl` or `pinned` is a restore that
 * loses them. Returns the name written, or null if there was nothing to write.
 */
export function writeSessionSnapshot(data: SessionData, at: number = Date.now()): string | null {
  try {
    const windows = Array.isArray(data?.windows) ? data.windows : [];
    // Every window's workspaces, in window order — a named session restores into
    // one window, and losing the window split is a far smaller surprise than
    // losing a second window's tabs entirely (#145).
    const workspaces = windows.flatMap(w => (Array.isArray(w?.workspaces) ? w.workspaces : []));
    if (workspaces.length === 0) return null;

    const name = `${AUTO_SNAPSHOT_PREFIX} ${snapshotStamp(at)}`;
    const snapshot = {
      name,
      savedAt: at,
      workspaces: workspaces.map(w => ({
        title: w.title,
        titleIsDefault: w.titleIsDefault,
        customColor: w.customColor,
        pinned: !!w.pinned,
        shell: w.shell,
        cwd: w.cwd || '',
        posixCwd: w.posixCwd || '',
        splitTree: w.splitTree,
        browserUrl: w.browserUrl || '',
        browserHistory: w.browserHistory,
        browserWidth: w.browserWidth,
        browserOpen: w.browserOpen,
        browserPanelDocked: w.browserPanelDocked,
        explorerOpen: w.explorerOpen,
        explorerDismissed: w.explorerDismissed,
        explorerWidth: w.explorerWidth,
        explorerExpanded: w.explorerExpanded,
        explorerShowHidden: w.explorerShowHidden,
        asleep: w.asleep,
        worktree: w.worktree,
      })),
      sidebarWidth: windows[0]?.sidebarWidth ?? 260,
    };

    if (!fs.existsSync(SAVED_DIR)) fs.mkdirSync(SAVED_DIR, { recursive: true });
    // Written directly rather than through saveNamedSession: a safety net must
    // not hijack the user's last-session pointer.
    fs.writeFileSync(
      path.join(SAVED_DIR, sanitizeName(name) + '.json'),
      JSON.stringify(withoutTerminalHistory(snapshot), null, 2),
      'utf-8'
    );
    pruneByPrefix(AUTO_SNAPSHOT_PREFIX, AUTO_SNAPSHOT_KEEP);
    return name;
  } catch {
    // Best-effort by definition — a failed snapshot must never disturb the save
    // that triggered it, which is the thing that actually protects the user.
    return null;
  }
}
