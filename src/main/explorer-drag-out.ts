/**
 * explorer-drag-out.ts — dragging an entry OUT of the explorer's tree, to Windows Explorer, the desktop or
 * another app.
 *
 * Two kinds of entry, two ways out:
 *
 *  - A Windows or WSL folder's entries are files on this machine: the window cancels its own drag and asks
 *    main to start the operating system's drag from the file's path (`startLocalDrag`). The path comes from
 *    `resolveInRoot`, never from the window, so a window can only drag out what the jail would list.
 *  - An ssh workspace's files are not here. The window puts a one-time loopback URL in the drag's
 *    `DownloadURL` and the drop pulls the file from it (`registerDragDownload`): the bytes are read from
 *    the host while the destination is writing them, so nothing is fetched until the user lets go and a
 *    large file does not have to arrive before the drag can start.
 *
 * The loopback server answers only 127.0.0.1, only a request that names its own address as Host (so a web
 * page cannot reach it through a DNS name it controls), and only a 256-bit token that was made for one
 * drag and is forgotten after `TOKEN_TTL_MS`, or when its window goes. It never lists, never serves a path:
 * a token stands for one (window, workspace surface, relative path) that is resolved when the file is
 * asked for, through the same ssh route as every other explorer read.
 */

import * as crypto from 'crypto';
import * as http from 'http';
import type { AddressInfo } from 'net';
import type { ExplorerErrorCode, ExplorerListError } from '../shared/types';
import { dragFileName } from '../shared/drag-file-name';

/** How long a token may be used after the drag that made it. A drop that takes longer than this is not a drop. */
export const TOKEN_TTL_MS = 10 * 60 * 1000;
/** More outstanding tokens than this means something is minting them without dragging. */
export const MAX_TOKENS = 64;

// ─── The operating system's own drag, for a file on this machine ────────────

/** The part of `webContents` a local drag needs. */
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
    console.error('[explorer-drag] could not start the drag:', err instanceof Error ? err.message : err);
    return false;
  }
}

// ─── A remote file, pulled by the drop ──────────────────────────────────────

/** A remote file opened for sending: its size is known and its bytes are read in pieces. */
export interface OpenedDragFile {
  /** The name it has when it lands (already safe for Windows). */
  name: string;
  size: number;
  read(offset: number, length: number): Promise<Buffer | ExplorerListError>;
  /** Bytes sent so far. */
  progress(bytesDone: number): void;
  /** All sent (no argument), or the copy stopped early. */
  finish(error?: ExplorerErrorCode | 'cancelled'): void;
}

export interface DragDownload {
  ownerId: number;
  /**
   * Called when the file is asked for, which is when the drop lets go; not when the drag starts. `cancel`
   * ends the response in progress (a Cancel in the bar).
   */
  open(cancel: () => void): Promise<OpenedDragFile | ExplorerListError>;
}

interface Entry extends DragDownload {
  expires: number;
}

/** One piece of the response; small enough that a Cancel and a slow reader are felt within a piece. */
export const SEND_CHUNK_BYTES = 1024 * 1024;

const entries = new Map<string, Entry>();
let server: http.Server | null = null;
let starting: Promise<number> | null = null;
let port = 0;

function sweep(now = Date.now()): void {
  for (const [token, entry] of entries) if (entry.expires <= now) entries.delete(token);
}

async function respond(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (req.headers.host !== `127.0.0.1:${port}`) {
    res.writeHead(421).end();
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }
  const match = /^\/([0-9a-f]{64})\/[^/?#]*(?:\?.*)?$/.exec(req.url ?? '');
  sweep();
  const entry = match ? entries.get(match[1]) : undefined;
  if (!entry) {
    res.writeHead(404).end();
    return;
  }

  let aborted = false;
  const cancel = (): void => { res.destroy(); };
  res.on('close', () => { if (!res.writableEnded) aborted = true; });
  const opened = await entry.open(cancel);
  if ('error' in opened) {
    res.writeHead(opened.code === 'not_found' ? 404 : 502).end();
    return;
  }
  if (aborted) {
    // The drop gave up while the file was being looked up.
    opened.finish('cancelled');
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(opened.size),
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(opened.name)}`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') {
    res.end();
    opened.finish();
    return;
  }

  let offset = 0;
  while (offset < opened.size && !aborted) {
    const want = Math.min(SEND_CHUNK_BYTES, opened.size - offset);
    const chunk = await opened.read(offset, want);
    if (aborted) break;
    if ('error' in chunk || chunk.length !== want) {
      // A read that failed, or came back short because the file shrank under the copy: the response is
      // already promised a length, so the only honest ending is a broken connection.
      opened.finish('error' in chunk ? chunk.code : 'read_failed');
      res.destroy();
      return;
    }
    if (!res.write(chunk)) {
      await new Promise<void>((resolve) => {
        res.once('drain', resolve);
        res.once('close', resolve);
      });
    }
    offset += chunk.length;
    opened.progress(offset);
  }
  if (aborted) {
    opened.finish('cancelled');
    return;
  }
  res.end();
  opened.finish();
}

/** Start listening, once. Safe to call again and from many places. */
export function ensureDragServer(): Promise<number> {
  if (server && port) return Promise.resolve(port);
  starting ??= new Promise<number>((resolve, reject) => {
    const created = http.createServer((req, res) => {
      void respond(req, res).catch((err) => {
        console.error('[explorer-drag] request failed:', err instanceof Error ? err.message : err);
        if (!res.headersSent) res.writeHead(500);
        res.destroy();
      });
    });
    // Never keeps wmux alive, and never reachable from another machine.
    created.unref();
    created.once('error', (err) => { starting = null; reject(err); });
    created.listen(0, '127.0.0.1', () => {
      server = created;
      port = (created.address() as AddressInfo).port;
      resolve(port);
    });
  });
  return starting;
}

/**
 * A one-time URL for a remote file, synchronously — or null when the server is not listening yet (the
 * window starts it with `ensureDragServer` when it shows an ssh workspace) or too many are outstanding.
 */
export function registerDragDownload(download: DragDownload, name: string): { url: string } | null {
  if (!server || !port) return null;
  sweep();
  if (entries.size >= MAX_TOKENS) return null;
  const token = crypto.randomBytes(32).toString('hex');
  entries.set(token, { ...download, expires: Date.now() + TOKEN_TTL_MS });
  return { url: `http://127.0.0.1:${port}/${token}/${encodeURIComponent(dragFileName(name))}` };
}

/** A window that closed has nobody to drag for. */
export function forgetDragDownloadsOf(ownerId: number): void {
  for (const [token, entry] of entries) if (entry.ownerId === ownerId) entries.delete(token);
}

/** Test seam: stop the server and forget every token. */
export async function stopDragServer(): Promise<void> {
  entries.clear();
  const running = server;
  server = null;
  starting = null;
  port = 0;
  if (running) await new Promise<void>((resolve) => { running.close(() => resolve()); running.closeAllConnections(); });
}
