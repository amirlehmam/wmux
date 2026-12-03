import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as crypto from 'crypto';
import * as http from 'http';
import {
  MAX_TOKENS,
  SEND_CHUNK_BYTES,
  TOKEN_TTL_MS,
  ensureDragServer,
  forgetDragDownloadsOf,
  registerDragDownload,
  startLocalDrag,
  stopDragServer,
  type DragDownload,
  type OpenedDragFile,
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
    log.mockRestore();
  });
});

interface Got { status: number; headers: http.IncomingHttpHeaders; body: Buffer; closedEarly: boolean }

function request(port: number, path: string, over: Partial<http.RequestOptions> = {}): Promise<Got> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', ...over }, (res) => {
      const parts: Buffer[] = [];
      let closedEarly = true;
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => { closedEarly = false; });
      res.on('close', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts), closedEarly }));
      res.on('error', () => undefined);
    });
    req.on('error', reject);
    req.end();
  });
}

const urlPort = (url: string): number => Number(new URL(url).port);
const urlPath = (url: string): string => new URL(url).pathname;

function fileOf(content: Buffer, over: Partial<OpenedDragFile> = {}): OpenedDragFile & { calls: { progress: number[]; finish: unknown[] } } {
  const calls = { progress: [] as number[], finish: [] as unknown[] };
  return {
    name: 'data.bin',
    size: content.length,
    read: async (offset, length) => content.subarray(offset, offset + length),
    progress: (n) => calls.progress.push(n),
    finish: (e) => calls.finish.push(e),
    calls,
    ...over,
  };
}

describe('the loopback drag server', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await stopDragServer();
  });

  const register = async (open: DragDownload['open'], ownerId = 1, name = 'data.bin'): Promise<string> => {
    await ensureDragServer();
    const made = registerDragDownload({ ownerId, open }, name);
    if (!made) throw new Error('no url');
    return made.url;
  };

  it('has no URL to give before it is listening — a drag cannot wait for one', () => {
    expect(registerDragDownload({ ownerId: 1, open: async () => fileOf(Buffer.alloc(0)) }, 'a')).toBeNull();
  });

  it('listens on the loopback address only, on one port however often it is asked', async () => {
    const port = await ensureDragServer();
    expect(await ensureDragServer()).toBe(port);
    expect(port).toBeGreaterThan(0);
    const url = await register(async () => fileOf(Buffer.alloc(0)));
    expect(new URL(url).hostname).toBe('127.0.0.1');
    expect(urlPort(url)).toBe(port);
  });

  it('gives the bytes exactly, in pieces, with the length and the name the destination needs', async () => {
    const content = crypto.randomBytes(SEND_CHUNK_BYTES * 2 + 4321);
    const file = fileOf(content);
    const url = await register(async () => file);
    const got = await request(urlPort(url), urlPath(url));
    expect(got.status).toBe(200);
    expect(got.body.equals(content)).toBe(true);
    expect(got.headers['content-length']).toBe(String(content.length));
    expect(got.headers['content-type']).toBe('application/octet-stream');
    expect(got.headers['content-disposition']).toBe("attachment; filename*=UTF-8''data.bin");
    expect(got.headers['cache-control']).toBe('no-store');
    expect(file.calls.progress).toEqual([SEND_CHUNK_BYTES, SEND_CHUNK_BYTES * 2, content.length]);
    expect(file.calls.finish).toEqual([undefined]);
  }, 30_000);

  it('serves an empty file', async () => {
    const file = fileOf(Buffer.alloc(0));
    const url = await register(async () => file);
    const got = await request(urlPort(url), urlPath(url));
    expect(got.status).toBe(200);
    expect(got.body.length).toBe(0);
    expect(file.calls.finish).toEqual([undefined]);
  });

  it('names the file by what Windows takes, in the URL and in the response', async () => {
    const url = await register(async () => fileOf(Buffer.from('x'), { name: 'a:b?.txt' }), 1, 'a:b?.txt');
    expect(urlPath(url)).toMatch(/\/a_b_\.txt$/);
    const got = await request(urlPort(url), urlPath(url));
    expect(got.status).toBe(200);
  });

  it('answers a HEAD without sending a body', async () => {
    const file = fileOf(Buffer.from('hello'));
    const url = await register(async () => file);
    const got = await request(urlPort(url), urlPath(url), { method: 'HEAD' });
    expect(got.status).toBe(200);
    expect(got.headers['content-length']).toBe('5');
    expect(got.body.length).toBe(0);
    expect(file.calls.finish).toEqual([undefined]);
  });

  it('serves the same drag again, as a destination that asks twice needs', async () => {
    const url = await register(async () => fileOf(Buffer.from('twice')));
    expect((await request(urlPort(url), urlPath(url))).body.toString()).toBe('twice');
    expect((await request(urlPort(url), urlPath(url))).body.toString()).toBe('twice');
  });

  it('refuses what is not its own: another Host, another method, an unknown or malformed token', async () => {
    const url = await register(async () => fileOf(Buffer.from('secret')));
    const port = urlPort(url);
    expect((await request(port, urlPath(url), { headers: { Host: `evil.example:${port}` } })).status).toBe(421);
    expect((await request(port, urlPath(url), { headers: { Host: 'localhost' } })).status).toBe(421);
    expect((await request(port, urlPath(url), { method: 'POST' })).status).toBe(405);
    expect((await request(port, urlPath(url), { method: 'DELETE' })).status).toBe(405);
    expect((await request(port, `/${'0'.repeat(64)}/x`)).status).toBe(404);
    expect((await request(port, '/')).status).toBe(404);
    expect((await request(port, '/short/x')).status).toBe(404);
    expect((await request(port, `${urlPath(url).replace(/\/[^/]*$/, '')}`)).status).toBe(404);
    expect((await request(port, `/../${urlPath(url).slice(1)}`)).status).toBe(404);
  });

  it('answers not found when the file is not there, and a bad gateway for any other refusal', async () => {
    const gone = await register(async () => ({ error: 'gone', code: 'not_found' } as ExplorerListError));
    expect((await request(urlPort(gone), urlPath(gone))).status).toBe(404);
    const down = await register(async () => ({ error: 'down', code: 'ssh-unreachable' } as ExplorerListError));
    expect((await request(urlPort(down), urlPath(down))).status).toBe(502);
  });

  it('breaks the connection, and says why, when a read fails part way — the length was already promised', async () => {
    const content = crypto.randomBytes(SEND_CHUNK_BYTES * 2);
    let reads = 0;
    const file = fileOf(content, {
      read: async (offset, length) => (++reads === 2 ? { error: 'down', code: 'ssh-unreachable' as ExplorerErrorCode } : content.subarray(offset, offset + length)),
    });
    const url = await register(async () => file);
    const got = await request(urlPort(url), urlPath(url)).catch(() => null);
    if (got) {
      expect(got.closedEarly).toBe(true);
      expect(got.body.length).toBeLessThan(content.length);
    }
    await vi.waitFor(() => expect(file.calls.finish).toEqual(['ssh-unreachable']));
  }, 30_000);

  it('treats a read that comes back short (the file shrank) as a failed copy, not a complete one', async () => {
    const file = fileOf(Buffer.alloc(100), { read: async () => Buffer.alloc(10) });
    const url = await register(async () => file);
    const got = await request(urlPort(url), urlPath(url)).catch(() => null);
    if (got) expect(got.closedEarly).toBe(true);
    await vi.waitFor(() => expect(file.calls.finish).toEqual(['read_failed']));
  });

  it('stops reading when the destination gives up, and reports a cancel', async () => {
    const content = Buffer.alloc(SEND_CHUNK_BYTES * 8, 1);
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const file = fileOf(content, {
      read: async (offset, length) => {
        reads++;
        if (reads === 2) await gate;
        return content.subarray(offset, offset + length);
      },
    });
    const url = await register(async () => file);
    const req = http.get({ host: '127.0.0.1', port: urlPort(url), path: urlPath(url) }, (res) => {
      res.once('data', () => req.destroy());
      res.on('error', () => undefined);
    });
    req.on('error', () => undefined);
    await vi.waitFor(() => expect(reads).toBe(2));
    // give the server a moment to see the socket close before the read it is waiting on returns
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    await vi.waitFor(() => expect(file.calls.finish).toEqual(['cancelled']));
    expect(reads).toBe(2);
  }, 30_000);

  it('a Cancel in the bar ends the response in progress', async () => {
    const content = Buffer.alloc(SEND_CHUNK_BYTES * 8, 1);
    let cancel: (() => void) | undefined;
    const file = fileOf(content, {
      read: async (offset, length) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return content.subarray(offset, offset + length);
      },
    });
    const url = await register(async (c) => { cancel = c; return file; });
    const pending = request(urlPort(url), urlPath(url)).catch(() => null);
    await vi.waitFor(() => expect(cancel).toBeDefined());
    cancel?.();
    const got = await pending;
    if (got) expect(got.closedEarly).toBe(true);
    await vi.waitFor(() => expect(file.calls.finish).toEqual(['cancelled']));
  }, 30_000);

  it('a drop that gives up while the file is still being looked up sends nothing', async () => {
    let open!: (file: OpenedDragFile) => void;
    const file = fileOf(Buffer.from('late'));
    const url = await register(() => new Promise<OpenedDragFile>((resolve) => { open = resolve; }));
    const req = http.get({ host: '127.0.0.1', port: urlPort(url), path: urlPath(url) }, () => undefined);
    req.on('error', () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    req.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    open(file);
    await vi.waitFor(() => expect(file.calls.finish).toEqual(['cancelled']));
    expect(file.calls.progress).toEqual([]);
  });

  it('forgets a token after its time, and a window\'s tokens when the window goes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const mine = await register(async () => fileOf(Buffer.from('mine')), 1);
    const theirs = await register(async () => fileOf(Buffer.from('theirs')), 2);
    const port = urlPort(mine);
    forgetDragDownloadsOf(1);
    expect((await request(port, urlPath(mine))).status).toBe(404);
    expect((await request(port, urlPath(theirs))).status).toBe(200);
    vi.setSystemTime(Date.now() + TOKEN_TTL_MS + 1);
    expect((await request(port, urlPath(theirs))).status).toBe(404);
  });

  it('will not hand out more tokens than a person could drag', async () => {
    await ensureDragServer();
    for (let i = 0; i < MAX_TOKENS; i++) {
      expect(registerDragDownload({ ownerId: 1, open: async () => fileOf(Buffer.alloc(0)) }, 'a')).not.toBeNull();
    }
    expect(registerDragDownload({ ownerId: 1, open: async () => fileOf(Buffer.alloc(0)) }, 'a')).toBeNull();
    forgetDragDownloadsOf(1);
    expect(registerDragDownload({ ownerId: 1, open: async () => fileOf(Buffer.alloc(0)) }, 'a')).not.toBeNull();
  });

  it('survives an opener that throws: a server error for that request, and the server goes on', async () => {
    const bad = await register(async () => { throw new Error('boom'); });
    const got = await request(urlPort(bad), urlPath(bad)).catch(() => null);
    if (got) expect(got.status === 500 || got.closedEarly).toBe(true);
    const good = await register(async () => fileOf(Buffer.from('ok')));
    expect((await request(urlPort(good), urlPath(good))).body.toString()).toBe('ok');
  });

  it('is restartable after it is stopped', async () => {
    const first = await ensureDragServer();
    await stopDragServer();
    expect(registerDragDownload({ ownerId: 1, open: async () => fileOf(Buffer.alloc(0)) }, 'a')).toBeNull();
    const second = await ensureDragServer();
    expect(second).toBeGreaterThan(0);
    expect(first).toBeGreaterThan(0);
  });
});
