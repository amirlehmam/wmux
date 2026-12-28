import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// The Claude writers and wmux's settings store are real, on a temp home and app-data
// dir. The other agents' writers are mocked.
const others = vi.hoisted(() => {
  const calls: string[] = [];
  const spy = (name: string) => vi.fn(() => { calls.push(name); });
  const mock = (...names: string[]) => Object.fromEntries(names.map((name) => [name, spy(name)]));
  return { calls, mock };
});
vi.mock('../../src/main/opencode-context', () => others.mock(
  'ensureOpencodeContext', 'ensureOpencodePlugin', 'removeOpencodeContext', 'removeOpencodePlugin',
));
vi.mock('../../src/main/kiro-context', () => others.mock('ensureKiroContext', 'removeKiroContext'));
vi.mock('../../src/main/omp-context', () => others.mock(
  'ensureOmpContext', 'removeOmpContext', 'ensureOmpExtension', 'removeOmpExtension',
));
vi.mock('../../src/main/grok-context', () => others.mock(
  'ensureGrokContext', 'ensureGrokHooks', 'removeGrokContext', 'removeGrokHooks',
));
vi.mock('../../src/main/agy-context', () => others.mock('ensureAgyPlugin', 'removeAgyPlugin'));
vi.mock('../../src/main/hermes-context', () => others.mock('ensureHermesPlugin', 'removeHermesPlugin'));
vi.mock('../../src/main/qwen-context', () => others.mock(
  'ensureQwenContext', 'ensureQwenHooks', 'ensureQwenMcp', 'removeQwenContext', 'removeQwenHooks', 'removeQwenMcp',
));
vi.mock('../../src/main/pi-context', () => others.mock('ensurePiExtension', 'removePiExtension', 'removePiContext'));
vi.mock('../../src/main/wsl-claude-hooks', () => others.mock('setWslClaudeHooksWanted'));

type Gate = typeof import('../../src/main/agent-integration');

const PLUGIN = 'chrome-devtools-mcp@claude-plugins-official';
const ENV = ['HOME', 'USERPROFILE', 'APPDATA'] as const;

let tmp: string;
let home: string;
let settingsFile: string;
let gate: Gate;
let saved: Record<string, string | undefined>;

const read = (file: string) => fs.readFileSync(file, 'utf-8');
const json = (file: string) => JSON.parse(read(file));
const put = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
};

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-update-'));
  home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.APPDATA = path.join(tmp, 'appdata');
  expect(os.homedir()).toBe(home);

  // settings-store resolves its path on load.
  vi.resetModules();
  gate = await import('../../src/main/agent-integration');
  settingsFile = (await import('../../src/main/settings-store')).getSettingsPath();
  expect(settingsFile.startsWith(tmp)).toBe(true);
  others.calls.length = 0;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const wmuxSettings = () => json(settingsFile);
const applied = () => wmuxSettings().claudeConfigDirsApplied;

function decide(decision: string, features: Record<string, boolean> = {}) {
  put(settingsFile, { agentIntegration: { decision, features, decidedAt: 1 } });
}

function profile(name: string): string {
  const dir = path.join(home, name);
  put(path.join(dir, 'settings.json'), {});
  put(path.join(dir, '.claude.json'), {});
  return dir;
}

/** `~/.claude`, whose MCP file sits beside it. */
function defaultProfile(): string {
  const dir = path.join(home, '.claude');
  put(path.join(dir, 'settings.json'), {});
  put(path.join(home, '.claude.json'), {});
  return dir;
}

const has = (dir: string) => {
  const md = path.join(dir, 'CLAUDE.md');
  const settings = path.join(dir, 'settings.json');
  const config = dir === path.join(home, '.claude') ? path.join(home, '.claude.json') : path.join(dir, '.claude.json');
  return {
    md: fs.existsSync(md) && read(md).includes('wmux:start'),
    skill: fs.existsSync(path.join(dir, 'skills', 'wmux', 'SKILL.md')),
    hooks: fs.existsSync(settings) && read(settings).includes('wmux-hook'),
    flag: fs.existsSync(settings) && read(settings).includes(PLUGIN),
    mcp: fs.existsSync(config) && read(config).includes('chrome-devtools'),
  };
};
const ALL = { md: true, skill: true, hooks: true, flag: true, mcp: true };
const NONE = { md: false, skill: false, hooks: false, flag: false, mcp: false };

// Hermes is queued on a promise chain.
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('a patch that only changes the list', () => {
  it('installs into a new dir and cleans up a dropped one at once', () => {
    const old = profile('.claude-a');
    const fresh = profile('.claude-b');
    const own = defaultProfile();
    decide('granted');

    gate.updateConsent({ claudeConfigDirs: [old] });
    expect(has(old)).toEqual(ALL);
    expect(has(own)).toEqual(ALL);

    gate.updateConsent({ claudeConfigDirs: [fresh] });
    expect(has(old)).toEqual(NONE);
    expect(has(fresh)).toEqual(ALL);
    expect(has(own)).toEqual(ALL);
    expect(applied()).toEqual({ [fresh]: ['instructions', 'hooks', 'browserMcp'] });
  });

  it('calls no other agent and leaves the stored consent as it was', async () => {
    const dir = profile('.claude-personal');
    decide('granted', { hooks: false });
    const consent = wmuxSettings().agentIntegration;

    gate.updateConsent({ claudeConfigDirs: [dir] });
    await settle();
    expect(others.calls).toEqual([]);
    expect(wmuxSettings().agentIntegration).toEqual(consent);
    expect(has(dir)).toEqual({ ...ALL, hooks: false });
  });

  it('takes a switched-off feature back from the default dir', () => {
    const own = defaultProfile();
    decide('granted');
    gate.updateConsent({ features: {} });
    decide('granted', { hooks: false });

    gate.updateConsent({ claudeConfigDirs: [] });
    expect(has(own)).toEqual({ ...ALL, hooks: false });
  });

  it('only stores the list while the question is unanswered', async () => {
    const dir = profile('.claude-personal');
    const own = defaultProfile();
    decide('granted');
    gate.updateConsent({ features: {} });
    await settle();
    put(settingsFile, { agentIntegration: { decision: 'unset', features: {} } });
    others.calls.length = 0;
    const before = wmuxSettings();

    gate.updateConsent({ claudeConfigDirs: [dir] });
    await settle();
    expect(wmuxSettings()).toEqual({ ...before, claudeConfigDirs: [dir] });
    expect(has(dir)).toEqual(NONE);
    // What an older version wrote to the default dir is not removed either.
    expect(has(own)).toEqual(ALL);
    expect(others.calls).toEqual([]);
  });

  it('drops blank lines, and stores and reports invalid entries', () => {
    const dir = profile('.claude-personal');
    decide('granted');

    gate.updateConsent({ claudeConfigDirs: ['', '  ~/.claude-personal  ', '   ', 'relative/dir'] });
    expect(wmuxSettings().claudeConfigDirs).toEqual(['~/.claude-personal', 'relative/dir']);
    expect(gate.readIntegrationState()).toEqual({
      ...gate.readConsent(),
      claudeConfigDirs: [
        { entry: '~/.claude-personal', dir, status: 'ok' },
        { entry: 'relative/dir', dir: null, status: 'invalid' },
      ],
    });
  });

  it('ignores a list that is not an array, and drops items that are not strings', () => {
    const dir = profile('.claude-personal');
    decide('granted');
    gate.updateConsent({ claudeConfigDirs: [dir] });
    const settings = read(settingsFile);

    // The IPC patch is untyped at runtime.
    for (const junk of [null, 'junk', { dir }]) {
      gate.updateConsent({ claudeConfigDirs: junk as unknown as string[] });
      expect(read(settingsFile)).toBe(settings);
      expect(has(dir)).toEqual(ALL);
    }

    gate.updateConsent({ claudeConfigDirs: [dir, 5, null] as unknown as string[] });
    expect(wmuxSettings().claudeConfigDirs).toEqual([dir]);
  });

  it('writes nothing to a dir that could not be recorded', () => {
    const dir = profile('.claude-personal');
    decide('granted');
    put(settingsFile, { ...wmuxSettings(), claudeConfigDirs: [dir] });
    // A folder where the temp file goes: saving wmux's settings fails.
    fs.mkdirSync(`${settingsFile}.tmp`);

    gate.updateConsent({ claudeConfigDirs: [dir] });
    expect(has(dir)).toEqual(NONE);
  });

  it('stores the list and writes nothing while declined', () => {
    const dir = profile('.claude-personal');
    const own = defaultProfile();
    decide('declined');
    const consent = wmuxSettings().agentIntegration;

    gate.updateConsent({ claudeConfigDirs: [dir] });
    expect(wmuxSettings().claudeConfigDirs).toEqual([dir]);
    expect(wmuxSettings().agentIntegration).toEqual(consent);
    expect(has(dir)).toEqual(NONE);
    expect(has(own)).toEqual(NONE);
  });
});

describe('a patch with a feature or a decision', () => {
  it.each([
    ['feature', { features: { hooks: true } }],
    ['decision', { decision: 'granted' as const }],
  ])('runs everything when it carries a %s', async (_name, patch) => {
    const dir = profile('.claude-personal');
    decide('granted');

    gate.updateConsent({ ...patch, claudeConfigDirs: [dir] });
    await settle();
    expect(has(dir)).toEqual(ALL);
    expect(others.calls).toEqual(expect.arrayContaining(['ensureKiroContext', 'ensureHermesPlugin', 'setWslClaudeHooksWanted']));
    expect(wmuxSettings().agentIntegration.decidedAt).toBeGreaterThan(1);
  });
});
