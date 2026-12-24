/**
 * PTY lifecycle — create (keyed by surfaceId), write, resize, kill — and the
 * shell resolution every pane create goes through: which executable a shell
 * spec names, including an App Execution Alias (#299, see
 * `appExecAliasTarget`), and the fallback chain when it does not resolve.
 */
import * as pty from 'node-pty';
import * as path from 'path';
import * as fs from 'fs';
import { execFileSync, spawn } from 'child_process';
import { v4 as uuidv4 } from 'uuid';
import { SurfaceId } from '../shared/types';
import { getPipePath, readPipeToken } from '../shared/instance';
import { isPosixPath, expandPathVars } from '../shared/paths';
import { PtyLedger } from './pty-ledger';
import { attachErrorSink, installPtyCrashGuard } from './pty-crash-guard';
import { powerShellShimDir } from './powershell-shim';
import { getCliBinPath } from './cli-paths';
import { codexShimDirs } from './codex-launcher';
import { loadSettings } from './settings-store';
import { getNodeRuntime } from './node-runtime';
import { system32, opensshPath } from './system32';
import { bashAlias, gitBashCandidates, isWslBashLauncher, isGitBashLauncher, gitBashIntegrationArgs, GIT_BASH_LOGIN_ARGS } from './git-bash';
import { ctrlUDiscardsLine, deliverStartupCommandsWhenReady } from './startup-commands';
import { browserEnvFor, WSL_ENV_PASSTHROUGH } from './pane-browser-env';
import { noteWslPaneOpened } from './wsl-claude-hooks';

// Applied once, at load, before any PTY can exist, so no pane can exit before
// the guard is in place (issue #150). node-pty 1.1.0 looks the exit callback up
// through the prototype on every exit, so this ordering is about exits that
// could otherwise happen first, not about panes spawned earlier.
//
// The result is kept rather than discarded so it can be RECORDED. "Installed at
// module load" was a design claim nobody could check against a process that had
// already died, which is exactly the question #150 got stuck on.
const ptyCrashGuardInstalled = installPtyCrashGuard();

/** Whether the #150 crash guard actually attached in this process. */
export function isPtyCrashGuardInstalled(): boolean {
  return ptyCrashGuardInstalled;
}

// ─── Shell resolution ──────────────────────────────────────────────────────
// Validates that a shell executable exists as a real file before spawning.
// node-pty's Windows SearchPath concatenates PATH + the bare name and then
// GetFileAttributes — App Execution Aliases (0-byte WindowsApps reparse
// points) fail that check, so spawn('pwsh-preview') throws "File not found: "
// with an empty path. `where` finds those aliases; fs.existsSync does not, so
// an alias is resolved to the exe behind it (appExecAliasTarget, #299).
// Fall back through: requested shell → pwsh.exe → powershell.exe → cmd.exe

let cachedDefaultShell: string | null = null;

/** The fs calls `appExecAliasTarget` makes, injectable so a test needs no real alias. */
export interface AliasIo {
  lstat: (p: string) => { isSymbolicLink(): boolean };
  readlink: (p: string) => string;
  exists: (p: string) => boolean;
}

const aliasIo: AliasIo = {
  lstat: (p) => fs.lstatSync(p),
  readlink: (p) => fs.readlinkSync(p),
  exists: (p) => fs.existsSync(p),
};

/**
 * The real exe behind an App Execution Alias, or undefined (#299).
 *
 * An alias (`%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe`) is an
 * IO_REPARSE_TAG_APPEXECLINK reparse point. `fs.existsSync` and `fs.statSync`
 * try to OPEN it, which Windows refuses with EACCES, so every check here read
 * it as "not installed" — but it is what `where pwsh.exe`, and therefore the
 * shell detector behind Settings, hands back for a Store-only PowerShell. A
 * spec saved as that path fell back to Windows PowerShell 5.1 on every pane.
 * libuv's readlink DOES decode an AppExecLink and returns the versioned exe
 * inside the package (`%ProgramFiles%\WindowsApps\Microsoft.PowerShell_<ver>…`),
 * which a normal user can run even though they cannot LIST that directory —
 * which is also why `findStorePwsh` misses on most machines.
 *
 * The spec keeps the alias spelling; only the spawn uses the target. The alias
 * survives a Store update, the versioned directory does not, and the memoized
 * hit is re-validated with existsSync so an update re-resolves it.
 */
export function appExecAliasTarget(p: string, io: AliasIo = aliasIo): string | undefined {
  try {
    if (!io.lstat(p).isSymbolicLink()) return undefined;
    const target = io.readlink(p);
    // An AppExecLink target is always absolute. A relative one is an ordinary
    // symlink, which existsSync already followed — nothing to add here.
    if (!path.isAbsolute(target)) return undefined;
    return io.exists(target) ? target : undefined;
  } catch {
    return undefined;
  }
}

/** `p` if it is a real file, the exe behind it if it is an App Execution Alias. */
function spawnablePath(p: string): string | undefined {
  return fs.existsSync(p) ? p : appExecAliasTarget(p);
}

/** First `where`/`which` hit node-pty can spawn (an alias resolves to its exe). */
function firstExistingOnPath(name: string): string | undefined {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    // stderr is discarded rather than inherited: `where` prints a localised
    // "could not find files for the given pattern" on every miss, and a miss is
    // the normal case here (we probe pwsh before falling back). Inheriting it
    // put OS-language noise in the user's terminal and in main.log.
    const hits = execFileSync(cmd, [name], {
      windowsHide: true,
      timeout: 3000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const hit of hits) {
      const real = spawnablePath(hit);
      if (real) return real;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Newest-first ordering of WindowsApps package directory names.
 *
 * Exported for tests: the failure it prevents only appears once a version
 * number carries a two-digit component, so nothing on disk today would catch a
 * regression back to a plain `.sort().reverse()`.
 */
export function comparePackageVersion(a: string, b: string): number {
  const parts = (d: string) => (d.split('_')[1] ?? '').split('.').map((n) => Number(n) || 0);
  const [pa, pb] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Store-installed PowerShell: WindowsApps\<pkg>\pwsh.exe.
 *
 * Both the stable and the preview package are reachable only through an App
 * Execution Alias on PATH, which is exactly what node-pty cannot spawn — so a
 * Store-only install of *either* needs the real exe underneath. The prefixes
 * are disjoint because stable carries the underscore: `Microsoft.PowerShell_`
 * does not match `Microsoft.PowerShellPreview_`.
 */
function findStorePwsh(preview: boolean): string | undefined {
  const root = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'WindowsApps');
  const prefix = preview ? 'Microsoft.PowerShellPreview_' : 'Microsoft.PowerShell_';
  try {
    const dirs = fs.readdirSync(root)
      .filter((d) => d.startsWith(prefix))
      .sort(comparePackageVersion);
    for (const d of dirs) {
      const exe = path.join(root, d, 'pwsh.exe');
      if (fs.existsSync(exe)) return exe;
    }
  } catch {
    // ACL-denied listing is fine — caller falls back.
  }
  return undefined;
}

/**
 * The `where`/`which` probe, behind an object so a test can count invocations
 * without spawning real processes — same reason `shellEnv` below exists.
 */
export const shellProbe = {
  onPath: (name: string): string | undefined => firstExistingOnPath(name),
};

/**
 * Resolutions already paid for, keyed by the spec as given (issue #176).
 *
 * `resolveExistingShellPath` runs on **every pane create**, and on a miss it
 * runs twice — once here and once inside `resolveShell`'s fallback. Each miss
 * or hit costs an `execFileSync('where', …)`, measured at ~51ms on a normal
 * PATH, which is roughly double what `pty.spawn` itself costs. Restoring a
 * session with 26 workspaces therefore burned 1.3–2.7 seconds re-asking the
 * operating system the same question 26 times — synchronously, on the main
 * process event loop, so nothing else ran either: not the other pane creates,
 * and not the pipe server that receives the `report_shell_state` messages the
 * sidebar's dots are waiting for.
 *
 * The precedent is three functions below: `shellEnv.hasWsl` is already cached
 * "because it shells out to `where`, and this runs on every pane create". That
 * reasoning was always true of the user's own shell too; only wsl.exe got the
 * cache.
 *
 * Negative results are cached as well, deliberately. A miss is the *expensive*
 * branch (two probes, and `where` scans the whole PATH before failing), and it
 * is what a user with an uninstalled or mistyped shell hits on every pane. The
 * cost is that installing a shell mid-session will not be noticed until wmux
 * restarts — which is exactly how `cachedDefaultShell` and `cachedWsl` already
 * behave, so this adds no new surprise.
 *
 * A cached *hit* is re-validated with a cheap `existsSync` before being handed
 * back, so an exe that is uninstalled or moved while wmux runs re-probes
 * instead of feeding a dead path to `pty.spawn` — which would surface as node-
 * pty's opaque "File not found: ".
 */
const shellPathCache = new Map<string, string | undefined>();

/** Drop every memoized resolution. For tests, and for a shell-config reload. */
export function resetShellPathCache(): void {
  shellPathCache.clear();
  cachedDefaultShell = null;
}

/** Absolute path of a real file node-pty can spawn, or undefined. Memoized. */
export function resolveExistingShellPath(shell: string): string | undefined {
  if (!shell) return undefined;

  if (shellPathCache.has(shell)) {
    const cached = shellPathCache.get(shell);
    // A negative is returned as-is; a positive only if it is still on disk.
    if (cached === undefined || fs.existsSync(cached)) return cached;
    shellPathCache.delete(shell);
  }

  const resolved = resolveExistingShellPathUncached(shell);
  shellPathCache.set(shell, resolved);
  return resolved;
}

/**
 * The Codex restore shim dirs for one pane, or none (#261). Only when the user
 * turned the feature on: with it off, `codex` must be exactly the binary the
 * shell would run anyway, and a pane must not pay a `where codex.exe` on the
 * synchronous create path (#176) for nothing. The pref is read off
 * settings.json, which the renderer persists synchronously, so a new pane sees
 * a toggle at once. The launcher stays under this PTY's process tree so the
 * orphan cleanup also covers Codex and its app-server after an app crash.
 */
function codexShimDirsForPane(
  shellType: string,
  nodeRuntime: { path: string; electron: boolean },
  cliBinDir: string,
  cliPath: string,
  env: Record<string, string>,
): string[] {
  if (nodeRuntime.electron || process.platform !== 'win32' || !['powershell', 'cmd'].includes(shellType)) return [];
  const prefs = loadSettings()['wmux-workspace-prefs'] as { restoreCodexSessions?: boolean } | undefined;
  if (prefs?.restoreCodexSessions !== true) return [];
  return codexShimDirs({
    shellType, executable: resolveExistingShellPath('codex.exe'), cliBinDir,
    psVerified: powerShellShimDir() !== null, env,
    runtime: nodeRuntime.path,
    launcher: path.join(path.dirname(cliPath), 'wmux-codex.js'),
  });
}

function resolveExistingShellPathUncached(shell: string): string | undefined {
  if (path.isAbsolute(shell)) {
    const real = spawnablePath(shell);
    if (real) return real;
  }

  const win32 = process.platform === 'win32';
  const base = win32 ? path.basename(shell).toLowerCase().replace(/\.exe$/, '') : '';

  // Before PATH, and only for a bare name — an absolute path the user wrote
  // already won above. `wmux ssh user@host` and a workspace shell set to
  // `ssh …` must get Windows' own ssh, not whichever build happens to be
  // first on PATH; see opensshPath for why the two are not interchangeable.
  //
  // Only shell SPECS reach here. A command the user types at a prompt is
  // resolved by the shell inside the PTY, so panes keep behaving like every
  // other terminal.
  if (base === 'ssh') {
    const native = opensshPath('ssh');
    if (fs.existsSync(native)) return native;
  }

  // A bare `bash` / `git-bash` — what Settings' "Git Bash" option stores
  // (#252). wmux's own PATH cannot answer that on its own; see git-bash.ts.
  const alias = win32 ? bashAlias(shell) : null;
  if (alias) return resolveBashAlias(shell, alias);

  const onPath = shellProbe.onPath(shell);
  if (onPath) return onPath;

  // Bare alias with no real PATH hit. A Store-only PowerShell — stable or
  // preview — is reachable only as an App Execution Alias, so `where` finds it
  // and existsSync refuses it. Without this the stable case silently fell all
  // the way back to Windows PowerShell 5.1.
  if (base === 'pwsh-preview') return findStorePwsh(true);
  if (base === 'pwsh') return findStorePwsh(false);
  return undefined;
}

/**
 * Where Git for Windows' bash is. Behind an object for the same reason as
 * `shellProbe`: a test can answer without Git installed, or with it.
 */
export const gitBashProbe = {
  find: (): string | undefined => {
    const gitExe = shellProbe.onPath('git.exe');
    return gitBashCandidates(process.env, gitExe).find((p) => fs.existsSync(p));
  },
};

function resolveBashAlias(shell: string, alias: 'bash' | 'git-bash'): string | undefined {
  // An honest PATH hit wins: an MSYS2 or Cygwin bash the user put on PATH on
  // purpose is what they mean by `bash`. The WSL launcher is not one — it is
  // on every PATH that has WSL, and it turns "Git Bash" into a Linux distro.
  // Since #299 a PATH hit that is an App Execution Alias comes back as the exe
  // behind it, so for WSL's alias `hit` is that exe rather than the alias;
  // `isWslBashLauncher` matches it too, so the Git Bash rule (#252) still holds.
  const hit = alias === 'bash' ? shellProbe.onPath(shell) : undefined;
  if (hit && !isWslBashLauncher(hit, process.env.SystemRoot || 'C:\\Windows')) return hit;
  // The WSL launcher stays the last resort: it is still a bash, and a miss
  // falls all the way back to PowerShell, which is further from what was asked.
  return gitBashProbe.find() ?? hit;
}

/**
 * The "System default" shell, memoized like every other resolution (#176) and
 * re-validated the same way (#334). For a Store-only PowerShell the memoized
 * value is the VERSIONED exe behind the alias, and a Store update deletes that
 * directory while wmux runs: without this check every pane created after the
 * update died on node-pty's "File not found" until a restart. A miss re-runs
 * the candidates, whose own per-spec cache re-probes for the same reason. The
 * bare last-resort names are not paths, so they are never re-checked.
 */
function getDefaultShell(): string {
  if (cachedDefaultShell) {
    if (!path.isAbsolute(cachedDefaultShell) || fs.existsSync(cachedDefaultShell)) return cachedDefaultShell;
    cachedDefaultShell = null;
  }
  const candidates = process.platform === 'win32'
    ? ['pwsh.exe', 'powershell.exe', 'cmd.exe']
    : [process.env.SHELL || '/bin/sh'];
  for (const cmd of candidates) {
    const resolved = resolveExistingShellPath(cmd);
    if (resolved) {
      cachedDefaultShell = resolved;
      return resolved;
    }
  }
  cachedDefaultShell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
  return cachedDefaultShell;
}

export function resolveShell(shell: string | undefined): string {
  if (shell) {
    const resolved = resolveExistingShellPath(shell);
    if (resolved) return resolved;
    console.warn(`[wmux] Shell not found: "${shell}", falling back to ${getDefaultShell()}`);
  }
  return getDefaultShell();
}

// A shell spec may be a bare executable ("pwsh.exe", an absolute path that can
// contain spaces) or a command line with arguments ("ssh user@host",
// '"C:\Tools\my shell.exe" --flag') — issue #78 remote terminals ride on the
// latter. An existing absolute path is always treated as a bare executable so
// legacy specs like "C:\Program Files\PowerShell\7\pwsh.exe" never get split.
export function parseShellSpec(spec: string | undefined): { command: string; args: string[] } {
  const trimmed = (spec || '').trim();
  if (!trimmed) return { command: '', args: [] };
  // An alias counts as existing (#299): a "First Last" account puts a space in
  // %LOCALAPPDATA%, and a split there would turn the alias into a command line.
  if (path.isAbsolute(trimmed) && spawnablePath(trimmed)) {
    return { command: trimmed, args: [] };
  }
  if (!/\s/.test(trimmed)) return { command: trimmed, args: [] };
  const tokens = (trimmed.match(/"[^"]*"|\S+/g) ?? []).map((t) => t.replace(/^"|"$/g, ''));
  const [command = '', ...args] = tokens;
  return { command, args };
}

function getShellIntegrationPath(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { app } = require('electron') as typeof import('electron');
    if (app.isPackaged) {
      return path.join(process.resourcesPath, 'shell-integration');
    }
  } catch {
    // Not running in Electron (e.g., during tests)
  }
  return path.join(__dirname, '../../src/shell-integration');
}

function getCliPath(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { app } = require('electron') as typeof import('electron');
    if (app.isPackaged) {
      return path.join(process.resourcesPath, 'cli', 'wmux.js');
    }
  } catch {
    // Not running in Electron
  }
  return path.join(__dirname, '../cli/wmux.js');
}


function getShellType(shell: string): 'powershell' | 'cmd' | 'wsl' | 'unknown' {
  // The basename, not the whole path. resolveShell used to hand back the bare
  // name it was given; since #172 it returns the resolved absolute path, so any
  // directory on the way to the exe would otherwise vote — and real ones do:
  // C:\tools\cmder\bin\bash.exe would classify as cmd, and get cmd's shell
  // integration injected into a bash session.
  const lower = path.basename(shell).toLowerCase();
  if (lower.includes('pwsh') || lower.includes('powershell')) return 'powershell';
  if (lower.includes('cmd')) return 'cmd';
  if (lower.includes('wsl')) return 'wsl';
  return 'unknown';
}

// The two environment facts resolveShellForCwd depends on, behind an object so
// a test can substitute them without pretending to be Windows. `hasWsl` is
// cached because it shells out to `where`, and this runs on every pane create.
let cachedWsl: boolean | null = null;
export const shellEnv = {
  isWindows: (): boolean => process.platform === 'win32',
  hasWsl: (): boolean => {
    if (cachedWsl === null) cachedWsl = shellProbe.onPath('wsl.exe') !== undefined;
    return cachedWsl;
  },
};

// A pane whose cwd is a POSIX/WSL path (the common case once a WSL or
// devcontainer shell has reported its directory via report_pwd) cannot be
// served by a Win32 shell: resolveSpawnCwd() below has no choice but to hand
// pwsh/cmd %USERPROFILE%, so a new tab or split silently lands in the Windows
// home folder instead of the project. Translating to \\wsl.localhost\... is not
// an option either — CreateProcess rejects a UNC working directory.
//
// wsl.exe is the one shell that CAN open that path (buildShellArgs passes it as
// --cd), so substitute it. Only the two shells that are physically incapable of
// the directory are replaced: an 'unknown' spec is left alone because it may be
// a deliberate remote command line such as `ssh user@host` (issue #78).
export function resolveShellForCwd(shell: string, cwd: string | undefined): string {
  if (!shellEnv.isWindows()) return shell;
  if (!cwd || !isPosixPath(cwd)) return shell;
  const shellType = getShellType(shell);
  if (shellType !== 'powershell' && shellType !== 'cmd') return shell;
  if (!shellEnv.hasWsl()) return shell;
  console.warn(`[wmux] cwd is a POSIX path, using wsl.exe instead of ${shell}: ${cwd}`);
  return 'wsl.exe';
}

// Resolve the working dir handed to pty.spawn, guaranteeing it is a directory
// that exists — otherwise CreateProcess fails with error 267 (ERROR_DIRECTORY)
// and the pane dies with an opaque "Cannot create process, error code: 267".
//
// NEVER returns undefined. That used to be the answer when nothing named a
// directory, and it meant node-pty's default: inherit wmux.exe's OWN working
// directory. #205 already recorded what that is in practice — for a taskbar or
// Start-menu launch, `C:\Windows\system32` — and treated it as the status quo
// worth preserving. #214 is what preserving it cost. After a crash the OS
// relaunches wmux with cwd `C:\Windows\system32`, every restored pane with no
// remembered directory of its own starts there, and Claude Code files its
// session transcript under `system32` — so `claude --continue` from the project
// folder answers "no saved sessions" and the history looks lost when it is only
// misfiled. The user's report calls this the one that hurts most, and it is not
// really a fallback at all: it hands the pane wherever wmux happened to be
// started from, which no user has ever chosen or can predict.
//
// %USERPROFILE% instead — the same fallback every other branch below already
// uses for a cwd it cannot honour. Nothing that names a directory is affected:
// a split inherits its parent's, "Open in wmux" and `--cwd` pass one outright,
// a restored session carries the one it was frozen at, and `defaultCwd` (#205)
// still wins over all of this. Only the case where the answer was previously
// "wherever wmux.exe was launched from" changes.
//
// This is also the single place a HUMAN-typed path lands (the default starting
// path setting, issue #205), so `~` and `%VAR%` are expanded here rather than in
// the settings UI: every other entry point — session.json, `--cwd`, an
// inherited split — passes through here too, and gets the same courtesy for
// free. Expansion happens only for the SPAWN dir; resolveShellForCwd and
// buildShellArgs above still see the raw string, which is what keeps `~` on a
// wsl.exe pane meaning "the distro's home" (`--cd ~`) rather than expanding it
// to the Windows user's home.
export function resolveSpawnCwd(raw: string | undefined): string {
  const cwd = expandPathVars(raw ?? '', process.env);
  const fallback = process.env.USERPROFILE || 'C:\\';
  if (!cwd) return fallback;

  // POSIX/WSL cwd: not a valid Win32 working dir at all (issue #60).
  if (isPosixPath(cwd)) return fallback;

  // Win32 cwd that no longer exists (deleted git worktree) or does not exist
  // yet (spawn ordered before `git worktree add` finished). Also rejects a path
  // that exists but is a FILE — CreateProcess wants a directory.
  try {
    if (fs.statSync(cwd).isDirectory()) return cwd;
    console.warn(`[wmux] cwd is not a directory, falling back to ${fallback}: ${cwd}`);
  } catch {
    console.warn(`[wmux] cwd does not exist, falling back to ${fallback}: ${cwd}`);
  }
  return fallback;
}

/**
 * WSL needs the reported directory as --cd independently of the Windows-side
 * spawn cwd; its CLI accepts POSIX, Windows drive and WSL UNC paths.
 */
export function buildShellArgs(
  shellType: ReturnType<typeof getShellType>,
  env: { [key: string]: string },
  integrationDir: string,
  cwd: string | undefined,
): string[] {
  if (shellType === 'powershell') {
    const script = path.join(integrationDir, 'wmux-powershell-integration.ps1');
    if (fs.existsSync(script)) {
      env.WMUX_PS1_SCRIPT = script;
      return ['-NoLogo', '-ExecutionPolicy', 'Bypass', '-NoExit', '-Command', '. $env:WMUX_PS1_SCRIPT'];
    }
    console.warn(`[wmux] shell-integration not found at: ${script} — starting PowerShell without integration`);
    return ['-NoLogo'];
  }
  if (shellType === 'cmd') {
    return ['/K', path.join(integrationDir, 'wmux-cmd-integration.cmd')];
  }
  if (shellType === 'wsl') {
    env.WMUX_INTEGRATION = '1';
    // Propagate WMUX_* vars into the WSL distro (issue #60). Without WSLENV, WSL
    // strips every Windows env var, so the notification framework, sidebar and
    // `wmux` CLI inside WSL can't reach the host. /u = pass through, /up = pass
    // through AND translate the Windows path to a WSL mount (/mnt/c/...).
    // WMUX_REMOTE / WMUX_REMOTE_TOKEN ride along so a devcontainer launched from
    // this WSL shell inherits them and its CLI can reach wmux over the bridge
    // (issue #19). Harmless when unset — WSLENV skips a variable with no value.
    env.WSLENV = env.WSLENV ? `${env.WSLENV}:${WSL_ENV_PASSTHROUGH}` : WSL_ENV_PASSTHROUGH;
    // What the bash integration needs inside the distro (#428): the Windows JS
    // runtime that can reach the pipe, under a name of its own (see
    // WSL_ENV_PASSTHROUGH), and the script, so the line a user adds to
    // ~/.bashrc does not depend on where wmux is installed. Nothing loads it
    // for them: wsl.exe starts the distro's own login shell, and wmux could
    // only hand that an rc file by replacing the shell or writing to the
    // distro's home.
    if (env.WMUX_NODE) env.WMUX_WSL_NODE = env.WMUX_NODE;
    env.WMUX_BASH_SCRIPT = path.join(integrationDir, 'wmux-bash-integration.sh');
    // A restored WSL/POSIX cwd (issue #60) can't be a Win32 process cwd (error
    // 267). Open it INSIDE the distro via --cd instead; the Win32-side cwd is
    // sanitized to a valid Windows dir by the caller.
    //
    // --cd is BEST-EFFORT: WSL applies it before the interactive login shell
    // reads its rc, so a distro whose /etc/profile or ~/.profile cds to $HOME
    // discards it and the pane opens at home. See docs/config.md.
    return ['--cd', wslCdArg(cwd)];
  }
  return [];
}

/**
 * Git Bash's arguments when it loads wmux's integration (#427, see
 * `gitBashIntegrationArgs`), or null to leave the shell alone. The script is
 * checked first, like PowerShell's: bash given an --init-file it cannot read
 * would skip the user's ~/.bashrc as well.
 */
export function gitBashArgs(
  shell: string,
  extraArgs: readonly string[],
  integrationDir: string,
  env: { [key: string]: string },
): string[] | null {
  const script = path.join(integrationDir, 'wmux-bash-integration.sh');
  const plan = gitBashIntegrationArgs(shell, extraArgs, script);
  if (!plan || !fs.existsSync(script)) return null;
  env.WMUX_BASH_INIT = '1';
  if (plan.login) env.WMUX_BASH_LOGIN = '1';
  return plan.args;
}

function nonBlankCommands(commands: readonly unknown[] | undefined): string[] {
  return (commands ?? []).filter((cmd): cmd is string => typeof cmd === 'string' && cmd.trim().length > 0);
}

/**
 * A WSL spec that fell back to another shell, or resolved to something that is
 * not WSL: its startup commands are not typed (#395). The fallback can change
 * the shell language, or drop the requested distro's arguments.
 */
function lostRequestedWsl(requestedCommand: string, resolved: string | undefined, shellType: string): boolean {
  return getShellType(requestedCommand) === 'wsl' && (resolved === undefined || shellType !== 'wsl');
}

const WSL_UNC_RE =/^\\\\(?:wsl\.localhost|wsl\$)\\[^\\]+(\\.*)?$/i;

/**
 * What `wsl --cd` gets for a saved cwd. wsl.exe EXITS (ERROR_FILE_NOT_FOUND /
 * ERROR_PATH_NOT_FOUND) on a Windows-spelled directory that does not exist, so
 * the restored pane never starts, while a missing POSIX path only lands in `/`.
 * So a WSL UNC path becomes its POSIX spelling (no stat, which could wake the
 * distro), a drive path is passed only if it still exists, and anything else
 * opens at the distro home.
 */
function wslCdArg(cwd: string | undefined): string {
  if (!cwd) return '~';
  if (isPosixPath(cwd)) return cwd;
  const unc = WSL_UNC_RE.exec(cwd);
  if (unc) return (unc[1] || '\\').replace(/\\/g, '/');
  if (/^[a-zA-Z]:[\\/]/.test(cwd)) {
    try {
      if (fs.statSync(cwd).isDirectory()) return cwd;
    } catch {
      // gone or unreadable: fall through to the distro home
    }
  }
  return '~';
}

/**
 * The shell spec a live PTY reports back on reuse: the caller's own spec when
 * the requested executable is what runs, the substituted shell when it is not,
 * and nothing when no spec resolved at all (see the note at the call site).
 */
function launchShellFor(spec: string, requested: string | undefined, shell: string): string {
  if (requested === undefined) return '';
  return requested === shell ? spec : shell;
}

/**
 * Arguments appended after the shell-type args. A spec's own args apply only
 * when the REQUESTED executable resolved — a fallback to the default shell
 * must not inherit ssh's destination. A bare "Git Bash" alias that landed on
 * Git's launcher gets the login flags every other Git Bash entry point uses
 * (#252, see GIT_BASH_LOGIN_ARGS); a path the user wrote out is left alone.
 */
export function extraArgsForSpec(spec: { command: string; args: string[] }, requested: string | undefined): string[] {
  if (!requested) return [];
  if (spec.args.length > 0) return spec.args;
  if (bashAlias(spec.command) && isGitBashLauncher(requested)) return [...GIT_BASH_LOGIN_ARGS];
  return [];
}

interface PtyEntry {
  pty: pty.IPty;
  dataListeners: Set<(data: string) => void>;
  exitListeners: Set<(code: number) => void>;
  // Serial queue: long writes are split into ConPTY-friendly chunks and
  // appended here so concurrent calls cannot interleave inside a single paste.
  writeChain: Promise<void>;
  pendingChunks: number;
  alive: boolean;
  awaitingInheritedCursor: boolean;
  deferredDA1: boolean;
  // True once this class has written a DA1 reply to the PTY's stdin. A shell
  // that never asked for it (bash, zsh) keeps it as type-ahead, so typed
  // startup commands go in behind a Ctrl-U (startup-commands.ts).
  da1Replied: boolean;
  // Last applied size. Used to drop redundant same-size resizes, which would
  // otherwise make the shell (PSReadLine/oh-my-posh) redraw the prompt for no
  // reason — a cause of the doubled prompt on startup.
  cols: number;
  rows: number;
  // Keep the resolved executable and launch spec with the live PTY, so a
  // reattachment cannot replace its arguments with changed renderer preferences.
  shell: string;
  launchShell: string;
  startupConsumed: boolean;
}

export interface CreateOptions {
  shell: string;
  cwd: string;
  env: Record<string, string>;
  cols?: number;
  rows?: number;
  /** A fresh shell must start below restored output, not redraw over its first row. */
  conptyInheritCursor?: boolean;
  /** When provided, use this as the PTY key instead of generating a new one.
   *  This keeps Surface IDs and PTY IDs in sync for reliable re-attachment. */
  surfaceId?: SurfaceId;
  /** Quick-launch profile commands (issue #32), agent commands, restore's
   *  `claude --resume`. PtyManager delivers them itself, always — baked into
   *  PowerShell's integration, or typed once the shell is ready (#251) — so
   *  `startupCommandsConsumed` is true whenever any were given and a caller
   *  must never type them a second time. */
  startupCommands?: string[];
}

/** What `create()` hands back. */
export interface CreateResult {
  id: SurfaceId;
  shell: string;
  /** User launch spec with its arguments, or the substituted shell on fallback. */
  launchShell: string;
  /** True when startup commands were given: PtyManager owns their delivery. */
  startupCommandsConsumed: boolean;
  reused: boolean;
  /**
   * The spec that was asked for when it did NOT resolve and the default shell
   * was spawned instead (#252). That fallback used to be a console.warn in a
   * log nobody reads, so a Settings choice that could not be honoured looked
   * exactly like a Settings choice that was ignored.
   */
  shellFallbackFrom?: string;
}

// Primary Device Attributes (DA1). oh-my-posh / PSReadLine probe the terminal
// with a DA1 query and block briefly for the reply before drawing the prompt.
//
// xterm answers DA1 too, but its reply travels a slow multi-process round-trip
// (main → renderer → xterm → renderer → main → pty). That latency is the cause
// of three symptoms users saw: the reply arriving after the prompt was drawn and
// leaking onto the command line as `\x1b[?62;4;9;22c`; and, once xterm's reply
// was suppressed to stop that leak, the probe getting no reply at all — so the
// prompt stalled ~3-5s on the probe's timeout and re-rendered (a doubled prompt).
//
// Answering here, in the same process as the PTY, is effectively instant, so the
// probe is satisfied before the prompt draws: one clean prompt, no junk, no
// stall. xterm's own DA1 reply is suppressed in useTerminal so this is the only
// one. The query is `\x1b[c` or `\x1b[<n>c` (no `?`/`>`/`=` prefix — those are
// the reply / DA2 / DA3 forms, which this deliberately does not match). The
// reply advertises the same attributes xterm-with-image did (62=VT220, 4=Sixel,
// 9, 22=ANSI color) so image-capable apps still detect support.
// eslint-disable-next-line no-control-regex -- ESC is intentional: this matches the DA1 query byte-for-byte
const DA1_QUERY = /\x1b\[\d*c/;
const DA1_REPLY = '\x1b[?62;4;9;22c';
// ConPTY stops accepting the inherited cursor once DA1 completes startup.
// eslint-disable-next-line no-control-regex -- Match xterm's cursor-position reply, not ordinary input.
const CURSOR_POSITION_REPLY = /^\x1b\[\d+;\d+R$/;

export class PtyManager {
  private ptys = new Map<SurfaceId, PtyEntry>();

  /**
   * Optional on-disk record of every PID spawned here, so the next launch can
   * tree-kill whatever this process left running if it dies without reaching
   * `killAll()` (issue #139). Optional rather than constructed internally
   * because tests spawn real PTYs: without an explicit ledger they must not
   * touch — let alone overwrite — the ledger of the wmux instance the user has
   * running on the same machine.
   */
  constructor(private readonly ledger: PtyLedger | null = null) {}

  // ConPTY's input pipe silently drops bytes when a single write outruns the
  // foreground process. Splitting at ~1 KB keeps every chunk well under the
  // pipe buffer; setImmediate between chunks lets ConPTY drain without adding
  // perceptible latency.
  private static readonly CHUNK_THRESHOLD = 1024;
  private static readonly CHUNK_SIZE = 1024;

  /** The live PTY already registered under this surface id, as a create() answer. */
  private reuseLive(surfaceId: SurfaceId | undefined): CreateResult | null {
    const existing = surfaceId ? this.ptys.get(surfaceId) : undefined;
    if (!surfaceId || !existing?.alive) return null;
    return { id: surfaceId, shell: existing.shell, launchShell: existing.launchShell, startupCommandsConsumed: existing.startupConsumed, reused: true };
  }

  create(options: CreateOptions): CreateResult {
    const id: SurfaceId = options.surfaceId ?? `surf-${uuidv4()}` as SurfaceId;

    // Idempotent per surfaceId. React StrictMode (dev) double-mounts the terminal
    // component, and the renderer's `pty.has()` check is async — so create() can
    // fire twice for the same surface before the first spawn registers. Without
    // this guard the second call spawns a SECOND PowerShell process under the
    // same id: both stream to the renderer (doubled prompt + every keystroke
    // echoed twice) and the first leaks as an orphan. Reuse the live PTY instead.
    const reused = this.reuseLive(options.surfaceId);
    if (reused) return reused;

    // Split "ssh user@host"-style specs into executable + args (issue #78).
    // Extra args only apply when the REQUESTED executable resolved — if we fell
    // back to the default shell, its command line must not inherit ssh's args.
    const spec = parseShellSpec(options.shell);
    // A POSIX cwd forces wsl.exe — pwsh/cmd cannot open that directory at all
    // and would silently start in %USERPROFILE% instead of the project.
    //
    // On a miss this resolves `spec.command` twice — here, and again inside
    // resolveShell's fallback. That used to be two `where` invocations per pane
    // on the slowest path; resolveExistingShellPath memoizes since #176, so the
    // second is a Map lookup. Left as-is because the duplication is what keeps
    // `requested` (did the REQUESTED shell resolve?) separable from `shell`
    // (what we will actually spawn), which is what shellExtraArgs depends on.
    const requested = resolveExistingShellPath(spec.command);
    const shell = resolveShellForCwd(requested ?? resolveShell(spec.command), options.cwd);
    // Keep arguments only for the requested executable, not a fallback or the
    // WSL shell substituted for a POSIX directory. Reuse returns this snapshot.
    // No spec at all stays empty: the resolved path is versioned for a Store
    // PowerShell (#334), so inheriting it would pin tabs to a folder an update deletes.
    const launchShell = launchShellFor(options.shell, requested, shell);
    const shellExtraArgs = extraArgsForSpec(spec, requested);
    const shellType = getShellType(shell);
    const integrationDir = getShellIntegrationPath();
    const cliPath = getCliPath();
    // Filter out undefined values from process.env before merging
    const processEnvClean = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
    );
    // WMUX_CLI is a .js path, so anything that wants to RUN it needs a JS
    // runtime too — and the host process is not reliably one (issue #187:
    // OpenCode's `process.execPath` is the compiled `opencode.exe`, and node
    // can be installed yet absent from the PATH a given agent inherited).
    // wmux resolves it once, in the process best placed to look, and declares
    // the answer alongside the script it applies to.
    const nodeRuntime = getNodeRuntime();
    const env: { [key: string]: string } = {
      ...processEnvClean,
      ...options.env,
      WMUX: '1',
      WMUX_SURFACE_ID: id,
      WMUX_PIPE: getPipePath(),
      WMUX_PIPE_TOKEN: readPipeToken(),
      WMUX_CLI: cliPath,
      WMUX_NODE: nodeRuntime.path,
    };
    // Only set when true. A consumer that spawns WMUX_NODE without honouring
    // this opens a second wmux window instead of running a script, so the
    // variable's presence — not its value — is the signal, and an absent one
    // must never read as "yes".
    if (nodeRuntime.electron) env.WMUX_NODE_ELECTRON = '1';

    // Make bare `wmux` resolvable in every spawned shell AND all its children
    // (Claude Code's Bash tool, hook scripts, the orchestrator coordinator) by
    // prepending the cli-bin shim dir to PATH. PATH inherits down the process
    // tree regardless of shell/login/interactive state — which is exactly what
    // the interactive `wmux` shell function cannot reach. Prepend (not append)
    // so this instance's shim wins; it is instance-scoped via $WMUX_CLI/$WMUX_PIPE
    // anyway. The Windows env key is `Path`, so match case-insensitively.
    // The .ps1 shim dir goes AHEAD of cli-bin when — and only when — wmux has
    // verified PowerShell will run it (issue #154). PowerShell prefers a .ps1
    // over every PATHEXT entry, so this is what takes cmd.exe's argument parser
    // out of the PowerShell path; unverified, it is left off entirely rather
    // than risk a `wmux` that errors instead of merely mis-quoting. Order does
    // not matter to any other shell: bash and cmd.exe ignore .ps1 files.
    const cliBinDir = getCliBinPath();
    const shimDirs = [powerShellShimDir(), cliBinDir].filter((d): d is string => d !== null);
    shimDirs.unshift(...codexShimDirsForPane(shellType, nodeRuntime, cliBinDir, cliPath, env));
    const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    const prefix = shimDirs.join(path.delimiter);
    env[pathKey] = env[pathKey] ? `${prefix}${path.delimiter}${env[pathKey]}` : prefix;

    // Route CLI link-openers through wmux (WSL only). The shell's own rc may
    // override this; Windows panes keep whatever BROWSER they had, because the
    // shim is a POSIX script and native tools like `gh` cannot run it.
    Object.assign(env, browserEnvFor(shellType));

    const args = gitBashArgs(shell, shellExtraArgs, integrationDir, env)
      ?? [...buildShellArgs(shellType, env, integrationDir, options.cwd), ...shellExtraArgs];
    // Claude Code in this pane reads the distro's own ~/.claude (#428). This
    // only arms a timer; the distro is looked at once it is up, off this loop.
    if (shellType === 'wsl') noteWslPaneOpened();

    // Quick-launch startup commands (issue #32). Run them as part of the shell's
    // own initialization — BEFORE the first interactive prompt — instead of
    // injecting them later as keystrokes (`pty.write('<cmd>\r')`).
    //
    // The keystroke approach raced the shell's init-time terminal queries: with
    // oh-my-posh/PSReadLine, ConPTY answers a Device Attributes query (DA1) by
    // writing `\x1b[?62;4;9;22c` onto the shell's stdin. If that response landed
    // on the prompt the same instant our injected `<cmd>\r` arrived, PSReadLine
    // merged them into one bogus executed line (e.g. `62;4;9;22ccls`). Baking the
    // commands into the integration script (via WMUX_STARTUP_COMMANDS) removes
    // the race: they run during init and the first prompt render — the only one
    // that triggers the leaky query — happens afterward, exactly as it does for a
    // plain terminal that shows no junk.
    const requestedStartupCommands = nonBlankCommands(options.startupCommands);
    const startupCommands = lostRequestedWsl(spec.command, requested, shellType) ? [] : requestedStartupCommands;
    //
    // Every other shell (cmd, bash, WSL, PowerShell without the integration)
    // has no such seam and gets them TYPED — but by this class, gated on the
    // shell actually being ready, not by each caller on its own timer (#251,
    // see startup-commands.ts). Either way PtyManager has taken them, so
    // `startupCommandsConsumed` is simply "were there any".
    const bakeIntoInit = startupCommands.length > 0 && shellType === 'powershell' && !!env.WMUX_PS1_SCRIPT;
    if (bakeIntoInit) {
      // Newlines survive the env block; the integration script trims each line
      // (so a stray CR is harmless) and runs it via Invoke-Expression.
      env.WMUX_STARTUP_COMMANDS = startupCommands.join('\n');
    }
    const startupCommandsConsumed = requestedStartupCommands.length > 0;

    // CreateProcess fails with error 267 (ERROR_DIRECTORY) when the working dir
    // isn't a real directory, and node-pty surfaces that as an opaque "Cannot
    // create process, error code: 267" — the pane just dies. Two ways to get
    // there, both fixed by falling back to a directory that exists:
    //
    //  - a POSIX/WSL cwd restored from session.json (issue #60) is never a valid
    //    Win32 working dir. WSL itself still reaches the POSIX path via --cd above.
    //  - a Win32 cwd that has since been deleted, or has not been created yet:
    //    an agent spawned into a git worktree that was removed after its wave, or
    //    ordered before `git worktree add` finished. The cwd comes from session
    //    state / CLI args, so it must not be trusted to still exist at spawn time.
    const spawnCwd = resolveSpawnCwd(options.cwd);

    const spawnOptions: pty.IWindowsPtyForkOptions = {
      name: 'xterm-256color',
      cols: options.cols ?? 80,
      rows: options.rows ?? 24,
      cwd: spawnCwd,
      env,
      useConpty: true,
      conptyInheritCursor: options.conptyInheritCursor === true,
      // The OS-inbox ConPTY garbles fast TUI repaints (stray inverse cells at
      // the app's cursor position — issues #23/#30). Use node-pty's bundled
      // modern conpty.dll instead; it resolves relative to the loaded
      // conpty.node, so prebuilds/win32-x64/conpty/ must ship in the package.
      useConptyDll: true,
    };
    let ptyProcess: pty.IPty;
    try {
      ptyProcess = pty.spawn(shell, args, spawnOptions);
    } catch (err) {
      console.warn('[wmux] spawn with bundled conpty.dll failed, retrying with inbox ConPTY:', err);
      ptyProcess = pty.spawn(shell, args, { ...spawnOptions, useConptyDll: false });
    }

    // node-pty re-throws unrecognised socket errors out of a libuv callback
    // unless the terminal already carries error listeners, and it registers
    // none of its own — so an error on this pane's pipe crashes the main
    // process and every other pane with it (issue #150). Claim the error here
    // and let the pane die alone.
    attachErrorSink(ptyProcess as unknown as Parameters<typeof attachErrorSink>[0], (err) => {
      console.warn(`[wmux] pty ${id} socket error (contained):`, err);
    });

    const entry: PtyEntry = {
      pty: ptyProcess,
      dataListeners: new Set(),
      exitListeners: new Set(),
      writeChain: Promise.resolve(),
      pendingChunks: 0,
      alive: true,
      awaitingInheritedCursor: spawnOptions.conptyInheritCursor === true,
      deferredDA1: false,
      da1Replied: false,
      cols: spawnOptions.cols ?? 80,
      rows: spawnOptions.rows ?? 24,
      shell,
      launchShell,
      startupConsumed: startupCommandsConsumed,
    };

    ptyProcess.onData((data) => {
      // Killed, and its surface id already runs a new shell (#504): what the old
      // one still had in its pipe is not the new one's output.
      if (this.replaced(id, entry)) return;
      // Answer DA1 probes in-process so the prompt never stalls or leaks the
      // reply (see DA1_QUERY note above). Only the escape character is common
      // enough to warrant the cheap guard before the regex scan.
      if (entry.alive && data.indexOf('\x1b[') !== -1 && DA1_QUERY.test(data)) {
        if (entry.awaitingInheritedCursor) entry.deferredDA1 = true;
        else {
          try { ptyProcess.write(DA1_REPLY); entry.da1Replied = true; } catch { /* pty disposed between events */ }
        }
      }
      for (const listener of entry.dataListeners) {
        listener(data);
      }
    });

    ptyProcess.onExit(({ exitCode }) => {
      entry.alive = false; // stops any in-flight chunked write
      if (typeof ptyProcess.pid === 'number') this.ledger?.remove(ptyProcess.pid);
      for (const listener of entry.exitListeners) {
        listener(exitCode);
      }
      // Only its own entry: a surface put to sleep and woken again (#504) has a
      // new shell under this id before the old one's exit arrives.
      if (this.ptys.get(id) === entry) this.ptys.delete(id);
    });

    // Recorded after the listeners are attached but before returning, so a
    // crash between here and the first user keystroke still leaves a trail.
    if (typeof ptyProcess.pid === 'number' && ptyProcess.pid > 0) {
      this.ledger?.add(ptyProcess.pid, path.basename(shell));
    }

    this.ptys.set(id, entry);
    // After the entry is registered (onData/write look it up by id) and before
    // any output can arrive — node-pty delivers data asynchronously.
    if (startupCommands.length > 0 && !bakeIntoInit) this.typeStartupCommands(id, entry, startupCommands);
    const fellBack = spec.command !== '' && requested === undefined;
    return { id, shell, launchShell, startupCommandsConsumed, reused: false, ...(fellBack ? { shellFallbackFrom: spec.command } : {}) };
  }

  /**
   * Deliver commands to a shell that is ALREADY running — a workspace manifest
   * pane whose `after`/`waitFor` held it back (#284). Same readiness gate as a
   * cold start (#251), so there is still exactly one way wmux types into a
   * pane. False when there is no live PTY for the surface.
   */
  deliverCommands(id: SurfaceId, commands: string[]): boolean {
    const entry = this.ptys.get(id);
    if (!entry?.alive) return false;
    const cmds = commands.filter((cmd) => typeof cmd === 'string' && cmd.trim().length > 0);
    if (cmds.length > 0) this.typeStartupCommands(id, entry, cmds);
    return true;
  }

  /** Keystroke delivery for shells with no init seam — see startup-commands.ts. */
  private typeStartupCommands(id: SurfaceId, entry: PtyEntry, commands: string[]): void {
    const discardable = ctrlUDiscardsLine(getShellType(entry.shell));
    const cancel = deliverStartupCommandsWhenReady(
      {
        onData: (cb) => this.onData(id, cb),
        write: (data) => this.write(id, data),
        isAlive: () => entry.alive,
        discardLine: () => discardable && entry.da1Replied,
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
        log: (message) => console.log(`[wmux] pty ${id}: ${message}`),
      },
      commands,
    );
    // A pane closed before its shell was ready must not leave timers behind.
    entry.exitListeners.add(() => cancel());
  }

  write(id: SurfaceId, data: string): void {
    const entry = this.ptys.get(id);
    if (!entry || !entry.alive || data.length === 0) return;
    if (entry.awaitingInheritedCursor && CURSOR_POSITION_REPLY.test(data)) {
      // Protocol replies must not wait behind a paste while ConPTY is waiting
      // for startup. Submit CPR before allowing any DA1 to complete the probe.
      try {
        entry.pty.write(data + (entry.deferredDA1 ? DA1_REPLY : ''));
        if (entry.deferredDA1) entry.da1Replied = true;
        entry.awaitingInheritedCursor = false;
        entry.deferredDA1 = false;
      } catch { /* pty disposed between lookup and reply */ }
      return;
    }

    // Fast path: single keystrokes, control sequences, short responses bypass
    // the queue entirely so typing latency is unchanged.
    if (data.length <= PtyManager.CHUNK_THRESHOLD && entry.pendingChunks === 0) {
      try {
        entry.pty.write(data);
      } catch {
        // pty was killed between get() and write()
      }
      return;
    }

    // Slow path: long paste — enqueue behind any in-flight chunked writes so
    // their bytes can't interleave.
    entry.pendingChunks++;
    entry.writeChain = entry.writeChain
      .then(() => this.writeChunked(entry, data))
      .finally(() => {
        entry.pendingChunks = Math.max(0, entry.pendingChunks - 1);
      });
  }

  private writeChunked(entry: PtyEntry, data: string): Promise<void> {
    return new Promise<void>((resolve) => {
      let offset = 0;
      const writeNext = () => {
        if (!entry.alive || offset >= data.length) {
          resolve();
          return;
        }
        const end = Math.min(offset + PtyManager.CHUNK_SIZE, data.length);
        try {
          entry.pty.write(data.slice(offset, end));
        } catch {
          // pty disposed mid-paste — abandon the rest silently
          resolve();
          return;
        }
        offset = end;
        setImmediate(writeNext);
      };
      writeNext();
    });
  }

  resize(id: SurfaceId, cols: number, rows: number): void {
    const entry = this.ptys.get(id);
    // `alive`, not just presence: the exit handler clears the flag before the
    // entry leaves the map, and node-pty throws "Cannot resize a pty that has
    // already exited" for anything in that window. A pane reflowing while its
    // shell exits hits it, and this runs in the main process, where an
    // unhandled throw is a crash rather than a warning. write() has guarded
    // this way for a while; resize() was the one PTY entry point that didn't.
    if (!entry || !entry.alive) return;
    // Drop no-op resizes: a same-size resize still makes the shell redraw its
    // prompt (doubled-prompt cause). Only forward genuine size changes.
    if (cols === entry.cols && rows === entry.rows) return;
    entry.cols = cols;
    entry.rows = rows;
    try {
      entry.pty.resize(cols, rows);
    } catch {
      // Exited between the liveness check and the call — nothing to resize.
    }
  }

  /**
   * Drop ConPTY's own copy of the screen, to match a renderer-side clear (#434).
   *
   * ConPTY renders the console into a buffer of its own and diffs every repaint
   * against it. Clearing xterm alone leaves that buffer, and the cursor in it,
   * where they were: the next echoed keystroke comes back as an absolute CUP to
   * the old bottom row, so the prompt jumps down over the emptied screen. Clearing
   * ConPTY first re-bases it to the top, which is what VS Code does for its
   * "Clear" too.
   *
   * node-pty's `clear()` is a no-op outside ConPTY, and the method is checked for
   * rather than assumed so a backend without it (a test double, an older build)
   * is a no-op here as well.
   */
  clear(id: SurfaceId): void {
    const entry = this.ptys.get(id);
    // Same liveness rule as resize(): node-pty throws for an exited pty.
    if (!entry?.alive) return;
    const ptyProcess = entry.pty as Partial<Pick<pty.IPty, 'clear'>>;
    if (typeof ptyProcess.clear !== 'function') return;
    try {
      ptyProcess.clear();
    } catch {
      // Exited between the liveness check and the call — nothing to clear.
    }
  }

  /** Whether another PTY has taken over `entry`'s surface id. */
  private replaced(id: SurfaceId, entry: PtyEntry): boolean {
    const current = this.ptys.get(id);
    return current !== undefined && current !== entry;
  }

  kill(id: SurfaceId): void {
    const entry = this.ptys.get(id);
    if (!entry) return;

    entry.alive = false; // signals any in-flight chunked write to stop
    const pid = entry.pty.pid;
    // Never close a pseudoconsole whose output pipe flow control left paused
    // (#484): ClosePseudoConsole can wait for that pipe to drain, and on the
    // main thread that wait is the whole app.
    this.resume(id);

    // Tree-kill the shell's whole process subtree BEFORE closing the pseudoconsole
    // (issue #65). With `useConptyDll: true`, node-pty's DLL kill path only calls
    // ClosePseudoConsole — it terminates the directly-attached wrapper shell but
    // NOT grandchildren that don't share the console lifetime, notably Claude
    // Code's persistent `-s` backend (`powershell … -s …`), which then orphans.
    // `taskkill /T /F` walks the parent→child snapshot and force-kills the entire
    // tree while it's still intact. Spawned detached + unref'd so it's non-blocking
    // and survives even when this runs from killAll() on app quit.
    if (process.platform === 'win32' && typeof pid === 'number' && pid > 0) {
      try {
        // Absolute path rather than PATH — a writeable dir on PATH could
        // otherwise shadow taskkill.
        const taskkillPath = system32('taskkill.exe');
        const killer = spawn(taskkillPath, ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          detached: true,
          stdio: 'ignore',
        });
        killer.on('error', () => { /* taskkill missing / already gone */ });
        killer.unref();
      } catch {
        // spawn failed (e.g. taskkill unavailable) — fall back to pty.kill below
      }
    }

    try {
      entry.pty.kill();
    } catch {
      // Process may already be dead
    }
    if (typeof pid === 'number') this.ledger?.remove(pid);
    this.ptys.delete(id);
  }

  /**
   * Stop reading this PTY's output (flow control, #484). The child blocks on
   * its next write once the pipe fills; nothing is dropped. Only
   * `pty-flow-control.ts` decides when, and it always resumes.
   */
  pause(id: SurfaceId): void {
    const entry = this.ptys.get(id);
    if (!entry) return;
    try { entry.pty.pause(); } catch { /* exited */ }
  }

  resume(id: SurfaceId): void {
    const entry = this.ptys.get(id);
    if (!entry) return;
    try { entry.pty.resume(); } catch { /* exited */ }
  }

  killAll(): void {
    for (const id of this.ptys.keys()) {
      this.kill(id);
    }
    // Belt and braces: kill() already dropped each PID, but killAll() is the
    // shutdown path and the ledger must not outlive it under any partial failure.
    this.ledger?.clear();
  }

  has(id: SurfaceId): boolean {
    return this.ptys.has(id);
  }

  /**
   * How many PTYs this manager is holding.
   *
   * Recorded at teardown for #150: each live PTY is one node-pty
   * ThreadSafeFunction whose exit callback will fire on the main thread, so
   * "how many were outstanding when the session ended" is the number that says
   * how wide the teardown race was.
   */
  count(): number {
    return this.ptys.size;
  }

  onData(id: SurfaceId, callback: (data: string) => void): () => void {
    const entry = this.ptys.get(id);
    if (!entry) {
      return () => {};
    }
    entry.dataListeners.add(callback);
    return () => entry.dataListeners.delete(callback);
  }

  onExit(id: SurfaceId, callback: (code: number) => void): () => void {
    const entry = this.ptys.get(id);
    if (!entry) {
      return () => {};
    }
    entry.exitListeners.add(callback);
    return () => entry.exitListeners.delete(callback);
  }

  getPid(id: SurfaceId): number | undefined {
    const entry = this.ptys.get(id);
    return entry?.pty.pid;
  }

  /** Every surface with a live PTY. Used by the ssh probe to map processes back to panes. */
  liveSurfaceIds(): SurfaceId[] {
    return Array.from(this.ptys.keys());
  }
}
