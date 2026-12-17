import { AudioLines, Save } from 'lucide-react';
import { useDawStore } from '../store/useDawStore';

export function StemImportBar() {
  const jobs = useDawStore(s => s.stemImports);
  const saveQueued = useDawStore(s => s.stemSaveQueued);
  const finish = useDawStore(s => s.finishStemBatch);
  const job = jobs[0];
  if (!job) return null;
  const { done, total, phase, filename } = job;
  const label = job.reference ? 'Analyzing reference'
    : phase === 'preparing' ? 'Preparing import'
    : phase === 'placing' ? 'Placing audio'
    : phase === 'review' ? 'Review skipped files'
    : 'Importing ' + (done + 1) + ' of ' + total;
  return (
    <aside className="stem-import-bar" aria-label="Audio import">
      <AudioLines aria-hidden="true" size={15} />
      <strong role="status">{label}</strong>
      <span className="stem-name" title={filename}>{filename}</span>
      {jobs.length > 1 && <span>+{jobs.length - 1} more</span>}
      {saveQueued && <span className="stem-save" role="status"><Save aria-hidden="true" size={12} />Save queued</span>}
      {phase === 'reading' && done + 1 < total &&
        <button type="button" disabled={job.finishing} onClick={() => finish(job.id)}
          title="Keep the files processed so far and skip the rest of this batch">
          {job.finishing ? 'Finishing…' : 'Finish after this file'}
        </button>}
      <div role="progressbar" aria-label="Audio files processed" aria-valuemin={0}
        aria-valuemax={total} aria-valuenow={done} aria-valuetext={done + ' of ' + total + ' files processed'}>
        <div style={{ width: (done / total) * 100 + '%' }} />
      </div>
    </aside>
  );
}
