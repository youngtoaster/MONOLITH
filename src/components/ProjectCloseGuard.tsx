import { getCurrentWindow } from '@tauri-apps/api/window';
import { useEffect, useRef, useState } from 'react';
import { isTauriRuntime } from '../engine/tauriBridge';
import { recordingBusy, useDawStore } from '../store/useDawStore';
import { SaveProjectModal } from './SaveProjectModal';

export function ProjectCloseGuard() {
  const dialog = useRef<HTMLDialogElement>(null);
  const busy = useRef(false);
  const awaitingName = useRef(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const title = useDawStore(s => s.projectTitle);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    const listener = getCurrentWindow().onCloseRequested(event => {
      const state = useDawStore.getState();
      if (!active) { event.preventDefault(); return; }
      if (state.isRecording || recordingBusy()) {
        event.preventDefault();
        state.showToast('Stop recording and let the take finish saving before closing.');
        return;
      }
      if (busy.current || state.saveModalOpen || state.hasUnsavedChanges) {
        event.preventDefault();
        if (!busy.current && !state.saveModalOpen && !dialog.current?.open) {
          setError(''); dialog.current?.showModal();
        }
      }
    });
    return () => { active = false; void listener.then(unlisten => unlisten()); };
  }, []);

  const report = (err: unknown) => { setError(String(err)); useDawStore.getState().showToast(String(err)); };
  const finishSave = async () => {
    if (useDawStore.getState().hasUnsavedChanges) {
      useDawStore.getState().showToast('The project changed while saving. Save again before closing.');
      return;
    }
    await getCurrentWindow().destroy();
  };
  const save = async () => {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    try {
      if (await useDawStore.getState().requestSaveProject()) await finishSave();
      else {
        awaitingName.current = useDawStore.getState().saveModalOpen;
        dialog.current?.close();
      }
    } catch (err) { report(err); }
    finally { busy.current = false; setSaving(false); }
  };
  return <>
    <SaveProjectModal onCancelled={() => { awaitingName.current = false; }} onSaved={() => {
      if (awaitingName.current) { awaitingName.current = false; void finishSave().catch(report); }
    }}/>
    <dialog ref={dialog} aria-labelledby="close-project-title" className="fade-editor"
      onCancel={event => { if (busy.current) event.preventDefault(); }}>
      <h2 id="close-project-title">Save changes to {title}?</h2>
      <p>Your latest edits will be lost if you close without saving.</p>
      <p role="alert">{error}</p>
      <footer>
        <button autoFocus disabled={saving} onClick={() => dialog.current?.close()}>Cancel</button>
        <button disabled={saving} onClick={() => void getCurrentWindow().destroy().catch(report)}>Discard and close</button>
        <button disabled={saving} onClick={() => void save()}>{saving ? 'Saving…' : 'Save and close'}</button>
      </footer>
    </dialog>
  </>;
}
