/**
 * explorer-download.ts — "Download to…": copy a file of an ssh workspace into a folder of this machine.
 *
 * The folder is what the user picked in the system's own folder dialog, in main, so nothing the window sends
 * names where the file lands; the window names only the workspace surface and the relative path of the file.
 * The bytes arrive in pieces behind the same bar as every other copy, into a hidden temp file in that folder,
 * and are renamed into place at the end, so a Cancel or a failure leaves nothing a program could mistake for
 * the file. A name that is already there is never overwritten: the copy takes `name (1).ext`.
 */

import * as crypto from 'crypto';
import { rawFs as fs, type FileHandle } from './raw-fs';
import * as path from 'path';
import type { ExplorerErrorCode } from '../shared/types';
import { dragFileName } from '../shared/drag-file-name';
import { FETCH_CHUNK_BYTES, type FetchProgress, type FetchSource } from './explorer-drag-out';
import { uniqueName } from './explorer-transfer';

export interface DownloadArgs {
  source: FetchSource;
  /** An existing folder of this machine, from the user's own choice in the dialog. */
  destDir: string;
  signal: AbortSignal;
  /** Called once the size is known, with the name the file has on the host; returns the bar's entry. */
  startJob: (name: string, size: number) => FetchProgress;
}

/** Resolves when the copy has ended, whatever way; the bar was told how. */
export async function downloadToFolder(args: DownloadArgs): Promise<void> {
  const { source, destDir, signal } = args;
  const info = await source.stat();
  if ('error' in info) {
    // The file is not there, or the host is not: nothing was started, so there is nothing for the bar to end.
    args.startJob('', 0).finish(info.code);
    return;
  }
  const job = args.startJob(info.name, info.size);
  const temp = path.join(destDir, `.wmux-download.${crypto.randomBytes(8).toString('hex')}`);
  let handle: FileHandle | undefined;
  const discard = (): Promise<void> => fs.promises.rm(temp, { force: true }).catch(() => undefined);
  try {
    if (!(await fs.promises.stat(destDir)).isDirectory()) throw Object.assign(new Error('not a folder'), { code: 'not_a_directory' });
    handle = await fs.promises.open(temp, 'wx');
    let offset = 0;
    while (offset < info.size) {
      if (signal.aborted) throw new Error('cancelled');
      const want = Math.min(FETCH_CHUNK_BYTES, info.size - offset);
      const chunk = await source.read(offset, want);
      if ('error' in chunk) throw Object.assign(new Error(chunk.error), { code: chunk.code });
      // The file shrank under the copy: what is on disk is not the file, so it is not left as one.
      if (chunk.length !== want) throw Object.assign(new Error('short read'), { code: 'read_failed' });
      await handle.write(chunk);
      offset += chunk.length;
      job.update(offset);
    }
    await handle.close();
    handle = undefined;
    // The copy keeps the file's modified time, as a copy in Explorer does.
    await fs.promises.utimes(temp, new Date(), new Date(info.mtimeMs)).catch(() => undefined);

    const wanted = dragFileName(info.name);
    for (let attempt = 0; attempt < 5; attempt++) {
      const taken = new Map((await fs.promises.readdir(destDir)).map((name) => [name, 'file' as const]));
      const final = taken.has(wanted) ? uniqueName(wanted, taken, false) : wanted;
      const target = path.join(destDir, final);
      // Never replace what is there. The window between this check and the rename is the platform's.
      if (await fs.promises.lstat(target).then(() => true, () => false)) continue;
      await fs.promises.rename(temp, target);
      job.finish(undefined, 'saved');
      return;
    }
    throw Object.assign(new Error('name kept being taken'), { code: 'write_failed' });
  } catch (err) {
    await handle?.close().catch(() => undefined);
    await discard();
    const code = (err as { code?: string }).code;
    if (signal.aborted || (err as Error).message === 'cancelled') {
      job.finish('cancelled');
      return;
    }
    const known: ExplorerErrorCode = code === 'ENOENT' ? 'not_found'
      : code === 'EACCES' || code === 'EPERM' ? 'denied'
      : (['ssh-unreachable', 'read_failed', 'not_a_directory', 'not_found', 'denied', 'too_large'] as const).find((c) => c === code) ?? 'write_failed';
    // The text of a Node fs error carries the absolute path; the code is what goes in the log.
    if (known === 'write_failed' && code !== 'write_failed') console.error('[explorer-download] failed:', code ?? 'error');
    job.finish(known);
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
