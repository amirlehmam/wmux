/**
 * explorer-drag-out.ts — dragging an entry OUT of the explorer's tree, to Windows Explorer, the desktop or
 * another app.
 *
 * The operating system drags files that exist on this machine, and a drag that has left the window is the
 * OS's: it takes what exists when the drag starts and does not ask for anything later. So both kinds of
 * entry have to be files here before the drag:
 *
 *  - A Windows or WSL folder's entries already are. The window cancels its own drag and main starts the OS
 *    drag from the path `resolveInRoot` gives (`startLocalDrag`), never from a path the window named.
 *  - An ssh workspace's file is not. `DragCache` fetches it into a private temp folder, in pieces and
 *    behind the progress bar, and hands the copy to whoever was waiting for it: a drag whose button is still
 *    held starts from the copy the moment it is complete; one that was let go leaves it ready for the next.
 *
 * Copies live under one root that main owns, one folder per fetch, named from a path-safe form of the
 * remote name. They are bounded (a size for one file, a total, a lifetime), removed with their window and
 * at quit, and a copy older than the lifetime is fetched again, so a file that changed on the host is not
 * dragged out as it was. Nothing here listens on a port.
 */

import * as crypto from 'crypto';
import { rawFs as fs, type FileHandle } from './raw-fs';
import * as path from 'path';
import type { ExplorerErrorCode, ExplorerListError } from '../shared/types';
import { dragFileName } from '../shared/drag-file-name';

// ─── The operating system's own drag, for a file on this machine ────────────

/** The part of `webContents` a drag needs. */
export interface DragSender {
  startDrag(item: { file: string; icon: unknown }): void;
}

/** Start the OS drag of one file or folder. False when it could not start (no icon, the OS refused). */
export function startLocalDrag(sender: DragSender, absPath: string, icon: unknown): boolean {
  // The OS needs an image to drag along on Windows; without one there is nothing to hold under the cursor.
  if (!icon) return false;
  try {
    sender.startDrag({ file: absPath, icon });
    return true;
  } catch (err) {
    // The OS's message can name the path; its code is enough to go on.
    console.error('[explorer-drag] could not start the drag:', (err as NodeJS.ErrnoException | undefined)?.code ?? 'error');
    return false;
  }
}

// ─── A remote file, fetched ahead of its drag ───────────────────────────────

/** One request's worth of a file coming in. */
export const FETCH_CHUNK_BYTES = 1024 * 1024;

/** Where a file comes from: its facts, then its bytes in pieces. */
export interface FetchSource {
  stat(): Promise<{ name: string; size: number; mtimeMs: number } | ExplorerListError>;
  read(offset: number, length: number): Promise<Buffer | ExplorerListError>;
}

/** What the bar is told, as `OutboundJob` in explorer-transfer.ts; passed in so this module needs nothing of it. */
export interface FetchProgress {
  update(bytesDone: number): void;
  finish(error?: ExplorerErrorCode | 'cancelled', outcome?: 'dragged' | 'ready' | 'saved'): void;
}

export interface DragCacheOptions {
  /** The folder every copy goes under. Main's own: nothing the window names is ever joined onto it. */
  root: string;
  /** Larger than this is refused rather than copied. */
  maxFileBytes?: number;
  /** Past this, the copy used longest ago is removed to make room. */
  maxTotalBytes?: number;
  /** After this a ready copy is not trusted: the file is fetched again. */
  ttlMs?: number;
  /** How many fetches run at once. */
  concurrency?: number;
  now?: () => number;
}

const DEFAULT_MAX_FILE_BYTES = 2 * 1024 ** 3;
const DEFAULT_MAX_TOTAL_BYTES = 4 * 1024 ** 3;
const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_CONCURRENCY = 2;
/** A leftover folder from a run that was killed is removed at the next start once it is this old. */
export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

type Entry = {
  key: string;
  ownerId: number;
  state: 'fetching' | 'ready';
  dir: string;
  file: string;
  size: number;
  readyAt: number;
  lastUsed: number;
  abort: AbortController;
};

/** `ready` with the local path to drag, or `fetching` (started now or already going). A fetch that fails ends in the bar. */
export type DragCacheAnswer = { state: 'ready'; path: string } | { state: 'fetching' };

export class DragCache {
  private readonly root: string;
  private readonly maxFile: number;
  private readonly maxTotal: number;
  private readonly ttl: number;
  private readonly slots: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, Entry>();
  /** Fetches under way, by key; outlives the entry when a window's copies are removed mid-fetch. */
  private readonly fetches = new Map<string, Promise<void>>();
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(options: DragCacheOptions) {
    this.root = options.root;
    this.maxFile = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.maxTotal = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    this.ttl = options.ttlMs ?? DEFAULT_TTL_MS;
    this.slots = options.concurrency ?? DEFAULT_CONCURRENCY;
    this.now = options.now ?? Date.now;
  }

  /** The copy for `key` if there is a fresh one; a stale one is removed and reported as none. */
  peek(key: string): { path: string } | undefined {
    const entry = this.entries.get(key);
    if (!entry || entry.state !== 'ready') return undefined;
    // Too old to trust, or gone: a drop into the same drive moves the file rather than copying it.
    if (this.now() - entry.readyAt > this.ttl || !fs.existsSync(entry.file)) {
      this.remove(entry);
      return undefined;
    }
    entry.lastUsed = this.now();
    return { path: entry.file };
  }

  /**
   * The copy of a remote file, started if there is none. `key` names the file as the host knows it (and
   * the window that asked), `startJob` makes the bar's entry once the file's size is known. `onReady` is
   * called with the copy's path when the fetch ends well, before the bar hears of it; true means the drag
   * it was waiting for has begun.
   */
  request(
    key: string,
    ownerId: number,
    source: FetchSource,
    startJob: (name: string, size: number, cancel: () => void) => FetchProgress,
    onReady?: (path: string) => boolean,
  ): DragCacheAnswer {
    const fresh = this.peek(key);
    if (fresh) return { state: 'ready', path: fresh.path };
    if (this.entries.has(key)) return { state: 'fetching' };

    const entry: Entry = {
      key, ownerId, state: 'fetching', dir: '', file: '', size: 0, readyAt: 0, lastUsed: this.now(),
      abort: new AbortController(),
    };
    this.entries.set(key, entry);
    const running: Promise<void> = this.fetch(entry, source, startJob, onReady)
      .catch((err) => console.error('[explorer-drag] fetch ended badly:', (err as NodeJS.ErrnoException | undefined)?.code ?? 'error'))
      .finally(() => {
        if (this.fetches.get(key) === running) this.fetches.delete(key);
      });
    this.fetches.set(key, running);
    return { state: 'fetching' };
  }

  /** Resolves when the fetch for `key` has ended, whatever way; for tests and for a clean shutdown. */
  async settled(key: string): Promise<void> {
    await this.fetches.get(key);
  }

  /** A window that closed: stop what it started and take its copies away. */
  forgetOwner(ownerId: number): void {
    for (const entry of [...this.entries.values()]) if (entry.ownerId === ownerId) this.remove(entry);
  }

  /** Remove every copy (at quit). */
  dispose(): void {
    for (const entry of [...this.entries.values()]) this.remove(entry);
  }

  /** Remove the folders an earlier run left behind that nothing in this run can be using. */
  sweepStale(): void {
    let names: string[];
    try {
      names = fs.readdirSync(this.root);
    } catch {
      return;
    }
    const inUse = new Set([...this.entries.values()].map((entry) => entry.dir));
    for (const name of names) {
      const dir = path.join(this.root, name);
      if (inUse.has(dir) || !/^[0-9a-f]{32}$/.test(name)) continue;
      try {
        if (this.now() - fs.statSync(dir).mtimeMs > STALE_AFTER_MS) fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Gone, or not ours to read: leave it.
      }
    }
  }

  /** Total bytes of ready copies, for tests and for eviction. */
  totalBytes(): number {
    let total = 0;
    for (const entry of this.entries.values()) if (entry.state === 'ready') total += entry.size;
    return total;
  }

  private remove(entry: Entry): void {
    entry.abort.abort();
    this.entries.delete(entry.key);
    if (entry.dir) removeCopyDir(entry.dir);
  }

  /** Make room for `needed` more bytes by removing the ready copies used longest ago. */
  private evictFor(needed: number): void {
    const ready = [...this.entries.values()].filter((entry) => entry.state === 'ready')
      .sort((a, b) => a.lastUsed - b.lastUsed);
    let total = this.totalBytes();
    for (const entry of ready) {
      if (total + needed <= this.maxTotal) return;
      total -= entry.size;
      this.remove(entry);
    }
  }

  private async acquire(): Promise<void> {
    if (this.running < this.slots) {
      this.running++;
      return;
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.running--;
  }

  /** The copy is complete: offer it, to whoever was waiting first, and tell the bar whether the drag began. */
  private markReady(entry: Entry, size: number, onReady: ((path: string) => boolean) | undefined, job: FetchProgress): void {
    entry.size = size;
    entry.state = 'ready';
    entry.readyAt = this.now();
    entry.lastUsed = entry.readyAt;
    let handedOver = false;
    try {
      handedOver = onReady?.(entry.file) ?? false;
    } catch (err) {
      console.error('[explorer-drag] hand-over failed:', (err as NodeJS.ErrnoException | undefined)?.code ?? 'error');
    }
    job.finish(undefined, handedOver ? 'dragged' : 'ready');
  }

  /** A failed or cancelled fetch leaves nothing a drag could pick up, and the next try starts clean. */
  private discardFailed(entry: Entry, err: unknown, job: FetchProgress | undefined): void {
    const code = (err as { code?: ExplorerErrorCode }).code;
    const cancelled = entry.abort.signal.aborted || (err as Error).message === 'cancelled';
    job?.finish(cancelled ? 'cancelled' : code ?? 'read_failed');
    if (!cancelled && !code) console.error('[explorer-drag] fetch failed:', err instanceof Error ? err.message : err);
    if (this.entries.get(entry.key) === entry) this.remove(entry);
    // Already taken out of the map (its window closed mid-fetch): remove() could not delete the folder while
    // the file was still open on Windows, and the caller has closed it since, so the folder goes now.
    else if (entry.dir) removeCopyDir(entry.dir);
  }

  private async fetch(
    entry: Entry,
    source: FetchSource,
    startJob: (name: string, size: number, cancel: () => void) => FetchProgress,
    onReady: ((path: string) => boolean) | undefined,
  ): Promise<void> {
    await this.acquire();
    let job: FetchProgress | undefined;
    let handle: FileHandle | undefined;
    try {
      if (entry.abort.signal.aborted) return;
      const info = await source.stat();
      if ('error' in info) {
        this.entries.delete(entry.key);
        return;
      }
      job = startJob(info.name, info.size, () => entry.abort.abort());
      if (info.size > this.maxFile) {
        this.entries.delete(entry.key);
        job.finish('too_large');
        job = undefined;
        return;
      }
      this.evictFor(info.size);
      const dir = path.join(this.root, crypto.randomBytes(16).toString('hex'));
      await fs.promises.mkdir(dir, { recursive: true });
      entry.dir = dir;
      entry.file = path.join(dir, dragFileName(info.name));
      handle = await fs.promises.open(entry.file, 'wx');
      await copyChunks(handle, source, info.size, entry.abort.signal, job);
      await handle.close();
      handle = undefined;
      // Removed while the last chunk was written (its window closed): not a copy anyone can use.
      if (entry.abort.signal.aborted) throw new Error('cancelled');
      this.markReady(entry, info.size, onReady, job);
      job = undefined;
    } catch (err) {
      // The file must be closed before its folder can go (Windows cannot delete an open file).
      await handle?.close().catch(() => undefined);
      handle = undefined;
      this.discardFailed(entry, err, job);
    } finally {
      await handle?.close().catch(() => undefined);
      this.release();
    }
  }
}

/** Read the source in pieces into `handle`, reporting progress; throws on a cancel, a read error or a short read. */
async function copyChunks(handle: FileHandle, source: FetchSource, size: number, signal: AbortSignal, job: FetchProgress): Promise<void> {
  let offset = 0;
  while (offset < size) {
    if (signal.aborted) throw new Error('cancelled');
    const want = Math.min(FETCH_CHUNK_BYTES, size - offset);
    const chunk = await source.read(offset, want);
    if ('error' in chunk) throw Object.assign(new Error(chunk.error), { code: chunk.code });
    // The file shrank under the copy: what is on disk is not the file, so it is not offered as one.
    if (chunk.length !== want) throw Object.assign(new Error('short read'), { code: 'read_failed' });
    await handle.write(chunk);
    offset += chunk.length;
    job.update(offset);
  }
}

/** Delete a copy's folder. A copy that cannot be removed now is swept at the next start; it never fails the caller. */
function removeCopyDir(dir: string): void {
  try {
    // Retries, because Windows refuses to delete a file something still has open for a moment.
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch (err) {
    console.error('[explorer-drag] could not remove a copy:', (err as NodeJS.ErrnoException | undefined)?.code ?? 'error');
  }
}
