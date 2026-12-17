import { TriangleAlert, X } from 'lucide-react';
import { useDawStore } from '../store/useDawStore';

export function ProjectSaveNotice() {
  const error = useDawStore(s => s.projectSaveError);
  const saving = useDawStore(s => s.savingProject);
  const retry = useDawStore(s => s.requestSaveProject);
  const saveAs = useDawStore(s => s.openSaveModal);
  const dismiss = useDawStore(s => s.dismissProjectSaveError);
  if (!error) return null;
  // The missing source could now contain another song's same-named takes.
  // For ordinary disk errors and newer edits in the same folder, keep Save As.
  const cannotLocateSource = /original project folder/i.test(error);
  return (
    <aside className="project-save-notice" aria-label="Project not saved">
      <TriangleAlert size={15} aria-hidden="true" />
      <p role="alert" title={error}>{error}</p>
      <button type="button" disabled={saving} onClick={() => void retry()}>
        {saving ? 'Saving…' : 'Retry save'}
      </button>
      {!cannotLocateSource && (
        <button type="button" disabled={saving} onClick={() => saveAs('save-as')}>Save As…</button>
      )}
      <button type="button" aria-label="Dismiss save error" title="Keep editing" onClick={dismiss}>
        <X size={14} aria-hidden="true" />
      </button>
    </aside>
  );
}
