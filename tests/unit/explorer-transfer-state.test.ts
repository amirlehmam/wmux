import { describe, expect, it } from 'vitest';
import {
  canDragOut, carriesFiles, dropTargetFor, formatBytes, isSettled, progressFraction, refusedView, transferErrorKey, upsertJob,
} from '../../src/renderer/components/Explorer/explorer-transfer-state';
import { dragFileName } from '../../src/shared/drag-file-name';
import type { ExplorerRow } from '../../src/renderer/components/Explorer/explorer-state';
import type { ExplorerTransferProgress } from '../../src/shared/types';
import { en } from '../../src/renderer/i18n/locales/en';

const row = (relPath: string, kind: 'file' | 'dir' | 'symlink'): ExplorerRow => ({
  entry: { name: relPath.split('/').pop() ?? relPath, kind, size: 0, mtimeMs: 0, viewable: kind === 'file' },
  relPath, depth: 0, expanded: false,
});

const job = (over: Partial<ExplorerTransferProgress> = {}): ExplorerTransferProgress => ({
  jobId: 'j1', surfaceId: 's', destRelPath: '', state: 'running', bytesDone: 0, bytesTotal: 0,
  filesDone: 0, filesTotal: 0, skipped: 0, failed: 0, current: '', ...over,
});

describe('carriesFiles', () => {
  it('is true only for a drag that carries files from outside', () => {
    expect(carriesFiles(['Files'])).toBe(true);
    expect(carriesFiles(['text/plain', 'Files'])).toBe(true);
    // A tab, a workspace and a link have their own types and are not something to copy.
    expect(carriesFiles(['application/wmux-surface'])).toBe(false);
    expect(carriesFiles(['text/uri-list'])).toBe(false);
    expect(carriesFiles([])).toBe(false);
    expect(carriesFiles(undefined)).toBe(false);
    expect(carriesFiles(null)).toBe(false);
  });

  it('reads a DOMStringList-shaped value as well as an array', () => {
    const list = { length: 2, 0: 'text/plain', 1: 'Files' } as unknown as ArrayLike<string>;
    expect(carriesFiles(list)).toBe(true);
  });
});

describe('dropTargetFor', () => {
  it('is the folder itself for a folder row, the holding folder for a file row, the root elsewhere', () => {
    expect(dropTargetFor(row('src', 'dir'))).toBe('src');
    expect(dropTargetFor(row('src/lib', 'dir'))).toBe('src/lib');
    expect(dropTargetFor(row('src/lib/a.ts', 'file'))).toBe('src/lib');
    expect(dropTargetFor(row('top.txt', 'file'))).toBe('');
    expect(dropTargetFor(row('src/link', 'symlink'))).toBe('src');
    expect(dropTargetFor(null)).toBe('');
  });
});

describe('formatBytes', () => {
  it('scales, keeps one decimal below 100, and survives nonsense', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1023)).toBe('1023 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(150 * 1024)).toBe('150 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatBytes(3.25 * 1024 ** 3)).toBe('3.3 GB');
    expect(formatBytes(2 * 1024 ** 5)).toBe('2048 TB');
    expect(formatBytes(-1)).toBe('0 B');
    expect(formatBytes(Number.NaN)).toBe('0 B');
  });
});

describe('progressFraction', () => {
  it('follows bytes when there are any, files when there are none, and is 0 with nothing to measure', () => {
    expect(progressFraction(job({ bytesDone: 25, bytesTotal: 100, filesDone: 3, filesTotal: 3 }))).toBe(0.25);
    expect(progressFraction(job({ filesDone: 1, filesTotal: 4 }))).toBe(0.25);
    expect(progressFraction(job())).toBe(0);
    expect(progressFraction(job({ bytesDone: 200, bytesTotal: 100 }))).toBe(1);
    expect(progressFraction(job({ bytesDone: -5, bytesTotal: 100 }))).toBe(0);
  });
});

describe('jobs', () => {
  it('isSettled is the three end states', () => {
    for (const s of ['done', 'cancelled', 'failed'] as const) expect(isSettled(s)).toBe(true);
    for (const s of ['scanning', 'running', 'awaiting-conflict'] as const) expect(isSettled(s)).toBe(false);
  });

  it('upsertJob adds in start order and replaces by id', () => {
    let jobs = upsertJob([], job({ jobId: 'a' }));
    jobs = upsertJob(jobs, job({ jobId: 'b' }));
    jobs = upsertJob(jobs, job({ jobId: 'a', filesDone: 2 }));
    expect(jobs.map((j) => [j.jobId, j.filesDone])).toEqual([['a', 2], ['b', 0]]);
  });

  it('a late message cannot revive a job that has ended', () => {
    const ended = upsertJob([], job({ state: 'done' }));
    expect(upsertJob(ended, job({ state: 'running' }))).toBe(ended);
    expect(upsertJob(ended, job({ state: 'failed' }))[0].state).toBe('failed');
  });

  it('a refused drop is shown as a failed job with its reason and no counts', () => {
    expect(refusedView('r1', 's', 'a/b', 'ssh-unreachable')).toEqual(job({
      jobId: 'r1', destRelPath: 'a/b', state: 'failed', error: 'ssh-unreachable',
    }));
  });
});

describe('a file fetched for a drag', () => {
  it('leaves the bar when its drag began by itself, and stays, to be dragged again, when it did not', () => {
    const running = job({ jobId: 'f', direction: 'out', state: 'running', current: 'a.zip' });
    const asked = upsertJob([], running);
    expect(upsertJob(asked, job({ jobId: 'f', direction: 'out', state: 'done', outcome: 'dragged' }))).toEqual([]);
    const ready = upsertJob(asked, job({ jobId: 'f', direction: 'out', state: 'done', outcome: 'ready' }));
    expect(ready).toHaveLength(1);
    expect(ready[0]).toMatchObject({ state: 'done', outcome: 'ready' });
    // a drag-out that finished without ever being listed adds nothing
    expect(upsertJob([], job({ jobId: 'g', direction: 'out', state: 'done', outcome: 'dragged' }))).toEqual([]);
  });

  it('a copy dropped IN is never dropped from the bar by an outcome', () => {
    expect(upsertJob([], job({ jobId: 'h', direction: 'in', state: 'done', outcome: 'dragged' }))).toHaveLength(1);
  });
});

describe('transferErrorKey', () => {
  it('uses the explorer wording, except where "too large to view" would be wrong', () => {
    expect(transferErrorKey('denied')).toBe('explorer.error.denied');
    expect(transferErrorKey('ssh-unreachable')).toBe('explorer.error.ssh-unreachable');
    expect(transferErrorKey('too_large')).toBe('explorer.transfer.error.tooMany');
    for (const code of ['denied', 'too_large', 'write_failed', 'conflict', 'not_found', 'invalid_path'] as const) {
      expect(en[transferErrorKey(code) as keyof typeof en], code).toBeTruthy();
    }
  });
});

describe('canDragOut', () => {
  it('lets a file or a folder of a local folder go, never a link', () => {
    expect(canDragOut(row('a.txt', 'file'), false)).toBe(true);
    expect(canDragOut(row('src', 'dir'), false)).toBe(true);
    expect(canDragOut(row('lnk', 'symlink'), false)).toBe(false);
  });

  it('lets only a file of an ssh workspace go: it is pulled as one file, so a folder has no way out', () => {
    expect(canDragOut(row('a.txt', 'file'), true)).toBe(true);
    expect(canDragOut(row('src', 'dir'), true)).toBe(false);
    expect(canDragOut(row('lnk', 'symlink'), true)).toBe(false);
  });
});

describe('dragFileName', () => {
  it('keeps a name Windows takes as it is', () => {
    for (const ok of ['a.txt', 'My File (1).tar.gz', '.env', 'ünï.zip', 'a-b_c']) expect(dragFileName(ok)).toBe(ok);
  });

  it('turns what Windows rejects, and the colon that would end the DownloadURL name, into _', () => {
    expect(dragFileName('a:b.txt')).toBe('a_b.txt');
    expect(dragFileName('a<b>c"d/e\\f|g?h*i')).toBe('a_b_c_d_e_f_g_h_i');
    expect(dragFileName('tab\there\nnl\u0000nul')).toBe('tab_here_nl_nul');
  });

  it('drops a trailing dot or space, and never answers an empty or dot name', () => {
    expect(dragFileName('name. .')).toBe('name');
    for (const bad of ['', '.', '..', ' ', '...']) expect(dragFileName(bad), JSON.stringify(bad)).toBe('download');
  });

  it('never names a Windows device: a remote nul, con.txt or COM1.log becomes a file', () => {
    expect(dragFileName('nul')).toBe('_nul');
    expect(dragFileName('NUL.txt')).toBe('_NUL.txt');
    expect(dragFileName('con.tar.gz')).toBe('_con.tar.gz');
    expect(dragFileName('COM1.log')).toBe('_COM1.log');
    expect(dragFileName('lpt9')).toBe('_lpt9');
    expect(dragFileName('aux .txt')).toBe('_aux .txt');
    expect(dragFileName('nul.')).toBe('_nul');
    // only the whole stem: these are ordinary names
    for (const ok of ['null', 'console.log', 'com10', 'auxiliary.txt', 'my-con.txt']) expect(dragFileName(ok), ok).toBe(ok);
  });

  it('cuts a very long name', () => {
    expect(dragFileName('x'.repeat(500))).toHaveLength(200);
  });
});
