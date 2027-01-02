import { canRecord, recordDestination } from '../engine/recordDestination';
import { useDawStore } from '../store/useDawStore';

export function RecordingControls({ phone = false }: { phone?: boolean }) {
  const isRecording = useDawStore((s) => s.isRecording);
  const countInEnabled = useDawStore((s) => s.countInEnabled);
  const tracks = useDawStore((s) => s.tracks);
  const recordTarget = useDawStore(recordDestination);
  const recordPending = useDawStore(s => s.recordingTransition);
  const countInBars = useDawStore(s => s.countInBars);
  return (
    <>
      <select aria-label={phone ? 'Record on track' : 'Recording destination'} title={recordTarget?.name ?? 'Choose a recording track'}
        className="hw-well rounded px-1 h-7 text-[10px] w-28 text-red-300"
        disabled={isRecording || recordPending} value={recordTarget?.id ?? ''}
        onChange={e => useDawStore.getState().updateTrack(e.target.value, { recordArm: true })}>
        <option value="" disabled>Choose track</option>
        {tracks.filter(canRecord).map(track => <option key={track.id} value={track.id}>
          REC · {track.index + 1} {track.name}
        </option>)}
      </select>
      <select aria-label={phone ? 'Vocal pre-roll' : 'Audio recording count-in'} disabled={isRecording || recordPending} title="Listen to the mix before recording at the playhead"
        className="hw-well rounded px-1 h-7 text-[10px]" value={countInEnabled ? countInBars : 0}
        onChange={e=>useDawStore.getState().setCountInBars(Number(e.target.value))}>
        <option value={0}>Count off</option>
        {[1,2,4].map(bars=><option key={bars} value={bars}>Count {bars} {bars === 1 ? 'bar' : 'bars'}</option>)}
      </select>
    </>
  );
}
