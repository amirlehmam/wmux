/**
 * Consent gate for everything wmux writes outside its own directory (issue #132).
 *
 * wmux integrates with Claude Code, OpenCode, Kiro, omp, pi, Grok, agy and Qwen Code by editing files
 * in the user's home: it appends a block to ~/.claude/CLAUDE.md,
 * ~/.config/opencode/AGENTS.md and ~/.omp/agent/AGENTS.md, writes
 * ~/.kiro/steering/wmux.md, registers eight hook families in ~/.claude/settings.json
 * (and in the same file inside each running WSL distro, #428),
 * installs pi's scoped instructions and status extension into
 * ~/.pi/agent/extensions/wmux/, points chrome-devtools-mcp at its own CDP proxy, and
 * installs an OpenCode orchestrator plugin.
 *
 * It also used to install a Claude Code plugin, which is deprecated and gone
 * (issue #239). Its uninstall is not: see `removeOrchestratorPlugin`.
 *
 * All of that used to happen unconditionally on every launch, with no prompt and
 * no record of a decision — so deleting any of it was futile, because the next
 * launch simply put it back. As #132 put it, the app modifies global config
 * "without permission and/or warning". Idempotence and consent pull in opposite
 * directions, and the code only implemented the first.
 *
 * The fix is a decision stored in wmux's OWN settings file (%APPDATA%\wmux),
 * never in the files being written:
 *
 *   unset     nothing has been written yet; ask on first launch
 *   granted   apply the features that are switched on
 *   declined  write nothing, and take back anything a previous version wrote
 *
 * `declined` is deliberately sticky and re-asserted on every launch: a user who
 * says no once should not have to say it again after an update, and should not
 * have to hand-delete the leftovers either.
 *
 * That makes this module the ONLY way in. None of the `*-context.ts` writers
 * imported below (claude, opencode, kiro, omp, pi, grok, agy, qwen) may be
 * called directly from startup any more — route it through here.
 *
 * Claude Code's half also reaches the extra config dirs listed in
 * `claudeConfigDirs`. `claudeConfigDirsApplied` records, per dir, the features
 * wmux installed there, and `reconcile` removes only those: unlike `~/.claude`,
 * no version ever wrote to a listed dir unasked, so anything unrecorded is the
 * user's. The record is also the only trace of a dir taken off the list.
 */
import {
  ensureClaudeContext,
  ensureClaudeHooks,
  ensureChromeDevtoolsConfig,
  removeClaudeContext,
  removeClaudeHooks,
  removeChromeDevtoolsConfig,
  removeOrchestratorPlugin,
} from './claude-context';
import {
  ensureOpencodeContext,
  ensureOpencodePlugin,
  removeOpencodeContext,
  removeOpencodePlugin,
} from './opencode-context';
import { ensureKiroContext, removeKiroContext } from './kiro-context';
import { ensureOmpContext, removeOmpContext, ensureOmpExtension, removeOmpExtension } from './omp-context';
import {
  ensureGrokContext,
  ensureGrokHooks,
  removeGrokContext,
  removeGrokHooks,
} from './grok-context';
import {
  ensurePiExtension,
  removePiContext,
  removePiExtension,
} from './pi-context';
import { ensureAgyPlugin, removeAgyPlugin } from './agy-context';
import { ensureHermesPlugin, removeHermesPlugin } from './hermes-context';
import {
  ensureQwenContext,
  ensureQwenHooks,
  ensureQwenMcp,
  removeQwenContext,
  removeQwenHooks,
  removeQwenMcp,
} from './qwen-context';
import { setWslClaudeHooksWanted } from './wsl-claude-hooks';
import { normalizeConfigDirEntry, resolveClaudeConfigDirs, type ClaudeConfigDirEntry } from './claude-config-dirs';
import { loadSettings, saveSetting } from './settings-store';

export type IntegrationDecision = 'unset' | 'granted' | 'declined';

/**
 * The four things wmux writes, split the way a user would reason about them
 * rather than the way the code is organised — each one is independently useful
 * and independently refusable.
 */
export type IntegrationFeature = 'instructions' | 'hooks' | 'orchestrator' | 'browserMcp';

export const INTEGRATION_FEATURES: IntegrationFeature[] = [
  'instructions',
  'hooks',
  'orchestrator',
  'browserMcp',
];

export interface IntegrationConsent {
  decision: IntegrationDecision;
  features: Record<IntegrationFeature, boolean>;
  decidedAt?: number;
}

/** What Settings shows: the decision, plus each listed config dir and its status. */
export interface IntegrationState extends IntegrationConsent {
  claudeConfigDirs: ClaudeConfigDirEntry[];
}

const SETTINGS_KEY = 'agentIntegration';
const DIRS_KEY = 'claudeConfigDirs';
const APPLIED_KEY = 'claudeConfigDirsApplied';

/** The features that write into a Claude Code config dir. */
const CLAUDE_FEATURES = ['instructions', 'hooks', 'browserMcp'] as const;
type ClaudeFeature = (typeof CLAUDE_FEATURES)[number];

/** Every feature on: what "yes" means, and what every pre-0.40 install already had. */
const ALL_ON: Record<IntegrationFeature, boolean> = {
  instructions: true,
  hooks: true,
  orchestrator: true,
  browserMcp: true,
};

export const DEFAULT_CONSENT: IntegrationConsent = { decision: 'unset', features: { ...ALL_ON } };

/** Exact disclosure shown before wmux writes outside its own data directory. */
export const INTEGRATION_CONSENT_DETAIL =
  'wmux can teach your coding agents to drive its browser panel, markdown views ' +
  'and sidebar status. Doing so edits files in your home directory:\n\n' +
  '  • ~/.claude/CLAUDE.md, ~/.config/opencode/AGENTS.md, ~/.omp/agent/AGENTS.md\n' +
  '      a wmux section, between markers, leaving your own text untouched\n' +
  '  • ~/.kiro/steering/wmux.md\n' +
  '      a steering file of wmux\'s own; your other Kiro steering is untouched\n' +
  '  • ~/.grok/rules/wmux.md and ~/.grok/hooks/wmux.json (only if Grok is installed)\n' +
  '      files of wmux\'s own; the rules file only when Grok is not already\n' +
  '      reading the ~/.claude/CLAUDE.md section\n' +
  '  • ~/.qwen/QWEN.md and ~/.qwen/settings.json (only if Qwen Code is installed)\n' +
  '      a wmux section in QWEN.md; in settings.json the same status hooks as\n' +
  '      Claude Code below, plus chrome-devtools-mcp — your own keys untouched\n' +
  '  • ~/.claude/settings.json\n' +
  '      eight hook families: PostToolUse, Notification, Stop, SubagentStop,\n' +
  '      SessionStart, UserPromptSubmit, PreToolUse and SessionEnd\n' +
  '  • ~/.claude/settings.json in each running WSL distro (only where Claude Code\n' +
  '      has a settings file there) — the same hooks, for Claude Code in a WSL pane\n' +
  '  • ~/.pi/agent/extensions/wmux/\n' +
  '      scoped pi instructions and independently enabled sidebar reporting\n' +
  '  • ~/.omp/agent/extensions/wmux.js\n' +
  '      an omp extension that reports foreground and background job state\n' +
  '  • ~/.gemini/config/plugins/wmux/ (only if the Antigravity CLI is installed)\n' +
  '      an agy plugin of wmux\'s own that reports each pane\'s conversation\n' +
  '  • %LOCALAPPDATA%\\hermes\\plugins\\wmux\\ and each Hermes profile\'s plugins\\wmux\\\n' +
  '      (~/.hermes/… elsewhere; only if Hermes Agent is installed) — a plugin of wmux\'s\n' +
  '      own that reports status, enabled with Hermes\'s own `hermes plugins enable wmux`;\n' +
  '      the WMUX_* pane names are added to Hermes\'s terminal.client_env_passthrough\n' +
  '      with `hermes config set` so each session reports into its own pane\n' +
  '  • ~/.config/opencode/plugin/wmux.js\n' +
  '      the wmux orchestrator plugin for OpenCode\n' +
  '  • ~/.claude/settings.json\n' +
  '      a pinned chrome-devtools-mcp pointed at the browser panel instead of its own Chrome\n' +
  '  • each extra Claude Code config directory listed in wmux\'s claudeConfigDirs setting\n' +
  '      the same CLAUDE.md section, wmux skill, hooks and chrome-devtools-mcp entry\n\n' +
  '"Not now" asks again next launch. "Never" writes nothing and removes anything ' +
  'a previous version added. You can change this any time, feature by feature, ' +
  'in Settings → General.';

/**
 * Normalise whatever is on disk into a usable consent record.
 *
 * Anything unrecognised falls back to `unset` — i.e. to *asking* — rather than
 * to granting. A corrupted settings file must not be a silent yes on the user's
 * behalf, which is the whole complaint in #132.
 */
export function parseConsent(raw: unknown): IntegrationConsent {
  if (!raw || typeof raw !== 'object') return { decision: 'unset', features: { ...ALL_ON } };
  const obj = raw as Record<string, unknown>;
  const decision: IntegrationDecision =
    obj.decision === 'granted' || obj.decision === 'declined' ? obj.decision : 'unset';
  const storedFeatures = (obj.features ?? {}) as Record<string, unknown>;
  const features = { ...ALL_ON };
  for (const feature of INTEGRATION_FEATURES) {
    // Only an explicit `false` turns a feature off. A key added by a later
    // version is missing from an older record, and must default to the same
    // thing a fresh grant would give it, not to off.
    if (storedFeatures[feature] === false) features[feature] = false;
  }
  return {
    decision,
    features,
    decidedAt: typeof obj.decidedAt === 'number' ? obj.decidedAt : undefined,
  };
}

export function readConsent(): IntegrationConsent {
  return parseConsent(loadSettings()[SETTINGS_KEY]);
}

export function writeConsent(consent: IntegrationConsent): void {
  saveSetting(SETTINGS_KEY, consent);
}

export function readIntegrationState(): IntegrationState {
  return { ...readConsent(), claudeConfigDirs: resolveClaudeConfigDirs(loadSettings()[DIRS_KEY]) };
}

/**
 * Install or take back the Hermes plugin, in the order asked (#480 review).
 * Both run Hermes's CLI once or more per profile and are not awaited, so a
 * Status hooks toggle switched off while the startup install was still going
 * through profiles used to let the install finish after the removal, leaving
 * plugin files and the passthrough entry behind with consent off. One chain
 * makes the last request always the last to run.
 */
let hermesChain: Promise<void> = Promise.resolve();
export function syncHermesPlugin(enabled: boolean): Promise<void> {
  hermesChain = hermesChain
    .then(() => (enabled ? ensureHermesPlugin() : removeHermesPlugin()))
    .catch((err) => console.warn('[wmux] Hermes plugin sync failed:', err));
  return hermesChain;
}

/**
 * The Claude Code half of a feature. It installs into the listed config dirs and
 * then the default one, last so that a file written in place and shared through
 * a link ends in the default's form. It removes from the default dir only: wmux
 * cannot tell its own entries from ones the user copied into a listed dir, so it
 * does not remove them here; the record decides that clean-up (`reconcile`).
 */
function applyClaudeFeature(feature: IntegrationFeature, enabled: boolean, dirs: string[]): void {
  const install = (ensure: (configDir?: string) => void): void => {
    for (const dir of dirs) ensure(dir);
    ensure();
  };
  switch (feature) {
    case 'instructions':
      if (enabled) install(ensureClaudeContext);
      else removeClaudeContext();
      break;
    case 'hooks':
      if (enabled) install(ensureClaudeHooks);
      else removeClaudeHooks();
      break;
    case 'browserMcp':
      if (enabled) install(ensureChromeDevtoolsConfig);
      else removeChromeDevtoolsConfig();
      break;
  }
}

/** Apply one feature, or take it back. Split out so `applyConsent` reads as a table. */
function applyFeature(feature: IntegrationFeature, enabled: boolean, claudeDirs: string[]): void {
  applyClaudeFeature(feature, enabled, claudeDirs);
  switch (feature) {
    case 'instructions':
      if (enabled) {
        // Grok after Claude: it writes its rules file only when Grok would not
        // already read the block just put in the default CLAUDE.md.
        ensureOpencodeContext(); ensureKiroContext();
        ensureOmpContext(); ensureGrokContext(); ensureQwenContext();
      } else {
        removeOpencodeContext(); removeKiroContext();
        removeOmpContext(); removeGrokContext(); removeQwenContext();
      }
      break;
    case 'hooks':
      // Which FEATURE a new integration hangs off is a real decision, not a
      // slot. Pi is reconciled after both its instruction and hook flags are known.
      // The OpenCode plugin reports status from under `orchestrator`, which
      // is a pre-existing mismatch deliberately left alone — moving it would
      // silently re-enable a status bridge for every user who switched that
      // toggle off, which is the #132 complaint in reverse.
      // The agy plugin likewise: it reports which conversation a pane holds,
      // the same job Claude's SessionStart hook does from this toggle.
      // Hermes's plugin may run `hermes plugins enable wmux`, so it is not awaited.
      if (enabled) { ensureOmpExtension(); ensureGrokHooks(); ensureAgyPlugin(); ensureQwenHooks(); }
      else { removeOmpExtension(); removeGrokHooks(); removeAgyPlugin(); removeQwenHooks(); }
      syncHermesPlugin(enabled);
      // Claude Code inside WSL distros (#428): the same hooks in each RUNNING
      // distro's ~/.claude/settings.json, in both directions. Asynchronous, and
      // it never wakes a stopped distro, so a stopped one is reconciled when it
      // is next seen running (wsl-claude-hooks.ts).
      setWslClaudeHooksWanted(enabled);
      break;
    case 'orchestrator':
      // The Claude Code half of this feature is DEPRECATED (issue #239) and has
      // no `enabled` branch left: the bundled plugin never loaded — wmux wrote
      // Claude Code's `installed_plugins.json` in a shape it does not read — and
      // parallel orchestration is now something Claude Code does natively and
      // better. Its removal runs in BOTH branches on purpose: a retired
      // integration that cleans up only when you switch it off leaves its
      // wreckage on every machine where the toggle is still on, which is exactly
      // where it already is. Only OpenCode's plugin still has an `enabled` side.
      removeOrchestratorPlugin();
      if (enabled) ensureOpencodePlugin();
      else removeOpencodePlugin();
      break;
    case 'browserMcp':
      if (enabled) ensureQwenMcp();
      else removeQwenMcp();
      break;
  }
}

/**
 * Bring the user's agent config in line with their decision.
 *
 * `unset` writes nothing and removes nothing: the prompt has not been answered
 * yet, and touching either way would pre-empt it.
 *
 * Note that a `granted` decision still *removes* the features that are switched
 * off. Turning a feature off in Settings has to clean up after itself, or the
 * toggle only stops future writes and leaves the current ones in place — which
 * is the same "I deleted it and it came back" complaint one level down.
 *
 * `claudeDirs` holds only dirs whose status is `ok` (claude-config-dirs.ts).
 */
export function applyConsent(consent: IntegrationConsent, claudeDirs: string[] = []): void {
  if (consent.decision === 'unset') return;
  const granted = consent.decision === 'granted';
  for (const feature of INTEGRATION_FEATURES) {
    applyFeature(feature, granted && consent.features[feature], claudeDirs);
  }
  if (granted && (consent.features.instructions || consent.features.hooks)) {
    ensurePiExtension({ instructions: consent.features.instructions, hooks: consent.features.hooks });
  } else {
    removePiExtension();
  }
  removePiContext();
}

/** The stored record, or nothing for whatever in it is unusable. */
function parseApplied(raw: unknown): Map<string, ClaudeFeature[]> {
  const applied = new Map<string, ClaudeFeature[]>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return applied;
  for (const [dir, features] of Object.entries(raw)) {
    if (!Array.isArray(features)) continue;
    const known = CLAUDE_FEATURES.filter((feature) => features.includes(feature));
    if (known.length) applied.set(dir, known);
  }
  return applied;
}

function removeFromDir(feature: ClaudeFeature, dir: string): boolean {
  switch (feature) {
    case 'instructions':
      return removeClaudeContext(dir);
    case 'hooks':
      return removeClaudeHooks(dir);
    case 'browserMcp':
      return removeChromeDevtoolsConfig(dir);
  }
}

/**
 * Remove what is recorded for a dir and no longer wanted there.
 * Returns the features to keep on record under this path.
 */
function cleanUpRecordedDir(
  recordedDir: string,
  recorded: ClaudeFeature[],
  on: ClaudeFeature[],
  okDirs: string[],
): ClaudeFeature[] {
  const dir = normalizeConfigDirEntry(recordedDir);
  if (dir === null) return [];
  const failing = (features: ClaudeFeature[]) => features.filter((feature) => !removeFromDir(feature, dir));

  if (okDirs.includes(recordedDir)) {
    const failed = failing(recorded.filter((feature) => !on.includes(feature)));
    return recorded.filter((feature) => on.includes(feature) || failed.includes(feature));
  }

  // Listed after the ok dirs, a dir that is one of them under another path comes out `duplicate`.
  const resolved = resolveClaudeConfigDirs([...okDirs, dir]);
  switch (resolved[resolved.length - 1].status) {
    case 'missing':
      return recorded;
    case 'default':
      // ~/.claude now leads here. Only D/.claude.json is wmux's alone (the default uses
      // ~/.claude.json); the plugin flag this also clears is set again by the default pass.
      return failing(recorded.filter((feature) => feature === 'browserMcp'));
    case 'duplicate':
      // The features still on are recorded again under the listed path.
      return failing(recorded.filter((feature) => !on.includes(feature)));
    default:
      return failing(recorded);
  }
}

/**
 * Bring every dir in line with the decision: clean up from the record, record
 * what is about to be written, then install. Removal comes first so that the
 * install restores anything a dropped dir shared with a dir that stays.
 * Scope `claude` leaves every other agent alone, for when only the list changed.
 */
function reconcile(consent: IntegrationConsent, scope: 'all' | 'claude'): void {
  if (consent.decision === 'unset') return;
  const settings = loadSettings();
  const on = consent.decision === 'granted' ? CLAUDE_FEATURES.filter((feature) => consent.features[feature]) : [];
  const okDirs = resolveClaudeConfigDirs(settings[DIRS_KEY]).flatMap(({ dir, status }) =>
    status === 'ok' && dir !== null ? [dir] : [],
  );
  const before = parseApplied(settings[APPLIED_KEY]);
  const after = new Map<string, ClaudeFeature[]>();

  for (const [dir, recorded] of before) {
    const kept = cleanUpRecordedDir(dir, recorded, on, okDirs);
    if (kept.length) after.set(dir, kept);
  }
  for (const dir of okDirs) {
    const features = CLAUDE_FEATURES.filter((feature) => on.includes(feature) || after.get(dir)?.includes(feature));
    if (features.length) after.set(dir, features);
  }

  const next = Object.fromEntries(after);
  const saved =
    JSON.stringify(next) === JSON.stringify(Object.fromEntries(before)) || saveSetting(APPLIED_KEY, next);
  // A write that is not on record could never be taken back.
  const installDirs = saved ? okDirs : okDirs.filter((dir) => on.every((feature) => before.get(dir)?.includes(feature)));
  if (scope === 'all') {
    applyConsent(consent, installDirs);
    return;
  }
  for (const feature of CLAUDE_FEATURES) applyClaudeFeature(feature, on.includes(feature), installDirs);
}

/**
 * The first-run prompt. Returns the decision the user made, or `null` when
 * asking was not possible (no Electron, or a dialog that failed) — in which case
 * the caller leaves the decision `unset` and asks again next launch rather than
 * assuming an answer.
 *
 * Deliberately enumerates the exact paths. "wmux would like to integrate with
 * Claude Code" is not consent; naming every file it will edit is.
 */
export async function promptForConsent(parent?: Electron.BrowserWindow): Promise<IntegrationDecision | null> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { dialog } = require('electron') as typeof import('electron');
    const options: Electron.MessageBoxOptions = {
      type: 'question',
      buttons: ['Enable integration', 'Not now', 'Never'],
      defaultId: 0,
      cancelId: 1,
      title: 'wmux — agent integration',
      message: 'Let wmux set up Claude Code, Qwen Code, OpenCode, Kiro, omp, pi, Grok and Hermes?',
      detail: INTEGRATION_CONSENT_DETAIL,
      noLink: true,
    };
    // Parent it to the app window when there is one, so the question arrives
    // attached to the thing it is asking about rather than as a stray dialog.
    const result = parent && !parent.isDestroyed()
      ? await dialog.showMessageBox(parent, options)
      : await dialog.showMessageBox(options);
    if (result.response === 0) return 'granted';
    if (result.response === 2) return 'declined';
    return null; // "Not now" — leave it unset and ask again next launch
  } catch (err) {
    console.warn('[wmux] Could not ask about agent integration:', err);
    return null;
  }
}

/**
 * Startup entry point: apply the standing decision, and ask for one if there
 * isn't any.
 *
 * The `unset` case is the interesting one. An install that predates this gate
 * already HAS every integration written — silently, which is the bug — so on
 * first launch of 0.40.0 there is no honest default. Asking is the answer, and
 * until it is answered nothing further is written; if the user says Never, the
 * removal path takes back what the older version put there.
 */
export async function initAgentIntegration(parent?: Electron.BrowserWindow): Promise<IntegrationConsent> {
  let consent = readConsent();
  if (consent.decision === 'unset') {
    const decision = await promptForConsent(parent);
    if (decision === null) return consent; // ask again next launch
    consent = { decision, features: { ...consent.features }, decidedAt: Date.now() };
    writeConsent(consent);
  }
  reconcile(consent, 'all');
  return consent;
}

/**
 * Settings → General wrote a new decision: persist it and reconcile the files now.
 *
 * `features` is a *sparse* patch, not a whole record — the panel sends one
 * checkbox at a time. Typing it as `Partial<IntegrationConsent>` would say a
 * caller must supply all four, which is neither true nor what the UI does.
 *
 * A patch that only changes `claudeConfigDirs` is not a new decision: it keeps
 * the stored record and `decidedAt`, and reaches Claude Code's dirs only.
 */
export function updateConsent(partial: {
  decision?: IntegrationDecision;
  features?: Partial<Record<IntegrationFeature, boolean>>;
  claudeConfigDirs?: string[];
}): IntegrationConsent {
  const dirs = partial.claudeConfigDirs;
  // Invalid entries are stored too, so a typo can be corrected instead of vanishing.
  if (Array.isArray(dirs)) {
    saveSetting(DIRS_KEY, dirs.flatMap((dir) => (typeof dir === 'string' && dir.trim() ? [dir.trim()] : [])));
  }
  const current = readConsent();
  if (dirs !== undefined && partial.decision === undefined && partial.features === undefined) {
    reconcile(current, 'claude');
    return current;
  }
  const next: IntegrationConsent = {
    decision: partial.decision ?? current.decision,
    features: { ...current.features, ...(partial.features ?? {}) },
    decidedAt: Date.now(),
  };
  writeConsent(next);
  reconcile(next, 'all');
  return next;
}
