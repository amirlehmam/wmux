/**
 * Hermes Agent (`hermes`, NousResearch) integration: a plugin of wmux's own
 * that reports each pane's run state — notifications, approval and clarify
 * prompts ("Needs you"), working/idle, the prompt log and the diff refresh.
 *
 * Hermes has no Claude-style hook file, but its Python plugins register
 * lifecycle hooks (`on_human_input_request`, `pre_llm_call`, `pre_tool_call`,
 * `on_session_end`, ...). The plugin translates those into the Claude Code hook
 * events wmux already models and runs wmux-hook.js for each, so a Hermes pane
 * goes through exactly the path a Claude Code pane does. The mapping and its
 * rules are in resources/hermes-plugin/__init__.py.
 *
 * ── Where ────────────────────────────────────────────────────────────────────
 *
 * `<HERMES_HOME>/plugins/wmux/`, and `<HERMES_HOME>/profiles/<name>/plugins/wmux/`
 * for every named profile (each profile loads only its own plugins) — a
 * directory of wmux's own, so nothing the user wrote is parsed or rewritten.
 * HERMES_HOME is honoured only when absolute; the default is
 * `%LOCALAPPDATA%\hermes` on Windows and `~/.hermes` elsewhere, matching
 * `_platform_default_hermes_home` in hermes_constants.py.
 *
 * ── Which pane ───────────────────────────────────────────────────────────────
 *
 * Hermes runs every session in one shared gateway, whose environment belongs
 * to whichever pane started it: WMUX_SURFACE_ID there is the wrong pane for
 * every other session. The pane comes from the session's CLIENT environment
 * instead, which Hermes forwards only for names listed in
 * `terminal.client_env_passthrough`. So wmux adds HERMES_ROUTING_ENV to that
 * list, merged with what the user has there. None of these names is a
 * credential; the pipe token is read from wmux's token file by the plugin.
 *
 * ── Enabling ─────────────────────────────────────────────────────────────────
 *
 * Hermes plugins are opt-in, and Hermes pins an enabled plugin's contents when
 * it admits it: a plugin whose files changed is not loaded again until
 * `hermes plugins enable` admits the new contents. So wmux runs Hermes's own
 * `hermes -p <profile> plugins enable wmux --no-allow-tool-override` after every
 * change to the files, and whenever `plugins.enabled` does not name it.
 *
 * wmux never edits config.yaml itself: both changes go through Hermes's own CLI
 * (`plugins enable`, `config set`), resolved by absolute path inside the Hermes
 * home so a PATH entry cannot shadow it. Without that binary the plugin is
 * installed but idle and the log says what to run.
 *
 * `plugins.disabled` naming `wmux` (the user ran `hermes plugins disable wmux`)
 * is respected: the files stay current, but wmux enables nothing there.
 *
 * Removal deletes the plugin files wmux can prove are its own (the version
 * marker) and takes the routing names back out of `client_env_passthrough`.
 * The `wmux` entry left in `plugins.enabled` names nothing and is ignored.
 *
 * Nothing is written unless the Hermes home exists: creating it on a machine
 * that never ran Hermes would be the #132 mistake.
 *
 * Checked against Hermes Agent (hermes_cli/plugins.py, plugins_discovery.py,
 * agent/session_client_env.py, the multiplexed gateway) in November 2026, and
 * end to end: a `hermes chat` in one pane reported into that pane while the
 * gateway's own environment named another.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawn } from 'child_process';
import { isWmuxPluginFile, pluginNeedsUpdate } from './agent-plugin-file';

const PLUGIN_FILES = ['plugin.yaml', '__init__.py'] as const;

/**
 * The client env names that pick a pane. Kept in step with `_ROUTING_ENV` in
 * resources/hermes-plugin/__init__.py.
 */
export const HERMES_ROUTING_ENV = [
  'WMUX', 'WMUX_SURFACE_ID', 'WMUX_CLI', 'WMUX_NODE', 'WMUX_NODE_ELECTRON', 'WMUX_PIPE', 'WMUX_INSTANCE',
] as const;

const PASSTHROUGH_KEY = 'terminal.client_env_passthrough';

/** Pure: the platform default Hermes home for this environment. */
export function defaultHermesHome(
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA?.trim();
    return path.join(local || path.join(home, 'AppData', 'Local'), 'hermes');
  }
  return path.join(home, '.hermes');
}

/** `$HERMES_HOME` when absolute, else the platform default. */
export function getHermesHome(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const override = env.HERMES_HOME?.trim();
  return override && path.isAbsolute(override) ? path.normalize(override) : defaultHermesHome(env, home);
}

/** Every home wmux may have written into (current and default), for removal. */
function hermesHomes(env: NodeJS.ProcessEnv, home: string): string[] {
  return [...new Set([getHermesHome(env, home), defaultHermesHome(env, home)])];
}

export function getHermesPluginDir(hermesHome = getHermesHome()): string {
  return path.join(hermesHome, 'plugins', 'wmux');
}

/** A place Hermes loads plugins from: the root profile (`default`) or a named one. */
export interface HermesProfile {
  /** The value for `hermes -p`. */
  name: string;
  /** The directory holding that profile's config.yaml and plugins/. */
  dir: string;
}

const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** The root profile and every named profile under `<home>/profiles/` that has a config. */
export function hermesProfiles(hermesHome: string): HermesProfile[] {
  const out: HermesProfile[] = [{ name: 'default', dir: hermesHome }];
  let names: string[] = [];
  try { names = fs.readdirSync(path.join(hermesHome, 'profiles')); } catch { /* none */ }
  for (const name of names.sort()) {
    const dir = path.join(hermesHome, 'profiles', name);
    if (name !== 'default' && PROFILE_NAME_RE.test(name) && isFile(path.join(dir, 'config.yaml'))) {
      out.push({ name, dir });
    }
  }
  return out;
}

function getPluginSrcDir(): string {
  try {
    const { app } = require('electron') as typeof import('electron');
    if (app.isPackaged) return path.join(process.resourcesPath, 'hermes-plugin');
  } catch { /* not running under Electron */ }
  return path.join(__dirname, '../../resources/hermes-plugin');
}

function readOrNull(filePath: string): string | null {
  try { return fs.readFileSync(filePath, 'utf-8'); } catch { return null; }
}

function isDirectory(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function isFile(p: string): boolean {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

/**
 * Is the directory wmux's? Every file wmux writes there carries the marker, so
 * one of them is proof — which also covers an install interrupted after the
 * first file. A user file without the marker is never ours.
 */
function ownsPluginDir(dir: string): boolean {
  let present = 0;
  for (const name of PLUGIN_FILES) {
    const content = readOrNull(path.join(dir, name));
    if (content === null) continue;
    if (!isWmuxPluginFile(content)) return false;
    present++;
  }
  if (present > 0) return true;
  try { return fs.readdirSync(dir).length === 0; } catch { return true; }
}

/**
 * Pure: the items of the list at `<section>.<key>` in a config.yaml, or null
 * when there is no such list.
 *
 * A line scan, not a YAML parser: block lists (`- x`) and flow lists
 * (`key: [a, "b"]`) under a top-level section. It only decides whether a call
 * to Hermes's own CLI is needed, so a miss costs one redundant, idempotent call.
 */
export function hermesConfigList(yaml: string, section: string, key: string): string[] | null {
  let inSection = false;
  let inList = false;
  let keyIndent = -1;
  let items: string[] | null = null;
  for (const raw of yaml.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      if (inList) return items;
      inSection = line.trimEnd() === `${section}:`;
      continue;
    }
    if (!inSection) continue;
    if (inList) {
      const item = /^\s*-\s*['"]?([^'"\s]+)['"]?\s*$/.exec(line);
      if (item && indent >= keyIndent) { items!.push(item[1]); continue; }
      if (indent <= keyIndent) return items;
      continue;
    }
    const match = /^(\s*)([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!match || match[2] !== key) continue;
    const rest = match[3].trim();
    if (rest.startsWith('[')) {
      return rest.replace(/[[\]'"]/g, '').split(',').map((s) => s.trim()).filter(Boolean);
    }
    inList = true;
    keyIndent = indent;
    items = [];
  }
  return items;
}

/** Pure: does this config.yaml's `plugins.enabled` list name `wmux`? */
export function hermesConfigEnablesWmux(yaml: string): boolean {
  return (hermesConfigList(yaml, 'plugins', 'enabled') ?? []).includes('wmux');
}

/** Pure: has the user switched the plugin off (`hermes plugins disable wmux`)? */
export function hermesConfigDisablesWmux(yaml: string): boolean {
  return (hermesConfigList(yaml, 'plugins', 'disabled') ?? []).includes('wmux');
}

/** Pure: does `terminal.client_env_passthrough` already carry every routing name? */
export function hermesConfigRoutesPanes(yaml: string): boolean {
  const names = hermesConfigList(yaml, 'terminal', 'client_env_passthrough') ?? [];
  return HERMES_ROUTING_ENV.every((n) => names.includes(n));
}

/**
 * Pure: the list `hermes config get` printed — YAML block items (`- X`) or a
 * flow list (`[a, b]`, `[]`). Null when the output is neither.
 */
export function parseHermesListOutput(out: string): string[] | null {
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const items = lines.filter((l) => l.startsWith('- ')).map((l) => l.slice(2).trim().replace(/^['"]|['"]$/g, ''));
  if (items.length) return items;
  const flow = [...lines].reverse().find((l) => l.startsWith('[') && l.endsWith(']'));
  if (flow === undefined) return null;
  return flow.slice(1, -1).split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
}

/** Hermes's own executable inside its home, or null. Never resolved through PATH. */
export function findHermesExecutable(hermesHome: string, platform: NodeJS.Platform = process.platform): string | null {
  const name = platform === 'win32' ? 'hermes.exe' : 'hermes';
  const candidates = [
    path.join(hermesHome, 'bin', name),
    path.join(hermesHome, 'hermes-agent', '.hermes', 'bin', name),
  ];
  return candidates.find(isFile) ?? null;
}

export interface HermesRunResult { code: number | null; stdout: string }

/** Runs `hermes -p <profile> <args>`; resolves on exit, never rejects. */
export type HermesRunner = (hermesHome: string, profile: string, args: string[]) => Promise<HermesRunResult | null>;

/** Run Hermes's own CLI; null when it is not installed in the home. */
const runHermes: HermesRunner = (hermesHome, profile, args) => {
  const exe = findHermesExecutable(hermesHome);
  if (!exe) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const child = spawn(exe, ['-p', profile, ...args], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, HERMES_HOME: hermesHome },
      });
      let stdout = '';
      child.stdout?.on('data', (chunk: Buffer) => { if (stdout.length < 65_536) stdout += chunk.toString('utf-8'); });
      const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 120_000);
      child.on('error', (err) => { clearTimeout(timer); console.warn('[wmux] hermes failed to start:', err); resolve({ code: null, stdout }); });
      child.on('exit', (code) => { clearTimeout(timer); resolve({ code, stdout }); });
    } catch (err) {
      console.warn('[wmux] hermes failed to start:', err);
      resolve({ code: null, stdout: '' });
    }
  });
};

/**
 * Set `client_env_passthrough` to its current value with `add` added and
 * `drop` removed, through Hermes's own `config get` / `config set`. Returns
 * whether the list now holds what was asked.
 */
async function updatePassthrough(
  run: HermesRunner, hermesHome: string, profile: string, add: readonly string[], drop: readonly string[],
): Promise<boolean> {
  const got = await run(hermesHome, profile, ['config', 'get', PASSTHROUGH_KEY]);
  if (!got || got.code !== 0) return false;
  const current = parseHermesListOutput(got.stdout);
  if (current === null) {
    console.warn(`[wmux] Could not read ${PASSTHROUGH_KEY} for Hermes profile ${profile}; leaving it alone`);
    return false;
  }
  const next = [...current.filter((n) => !drop.includes(n)), ...add.filter((n) => !current.includes(n))];
  if (next.length === current.length && next.every((n, i) => n === current[i])) return true;
  const set = await run(hermesHome, profile, ['config', 'set', PASSTHROUGH_KEY, JSON.stringify(next)]);
  return !!set && set.code === 0;
}

export interface HermesPluginOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  srcDir?: string;
  /** Test seam: replaces every call to Hermes's own CLI. */
  run?: HermesRunner;
}

/** Install (or update) the plugin into one profile and make Hermes load it. */
async function ensureInProfile(
  hermesHome: string, profile: HermesProfile, sources: ReadonlyArray<readonly [string, string]>, run: HermesRunner,
): Promise<void> {
  const dir = getHermesPluginDir(profile.dir);
  if (isDirectory(dir) && !ownsPluginDir(dir)) {
    console.warn(`[wmux] ${dir} exists and is not wmux-managed — leaving it alone`);
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
  let changed = false;
  // PLUGIN_FILES puts the marker file last, so a half-finished install is
  // still one the next launch recognises and completes.
  for (const [name, src] of sources) {
    const target = path.join(dir, name);
    if (pluginNeedsUpdate(src, readOrNull(target))) {
      fs.writeFileSync(target, src, 'utf-8');
      changed = true;
    }
  }
  if (changed) {
    // Bytecode of the previous version must not outlive it.
    fs.rmSync(path.join(dir, '__pycache__'), { recursive: true, force: true });
    console.log('[wmux] Installed the wmux Hermes plugin to', dir);
  }

  const config = readOrNull(path.join(profile.dir, 'config.yaml')) ?? '';
  // A user who ran `hermes plugins disable wmux` meant it: never undo that.
  if (hermesConfigDisablesWmux(config)) {
    if (changed) console.log(`[wmux] The wmux Hermes plugin is disabled in profile ${profile.name}; leaving it off`);
    return;
  }
  if (!hermesConfigRoutesPanes(config)) {
    const ok = await updatePassthrough(run, hermesHome, profile.name, HERMES_ROUTING_ENV, []);
    if (!ok) console.warn(`[wmux] Add ${HERMES_ROUTING_ENV.join(', ')} to ${PASSTHROUGH_KEY} in Hermes profile ${profile.name}`);
  }
  // Re-admit after every change: Hermes does not load an enabled plugin whose
  // files differ from what `plugins enable` admitted.
  if (changed || !hermesConfigEnablesWmux(config)) {
    const res = await run(hermesHome, profile.name, ['plugins', 'enable', 'wmux', '--no-allow-tool-override']);
    if (res === null) console.warn('[wmux] Hermes plugin installed; run `hermes plugins enable wmux` to turn it on');
    else if (res.code === 0) console.log(`[wmux] Enabled the wmux Hermes plugin in profile ${profile.name}`);
    else console.warn(`[wmux] hermes -p ${profile.name} plugins enable wmux exited ${res.code}`);
  }
}

/** Install (or update) the plugin in every Hermes profile and make Hermes load it. */
export async function ensureHermesPlugin(opts: HermesPluginOptions = {}): Promise<void> {
  const env = opts.env ?? process.env;
  const hermesHome = getHermesHome(env, opts.home ?? os.homedir());
  try {
    if (!isDirectory(hermesHome)) return;
    const srcDir = opts.srcDir ?? getPluginSrcDir();
    const sources = PLUGIN_FILES.map((name) => [name, readOrNull(path.join(srcDir, name))] as const);
    if (sources.some(([, src]) => src === null)) {
      console.warn('[wmux] Hermes plugin source not found at', srcDir);
      return;
    }
    // One profile at a time: each step runs Hermes's CLI, which takes a lock on
    // the shared install.
    for (const profile of hermesProfiles(hermesHome)) {
      try {
        await ensureInProfile(hermesHome, profile, sources as ReadonlyArray<readonly [string, string]>, opts.run ?? runHermes);
      } catch (err) {
        console.warn(`[wmux] Failed to install the Hermes plugin in profile ${profile.name}:`, err);
      }
    }
  } catch (err) {
    console.warn('[wmux] Failed to install Hermes plugin:', err);
  }
}

/** Take the plugin back, only from directories wmux can prove are its own. */
export async function removeHermesPlugin(opts: Omit<HermesPluginOptions, 'srcDir'> = {}): Promise<void> {
  const run = opts.run ?? runHermes;
  for (const hermesHome of hermesHomes(opts.env ?? process.env, opts.home ?? os.homedir())) {
    if (!isDirectory(hermesHome)) continue;
    for (const profile of hermesProfiles(hermesHome)) {
      try {
        const dir = getHermesPluginDir(profile.dir);
        if (isDirectory(dir) && ownsPluginDir(dir) && fs.readdirSync(dir).length > 0) {
          for (const name of PLUGIN_FILES) {
            const file = path.join(dir, name);
            const content = readOrNull(file);
            if (content !== null && isWmuxPluginFile(content)) fs.unlinkSync(file);
          }
          fs.rmSync(path.join(dir, '__pycache__'), { recursive: true, force: true });
          if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
          console.log('[wmux] Removed the wmux Hermes plugin from', dir);
        }
        const config = readOrNull(path.join(profile.dir, 'config.yaml')) ?? '';
        const listed = hermesConfigList(config, 'terminal', 'client_env_passthrough') ?? [];
        if (HERMES_ROUTING_ENV.some((n) => listed.includes(n))) {
          await updatePassthrough(run, hermesHome, profile.name, [], HERMES_ROUTING_ENV);
        }
      } catch (err) {
        console.warn(`[wmux] Failed to remove the Hermes plugin from profile ${profile.name}:`, err);
      }
    }
  }
}
