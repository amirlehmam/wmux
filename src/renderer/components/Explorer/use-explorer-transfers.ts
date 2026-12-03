import { useCallback, useEffect, useRef, useState } from 'react';
import type { ExplorerConflictAction, ExplorerTransferProgress, ExplorerTransferStart } from '../../../shared/types';
import { isSettled, refusedView, upsertJob, type TransferView } from './explorer-transfer-state';

export interface ExplorerTransfers {
  jobs: TransferView[];
  /** Copy dropped files into `destRelPath` ('' = the root). Returns at once; progress follows. */
  start: (destRelPath: string, files: File[]) => void;
  cancel: (jobId: string) => void;
  resolve: (jobId: string, action: ExplorerConflictAction, applyToAll: boolean) => void;
  dismiss: (jobId: string) => void;
}

/**
 * The copies this panel's pane has going, from main's progress messages. The jobs live in main:
 * this only listens, so a panel that remounts (a workspace switch) simply hears the next message and
 * a job it never saw start still shows up. `onSettled` fires once per job that ends in a state that
 * may have changed what the folder holds — the panel reloads its tree there.
 */
export function useExplorerTransfers(surfaceId: string | null, onSettled: (job: TransferView) => void): ExplorerTransfers {
  const [jobs, setJobs] = useState<TransferView[]>([]);
  const settledRef = useRef(onSettled);
  settledRef.current = onSettled;
  const surfaceRef = useRef(surfaceId);
  surfaceRef.current = surfaceId;
  const reported = useRef(new Set<string>());
  const refusals = useRef(0);

  useEffect(() => {
    const bridge = window.wmux?.explorer?.transfer;
    if (!bridge) return undefined;
    return bridge.onProgress((progress: ExplorerTransferProgress) => {
      setJobs((current) => upsertJob(current, progress));
      if (isSettled(progress.state) && !reported.current.has(progress.jobId)) {
        reported.current.add(progress.jobId);
        settledRef.current(progress);
      }
    });
  }, []);

  const start = useCallback((destRelPath: string, files: File[]) => {
    const surface = surfaceRef.current;
    const bridge = window.wmux?.explorer?.transfer;
    if (!surface || !bridge || files.length === 0) return;
    void bridge.start(surface, destRelPath, files).then((result: ExplorerTransferStart) => {
      if ('error' in result) {
        refusals.current += 1;
        setJobs((current) => upsertJob(current, refusedView(`refused-${refusals.current}`, surface, destRelPath, result.code)));
      }
    }).catch(() => {
      refusals.current += 1;
      setJobs((current) => upsertJob(current, refusedView(`refused-${refusals.current}`, surface, destRelPath, 'write_failed')));
    });
  }, []);

  const cancel = useCallback((jobId: string) => { void window.wmux?.explorer?.transfer?.cancel(jobId); }, []);
  const resolve = useCallback((jobId: string, action: ExplorerConflictAction, applyToAll: boolean) => {
    void window.wmux?.explorer?.transfer?.resolve(jobId, action, applyToAll);
  }, []);
  const dismiss = useCallback((jobId: string) => {
    reported.current.delete(jobId);
    setJobs((current) => current.filter((job) => job.jobId !== jobId));
  }, []);

  return { jobs, start, cancel, resolve, dismiss };
}
