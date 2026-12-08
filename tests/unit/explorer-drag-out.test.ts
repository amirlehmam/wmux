import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { rawFs } from '../../src/main/raw-fs';
import {
  DragCache,
  FETCH_CHUNK_BYTES,
  STALE_AFTER_MS,
  startLocalDrag,
  type DragCacheOptions,
  type FetchProgress,
  type FetchSource,
} from '../../src/main/explorer-drag-out';
import type { ExplorerErrorCode, ExplorerListError } from '../../src/shared/types';

describe('startLocalDrag', () => {
  it('hands the OS the path and an icon', () => {
    const startDrag = vi.fn();
    expect(startLocalDrag({ startDrag }, 'C:\\proj\\a.txt', { icon: true })).toBe(true);
    expect(startDrag).toHaveBeenCalledWith({ file: 'C:\\proj\\a.txt', icon: { icon: true } });
  });

  it('does not start without an icon, which the OS needs to drag something', () => {
    const startDrag = vi.fn();
    expect(startLocalDrag({ startDrag }, '/x', undefined)).toBe(false);
    expect(startDrag).not.toHaveBeenCalled();
  });

  it('says so, and keeps quiet about the path, when the OS refuses', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const startDrag = vi.fn(() => { throw new Error('refused for C:\\Users\\someone\\secret'); });
    expect(startLocalDrag({ startDrag }, '/x', {})).toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0][1])).not.toContain('secret');
    log.mockRestore();
  });
});

describe('the cache that makes an ssh file draggable', () => {
  let root: string;
  let clock: number;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-dragcache-'));
    clock = 1_000_000;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const cache = (over: Partial<DragCacheOptions> = {}): DragCache =>
    new DragCache({ root, now: () => clock, ...over });

  interface Jobs { started: Array<{ name: string; size: number }>; updates: number[]; finished: unknown[]; outcomes: unknown[]; cancel?: () => void }
  const jobs = (): Jobs & { start: (name: string, size: number, cancel: () => void) => FetchProgress } => {
    const j: Jobs = { started: [], updates: [], finished: [], outcomes: [] };
    return Object.assign(j, {
      start: (name: string, size: number, cancel: () => void): FetchProgress => {
        j.started.push({ name, size });
        j.cancel = cancel;
        return { update: (n) => j.updates.push(n), finish: (e, outcome) => { j.finished.push(e); if (!e) j.outcomes.push(outcome); } };
      },
    });
  };

  const source = (content: Buffer, over: Partial<FetchSource> & { name?: string } = {}): FetchSource & { reads: number; stats: number } => {
    const s = {
      reads: 0,
      stats: 0,
      stat: async () => { s.stats++; return { name: over.name ?? 'data.bin', size: content.length, mtimeMs: 1 }; },
      read: async (offset: number, length: number) => { s.reads++; return content.subarray(offset, offset + length); },
    };
    return Object.assign(s, over.stat ? { stat: over.stat } : {}, over.read ? { read: over.read } : {});
  };

  const ready = async (c: DragCache, key: string): Promise<string> => {
    await c.settled(key);
    const hit = c.peek(key);
    if (!hit) throw new Error('not ready');
    return hit.path;
  };

  it('starts a fetch and answers fetching; the next ask, once it ended, is the copy to drag', async () => {
    const c = cache();
    const j = jobs();
    const content = Buffer.from('hello');
    expect(c.request('k', 1, source(content), j.start)).toEqual({ state: 'fetching' });
    const file = await ready(c, 'k');
    expect(fs.readFileSync(file).equals(content)).toBe(true);
    expect(c.request('k', 1, source(content), j.start)).toEqual({ state: 'ready', path: file });
    expect(j.started).toEqual([{ name: 'data.bin', size: 5 }]);
    expect(j.finished).toEqual([undefined]);
  });

  it('hands the copy to whoever was waiting for it the moment it is complete, and tells the bar the drag began by itself', async () => {
    const c = cache();
    const j = jobs();
    const handed: string[] = [];
    c.request('k', 1, source(Buffer.from('hello')), j.start, (copy) => { handed.push(copy); return true; });
    const file = await ready(c, 'k');
    expect(handed).toEqual([file]);
    // the file is whole when it is handed over
    expect(fs.readFileSync(handed[0], 'utf8')).toBe('hello');
    expect(j.finished).toEqual([undefined]);
    expect(j.outcomes).toEqual(['dragged']);
  });

  it('says ready, for a drag to be made again, when nobody took the copy — or taking it failed', async () => {
    const c = cache();
    const j = jobs();
    c.request('a', 1, source(Buffer.from('a')), j.start, () => false);
    c.request('b', 1, source(Buffer.from('b')), j.start);
    c.request('c', 1, source(Buffer.from('c')), j.start, () => { throw new Error('refused for C:\\Users\\someone\\secret'); });
    await Promise.all([c.settled('a'), c.settled('b'), c.settled('c')]);
    expect(j.outcomes).toEqual(['ready', 'ready', 'ready']);
    expect(c.peek('c')).toBeDefined();
    expect(String(vi.mocked(console.error).mock.calls.at(-1)?.[1])).not.toContain('secret');
  });

  it('never hands over a copy that failed', async () => {
    const c = cache();
    const onReady = vi.fn(() => true);
    c.request('k', 1, source(Buffer.alloc(100), { read: async () => Buffer.alloc(10) }), jobs().start, onReady);
    await c.settled('k');
    expect(onReady).not.toHaveBeenCalled();
  });

  it('copies a file of several pieces exactly, reporting each', async () => {
    const c = cache();
    const j = jobs();
    const content = crypto.randomBytes(FETCH_CHUNK_BYTES * 2 + 123);
    c.request('k', 1, source(content), j.start);
    const file = await ready(c, 'k');
    expect(fs.readFileSync(file).equals(content)).toBe(true);
    expect(j.updates).toEqual([FETCH_CHUNK_BYTES, FETCH_CHUNK_BYTES * 2, content.length]);
  }, 30_000);

  it('copies an empty file', async () => {
    const c = cache();
    c.request('k', 1, source(Buffer.alloc(0)), jobs().start);
    expect(fs.statSync(await ready(c, 'k')).size).toBe(0);
  });

  it('is one fetch however often the same file is asked for while it runs', async () => {
    const c = cache();
    const src = source(Buffer.from('x'));
    const j = jobs();
    for (let i = 0; i < 5; i++) expect(c.request('k', 1, src, j.start)).toEqual({ state: 'fetching' });
    await c.settled('k');
    expect(src.stats).toBe(1);
    expect(j.started).toHaveLength(1);
  });

  it('keeps every copy under its own root, named for what Windows takes, whatever the host called it', async () => {
    const c = cache();
    for (const name of ['../../escape.txt', 'a:b?.txt', '..', 'x/y\\z', 'nul.']) {
      const key = `k-${name}`;
      c.request(key, 1, source(Buffer.from('x'), { name }), jobs().start);
      const file = await ready(c, key);
      expect(path.dirname(path.dirname(file)), name).toBe(root);
      expect(path.basename(file), name).not.toMatch(/[<>:"/\\|?*]/);
    }
    expect(fs.existsSync(path.join(path.dirname(root), 'escape.txt'))).toBe(false);
  });

  it('gives each fetch its own folder, so two files of the same name do not meet', async () => {
    const c = cache();
    c.request('a', 1, source(Buffer.from('first'), { name: 'same.txt' }), jobs().start);
    c.request('b', 1, source(Buffer.from('second'), { name: 'same.txt' }), jobs().start);
    const [a, b] = [await ready(c, 'a'), await ready(c, 'b')];
    expect(a).not.toBe(b);
    expect(fs.readFileSync(a, 'utf8')).toBe('first');
    expect(fs.readFileSync(b, 'utf8')).toBe('second');
  });

  it('makes no entry, no folder and no bar line for a file that cannot be sized, and tries again next time', async () => {
    const c = cache();
    const j = jobs();
    let calls = 0;
    const flaky = source(Buffer.from('ok'), {
      stat: async () => (++calls === 1 ? ({ error: 'down', code: 'ssh-unreachable' } as ExplorerListError) : { name: 'a.txt', size: 2, mtimeMs: 1 }),
    });
    c.request('k', 1, flaky, j.start);
    await c.settled('k');
    expect(j.started).toEqual([]);
    expect(fs.readdirSync(root)).toEqual([]);
    c.request('k', 1, flaky, j.start);
    expect(fs.readFileSync(await ready(c, 'k'), 'utf8')).toBe('ok');
  });

  it('refuses a file larger than the limit, tells the bar, and writes nothing', async () => {
    const c = cache({ maxFileBytes: 4 });
    const j = jobs();
    c.request('k', 1, source(Buffer.alloc(10)), j.start);
    await c.settled('k');
    expect(j.finished).toEqual(['too_large']);
    expect(fs.readdirSync(root)).toEqual([]);
    expect(c.peek('k')).toBeUndefined();
  });

  it('removes a half-fetched copy when a read fails, says why, and starts clean next time', async () => {
    const c = cache();
    const j = jobs();
    const content = crypto.randomBytes(FETCH_CHUNK_BYTES * 2);
    let reads = 0;
    const failing = source(content, {
      read: async (offset, length) => (++reads === 2 ? ({ error: 'down', code: 'ssh-unreachable' as ExplorerErrorCode }) : content.subarray(offset, offset + length)),
    });
    c.request('k', 1, failing, j.start);
    await c.settled('k');
    expect(j.finished).toEqual(['ssh-unreachable']);
    expect(fs.readdirSync(root)).toEqual([]);
    expect(c.peek('k')).toBeUndefined();
    c.request('k', 1, source(content), j.start);
    expect(fs.readFileSync(await ready(c, 'k')).equals(content)).toBe(true);
  }, 30_000);

  it('does not offer a file that shrank while it was copied', async () => {
    const c = cache();
    const j = jobs();
    const shrinking = source(Buffer.alloc(100), { read: async () => Buffer.alloc(10) });
    c.request('k', 1, shrinking, j.start);
    await c.settled('k');
    expect(j.finished).toEqual(['read_failed']);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('stops at a Cancel in the bar, removes what it had, and says cancelled', async () => {
    const c = cache();
    const j = jobs();
    const content = Buffer.alloc(FETCH_CHUNK_BYTES * 4, 1);
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow = source(content, {
      read: async (offset, length) => {
        if (++reads === 2) await gate;
        return content.subarray(offset, offset + length);
      },
    });
    c.request('k', 1, slow, j.start);
    await vi.waitFor(() => expect(reads).toBe(2));
    j.cancel?.();
    release();
    await c.settled('k');
    expect(j.finished).toEqual(['cancelled']);
    expect(reads).toBe(2);
    expect(fs.readdirSync(root)).toEqual([]);
    expect(c.peek('k')).toBeUndefined();
  }, 30_000);

  it('does not trust a copy past its time: the file may have changed on the host', async () => {
    const c = cache({ ttlMs: 1000 });
    const j = jobs();
    c.request('k', 1, source(Buffer.from('old')), j.start);
    const file = await ready(c, 'k');
    clock += 999;
    expect(c.peek('k')?.path).toBe(file);
    clock += 2;
    expect(c.peek('k')).toBeUndefined();
    expect(fs.existsSync(file)).toBe(false);
    expect(c.request('k', 1, source(Buffer.from('new')), j.start)).toEqual({ state: 'fetching' });
    expect(fs.readFileSync(await ready(c, 'k'), 'utf8')).toBe('new');
  });

  it('fetches again when the copy was moved away by a drop onto the same drive', async () => {
    const c = cache();
    const j = jobs();
    c.request('k', 1, source(Buffer.from('v1')), j.start);
    fs.rmSync(path.dirname(await ready(c, 'k')), { recursive: true });
    expect(c.peek('k')).toBeUndefined();
    expect(c.request('k', 1, source(Buffer.from('v1')), j.start)).toEqual({ state: 'fetching' });
    await c.settled('k');
    expect(j.started).toHaveLength(2);
  });

  it('removes the copy used longest ago to make room, and never one still being fetched', async () => {
    const c = cache({ maxTotalBytes: 10 });
    c.request('a', 1, source(Buffer.alloc(6, 1)), jobs().start);
    await ready(c, 'a');
    clock += 10;
    c.request('b', 1, source(Buffer.alloc(3, 2)), jobs().start);
    await ready(c, 'b');
    clock += 10;
    c.peek('a');
    clock += 10;
    c.request('c', 1, source(Buffer.alloc(4, 3)), jobs().start);
    await ready(c, 'c');
    expect(c.peek('b')).toBeUndefined();
    expect(c.peek('a')).toBeDefined();
    expect(c.totalBytes()).toBeLessThanOrEqual(10);
  });

  it("takes a closed window's copies away and stops its fetches, and only that window's", async () => {
    const c = cache();
    const mine = jobs();
    c.request('mine', 1, source(Buffer.from('m')), mine.start);
    c.request('theirs', 2, source(Buffer.from('t')), jobs().start);
    await c.settled('mine');
    await c.settled('theirs');
    const theirs = c.peek('theirs')!.path;
    c.forgetOwner(1);
    expect(c.peek('mine')).toBeUndefined();
    expect(c.peek('theirs')?.path).toBe(theirs);
    expect(fs.readdirSync(root)).toHaveLength(1);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow = jobs();
    c.request('slow', 1, source(Buffer.alloc(FETCH_CHUNK_BYTES * 2), { read: async (o, l) => { await gate; return Buffer.alloc(l); } }), slow.start);
    await vi.waitFor(() => expect(slow.started).toHaveLength(1));
    c.forgetOwner(1);
    release();
    await c.settled('slow');
    expect(slow.finished).toEqual(['cancelled']);
    expect(fs.readdirSync(root)).toHaveLength(1);
  }, 30_000);

  it('removes every copy at quit', async () => {
    const c = cache();
    c.request('a', 1, source(Buffer.from('a')), jobs().start);
    c.request('b', 2, source(Buffer.from('b')), jobs().start);
    await c.settled('a');
    await c.settled('b');
    c.dispose();
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('runs no more fetches at once than it is allowed', async () => {
    const c = cache({ concurrency: 2 });
    let live = 0;
    let peak = 0;
    const counting = (): FetchSource => ({
      stat: async () => ({ name: 'f', size: 1, mtimeMs: 1 }),
      read: async (_o, l) => {
        live++;
        peak = Math.max(peak, live);
        await new Promise((resolve) => setTimeout(resolve, 30));
        live--;
        return Buffer.alloc(l);
      },
    });
    for (const key of ['a', 'b', 'c', 'd', 'e']) c.request(key, 1, counting(), jobs().start);
    for (const key of ['a', 'b', 'c', 'd', 'e']) await c.settled(key);
    expect(peak).toBe(2);
    expect(['a', 'b', 'c', 'd', 'e'].every((k) => c.peek(k))).toBe(true);
  });

  it('clears out folders an earlier run left, once they are old, and nothing else', () => {
    const c = cache();
    const stale = path.join(root, 'a'.repeat(32));
    const fresh = path.join(root, 'b'.repeat(32));
    const stranger = path.join(root, 'not-ours');
    for (const dir of [stale, fresh, stranger]) fs.mkdirSync(dir);
    const old = new Date(Date.now() - STALE_AFTER_MS - 60_000);
    fs.utimesSync(stale, old, old);
    fs.utimesSync(stranger, old, old);
    clock = Date.now();
    c.sweepStale();
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(stranger)).toBe(true);
  });

  it('sweeps nothing, and does not mind, when there is no root yet', () => {
    fs.rmSync(root, { recursive: true });
    expect(() => cache().sweepStale()).not.toThrow();
  });

  it('survives a copy that cannot be removed right now, and says so without a path', async () => {
    const c = cache();
    c.request('k', 1, source(Buffer.from('x')), jobs().start);
    await ready(c, 'k');
    const failing = vi.spyOn(rawFs, 'rmSync').mockImplementation(() => {
      throw Object.assign(new Error('ENOTEMPTY, Directory not empty: C:\\Users\\someone\\secret'), { code: 'ENOTEMPTY' });
    });
    expect(() => c.forgetOwner(1)).not.toThrow();
    expect(failing).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ recursive: true, maxRetries: 5 }));
    expect(c.peek('k')).toBeUndefined();
    expect(String(vi.mocked(console.error).mock.calls.at(-1)?.[1])).toBe('ENOTEMPTY');
    failing.mockRestore();
  });

  it('closes the file before it removes the folder, so a failed fetch can be removed on Windows too', async () => {
    const c = cache();
    const order: string[] = [];
    const realRm = rawFs.rmSync;
    const rm = vi.spyOn(rawFs, 'rmSync').mockImplementation(((...args: Parameters<typeof realRm>) => { order.push('rm'); return realRm(...args); }) as typeof realRm);
    const realOpen = rawFs.promises.open;
    const open = vi.spyOn(rawFs.promises, 'open').mockImplementation((async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args);
      const close = handle.close.bind(handle);
      handle.close = async () => { order.push('close'); return close(); };
      return handle;
    }) as typeof realOpen);
    c.request('k', 1, source(Buffer.alloc(100), { read: async () => Buffer.alloc(10) }), jobs().start);
    await c.settled('k');
    expect(order.indexOf('close')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('close')).toBeLessThan(order.indexOf('rm'));
    rm.mockRestore();
    open.mockRestore();
  });

  it("listens on no port: nothing but this machine's own files is dragged", () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../src/main/explorer-drag-out.ts'), 'utf8');
    expect(source).not.toMatch(/createServer|\.listen\(|from 'http'|from 'net'/);
  });
});
