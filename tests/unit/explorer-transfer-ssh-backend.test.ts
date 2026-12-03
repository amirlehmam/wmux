import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SshTarget } from '../../src/main/ssh-targets';

const mocks = vi.hoisted(() => ({
  remoteListDir: vi.fn(),
  remoteUploadMkdir: vi.fn(),
  remoteUploadFile: vi.fn(),
}));

vi.mock('../../src/main/ssh-explorer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/ssh-explorer')>()),
  ...mocks,
}));

import { sshBackend } from '../../src/main/explorer-transfer';

const target = { path: '/work', session: {} } as unknown as SshTarget;

describe('the ssh backend of the copy engine', () => {
  beforeEach(() => vi.clearAllMocks());

  it('lists the remote folder with hidden files, by kind, links as other', async () => {
    mocks.remoteListDir.mockResolvedValue({
      root: '/work', relPath: 'sub', truncated: false, remote: true,
      entries: [
        { name: 'a.txt', kind: 'file', size: 1, mtimeMs: 0, viewable: true },
        { name: '.env', kind: 'file', size: 1, mtimeMs: 0, viewable: true },
        { name: 'd', kind: 'dir', size: 0, mtimeMs: 0, viewable: false },
        { name: 'l', kind: 'symlink', size: 0, mtimeMs: 0, viewable: false },
      ],
    });
    const listed = await sshBackend(target).list('sub');
    expect(mocks.remoteListDir).toHaveBeenCalledWith(target, 'sub', { showHidden: true });
    expect([...(listed as Map<string, string>)]).toEqual([['a.txt', 'file'], ['.env', 'file'], ['d', 'dir'], ['l', 'other']]);
  });

  it('passes a listing error through, so an unreachable host is an error and never an empty folder', async () => {
    mocks.remoteListDir.mockResolvedValue({ error: 'down', code: 'ssh-unreachable' });
    expect(await sshBackend(target).list('')).toEqual({ error: 'down', code: 'ssh-unreachable' });
  });

  it('hands folders and files to the remote layer for this target, never touching a local path itself', async () => {
    mocks.remoteUploadMkdir.mockResolvedValue({ ok: true });
    mocks.remoteUploadFile.mockResolvedValue({ ok: true });
    const backend = sshBackend(target);
    expect(await backend.mkdir('a', 'b')).toEqual({ ok: true });
    expect(mocks.remoteUploadMkdir).toHaveBeenCalledWith(target, 'a', 'b');
    const options = {
      srcPath: '/local/x', dirRel: 'a', name: 'x', replace: false, signal: new AbortController().signal,
      onBytes: () => undefined, clash: async () => null,
    };
    expect(await backend.put(options)).toEqual({ ok: true });
    expect(mocks.remoteUploadFile).toHaveBeenCalledWith(target, options);
    expect(() => backend.changed()).not.toThrow();
  });

  it('allows what a remote file name can be, and no more', () => {
    const backend = sshBackend(target);
    expect(backend.isNameAllowed('CON')).toBe(true);
    expect(backend.isNameAllowed('a b: c.txt')).toBe(true);
    expect(backend.isNameAllowed('a/b')).toBe(false);
    expect(backend.isNameAllowed('..')).toBe(false);
  });
});
