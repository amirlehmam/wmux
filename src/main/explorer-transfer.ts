/**
 * explorer-transfer.ts — copying files and folders dropped on the explorer into the folder it shows.
 *
 * One engine, three destinations (`TransferBackend`, explorer-transfer-backend.ts): a Windows folder
 * and a WSL folder (both reached through the file system, jailed by `resolveInRoot`) and a remote
 * checkout of an ssh workspace (chunks over the same gated, worker-backed route as a save). The
 * engine decides WHAT to copy and what to do about a name that is taken; a backend knows HOW.
 *
 * ## Why none of it can block the window
 *
 * `startTransfer` answers as soon as the destination folder has been checked; the scan, the
 * copying and the answers to conflicts all run afterwards in main, on the event loop, one awaited
 * step at a time. Progress is pushed to the window that started the job, at most every
 * `PROGRESS_INTERVAL_MS`, so a copy of ten thousand small files is not ten thousand IPC messages.
 *
 * ## What it will and will not touch
 *
 *  - The destination is a RELATIVE folder under the pane's root; the renderer never names an
 *    absolute one. Every name written is a single, checked path segment.
 *  - A name that already exists is never overwritten unless the user answered Replace for it. That
 *    answer is accepted only while the job is waiting for one, and "for all" is remembered by main.
 *  - Links, junctions and anything that is not a file or folder are not followed and not copied; they
 *    are counted as skipped. A dropped folder is walked without crossing a link.
 *  - A failure of one file does not end the batch; an unreachable host does.
 */

import * as crypto from 'crypto';
import { rawFs as fs, type Stats } from './raw-fs';
import * as os from 'os';
import * as path from 'path';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import type {
  ExplorerConflictAction,
  ExplorerErrorCode,
  ExplorerListError,
  ExplorerTransferProgress,
  ExplorerTransferStart,
  ExplorerTransferState,
} from '../shared/types';
import { resolveInRoot, validateRelPath } from './explorer-fs';
import type { ExistingKind, PutOptions, PutResult, TransferBackend } from './explorer-transfer-backend';
import {
  isValidEntryName,
  remoteListDir,
  remoteUploadFile,
  remoteUploadMkdir,
} from './ssh-explorer';
import type { SshTarget } from './ssh-targets';
import { traceTransfer } from './exec-trace';

/** How often a window hears about a running job. */
export const PROGRESS_INTERVAL_MS = 100;
/** A drop of more files than this is refused up front rather than held in memory. A seam, so a test can lower it. */
export const transferLimits = { maxPlanFiles: 100_000 };
/** How many things may be dropped in one gesture. */
export const MAX_DROPPED_SOURCES = 1000;

// ─── Names ──────────────────────────────────────────────────────────────────

function posixJoin(dir: string, name: string): string {
  return dir === '' ? name : `${dir}/${name}`;
}

/** One local path segment that is safe to create: no separators, no Windows device names or streams. */
export function isSafeLocalName(name: string): boolean {
  if (name === '' || name === '.' || name === '..' || name.length > 255) return false;
  if (/[\\/\0]/.test(name)) return false;
  return validateRelPath(name) === null;
}

/**
 * `name (1).ext`, `name (2).ext`, … — the first that is not in `taken`. A folder has no extension to
 * keep, so its counter goes on the end of the whole name.
 */
export function uniqueName(name: string, taken: ReadonlyMap<string, ExistingKind>, isDir: boolean): string {
  const ext = isDir ? '' : path.posix.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let n = 1; ; n++) {
    const candidate = `${stem} (${n})${ext}`;
    if (!taken.has(candidate)) return candidate;
  }
}

// ─── The plan ───────────────────────────────────────────────────────────────

interface PlanFile { kind: 'file'; name: string; srcPath: string; size: number }
interface PlanDir {
  kind: 'dir';
  name: string;
  srcPath: string;
  children: PlanNode[];
  /** Files and bytes in the whole subtree, so a skipped or failed folder can be counted at once. */
  files: number;
  bytes: number;
}
type PlanNode = PlanFile | PlanDir;

class Cancelled extends Error {}
class Fatal extends Error {
  constructor(readonly code: ExplorerErrorCode) { super(code); }
}

// ─── Jobs ───────────────────────────────────────────────────────────────────

interface Answer { action: ExplorerConflictAction | 'cancel'; applyToAll: boolean }

interface Job {
  id: string;
  direction: 'in' | 'out';
  ownerId: number;
  surfaceId: string;
  destRelPath: string;
  backend: TransferBackend;
  send: (progress: ExplorerTransferProgress) => void;
  abort: AbortController;
  state: ExplorerTransferState;
  bytesDone: number;
  bytesTotal: number;
  filesDone: number;
  filesTotal: number;
  skipped: number;
  failed: number;
  current: string;
  error?: ExplorerErrorCode;
  outcome?: 'dragged' | 'ready' | 'saved';
  purpose?: 'drag' | 'save';
  /** Set by "do this for all"; asked no more once it is. */
  applyAll?: ExplorerConflictAction;
  /** The answer the job is waiting for, if it is. */
  pending?: (answer: Answer) => void;
  lastSent: number;
  timer?: ReturnType<typeof setTimeout>;
  /** Called by a cancel, for a job whose copying is not run by this engine (a file dragged out). */
  onCancel?: () => void;
  /** For the trace line: what was dropped and found, and when the job began. */
  sources: number;
  /** Dropped items that had no path (see `StartTransferArgs.unreadable`). */
  unreadable: number;
  srcDirs: number;
  srcZips: number;
  srcZipDirs: number;
  /** Sources that sit in the system's temp folder or in an archiver's extraction folder. */
  srcTemp: number;
  dirs: number;
  startedAt: number;
}

const jobs = new Map<string, Job>();

function snapshot(job: Job): ExplorerTransferProgress {
  return {
    jobId: job.id,
    direction: job.direction,
    surfaceId: job.surfaceId,
    destRelPath: job.destRelPath,
    state: job.state,
    bytesDone: Math.min(job.bytesDone, job.bytesTotal),
    bytesTotal: job.bytesTotal,
    filesDone: job.filesDone,
    filesTotal: job.filesTotal,
    skipped: job.skipped,
    failed: job.failed,
    current: job.current,
    ...(job.error ? { error: job.error } : {}),
    ...(job.outcome ? { outcome: job.outcome } : {}),
    ...(job.purpose ? { purpose: job.purpose } : {}),
  };
}

/** Tell the window. A burst of changes becomes one message per interval, and the last one is never lost. */
function emit(job: Job, force = false): void {
  const now = Date.now();
  if (!force && now - job.lastSent < PROGRESS_INTERVAL_MS) {
    job.timer ??= setTimeout(() => {
      job.timer = undefined;
      emit(job, true);
    }, PROGRESS_INTERVAL_MS - (now - job.lastSent));
    return;
  }
  if (job.timer) {
    clearTimeout(job.timer);
    job.timer = undefined;
  }
  job.lastSent = now;
  try {
    job.send(snapshot(job));
  } catch (err) {
    // The window went away mid-job; the copy is still worth finishing, and there is nobody to tell.
    console.error('[explorer-transfer] progress not delivered:', err instanceof Error ? err.message : err);
  }
}

function setState(job: Job, state: ExplorerTransferState): void {
  job.state = state;
  emit(job, true);
}

/**
 * Is this dropped path somewhere an archive was unpacked to for the drop? Windows' own zip folder unpacks to
 * `%TEMP%\\Temp1_<name>.zip`, 7-Zip to `%TEMP%\\7zE<hex>`, WinRAR to `%TEMP%\\Rar$…`; a file dragged out of
 * a zip's window is a file in one of those, not the archive. Only a trace field: the copy is the same.
 */
export function isExtractionTemp(source: string, tmp: string = os.tmpdir()): boolean {
  const norm = (p: string): string => path.resolve(p).toLowerCase();
  const inTmp = norm(source).startsWith(norm(tmp) + path.sep);
  const named = /(^|[\\/])(Temp\d+_[^\\/]*|7zE[0-9A-Fa-f]+|Rar\$[^\\/]*)([\\/]|$)/.test(source);
  return inTmp || named;
}

/** The one line a finished job leaves in the trace (numbers only; see `traceTransfer`). */
function traceJob(job: Job): void {
  traceTransfer({
    dir: job.direction,
    sources: job.sources,
    nopath: job.unreadable,
    srcDirs: job.srcDirs,
    srcZips: job.srcZips,
    srcZipDirs: job.srcZipDirs,
    srcTemp: job.srcTemp,
    dirs: job.dirs,
    files: job.filesTotal,
    bytes: job.bytesTotal,
    skipped: job.skipped,
    failed: job.failed,
    error: job.error ?? 'none',
    state: job.state === 'cancelled' || job.state === 'failed' ? job.state : 'done',
    ms: Date.now() - job.startedAt,
  });
}

function throwIfCancelled(job: Job): void {
  if (job.abort.signal.aborted) throw new Cancelled();
}

// ─── Scanning ───────────────────────────────────────────────────────────────

async function scanSource(job: Job, srcPath: string, name: string): Promise<PlanNode | null> {
  throwIfCancelled(job);
  let st: Stats;
  try {
    st = await fs.promises.lstat(srcPath);
  } catch {
    job.skipped++;
    return null;
  }
  if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
    job.skipped++;
    return null;
  }
  if (st.isFile()) {
    job.filesTotal++;
    job.bytesTotal += st.size;
    if (job.filesTotal > transferLimits.maxPlanFiles) throw new Fatal('too_large');
    job.current = name;
    emit(job);
    return { kind: 'file', name, srcPath, size: st.size };
  }
  let names: string[];
  try {
    names = await fs.promises.readdir(srcPath);
  } catch {
    job.failed++;
    job.error ??= 'denied';
    return null;
  }
  job.dirs++;
  const dir: PlanDir = { kind: 'dir', name, srcPath, children: [], files: 0, bytes: 0 };
  for (const child of names) {
    const node = await scanSource(job, path.join(srcPath, child), child);
    if (!node) continue;
    dir.children.push(node);
    dir.files += node.kind === 'file' ? 1 : node.files;
    dir.bytes += node.kind === 'file' ? node.size : node.bytes;
  }
  return dir;
}

// ─── Running ────────────────────────────────────────────────────────────────

/** Wait for the user's answer about `name`, unless "for all" has been given already. */
async function ask(job: Job, name: string): Promise<ExplorerConflictAction> {
  if (job.applyAll) return job.applyAll;
  job.current = name;
  setState(job, 'awaiting-conflict');
  const answer = await new Promise<Answer>((resolve) => { job.pending = resolve; });
  job.pending = undefined;
  if (answer.action === 'cancel') throw new Cancelled();
  if (answer.applyToAll) job.applyAll = answer.action;
  setState(job, 'running');
  return answer.action;
}

/** A node is not going to be copied: count all of it as done so the bar can still reach the end. */
function accountFor(job: Job, node: PlanNode, how: 'skipped' | 'failed'): void {
  const files = node.kind === 'file' ? 1 : node.files;
  const bytes = node.kind === 'file' ? node.size : node.bytes;
  job[how] += files;
  job.filesDone += files;
  job.bytesDone += bytes;
  emit(job);
}

function failNode(job: Job, node: PlanNode, code: ExplorerErrorCode): void {
  job.error ??= code;
  accountFor(job, node, 'failed');
}

/** An error of the kind that means every further file would fail the same way. */
function isFatal(code: ExplorerErrorCode): boolean {
  return code === 'ssh-unreachable' || code === 'no_root' || code === 'not_found';
}

async function copyNodes(
  job: Job,
  nodes: PlanNode[],
  dirRel: string,
  listing: Map<string, ExistingKind>,
): Promise<void> {
  for (const node of nodes) {
    throwIfCancelled(job);
    if (!job.backend.isNameAllowed(node.name)) {
      failNode(job, node, 'invalid_path');
      continue;
    }
    const existing = listing.get(node.name);
    const isDir = node.kind === 'dir';

    // A folder dropped on a folder of the same name merges into it, so it is not a conflict.
    let name = node.name;
    let replace = false;
    if (existing && !(isDir && existing === 'dir')) {
      const action = await ask(job, node.name);
      if (action === 'skip') {
        accountFor(job, node, 'skipped');
        continue;
      }
      if (action === 'keep-both') name = uniqueName(node.name, listing, isDir);
      else if (isDir || existing !== 'file') {
        // Replacing a folder, or putting a file where a folder is, is not something a drop does.
        failNode(job, node, 'write_failed');
        continue;
      } else replace = true;
    }

    if (node.kind === 'dir') {
      await copyDirectory(job, node, dirRel, name, existing === 'dir' && name === node.name, listing);
      continue;
    }
    await copyFile(job, node, dirRel, name, replace, listing);
  }
}

async function copyDirectory(
  job: Job,
  node: PlanDir,
  parentRel: string,
  name: string,
  merge: boolean,
  listing: Map<string, ExistingKind>,
): Promise<void> {
  const made = await job.backend.mkdir(parentRel, name);
  if ('error' in made) {
    if (isFatal(made.code)) throw new Fatal(made.code);
    failNode(job, node, made.code);
    return;
  }
  listing.set(name, 'dir');
  const childRel = posixJoin(parentRel, name);
  let childListing = new Map<string, ExistingKind>();
  if (merge) {
    const listed = await job.backend.list(childRel);
    if ('error' in listed) {
      if (isFatal(listed.code)) throw new Fatal(listed.code);
      failNode(job, node, listed.code);
      return;
    }
    childListing = listed;
  }
  await copyNodes(job, node.children, childRel, childListing);
}

async function copyFile(
  job: Job,
  node: PlanFile,
  dirRel: string,
  name: string,
  replace: boolean,
  listing: Map<string, ExistingKind>,
): Promise<void> {
  job.current = name;
  emit(job);
  const before = job.bytesDone;
  let written = 0;
  const options: PutOptions = {
    srcPath: node.srcPath,
    dirRel,
    name,
    replace,
    signal: job.abort.signal,
    onBytes: (bytes) => {
      // A file that grew while it was copied must not push the total past what was promised.
      written = Math.min(written + bytes, node.size);
      job.bytesDone = before + written;
      emit(job);
    },
    // The name was free when the folder was listed and is taken now: the same question, asked late.
    clash: async (taken) => {
      const action = await ask(job, taken);
      if (action === 'skip') return null;
      if (action === 'keep-both') return { name: uniqueName(taken, listing, false), replace: false };
      return { name: taken, replace: true };
    },
  };
  let result: PutResult;
  try {
    result = await job.backend.put(options);
  } catch (err) {
    if (err instanceof Cancelled) throw err;
    console.error('[explorer-transfer] copy failed:', err instanceof Error ? err.message : err);
    result = { error: 'Failed to write file', code: 'write_failed' };
  }
  job.bytesDone = before + node.size;
  if ('cancelled' in result) throw new Cancelled();
  if ('skipped' in result) {
    job.skipped++;
    job.filesDone++;
  } else if ('error' in result) {
    if (isFatal(result.code)) throw new Fatal(result.code);
    job.failed++;
    job.filesDone++;
    job.error ??= result.code === 'conflict' ? 'write_failed' : result.code;
  } else {
    job.filesDone++;
    listing.set(name, 'file');
  }
  emit(job);
}

async function runJob(job: Job, sources: string[], rootListing: Map<string, ExistingKind>): Promise<void> {
  try {
    const plan: PlanNode[] = [];
    for (const source of sources) {
      const node = await scanSource(job, source, path.basename(source));
      if (node) plan.push(node);
      // What the user's drop was made of, for the trace: a folder named *.zip is the thing to look for.
      const isZip = path.extname(source).toLowerCase() === '.zip';
      const isDir = node?.kind === 'dir';
      if (isDir) job.srcDirs++;
      if (isZip) job.srcZips++;
      if (isZip && isDir) job.srcZipDirs++;
      if (isExtractionTemp(source)) job.srcTemp++;
    }
    throwIfCancelled(job);
    setState(job, 'running');
    await copyNodes(job, plan, job.destRelPath, rootListing);
    job.current = '';
    setState(job, 'done');
  } catch (err) {
    if (err instanceof Cancelled) {
      job.current = '';
      setState(job, 'cancelled');
    } else if (err instanceof Fatal) {
      job.error = err.code;
      job.current = '';
      setState(job, 'failed');
    } else {
      console.error('[explorer-transfer] job failed:', err instanceof Error ? err.message : err);
      job.error = 'write_failed';
      job.current = '';
      setState(job, 'failed');
    }
  } finally {
    job.backend.changed();
    jobs.delete(job.id);
    traceJob(job);
  }
}

// ─── The API main's IPC handlers use ────────────────────────────────────────

export interface StartTransferArgs {
  /** `webContents.id` of the window that asked: the only one that may cancel or answer. */
  ownerId: number;
  surfaceId: string;
  destRelPath: string;
  sources: unknown;
  /** Dropped items the window could not turn into a path: not files on disk, so never copied, but counted. */
  unreadable?: number;
  backend: TransferBackend;
  send: (progress: ExplorerTransferProgress) => void;
}

const invalid = (): ExplorerListError => ({ error: 'Invalid path', code: 'invalid_path' });
const noPath = (): ExplorerListError => ({ error: 'The dropped items are not files on disk', code: 'no_file' });

/**
 * Check the drop and the destination, then copy in the background. The reply is the job id, or the
 * reason nothing was started; the copy's own outcome arrives as progress.
 */
export async function startTransfer(args: StartTransferArgs): Promise<ExplorerTransferStart> {
  const { sources } = args;
  // Nothing on disk to copy and something dropped: say why, instead of the silence of an empty list.
  if (Array.isArray(sources) && sources.length === 0 && (args.unreadable ?? 0) > 0) return noPath();
  if (!Array.isArray(sources) || sources.length === 0 || sources.length > MAX_DROPPED_SOURCES) return invalid();
  if (typeof args.destRelPath !== 'string') return invalid();
  const paths: string[] = [];
  for (const source of sources) {
    if (typeof source !== 'string' || !path.isAbsolute(source) || source.includes('\0')) return invalid();
    paths.push(source);
  }
  const listing = await args.backend.list(args.destRelPath);
  if ('error' in listing) return listing;

  const job: Job = {
    id: crypto.randomUUID(),
    direction: 'in',
    ownerId: args.ownerId,
    surfaceId: args.surfaceId,
    destRelPath: args.destRelPath,
    backend: args.backend,
    send: args.send,
    abort: new AbortController(),
    state: 'scanning',
    bytesDone: 0,
    bytesTotal: 0,
    filesDone: 0,
    filesTotal: 0,
    skipped: args.unreadable ?? 0,
    failed: 0,
    current: '',
    lastSent: 0,
    unreadable: args.unreadable ?? 0,
    sources: paths.length,
    srcDirs: 0,
    srcZips: 0,
    srcZipDirs: 0,
    srcTemp: 0,
    dirs: 0,
    startedAt: Date.now(),
  };
  jobs.set(job.id, job);
  emit(job, true);
  void runJob(job, paths, listing);
  return { jobId: job.id };
}

/** Stop a job: the file in flight is dropped, nothing is left half-written under a final name. */
export function cancelTransfer(ownerId: number, jobId: unknown): boolean {
  const job = typeof jobId === 'string' ? jobs.get(jobId) : undefined;
  if (!job || job.ownerId !== ownerId) return false;
  job.abort.abort();
  job.pending?.({ action: 'cancel', applyToAll: false });
  job.onCancel?.();
  return true;
}

/** The user's answer to a name that exists. Accepted only while the job is waiting for one. */
export function resolveTransferConflict(
  ownerId: number,
  jobId: unknown,
  action: unknown,
  applyToAll: unknown,
): boolean {
  const job = typeof jobId === 'string' ? jobs.get(jobId) : undefined;
  if (!job || job.ownerId !== ownerId || job.state !== 'awaiting-conflict' || !job.pending) return false;
  if (action !== 'replace' && action !== 'keep-both' && action !== 'skip') return false;
  job.pending({ action, applyToAll: applyToAll === true });
  return true;
}

/** Jobs of a window that closed have nobody to answer them: stop them. */
export function cancelTransfersOf(ownerId: number): void {
  for (const job of jobs.values()) if (job.ownerId === ownerId) cancelTransfer(ownerId, job.id);
}

/** Test seam: the registry is module state. */
export function activeTransferCount(): number {
  return jobs.size;
}

// ─── Files leaving: progress for a drag out ─────────────────────────────────

/** What a drag-out job is handed to report with. */
export interface OutboundJob {
  /** Bytes sent so far. */
  update(bytesDone: number): void;
  /**
   * The file is all here (no error), or the copy ended early: `'cancelled'`, or why it failed. `outcome` says,
   * for a file that arrived, whether its drag started by itself or has to be made again.
   */
  finish(error?: ExplorerErrorCode | 'cancelled', outcome?: 'dragged' | 'ready' | 'saved'): void;
}

const NO_BACKEND: TransferBackend = {
  isNameAllowed: () => false,
  list: async () => ({ error: 'Not a copy into the explorer', code: 'invalid_path' }),
  mkdir: async () => ({ error: 'Not a copy into the explorer', code: 'invalid_path' }),
  put: async () => ({ error: 'Not a copy into the explorer', code: 'invalid_path' }),
  changed: () => undefined,
};

/**
 * The bar's entry for a file that is being pulled out of the explorer by a drop (an ssh file, whose bytes
 * are read when the drop asks for them). The copying is not this engine's; it only owns the numbers, the
 * throttling and the Cancel, so the user sees one kind of progress whichever way the files go.
 */
export function startOutboundJob(args: {
  ownerId: number;
  surfaceId: string;
  name: string;
  bytesTotal: number;
  send: (progress: ExplorerTransferProgress) => void;
  /** Stops the sending; called by a Cancel. */
  onCancel: () => void;
  /** Why the file is coming: to be dragged, or because the user chose Download to…. */
  purpose?: 'drag' | 'save';
}): OutboundJob {
  const job: Job = {
    id: crypto.randomUUID(),
    direction: 'out',
    ownerId: args.ownerId,
    surfaceId: args.surfaceId,
    destRelPath: '',
    backend: NO_BACKEND,
    send: args.send,
    abort: new AbortController(),
    state: 'running',
    bytesDone: 0,
    bytesTotal: args.bytesTotal,
    filesDone: 0,
    filesTotal: 1,
    skipped: 0,
    failed: 0,
    current: args.name,
    lastSent: 0,
    onCancel: args.onCancel,
    purpose: args.purpose ?? 'drag',
    sources: 1,
    unreadable: 0,
    srcDirs: 0,
    srcZips: 0,
    srcZipDirs: 0,
    srcTemp: 0,
    dirs: 0,
    startedAt: Date.now(),
  };
  jobs.set(job.id, job);
  emit(job, true);
  let ended = false;
  return {
    update(bytesDone) {
      if (ended) return;
      job.bytesDone = bytesDone;
      emit(job);
    },
    finish(error, outcome) {
      if (ended) return;
      ended = true;
      // A file that arrived keeps its name, so the bar can say which one is ready to drag.
      if (error) job.current = '';
      if (error === 'cancelled') {
        job.state = 'cancelled';
      } else if (error) {
        job.state = 'failed';
        job.error = error;
      } else {
        job.bytesDone = job.bytesTotal;
        job.filesDone = 1;
        job.state = 'done';
        job.outcome = outcome;
      }
      emit(job, true);
      jobs.delete(job.id);
      traceJob(job);
    },
  };
}

// ─── Backends ───────────────────────────────────────────────────────────────

function errnoOf(err: unknown): ExplorerListError {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') return { error: 'Folder not found', code: 'not_found' };
  if (code === 'ENOTDIR') return { error: 'Not a folder', code: 'not_a_directory' };
  if (code === 'EACCES' || code === 'EPERM' || code === 'EBUSY' || code === 'EROFS') {
    return { error: 'Permission denied', code: 'denied' };
  }
  // The text of a Node fs error carries the absolute path, with the account name in it.
  console.error('[explorer-transfer] write failed:', (err as Error | undefined)?.message ?? err);
  return { error: 'Failed to write file', code: 'write_failed' };
}

/**
 * Copy into a folder of this machine: a Windows folder, or a WSL folder through its share. Every
 * folder the backend touches is resolved through `resolveInRoot` each time, so a link swapped in
 * for a folder between two files is refused rather than followed.
 */
export function localBackend(root: string, onChanged: (anyPathInside: string) => void): TransferBackend {
  return {
    isNameAllowed: isSafeLocalName,

    async list(dirRel) {
      const dir = await resolveInRoot(root, dirRel, 'dir');
      if ('error' in dir) return dir;
      try {
        const map = new Map<string, ExistingKind>();
        for (const entry of await fs.promises.readdir(dir.abs, { withFileTypes: true })) {
          map.set(entry.name, entry.isSymbolicLink() ? 'other' : entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : 'other');
        }
        return map;
      } catch (err) {
        return errnoOf(err);
      }
    },

    async mkdir(parentRel, name) {
      if (!isSafeLocalName(name)) return invalid();
      const parent = await resolveInRoot(root, parentRel, 'dir');
      if ('error' in parent) return parent;
      const target = path.join(parent.abs, name);
      try {
        await fs.promises.mkdir(target);
        return { ok: true };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return errnoOf(err);
      }
      try {
        const st = await fs.promises.lstat(target);
        if (st.isSymbolicLink()) return { error: 'Path is outside the root', code: 'outside_root' };
        return st.isDirectory() ? { ok: true } : { error: 'A file has that name', code: 'conflict' };
      } catch (err) {
        return errnoOf(err);
      }
    },

    async put(options) {
      if (!isSafeLocalName(options.name)) return invalid();
      const dir = await resolveInRoot(root, options.dirRel, 'dir');
      if ('error' in dir) return dir;
      const temp = path.join(dir.abs, `.wmux-upload.${crypto.randomBytes(8).toString('hex')}`);
      const discard = (): Promise<void> => fs.promises.rm(temp, { force: true }).catch(() => undefined);

      let source: Stats;
      try {
        source = await fs.promises.stat(options.srcPath);
        await pipeline(
          fs.createReadStream(options.srcPath),
          new Transform({
            transform(chunk: Buffer, _encoding, done) {
              options.onBytes(chunk.length);
              done(null, chunk);
            },
          }),
          fs.createWriteStream(temp, { flags: 'wx' }),
          { signal: options.signal },
        );
      } catch (err) {
        await discard();
        if (options.signal.aborted) return { cancelled: true };
        return errnoOf(err);
      }
      // The copy keeps the original's modified time, as a copy in Explorer does.
      await fs.promises.utimes(temp, source.atime, source.mtime).catch(() => undefined);

      let decision = { name: options.name, replace: options.replace };
      for (let attempt = 0; attempt < 3; attempt++) {
        if (!isSafeLocalName(decision.name)) {
          await discard();
          return invalid();
        }
        const target = path.join(dir.abs, decision.name);
        const existing = await fs.promises.lstat(target).catch(() => null);
        if (existing) {
          if (existing.isSymbolicLink()) {
            await discard();
            return { error: 'Path is outside the root', code: 'outside_root' };
          }
          if (!decision.replace) {
            const answer = await options.clash(decision.name);
            if (!answer) {
              await discard();
              return { skipped: true };
            }
            decision = answer;
            continue;
          }
          if (!existing.isFile()) {
            await discard();
            return { error: 'Failed to write file', code: 'write_failed' };
          }
        }
        try {
          // Replaces the file on both Windows and POSIX; `existing` above is what keeps it from
          // replacing anything the user did not answer Replace for.
          await fs.promises.rename(temp, target);
          return { ok: true };
        } catch (err) {
          await discard();
          return errnoOf(err);
        }
      }
      await discard();
      return { error: 'Failed to write file', code: 'write_failed' };
    },

    changed() {
      onChanged(root);
    },
  };
}

/** Copy into the remote checkout of an ssh workspace: never a local path, whatever happens. */
export function sshBackend(target: SshTarget): TransferBackend {
  return {
    isNameAllowed: isValidEntryName,

    async list(dirRel) {
      const listed = await remoteListDir(target, dirRel, { showHidden: true });
      if ('error' in listed) return listed;
      const map = new Map<string, ExistingKind>();
      for (const entry of listed.entries) map.set(entry.name, entry.kind === 'symlink' ? 'other' : entry.kind);
      // A listing cut short at the entry cap is not the whole folder: a name it does not show may
      // still be taken. The finishing step refuses to overwrite and asks the same question late.
      return map;
    },

    mkdir: (parentRel, name) => remoteUploadMkdir(target, parentRel, name),

    put: (options) => remoteUploadFile(target, options),

    changed() {
      // Every call above already told the exec layer a write happened; nothing is held here.
    },
  };
}
