import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * The extra Claude Code config dirs a user lists in wmux's `claudeConfigDirs`
 * setting: which entries may be written to, and why not the others.
 *
 * UNC and device paths are rejected on the text alone, before any file call:
 * wmux writes synchronously in the main process, a call on an unreachable host
 * can block it for about 20 s, and touching \\wsl.localhost starts the distro.
 * A UNC home dir therefore makes every `~` entry invalid. A mapped drive looks
 * local and is accepted.
 *
 * Entries are compared by real directory, not by spelling. `~/.claude` can be a
 * junction to a profile dir (`~/.claude-work`), and treating the two as separate
 * would let unlisting that profile strip the default one.
 */
export type ClaudeConfigDirStatus = 'ok' | 'invalid' | 'missing' | 'default' | 'duplicate';

export interface ClaudeConfigDirEntry {
  entry: string;
  /** Normalised absolute path; null when the entry is invalid. */
  dir: string | null;
  status: ClaudeConfigDirStatus;
}

const MAX_ENTRY_LENGTH = 1024;
const CONTROL_CHARS = /\p{Cc}/u;

const isWindows = process.platform === 'win32';

function comparable(p: string): string {
  return isWindows ? p.toLowerCase() : p;
}

function isLocalAbsolute(p: string): boolean {
  if (isWindows) return /^[A-Za-z]:[\\/]/.test(p);
  return p.startsWith('/') && !p.startsWith('//');
}

/** Text only, never the disk. Null for anything wmux must not touch. */
export function normalizeConfigDirEntry(entry: unknown, home: string = os.homedir()): string | null {
  if (typeof entry !== 'string') return null;
  let text = entry.trim();
  if (!text || text.length > MAX_ENTRY_LENGTH || CONTROL_CHARS.test(text)) return null;

  // Concatenated: on POSIX path.join would collapse a `//` home and hide it from the shape check.
  if (text === '~') text = home;
  else if (/^~[\\/]/.test(text)) text = `${home}${path.sep}${text.slice(2)}`;
  if (!isLocalAbsolute(text)) return null;

  const dir = path.resolve(text);
  // A slip like `~` must not put a CLAUDE.md in the home dir or a drive root.
  if (path.dirname(dir) === dir || comparable(dir) === comparable(path.resolve(home))) return null;
  return dir;
}

function realDirectory(dir: string): string | null {
  try {
    const real = fs.realpathSync.native(dir);
    return fs.statSync(real).isDirectory() ? comparable(real) : null;
  } catch {
    return null;
  }
}

/** One result per non-blank entry, in list order. Only `ok` ones may be written to. */
export function resolveClaudeConfigDirs(raw: unknown, home: string = os.homedir()): ClaudeConfigDirEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const results: ClaudeConfigDirEntry[] = [];

  for (const value of raw) {
    if (typeof value === 'string' && !value.trim()) continue;
    const entry = typeof value === 'string' ? value.trim() : String(JSON.stringify(value));
    const dir = normalizeConfigDirEntry(value, home);
    if (dir === null) {
      results.push({ entry, dir, status: 'invalid' });
      continue;
    }

    const real = realDirectory(dir);
    let status: ClaudeConfigDirStatus = 'ok';
    if (real === null) status = 'missing';
    else if (real === realDirectory(path.join(home, '.claude'))) status = 'default';
    else if (seen.has(real)) status = 'duplicate';
    else seen.add(real);
    results.push({ entry, dir, status });
  }
  return results;
}
