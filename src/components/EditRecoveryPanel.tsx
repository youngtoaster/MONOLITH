import { useEffect, useState } from 'react';
import { History, Trash2 } from 'lucide-react';
import type { EditRecoverySummary } from '../engine/editRecovery';
import { engineBridge } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';

function localTime(raw: string) {
  const stamp = Date.parse(raw);
  return Number.isFinite(stamp) ? new Date(stamp).toLocaleString() : 'Date unavailable';
}

function size(bytes: number) {
  return bytes < 1024 * 1024 ? Math.ceil(bytes / 1024) + ' KiB' :
    (bytes / (1024 * 1024)).toFixed(1) + ' MiB';
}

interface Props {
  busy: boolean;
  setBusy: (value: boolean) => void;
}

export function EditRecoveryPanel({ busy, setBusy }: Props) {
  const enabled = useDawStore(s => s.editRecoveryEnabled);
  const setEnabled = useDawStore(s => s.setEditRecoveryEnabled);
  const writing = useDawStore(s => s.editRecoveryBusy);
  const captureError = useDawStore(s => s.editRecoveryError);
  const saved = useDawStore(s => s.lastEditRecoveryAt);
  const capture = useDawStore(s => s.captureEditRecovery);
  const restore = useDawStore(s => s.restoreEditRecovery);
  const dirty = useDawStore(s => s.hasUnsavedChanges);
  const paused = useDawStore(s => s.isPlaying || s.isRecording || s.recordingFailure != null ||
    s.savingProject || !!s.stemImports.length || !!s.sessionAudio || s.updatingNow);
  const [copies, setCopies] = useState<EditRecoverySummary[] | null>(null);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);

  useEffect(() => {
    if (writing) return;
    let active = true;
    void engineBridge.listEditRecoveries().then(versions => {
      if (active) setCopies(versions ?? []);
    }).catch(err => {
      if (active) setError(String(err));
    });
    return () => { active = false; };
  }, [revision, writing, saved]);

  async function runAction(id: string, remove: boolean) {
    setBusy(true);
    setError(null);
    try {
      if (remove) {
        await engineBridge.removeEditRecovery(id);
        setRemoving(null);
        setRevision(n => n + 1);
      } else {
        await restore(id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const unavailable = busy || writing;
  return <section className="edit-recovery" aria-label="Local recovery copies">
    <div className="recovery-intro">
      <div>
        <label><input type="checkbox" checked={enabled} disabled={busy}
          onChange={event => setEnabled(event.target.checked)}/>Keep local recovery copies</label>
        <p>Once a minute, MONOLITH copies unsaved edits and their audio while playback is stopped.
          Opening a copy creates a new project.</p>
        <p>Up to 3 versions per session, 12 total and 2 GiB. Turning this off keeps existing copies.</p>
      </div>
      <button type="button" className="library-primary" disabled={unavailable || !enabled || !dirty || paused}
        onClick={() => { setError(null); void capture(true); }}>Create copy now</button>
    </div>
    <div className="recovery-info" role="status">
      <History size={14}/>
      {writing ? 'Copying edits and audio…' : !enabled ? 'Automatic copies are off.' :
        paused ? 'Copies paused while playback or another project operation is active.' :
        !dirty ? 'No unsaved edits.' : saved ? 'Last copied ' + localTime(saved) :
        'Ready to copy unsaved edits.'}
    </div>
    {captureError && <p className="recovery-error" role="alert">{captureError}</p>}
    {error && <p className="recovery-error" role="alert">{error}
      <button disabled={unavailable} onClick={() => { setError(null); setRevision(n => n + 1); }}>Refresh list</button>
    </p>}
    {copies === null ? !error && !writing && <p>Checking for local copies…</p> :
      !copies.length ? <p className="library-empty">No recovery copies on this computer yet.</p> :
      <ul className="session-list">{copies.map(copy =>
        <li key={copy.id}>
          <div className="session-name">
            <strong title={copy.title}>{copy.title}</strong>
            <time dateTime={copy.savedAt}>{localTime(copy.savedAt)}</time>
            {!copy.unreadable && <small>{copy.tracks} tracks · {copy.regions} clips · {size(copy.bytes)}</small>}
          </div>
          <div className="session-actions">
            <button type="button" disabled={unavailable || copy.unreadable} onClick={() => void runAction(copy.id, false)}>
              Open a copy
            </button>
            <button type="button" aria-label={'Remove recovery copy of ' + copy.title} title="Remove recovery copy"
              disabled={unavailable} onClick={() => setRemoving(copy.id)}><Trash2 size={15}/></button>
          </div>
          {removing === copy.id && <div className="library-confirm">
            Remove this recovery copy? Your project stays untouched.
            <button type="button" disabled={unavailable} onClick={() => setRemoving(null)}>Cancel</button>
            <button type="button" disabled={unavailable} onClick={() => void runAction(copy.id, true)}>Remove copy</button>
          </div>}
        </li>
      )}</ul>}
  </section>;
}
