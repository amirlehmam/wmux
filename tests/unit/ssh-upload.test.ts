import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  UPLOAD_CHUNK_BYTES,
  remoteUploadFile,
  remoteUploadMkdir,
  type RemoteDeps,
} from '../../src/main/ssh-explorer';
import type { PutOptions } from '../../src/main/explorer-transfer-backend';
import { parseSshTarget, type SshTarget } from '../../src/main/ssh-targets';
import type { RunResult, SshRunner } from '../../src/main/ssh-exec';
import { hasPosixTools } from '../helpers/posix-tools';

/**
 * Uploads to an ssh workspace, with the REAL remote scripts: the fake ssh hands the command string to
 * a local `sh -c`, as the remote login shell would, so the jail walk, the chunk offset check, the
 * no-clobber finish and the temp-file cleanup are all exercised with no network.
 */
function localRunner(calls: string[][] = [], input: Buffer[] = []): SshRunner {
  return (_exe, args, _timeout, options) => new Promise<RunResult>((resolve) => {
    calls.push(args);
    if (options?.input) input.push(options.input);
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

function targetAt(root: string): SshTarget {
  const parsed = parseSshTarget(['ssh', '-p', '2222', 'dev@box'], root);
  if ('error' in parsed) throw new Error(parsed.error);
  return parsed;
}

const refuse = async (): Promise<null> => null;

describe.skipIf(!hasPosixTools(['gnu-find', 'stat-c', 'wc']))('uploading to an ssh workspace', () => {
  let tmp: string;
  let remote: string;
  let local: string;
  let target: SshTarget;

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-upload-'));
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  beforeEach(() => {
    fs.rmSync(path.join(tmp, 'remote'), { recursive: true, force: true });
    fs.rmSync(path.join(tmp, 'local'), { recursive: true, force: true });
    remote = path.join(tmp, 'remote');
    local = path.join(tmp, 'local');
    fs.mkdirSync(path.join(remote, 'sub'), { recursive: true });
    fs.mkdirSync(local, { recursive: true });
    target = targetAt(remote);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    return () => vi.restoreAllMocks();
  });

  const source = (name: string, content: Buffer | string): string => {
    const file = path.join(local, name);
    fs.writeFileSync(file, content);
    return file;
  };
  const options = (srcPath: string, over: Partial<PutOptions> = {}): PutOptions => ({
    srcPath,
    dirRel: '',
    name: path.basename(srcPath),
    replace: false,
    signal: new AbortController().signal,
    onBytes: () => undefined,
    clash: refuse,
    ...over,
  });
  const leftovers = (dir: string): string[] => fs.readdirSync(dir).filter((n) => n.startsWith('.wmux-upload.'));

  it('copies a small file into the folder and leaves no temp behind', async () => {
    const src = source('hello.txt', 'hello\n');
    const bytes: number[] = [];
    const result = await remoteUploadFile(target, options(src, { dirRel: 'sub', onBytes: (n) => bytes.push(n) }), depsWith(localRunner()));
    expect(result).toEqual({ ok: true });
    expect(fs.readFileSync(path.join(remote, 'sub', 'hello.txt'), 'utf8')).toBe('hello\n');
    expect(bytes).toEqual([6]);
    expect(leftovers(path.join(remote, 'sub'))).toEqual([]);
  });

  it('copies an empty file', async () => {
    const result = await remoteUploadFile(target, options(source('empty.bin', '')), depsWith(localRunner()));
    expect(result).toEqual({ ok: true });
    expect(fs.statSync(path.join(remote, 'empty.bin')).size).toBe(0);
  });

  it('sends a large binary file in chunks, byte for byte, reporting each piece', async () => {
    const content = crypto.randomBytes(UPLOAD_CHUNK_BYTES * 2 + 12345);
    const src = source('big.bin', content);
    const sizes: number[] = [];
    const inputs: Buffer[] = [];
    const result = await remoteUploadFile(
      target,
      options(src, { onBytes: (n) => sizes.push(n) }),
      depsWith(localRunner([], inputs)),
    );
    expect(result).toEqual({ ok: true });
    expect(fs.readFileSync(path.join(remote, 'big.bin')).equals(content)).toBe(true);
    expect(sizes).toEqual([UPLOAD_CHUNK_BYTES, UPLOAD_CHUNK_BYTES, 12345]);
    expect(inputs.map((b) => b.length)).toEqual(sizes);
    expect(leftovers(remote)).toEqual([]);
  }, 30_000);

  it('never overwrites: a taken name goes to the clash callback, and Skip leaves the file and no temp', async () => {
    fs.writeFileSync(path.join(remote, 'a.txt'), 'old');
    const clash = vi.fn(async () => null);
    const result = await remoteUploadFile(target, options(source('a.txt', 'new'), { clash }), depsWith(localRunner()));
    expect(result).toEqual({ skipped: true });
    expect(clash).toHaveBeenCalledWith('a.txt');
    expect(fs.readFileSync(path.join(remote, 'a.txt'), 'utf8')).toBe('old');
    expect(leftovers(remote)).toEqual([]);
  });

  it('Keep both finishes the SAME upload under another name; Replace over the old file', async () => {
    fs.writeFileSync(path.join(remote, 'a.txt'), 'old');
    const calls: string[][] = [];
    const kept = await remoteUploadFile(
      target,
      options(source('a.txt', 'new'), { clash: async () => ({ name: 'a (1).txt', replace: false }) }),
      depsWith(localRunner(calls)),
    );
    expect(kept).toEqual({ ok: true });
    expect(fs.readFileSync(path.join(remote, 'a.txt'), 'utf8')).toBe('old');
    expect(fs.readFileSync(path.join(remote, 'a (1).txt'), 'utf8')).toBe('new');
    // one chunk, the finish that conflicted, the finish that did not: the file was sent once
    expect(calls).toHaveLength(3);

    const replaced = await remoteUploadFile(
      target,
      options(source('a.txt', 'newer'), { clash: async (n) => ({ name: n, replace: true }) }),
      depsWith(localRunner()),
    );
    expect(replaced).toEqual({ ok: true });
    expect(fs.readFileSync(path.join(remote, 'a.txt'), 'utf8')).toBe('newer');
    expect(leftovers(remote)).toEqual([]);
  });

  it('Replace keeps the replaced file\'s permissions', async () => {
    const existing = path.join(remote, 'run.sh');
    fs.writeFileSync(existing, 'old');
    fs.chmodSync(existing, 0o750);
    const result = await remoteUploadFile(target, options(source('run.sh', 'new'), { replace: true }), depsWith(localRunner()));
    expect(result).toEqual({ ok: true });
    expect(fs.statSync(existing).mode & 0o777).toBe(0o750);
    expect(fs.readFileSync(existing, 'utf8')).toBe('new');
  });

  it('refuses to write through a link at the destination name, and over a folder', async () => {
    fs.writeFileSync(path.join(tmp, 'outside.txt'), 'outside');
    fs.symlinkSync(path.join(tmp, 'outside.txt'), path.join(remote, 'link.txt'));
    const linked = await remoteUploadFile(target, options(source('link.txt', 'x'), { replace: true }), depsWith(localRunner()));
    expect(linked).toMatchObject({ code: 'outside_root' });
    expect(fs.readFileSync(path.join(tmp, 'outside.txt'), 'utf8')).toBe('outside');

    const folder = await remoteUploadFile(target, options(source('sub', 'x'), { replace: true }), depsWith(localRunner()));
    expect(folder).toMatchObject({ code: 'conflict' });
    expect(fs.statSync(path.join(remote, 'sub')).isDirectory()).toBe(true);
    expect(leftovers(remote)).toEqual([]);
  });

  it('keeps inside the checkout: no .., no link in the path, no name with a separator', async () => {
    const src = source('x.txt', 'x');
    expect(await remoteUploadFile(target, options(src, { dirRel: '../elsewhere' }), depsWith(localRunner()))).toMatchObject({ code: 'outside_root' });
    expect(await remoteUploadFile(target, options(src, { name: 'a/b' }), depsWith(localRunner()))).toMatchObject({ code: 'invalid_path' });
    expect(await remoteUploadFile(target, options(src, { name: '..' }), depsWith(localRunner()))).toMatchObject({ code: 'invalid_path' });
    fs.mkdirSync(path.join(tmp, 'elsewhere'), { recursive: true });
    fs.symlinkSync(path.join(tmp, 'elsewhere'), path.join(remote, 'jump'));
    expect(await remoteUploadFile(target, options(src, { dirRel: 'jump' }), depsWith(localRunner()))).toMatchObject({ code: 'outside_root' });
    expect(fs.readdirSync(path.join(tmp, 'elsewhere'))).toEqual([]);
  });

  it('a destination folder that does not exist is not_found, and nothing is made', async () => {
    const result = await remoteUploadFile(target, options(source('x.txt', 'x'), { dirRel: 'nope' }), depsWith(localRunner()));
    expect(result).toMatchObject({ code: 'not_found' });
    expect(fs.existsSync(path.join(remote, 'nope'))).toBe(false);
  });

  it('a file that cannot be read is an error of its own and sends nothing', async () => {
    const calls: string[][] = [];
    const result = await remoteUploadFile(target, options(path.join(local, 'missing.txt')), depsWith(localRunner(calls)));
    expect(result).toMatchObject({ code: 'read_failed' });
    expect(calls).toEqual([]);
  });

  it('a cancel between chunks removes the temp and reports cancelled', async () => {
    const src = source('big.bin', crypto.randomBytes(UPLOAD_CHUNK_BYTES * 2));
    const abort = new AbortController();
    const result = await remoteUploadFile(
      target,
      options(src, { signal: abort.signal, onBytes: () => abort.abort() }),
      depsWith(localRunner()),
    );
    expect(result).toEqual({ cancelled: true });
    expect(fs.existsSync(path.join(remote, 'big.bin'))).toBe(false);
    expect(leftovers(remote)).toEqual([]);
  }, 30_000);

  it('an unreachable host is ssh-unreachable, never a local write', async () => {
    const down: SshRunner = async () => ({ status: 255, stdout: '', stderr: 'ssh: connect to host box port 22: Connection refused', stdoutBuffer: Buffer.alloc(0) });
    const result = await remoteUploadFile(target, options(source('x.txt', 'x')), depsWith(down));
    expect(result).toMatchObject({ code: 'ssh-unreachable' });
    expect(fs.existsSync(path.join(remote, 'x.txt'))).toBe(false);
  });

  describe('a chunk whose answer was lost', () => {
    /** Runs every call for real, but the n-th chunk call reports a dropped connection after it ran. */
    function losingRunner(lose: number, runs: { chunks: number }): SshRunner {
      const real = localRunner();
      return async (exe, args, timeout, opts) => {
        const ran = await real(exe, args, timeout, opts);
        // Chunk calls are the ones with a body; the size probe and the finish have none.
        if (opts?.input) {
          runs.chunks++;
          if (runs.chunks === lose) return { status: 255, stdout: '', stderr: 'ssh: connection reset', stdoutBuffer: Buffer.alloc(0) };
        }
        return ran;
      };
    }

    it('carries on when the temp shows the chunk landed, without sending it twice', async () => {
      const content = crypto.randomBytes(UPLOAD_CHUNK_BYTES + 10);
      const runs = { chunks: 0 };
      const result = await remoteUploadFile(target, options(source('f.bin', content)), depsWith(losingRunner(1, runs)));
      expect(result).toEqual({ ok: true });
      expect(runs.chunks).toBe(2);
      expect(fs.readFileSync(path.join(remote, 'f.bin')).equals(content)).toBe(true);
    }, 30_000);

    it('sends it again once when the temp shows it did not land', async () => {
      const content = Buffer.from('payload');
      let first = true;
      const real = localRunner();
      const dropsBeforeRunning: SshRunner = async (exe, args, timeout, opts) => {
        if (opts?.input && first) {
          first = false;
          return { status: 255, stdout: '', stderr: 'ssh: connection reset', stdoutBuffer: Buffer.alloc(0) };
        }
        return real(exe, args, timeout, opts);
      };
      const result = await remoteUploadFile(target, options(source('g.txt', content)), depsWith(dropsBeforeRunning));
      expect(result).toEqual({ ok: true });
      expect(fs.readFileSync(path.join(remote, 'g.txt'), 'utf8')).toBe('payload');
    });

    it('gives up, and cleans up, when the temp is in a state no chunk explains', async () => {
      const real = localRunner();
      const corrupting: SshRunner = async (exe, args, timeout, opts) => {
        const ran = await real(exe, args, timeout, opts);
        if (opts?.input?.length === 7) {
          for (const name of leftovers(remote)) fs.appendFileSync(path.join(remote, name), 'junk');
          return { status: 255, stdout: '', stderr: 'x', stdoutBuffer: Buffer.alloc(0) };
        }
        return ran;
      };
      const result = await remoteUploadFile(target, options(source('h.txt', 'payload')), depsWith(corrupting));
      expect(result).toMatchObject({ code: 'ssh-unreachable' });
      expect(fs.existsSync(path.join(remote, 'h.txt'))).toBe(false);
      expect(leftovers(remote)).toEqual([]);
    });
  });

  describe('the chunk script itself', () => {
    it('appends only at the offset the temp has reached', async () => {
      const calls: string[][] = [];
      const run = localRunner(calls);
      // Drive it through the public path: a file of two chunks whose SECOND chunk is delivered twice
      // (the first is protected by the exclusive create, which is a different check).
      const content = crypto.randomBytes(UPLOAD_CHUNK_BYTES + 5);
      let seen = 0;
      const repeating: SshRunner = async (exe, args, timeout, opts) => {
        const ran = await run(exe, args, timeout, opts);
        if (opts?.input && seen++ === 1) await run(exe, args, timeout, opts); // a duplicate delivery of chunk two
        return ran;
      };
      const result = await remoteUploadFile(target, options(source('dup.bin', content)), depsWith(repeating));
      // The duplicate was refused by the offset check, so the file is exactly the source.
      expect(result).toEqual({ ok: true });
      expect(fs.readFileSync(path.join(remote, 'dup.bin')).equals(content)).toBe(true);
    }, 30_000);
  });
});

describe.skipIf(!hasPosixTools(['gnu-find', 'stat-c', 'wc']))('making folders for a dropped folder', () => {
  let tmp: string;
  let target: SshTarget;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-upload-mkdir-'));
    target = targetAt(tmp);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    return () => {
      vi.restoreAllMocks();
      fs.rmSync(tmp, { recursive: true, force: true });
    };
  });

  it('makes the folder, accepts one that is there already, and refuses a file or a link by that name', async () => {
    const deps = depsWith(localRunner());
    expect(await remoteUploadMkdir(target, '', 'docs', deps)).toEqual({ ok: true });
    expect(fs.statSync(path.join(tmp, 'docs')).isDirectory()).toBe(true);
    expect(await remoteUploadMkdir(target, '', 'docs', deps)).toEqual({ ok: true });
    expect(await remoteUploadMkdir(target, 'docs', 'inner', deps)).toEqual({ ok: true });

    fs.writeFileSync(path.join(tmp, 'file'), 'x');
    expect(await remoteUploadMkdir(target, '', 'file', deps)).toMatchObject({ code: 'conflict' });
    fs.symlinkSync(os.tmpdir(), path.join(tmp, 'link'));
    expect(await remoteUploadMkdir(target, '', 'link', deps)).toMatchObject({ code: 'outside_root' });
  });

  it('refuses names that are not one segment and parents outside the checkout', async () => {
    const deps = depsWith(localRunner());
    for (const bad of ['', '.', '..', 'a/b', 7]) {
      expect(await remoteUploadMkdir(target, '', bad, deps)).toMatchObject({ code: 'invalid_path' });
    }
    expect(await remoteUploadMkdir(target, '../x', 'y', deps)).toMatchObject({ code: 'outside_root' });
    expect(await remoteUploadMkdir(target, 'missing', 'y', deps)).toMatchObject({ code: 'not_found' });
  });
});
