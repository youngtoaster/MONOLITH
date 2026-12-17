import { useEffect, useState } from 'react';
import { AudioLines, TriangleAlert } from 'lucide-react';
import { auxFeedbackTrack } from '../engine/auxRouting';
import { useDawStore } from '../store/useDawStore';

function Elapsed({ started }: { started: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - started) / 1000));
  return <time aria-label="Elapsed time">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</time>;
}

export function SessionAudioStatus() {
  const audio = useDawStore(s => s.sessionAudio);
  const title = useDawStore(s => s.projectTitle);
  const retry = useDawStore(s => s.prepareSessionAudio);
  const settings = useDawStore(s => s.setAudioSettingsModalOpen);
  const bus = useDawStore(s => auxFeedbackTrack(s.tracks, audio?.error));
  const review = useDawStore(s => s.reviewAuxRouting);
  if (!audio) return null;
  const failed = audio.phase === 'error';
  const label = bus ? 'Routing needs attention' : failed ? 'Audio unavailable' : audio.phase === 'checking' ? 'Checking audio output' : 'Preparing audio';
  return <aside className="session-audio" aria-label="Session audio">
    <header>
      {failed ? <TriangleAlert size={17} color="#ffbf74" /> : <AudioLines size={18} />}
      <strong role="status">{label}</strong>
      {!failed && <Elapsed started={audio.started} />}
    </header>
    {failed ? <>
      <p role="alert">{audio.error}</p>
      {bus
        ? <button onClick={() => review(bus.id)}>Review routing</button>
        : <button onClick={() => settings(true)}>Audio settings</button>}
      <button onClick={() => void retry()}>Retry</button>
    </> : <>
      <p title={title}>{title}</p>
      <div role="progressbar" aria-label={label} />
    </>}
  </aside>;
}
