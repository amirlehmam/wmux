import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// The Claude writers and wmux's settings store are real, on a temp home and app-data
// dir. The other agents' writers are mocked.
vi.mock('../../src/main/opencode-context', () => ({
  ensureOpencodeContext: vi.fn(), ensureOpencodePlugin: vi.fn(),
  removeOpencodeContext: vi.fn(), removeOpencodePlugin: vi.fn(),
}));
vi.mock('../../src/main/kiro-context', () => ({ ensureKiroContext: vi.fn(), removeKiroContext: vi.fn() }));
vi.mock('../../src/main/omp-context', () => ({
  ensureOmpContext: vi.fn(), removeOmpContext: vi.fn(), ensureOmpExtension: vi.fn(), removeOmpExtension: vi.fn(),
}));
vi.mock('../../src/main/grok-context', () => ({
  ensureGrokContext: vi.fn(), ensureGrokHooks: vi.fn(), removeGrokContext: vi.fn(), removeGrokHooks: vi.fn(),
}));
vi.mock('../../src/main/agy-context', () => ({ ensureAgyPlugin: vi.fn(), removeAgyPlugin: vi.fn() }));
vi.mock('../../src/main/hermes-context', () => ({ ensureHermesPlugin: vi.fn(), removeHermesPlugin: vi.fn() }));
vi.mock('../../src/main/qwen-context', () => ({
  ensureQwenContext: vi.fn(), ensureQwenHooks: vi.fn(), ensureQwenMcp: vi.fn(),
  removeQwenContext: vi.fn(), removeQwenHooks: vi.fn(), removeQwenMcp: vi.fn(),
}));
vi.mock('../../src/main/pi-context', () => ({
  ensurePiExtension: vi.fn(), removePiExtension: vi.fn(), removePiContext: vi.fn(),
}));
vi.mock('../../src/main/wsl-claude-hooks', () => ({ setWslClaudeHooksWanted: vi.fn() }));

type Gate = typeof import('../../src/main/agent-integration');
type Features = Partial<Record<'instructions' | 'hooks' | 'browserMcp', boolean>>;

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
const junction = (target: string, link: string) => fs.symlinkSync(target, link, 'junction');

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-reconcile-'));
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

/** Write wmux's own settings.json as a user would by hand, keeping the record. */
function configure(dirs: string[] | undefined, decision = 'granted', features: Features = {}) {
  const current = fs.existsSync(settingsFile) ? wmuxSettings() : {};
  put(settingsFile, {
    ...current,
    agentIntegration: { decision, features, decidedAt: 1 },
    claudeConfigDirs: dirs,
  });
}

const launch = () => gate.initAgentIntegration();

function profile(name: string): string {
  const dir = path.join(home, name);
  put(path.join(dir, 'settings.json'), {});
  put(path.join(dir, '.claude.json'), {});
  return dir;
}

const files = (dir: string) => ({
  md: path.join(dir, 'CLAUDE.md'),
  skill: path.join(dir, 'skills', 'wmux', 'SKILL.md'),
  settings: path.join(dir, 'settings.json'),
  config: path.join(dir, '.claude.json'),
});

/** `~/.claude`, whose MCP file sits beside it. */
function defaultProfile(): string {
  const dir = path.join(home, '.claude');
  put(path.join(dir, 'settings.json'), {});
  put(path.join(home, '.claude.json'), {});
  return dir;
}

const has = (dir: string) => {
  const { md, skill, settings } = files(dir);
  const config = dir === path.join(home, '.claude') ? path.join(home, '.claude.json') : files(dir).config;
  return {
    md: fs.existsSync(md) && read(md).includes('wmux:start'),
    skill: fs.existsSync(skill),
    hooks: fs.existsSync(settings) && read(settings).includes('wmux-hook'),
    flag: fs.existsSync(settings) && read(settings).includes(PLUGIN),
    mcp: fs.existsSync(config) && read(config).includes('chrome-devtools'),
  };
};
const ALL = { md: true, skill: true, hooks: true, flag: true, mcp: true };
const NONE = { md: false, skill: false, hooks: false, flag: false, mcp: false };

/** Every file under `dir`, to show that nothing in it changed. */
function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? Object.entries(snapshot(full)) : [[full, read(full)]];
    }),
  );
}

const userHook = { hooks: [{ type: 'command', command: 'say done' }] };
const handCopied = {
  hooks: { Stop: [userHook, { hooks: [{ type: 'command', command: 'node "C:/old/wmux-hook.js" --event Stop' }] }] },
  enabledPlugins: { [PLUGIN]: false },
};

describe('with no extra dirs', () => {
  it.each([
    ['absent', undefined],
    ['empty', []],
  ])('leaves wmux\'s settings file unchanged when the list is %s', async (_name, dirs) => {
    configure(dirs);
    const before = read(settingsFile);
    await launch();
    expect(read(settingsFile)).toBe(before);
  });

  it('reads an unusable record as empty', async () => {
    configure([]);
    put(settingsFile, { ...wmuxSettings(), claudeConfigDirsApplied: 'junk' });
    const before = read(settingsFile);
    await launch();
    expect(read(settingsFile)).toBe(before);
  });
});

describe('a listed dir', () => {
  it('gets all three Claude features, and they are recorded', async () => {
    const dir = profile('.claude-personal');
    profile('.claude');
    configure([dir]);
    await launch();
    expect(has(dir)).toEqual(ALL);
    expect(applied()).toEqual({ [dir]: ['instructions', 'hooks', 'browserMcp'] });
  });

  it('is cleaned up after a hand edit takes it off the list, keeping the user\'s content', async () => {
    const dir = profile('.claude-personal');
    const { md, settings, config } = files(dir);
    put(md, '# Mine\n');
    put(settings, { model: 'opus', hooks: { Stop: [userHook] } });
    put(config, { numStartups: 1 });
    configure([dir]);
    await launch();

    configure([]);
    await launch();
    expect(has(dir)).toEqual(NONE);
    expect(read(md)).toBe('# Mine\n');
    expect(json(settings)).toEqual({ model: 'opus', hooks: { Stop: [userHook] } });
    expect(json(config)).toEqual({ numStartups: 1 });
    expect(applied()).toEqual({});
  });

  it.each([
    ['declined', 'declined'],
    ['unanswered', 'unset'],
  ] as const)('is not touched when %s and never installed', (_name, decision) => {
    const dir = profile('.claude-personal');
    put(files(dir).settings, handCopied);
    configure([dir], decision);
    const before = snapshot(dir);
    // Through Settings: a launch while unanswered would open the dialog.
    gate.updateConsent({ features: { hooks: true } });
    expect(snapshot(dir)).toEqual(before);
    expect(applied()).toBeUndefined();
  });

  it('keeps hand-copied hooks and the user\'s plugin flag for features never installed there', async () => {
    const dir = profile('.claude-personal');
    put(files(dir).settings, handCopied);
    configure([dir], 'granted', { hooks: false, browserMcp: false });
    await launch();
    // The second launch goes through the recorded-dir clean-up.
    await launch();
    expect(json(files(dir).settings)).toEqual(handCopied);
    expect(applied()).toEqual({ [dir]: ['instructions'] });
  });

  it('keeps a recorded dir and its record while the question is unanswered', async () => {
    const dir = profile('.claude-personal');
    configure([dir]);
    await launch();
    configure([dir], 'unset');
    const before = snapshot(dir);
    const record = applied();

    gate.updateConsent({ features: { hooks: false } });
    expect(snapshot(dir)).toEqual(before);
    expect(applied()).toEqual(record);
  });

  it('loses only the feature switched off, and gets it back', async () => {
    const dir = profile('.claude-personal');
    configure([dir]);
    await launch();

    gate.updateConsent({ features: { hooks: false } });
    expect(has(dir)).toEqual({ ...ALL, hooks: false });
    expect(applied()).toEqual({ [dir]: ['instructions', 'browserMcp'] });

    gate.updateConsent({ features: { hooks: true } });
    expect(has(dir)).toEqual(ALL);
    expect(applied()).toEqual({ [dir]: ['instructions', 'hooks', 'browserMcp'] });
  });

  it('loses everything recorded when the integration is declined', async () => {
    const dir = profile('.claude-personal');
    configure([dir]);
    await launch();
    gate.updateConsent({ decision: 'declined' });
    expect(has(dir)).toEqual(NONE);
    expect(applied()).toEqual({});
  });

  it('is never created', async () => {
    const dir = path.join(home, '.claude-gone');
    configure([dir]);
    await launch();
    expect(fs.existsSync(dir)).toBe(false);
    expect(applied()).toBeUndefined();
  });
});

describe('clean-up that cannot finish', () => {
  it('keeps an unreachable dir on record and finishes later', async () => {
    const dir = profile('.claude-personal');
    configure([dir]);
    await launch();

    fs.renameSync(dir, `${dir}-unplugged`);
    configure([]);
    await launch();
    expect(applied()).toEqual({ [dir]: ['instructions', 'hooks', 'browserMcp'] });
    expect(fs.existsSync(dir)).toBe(false);

    fs.renameSync(`${dir}-unplugged`, dir);
    await launch();
    expect(has(dir)).toEqual(NONE);
    expect(applied()).toEqual({});
  });

  it('keeps the features whose remover failed and retries them', async () => {
    const dir = profile('.claude-personal');
    const { settings } = files(dir);
    configure([dir]);
    await launch();
    const installed = read(settings);

    put(settings, '{ nope');
    configure([]);
    await launch();
    expect(applied()).toEqual({ [dir]: ['hooks', 'browserMcp'] });

    put(settings, installed);
    await launch();
    expect(has(dir)).toEqual(NONE);
    expect(applied()).toEqual({});
  });

  it('keeps a failed removal in a dir that stays listed, and retries it', async () => {
    const dir = profile('.claude-personal');
    const { settings } = files(dir);
    configure([dir]);
    await launch();
    const installed = read(settings);

    put(settings, '{ nope');
    gate.updateConsent({ features: { hooks: false } });
    expect(applied()).toEqual({ [dir]: ['instructions', 'hooks', 'browserMcp'] });

    put(settings, installed);
    await launch();
    expect(has(dir)).toEqual({ ...ALL, hooks: false });
    expect(applied()).toEqual({ [dir]: ['instructions', 'browserMcp'] });
  });

  it('keeps a failed removal when the same folder is now listed under another path', async () => {
    const dir = profile('.claude-personal');
    const link = path.join(home, '.claude-link');
    junction(dir, link);
    const { settings } = files(dir);
    configure([link]);
    await launch();
    const installed = read(settings);

    put(settings, '{ nope');
    configure([dir], 'granted', { hooks: false });
    await launch();
    expect(applied()).toEqual({ [link]: ['hooks'], [dir]: ['instructions', 'browserMcp'] });

    put(settings, installed);
    await launch();
    expect(has(dir)).toEqual({ ...ALL, hooks: false });
    expect(applied()).toEqual({ [dir]: ['instructions', 'browserMcp'] });
  });
});

describe('dirs that share files', () => {
  it('removes nothing when a junction to ~/.claude is unlisted', async () => {
    const own = profile('.claude');
    const link = path.join(home, '.claude-link');
    junction(own, link);
    configure([link]);
    await launch();
    expect(applied()).toBeUndefined();

    const before = snapshot(own);
    configure([]);
    await launch();
    expect(snapshot(own)).toEqual(before);
  });

  it('takes only D/.claude.json\'s entry back once ~/.claude leads to a recorded dir', async () => {
    const dir = profile('.claude-personal');
    configure([dir]);
    await launch();
    fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true });
    junction(dir, path.join(home, '.claude'));

    await launch();
    expect(has(dir)).toEqual({ ...ALL, mcp: false });
    expect(applied()).toEqual({});
  });

  it('puts the default\'s skill back in the pass that unlists a dir sharing its skills folder', async () => {
    const own = profile('.claude');
    const dir = profile('.claude-personal');
    fs.mkdirSync(path.join(own, 'skills'));
    junction(path.join(own, 'skills'), path.join(dir, 'skills'));
    configure([dir]);
    await launch();

    configure([]);
    await launch();
    expect(fs.existsSync(files(own).skill)).toBe(true);
    expect(has(own).md).toBe(true);
    expect(has(dir).md).toBe(false);
  });
});

describe('failures', () => {
  it('writes nothing new to a dir that could not be recorded', async () => {
    const recorded = profile('.claude-a');
    const fresh = profile('.claude-b');
    const own = defaultProfile();
    configure([recorded]);
    await launch();
    fs.rmSync(files(recorded).md);

    configure([recorded, fresh]);
    // A folder where the temp file goes: saving wmux's settings fails.
    fs.mkdirSync(`${settingsFile}.tmp`);
    const before = snapshot(fresh);
    await launch();
    expect(snapshot(fresh)).toEqual(before);
    expect(has(recorded)).toEqual(ALL);
    expect(has(own)).toEqual(ALL);
  });

  it('processes the other dirs and the default when one dir fails', async () => {
    const broken = profile('.claude-a');
    const good = profile('.claude-b');
    const own = defaultProfile();
    put(files(broken).settings, '{ nope');
    fs.mkdirSync(files(broken).skill, { recursive: true });
    configure([broken, good]);
    await launch();
    expect(has(good)).toEqual(ALL);
    expect(has(own)).toEqual(ALL);

    configure([], 'declined');
    await launch();
    expect(has(good)).toEqual(NONE);
    expect(has(own)).toEqual(NONE);
    expect(Object.keys(applied())).toEqual([broken]);
  });
});

it('discloses the listed dirs in the consent text', () => {
  expect(gate.INTEGRATION_CONSENT_DETAIL).toContain('claudeConfigDirs');
});
