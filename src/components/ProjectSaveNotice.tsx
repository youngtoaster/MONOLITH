import { TriangleAlert, X } from 'lucide-react';
import { useDawStore } from '../store/useDawStore';

export function ProjectSaveNotice() {
  const error = useDawStore(s => s.projectSaveError);
  const saving = useDawStore(s => s.savingProject);
  const retry = useDawStore(s => s.requestSaveProject);
  const saveAs = useDawStore(s => s.openSaveModal);
  const dismiss = useDawStore(s => s.dismissProjectSaveError);
  const takeNeedsRetry = useDawStore(s => s.recordingStopAwaitingRetry);
  const retryTake = useDawStore(s => s.stop);
  if (takeNeedsRetry) return (
    <aside className="project-save-notice" aria-label="Recording take still finishing">
      <TriangleAlert size={15} aria-hidden="true" />
      <p role="status">The audio device is still finishing its last block. The WAV stays in this project.</p>
      <button type="button" onClick={retryTake}>Retry finishing take</button>
    </aside>
  );
  if (!error) return null;
  // The missing source could now contain another song's same-named takes.
  // Save As also needs a verified live preset. A different destination
  // helps ordinary disk or document conflicts, not a failed plug-in read.
  const cannotSaveAs = /original project folder|^Save failed: Could not capture plug-in:/i.test(error);
  return (
    <aside className="project-save-notice" aria-label="Project not saved">
      <TriangleAlert size={15} aria-hidden="true" />
      <p role="alert" title={error}>{error}</p>
      <button type="button" disabled={saving} onClick={() => void retry()}>
        {saving ? 'Saving…' : 'Retry save'}
      </button>
      {!cannotSaveAs && (
        <button type="button" disabled={saving} onClick={() => saveAs('save-as')}>Save As…</button>
      )}
      <button type="button" aria-label="Dismiss save error" title="Keep editing" onClick={dismiss}>
        <X size={14} aria-hidden="true" />
      </button>
    </aside>
  );
}
