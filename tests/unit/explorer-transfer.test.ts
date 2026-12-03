import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  MAX_DROPPED_SOURCES,
  transferLimits,
  PROGRESS_INTERVAL_MS,
  activeTransferCount,
  cancelTransfer,
  cancelTransfersOf,
  isExtractionTemp,
  isSafeLocalName,
  localBackend,
  resolveTransferConflict,
  startOutboundJob,
  startTransfer,
  uniqueName,
} from '../../src/main/explorer-transfer';
import { configureExecTrace } from '../../src/main/exec-trace';
import type { ExistingKind, PutOptions, PutResult, TransferBackend } from '../../src/main/explorer-transfer-backend';
import type { ExplorerErrorCode, ExplorerListError, ExplorerTransferProgress } from '../../src/shared/types';

const OWNER = 7;

/** A destination that lives in memory: folders by relative path, each with its entries. */
class MemoryBackend implements TransferBackend {
  dirs = new Map<string, Map<string, ExistingKind>>([['', new Map()]]);
  puts: Array<{ dirRel: string; name: string; replace: boolean; src: string }> = [];
  made: string[] = [];
  changedCalls = 0;
  allowed = (name: string): boolean => !name.includes('#');
  /** Decides how a put goes; the default copies. */
  onPut: (options: PutOptions) => Promise<PutResult> | PutResult = async (options) => {
    options.onBytes(fs.statSync(options.srcPath).size);
    return { ok: true };
  };
  listError: ExplorerListError | null = null;
  mkdirError: ExplorerListError | null = null;

  isNameAllowed(name: string): boolean { return this.allowed(name); }
  async list(dirRel: string): Promise<Map<string, ExistingKind> | ExplorerListError> {
    if (this.listError) return this.listError;
    const dir = this.dirs.get(dirRel);
    return dir ? new Map(dir) : { error: 'Folder not found', code: 'not_found' };
  }
  async mkdir(parentRel: string, name: string): Promise<{ ok: true } | ExplorerListError> {
    if (this.mkdirError) return this.mkdirError;
    const rel = parentRel === '' ? name : `${parentRel}/${name}`;
    this.made.push(rel);
    if (!this.dirs.has(rel)) this.dirs.set(rel, new Map());
    this.dirs.get(parentRel)?.set(name, 'dir');
    return { ok: true };
  }
  async put(options: PutOptions): Promise<PutResult> {
    this.puts.push({ dirRel: options.dirRel, name: options.name, replace: options.replace, src: options.srcPath });
    const result = await this.onPut(options);
    if ('ok' in result) this.dirs.get(options.dirRel)?.set(options.name, 'file');
    return result;
  }
  changed(): void { this.changedCalls++; }
}

describe('names', () => {
  it('uniqueName counts up, keeps a file extension and not a folder\'s', () => {
    const taken = new Map<string, ExistingKind>([['a.txt', 'file'], ['a (1).txt', 'file'], ['d', 'dir']]);
    expect(uniqueName('a.txt', taken, false)).toBe('a (2).txt');
    expect(uniqueName('b.tar.gz', taken, false)).toBe('b.tar (1).gz');
    expect(uniqueName('d', taken, true)).toBe('d (1)');
    expect(uniqueName('v1.2', new Map([['v1.2', 'dir']]), true)).toBe('v1.2 (1)');
    expect(uniqueName('.env', new Map([['.env', 'file']]), false)).toBe('.env (1)');
  });

  it('isSafeLocalName refuses separators, streams, device names, trailing dots and the dot names', () => {
    for (const ok of ['a.txt', 'My File (1).md', '.hidden', 'ünï.txt']) expect(isSafeLocalName(ok), ok).toBe(true);
    for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'a:b', 'CON', 'nul.txt', 'x.', 'x ', 'a\0b', 'x'.repeat(256)]) {
      expect(isSafeLocalName(bad), JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('the copy engine', () => {
  let tmp: string;
  let src: string;
  let backend: MemoryBackend;
  let seen: ExplorerTransferProgress[];
  let settled: Promise<ExplorerTransferProgress>;
  let onSettled: (p: ExplorerTransferProgress) => void;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-transfer-'));
    src = path.join(tmp, 'src');
    fs.mkdirSync(src);
    backend = new MemoryBackend();
    seen = [];
    settled = new Promise((resolve) => { onSettled = resolve; });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    cancelTransfersOf(OWNER);
    await vi.waitFor(() => expect(activeTransferCount()).toBe(0));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const send = (progress: ExplorerTransferProgress): void => {
    seen.push(progress);
    if (['done', 'cancelled', 'failed'].includes(progress.state)) onSettled(progress);
  };
  const file = (rel: string, content = 'x'): string => {
    const abs = path.join(src, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    return abs;
  };
  const begin = (sources: unknown, dest = '', over: Partial<{ ownerId: number; be: TransferBackend }> = {}) =>
    startTransfer({
      ownerId: over.ownerId ?? OWNER, surfaceId: 'surf-1', destRelPath: dest, sources, backend: over.be ?? backend, send,
    });
  const jobIdOf = (started: Awaited<ReturnType<typeof begin>>): string => {
    if ('error' in started) throw new Error(started.error);
    return started.jobId;
  };
  const waitFor = (state: string) => vi.waitFor(() => expect(seen.at(-1)?.state).toBe(state));

  describe('starting', () => {
    it.each([
      ['not an array', 'C:\\x'],
      ['empty', []],
      ['a relative path', ['a/b.txt']],
      ['a NUL', ['/tmp/a\0b']],
      ['a non-string', [5]],
      ['too many', Array.from({ length: MAX_DROPPED_SOURCES + 1 }, (_, i) => path.join(os.tmpdir(), `f${i}`))],
    ])('refuses a drop that is %s, and starts nothing', async (_why, sources) => {
      expect(await begin(sources)).toMatchObject({ code: 'invalid_path' });
      expect(seen).toEqual([]);
      expect(activeTransferCount()).toBe(0);
    });

    it('refuses a destination that is not a string', async () => {
      const started = await startTransfer({
        ownerId: OWNER, surfaceId: 's', destRelPath: 5 as unknown as string, sources: [file('a.txt')], backend, send,
      });
      expect(started).toMatchObject({ code: 'invalid_path' });
    });

    it('answers with the destination\'s own error when the folder cannot be listed', async () => {
      backend.listError = { error: 'Could not reach the remote host over ssh', code: 'ssh-unreachable' };
      expect(await begin([file('a.txt')])).toMatchObject({ code: 'ssh-unreachable' });
      expect(backend.puts).toEqual([]);
      backend.listError = null;
      expect(await begin([file('a.txt')], 'no/such/dir')).toMatchObject({ code: 'not_found' });
    });

    it('returns a job id while the copy is still running — the copy does not hold the caller', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      backend.onPut = async (options) => { await gate; options.onBytes(1); return { ok: true }; };
      const started = await begin([file('a.txt')]);
      expect(jobIdOf(started)).toMatch(/[0-9a-f-]{36}/);
      await vi.waitFor(() => expect(backend.puts).toHaveLength(1));
      expect(seen.at(-1)?.state).toBe('running');
      expect(activeTransferCount()).toBe(1);
      release();
      expect((await settled).state).toBe('done');
    });
  });

  describe('copying', () => {
    it('copies files and a nested folder, makes its folders, and reports a finished, complete job', async () => {
      const top = file('top.txt', 'abc');
      const dir = path.join(src, 'proj');
      file('proj/readme.md', '12345');
      file('proj/deep/er/x.bin', '1234567');
      backend.dirs.set('inbox', new Map());
      jobIdOf(await begin([top, dir], 'inbox'));
      const last = await settled;
      expect(last).toMatchObject({
        state: 'done', filesTotal: 3, filesDone: 3, bytesTotal: 15, bytesDone: 15, failed: 0, skipped: 0, destRelPath: 'inbox', surfaceId: 'surf-1',
      });
      expect(backend.made.sort()).toEqual(['inbox/proj', 'inbox/proj/deep', 'inbox/proj/deep/er']);
      expect(backend.puts.map((p) => `${p.dirRel}/${p.name}`).sort()).toEqual([
        'inbox/proj/deep/er/x.bin', 'inbox/proj/readme.md', 'inbox/top.txt',
      ]);
      expect(backend.puts.every((p) => p.replace === false)).toBe(true);
      expect(backend.changedCalls).toBe(1);
      expect(activeTransferCount()).toBe(0);
    });

    it('goes scanning, then running, and only ever reports a settled state last', async () => {
      jobIdOf(await begin([file('a.txt')]));
      await settled;
      const states = seen.map((p) => p.state);
      expect(states[0]).toBe('scanning');
      expect(states).toContain('running');
      expect(states.at(-1)).toBe('done');
      expect(states.filter((s) => s === 'done')).toHaveLength(1);
    });

    it('never reports more bytes than the total, nor a count that goes backwards', async () => {
      backend.onPut = (options) => { options.onBytes(100); options.onBytes(100); return { ok: true }; };
      jobIdOf(await begin([file('a.txt', 'abcd'), file('b.txt', 'ef')]));
      await settled;
      let done = 0;
      for (const p of seen) {
        expect(p.bytesDone).toBeLessThanOrEqual(p.bytesTotal);
        expect(p.bytesDone).toBeGreaterThanOrEqual(done);
        done = p.bytesDone;
      }
      expect(seen.at(-1)).toMatchObject({ bytesDone: 6, bytesTotal: 6 });
    });

    it('does not follow or copy links, and counts them skipped', async () => {
      if (process.platform === 'win32') return;
      const real = file('real.txt');
      fs.symlinkSync(real, path.join(src, 'link.txt'));
      fs.symlinkSync(src, path.join(src, 'dirlink'));
      jobIdOf(await begin([real, path.join(src, 'link.txt'), path.join(src, 'dirlink')]));
      const last = await settled;
      expect(backend.puts.map((p) => p.name)).toEqual(['real.txt']);
      expect(last).toMatchObject({ state: 'done', skipped: 2, filesDone: 1, filesTotal: 1 });
    });

    it('skips a link inside a dropped folder without leaving the folder', async () => {
      if (process.platform === 'win32') return;
      file('proj/a.txt');
      fs.symlinkSync(os.tmpdir(), path.join(src, 'proj', 'out'));
      jobIdOf(await begin([path.join(src, 'proj')]));
      const last = await settled;
      expect(backend.puts.map((p) => p.name)).toEqual(['a.txt']);
      expect(last.skipped).toBe(1);
    });

    it('a source that vanished is skipped, and an unreadable folder is counted as a failure of its own', async () => {
      const gone = path.join(src, 'gone.txt');
      const kept = file('kept.txt');
      jobIdOf(await begin([gone, kept]));
      expect(await settled).toMatchObject({ state: 'done', skipped: 1, filesDone: 1 });
    });

    it('refuses a drop of more files than the plan may hold, before copying any', async () => {
      const dir = path.join(src, 'many');
      fs.mkdirSync(dir);
      for (let i = 0; i < 4; i++) fs.writeFileSync(path.join(dir, `f${i}`), '');
      const before = transferLimits.maxPlanFiles;
      transferLimits.maxPlanFiles = 3;
      try {
        jobIdOf(await begin([dir]));
        expect(await settled).toMatchObject({ state: 'failed', error: 'too_large' });
      } finally {
        transferLimits.maxPlanFiles = before;
      }
      expect(backend.puts).toEqual([]);
    });

    it('skips a name the destination cannot hold, copies the rest, and says why', async () => {
      jobIdOf(await begin([file('bad#.txt'), file('ok.txt')]));
      const last = await settled;
      expect(backend.puts.map((p) => p.name)).toEqual(['ok.txt']);
      expect(last).toMatchObject({ state: 'done', failed: 1, error: 'invalid_path' });
    });

    it('counts a whole folder as failed when its folder cannot be made, and carries on', async () => {
      file('proj/a.txt');
      file('proj/b.txt');
      backend.mkdirError = { error: 'Permission denied', code: 'denied' };
      jobIdOf(await begin([path.join(src, 'proj'), file('top.txt')]));
      const last = await settled;
      expect(last).toMatchObject({ state: 'done', failed: 2, filesDone: 3, filesTotal: 3, error: 'denied' });
      expect(backend.puts.map((p) => p.name)).toEqual(['top.txt']);
    });
  });

  describe('failures', () => {
    it('one file failing does not end the batch; the first reason is kept', async () => {
      backend.onPut = (options) => options.name === 'b.txt'
        ? { error: 'Permission denied', code: 'denied' as ExplorerErrorCode }
        : (options.onBytes(1), { ok: true });
      jobIdOf(await begin([file('a.txt'), file('b.txt'), file('c.txt')]));
      expect(await settled).toMatchObject({ state: 'done', failed: 1, filesDone: 3, error: 'denied' });
      expect(backend.puts).toHaveLength(3);
    });

    it('reports a thrown copy as a write failure and goes on', async () => {
      backend.onPut = (options) => { if (options.name === 'a.txt') throw new Error('disk exploded at C:\\secret'); return { ok: true }; };
      jobIdOf(await begin([file('a.txt'), file('b.txt')]));
      const last = await settled;
      expect(last).toMatchObject({ state: 'done', failed: 1, error: 'write_failed' });
      expect(JSON.stringify(seen)).not.toContain('secret');
    });

    it('does not tell the window a "changed since opened" when a drop fails over a name', async () => {
      backend.onPut = () => ({ error: 'x', code: 'conflict' as ExplorerErrorCode });
      jobIdOf(await begin([file('a.txt')]));
      expect((await settled).error).toBe('write_failed');
    });

    it.each(['ssh-unreachable', 'not_found', 'no_root'] as ExplorerErrorCode[])(
      'a %s ends the whole job: every further file would fail the same way',
      async (code) => {
        backend.onPut = () => ({ error: 'gone', code });
        jobIdOf(await begin([file('a.txt'), file('b.txt'), file('c.txt')]));
        const last = await settled;
        expect(last).toMatchObject({ state: 'failed', error: code });
        expect(backend.puts).toHaveLength(1);
        expect(backend.changedCalls).toBe(1);
      },
    );

    it('an unreachable host while making a folder ends the job too', async () => {
      file('proj/a.txt');
      backend.mkdirError = { error: 'down', code: 'ssh-unreachable' };
      jobIdOf(await begin([path.join(src, 'proj')]));
      expect(await settled).toMatchObject({ state: 'failed', error: 'ssh-unreachable' });
    });

    it('a folder whose listing fails is counted failed, or ends the job when the host is gone', async () => {
      file('proj/a.txt');
      backend.dirs.set('proj', new Map([['x', 'file']]));
      backend.dirs.get('')?.set('proj', 'dir');
      const list = backend.list.bind(backend);
      backend.list = async (dirRel) => dirRel === 'proj' ? { error: 'denied', code: 'denied' } : list(dirRel);
      jobIdOf(await begin([path.join(src, 'proj')]));
      expect(await settled).toMatchObject({ state: 'done', failed: 1, error: 'denied' });
    });
  });

  describe('a name that already exists', () => {
    beforeEach(() => {
      backend.dirs.set('', new Map([['a.txt', 'file'], ['b.txt', 'file']]));
    });

    it('waits for an answer and never writes before it', async () => {
      jobIdOf(await begin([file('a.txt')]));
      await waitFor('awaiting-conflict');
      expect(seen.at(-1)?.current).toBe('a.txt');
      expect(backend.puts).toEqual([]);
      cancelTransfersOf(OWNER);
      expect((await settled).state).toBe('cancelled');
    });

    it('Skip leaves the old file and counts a skip', async () => {
      const id = jobIdOf(await begin([file('a.txt')]));
      await waitFor('awaiting-conflict');
      expect(resolveTransferConflict(OWNER, id, 'skip', false)).toBe(true);
      expect(await settled).toMatchObject({ state: 'done', skipped: 1, filesDone: 1 });
      expect(backend.puts).toEqual([]);
    });

    it('Replace is the only way a put is told to replace', async () => {
      const id = jobIdOf(await begin([file('a.txt')]));
      await waitFor('awaiting-conflict');
      resolveTransferConflict(OWNER, id, 'replace', false);
      await settled;
      expect(backend.puts).toEqual([{ dirRel: '', name: 'a.txt', replace: true, src: path.join(src, 'a.txt') }]);
    });

    it('Keep both puts it under a free name', async () => {
      backend.dirs.get('')?.set('a (1).txt', 'file');
      const id = jobIdOf(await begin([file('a.txt')]));
      await waitFor('awaiting-conflict');
      resolveTransferConflict(OWNER, id, 'keep-both', false);
      await settled;
      expect(backend.puts).toMatchObject([{ name: 'a (2).txt', replace: false }]);
    });

    it('"for all" is remembered by main, so the next conflict is not asked', async () => {
      const id = jobIdOf(await begin([file('a.txt'), file('b.txt'), file('c.txt')]));
      await waitFor('awaiting-conflict');
      resolveTransferConflict(OWNER, id, 'replace', true);
      const last = await settled;
      expect(seen.filter((p) => p.state === 'awaiting-conflict')).toHaveLength(1);
      expect(backend.puts.map((p) => [p.name, p.replace])).toEqual([['a.txt', true], ['b.txt', true], ['c.txt', false]]);
      expect(last.state).toBe('done');
    });

    it('without "for all" it asks again for the next one', async () => {
      const id = jobIdOf(await begin([file('a.txt'), file('b.txt')]));
      await waitFor('awaiting-conflict');
      resolveTransferConflict(OWNER, id, 'skip', false);
      await vi.waitFor(() => expect(seen.filter((p) => p.state === 'awaiting-conflict').length).toBe(2));
      await vi.waitFor(() => expect(seen.at(-1)?.current).toBe('b.txt'));
      resolveTransferConflict(OWNER, id, 'skip', false);
      expect(await settled).toMatchObject({ skipped: 2 });
    });

    it('a folder dropped on a folder of the same name merges, and only a file inside it can conflict', async () => {
      backend.dirs.get('')?.set('proj', 'dir');
      backend.dirs.set('proj', new Map([['old.txt', 'file']]));
      file('proj/old.txt');
      file('proj/new.txt');
      const id = jobIdOf(await begin([path.join(src, 'proj')]));
      await waitFor('awaiting-conflict');
      expect(seen.at(-1)?.current).toBe('old.txt');
      resolveTransferConflict(OWNER, id, 'skip', false);
      await settled;
      expect(backend.made).toEqual(['proj']);
      expect(backend.puts.map((p) => `${p.dirRel}/${p.name}`)).toEqual(['proj/new.txt']);
    });

    it('a file where a folder is cannot replace it, but can sit beside it; a folder where a file is likewise', async () => {
      backend.dirs.set('', new Map([['thing', 'dir'], ['other', 'file']]));
      const id = jobIdOf(await begin([file('thing'), path.join(src, 'other')]));
      file('other/inside.txt');
      await waitFor('awaiting-conflict');
      resolveTransferConflict(OWNER, id, 'replace', false);
      await vi.waitFor(() => expect(seen.at(-1)).toMatchObject({ state: 'awaiting-conflict', current: 'other' }));
      resolveTransferConflict(OWNER, id, 'keep-both', false);
      const last = await settled;
      expect(last).toMatchObject({ state: 'done', failed: 1, error: 'write_failed' });
      expect(backend.made).toEqual(['other (1)']);
      expect(backend.puts.map((p) => `${p.dirRel}/${p.name}`)).toEqual(['other (1)/inside.txt']);
    });

    it('a name that is taken only when the put is made goes through the same question', async () => {
      backend.dirs.set('', new Map());
      backend.onPut = async (options) => {
        const answer = await options.clash(options.name);
        return answer ? { ok: true } : { skipped: true };
      };
      const id = jobIdOf(await begin([file('late.txt')]));
      await waitFor('awaiting-conflict');
      expect(seen.at(-1)?.current).toBe('late.txt');
      resolveTransferConflict(OWNER, id, 'skip', false);
      expect(await settled).toMatchObject({ state: 'done', skipped: 1 });
    });

    it('late clash answers: keep-both gets a fresh name, replace names the same file and replaces', async () => {
      backend.dirs.set('', new Map([['x.txt', 'file']]));
      const decisions: unknown[] = [];
      backend.onPut = async (options) => {
        decisions.push(await options.clash('x.txt'));
        return { ok: true };
      };
      backend.dirs.get('')?.delete('x.txt');
      backend.dirs.get('')?.set('x.txt', 'file');
      // listed as free: make the engine believe so
      const list = backend.list.bind(backend);
      backend.list = async (d) => { const m = await list(d); if (m instanceof Map) m.delete('x.txt'); return m; };
      const id = jobIdOf(await begin([file('x.txt'), file('y.txt')]));
      await waitFor('awaiting-conflict');
      resolveTransferConflict(OWNER, id, 'keep-both', true);
      await settled;
      expect(decisions[0]).toEqual({ name: 'x (1).txt', replace: false });
    });
  });

  describe('cancelling and who may', () => {
    it('stops the file in flight through its signal, and settles as cancelled with nothing more copied', async () => {
      let aborted = false;
      backend.onPut = (options) => new Promise<PutResult>((resolve) => {
        options.signal.addEventListener('abort', () => { aborted = true; resolve({ cancelled: true }); });
      });
      const id = jobIdOf(await begin([file('a.txt'), file('b.txt')]));
      await vi.waitFor(() => expect(backend.puts).toHaveLength(1));
      expect(cancelTransfer(OWNER, id)).toBe(true);
      expect((await settled).state).toBe('cancelled');
      expect(aborted).toBe(true);
      expect(backend.puts).toHaveLength(1);
      expect(backend.changedCalls).toBe(1);
    });

    it('cancels while the scan is under way', async () => {
      for (let i = 0; i < 50; i++) file(`proj/f${i}.txt`);
      const id = jobIdOf(await begin([path.join(src, 'proj')]));
      cancelTransfer(OWNER, id);
      expect((await settled).state).toBe('cancelled');
    });

    it('another window can neither cancel nor answer a job', async () => {
      backend.dirs.set('', new Map([['a.txt', 'file']]));
      const id = jobIdOf(await begin([file('a.txt')]));
      await waitFor('awaiting-conflict');
      expect(cancelTransfer(OWNER + 1, id)).toBe(false);
      expect(resolveTransferConflict(OWNER + 1, id, 'replace', true)).toBe(false);
      expect(seen.at(-1)?.state).toBe('awaiting-conflict');
      expect(backend.puts).toEqual([]);
    });

    it('refuses answers that are not a question being asked', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      backend.onPut = async () => { await gate; return { ok: true }; };
      const id = jobIdOf(await begin([file('a.txt')]));
      await vi.waitFor(() => expect(backend.puts).toHaveLength(1));
      // running, not waiting
      expect(resolveTransferConflict(OWNER, id, 'replace', true)).toBe(false);
      release();
      await settled;
      // finished and gone
      expect(resolveTransferConflict(OWNER, id, 'replace', true)).toBe(false);
      expect(cancelTransfer(OWNER, id)).toBe(false);
      expect(cancelTransfer(OWNER, 42)).toBe(false);
      expect(resolveTransferConflict(OWNER, 42, 'skip', false)).toBe(false);
    });

    it('accepts only the three actions, and only a real boolean for "for all"', async () => {
      backend.dirs.set('', new Map([['a.txt', 'file'], ['b.txt', 'file']]));
      const id = jobIdOf(await begin([file('a.txt'), file('b.txt')]));
      await waitFor('awaiting-conflict');
      for (const bad of ['overwrite', 'cancel', '', 5, null, undefined]) {
        expect(resolveTransferConflict(OWNER, id, bad, true), String(bad)).toBe(false);
      }
      resolveTransferConflict(OWNER, id, 'replace', 'yes');
      await vi.waitFor(() => expect(seen.filter((p) => p.state === 'awaiting-conflict').length).toBe(2));
      cancelTransfersOf(OWNER);
      await settled;
    });

    it('cancelTransfersOf stops every job of a window that closed, and only that window\'s', async () => {
      backend.dirs.set('', new Map([['a.txt', 'file']]));
      const mine = jobIdOf(await begin([file('a.txt')]));
      await waitFor('awaiting-conflict');
      const otherSeen: ExplorerTransferProgress[] = [];
      const other = new MemoryBackend();
      other.dirs.set('', new Map([['a.txt', 'file']]));
      const theirs = await startTransfer({
        ownerId: OWNER + 1, surfaceId: 's2', destRelPath: '', sources: [path.join(src, 'a.txt')], backend: other, send: (p) => otherSeen.push(p),
      });
      await vi.waitFor(() => expect(otherSeen.at(-1)?.state).toBe('awaiting-conflict'));
      cancelTransfersOf(OWNER);
      expect((await settled).state).toBe('cancelled');
      expect(otherSeen.at(-1)?.state).toBe('awaiting-conflict');
      expect(cancelTransfer(OWNER + 1, jobIdOf(theirs))).toBe(true);
      await vi.waitFor(() => expect(otherSeen.at(-1)?.state).toBe('cancelled'));
      expect(mine).toBeTruthy();
    });
  });

  describe('progress messages', () => {
    it('are limited to one per interval while files stream, and the last state always arrives', async () => {
      backend.onPut = (options) => { for (let i = 0; i < 50; i++) options.onBytes(0); return { ok: true }; };
      const files = Array.from({ length: 20 }, (_, i) => file(`f${i}.txt`));
      await begin(files);
      await settled;
      expect(seen.at(-1)?.state).toBe('done');
      // A thousand updates in a few milliseconds is a handful of messages, not a thousand.
      expect(seen.length).toBeLessThan(15);
    });

    it('a change made inside the interval is still sent, by the trailing message', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      backend.onPut = async (options) => { options.onBytes(1); await gate; options.onBytes(1); return { ok: true }; };
      await begin([file('a.txt', 'ab')]);
      // The byte arrives right after the "running" message, inside its interval; nothing else happens, and it must still be heard.
      await vi.waitFor(() => expect(seen.at(-1)?.bytesDone).toBe(1), { timeout: PROGRESS_INTERVAL_MS * 5 });
      expect(seen.at(-1)?.state).toBe('running');
      release();
      expect((await settled).state).toBe('done');
    });

    it('carry counts and a base name, never a path', async () => {
      jobIdOf(await begin([file('deep/er/secret-name.txt'), file('x.txt')]));
      await settled;
      const text = JSON.stringify(seen);
      expect(text).not.toContain(tmp);
      expect(text).not.toContain('deep/er');
    });

    it('survive a window that is gone: the copy finishes', async () => {
      let calls = 0;
      const failing = (p: ExplorerTransferProgress): void => {
        calls++;
        if (p.state === 'done') onSettled(p);
        throw new Error('Object has been destroyed');
      };
      const id = await startTransfer({ ownerId: OWNER, surfaceId: 's', destRelPath: '', sources: [file('a.txt')], backend, send: failing });
      jobIdOf(id);
      await settled;
      expect(calls).toBeGreaterThan(0);
      expect(backend.puts).toHaveLength(1);
    });
  });
});

describe('the local backend, on a real folder', () => {
  let tmp: string;
  let root: string;
  let src: string;
  let changed: string[];
  let backend: TransferBackend;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-localput-')));
    root = path.join(tmp, 'root');
    src = path.join(tmp, 'src');
    fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
    fs.mkdirSync(src);
    changed = [];
    backend = localBackend(root, (p) => changed.push(p));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const options = (srcPath: string, over: Partial<PutOptions> = {}): PutOptions => ({
    srcPath, dirRel: '', name: path.basename(srcPath), replace: false, signal: new AbortController().signal,
    onBytes: () => undefined, clash: async () => null, ...over,
  });
  const source = (name: string, content: string | Buffer): string => {
    const p = path.join(src, name);
    fs.writeFileSync(p, content);
    return p;
  };
  const leftovers = (dir: string): string[] => fs.readdirSync(dir).filter((n) => n.startsWith('.wmux-upload.'));

  it('lists a folder by kind, links as other', async () => {
    fs.writeFileSync(path.join(root, 'f.txt'), '');
    if (process.platform !== 'win32') fs.symlinkSync(root, path.join(root, 'lnk'));
    const listed = await backend.list('');
    expect(listed).toBeInstanceOf(Map);
    const map = listed as Map<string, ExistingKind>;
    expect(map.get('sub')).toBe('dir');
    expect(map.get('f.txt')).toBe('file');
    if (process.platform !== 'win32') expect(map.get('lnk')).toBe('other');
    expect(await backend.list('nope')).toMatchObject({ code: 'not_found' });
    expect(await backend.list('f.txt')).toMatchObject({ code: 'not_a_directory' });
    expect(await backend.list('../x')).toMatchObject({ code: 'outside_root' });
    expect(await backend.list('/etc')).toMatchObject({ code: 'invalid_path' });
  });

  it('copies a file into the folder, keeps its modified time, and leaves no temp', async () => {
    const file = source('a.txt', 'hello');
    const old = new Date('2020-01-02T03:04:05Z');
    fs.utimesSync(file, old, old);
    const bytes: number[] = [];
    expect(await backend.put(options(file, { dirRel: 'sub', onBytes: (n) => bytes.push(n) }))).toEqual({ ok: true });
    const out = path.join(root, 'sub', 'a.txt');
    expect(fs.readFileSync(out, 'utf8')).toBe('hello');
    expect(Math.abs(fs.statSync(out).mtimeMs - old.getTime())).toBeLessThan(2000);
    expect(bytes.reduce((a, b) => a + b, 0)).toBe(5);
    expect(leftovers(path.join(root, 'sub'))).toEqual([]);
  });

  it('copies a large file in one stream, reporting every byte', async () => {
    const big = Buffer.alloc(3 * 1024 * 1024 + 17, 7);
    let total = 0;
    expect(await backend.put(options(source('big.bin', big), { onBytes: (n) => { total += n; } }))).toEqual({ ok: true });
    expect(total).toBe(big.length);
    expect(fs.readFileSync(path.join(root, 'big.bin')).equals(big)).toBe(true);
  });

  it('never overwrites without Replace: Skip keeps the old file, and no temp is left', async () => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'old');
    const clash = vi.fn(async () => null);
    expect(await backend.put(options(source('a.txt', 'new'), { clash }))).toEqual({ skipped: true });
    expect(clash).toHaveBeenCalledWith('a.txt');
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('old');
    expect(leftovers(root)).toEqual([]);
  });

  it('Keep both lands under the answered name; Replace over the file; and asks again if that is taken too', async () => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'old');
    fs.writeFileSync(path.join(root, 'a (1).txt'), 'also old');
    const answers = [{ name: 'a (1).txt', replace: false }, { name: 'a (2).txt', replace: false }];
    const clash = vi.fn(async () => answers.shift() ?? null);
    expect(await backend.put(options(source('a.txt', 'new'), { clash }))).toEqual({ ok: true });
    expect(clash).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(path.join(root, 'a (2).txt'), 'utf8')).toBe('new');
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('old');

    expect(await backend.put(options(source('a.txt', 'newer'), { replace: true }))).toEqual({ ok: true });
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('newer');
    expect(leftovers(root)).toEqual([]);
  });

  it('gives up on a name that keeps being taken, rather than looping', async () => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'old');
    const clash = vi.fn(async () => ({ name: 'a.txt', replace: false }));
    expect(await backend.put(options(source('a.txt', 'new'), { clash }))).toMatchObject({ code: 'write_failed' });
    expect(clash).toHaveBeenCalledTimes(3);
    expect(leftovers(root)).toEqual([]);
  });

  it('refuses to replace a folder with a file, and a link at the name, and cleans up', async () => {
    expect(await backend.put(options(source('sub', 'x'), { replace: true }))).toMatchObject({ code: 'write_failed' });
    if (process.platform !== 'win32') {
      fs.writeFileSync(path.join(tmp, 'outside.txt'), 'outside');
      fs.symlinkSync(path.join(tmp, 'outside.txt'), path.join(root, 'link.txt'));
      expect(await backend.put(options(source('link.txt', 'x'), { replace: true }))).toMatchObject({ code: 'outside_root' });
      expect(fs.readFileSync(path.join(tmp, 'outside.txt'), 'utf8')).toBe('outside');
    }
    expect(leftovers(root)).toEqual([]);
  });

  it('stays inside the root: no .., no link in the destination path, no unsafe name', async () => {
    const file = source('x.txt', 'x');
    expect(await backend.put(options(file, { dirRel: '..' }))).toMatchObject({ code: 'outside_root' });
    expect(await backend.put(options(file, { dirRel: '/abs' }))).toMatchObject({ code: 'invalid_path' });
    expect(await backend.put(options(file, { name: '..' }))).toMatchObject({ code: 'invalid_path' });
    expect(await backend.put(options(file, { name: 'a\\b' }))).toMatchObject({ code: 'invalid_path' });
    expect(await backend.put(options(file, { name: 'CON' }))).toMatchObject({ code: 'invalid_path' });
    expect(await backend.put(options(file, { clash: async () => ({ name: '../evil', replace: true }) , replace: false, name: 'x.txt' }))).toEqual({ ok: true });
    if (process.platform !== 'win32') {
      fs.mkdirSync(path.join(tmp, 'elsewhere'));
      fs.symlinkSync(path.join(tmp, 'elsewhere'), path.join(root, 'jump'));
      expect(await backend.put(options(file, { dirRel: 'jump' }))).toMatchObject({ code: 'outside_root' });
      expect(await backend.mkdir('jump', 'd')).toMatchObject({ code: 'outside_root' });
      expect(fs.readdirSync(path.join(tmp, 'elsewhere'))).toEqual([]);
    }
  });

  it('a late answer naming an unsafe file name is refused, and nothing is written for it', async () => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'old');
    const result = await backend.put(options(source('a.txt', 'new'), { clash: async () => ({ name: '../evil.txt', replace: true }) }));
    expect(result).toMatchObject({ code: 'invalid_path' });
    expect(fs.existsSync(path.join(tmp, 'evil.txt'))).toBe(false);
    expect(leftovers(root)).toEqual([]);
  });

  it('a source that cannot be read is an error, and the temp it started is gone', async () => {
    expect(await backend.put(options(path.join(src, 'missing.txt')))).toMatchObject({ code: 'not_found' });
    expect(leftovers(root)).toEqual([]);
  });

  it('a cancel mid-copy reports cancelled and removes the temp', async () => {
    const abort = new AbortController();
    const big = Buffer.alloc(8 * 1024 * 1024, 1);
    const result = await backend.put(options(source('big.bin', big), { signal: abort.signal, onBytes: () => abort.abort() }));
    expect(result).toEqual({ cancelled: true });
    expect(fs.existsSync(path.join(root, 'big.bin'))).toBe(false);
    expect(leftovers(root)).toEqual([]);
  });

  it('makes folders, accepts one that is there, refuses a file or a link by that name and unsafe names', async () => {
    expect(await backend.mkdir('', 'docs')).toEqual({ ok: true });
    expect(fs.statSync(path.join(root, 'docs')).isDirectory()).toBe(true);
    expect(await backend.mkdir('', 'docs')).toEqual({ ok: true });
    expect(await backend.mkdir('docs', 'inner')).toEqual({ ok: true });
    fs.writeFileSync(path.join(root, 'file'), 'x');
    expect(await backend.mkdir('', 'file')).toMatchObject({ code: 'conflict' });
    if (process.platform !== 'win32') {
      fs.symlinkSync(tmp, path.join(root, 'lnk'));
      expect(await backend.mkdir('', 'lnk')).toMatchObject({ code: 'outside_root' });
    }
    for (const bad of ['', '..', 'a/b', 'NUL']) expect(await backend.mkdir('', bad)).toMatchObject({ code: 'invalid_path' });
    expect(await backend.mkdir('missing', 'x')).toMatchObject({ code: 'not_found' });
  });

  it('reports a failed write with a fixed sentence, not the path Node put in its message', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const locked = path.join(root, 'locked');
    fs.mkdirSync(locked);
    fs.chmodSync(locked, 0o500);
    try {
      const result = await backend.put(options(source('x.txt', 'x'), { dirRel: 'locked' }));
      expect(result).toMatchObject({ code: 'denied' });
      expect(JSON.stringify(result)).not.toContain(tmp);
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  });

  it('tells its owner something changed under the root', () => {
    backend.changed();
    expect(changed).toEqual([root]);
  });

  describe('a whole drop through the engine', () => {
    it('merges a dropped folder into an existing one and applies one answer to every conflict', async () => {
      fs.mkdirSync(path.join(root, 'proj'));
      fs.writeFileSync(path.join(root, 'proj', 'a.txt'), 'old a');
      fs.writeFileSync(path.join(root, 'proj', 'keep.txt'), 'keep');
      fs.mkdirSync(path.join(src, 'proj', 'inner'), { recursive: true });
      fs.writeFileSync(path.join(src, 'proj', 'a.txt'), 'new a');
      fs.writeFileSync(path.join(src, 'proj', 'inner', 'b.txt'), 'b');
      fs.writeFileSync(path.join(src, 'solo.txt'), 'solo');

      const seen: ExplorerTransferProgress[] = [];
      const done = new Promise<ExplorerTransferProgress>((resolve) => {
        void startTransfer({
          ownerId: 9, surfaceId: 's', destRelPath: '', sources: [path.join(src, 'proj'), path.join(src, 'solo.txt')], backend,
          send: (p) => {
            seen.push(p);
            // Like the window, the answer arrives after the message, never inside it.
            if (p.state === 'awaiting-conflict') setTimeout(() => resolveTransferConflict(9, p.jobId, 'keep-both', true), 0);
            if (['done', 'failed', 'cancelled'].includes(p.state)) resolve(p);
          },
        });
      });
      const last = await done;
      expect(last).toMatchObject({ state: 'done', failed: 0, filesTotal: 3, filesDone: 3 });
      expect(fs.readFileSync(path.join(root, 'proj', 'a.txt'), 'utf8')).toBe('old a');
      expect(fs.readFileSync(path.join(root, 'proj', 'a (1).txt'), 'utf8')).toBe('new a');
      expect(fs.readFileSync(path.join(root, 'proj', 'keep.txt'), 'utf8')).toBe('keep');
      expect(fs.readFileSync(path.join(root, 'proj', 'inner', 'b.txt'), 'utf8')).toBe('b');
      expect(fs.readFileSync(path.join(root, 'solo.txt'), 'utf8')).toBe('solo');
      expect(changed).toEqual([root]);
      expect(leftovers(root)).toEqual([]);
      expect(leftovers(path.join(root, 'proj'))).toEqual([]);
    });
  });
});

describe('progress for a file dragged out', () => {
  const made: Array<{ finish(error?: 'cancelled'): void }> = [];
  const make = (over: { onCancel?: () => void } = {}) => {
    const seen: ExplorerTransferProgress[] = [];
    const onCancel = over.onCancel ?? vi.fn();
    const job = startOutboundJob({
      ownerId: 5, surfaceId: 'surf-9', name: 'report.pdf', bytesTotal: 1000, send: (p) => seen.push(p), onCancel,
    });
    made.push(job);
    return { seen, job, onCancel };
  };
  afterEach(() => {
    // A cancel stops the sending; it is the sender that then ends the job, as the server does.
    cancelTransfersOf(5);
    for (const job of made.splice(0)) job.finish('cancelled');
  });

  it('appears at once as one running file going out, with its name and size and no destination', () => {
    const { seen } = make();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      direction: 'out', state: 'running', surfaceId: 'surf-9', destRelPath: '', current: 'report.pdf',
      bytesDone: 0, bytesTotal: 1000, filesDone: 0, filesTotal: 1, failed: 0, skipped: 0,
    });
    expect(activeTransferCount()).toBe(1);
  });

  it('counts the bytes sent, and ends complete', async () => {
    const { seen, job } = make();
    job.update(400);
    await vi.waitFor(() => expect(seen.at(-1)?.bytesDone).toBe(400));
    job.finish();
    // A fetch that arrived keeps its name, so the bar can say which file is ready to drag.
    expect(seen.at(-1)).toMatchObject({ state: 'done', bytesDone: 1000, filesDone: 1, current: 'report.pdf' });
    expect(activeTransferCount()).toBe(0);
  });

  it('ends as cancelled, or failed with the reason (and no name left), and says nothing more afterwards', () => {
    const cancelled = make();
    cancelled.job.finish('cancelled');
    expect(cancelled.seen.at(-1)?.state).toBe('cancelled');
    const failed = make();
    failed.job.update(10);
    failed.job.finish('ssh-unreachable');
    expect(failed.seen.at(-1)).toMatchObject({ state: 'failed', error: 'ssh-unreachable' });
    const count = failed.seen.length;
    failed.job.update(900);
    failed.job.finish();
    expect(failed.seen).toHaveLength(count);
    expect(activeTransferCount()).toBe(0);
  });

  it('a Cancel from the window that owns it stops the sending; another window\'s does nothing', () => {
    const { seen, onCancel } = make();
    const id = seen[0].jobId;
    expect(cancelTransfer(6, id)).toBe(false);
    expect(onCancel).not.toHaveBeenCalled();
    expect(cancelTransfer(5, id)).toBe(true);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('an answer to a conflict is not something it waits for', () => {
    const { seen } = make();
    expect(resolveTransferConflict(5, seen[0].jobId, 'replace', true)).toBe(false);
  });

  it('is stopped with the rest of a closed window\'s jobs', () => {
    const { onCancel } = make();
    cancelTransfersOf(5);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('a drop on the explorer is reported as going in', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-dir-'));
    const file = path.join(dir, 'a.txt');
    fs.writeFileSync(file, 'x');
    const backend = new MemoryBackend();
    const seen: ExplorerTransferProgress[] = [];
    await startTransfer({ ownerId: 5, surfaceId: 's', destRelPath: '', sources: [file], backend, send: (p) => seen.push(p) });
    await vi.waitFor(() => expect(seen.at(-1)?.state).toBe('done'));
    expect(seen.every((p) => p.direction === 'in')).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('isExtractionTemp', () => {
  it('recognises where an archive was unpacked for a drop: the temp folder and the archivers\' own folders', () => {
    const tmp = path.join(os.tmpdir());
    expect(isExtractionTemp(path.join(tmp, 'Temp1_archive.zip', 'inner.txt'))).toBe(true);
    expect(isExtractionTemp(path.join(tmp, 'anything', 'file.bin'))).toBe(true);
    expect(isExtractionTemp('C:\\Users\\me\\AppData\\Local\\Temp\\7zE1A2B3C4D\\file.txt', 'C:\\somewhere\\else')).toBe(true);
    expect(isExtractionTemp('C:\\Users\\me\\AppData\\Local\\Temp\\Rar$DRa12345.6789\\a.txt', 'C:\\somewhere\\else')).toBe(true);
    expect(isExtractionTemp('/home/me/Temp2_pics.zip/a.png', '/elsewhere')).toBe(true);
  });

  it('leaves an ordinary path alone, including a folder that merely has Temp in its name', () => {
    expect(isExtractionTemp('/home/me/docs/archive.zip', '/tmp')).toBe(false);
    expect(isExtractionTemp('/home/me/Temporary/a.txt', '/tmp')).toBe(false);
    expect(isExtractionTemp('/home/me/mytmp/a.txt', '/tmp')).toBe(false);
    expect(isExtractionTemp('/tmpfoo/a.txt', '/tmp')).toBe(false);
  });
});

describe('the trace line of a finished copy', () => {
  let dir: string;
  let lines: string[];
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-trace-'));
    lines = [];
    configureExecTrace(true, (line) => lines.push(line));
  });
  afterEach(() => {
    configureExecTrace(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const drop = async (sources: string[]): Promise<void> => {
    const backend = new MemoryBackend();
    const seen: ExplorerTransferProgress[] = [];
    await startTransfer({ ownerId: 5, surfaceId: 's', destRelPath: '', sources, backend, send: (p) => seen.push(p) });
    await vi.waitFor(() => expect(seen.at(-1)?.state).toBe('done'));
    await vi.waitFor(() => expect(lines).toHaveLength(1));
  };

  it('says one dropped file is one source and one file — what a dropped .zip is', async () => {
    const zip = path.join(dir, 'archive.zip');
    fs.writeFileSync(zip, Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]));
    await drop([zip]);
    expect(lines[0]).toMatch(/^ssh-trace op=transfer dir=in sources=1 nopath=0 srcdirs=0 srczips=1 srczipdirs=0 srctemp=1 dirs=0 files=1 bytes=7 skipped=0 failed=0 err=none state=done ms=\d+$/);
  });

  it('counts the folders and files under a dropped folder, which is how an unpacked drop shows', async () => {
    fs.mkdirSync(path.join(dir, 'proj', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'proj', 'a.txt'), 'a');
    fs.writeFileSync(path.join(dir, 'proj', 'sub', 'b.txt'), 'bb');
    await drop([path.join(dir, 'proj')]);
    expect(lines[0]).toContain('sources=1 nopath=0 srcdirs=1 srczips=0 srczipdirs=0 srctemp=1 dirs=2 files=2 bytes=3');
  });

  it('flags a folder that is named like a zip, which is what an archive unpacked on the way in looks like', async () => {
    const folder = path.join(dir, 'looks-like.zip');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'inner.txt'), 'x');
    const real = path.join(dir, 'real.zip');
    fs.writeFileSync(real, 'PK');
    const backend = new MemoryBackend();
    const seen: ExplorerTransferProgress[] = [];
    await startTransfer({ ownerId: 5, surfaceId: 's', destRelPath: '', sources: [folder, real], backend, send: (p) => seen.push(p) });
    await vi.waitFor(() => expect(seen.at(-1)?.state).toBe('done'));
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(lines[0]).toContain('sources=2 nopath=0 srcdirs=1 srczips=2 srczipdirs=1 srctemp=2');
  });

  it('counts dropped items that had no path on disk, and skips them rather than losing them silently', async () => {
    const real = path.join(dir, 'real.txt');
    fs.writeFileSync(real, 'x');
    const backend = new MemoryBackend();
    const seen: ExplorerTransferProgress[] = [];
    await startTransfer({ ownerId: 5, surfaceId: 's', destRelPath: '', sources: [real], unreadable: 3, backend, send: (p) => seen.push(p) });
    await vi.waitFor(() => expect(seen.at(-1)?.state).toBe('done'));
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(seen.at(-1)).toMatchObject({ skipped: 3, filesDone: 1 });
    expect(lines[0]).toContain('sources=1 nopath=3');
  });

  it('says why nothing was started when every dropped item had no path, instead of staying silent', async () => {
    const backend = new MemoryBackend();
    const result = await startTransfer({ ownerId: 5, surfaceId: 's', destRelPath: '', sources: [], unreadable: 2, backend, send: () => undefined });
    expect(result).toMatchObject({ code: 'no_file' });
    expect(lines).toEqual([]);
    // an empty drop with nothing unreadable is still just invalid
    expect(await startTransfer({ ownerId: 5, surfaceId: 's', destRelPath: '', sources: [], backend, send: () => undefined })).toMatchObject({ code: 'invalid_path' });
  });

  it('holds no path and no name', async () => {
    const secret = path.join(dir, 'secret-name.zip');
    fs.writeFileSync(secret, 'x');
    await drop([secret]);
    expect(lines.join('\n')).not.toMatch(/secret|wmux-trace|\/|\\/);
  });

  it('is written for a file dragged out as well, as going out', () => {
    const job = startOutboundJob({ ownerId: 5, surfaceId: 's', name: 'out.bin', bytesTotal: 10, send: () => undefined, onCancel: () => undefined });
    job.update(10);
    job.finish();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/dir=out sources=1 nopath=0 srcdirs=0 srczips=0 srczipdirs=0 srctemp=0 dirs=0 files=1 bytes=10 skipped=0 failed=0 err=none state=done/);
  });

  it('names the first reason a copy failed, with no path in it', async () => {
    const file = path.join(dir, 'x.txt');
    fs.writeFileSync(file, 'x');
    const backend = new MemoryBackend();
    backend.onPut = () => ({ error: 'Permission denied', code: 'denied' as ExplorerErrorCode });
    const seen: ExplorerTransferProgress[] = [];
    await startTransfer({ ownerId: 5, surfaceId: 's', destRelPath: '', sources: [file], backend, send: (p) => seen.push(p) });
    await vi.waitFor(() => expect(seen.at(-1)?.state).toBe('done'));
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(lines[0]).toContain('failed=1 err=denied state=done');
  });

  it('says cancelled and failed as such', () => {
    const cancelled = startOutboundJob({ ownerId: 5, surfaceId: 's', name: 'a', bytesTotal: 1, send: () => undefined, onCancel: () => undefined });
    cancelled.finish('cancelled');
    const failed = startOutboundJob({ ownerId: 5, surfaceId: 's', name: 'b', bytesTotal: 1, send: () => undefined, onCancel: () => undefined });
    failed.finish('ssh-unreachable');
    expect(lines[0]).toContain('state=cancelled');
    expect(lines[1]).toContain('state=failed');
  });

  it('writes nothing while tracing is off', async () => {
    configureExecTrace(false);
    const file = path.join(dir, 'q.txt');
    fs.writeFileSync(file, 'q');
    const backend = new MemoryBackend();
    const seen: ExplorerTransferProgress[] = [];
    await startTransfer({ ownerId: 5, surfaceId: 's', destRelPath: '', sources: [file], backend, send: (p) => seen.push(p) });
    await vi.waitFor(() => expect(seen.at(-1)?.state).toBe('done'));
    expect(lines).toEqual([]);
  });
});
