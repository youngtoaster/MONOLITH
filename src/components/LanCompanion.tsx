import { useEffect, useId, useRef, useState } from 'react';
import { Laptop2, ListMusic, SlidersHorizontal, Wifi } from 'lucide-react';
import { LAN_MAX_SEEK_BEAT, type LanCommand } from '../utils/lanSessionProtocol';
import './lan-companion.css';

/** Local presentation port. A verified LAN adapter is required to mount a paired surface. */
export type LanCompanionCommand = LanCommand;

export interface LanCompanionTrack {
  id: string;
  name: string;
  kind: string;
  color: string;
  mute: boolean;
  solo: boolean;
  faderDb: number;
}

export interface LanCompanionRegion {
  id: string;
  trackId: string;
  name: string;
  kind: string;
  startBeat: number;
  durationBeats: number;
  color: string;
}

export interface LanCompanionSession {
  title: string;
  bpm: number;
  timeSigNum: number;
  timeSigDen: number;
  totalBars: number;
  playing: boolean;
  selectedTrackId: string | null;
  tracks: readonly LanCompanionTrack[];
  regions: readonly LanCompanionRegion[];
  writable: boolean;
  truncated: boolean;
  capabilities: readonly LanCompanionCommand['kind'][];
}

export type LanCompanionConnection =
  | { status: 'unavailable' | 'unpaired' | 'pairing' | 'reconnecting' | 'error' }
  | { status: 'paired'; sessionId: string; revision: number; session: LanCompanionSession; peerName?: string };

export interface LanCompanionRequest {
  sessionId: string;
  revision: number;
  command: LanCompanionCommand;
}

export interface LanCompanionProps {
  /** Optional mode controlled by the standalone shell; omit for the existing internal tabs. */
  viewMode?: 'controls' | 'session';
  connection?: LanCompanionConnection;
  /** Starts the host-controlled local pairing UI. Never sends an edit itself. */
  onPair?: () => void;
  onCommand?: (request: LanCompanionRequest) => Promise<'applied' | 'stale' | 'rejected'>;
  onDisconnect?: () => void;
}

const disabledStates = {
  unavailable: ['Unavailable', 'Wi-Fi Companion is not connected in this build. No session data or controls are available.'],
  unpaired: ['Not paired', 'Connect your phone and Windows computer to the same trusted Wi-Fi, then open Wi-Fi Companion in MONOLITH on Windows.'],
  pairing: ['Pairing…', 'Complete the pairing steps on Windows. Project controls stay locked until pairing succeeds.'],
  reconnecting: ['Reconnecting…', 'Windows is not reachable right now. Edits are not queued or replayed.'],
  error: ['Connection unavailable', 'Check that MONOLITH is open on Windows and both devices are on the same Wi-Fi before trying again.'],
} as const;

const minimumTempo = 40;
const maximumTempo = 260;
const minimumFader = -72;
const maximumFader = 6;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const tenthStep = (value: number) => Math.abs(value * 10 - Math.round(value * 10)) < 1e-8;
const color = (value: string) => /^#[0-9a-f]{6}$/i.test(value) ? value : '#69cddc';

type Paired = Extract<LanCompanionConnection, { status: 'paired' }>;
type Draft = { value: string; revision: number };

function ConnectedPanel({
  connection, onCommand, onDisconnect, viewMode,
}: {
  connection: Paired;
  onCommand?: LanCompanionProps['onCommand'];
  onDisconnect?: LanCompanionProps['onDisconnect'];
  viewMode?: LanCompanionProps['viewMode'];
}) {
  const { session, sessionId, revision, peerName } = connection;
  const [localMode, setMode] = useState<'controls' | 'session'>('controls');
  const mode = viewMode ?? localMode;
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const [tempoDraft, setTempoDraft] = useState<Draft | null>(null);
  const [seekDraft, setSeekDraft] = useState<Draft | null>(null);
  const [volumeDraft, setVolumeDraft] = useState<(Draft & { trackId: string }) | null>(null);
  const inFlight = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const selected = session.tracks.find(track => track.id === session.selectedTrackId);
  const canMixTrack = !!selected && selected.kind !== 'master' && selected.kind !== 'vca';
  const selectedDraft = volumeDraft && volumeDraft.trackId === selected?.id ? volumeDraft : null;
  const can = (kind: LanCompanionCommand['kind']) => !!onCommand && session.writable &&
    Number.isSafeInteger(revision) && revision >= 1 && /^[A-Za-z0-9_-]{1,64}$/.test(sessionId) &&
    session.capabilities.includes(kind);

  async function send(command: LanCompanionCommand, draftRevision = revision) {
    if (inFlight.current || !can(command.kind) || !onCommand) return;
    if (draftRevision !== revision) {
      setMessage('The Windows session changed. Check the current values and try your edit again.');
      return;
    }
    inFlight.current = true;
    setPending(true);
    setMessage('');
    try {
      const result = await onCommand({ sessionId, revision, command });
      if (!alive.current) return;
      if (result === 'stale') setMessage('The Windows session changed. Review the current values before editing again.');
      else if (result === 'applied') setMessage('Windows accepted the edit.');
      else setMessage('Windows did not accept this edit.');
    } catch {
      if (alive.current) setMessage('Could not send the edit. It won’t be retried automatically.');
    } finally {
      inFlight.current = false;
      if (alive.current) setPending(false);
    }
  }

  const tempoInput = tempoDraft?.revision === revision ? tempoDraft.value : String(session.bpm);
  const validTempo = tempoInput.trim().length > 0 && Number.isFinite(Number(tempoInput)) &&
    Number(tempoInput) >= minimumTempo && Number(tempoInput) <= maximumTempo && tenthStep(Number(tempoInput));
  const seekInput = seekDraft?.revision === revision ? seekDraft.value : '';
  const maximumSeek = Math.min(session.totalBars * session.timeSigNum, LAN_MAX_SEEK_BEAT);
  const seekValue = Number(seekInput);
  const canSeek = can('seek') && !session.playing;
  const validSeek = seekInput.trim().length > 0 && Number.isFinite(seekValue) && seekValue >= 0 && seekValue <= maximumSeek;
  const volume = selectedDraft?.revision === revision ? Number(selectedDraft.value) : selected?.faderDb ?? 0;

  return <>
    <div className="lan-companion-status">
      <div>
        <span className="lan-companion-kicker">{peerName ? `Paired with ${peerName}` : 'Paired with Windows'}</span>
        <h3>{session.title || 'Untitled Windows session'}</h3>
      </div>
      {onDisconnect && <button type="button" onClick={onDisconnect}>Disconnect</button>}
    </div>
    {viewMode === undefined && <nav className="lan-companion-modes" aria-label="Companion mode">
      <button type="button" aria-pressed={mode === 'controls'} onClick={() => setMode('controls')}>
        <SlidersHorizontal aria-hidden="true" size={18} /> Quick controls
      </button>
      <button type="button" aria-pressed={mode === 'session'} onClick={() => setMode('session')}>
        <ListMusic aria-hidden="true" size={18} /> Windows session
      </button>
    </nav>}
    {!session.writable && <p className="lan-companion-note">The Windows operator is sharing this session read-only.</p>}
    {session.truncated && <p className="lan-companion-note">This summary shows the first tracks and clips. Open the full project on Windows for the rest.</p>}
    {mode === 'controls' ? <div className="lan-companion-controls">
      <section aria-label="Transport" className="lan-companion-card">
        <h4>Transport</h4>
        <p className="lan-companion-transport-status">{session.playing ? 'Playing on Windows' : 'Not playing on Windows'}</p>
        <div className="lan-companion-actions" aria-label="Transport controls">
          <button type="button" disabled={pending || session.playing || !can('play')}
            onClick={() => void send({kind:'play'})}>Play</button>
          <button type="button" disabled={pending || !session.playing || !can('pause')}
            onClick={() => void send({kind:'pause'})}>Pause</button>
          <button type="button" disabled={pending || !can('stop')}
            onClick={() => void send({kind:'stop'})}>Stop</button>
        </div>
        {!['play', 'pause', 'stop'].some(kind => session.capabilities.includes(kind as LanCommand['kind'])) &&
          <p className="lan-companion-note">Playback controls are unavailable until Windows is ready.</p>}
        <form className="lan-companion-tempo" onSubmit={event => {
          event.preventDefault();
          if (!tempoDraft || !validTempo || tempoDraft.revision !== revision) return;
          const requested = tempoDraft;
          setTempoDraft(null);
          void send({ kind: 'set-tempo', bpm: Number(requested.value) }, requested.revision);
        }}>
          <label>
            <span>Tempo (BPM)</span>
            <input type="number" inputMode="decimal" min={minimumTempo} max={maximumTempo} step={0.1}
              disabled={pending || !can('set-tempo')} value={tempoInput}
              onChange={event => setTempoDraft({ value: event.currentTarget.value, revision })} />
          </label>
          <button type="submit" disabled={pending || !can('set-tempo') || !validTempo ||
            !tempoDraft || tempoDraft.revision !== revision || Number(tempoInput) === session.bpm}>
            Apply tempo
          </button>
        </form>
      </section>
      <section className="lan-companion-card" aria-label="Track mixer">
        <h4>Track mixer</h4>
        <label className="lan-companion-field">
          <span>Track</span>
          <select value={selected?.id ?? ''} disabled={pending || !can('select-track') || !session.tracks.length}
            onChange={event => {
              const id = event.currentTarget.value;
              if (id && id !== selected?.id && session.tracks.some(track => track.id === id)) {
                setVolumeDraft(null);
                void send({ kind: 'select-track', trackId: id });
              }
            }}>
            <option value="">Select a track</option>
            {session.tracks.map(track => <option value={track.id} key={track.id}>{track.name}</option>)}
          </select>
        </label>
        {selected && <>
          {!canMixTrack && <p className="lan-companion-note">This channel can be selected, but its mix controls stay on Windows.</p>}
          <div className="lan-companion-actions">
            <button type="button" aria-pressed={selected.mute} disabled={pending || !canMixTrack || !can('set-track-mute')}
              onClick={() => void send({ kind: 'set-track-mute', trackId: selected.id, value: !selected.mute })}>
              Mute
            </button>
            <button type="button" aria-pressed={selected.solo} disabled={pending || !canMixTrack || !can('set-track-solo')}
              onClick={() => void send({ kind: 'set-track-solo', trackId: selected.id, value: !selected.solo })}>
              Solo
            </button>
          </div>
          <form className="lan-companion-volume" onSubmit={event => {
            event.preventDefault();
            if (!canMixTrack || !selectedDraft || selectedDraft.revision !== revision || !Number.isFinite(volume) ||
              volume < minimumFader || volume > maximumFader || !tenthStep(volume)) return;
            setVolumeDraft(null);
            void send({ kind: 'set-track-volume', trackId: selected.id, db: volume }, selectedDraft.revision);
          }}>
            <label>
              <span>Track volume</span>
              <input type="range" min={minimumFader} max={maximumFader} step={0.1}
                aria-valuetext={`${volume.toFixed(1)} dB`} value={volume}
                disabled={pending || !canMixTrack || !can('set-track-volume')}
                onChange={event => setVolumeDraft({ trackId: selected.id, value: event.currentTarget.value, revision })} />
              <output aria-hidden="true">{volume.toFixed(1)} dB</output>
            </label>
            <button type="submit" disabled={pending || !canMixTrack || !can('set-track-volume') ||
              !selectedDraft || selectedDraft.revision !== revision || volume === selected.faderDb}>
              Apply volume
            </button>
          </form>
        </>}
      </section>
    </div> : <section aria-label="Windows timeline" className="lan-companion-card lan-companion-session">
      <div className="lan-companion-timeline-header">
        <div>
          <h4>Current timeline</h4>
          <p className="lan-companion-note">{session.totalBars} bars · {session.timeSigNum}/{session.timeSigDen} · {session.bpm} BPM</p>
        </div>
        <div className="lan-companion-actions">
          <form className="lan-companion-tempo" onSubmit={event => {
            event.preventDefault();
            if (!canSeek || !validSeek || !seekDraft || seekDraft.revision !== revision) return;
            setSeekDraft(null);
            void send({kind:'seek',beat:seekValue},seekDraft.revision);
          }}>
            <label>
              <span>Seek to beat</span>
              <input type="number" inputMode="decimal" min={0} max={maximumSeek} step="any"
                disabled={pending || !canSeek} value={seekInput}
                onChange={event => setSeekDraft({value:event.currentTarget.value, revision})} />
            </label>
            <button type="submit" disabled={pending || !canSeek || !validSeek}>Seek</button>
          </form>
          <button type="button" disabled>Add marker</button>
        </div>
      </div>
      <p className="lan-companion-note">Select a track or seek while Windows is stopped. Clip, marker, and project edits are not available over this connection.</p>
      {session.tracks.length ? <ul className="lan-companion-tracks">
        {session.tracks.map(track => {
          const totalBeats = Math.max(1, session.totalBars * session.timeSigNum);
          const regions = session.regions.filter(region => region.trackId === track.id);
          return <li key={track.id}>
            <button type="button" aria-label={`Select ${track.name}`} aria-pressed={selected?.id === track.id}
              disabled={pending || !can('select-track')}
              onClick={() => { if (track.id !== selected?.id) void send({ kind: 'select-track', trackId: track.id }); }}>
              <span className="lan-companion-track-swatch" style={{ backgroundColor: color(track.color) }} />
              <span>{track.name}</span>
            </button>
            <div className="lan-companion-lane" aria-label={`${track.name} timeline`}>
              <div className="lan-companion-clips">
                {regions.map(region => {
                  const left = clamp(region.startBeat / totalBeats, 0, 1);
                  const width = clamp(region.durationBeats / totalBeats, 0, 1 - left);
                  return <div className="lan-companion-clip" key={region.id}
                    style={{ insetInlineStart: `${left * 100}%`, inlineSize: `${width * 100}%`, borderColor: color(region.color) }}
                    title={region.name} aria-hidden="true">{region.name}</div>;
                })}
              </div>
              <span className="lan-companion-sr">{regions.map(region =>
                `${region.name}, beat ${region.startBeat.toFixed(1)}`).join('; ') || 'No clips'}</span>
            </div>
          </li>;
        })}
      </ul> : <p className="lan-companion-note">This session has no tracks.</p>}
    </section>}
    <div className="lan-companion-result" role="status" aria-live="polite">{pending ? 'Waiting for Windows…' : message}</div>
  </>;
}

export function LanCompanion({ connection = { status: 'unavailable' }, onPair, onCommand, onDisconnect, viewMode }: LanCompanionProps) {
  const heading = useId();
  return <section className="lan-companion" aria-labelledby={heading}>
    <header>
      <div className="lan-companion-icon"><Wifi aria-hidden="true" size={24} /></div>
      <div><span className="lan-companion-kicker">MONOLITH · Local Wi-Fi</span><h2 id={heading}>Wi-Fi Companion</h2></div>
    </header>
    {connection.status === 'paired' ?
      <ConnectedPanel key={connection.sessionId} connection={connection} onCommand={onCommand} onDisconnect={onDisconnect} viewMode={viewMode} /> :
      <div className="lan-companion-card lan-companion-locked" role="status">
        <Laptop2 aria-hidden="true" size={30} />
        <h3>{disabledStates[connection.status][0]}</h3>
        <p>{disabledStates[connection.status][1]}</p>
        {onPair && (connection.status === 'unpaired' || connection.status === 'error') &&
          <button type="button" onClick={onPair}>{connection.status === 'error' ? 'Try pairing again' : 'Pair with Windows'}</button>}
      </div>}
  </section>;
}
