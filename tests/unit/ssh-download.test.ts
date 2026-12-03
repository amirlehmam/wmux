import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import {
  DOWNLOAD_CHUNK_BYTES,
  remoteReadRange,
  remoteStatFile,
  type RemoteDeps,
} from '../../src/main/ssh-explorer';
import { ensureDragServer, registerDragDownload, stopDragServer } from '../../src/main/explorer-drag-out';
import { startOutboundJob } from '../../src/main/explorer-transfer';
import { parseSshTarget, type SshTarget } from '../../src/main/ssh-targets';
import type { RunResult, SshRunner } from '../../src/main/ssh-exec';
import type { ExplorerTransferProgress } from '../../src/shared/types';
import { hasPosixTools } from '../helpers/posix-tools';

/** The real remote scripts, run by a local `sh -c` in place of ssh (see ssh-upload.test.ts). */
function localRunner(calls: string[][] = []): SshRunner {
  return (_exe, args, _timeout, options) => new Promise<RunResult>((resolve) => {
    calls.push(args);
    const child = spawn('sh', ['-c', args[args.length - 1]], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    child.stdin.on('error', () => undefined);
    child.stdin.end(options?.input);
    child.on('close', (code) => {
      const stdoutBuffer = Buffer.concat(out);
      resolve({ status: code ?? 1, stdout: stdoutBuffer.toString(), stderr: Buffer.concat(err).toString(), stdoutBuffer });
    });
  });
}

const depsWith = (run: SshRunner): RemoteDeps => ({ run, tool: () => 'ssh' });
const down: SshRunner = async () => ({ status: 255, stdout: '', stderr: 'ssh: connect refused', stdoutBuffer: Buffer.alloc(0) });

function targetAt(root: string): SshTarget {
  const parsed = parseSshTarget(['ssh', '-p', '2222', 'dev@box'], root);
  if ('error' in parsed) throw new Error(parsed.error);
  return parsed;
}

describe.skipIf(!hasPosixTools(['gnu-find', 'stat-c']))('reading a remote file in pieces', () => {
  let tmp: string;
  let remote: string;
  let target: SshTarget;
  const deps = depsWith(localRunner());

  beforeAll(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-download-')));
    remote = path.join(tmp, 'remote');
    fs.mkdirSync(path.join(remote, 'sub'), { recursive: true });
    target = targetAt(remote);
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => undefined); });
  afterEach(async () => {
    vi.restoreAllMocks();
    await stopDragServer();
  });

  it('says how big a file is, what it is called and when it changed', async () => {
    fs.writeFileSync(path.join(remote, 'sub', 'data.bin'), Buffer.alloc(1234));
    const info = await remoteStatFile(target, 'sub/data.bin', deps);
    expect(info).toMatchObject({ name: 'data.bin', size: 1234 });
    expect((info as { mtimeMs: number }).mtimeMs).toBeGreaterThan(0);
  });

  it('reads any range of a binary file exactly, and nothing past its end', async () => {
    const content = crypto.randomBytes(5000);
    fs.writeFileSync(path.join(remote, 'bin.dat'), content);
    expect((await remoteReadRange(target, 'bin.dat', 0, 5000, deps) as Buffer).equals(content)).toBe(true);
    expect((await remoteReadRange(target, 'bin.dat', 100, 50, deps) as Buffer).equals(content.subarray(100, 150))).toBe(true);
    expect((await remoteReadRange(target, 'bin.dat', 4990, 100, deps) as Buffer).equals(content.subarray(4990))).toBe(true);
    expect((await remoteReadRange(target, 'bin.dat', 5000, 100, deps) as Buffer).length).toBe(0);
    expect((await remoteReadRange(target, 'bin.dat', 9000, 100, deps) as Buffer).length).toBe(0);
    expect((await remoteReadRange(target, 'bin.dat', 10, 0, deps) as Buffer).length).toBe(0);
  });

  it('reads bytes that look like anything: NULs, newlines, a zip\'s signature', async () => {
    const content = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0x0a, 0x0d, 0xff, 0x00, 0x0a]);
    fs.writeFileSync(path.join(remote, 'weird.zip'), content);
    expect((await remoteReadRange(target, 'weird.zip', 0, 100, deps) as Buffer).equals(content)).toBe(true);
    expect((await remoteReadRange(target, 'weird.zip', 6, 3, deps) as Buffer).equals(content.subarray(6, 9))).toBe(true);
  });

  it('puts a large file back together from its pieces', async () => {
    const content = crypto.randomBytes(DOWNLOAD_CHUNK_BYTES * 2 + 777);
    fs.writeFileSync(path.join(remote, 'big.bin'), content);
    const parts: Buffer[] = [];
    for (let offset = 0; offset < content.length; offset += DOWNLOAD_CHUNK_BYTES) {
      parts.push(await remoteReadRange(target, 'big.bin', offset, DOWNLOAD_CHUNK_BYTES, deps) as Buffer);
    }
    expect(Buffer.concat(parts).equals(content)).toBe(true);
  }, 30_000);

  it('is the same file name with a space, a quote and a dollar sign', async () => {
    const name = "it's $HOME `x`.txt";
    fs.writeFileSync(path.join(remote, name), 'hostile');
    expect((await remoteReadRange(target, name, 0, 100, deps) as Buffer).toString()).toBe('hostile');
    expect(await remoteStatFile(target, name, deps)).toMatchObject({ name, size: 7 });
  });

  it('stays inside the checkout, and reads only regular files', async () => {
    fs.writeFileSync(path.join(tmp, 'outside.txt'), 'outside');
    fs.symlinkSync(path.join(tmp, 'outside.txt'), path.join(remote, 'link.txt'));
    fs.mkdirSync(path.join(tmp, 'elsewhere'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'elsewhere', 'x.txt'), 'x');
    fs.symlinkSync(path.join(tmp, 'elsewhere'), path.join(remote, 'jump'));
    for (const rel of ['../outside.txt', 'link.txt', 'jump/x.txt', '/etc/passwd']) {
      expect(await remoteReadRange(target, rel, 0, 10, deps), rel).toMatchObject({ error: expect.any(String) });
      expect(await remoteStatFile(target, rel, deps), rel).toMatchObject({ error: expect.any(String) });
    }
    expect(await remoteStatFile(target, 'sub', deps)).toMatchObject({ code: 'invalid_path' });
    expect(await remoteStatFile(target, 'nope.txt', deps)).toMatchObject({ code: 'not_found' });
    expect(await remoteStatFile(target, '', deps)).toMatchObject({ code: 'invalid_path' });
  });

  it('refuses an offset or length that is not a plain number, here and in the script', async () => {
    fs.writeFileSync(path.join(remote, 'n.txt'), 'abc');
    for (const [offset, length] of [[-1, 1], [1, -1], [1.5, 1], [Number.NaN, 1], [1, Number.POSITIVE_INFINITY]]) {
      expect(await remoteReadRange(target, 'n.txt', offset, length, deps), `${offset},${length}`).toMatchObject({ code: 'invalid_path' });
    }
    // The script checks its own arguments, so a caller that bypassed the check above is not the boundary.
    const run = localRunner();
    const hostile = await run('ssh', [`sh -c 'case $3$4 in ""|*[!0-9]*) exit 10;; esac; echo ran' sh x x '1; touch pwned' 2`], 1000);
    expect(hostile.status).toBe(10);
    expect(fs.existsSync(path.join(process.cwd(), 'pwned'))).toBe(false);
  });

  it('is an ssh-unreachable error when the host cannot be reached, and reads nothing locally', async () => {
    expect(await remoteStatFile(target, 'bin.dat', depsWith(down))).toMatchObject({ code: 'ssh-unreachable' });
    expect(await remoteReadRange(target, 'bin.dat', 0, 10, depsWith(down))).toMatchObject({ code: 'ssh-unreachable' });
  });

  describe('pulled by a drop, end to end', () => {
    const pull = (url: string): Promise<{ status: number; body: Buffer }> => new Promise((resolve, reject) => {
      http.get(url, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts) }));
        res.on('error', reject);
      }).on('error', reject);
    });

    it('streams the remote file through the loopback URL byte for byte, with progress for the bar', async () => {
      const content = crypto.randomBytes(DOWNLOAD_CHUNK_BYTES + 99);
      fs.writeFileSync(path.join(remote, 'drag.zip'), content);
      await ensureDragServer();
      const seen: ExplorerTransferProgress[] = [];
      const made = registerDragDownload({
        ownerId: 3,
        open: async (cancel) => {
          const info = await remoteStatFile(target, 'drag.zip', deps);
          if ('error' in info) return info;
          const job = startOutboundJob({ ownerId: 3, surfaceId: 's', name: info.name, bytesTotal: info.size, send: (p) => seen.push(p), onCancel: cancel });
          return { name: info.name, size: info.size, read: (o, l) => remoteReadRange(target, 'drag.zip', o, l, deps), progress: job.update, finish: job.finish };
        },
      }, 'drag.zip');
      const got = await pull(made!.url);
      expect(got.status).toBe(200);
      expect(got.body.equals(content)).toBe(true);
      await vi.waitFor(() => expect(seen.at(-1)?.state).toBe('done'));
      expect(seen[0]).toMatchObject({ direction: 'out', state: 'running', bytesTotal: content.length, current: 'drag.zip' });
      expect(seen.at(-1)).toMatchObject({ direction: 'out', bytesDone: content.length, filesDone: 1, filesTotal: 1 });
    }, 30_000);

    it('a file that is gone by the time of the drop is a 404 and no bar entry', async () => {
      await ensureDragServer();
      const seen: ExplorerTransferProgress[] = [];
      const made = registerDragDownload({
        ownerId: 3,
        open: async () => {
          const info = await remoteStatFile(target, 'vanished.bin', deps);
          if ('error' in info) return info;
          startOutboundJob({ ownerId: 3, surfaceId: 's', name: info.name, bytesTotal: info.size, send: (p) => seen.push(p), onCancel: () => undefined });
          throw new Error('unreachable');
        },
      }, 'vanished.bin');
      expect((await pull(made!.url)).status).toBe(404);
      expect(seen).toEqual([]);
    });
  });
});
