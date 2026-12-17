import { getCurrentWindow } from '@tauri-apps/api/window';
import { useEffect, useRef, useState } from 'react';
import { engineBridge, isTauriRuntime } from '../engine/tauriBridge';
import { recordingBusy, useDawStore } from '../store/useDawStore';
import { SaveProjectModal } from './SaveProjectModal';

export function ProjectCloseGuard() {
  const dialog = useRef<HTMLDialogElement>(null);
  const takeDialog = useRef<HTMLDialogElement>(null);
  const failure = useDawStore(s => s.recordingFailure);
  const [folderError, setFolderError] = useState('');
  const busy = useRef(false);
  const awaitingName = useRef(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [unverified, setUnverified] = useState(false);
  const title = useDawStore(s => s.projectTitle);

  useEffect(() => {
    if (failure && !takeDialog.current?.open) {
      setFolderError('');
      takeDialog.current?.showModal();
    }
  }, [failure]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    const blocked = () => {
      const state = useDawStore.getState();
      if (!active || busy.current || dialog.current?.open || state.recordingFailure || state.saveModalOpen) return true;
      if (state.isRecording || recordingBusy()) {
        state.showToast('Stop recording and let the take finish saving before closing.');
        return true;
      }
      if (engineBridge.bounceBusy) {
        state.showToast('Cancel the export or let it finish before closing.');
        return true;
      }
      if (state.logicPlaybackBusy) {
        state.showToast('Let the playback switch finish before closing.');
        return true;
      }
      if (state.savingProject) {
        state.showToast('Let the project finish saving before closing.');
        return true;
      }
      if (state.stemImports.length) {
        state.showToast('Let the audio import finish before closing.');
        return true;
      }
      return false;
    };
    const listener = getCurrentWindow().onCloseRequested(async event => {
      if (blocked()) { event.preventDefault(); return; }
      const probe = useDawStore.getState().refreshPluginEdits();
      let warning: string | undefined;
      if (probe) {
        busy.current = true;
        try { warning = await probe; }
        catch (err) {
          event.preventDefault();
          if (active) useDawStore.getState().showToast(String(err));
          return;
        } finally { busy.current = false; }
        if (blocked()) { event.preventDefault(); return; }
      }
      const state = useDawStore.getState();
      if (warning || state.hasUnsavedChanges) {
        event.preventDefault();
        setUnverified(!!warning);
        setError(warning ?? state.projectSaveError ?? '');
        dialog.current?.showModal();
      }
    });
    return () => { active = false; void listener.then(unlisten => unlisten()); };
  }, []);

  const dismissFailure = () => {
    takeDialog.current?.close();
    useDawStore.getState().dismissRecordingFailure();
  };
  const report = (err: unknown) => { setError(String(err)); useDawStore.getState().showToast(String(err)); };
  const finishSave = async (retry = false) => {
    const probe = useDawStore.getState().refreshPluginEdits();
    const warning = probe && await probe;
    const state = useDawStore.getState();
    if (engineBridge.bounceBusy || state.isRecording || recordingBusy() || state.recordingFailure || state.stemImports.length || state.savingProject) return;
    setUnverified(!!warning);
    if (warning || state.hasUnsavedChanges) {
      const message = warning ?? (retry ? '' : 'The project changed while saving. Save again before closing.');
      if (dialog.current?.open) setError(message);
      else state.showToast(message);
      return;
    }
    await getCurrentWindow().destroy();
  };
  const save = async () => {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    try {
      if (unverified) await finishSave(true);
      else if (await useDawStore.getState().requestSaveProject()) await finishSave();
      else {
        const state = useDawStore.getState();
        if (state.projectSaveError && !state.saveModalOpen) {
          setError(state.projectSaveError);
          return;
        }
        awaitingName.current = state.saveModalOpen;
        dialog.current?.close();
      }
    } catch (err) { report(err); }
    finally { busy.current = false; setSaving(false); }
  };
  return <>
    <dialog ref={takeDialog} aria-labelledby="recording-error-title" className="fade-editor"
      onCancel={dismissFailure}>
      <h2 id="recording-error-title">Could not finish the recording</h2>
      <p role="alert">{failure?.message}</p>
      <p>The take wasn't added to the timeline. Check the original project folder for a recoverable WAV:</p>
      <p className="break-all">{failure?.bundleDir}/{failure?.wavRel}</p>
      {folderError && <p role="alert">{folderError}</p>}
      <footer>
        <button onClick={() => failure && void engineBridge.openPathInExplorer(failure.bundleDir)
          .catch(err => setFolderError(String(err)))}>Show project folder</button>
        <button autoFocus onClick={dismissFailure}>Keep editing</button>
      </footer>
    </dialog>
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
        <button disabled={saving} onClick={() => void save()}>
          {unverified ? (saving ? 'Checking…' : 'Retry check') : (saving ? 'Saving…' : 'Save and close')}
        </button>
      </footer>
    </dialog>
  </>;
}
