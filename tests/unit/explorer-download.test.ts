import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { downloadToFolder } from '../../src/main/explorer-download';
import { FETCH_CHUNK_BYTES, type FetchProgress, type FetchSource } from '../../src/main/explorer-drag-out';
import type { ExplorerErrorCode, ExplorerListError } from '../../src/shared/types';

describe('Download to…', () => {
  let dir: string;
  let abort: AbortController;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-download-to-'));
    abort = new AbortController();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const calls = () => {
    const c = { started: [] as Array<{ name: string; size: number }>, updates: [] as number[], finished: [] as unknown[], outcomes: [] as unknown[] };
    const startJob = (name: string, size: number): FetchProgress => {
      c.started.push({ name, size });
      return { update: (n) => c.updates.push(n), finish: (e, o) => { c.finished.push(e); c.outcomes.push(o); } };
    };
    return Object.assign(c, { startJob });
  };
  const source = (content: Buffer, over: { name?: string; mtimeMs?: number; read?: FetchSource['read']; stat?: FetchSource['stat'] } = {}): FetchSource => ({
    stat: over.stat ?? (async () => ({ name: over.name ?? 'data.bin', size: content.length, mtimeMs: over.mtimeMs ?? 1_600_000_000_000 })),
    read: over.read ?? (async (offset, length) => content.subarray(offset, offset + length)),
  });
  const run = (src: FetchSource, c = calls(), destDir = dir) =>
    downloadToFolder({ source: src, destDir, signal: abort.signal, startJob: c.startJob }).then(() => c);
  const files = (): string[] => fs.readdirSync(dir).sort();

  it('saves the file into the folder byte for byte, in pieces, and tells the bar it was saved', async () => {
    const content = crypto.randomBytes(FETCH_CHUNK_BYTES * 2 + 77);
    const c = await run(source(content, { name: 'archive.zip' }));
    expect(files()).toEqual(['archive.zip']);
    expect(fs.readFileSync(path.join(dir, 'archive.zip')).equals(content)).toBe(true);
    expect(c.started).toEqual([{ name: 'archive.zip', size: content.length }]);
    expect(c.updates).toEqual([FETCH_CHUNK_BYTES, FETCH_CHUNK_BYTES * 2, content.length]);
    expect(c.finished).toEqual([undefined]);
    expect(c.outcomes).toEqual(['saved']);
  }, 30_000);

  it('saves an empty file, and keeps the file\'s modified time', async () => {
    const mtime = new Date('2021-03-04T05:06:07Z').getTime();
    await run(source(Buffer.alloc(0), { name: 'empty.txt', mtimeMs: mtime }));
    const stat = fs.statSync(path.join(dir, 'empty.txt'));
    expect(stat.size).toBe(0);
    expect(Math.abs(stat.mtimeMs - mtime)).toBeLessThan(2000);
  });

  it('never replaces a file that is there: the copy takes the next free name', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'old');
    fs.writeFileSync(path.join(dir, 'a (1).txt'), 'also old');
    await run(source(Buffer.from('new'), { name: 'a.txt' }));
    expect(files()).toEqual(['a (1).txt', 'a (2).txt', 'a.txt']);
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('old');
    expect(fs.readFileSync(path.join(dir, 'a (1).txt'), 'utf8')).toBe('also old');
    expect(fs.readFileSync(path.join(dir, 'a (2).txt'), 'utf8')).toBe('new');
  });

  it('names the file as Windows takes it, whatever the host called it, and never outside the folder', async () => {
    for (const name of ['a:b?.txt', '../../escape.txt', 'x/y\\z.txt']) await run(source(Buffer.from('x'), { name }));
    expect(files().every((n) => !/[<>:"/\\|?*]/.test(n))).toBe(true);
    expect(files()).toHaveLength(3);
    expect(fs.existsSync(path.join(path.dirname(dir), 'escape.txt'))).toBe(false);
  });

  it('leaves no temp file behind, whichever way it ends', async () => {
    await run(source(Buffer.from('ok'), { name: 'ok.txt' }));
    await run(source(Buffer.alloc(100), { name: 'short.txt', read: async () => Buffer.alloc(10) }));
    expect(files().filter((n) => n.startsWith('.wmux-download.'))).toEqual([]);
    expect(files()).toEqual(['ok.txt']);
  });

  it('removes a half-saved file when a read fails, and says why', async () => {
    const content = crypto.randomBytes(FETCH_CHUNK_BYTES * 2);
    let reads = 0;
    const c = await run(source(content, {
      read: async (offset, length) => (++reads === 2 ? ({ error: 'down', code: 'ssh-unreachable' as ExplorerErrorCode }) : content.subarray(offset, offset + length)),
    }));
    expect(files()).toEqual([]);
    expect(c.finished).toEqual(['ssh-unreachable']);
  }, 30_000);

  it('does not save a file that shrank while it was copied', async () => {
    const c = await run(source(Buffer.alloc(100), { read: async () => Buffer.alloc(10) }));
    expect(files()).toEqual([]);
    expect(c.finished).toEqual(['read_failed']);
  });

  it('stops at a Cancel and leaves nothing', async () => {
    const content = Buffer.alloc(FETCH_CHUNK_BYTES * 4, 1);
    let reads = 0;
    const c = calls();
    const pending = run(source(content, {
      read: async (offset, length) => {
        if (++reads === 2) abort.abort();
        return content.subarray(offset, offset + length);
      },
    }), c);
    await pending;
    expect(c.finished).toEqual(['cancelled']);
    expect(files()).toEqual([]);
    expect(reads).toBeLessThanOrEqual(3);
  });

  it('puts the failure in the bar when the file cannot be sized, and writes nothing', async () => {
    const c = await run(source(Buffer.alloc(0), { stat: async () => ({ error: 'gone', code: 'not_found' } as ExplorerListError) }));
    expect(files()).toEqual([]);
    expect(c.finished).toEqual(['not_found']);
  });

  it('refuses a destination that is not a folder, or is gone, and writes nothing', async () => {
    const notAFolder = path.join(dir, 'file.txt');
    fs.writeFileSync(notAFolder, 'x');
    const c1 = await run(source(Buffer.from('x')), calls(), notAFolder);
    expect(c1.finished).toEqual(['not_a_directory']);
    const c2 = await run(source(Buffer.from('x')), calls(), path.join(dir, 'missing'));
    expect(c2.finished).toEqual(['not_found']);
    expect(files()).toEqual(['file.txt']);
  });

  it('is told of a refusal as a fixed word, not as the path Node put in its message', async () => {
    const c = calls();
    const bad = source(Buffer.from('x'), {
      read: async () => { throw Object.assign(new Error('EACCES on C:\\Users\\someone\\secret'), { code: 'EACCES' }); },
    });
    await run(bad, c);
    expect(c.finished).toEqual(['denied']);
    expect(JSON.stringify(c)).not.toContain('secret');
  });
});
