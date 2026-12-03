import React, { useState } from 'react';
import { useT } from '../../i18n';
import type { ExplorerConflictAction } from '../../../shared/types';
import {
  formatBytes, isSettled, progressFraction, transferErrorKey, type TransferView,
} from './explorer-transfer-state';

interface ExplorerTransferBarProps {
  jobs: TransferView[];
  onCancel: (jobId: string) => void;
  onResolve: (jobId: string, action: ExplorerConflictAction, applyToAll: boolean) => void;
  onDismiss: (jobId: string) => void;
}

/**
 * The copies in flight, under the tree: a bar with counts and the file being copied, a Cancel,
 * and — when a name already exists — the question, in place. Nothing here is modal: the tree above
 * stays usable for as long as a copy takes, which over ssh can be minutes.
 */
export function ExplorerTransferBar({ jobs, onCancel, onResolve, onDismiss }: ExplorerTransferBarProps): React.JSX.Element | null {
  if (jobs.length === 0) return null;
  return (
    <div className="explorer-transfers" role="region" aria-live="polite">
      {jobs.map((job) => (
        <TransferRow key={job.jobId} job={job} onCancel={onCancel} onResolve={onResolve} onDismiss={onDismiss} />
      ))}
    </div>
  );
}

function TransferRow({ job, onCancel, onResolve, onDismiss }: { job: TransferView } & Omit<ExplorerTransferBarProps, 'jobs'>): React.JSX.Element {
  const t = useT();
  const [applyToAll, setApplyToAll] = useState(false);
  const settled = isSettled(job.state);
  const fraction = progressFraction(job);

  let status: string;
  if (job.state === 'scanning') {
    status = t('explorer.transfer.scanning', 'Preparing…');
  } else if (job.state === 'cancelled') {
    status = t('explorer.transfer.cancelled', 'Copy cancelled');
  } else if (job.state === 'failed') {
    status = job.error ? t(transferErrorKey(job.error), job.error) : t('explorer.transfer.failed', 'Copy failed');
  } else if (job.state === 'done' && job.direction === 'out' && job.outcome === 'saved') {
    status = t('explorer.transfer.saved', 'Saved “{name}”').replace('{name}', job.current);
  } else if (job.state === 'running' && job.direction === 'out' && job.purpose === 'save') {
    status = t('explorer.transfer.downloading', 'Downloading “{name}” · {size}')
      .replace('{name}', job.current)
      .replace('{size}', `${formatBytes(job.bytesDone)} / ${formatBytes(job.bytesTotal)}`);
  } else if (job.state === 'done' && job.direction === 'out') {
    status = t('explorer.transfer.readyToDrag', '“{name}” is ready: drag it out again').replace('{name}', job.current);
  } else if (job.state === 'running' && job.direction === 'out') {
    status = t('explorer.transfer.fetching', 'Getting “{name}” to drag out · {size}')
      .replace('{name}', job.current)
      .replace('{size}', `${formatBytes(job.bytesDone)} / ${formatBytes(job.bytesTotal)}`);
  } else if (job.state === 'done') {
    status = job.failed > 0
      ? t('explorer.transfer.partial', '{count} files could not be copied').replace('{count}', String(job.failed))
      : t('explorer.transfer.done', 'Copied {count} files').replace('{count}', String(job.filesDone - job.skipped));
  } else {
    status = t('explorer.transfer.progress', '{done} of {total} files · {size}')
      .replace('{done}', String(job.filesDone))
      .replace('{total}', String(job.filesTotal))
      .replace('{size}', `${formatBytes(job.bytesDone)} / ${formatBytes(job.bytesTotal)}`);
  }

  const problem = job.state === 'failed' || (job.state === 'done' && job.failed > 0);
  return (
    <div className={`explorer-transfer${problem ? ' explorer-transfer--problem' : ''}`}>
      <div className="explorer-transfer__line">
        <span className="explorer-transfer__status" title={job.current || undefined}>{status}</span>
        {settled ? (
          <button type="button" className="explorer-transfer__btn" onClick={() => onDismiss(job.jobId)}>
            {t('explorer.transfer.dismiss', 'Dismiss')}
          </button>
        ) : (
          <button type="button" className="explorer-transfer__btn" onClick={() => onCancel(job.jobId)}>
            {t('explorer.transfer.cancel', 'Cancel')}
          </button>
        )}
      </div>
      {!settled && (
        <div
          className="explorer-transfer__track"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(fraction * 100)}
        >
          <div
            className={`explorer-transfer__fill${job.state === 'scanning' ? ' explorer-transfer__fill--indeterminate' : ''}`}
            style={{ width: `${Math.round(fraction * 100)}%` }}
          />
        </div>
      )}
      {!settled && job.state === 'running' && job.current && (
        <div className="explorer-transfer__file">{job.current}</div>
      )}
      {job.state === 'awaiting-conflict' && (
        <div className="explorer-transfer__ask">
          <div className="explorer-transfer__file">
            {t('explorer.transfer.exists', '“{name}” already exists here').replace('{name}', job.current)}
          </div>
          <div className="explorer-transfer__choices">
            <button type="button" className="explorer-transfer__btn" onClick={() => onResolve(job.jobId, 'replace', applyToAll)}>
              {t('explorer.transfer.replace', 'Replace')}
            </button>
            <button type="button" className="explorer-transfer__btn" onClick={() => onResolve(job.jobId, 'keep-both', applyToAll)}>
              {t('explorer.transfer.keepBoth', 'Keep both')}
            </button>
            <button type="button" className="explorer-transfer__btn" onClick={() => onResolve(job.jobId, 'skip', applyToAll)}>
              {t('explorer.transfer.skip', 'Skip')}
            </button>
          </div>
          <label className="explorer-transfer__all">
            <input type="checkbox" checked={applyToAll} onChange={(e) => setApplyToAll(e.target.checked)} />
            {t('explorer.transfer.applyAll', 'Do this for all conflicts')}
          </label>
        </div>
      )}
    </div>
  );
}
