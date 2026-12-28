import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import { normalizeConfigDirEntry, resolveClaudeConfigDirs } from '../../src/main/claude-config-dirs';

const fsCalls = vi.hoisted((): string[] => []);

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const record = (name: string, fn: any): any => (...args: unknown[]) => {
    fsCalls.push(name);
    return fn(...args);
  };
  const wrapped: Record<string, any> = {};
  for (const [name, value] of Object.entries(actual)) {
    wrapped[name] = typeof value === 'function' ? record(name, value) : value;
  }
  const realpath = actual.realpathSync as any;
  wrapped.realpathSync = Object.assign(record('realpathSync', realpath), {
    native: record('realpathSync.native', realpath.native),
  });
  return { ...wrapped, default: wrapped };
});

const isWindows = process.platform === 'win32';
const root = isWindows ? 'C:\\' : '/';
const home = path.join(root, 'Users', 'me');
const profile = path.join(home, '.claude-personal');

describe('normalizeConfigDirEntry', () => {
  const normalize = (entry: unknown) => normalizeConfigDirEntry(entry, home);

  it('accepts an absolute local path, normalised and without a trailing separator', () => {
    expect(normalize(profile)).toBe(profile);
    expect(normalize(`  ${profile}${path.sep}  `)).toBe(profile);
    expect(normalize(`${home}/other/../.claude-personal/`)).toBe(profile);
  });

  it('expands a leading ~, ~/ and ~\\', () => {
    expect(normalize('~/.claude-personal')).toBe(profile);
    expect(normalize('~\\.claude-personal')).toBe(profile);
    expect(normalize('~/.claude-personal/')).toBe(profile);
  });

  it.each([
    ['not a string', 7],
    ['missing', undefined],
    ['empty', ''],
    ['blank', '   '],
    ['control characters', `${profile}\u0000x`],
    ['a newline inside', `${profile}\nx`],
    ['relative', '.claude-personal'],
    ['relative with dots', '../.claude-personal'],
    ['~name', '~other/.claude'],
    ['an environment variable', '%USERPROFILE%\\.claude'],
    ['a UNC path', '\\\\server\\share\\.claude'],
    ['a UNC path with forward slashes', '//server/share/.claude'],
    ['a WSL path', '\\\\wsl.localhost\\Ubuntu\\home\\me\\.claude'],
    ['a device path', '\\\\?\\C:\\Users\\me\\.claude'],
    ['a dot device path', '\\\\.\\C:\\Users\\me\\.claude'],
    ['the home dir', home],
    ['the home dir as ~', '~'],
    ['the home dir as ~/', '~/'],
    ['the home dir reached through ..', '~/x/..'],
    ['a root', root],
    ['a root reached through ..', path.join(home, '..', '..')],
  ])('rejects %s', (_label, entry) => {
    expect(normalize(entry)).toBeNull();
  });

  it('limits an entry to 1024 characters after trimming', () => {
    const longest = root + 'a'.repeat(1024 - root.length);
    expect(normalize(`  ${longest}  `)).toBe(longest);
    expect(normalize(`${longest}a`)).toBeNull();
  });

  it.runIf(isWindows)('rejects drive-relative and rooted-without-drive paths', () => {
    expect(normalize('C:foo')).toBeNull();
    expect(normalize('\\foo')).toBeNull();
    expect(normalize('/foo/bar')).toBeNull();
  });

  it.runIf(isWindows)('compares with the home dir ignoring case', () => {
    expect(normalize(home.toUpperCase())).toBeNull();
  });

  it('rejects every ~ entry when the home dir is on a UNC path', () => {
    expect(normalizeConfigDirEntry('~/.claude-personal', '\\\\server\\users\\me')).toBeNull();
  });
});

describe('resolveClaudeConfigDirs', () => {
  let tmp: string;
  const dir = (...parts: string[]) => path.join(tmp, ...parts);
  const statuses = (entries: unknown[]) => resolveClaudeConfigDirs(entries, tmp).map((r) => r.status);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-config-dirs-'));
    fs.mkdirSync(dir('.claude-personal'));
    fs.mkdirSync(dir('.claude-work'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it.each([undefined, null, 'C:\\x', 5, { 0: '~/x' }])('reads %j as an empty list', (raw) => {
    expect(resolveClaudeConfigDirs(raw, tmp)).toEqual([]);
  });

  it('skips blank entries and keeps the list order', () => {
    expect(resolveClaudeConfigDirs(['', ' ~/.claude-work ', '  ', 'nope', '~/.claude-personal'], tmp)).toEqual([
      { entry: '~/.claude-work', dir: dir('.claude-work'), status: 'ok' },
      { entry: 'nope', dir: null, status: 'invalid' },
      { entry: '~/.claude-personal', dir: dir('.claude-personal'), status: 'ok' },
    ]);
  });

  it('reports a non-string entry as invalid', () => {
    expect(resolveClaudeConfigDirs([42], tmp)).toEqual([{ entry: '42', dir: null, status: 'invalid' }]);
  });

  it('reports an absent folder and a file as missing', () => {
    fs.writeFileSync(dir('a-file'), '');
    expect(statuses(['~/.claude-gone', '~/a-file'])).toEqual(['missing', 'missing']);
    expect(fs.existsSync(dir('.claude-gone'))).toBe(false);
  });

  it('reports a second spelling or a junction of an earlier entry as duplicate', () => {
    fs.symlinkSync(dir('.claude-work'), dir('alias'), 'junction');
    expect(statuses(['~/.claude-work', dir('.claude-work'), '~/alias'])).toEqual(['ok', 'duplicate', 'duplicate']);
  });

  it.runIf(isWindows)('ignores letter case when looking for duplicates', () => {
    expect(statuses(['~/.claude-work', '~/.CLAUDE-WORK'])).toEqual(['ok', 'duplicate']);
  });

  it('reports ~/.claude, and the folder it links to, as default', () => {
    fs.symlinkSync(dir('.claude-work'), dir('.claude'), 'junction');
    expect(statuses(['~/.claude', '~/.claude-work', '~/.claude-personal'])).toEqual(['default', 'default', 'ok']);
  });

  it('makes no file call for invalid entries', () => {
    fsCalls.length = 0;
    const results = resolveClaudeConfigDirs(
      ['\\\\server\\share', '\\\\wsl.localhost\\Ubuntu\\x', '\\\\?\\C:\\x', 'relative', '~', root, `${root}a\u0001`, `${root}${'a'.repeat(1100)}`],
      tmp,
    );
    expect(results.map((r) => r.status)).toEqual(Array(8).fill('invalid'));
    expect(fsCalls).toEqual([]);
  });

  it('records the file calls of a valid entry', () => {
    fsCalls.length = 0;
    resolveClaudeConfigDirs(['~/.claude-work'], tmp);
    expect(fsCalls).toContain('realpathSync.native');
  });
});
