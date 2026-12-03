// ─── Explorer: dropping files in — pure state helpers ────────────────────────
// Same split as explorer-state.ts: what the unit tests point at, with no React,
// store or IPC in it.

import type {
  ExplorerErrorCode,
  ExplorerTransferProgress,
  ExplorerTransferState,
} from '../../../shared/types';
import type { TranslationKey } from '../../i18n';
import type { ExplorerRow } from './explorer-state';
import { explorerErrorKey } from './explorer-errors';
export { dragFileName } from '../../../shared/drag-file-name';

/**
 * Is this drag carrying files from outside the window? Dragging a tab or a
 * workspace carries its own type (`application/wmux-surface` and friends) and no
 * `Files`, so the explorer never takes those for something to copy.
 */
export function carriesFiles(types: ArrayLike<string> | undefined | null): boolean {
  if (!types) return false;
  return Array.prototype.includes.call(types, 'Files');
}

/**
 * The folder a drop lands in, as a rel-path ('' = the root): the row's own folder for a folder
 * row, the folder holding it for a file row, the root for anywhere else in the panel.
 */
export function dropTargetFor(row: ExplorerRow | null): string {
  if (!row) return '';
  if (row.entry.kind === 'dir') return row.relPath;
  const slash = row.relPath.lastIndexOf('/');
  return slash < 0 ? '' : row.relPath.slice(0, slash);
}

export function isSettled(state: ExplorerTransferState): boolean {
  return state === 'done' || state === 'cancelled' || state === 'failed';
}

/** 1536 -> "1.5 KB". Not translated: the units are the same in every language the panel ships. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** 0..1, and 0 for a job with nothing to measure yet. Bytes when there are any, else files. */
export function progressFraction(job: Pick<ExplorerTransferProgress, 'bytesDone' | 'bytesTotal' | 'filesDone' | 'filesTotal'>): number {
  const [done, total] = job.bytesTotal > 0
    ? [job.bytesDone, job.bytesTotal]
    : [job.filesDone, job.filesTotal];
  return total > 0 ? Math.min(1, Math.max(0, done / total)) : 0;
}

/** One job as the bar shows it: main's progress, or the refusal of a start that never became a job. */
export type TransferView = ExplorerTransferProgress;

/** A drop that was refused before a job existed, shown in the same place and the same way. */
export function refusedView(id: string, surfaceId: string, destRelPath: string, code: ExplorerErrorCode): TransferView {
  return {
    jobId: id, surfaceId, destRelPath, state: 'failed', error: code,
    bytesDone: 0, bytesTotal: 0, filesDone: 0, filesTotal: 0, skipped: 0, failed: 0, current: '',
  };
}

/** Insert or replace by job id, keeping the order jobs were started in. A settled job is never revived by a late message. */
export function upsertJob(jobs: TransferView[], next: TransferView): TransferView[] {
  const at = jobs.findIndex((job) => job.jobId === next.jobId);
  // A file fetched for a drag that then began by itself has nothing left to say: the drag is on its way.
  if (next.direction === 'out' && next.state === 'done' && next.outcome === 'dragged') {
    return at < 0 ? jobs : jobs.filter((job) => job.jobId !== next.jobId);
  }
  if (at < 0) return [...jobs, next];
  if (isSettled(jobs[at].state) && !isSettled(next.state)) return jobs;
  const copy = jobs.slice();
  copy[at] = next;
  return copy;
}

/** The message for a code: the explorer's own wording, except where "file too large to view" would be wrong. */
export function transferErrorKey(code: ExplorerErrorCode): TranslationKey {
  return code === 'too_large' ? 'explorer.transfer.error.tooMany' : explorerErrorKey(code);
}

/**
 * Which rows can be dragged out. A link never (the jail will not follow it). On an ssh workspace a file
 * only: it leaves by being pulled as one file, so there is nothing for a folder to be.
 */
export function canDragOut(row: Pick<ExplorerRow, 'entry'>, remote: boolean): boolean {
  const kind = row.entry.kind;
  if (kind === 'symlink') return false;
  return remote ? kind === 'file' : true;
}
