import fs from 'fs';
import os from 'os';
import path from 'path';
import type { SurfaceId } from '../shared/types';

// ─── Restore Claude Code sessions on workspace restore (issue #186) ──────────
//
// wmux restored workspaces, tabs, per-tab shell and per-tab cwd, and then
// respawned every terminal as a bare shell — so the one piece of state that
// matters for a tool whose premise is "a pane per agent" was the piece that did
// not come back. The user re-ran `claude --resume` in each pane and picked the
// right conversation out of the picker.
//
// Almost all the machinery already existed; this module is the missing middle:
//
//   * `AgentStateRecord.sessionId` already had the slot, already documented as
//     "a resumable handle, not a PID". Nothing ever wrote it, because
//     wmux-hook.ts parsed the Claude payload and dropped `session_id`.
//   * `SurfaceRef.startupCommands` already runs a command once after a restored
//     PTY spawns, env-baked for PowerShell and keystroke-injected elsewhere.
//   * `freezeSurfaceCwds()` already showed the pattern for baking a live value
//     into the persisted copy of the tree at save time (issue #134).
//
// Behind `workspacePrefs.restoreClaudeSessions`, which is OFF by default:
// every such pane starts an agent at once on restore.
//
// The id is stamped in the MAIN process rather than the renderer, even though
// #134's cwd freeze is renderer-side: the id lives in `agent-state.ts`'s record
// map, which main owns and the renderer has never seen. Routing it through IPC
// into the store purely so the store could write it back out would add a
// synchronised copy of main-process state for no reader.
//
// SECURITY: the id arrives over the named pipe — from a hook wmux registered,
// but the pipe is a public interface — and ends up on a command line. Anything
// that is not a bare session handle is refused at the door, so a crafted
// `report-session` cannot smuggle `; rm -rf` into a pane's startup. That makes
// `CLAUDE_SESSION_ID_RE` below a security boundary, enforced twice: at
// `reportAgentSession` (agent-state.ts), and again in the renderer's
// claude-resume-command.ts before the command is built, because session.json
// is user-editable.
//
// A Claude run under `CLAUDE_CONFIG_DIR` keeps its transcripts there and not in
// `~/.claude`, so the dir is stamped next to the id (`claudeConfigDir`) and the
// startup prune looks for each surface's transcript in that dir. The hook reports
// it for a local Windows Claude only (checked on Claude Code 2.1.358). A WSL
// session's dir is a path inside the distro and a remote one's belongs to another
// machine, so neither is reported and both are judged as before.

/**
 * Claude Code session ids are UUIDs today. The pattern is deliberately wider
 * than a UUID (any id Claude might mint stays supported) and still narrow
 * enough that the result cannot be anything but a single shell token: no
 * spaces, no quotes, no `;` `&` `|` `$` backtick, no path separators.
 */
export const CLAUDE_SESSION_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

export function isValidClaudeSessionId(id: unknown): id is string {
  return typeof id === 'string' && CLAUDE_SESSION_ID_RE.test(id);
}

/** The command a restored pane runs to pick its conversation back up. */
export function buildResumeCommand(sessionId: string): string {
  // Not quoted on purpose: the regex above already guarantees a bare token, and
  // quoting styles differ across the four shells wmux spawns (pwsh, cmd, bash,
  // WSL). A value that would NEED quoting never gets this far.
  return `claude --resume ${sessionId}`;
}

/**
 * The `CLAUDE_CONFIG_DIR` of a session, or `undefined` for "the default
 * `~/.claude`". Anything not clearly a plain absolute Windows directory is also
 * `undefined`: the value comes over the public pipe and ends up in a PTY's env.
 */
export function normalizeClaudeConfigDir(raw: unknown, home = os.homedir()): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (value.length < 1 || value.length > 1024) return undefined;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return undefined;
  // `${env:NAME}` would be expanded on its way into the PTY env (surface-env.ts).
  if (value.includes('"') || value.includes('${')) return undefined;
  // isAbsolute also accepts `\foo`, which depends on the current drive.
  if (!path.win32.isAbsolute(value) || !/^([A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/]+)/.test(value)) return undefined;
  if (value.split(/[\\/]/).includes('..')) return undefined;
  // `\\?\` and `\\.\` are device namespaces shaped like a UNC server.
  if (/^[\\/]{2}[?.][\\/]/.test(value)) return undefined;
  let dir = path.win32.normalize(value);
  // A drive root keeps its separator: a bare `C:` means "current dir on C".
  if (dir.endsWith('\\') && !/^[A-Za-z]:\\$/.test(dir)) dir = dir.slice(0, -1);
  return dir.toLowerCase() === path.win32.join(home, '.claude').toLowerCase() ? undefined : dir;
}

// ─── Tree walk ───────────────────────────────────────────────────────────────

/** A persisted terminal surface, as far as this module needs to care. */
type SurfaceLike = Record<string, unknown> & { id?: unknown; type?: unknown; claudeSessionId?: unknown; claudeSessionHost?: unknown; claudeConfigDir?: unknown };

/**
 * Map every surface in a serialized split tree, structurally sharing anything
 * that did not change.
 *
 * Generic over the tree type because both callers work on the *persisted* copy
 * (`session.json`'s `splitTree`, typed `any` in SessionData) rather than the
 * live `SplitNode` — and because stamping and pruning are the same walk with a
 * different per-surface decision. Writing that walk twice is what produced the
 * first, broken version of this file.
 */
export function mapSurfaces<T>(tree: T, fn: (surface: SurfaceLike) => SurfaceLike): T {
  const node = tree as unknown as { type?: string; surfaces?: SurfaceLike[]; children?: unknown[] };
  if (!node || typeof node !== 'object') return tree;

  if (node.type === 'leaf') {
    if (!Array.isArray(node.surfaces)) return tree;
    let changed = false;
    const surfaces = node.surfaces.map((s) => {
      if (!s || typeof s !== 'object') return s;
      const next = fn(s);
      if (next !== s) changed = true;
      return next;
    });
    return changed ? ({ ...node, surfaces } as unknown as T) : tree;
  }

  if (!Array.isArray(node.children) || node.children.length !== 2) return tree;
  const left = mapSurfaces(node.children[0], fn);
  const right = mapSurfaces(node.children[1], fn);
  if (left === node.children[0] && right === node.children[1]) return tree;
  return { ...node, children: [left, right] } as unknown as T;
}

/** Copy without the stamped id, and without the host and config dir that described it. */
function withoutSessionId(surface: SurfaceLike): SurfaceLike {
  const rest = { ...surface };
  delete rest.claudeSessionId;
  delete rest.claudeSessionHost;
  delete rest.claudeConfigDir;
  return rest;
}

// ─── Stamping (save time) ────────────────────────────────────────────────────

type SessionIdLookup = (surfaceId: SurfaceId) => string | null | undefined;
type SessionHostLookup = (surfaceId: SurfaceId) => string | undefined;
type SessionConfigDirLookup = (surfaceId: SurfaceId) => string | undefined;

/**
 * Rewrite a split tree so every terminal surface that currently hosts a Claude
 * session carries that session's id, for the copy that goes into session.json.
 *
 * Mirrors `freezeSurfaceCwds`: pure, immutable, and applied to the persisted
 * copy only — the live tree keeps no `claudeSessionId`, so nothing about a
 * running pane changes and the field cannot go stale in memory.
 *
 * A surface whose agent was released (Claude exited cleanly — `SessionEnd`
 * calls `releaseAgent`) looks up to `null` and has any previously stamped id
 * REMOVED rather than left behind. That is what makes "exit Claude, restart
 * wmux, get a plain shell" work, and it is why the delete branch is not an
 * optimisation that can be skipped. It also depends on `handleHookEvent`
 * (index.ts) skipping `SessionEnd` when it records ids: SessionEnd carries a
 * session_id like every hook, but `releaseAgent()` has just run for it, and
 * recording there would resume a Claude the user deliberately quit.
 *
 * `undefined` is the other answer and means "no opinion": a restored pane
 * whose `claude --resume` has not reported yet — or whose tab has not even
 * been shown, so its PTY does not exist — keeps the id it was restored with.
 * Treating silence as an exit wiped every unopened tab's conversation on the
 * first 30 s auto-save after a restart (same rule as codex-resume.ts).
 *
 * `hostLookup` says where a found id's transcript lives (#428). It travels with
 * the id as `claudeSessionHost` and follows the same three answers: a found id
 * sets or clears it, a released one removes it, silence keeps it.
 * `configDirLookup` is the session's `claudeConfigDir`, under the same rules.
 */
export function stampClaudeSessionIds<T>(
  tree: T,
  lookup: SessionIdLookup,
  hostLookup: SessionHostLookup = () => undefined,
  configDirLookup: SessionConfigDirLookup = () => undefined,
): T {
  return mapSurfaces(tree, (s) => {
    if (s.type !== 'terminal') return s;
    const found = lookup(s.id as SurfaceId);
    if (found === undefined) return s;
    const next = isValidClaudeSessionId(found) ? found : undefined;
    if (!next) {
      const bare = s.claudeSessionId === undefined && s.claudeSessionHost === undefined && s.claudeConfigDir === undefined;
      return bare ? s : withoutSessionId(s);
    }
    const host = hostLookup(s.id as SurfaceId) === 'wsl' ? 'wsl' : undefined;
    const configDir = configDirLookup(s.id as SurfaceId) || undefined;
    if (next === s.claudeSessionId && host === s.claudeSessionHost && configDir === s.claudeConfigDir) return s;
    const stamped: SurfaceLike = { ...s, claudeSessionId: next };
    if (host) stamped.claudeSessionHost = host;
    else delete stamped.claudeSessionHost;
    if (configDir) stamped.claudeConfigDir = configDir;
    else delete stamped.claudeConfigDir;
    return stamped;
  });
}

// ─── Pruning (load time) ─────────────────────────────────────────────────────

/**
 * The ids with a transcript in the default `~/.claude`, see
 * `listKnownTranscriptIdsIn`.
 */
export function listKnownTranscriptIds(home = os.homedir()): Set<string> | null {
  return listKnownTranscriptIdsIn(path.join(home, '.claude'));
}

/**
 * Every session id Claude Code still has a transcript for under one config dir.
 *
 * Claude stores one `<session-id>.jsonl` per conversation under
 * `<configDir>/projects/<encoded-cwd>/`. The directory name encodes the project
 * path, but we deliberately do NOT try to match a pane's cwd to an encoded
 * directory: the encoding is Claude's private detail, and a pane whose folder
 * moved would then silently lose a resumable session. Existence anywhere is
 * enough — `--resume` resolves the id itself.
 *
 * Returns null when the projects directory cannot be read at all (Claude not
 * installed, no permission). Null means "cannot tell", which the caller must
 * treat as "keep everything" — pruning on an unreadable directory would throw
 * away every id the first time wmux ran without Claude present.
 */
export function listKnownTranscriptIdsIn(configDir: string): Set<string> | null {
  const root = path.join(configDir, 'projects');
  let projects: fs.Dirent[];
  try {
    projects = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  const ids = new Set<string>();
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    let entries: string[];
    try {
      entries = fs.readdirSync(path.join(root, project.name));
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.endsWith('.jsonl')) ids.add(entry.slice(0, -'.jsonl'.length));
    }
  }
  return ids;
}

/** The known ids of one config dir (`undefined` = default), or null for "cannot tell". */
export type KnownFor = (configDir: string | undefined) => Set<string> | null;

/**
 * A `KnownFor` that reads each config dir at most once: startup is synchronous
 * and already slow enough (#176) without re-listing every project per pane.
 */
export function createTranscriptIndex(home = os.homedir()): KnownFor {
  const seen = new Map<string, Set<string> | null>();
  return (configDir) => {
    // A network dir can block startup for the SMB timeout, and a \\wsl.localhost one boots its distro.
    if (configDir?.startsWith('\\\\')) return null;
    const root = configDir ?? path.join(home, '.claude');
    const key = path.resolve(root).toLowerCase();
    let ids = seen.get(key);
    if (ids === undefined) {
      ids = listKnownTranscriptIdsIn(root);
      seen.set(key, ids);
    }
    return ids;
  };
}

/**
 * Drop stamped ids whose transcript is gone, before any of them reaches a
 * shell. Without this, deleting a conversation (or carrying a session.json to
 * a new machine) makes every restored pane open Claude and immediately error
 * out — a worse first impression than the plain shell this replaced.
 *
 * Reports how many were dropped so startup can log it rather than silently
 * changing what the user gets back.
 */
export function pruneDeadClaudeSessions<T>(
  tree: T,
  known: Set<string> | null | KnownFor,
): { tree: T; dropped: number } {
  const knownFor: KnownFor = typeof known === 'function' ? known : () => known;
  let dropped = 0;
  const next = mapSurfaces(tree, (s) => {
    const id = s.claudeSessionId;
    if (typeof id !== 'string') return s;
    // Validated again because session.json is user-editable.
    const ids = knownFor(normalizeClaudeConfigDir(s.claudeConfigDir));
    if (!ids) return s;
    // A WSL pane's transcript is in the distro's ~/.claude (#428), and `ids`
    // lists Windows ones only. Absence there says nothing, so the id is kept,
    // as every id is when Claude's directory cannot be read. Checking the
    // distro instead would mean wsl.exe on the startup path, and could boot a
    // stopped distro just to restore a tab.
    const onDisk = s.claudeSessionHost === 'wsl' || ids.has(id);
    if (isValidClaudeSessionId(id) && onDisk) return s;
    dropped++;
    return withoutSessionId(s);
  });
  return { tree: next, dropped };
}
